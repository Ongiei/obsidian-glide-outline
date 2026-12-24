import { Component, MarkdownRenderer } from "obsidian";
import type { Editor, MarkdownView, TFile } from "obsidian";
import { EditorView } from "@codemirror/view";
import type { StateEffect } from "@codemirror/state";
import type { HeadingItem } from "../model/HeadingItem";
import type { GlideOutlineSettings } from "../settings";
import { HeadingProvider } from "./HeadingProvider";
import { ActiveHeadingTracker } from "./ActiveHeadingTracker";
import type { EditorUpdateBridge } from "./EditorUpdateBridge";
import { GlideOutlineView } from "../ui/GlideOutlineView";
import type { OutlineControls } from "../ui/OutlineToolbar";
import { MagnificationController } from "../ui/MagnificationController";
import { settingsImpact } from "../ui/settingsImpact";
import {
	sameHeadingItems,
	sameHeadingKeys,
} from "../utils/headingIdentity";
import { matchPreviewHeadings } from "../utils/previewHeadings";
import { FULL_MOTION_STATE } from "../utils/motion";
import { ScrollCorrector } from "./ScrollCorrector";
import { EditorPositionAdapter } from "./EditorPositionAdapter";
import type { CmViewLike } from "./EditorPositionAdapter";
import type { JumpLandingEvaluation } from "./ScrollCorrector";
import { evaluateJumpLanding } from "./jumpLanding";
import type { Diagnostics } from "./Diagnostics";
import type { PerfCapture } from "./PerfCapture";
import { markColdStart, noteColdStartMarkdownLabel } from "./ColdStartTrace";

/** Monotonic clock for the §十三 label timing; 0 where unavailable. */
function coldStartClock(): number {
	const perf = window.performance;
	return typeof perf?.now === "function" ? perf.now() : 0;
}

/** Breathing room above a jumped-to heading, in px (editor modes). */
const JUMP_Y_MARGIN = 12;
/** Acceptable final landing error after a jump, px (section 12: 2–4). */
const JUMP_TOLERANCE_PX = 3;
/** Max correction passes per jump — never loops on pathological layouts. */
const JUMP_MAX_CORRECTIONS = 3;
/** Settle-timeout fallback when `scrollend` never fires (600–800 ms). */
const JUMP_SETTLE_TIMEOUT_MS = 700;

/** Minimal CM surface for jump scrolling (accessed defensively). */
interface CmView extends CmViewLike {
	/**
	 * §五: the content origin. Needed to convert document space
	 * (`lineBlockAt`) into scroll space; Obsidian puts the inline title and
	 * the properties block between the two origins.
	 */
	contentDOM?: HTMLElement;
	lineBlockAt(pos: number): { top: number; height: number };
	/**
	 * §五: authoritative client coordinates of a rendered position. This
	 * is what makes a landing verdict trustworthy — everything else is an
	 * estimate. Optional: absent in stripped-down/mocked CM surfaces.
	 */
	coordsAtPos?(
		pos: number,
	): { top: number; bottom: number; left: number; right: number } | null;
	dispatch(spec: { effects: StateEffect<unknown> }): void;
}

/**
 * Per-MarkdownView orchestrator. Wires heading data (dual channel),
 * active-heading tracking, the margin rail view and magnification together.
 * The instance lives exactly as long as the outline is mounted in one view.
 */
export class GlideOutlineController {
	private readonly outlineView: GlideOutlineView;
	private readonly tracker: ActiveHeadingTracker;
	private readonly magnification: MagnificationController;
	/** Owns the lifecycle of rendered Markdown labels (Phase 7). */
	private readonly renderComponent = new Component();
	private items: HeadingItem[] = [];
	private renderedSourcePath: string | null = null;
	private contextPath: string;
	private contextMode: string;
	private appliedSettings: ReturnType<typeof settingsImpact>;
	private disposed = false;
	private editFrame = 0;
	private unsubscribeEditorUpdates: (() => void) | null = null;
	/** In-flight editor jump correction; a new jump cancels the old one. */
	private corrector: ScrollCorrector | null = null;
	private jumpRevision = 0;
	private previewJumpFrame = 0;
	private previewJumpWindow: Window | null = null;
	/**
	 * Reading-Mode headings we temporarily made focusable. They are
	 * Obsidian's nodes, so the attribute must never outlive us.
	 */
	private readonly previewFocusCleanups = new Map<HTMLElement, () => void>();

