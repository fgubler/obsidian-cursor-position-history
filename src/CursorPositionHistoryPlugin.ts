import {Editor, MarkdownView, Plugin, TAbstractFile, TFile, Tasks, WorkspaceLeaf} from "obsidian";
import {SettingsTab} from "./SettingsTab";
import {logRejection, serializeError} from "./utils/LoggingUtil";
import {copySerializable} from "./utils/BaseUtil";
import {createFileIdentifier, INVALID_FILE_IDENTIFIER} from "./utils/ObsidianUtil";
import {CursorState, DatabaseRepresentation} from "./models/DataTypes";
import {
	CURSOR_POSITION_UPDATE_INTERVAL_MS,
	DEFAULT_SETTINGS,
	MIN_SAVE_TIMEOUT_MS,
	PluginSettings,
	SettingsProvider
} from "./models/PluginSettings";
import {PLUGIN_NAME} from "./models/Constants";
import {EphemeralPositionHistoryService} from "./EphemeralPositionHistoryService";

export class CursorPositionHistoryPlugin extends Plugin implements SettingsProvider {
	settings: PluginSettings;

	database: DatabaseRepresentation;
	lastSavedDatabase: DatabaseRepresentation;

	loadedLeafIdList: string[] = [];
	historyService!: EphemeralPositionHistoryService;

	latestCursorState: CursorState | undefined;
	private activeFileContext?: ActiveFileContext;

	loadingFile = false;

	private saveTimeoutId: number | undefined;

	async onload() {
		console.debug(`${PLUGIN_NAME} version ${this.manifest.version} loaded`);
		this.historyService = new EphemeralPositionHistoryService(this, this.app.workspace);

		await this.loadSettings();
		await this.initializeDatabase();
		this.addSettingTab(new SettingsTab(this.app, this, MIN_SAVE_TIMEOUT_MS));

		await this.registerEvents();
		await this.registerTimeIntervals();
		await this.registerShortcutCommands();

		// during startup, the workspace (and the editors) are not ready yet when the plugin is loaded
		this.app.workspace.onLayoutReady(() =>
			logRejection(this.restoreCursorState(), 'failed to restore cursor state on startup'));
	}

	private async initializeDatabase(): Promise<void> {
		try {
			this.database = await this.readDatabase();
		} catch (e) {
			console.error(`${PLUGIN_NAME} can't read database: ` + serializeError(e));
			this.database = {};
			this.lastSavedDatabase = {};
		}
		this.lastSavedDatabase = copySerializable(this.database);
	}

