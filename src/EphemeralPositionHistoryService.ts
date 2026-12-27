import {Editor, EditorPosition, MarkdownView, TFile, Workspace, WorkspaceLeaf} from "obsidian";
import {SettingsProvider} from "./models/PluginSettings";
import {serializeError} from "./utils/LoggingUtil";

const BIG_LINE_CHANGE_THRESHOLD = 20;
const NEXT_POSITIONS_CLEAR_TIME_THRESHOLD_S = 60;

export class EphemeralPositionHistoryService {
	previousPositions: HistoricCursorPosition[] = [];
	nextPositions: HistoricCursorPosition[] = [];
	currentPosition?: HistoricCursorPosition;

	private lastNavigationTimestampMs = 0;
	private navigating = false;

	get isNavigating(): boolean {
		return this.navigating;
	}

	constructor(private settingsProvider: SettingsProvider, private workspace: Workspace) {}

	/** update the current position based on the user's scrolling, writing, etc. */
	updateCurrentPosition(position: HistoricCursorPosition) {
		if (this.hasEnoughSpatialDifference(this.currentPosition, position)) {
			if (this.currentPosition) {
				this.previousPositions.push(this.currentPosition);
				this.previousPositions = this.enforceMaxHistoryLength(this.previousPositions);
			}

			if (this.shouldClearNextPositions(position)) {
				this.nextPositions = [];
			}

			this.currentPosition = position;
		} else if (this.currentPosition && this.currentPosition.epochTimestampMs <= position.epochTimestampMs) {
			// Keep the latest column without creating a history entry for every keystroke.
			this.currentPosition = position;
		}
	}

	/** the equivalent of "Undo" for the cursor-position */
	async returnToPreviousPosition(activeLeaf: WorkspaceLeaf): Promise<void> {
		await this.navigateHistory(activeLeaf, false);
	}

	/** the equivalent of "Redo" for the cursor-position */
	async proceedToNextPosition(activeLeaf: WorkspaceLeaf): Promise<void> {
		await this.navigateHistory(activeLeaf, true);
	}

	private async navigateHistory(activeLeaf: WorkspaceLeaf, forward: boolean): Promise<void> {
		const source = forward ? this.nextPositions : this.previousPositions;
		const destination = forward ? this.previousPositions : this.nextPositions;
		const target = source[source.length - 1];
		if (!target || this.navigating) {
			return;
		}

		this.navigating = true;
		try {
			const current = this.currentPosition;
			const reachedPosition = await this.navigateToPosition(activeLeaf, current, target);
			if (!reachedPosition) {
				return;
			}

			// Only change the stacks after navigation succeeds.
			source.pop();
			if (current) {
				destination.push(current);
				if (forward) {
					this.previousPositions = this.enforceMaxHistoryLength(destination);
				} else {
					this.nextPositions = this.enforceMaxHistoryLength(destination);
				}
			}
			this.currentPosition = reachedPosition;
			this.lastNavigationTimestampMs = Date.now();
		} finally {
			this.navigating = false;
		}
	}

	private async navigateToPosition(
		activeLeaf: WorkspaceLeaf,
		fromPosition: HistoricCursorPosition | undefined,
		toPosition: HistoricCursorPosition
	): Promise<HistoricCursorPosition | undefined> {
		const matchingLeaves = this.workspace.getLeavesOfType('markdown')
			.filter(leaf => leaf.getViewState().state?.file === toPosition.file.path);
		// Prefer the original tab/split. If it no longer shows the note, use another
		// tab displaying it or fall back to opening it in the current tab.
		const targetLeaf = matchingLeaves.find(leaf => leaf === toPosition.leaf)
			?? matchingLeaves.find(leaf => leaf === activeLeaf)
			?? matchingLeaves[0]
			?? activeLeaf;
		if (!matchingLeaves.includes(targetLeaf)) {
			await targetLeaf.openFile(toPosition.file);
		}
		await targetLeaf.loadIfDeferred();
		if (targetLeaf !== activeLeaf) {
			this.workspace.setActiveLeaf(targetLeaf, {focus: true});
		}

		// The old editor may belong to the tab/file we just left.
		const view = targetLeaf.view;
		if (!(view instanceof MarkdownView) || view.file?.path !== toPosition.file.path) {
			return;
		}
		const editor = view.editor;
		if (!editor) {
			return;
		}
		const editorPosition: EditorPosition = {line: toPosition.line, ch: toPosition.positionInLine};
		const scrollToCenter = await this.shouldScrollToCenter(editor, fromPosition, toPosition);
		editor.setSelection(editorPosition);
		editor.scrollIntoView({from: editorPosition, to: editorPosition}, scrollToCenter);

		const actualPosition = editor.getCursor("head");
		return {...toPosition, leaf: targetLeaf, line: actualPosition.line, positionInLine: actualPosition.ch};
	}