	constructor(
		private readonly view: MarkdownView,
		private readonly provider: HeadingProvider,
		private readonly getSettings: () => GlideOutlineSettings,
		editorUpdates?: EditorUpdateBridge,
		private readonly diagnostics: Diagnostics | null = null,
		/** On-demand perf capture (section 3); shared with magnification. */
		private readonly perf: PerfCapture | null = null,
		controls: OutlineControls = {},
	) {
		this.contextPath = view.file?.path ?? "";
		this.contextMode = view.getMode();
		this.appliedSettings = settingsImpact(getSettings());
		markColdStart("controllerAttachStart"); // §十三
		this.renderComponent.load();
		this.outlineView = new GlideOutlineView(
			view.contentEl,
			getSettings,
			{
				...controls,
				// Keyboard activation (Enter / Space, event.detail === 0).
				onJump: (item) => this.jumpTo(item),
				renderLabel: (labelEl, item) => this.renderLabel(labelEl, item),
				// Row geometry re-measured → magnification cache is stale.
				// Optional chaining: fires before `magnification` exists too.
				onMetricsChanged: () => this.magnification?.invalidate(),
			},
			this.perf,
		);
		this.magnification = new MagnificationController(
			this.outlineView,
			getSettings,
			this.diagnostics,
			// Pointer activation (pointerup lock, section 9/10).
			(item) => this.jumpTo(item),
			this.perf,
			() => {
				this.cancelPendingJump();
				if (view.getMode() === "preview") {
					return view.contentEl.querySelector<HTMLElement>(".markdown-preview-view");
				}
				return (view.editor as unknown as { cm?: CmView }).cm?.scrollDOM ?? null;
			},
		);
		this.tracker = new ActiveHeadingTracker(
			view,
			(key) => this.outlineView.setActiveKey(key),
			() => this.cancelPendingJump(),
		);
		// P0-2: consume the workspace-wide CM update feed, but only the
		// updates that belong to THIS view's editor (identity check).
		if (editorUpdates) {
			this.unsubscribeEditorUpdates = editorUpdates.subscribe((update) => {
				if (this.disposed) return;
				const cm = (this.view.editor as unknown as { cm?: unknown }).cm;
				if (!cm || update.view !== cm) return;
				this.tracker.handleEditorUpdate(update);
			});
		}
		this.refreshFromCache();
		markColdStart("controllerAttachEnd"); // §十三
	}

	/** Authoritative channel: metadata cache. */
	refreshFromCache(): void {
		if (this.disposed) return;
		const file = this.view.file;
		if (!file) {
			this.setItems([]);
			return;
		}
		this.setItems(this.provider.fromCache(file));
	}

	/** Live channel: parse the current editor text immediately. */
	refreshFromEditor(): void {
		if (this.disposed) return;
		this.setItems(this.provider.fromText(this.view.editor.getValue()));
	}

	handleEditorChange(editor: Editor, info: unknown): void {
		if (this.disposed) return;
		if (info !== this.view && editor !== this.view.editor) return;
		this.cancelPendingJump();
		// Coalesce bursts (IME, paste, multi-cursor edits) before reading
		// the full document. A matching cache snapshot supersedes the frame.
		const win = this.view.contentEl.ownerDocument.defaultView;
		if (!win) return this.refreshFromEditor();
		if (this.editFrame) return;
		const path = this.view.file?.path;
		this.editFrame = win.requestAnimationFrame(() => {
			this.editFrame = 0;
			if (path === this.view.file?.path && this.view.getMode() !== "preview") this.refreshFromEditor();
		});
	}

