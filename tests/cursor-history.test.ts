import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {App, Editor, EditorPosition, MarkdownView, PluginManifest, TFile, WorkspaceLeaf} from 'obsidian';
import {CursorPositionHistoryPlugin} from '../src/CursorPositionHistoryPlugin';
import {EphemeralPositionHistoryService} from '../src/EphemeralPositionHistoryService';
import {DEFAULT_SETTINGS} from '../src/models/PluginSettings';

class TestEditor {
	constructor(private cursor: EditorPosition) {}
	getScrollInfo() { return {left: 0, top: 0}; }
	getCursor() { return {...this.cursor}; }
	setSelection(position: EditorPosition) { this.cursor = {...position}; }
	scrollIntoView() {}
	scrollTo() {}
}

let nextLeafId = 0;
class TestView extends MarkdownView {
	constructor(leaf: WorkspaceLeaf, file: TFile, editor: TestEditor) {
		super(leaf);
		// The Obsidian stub does not implement these fields.
		Object.assign(this, {leaf, file, editor});
	}
}

class TestLeaf {
	readonly id = String(++nextLeafId);
	view: TestView;
	openCount = 0;

	constructor(file: TFile, position: EditorPosition, private workspace: TestWorkspace) {
		this.view = new TestView(this as unknown as WorkspaceLeaf, file, new TestEditor(position));
	}
	getViewState() { return {state: {file: this.view.file?.path}}; }
	async loadIfDeferred() {}
	async openFile(file: TFile) {
		this.openCount++;
		this.view = new TestView(this as unknown as WorkspaceLeaf, file, new TestEditor({line: 0, ch: 0}));
		this.workspace.emit('file-open');
	}
}

type WorkspaceEvent = 'active-leaf-change' | 'file-open';
class TestWorkspace {
	leaves: TestLeaf[] = [];
	active: TestLeaf | undefined;
	layoutReady = true;
	containerEl = {querySelector: () => null};
	private listeners: Partial<Record<WorkspaceEvent, () => void>> = {};

	on(event: WorkspaceEvent, callback: () => void) { this.listeners[event] = callback; }
	emit(event: WorkspaceEvent) { this.listeners[event]?.(); }
	getActiveViewOfType() { return this.active?.view ?? null; }
	getLeavesOfType() { return this.leaves; }
	setActiveLeaf(leaf: TestLeaf) {
		const fileChanged = this.active?.view.file?.path !== leaf.view.file?.path;
		this.active = leaf;
		this.emit('active-leaf-change');
		if (fileChanged) {
			this.emit('file-open');
		}
	}
	addLeaf(path: string, line = 0, ch = 0) {
		const leaf = new TestLeaf({path} as TFile, {line, ch}, this);
		this.leaves.push(leaf);
		return leaf;
	}
}

type Command = {id: string; editorCallback: (editor: Editor, view: MarkdownView) => Promise<void>};
function setup() {
	const workspace = new TestWorkspace();
	const commands = new Map<string, Command>();
	const app = {workspace, vault: {on: () => undefined}} as unknown as App;
	const plugin = new CursorPositionHistoryPlugin(app, {} as PluginManifest);
	Object.assign(plugin, {
		app,
		settings: {...DEFAULT_SETTINGS, delayAfterFileOpeningMs: 20},
		database: {},
		registerEvent: () => undefined,
		addCommand: (command: Command) => commands.set(command.id, command),
	});
	plugin.historyService = new EphemeralPositionHistoryService(plugin, app.workspace);
	// Invoke the real registration methods without starting timers or reading files.
	const lifecycle = plugin as unknown as {
		registerEvents(): Promise<void>;
		registerShortcutCommands(): Promise<void>;
	};
	const ready = Promise.all([lifecycle.registerEvents(), lifecycle.registerShortcutCommands()]);
	async function navigate(forward = false) {
		const view = workspace.active?.view;
		assert.ok(view);
		const command = commands.get(forward ? 'cursor-position-forward' : 'previous-cursor-position');
		assert.ok(command);
		await command.editorCallback(view.editor, view);
	}
	return {workspace, plugin, ready, navigate};
}

// Obsidian supplies sleep at runtime.
Object.assign(globalThis, {sleep: delay});

void test('two immediate tab switches are recorded without cursor movement; back and forward activate existing tabs', async () => {
	const {workspace, plugin, ready, navigate} = setup();
	const a = workspace.addLeaf('A.md', 4, 1);
	const b = workspace.addLeaf('B.md', 4, 1);
	const c = workspace.addLeaf('C.md', 4, 1);
	await ready;
	workspace.setActiveLeaf(a);
	workspace.setActiveLeaf(b);
	workspace.setActiveLeaf(c);
	assert.equal(plugin.historyService.previousPositions.length, 2);

	await navigate();
	assert.equal(workspace.active, b);
	assert.equal(plugin.historyService.previousPositions.length, 1);
	assert.equal(plugin.historyService.nextPositions.length, 1);
	await navigate();
	assert.equal(workspace.active, a);
	await navigate(true);
	assert.equal(workspace.active, b);
	await navigate(true);
	assert.equal(workspace.active, c);
	assert.equal(plugin.historyService.nextPositions.length, 0);
	assert.equal(a.openCount + b.openCount + c.openCount, 0);
	assert.deepEqual(c.view.editor.getCursor(), {line: 4, ch: 1});
});