	private async registerEvents(): Promise<void> {
		const onActiveFileChanged = () =>
			logRejection(this.restoreCursorState(), 'failed to restore cursor state');
		this.registerEvent(this.app.workspace.on('file-open', onActiveFileChanged));
		// Switching between two leaves showing the same file may not emit file-open.
		this.registerEvent(this.app.workspace.on('active-leaf-change', onActiveFileChanged));

		this.registerEvent(
			this.app.workspace.on('quit', (tasks: Tasks) => {
				const write = this.writeDatabase(this.database);
				tasks.addPromise(write);
				logRejection(write, 'failed to write database on quit');
			}),
		);


		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => this.renameFile(file, oldPath)),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file) => this.deleteFile(file)),
		);
	}

	private async registerTimeIntervals(): Promise<void> {
		this.registerInterval(
			window.setInterval(() => this.checkCursorStateChanged(), CURSOR_POSITION_UPDATE_INTERVAL_MS)
		);

		this.scheduleNextSave();
		this.register(() => window.clearTimeout(this.saveTimeoutId));
	}

	/** Re-arms the save timer on every tick so changes to `saveTimoutMs` take effect immediately. */
	private scheduleNextSave(): void {
		window.clearTimeout(this.saveTimeoutId);
		this.saveTimeoutId = window.setTimeout(() => {
			logRejection(this.writeDatabase(this.database), 'failed to write database');
			this.scheduleNextSave();
		}, this.settings.saveTimoutMs);
	}

	private async registerShortcutCommands(): Promise<void> {
		this.addCommand({
			id: 'previous-cursor-position',
			name: 'Return to previous cursor position',
			editorCallback: async (_editor: Editor, view: MarkdownView) => {
				await this.navigateHistory(view.leaf, false);
			}
		});
		this.addCommand({
			id: 'cursor-position-forward',
			name: 'Re-return to next cursor position',
			editorCallback: async (_editor: Editor, view: MarkdownView) => {
				await this.navigateHistory(view.leaf, true);
			}
		});
	}

	renameFile(file: TAbstractFile, oldPath: string) {
		const newName = file.path;
		const oldName = oldPath;
		this.database[newName] = this.database[oldName];
		delete this.database[oldName];
	}


	deleteFile(file: TAbstractFile) {
		const fileName = file.path;
		delete this.database[fileName];
	}


	checkCursorStateChanged() {
		if (this.historyService.isNavigating) {
			return;
		}

		const context = this.activeFileContext;
		if (!context || !this.isActiveContext(context)) {
			// A view may not be ready yet when the workspace events fire.
			logRejection(this.restoreCursorState(), 'failed to restore cursor state');
			return;
		}
		if (this.loadingFile) {
			return;
		}

		const state = this.getCursorState();
		if (this.shouldSaveState(state)) {
			logRejection(this.saveCursorState(state), 'failed to save cursor state');
			this.latestCursorState = state;
			this.recordHistoryPosition(context, state);
		} else if (!this.latestCursorState) {
			this.latestCursorState = state;
			this.recordHistoryPosition(context, state);
		}
	}

	private recordHistoryPosition(context: ActiveFileContext, state: CursorState): void {
		if (state.cursor) {
			this.historyService.updateCurrentPosition({
				file: context.file,
				leaf: context.leaf,
				line: state.cursor.to.line,
				positionInLine: state.cursor.to.ch,
				epochTimestampMs: Date.now()
			});
		}
	}

	private async navigateHistory(leaf: WorkspaceLeaf, forward: boolean): Promise<void> {
		if (this.historyService.isNavigating) {
			return;
		}
		// Capture a cursor move that occurred since the last polling tick.
		this.checkCursorStateChanged();
		const context = this.getActiveFileContext();
		if (context) {
			// In particular, the user may navigate back before a new note's delayed
			// cursor restoration has completed.
			this.recordHistoryPosition(context, this.getCursorState());
		}
		const navigation = forward
			? this.historyService.proceedToNextPosition(leaf)
			: this.historyService.returnToPreviousPosition(leaf);
		if (!this.historyService.isNavigating) {
			await navigation;
			return; // no position in this direction
		}

		// Cancel pending file restores; navigation itself sets the target cursor.
		this.activeFileContext = undefined;
		this.loadingFile = false;
		try {
			await navigation;
		} finally {
			this.activeFileContext = this.getActiveFileContext();
			const state = this.getCursorState();
			if (this.shouldSaveState(state)) {
				logRejection(this.saveCursorState(state), 'failed to save cursor state');
			}
			this.latestCursorState = state;
			this.refreshLoadedLeaves();
		}
	}

	private shouldSaveState(state: CursorState): boolean {
		return !!(
			state.scrollState &&
			!isNaN(state.scrollState.top) &&
			!isNaN(state.scrollState.left) &&
			!this.isCursorStatesEquals(state, this.latestCursorState)
		);
	}

	isCursorStatesEquals(state1: CursorState | undefined, state2: CursorState | undefined): boolean {
		const cursor1 = state1?.cursor;
		const cursor2 = state2?.cursor;

		if (!cursor1) {
			return !cursor2;
		}
		if (!cursor2) {
			return !cursor1;
		}

		if (cursor1.from.ch != cursor2.from.ch) {
			return false;
		}
		if (cursor1.from.line != cursor2.from.line) {
			return false;
		}
		if (cursor1.to.ch != cursor2.to.ch) {
			return false;
		}
		if (cursor1.to.line != cursor2.to.line) {
			return false;
		}

		const scrollState1 = state1?.scrollState;
		const scrollState2 = state2?.scrollState;

		if (scrollState1 && !scrollState2) {
			return false;
		}
		if (!scrollState1 && scrollState2) {
			return false;
		}
		if (scrollState1 && scrollState2 && (scrollState1.left != scrollState2.left || scrollState1.top != scrollState2.top)) {
			return false;
		}

		return true;
	}


	async saveCursorState(st: CursorState) {
		const context = this.activeFileContext;
		if (context && this.isActiveContext(context)) {
			this.database[context.file.path] = st;
		}
	}

	async restoreCursorState() {
		if (!this.app.workspace.layoutReady || this.historyService.isNavigating) {
			return;
		}
		const context = this.getActiveFileContext();
		const previous = this.activeFileContext;
		if (previous && this.isActiveContext(previous)) {
			return; // file-open and active-leaf-change can both report this activation
		}
		// Capture a move made in the departing tab since the last poll, if that
		// tab still displays the note (not if its editor has opened a different file).
		const previousView = previous?.leaf.view;
		if (previous && previousView instanceof MarkdownView &&
			previousView.file?.path === previous.filePath && previousView.editor) {
			this.recordHistoryPosition(previous, this.getCursorState(previousView.editor));
		}
		if (!context) {
			this.activeFileContext = undefined;
			this.loadingFile = false;
			this.latestCursorState = undefined;
			return;
		}
		const alreadyLoaded = this.loadedLeafIdList.includes(
			createFileIdentifier(context.leaf) ?? INVALID_FILE_IDENTIFIER);
		this.activeFileContext = context;
		this.latestCursorState = undefined;
		this.loadingFile = true;

		try {
			if (!alreadyLoaded) {
				this.refreshLoadedLeaves();
				const state = this.database[context.file.path];
				if (state) {
					// Wait for the new note to load, without overriding a heading/block link.
					await sleep(this.settings.delayAfterFileOpeningMs);
					if (!this.isCurrentRestore(context)) {
						return;
					}
					if (!this.app.workspace.containerEl.querySelector('span.is-flashing')) {
						await sleep(10);
						if (!this.isCurrentRestore(context)) {
							return;
						}
						this.setCursorState(state);
					}
				}
			}

			if (this.isCurrentRestore(context)) {
				// An activation is a history position even if the cursor never moves.
				const state = this.getCursorState();
				this.latestCursorState = state;
				this.recordHistoryPosition(context, state);
			}
		} finally {
			if (this.activeFileContext === context) {
				this.loadingFile = false;
			}
		}
	}

	private getActiveFileContext(): ActiveFileContext | undefined {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (view?.file) {
			return {leaf: view.leaf, file: view.file, filePath: view.file.path};
		}
	}

	private isActiveContext(context: ActiveFileContext): boolean {
		const active = this.getActiveFileContext();
		return active?.leaf === context.leaf && active.filePath === context.filePath;
	}

	private isCurrentRestore(context: ActiveFileContext): boolean {
		// Object identity also detects A -> B -> A while a restore of A is waiting.
		return this.activeFileContext === context && this.isActiveContext(context)
			&& !this.historyService.isNavigating;
	}

	private refreshLoadedLeaves(): void {
		this.loadedLeafIdList = this.app.workspace.getLeavesOfType("markdown")
			.map(leaf => createFileIdentifier(leaf) ?? INVALID_FILE_IDENTIFIER)
			.filter(fileIdentifier => fileIdentifier !== INVALID_FILE_IDENTIFIER);
	}

	async readDatabase(): Promise<{ [filePath: string]: CursorState; }> {
		let database: { [filePath: string]: CursorState; } = {}

		if (await this.app.vault.adapter.exists(this.settings.databaseFilePath)) {
			const data = await this.app.vault.adapter.read(this.settings.databaseFilePath);
			database = JSON.parse(data) as DatabaseRepresentation;
		}

		return database;
	}

	async writeDatabase(database: DatabaseRepresentation) {
		//create folder for database file if not exist
		const newParentFolder = this.settings.databaseFilePath.substring(0, this.settings.databaseFilePath.lastIndexOf("/"));
		const parentFolderExists = await this.app.vault.adapter.exists(newParentFolder);
		if (!parentFolderExists) {
			await this.app.vault.adapter.mkdir(newParentFolder);
		}

		const databaseChanged = JSON.stringify(this.database) !== JSON.stringify(this.lastSavedDatabase);
		if (databaseChanged) {
			// pretty-printed: line-based diffs keep the file readable in version control
			const serializedDatabase = JSON.stringify(database, null, 2);
			await this.app.vault.adapter.write(this.settings.databaseFilePath, serializedDatabase);
			this.lastSavedDatabase = copySerializable(database);
		}
	}

	getCursorState(editor = this.getEditor()): CursorState {
		const state: CursorState = {};

		if (editor) {
			state.scrollState = editor.getScrollInfo();
			const from = editor.getCursor("anchor");
			const to = editor.getCursor("head");
			if (from && to) {
				state.cursor = {
					from: {ch: from.ch, line: from.line},
					to: {ch: to.ch, line: to.line}
				}
			}
		}

		return state;
	}

	setCursorState(state: CursorState) {
		const editor = this.getEditor();
		if (editor) {
			if (state.cursor) {
				editor.setSelection(state.cursor.from, state.cursor.to);
				editor.scrollIntoView(state.cursor, true)
			} else {
				editor.scrollTo(state.scrollState?.left, state.scrollState?.top);
			}
		}
	}

	private getEditor(): Editor | undefined {
		return this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
	}

	async loadSettings() {
		const defaultSettings = copySerializable(DEFAULT_SETTINGS);
		defaultSettings.databaseFilePath = this.app.vault.configDir + "/" + defaultSettings.databaseFilePath;

		const settings: PluginSettings = {
			...defaultSettings,
			...(await this.loadData() as Partial<PluginSettings> | null)
		}
		if (settings?.saveTimoutMs < MIN_SAVE_TIMEOUT_MS) {
			settings.saveTimoutMs = MIN_SAVE_TIMEOUT_MS;
		}
		this.settings = settings;
	}

	async saveSettings(newSettings: PluginSettings): Promise<void> {
		const saveTimeoutChanged = this.settings.saveTimoutMs !== newSettings.saveTimoutMs;
		this.settings = {...newSettings};
		await this.saveData(newSettings);
		if (saveTimeoutChanged) {
			this.scheduleNextSave();
		}
	}

}

/** A note in a specific editor tab/pane, not just a file path. */
interface ActiveFileContext {
	leaf: WorkspaceLeaf;
	file: TFile;
	filePath: string;
}