	private cancelEditFrame(): void {
		if (this.editFrame) this.view.contentEl.ownerDocument.defaultView?.cancelAnimationFrame(this.editFrame);
		this.editFrame = 0;
	}

	handleMetadataChanged(file: TFile, data?: string): void {
		if (this.disposed) return;
		if (file.path !== this.view.file?.path) return;
		// Cache events may lag live typing. Accept the authoritative parse
		// only when it describes the editor's current document snapshot.
		if (data !== undefined && this.view.getMode() !== "preview" &&
			data !== this.view.editor.getValue()) return;
		if (data !== undefined) this.cancelEditFrame();
		this.refreshFromCache();
	}

	/** Same view, different file (file-open) or mode switch (layout-change). */
	handleContextChange(reason: "file-change" | "mode-change" = "mode-change"): void {
		if (this.disposed) return;
		const path = this.view.file?.path ?? "";
		const mode = this.view.getMode();
		if (path !== this.contextPath || mode !== this.contextMode) {
			this.cancelPendingJump();
			this.cancelEditFrame();
			this.tracker.resetContext();
			this.restorePreviewTabindexes();
			this.contextPath = path;
			this.contextMode = mode;
		}
		// §十: leave a short-lived attribution note so a large scrollTop
		// swing caused by the context switch is classified correctly.
		this.magnification.noteContextChange(reason);
		this.refreshFromCache();
		this.tracker.schedule();
	}

	applySettings(): void {
		if (this.disposed) return;
		const next = settingsImpact(this.getSettings());
		const sourcePath = this.view.file?.path ?? "";
		const modelChanged = next.model !== this.appliedSettings.model || sourcePath !== this.renderedSourcePath;
		const geometryChanged = modelChanged || next.geometry !== this.appliedSettings.geometry;
		if (geometryChanged || next.appearance !== this.appliedSettings.appearance) {
			this.outlineView.applySettings(geometryChanged);
		}
		if (modelChanged) {
			this.outlineView.setItems(this.items, sourcePath);
			this.renderedSourcePath = sourcePath;
			this.tracker.setItems(this.outlineView.getItems());
		}
		this.appliedSettings = next;
		this.magnification.invalidate(geometryChanged);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.cancelEditFrame();
		this.cancelPendingJump();
		this.unsubscribeEditorUpdates?.();
		this.unsubscribeEditorUpdates = null;
		this.tracker.dispose();
		this.magnification.dispose();
		this.outlineView.dispose();
		this.restorePreviewTabindexes();
		this.renderComponent.unload();
	}

	/** Live snapshot for the "Copy Glide Outline diagnostics" command. */
	getDiagnosticsSnapshot(): Record<string, unknown> {
		return {
			viewMode: this.view.getMode(),
			filePath: this.view.file?.path ?? null,
			headingCount: this.items.length,
			visibleHeadingCount: this.outlineView.getItems().length,
			systemPrefersReducedMotion: this.prefersReducedMotion(),
			resolvedMotion: FULL_MOTION_STATE,
			rootClasses: this.outlineView.getRootClassList(),
			outlineViewport: this.outlineView.getViewportMetrics(),
			overflow: this.outlineView.getOverflowState(),
			// §八: collapsed active-heading follow — pending target, safe
			// band, and the outcome of the last positioning attempt.
			activeFollow: this.outlineView.getActiveFollowDiagnostics(),
			interactionTrace: this.magnification.getInteractionDiagnostics(),
			// §十一: read-only mount host mutation diagnostics.
			mountInstanceId: this.outlineView.getMountInstanceId(),
			mount: this.outlineView.getMountDiagnostics(),
		};
	}