void test('two tabs showing the same note retain their separate identities even at identical coordinates', async () => {
	const {workspace, plugin, ready, navigate} = setup();
	const a = workspace.addLeaf('same.md', 5, 2);
	const b = workspace.addLeaf('same.md', 5, 2);
	await ready;
	workspace.setActiveLeaf(a);
	workspace.setActiveLeaf(b); // active-leaf-change only
	assert.equal(plugin.historyService.previousPositions.length, 1);
	await navigate();
	assert.equal(workspace.active, a);
	await navigate(true);
	assert.equal(workspace.active, b);
	assert.equal(a.openCount + b.openCount, 0);
});

void test('captures the last cursor position in a departing tab before the polling interval', async () => {
	const {workspace, ready, navigate} = setup();
	const a = workspace.addLeaf('A.md', 5, 2);
	const b = workspace.addLeaf('B.md', 1, 0);
	await ready;
	workspace.setActiveLeaf(a);
	a.view.editor.setSelection({line: 5, ch: 7});
	workspace.setActiveLeaf(b);
	await navigate();
	assert.equal(workspace.active, a);
	assert.deepEqual(a.view.editor.getCursor(), {line: 5, ch: 7});
});

void test('closed original tab falls back to reopening its file and uses the replacement editor', async () => {
	const {workspace, plugin, ready, navigate} = setup();
	const a = workspace.addLeaf('A.md', 7, 3);
	const b = workspace.addLeaf('B.md', 2, 1);
	await ready;
	workspace.setActiveLeaf(a);
	workspace.setActiveLeaf(b);
	workspace.leaves = [b];
	const oldEditor = b.view.editor;
	// History navigation must win over the per-file persisted position.
	plugin.database['A.md'] = {cursor: {from: {line: 99, ch: 0}, to: {line: 99, ch: 0}}};
	await navigate();
	await delay(40);
	assert.equal(b.view.file?.path, 'A.md');
	assert.notEqual(b.view.editor, oldEditor);
	assert.deepEqual(b.view.editor.getCursor(), {line: 7, ch: 3});
	assert.deepEqual(oldEditor.getCursor(), {line: 2, ch: 1});
	await navigate(true);
	assert.equal(b.view.file?.path, 'B.md');
	assert.deepEqual(b.view.editor.getCursor(), {line: 2, ch: 1});
});

void test('a superseded delayed restore cannot overwrite another tab or create duplicate history', async () => {
	const {workspace, plugin, ready, navigate} = setup();
	const a = workspace.addLeaf('A.md', 1);
	const b = workspace.addLeaf('B.md', 2);
	await ready;
	plugin.database['A.md'] = {cursor: {from: {line: 22, ch: 0}, to: {line: 22, ch: 0}}};
	workspace.setActiveLeaf(a);
	workspace.setActiveLeaf(b);
	workspace.setActiveLeaf(a);
	await delay(40);
	assert.deepEqual(a.view.editor.getCursor(), {line: 1, ch: 0});
	assert.deepEqual(b.view.editor.getCursor(), {line: 2, ch: 0});
	assert.equal(plugin.historyService.previousPositions.length, 2);
	await navigate();
	assert.equal(workspace.active, b);
});

void test('normal file restoration records the restored cursor, and same-file line history still works', async () => {
	const {workspace, plugin, ready, navigate} = setup();
	const a = workspace.addLeaf('A.md');
	await ready;
	plugin.database['A.md'] = {cursor: {from: {line: 20, ch: 1}, to: {line: 20, ch: 1}}};
	workspace.setActiveLeaf(a);
	await delay(40);
	assert.equal(plugin.historyService.currentPosition?.line, 20);
	assert.equal(plugin.historyService.previousPositions.length, 0);
	a.view.editor.setSelection({line: 30, ch: 2});
	plugin.checkCursorStateChanged();
	assert.equal(plugin.historyService.previousPositions.length, 1);
	await navigate();
	assert.deepEqual(a.view.editor.getCursor(), {line: 20, ch: 1});
	await navigate(true);
	assert.deepEqual(a.view.editor.getCursor(), {line: 30, ch: 2});
});

void test('switching through a non-Markdown view neither creates a phantom entry nor loses the previous tab', async () => {
	const {workspace, plugin, ready, navigate} = setup();
	const a = workspace.addLeaf('A.md', 1);
	const b = workspace.addLeaf('B.md', 2);
	await ready;
	workspace.setActiveLeaf(a);
	workspace.active = undefined;
	workspace.emit('active-leaf-change');
	workspace.setActiveLeaf(a);
	assert.equal(plugin.historyService.previousPositions.length, 0);
	workspace.active = undefined;
	workspace.emit('active-leaf-change');
	workspace.setActiveLeaf(b);
	await navigate();
	assert.equal(workspace.active, a);
});