	/**
	 * Only scroll to the center if we move by "many" lines.
	 * Ideally, that means if the new position is currently visible on the screen.
	 * As a fallback, we just use a fixed number of lines as threshold.
	 */
	private async shouldScrollToCenter(
		editor: Editor | null,
		fromPosition: HistoricCursorPosition | undefined,
		toPosition: HistoricCursorPosition
	): Promise<boolean> {
		if (!editor) {
			return false; // cannot scroll anyway
		}
		if (!fromPosition || fromPosition.file.path !== toPosition.file.path || fromPosition.leaf !== toPosition.leaf) {
			return true;
		}

		try {
			const codeMirror = (editor as EditorWithCodeMirror).cm; // CodeMirror is the underlying editor of Obsidian
			if (codeMirror && codeMirror.visibleRanges && (codeMirror.visibleRanges.length ?? 0) > 0) {
				const visibleRange: CodeMirrorPositionRange = codeMirror.visibleRanges[0];

				// CodeMirror lines are 1-based, Obsidian's are 0-based
				const toLinePositionRange: CodeMirrorPositionRange = codeMirror.state.doc.line(toPosition.line + 1);
				const toPositionAbsolute = toLinePositionRange.from + toPosition.positionInLine;

				const toPositionVisibleOnScreen = toPositionAbsolute >= visibleRange.from &&
					toPositionAbsolute <= visibleRange.to;

				return !toPositionVisibleOnScreen;
			} else {
				const fromPositionLine = fromPosition?.line ?? 0;
				return Math.abs(fromPositionLine - toPosition.line) > BIG_LINE_CHANGE_THRESHOLD;
			}
		} catch (error) {
			console.warn(`Failed to determine whether to scroll to center: ${serializeError(error)}`);
			return false;
		}
	}


	/**
	 * Compares two positions and returns whether they are different enough to be stored.
	 * Ignores the position within a line: it changes too often and is hardly irrelevant.
	 */
	private hasEnoughSpatialDifference(previousPosition?: HistoricCursorPosition, newPosition?: HistoricCursorPosition): boolean {
		if (!previousPosition) {
			return !!newPosition;
		}
		if (!newPosition) {
			return !!previousPosition;
		}

		if (previousPosition === newPosition) {
			return false;
		}

		if (previousPosition.file.path !== newPosition.file.path || previousPosition.leaf !== newPosition.leaf) {
			return true;
		}

		return previousPosition.line !== newPosition.line;
	}

	/**
	 * It is nice if you can navigate back, copy something and navigate forward again.
	 * But selecting the text to copy will create a new entry in the history.
	 * Therefore, we don't want to clear the forward-history immediately.
	 */
	private shouldClearNextPositions(newPosition: HistoricCursorPosition): boolean {
		if (this.nextPositions.length <= 0) {
			return false; // already empty: no point in clearing
		}
		const timeDifferenceMs = newPosition.epochTimestampMs - this.lastNavigationTimestampMs;

		return timeDifferenceMs > 1000 * NEXT_POSITIONS_CLEAR_TIME_THRESHOLD_S;
	}

	private enforceMaxHistoryLength(history: HistoricCursorPosition[]): HistoricCursorPosition[] {
		const maxHistoryLength = this.settingsProvider.settings.maxHistoryLength;
		return history.slice(-maxHistoryLength);
	}
}

interface HistoricCursorPosition {
	file: TFile;
	leaf: WorkspaceLeaf;
	line: number;
	positionInLine: number;
	epochTimestampMs: number;
}

/**
 * Describes a range in the editor of CodeMirror based on characters in the file.
 * The numbers represent the absolute character position in the file (ignoring lines).
 */
interface CodeMirrorPositionRange {
	from: number;
	to: number;
}

/** Obsidian's Editor does not expose the underlying CodeMirror instance in its public types. */
interface EditorWithCodeMirror {
	cm?: {
		visibleRanges?: CodeMirrorPositionRange[];
		state: {
			doc: {
				line(lineNumber: number): CodeMirrorPositionRange;
			};
		};
	};
}