	/**
	 * Render inline Markdown into a label element (Phase 7).
	 * Falls back to plain text when rendering fails for any reason.
	 */
	private renderLabel(labelEl: HTMLElement, item: HeadingItem): () => void {
		const sourcePath = this.view.file?.path ?? "";
		const component = this.renderComponent.addChild(new Component());
		let active = true;
		// §十三: label rendering is Obsidian's, not ours — this only times
		// it. A cold start that opens a note with a hundred rich headings
		// pays for a hundred of these before anything can settle, and that
		// cost was previously invisible in the trace.
		const startedAt = coldStartClock();
		MarkdownRenderer.render(
			this.view.app,
			item.displaySource,
			labelEl,
			sourcePath,
			component,
		)
			.then(() => {
				noteColdStartMarkdownLabel(coldStartClock() - startedAt);
			})
			.catch(() => {
				if (active) labelEl.textContent = item.text;
			});
		return () => {
			if (!active) return;
			active = false;
			this.renderComponent.removeChild(component);
		};
	}

	private setItems(items: HeadingItem[]): void {
		// Editor-change fires for every body keystroke. Parsing the current
		// text is cheap, but reconciling every row and scheduling a full
		// offsetHeight sweep is not. If heading identity, content and line
		// positions are all unchanged, the existing view/tracker snapshot is
		// already authoritative and no downstream work is needed.
		const sourcePath = this.view.file?.path ?? "";
		if (sourcePath === this.renderedSourcePath && sameHeadingItems(items, this.items)) return;
		this.renderedSourcePath = sourcePath;
		const keysChanged = !sameHeadingKeys(items, this.items);
		this.items = items;
		// Always push to the view: even when identities are unchanged, line
		// numbers may have shifted (view stores them for jumps via the model).
		this.outlineView.setItems(items, sourcePath);
		this.appliedSettings.model = settingsImpact(this.getSettings()).model;
		this.tracker.setItems(this.outlineView.getItems());
		if (keysChanged) this.magnification.invalidate();
	}

	private jumpTo(item: HeadingItem): void {
		if (this.disposed) return;
		if (this.editFrame) {
			this.cancelEditFrame();
			this.refreshFromEditor();
			const current = this.items.find(candidate => candidate.key === item.key);
			if (!current) return;
			item = current;
		}
		this.cancelPendingJump();
		// Motion is always full — smooth jumps everywhere.
		const behavior: ScrollBehavior = FULL_MOTION_STATE.smoothJump
			? "smooth"
			: "auto";

		if (this.view.getMode() === "preview") {
			// P0-2/P0-3: lock the target active for the duration of the
			// scroll so intermediate headings never flicker active.
			this.tracker.beginJump(item.key);
			this.jumpInPreview(item, behavior);
			return;
		}
		// Editor modes: the jump moves the cursor too, so the tracker arms a
		// one-shot cursor guard (the programmatic selectionSet must not be
		// mistaken for a user cursor move). Armed inside jumpInEditor where
		// the clamped target line is known.
		this.jumpInEditor(item, behavior);
	}

	/** One cancellation boundary for editor correction and preview retries. */
	private cancelPendingJump(): void {
		this.jumpRevision++;
		this.corrector?.dispose();
		this.corrector = null;
		if (this.previewJumpFrame) {
			this.previewJumpWindow?.cancelAnimationFrame(this.previewJumpFrame);
		}
		this.previewJumpFrame = 0;
		this.previewJumpWindow = null;
	}

	/** Also guards late callbacks if the host changes context before its event. */
	private captureJumpContext(): () => boolean {
		const revision = this.jumpRevision;
		const path = this.view.file?.path;
		const mode = this.view.getMode();
		const editor = this.view.editor;
		const getCm = () => (editor as unknown as { cm?: { state?: { doc?: unknown } } }).cm;
		const cm = getCm();
		const document = cm?.state?.doc;
		return () => !this.disposed && revision === this.jumpRevision &&
			path === this.view.file?.path && mode === this.view.getMode() &&
			editor === this.view.editor && cm === getCm() && document === cm?.state?.doc;
	}

	/**
	 * Editor-mode jump (P0-3). The CM6 `scrollIntoView` effect is the only
	 * primitive that is EXACT for virtualized documents: positions below
	 * the measured viewport are estimates, and CM resolves the effect
	 * inside its own measure cycle. `scrollDOM.scrollTo` on a raw
	 * `lineBlockAt().top` (the old code) can land hundreds of px off in
	 * long documents.
	 *
	 * Smooth mode animates toward the current estimate first, then
	 * dispatches the exact effect once the animation settles.
	 */
	private jumpInEditor(item: HeadingItem, behavior: ScrollBehavior): void {
		const editor = this.view.editor;
		const line = Math.min(item.line, Math.max(0, editor.lineCount() - 1));
		// Section 5/6: clicking an outline item moves the cursor to the
		// heading line and focuses the editor. The jump lock + cursor guard
		// are armed FIRST so the resulting selectionSet is recognized as
		// programmatic and does not interrupt the jump.
		this.tracker.beginEditorJump(item.key, line);
		try {
			editor.setCursor({ line, ch: 0 });
			editor.focus();
		} catch {
			// Editor detached mid-jump — scrolling below is still safe.
		}
		const cm = (editor as unknown as { cm?: CmView }).cm;
		if (cm && typeof cm.dispatch === "function" && cm.scrollDOM) {
			try {
				const offset = editor.posToOffset({ line, ch: 0 });
				this.startEditorCorrection(item, cm, offset, behavior);
				return;
			} catch {
				// CM internals shifted — fall through to the public API.
			}
		}
		editor.scrollIntoView(
			{ from: { line, ch: 0 }, to: { line, ch: 0 } },
			true,
		);
		this.diagnostics?.recordJump({
			headingKey: item.key,
			headingText: item.text,
			expectedLine: line,
			mode: "editor",
			behavior: behavior === "smooth" ? "smooth" : "auto",
			correctionCount: 0,
		});
	}

	private scrollEffect(offset: number): StateEffect<unknown> {
		return EditorView.scrollIntoView(offset, {
			y: "start",
			yMargin: JUMP_Y_MARGIN,
		});
	}

	/**
	 * Corrected editor jump (§四, 0.1.5). EVERY scroll of the jump —
	 * initial estimate AND all correction rounds — goes through
	 * `scrollTo({ behavior: "smooth" })`; a raw `scrollTop` write never
	 * happens. 0.1.4 animated the first scroll but applied corrections
	 * instantly, which is exactly the "sometimes smooth, sometimes
	 * teleports" bug this release fixes.
	 *
	 * The ScrollCorrector verifies each landing after the scroll settles
	 * (scrollend AND a 600–800 ms timeout fallback — whichever fires
	 * first, then two rAFs), re-corrects smoothly while the error exceeds
	 * the tolerance, and stops at the correction cap. The only remaining
	 * non-smooth path is the explicitly gated `instant-fallback` (CM's
	 * measure-driven `scrollIntoView` effect), reached ONLY when the
	 * landing cannot even be estimated (`strategy === "none"`) — a smooth
	 * scroll has no position to aim for then. It is recorded as
	 * `usedInstantFallback` and never taken for rendered targets.
	 */
	private startEditorCorrection(
		item: HeadingItem,
		cm: CmView,
		offset: number,
		behavior: ScrollBehavior,
	): void {
		this.corrector?.dispose();
		this.corrector = null;
		const scroller = cm.scrollDOM;
		const win = this.view.contentEl.ownerDocument.defaultView;
		const smooth = behavior === "smooth";
		const isCurrent = this.captureJumpContext();
		if (!win) {
			// Detached document — no timers available; jump uncorrected.
			cm.dispatch({ effects: this.scrollEffect(offset) });
			return;
		}
		const evaluate = (): JumpLandingEvaluation =>
			this.evaluateEditorLanding(cm, scroller, offset);

		const corrector = new ScrollCorrector({
			maxCorrections: JUMP_MAX_CORRECTIONS,
			timeoutMs: JUMP_SETTLE_TIMEOUT_MS,
			evaluate,
			requestScroll: (desiredScrollTop) => {
				if (!isCurrent()) return;
				try {
					// §四: the ONLY scroll primitive of the normal path.
					scroller.scrollTo({
						top: desiredScrollTop,
						behavior: "smooth",
					});
				} catch {
					// View detached mid-scroll — nothing left to correct.
				}
			},
			requestInstantFallback: () => {
				if (!isCurrent()) return;
				try {
					// Not measurable at all: CM's own effect can measure
					// its way there, which no smooth target could.
					cm.dispatch({ effects: this.scrollEffect(offset) });
				} catch {
					// View detached mid-scroll.
				}
			},
			done: (summary) => {
				if (this.corrector === corrector) this.corrector = null;
				this.diagnostics?.recordJump({
					headingKey: item.key,
					headingText: item.text,
					expectedLine: item.line,
					mode: "editor",
					behavior: smooth ? "smooth" : "auto",
					finalErrorPx: summary.finalErrorPx,
					correctionCount: summary.correctionCount,
					attempts: summary.attempts,
					settledBy: summary.settledBy,
					targetRenderedAtFinish: summary.targetRenderedAtFinish,
					reachedScrollBoundary: summary.reachedScrollBoundary,
					acceptedAsVisibleBoundaryLanding:
						summary.acceptedAsVisibleBoundaryLanding,
					finalViewportErrorPx:
						summary.finalViewportErrorPx ?? undefined,
					landingReason: summary.landingReason,
					animationConsistent: summary.animationConsistent,
					usedInstantFallback: summary.usedInstantFallback,
					correctionAttemptCount: summary.attempts.length,
				});
			},
			win,
			scroller,
		});
		this.corrector = corrector;
		corrector.start();
	}

	/**
	 * §五: read the CURRENT landing of `offset` in client space.
	 *
	 * `coordsAtPos` is the authority — it reports where the line actually
	 * rendered. When the target sits outside the rendered range CM returns
	 * null, and we fall back to document space, but only after converting
	 * it into scroll space with the real content origin (the conversion
	 * 0.1.3 omitted). Never throws: a detached view reports "settled" so
	 * the corrector stops instead of spinning.
	 */
	private evaluateEditorLanding(
		cm: CmView,
		scroller: HTMLElement,
		offset: number,
	): JumpLandingEvaluation {
		let scrollTop = 0;
		try {
			scrollTop = scroller.scrollTop;
			const scrollerRect = scroller.getBoundingClientRect();

			let targetClientTop: number | null = null;
			let targetClientBottom: number | null = null;
			if (typeof cm.coordsAtPos === "function") {
				const coords = cm.coordsAtPos(offset);
				if (coords && Number.isFinite(coords.top)) {
					targetClientTop = coords.top;
					targetClientBottom = Number.isFinite(coords.bottom)
						? coords.bottom
						: coords.top;
				}
			}

			let documentTop: number | null = null;
			try {
				documentTop = cm.lineBlockAt(offset).top;
			} catch {
				documentTop = null;
			}

			const contentOriginOffset = new EditorPositionAdapter(cm).contentOriginOffset();

			return {
				scrollTop,
				scrollHeight: scroller.scrollHeight,
				clientHeight: scroller.clientHeight,
				targetClientTop,
				desiredClientTop: scrollerRect.top + JUMP_Y_MARGIN,
				result: evaluateJumpLanding({
					targetClientTop,
					targetClientBottom,
					scrollerClientTop: scrollerRect.top,
					scrollerClientHeight: scroller.clientHeight,
					scrollTop,
					scrollHeight: scroller.scrollHeight,
					documentTop,
					contentOriginOffset,
					marginPx: JUMP_Y_MARGIN,
					tolerancePx: JUMP_TOLERANCE_PX,
				}),
			};
		} catch {
			return {
				scrollTop,
				scrollHeight: 0,
				clientHeight: 0,
				targetClientTop: null,
				desiredClientTop: null,
				result: {
					strategy: "none",
					targetRendered: false,
					viewportErrorPx: null,
					desiredScrollTop: scrollTop,
					clampedAtBoundary: false,
					deltaPx: 0,
					settled: true,
					acceptedAsVisibleBoundaryLanding: false,
				},
			};
		}
	}

	/**
	 * Reading-Mode jump (P0-4). Try the rendered element first (source-line
	 * or occurrence-aware match — repeated titles land on the RIGHT copy).
	 * Virtualized targets fall back to Obsidian's own line scrolling, then
	 * re-query on the next frame to correct onto the real element once the
	 * renderer has produced it.
	 */
	private jumpInPreview(item: HeadingItem, behavior: ScrollBehavior): void {
		this.diagnostics?.recordJump({
			headingKey: item.key,
			headingText: item.text,
			expectedLine: item.line,
			mode: "preview",
			behavior: behavior === "smooth" ? "smooth" : "auto",
			correctionCount: 0,
		});
		if (this.scrollPreviewToItem(item, behavior)) return;
		this.view.setEphemeralState({ line: item.line });
		const win = this.view.contentEl.ownerDocument.defaultView;
		if (!win) return;
		const isCurrent = this.captureJumpContext();
		this.previewJumpWindow = win;
		this.previewJumpFrame = win.requestAnimationFrame(() => {
			this.previewJumpFrame = 0;
			this.previewJumpWindow = null;
			if (!isCurrent()) return;
			this.scrollPreviewToItem(item, "auto");
		});
	}

	/** @returns true when the heading's element existed and was scrolled to. */
	private scrollPreviewToItem(
		item: HeadingItem,
		behavior: ScrollBehavior,
	): boolean {
		const previewEl = this.view.contentEl.querySelector<HTMLElement>(
			".markdown-preview-view",
		);
		if (!previewEl) return false;
		const modelIndex = this.items.indexOf(item);
		if (modelIndex < 0) return false;
		const match = matchPreviewHeadings(previewEl, this.items).find(
			(entry) => entry.modelIndex === modelIndex,
		);
		if (!match) return false;
		match.element.scrollIntoView({ behavior, block: "start" });
		this.focusPreviewHeading(match.element);
		return true;
	}

	/**
	 * Section 7: after a Reading-Mode jump the heading element receives
	 * real DOM focus (screen readers / keyboard users get a sensible
	 * position). Headings are not focusable by default, so a temporary
	 * `tabindex="-1"` is added and restored on blur — the tab order is
	 * never permanently altered. `preventScroll` keeps the smooth scroll
	 * already in flight untouched.
	 */
	private focusPreviewHeading(element: HTMLElement): void {
		const hadTabindex = element.hasAttribute("tabindex");
		if (!hadTabindex) element.setAttribute("tabindex", "-1");
		try {
			element.focus({ preventScroll: true });
		} catch {
			// Older environments without options support — best effort.
			try {
				element.focus();
			} catch {
				/* detached element — ignore */
			}
		}
		if (!hadTabindex) {
			// The heading belongs to Obsidian, not to us. Blur normally
			// cleans up, but a heading that never blurs (the pane is closed,
			// the plugin is disabled, Reading Mode re-renders) would keep our
			// attribute forever — so the undo is also registered as a
			// disposal, and whichever fires first wins.
			const restore = (): void => {
				element.removeEventListener("blur", restore);
				this.previewFocusCleanups.delete(element);
				if (element.getAttribute("tabindex") === "-1") element.removeAttribute("tabindex");
			};
			this.previewFocusCleanups.set(element, restore);
			element.addEventListener("blur", restore);
		}
	}

	/** Undo every `tabindex` we wrote onto Obsidian's own heading elements. */
	private restorePreviewTabindexes(): void {
		for (const cleanup of this.previewFocusCleanups.values()) cleanup();
	}

	private prefersReducedMotion(): boolean {
		const win = this.view.contentEl.ownerDocument.defaultView;
		return win?.matchMedia("(prefers-reduced-motion: reduce)").matches ?? false;
	}
}
