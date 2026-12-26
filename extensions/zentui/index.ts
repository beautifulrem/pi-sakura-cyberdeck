import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { syncColorMode } from "../shared/color";
import { describeConfigError } from "../shared/config-file";
import { isInteractiveTui } from "../shared/tui-context";
import {
	defaultConfig,
	getConfigPath,
	loadConfigWithDiagnostics,
	type PolishedTuiConfig,
	removeLegacyFixedEditorConfig,
	saveAnimationsPatch,
	saveColorSourcesPatch,
	saveContextStylePatch,
	saveExtensionStatusColorMode,
	saveExtensionStatusPlacement,
	saveFooterFormatPatch,
	saveFooterSegmentsPatch,
	saveGitBranchPatch,
	saveIconsModePatch,
	savePathDisplayPatch,
	saveSeparatorPatch,
	saveUiFeaturesPatch,
} from "./config";
import { installFooter } from "./footer";
import { invalidateSessionCaches, resolveConfiguredCompactionReserveTokens } from "./format";
import { emptyGitStatus } from "./git";
import { installComponents } from "./host-components";
import { LiveContextController } from "./live-context";
import { installSelectorBorderStyle } from "./selector-border";
import { SessionLifecycle } from "./session-lifecycle";
import { registerShellCallRenderer } from "./shell-call";
import { fixedEditorRemovedMessage, registerZentuiSettingsCommand } from "./settings-command";
import { createInitialState, type FooterState, syncState } from "./state";
import { applyThinkingLabel } from "./thinking-message";
import { registerThinkingTrail } from "./thinking-trail";
import { installCustomMessageStyle } from "./custom-message";
import { installToolExecutionStyle } from "./tool-execution";
import { createEditorInstallation } from "./editor-installation";
import { createFooterActivity } from "./footer-activity";
import { installUserMessageStyle } from "./user-message";

type ApplyUiResult = {
	editorBlocked: boolean;
};

type ActiveTuiLike = Pick<TUI, "invalidate" | "requestRender"> & { readonly mode?: unknown };

/**
 * Pi's fullscreen `ScrollView` subtracts 1 column only when `fullscreenScrollbar` is `"always"`.
 * Under the default `"auto"` mode, transcript children receive the full width `W` and the
 * transient scrollbar overlays column `W - 1`, overwriting the right border of framed cards.
 * Reserving 1 column ourselves in fullscreen `"auto"` keeps card frames closed and aligned with
 * `"always"` without width jitter as the scrollbar appears and fades.
 */
function transcriptRightInset(pi: ExtensionAPI, tui: ActiveTuiLike | undefined): number {
	const liveMode = typeof tui?.mode === "string" ? tui.mode : undefined;
	if (liveMode === "regular") return 0;

	let settings: { tuiMode?: unknown; fullscreenScrollbar?: unknown } | undefined;
	if (typeof (pi as { getSettings?: unknown }).getSettings === "function") {
		try {
			const raw = pi.getSettings();
			if (raw && typeof raw === "object") settings = raw;
		} catch {
			// Older or restricted host: fall back to live TUI mode below.
		}
	}

	const tuiMode =
		liveMode ?? (settings ? (settings.tuiMode === "regular" ? "regular" : "fullscreen") : undefined);
	if (tuiMode !== "fullscreen") return 0;

	const scrollbar = settings?.fullscreenScrollbar;
	return scrollbar === "always" || scrollbar === "hidden" ? 0 : 1;
}

function configuredCompactionReserveTokens(
	pi: ExtensionAPI,
	model: ExtensionContext["model"],
): number | undefined {
	if (typeof (pi as { getSettings?: unknown }).getSettings !== "function") return undefined;
	try {
		return resolveConfiguredCompactionReserveTokens(pi.getSettings(), model);
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	const state: FooterState = createInitialState(emptyGitStatus());
	const sessionLifecycle = new SessionLifecycle();

	let currentConfig: PolishedTuiConfig = defaultConfig;
	let activeCtx: ExtensionContext | undefined;
	let activeTheme: Theme | undefined;
	/** Pi's TUI, as seen by our footer or editor factory; needed to drop cached renders and inspect mode. */
	let activeTui: ActiveTuiLike | undefined;
	let requestFooterRender: (() => void) | undefined;
	let syncFooterAnimation: (() => void) | undefined;
	let getActiveExtensionStatuses: () => ReadonlyMap<string, string> = () => new Map();
	let cleanupPrototypePatches: () => void = () => {};
	let footerInstalled = false;
	/** Identifies the current footer install, so a stale instance's dispose cannot release it. */
	let footerToken = 0;
	let prototypePatchesInstalled = false;
	let agentWorking = false;
	/** A blocking extension dialog is open; the footer pulse pauses while Pi waits for input. */
	let uiPromptActive = false;
	let lastConfigProblem: string | undefined;
	let fixedEditorNoticeShown = false;
	let lastSyncedTheme: Theme | undefined;
	let lastSyncedThemeFgAnsi: unknown;
	let lastSyncedThemeColorMode: unknown;

	const refresh = () => {
		if (sessionLifecycle.isCurrent()) requestFooterRender?.();
	};
	const liveContext = new LiveContextController(sessionLifecycle, refresh);
	const resetSyncedTheme = () => {
		lastSyncedTheme = undefined;
		lastSyncedThemeFgAnsi = undefined;
		lastSyncedThemeColorMode = undefined;
	};
	const syncColorModeIfThemeChanged = (theme: Theme | undefined) => {
		if (!theme) return;
		let fgAnsi: unknown;
		let reportedMode: unknown;
		try {
			fgAnsi = (theme as unknown as { fgAnsi?: unknown }).fgAnsi;
		} catch {
			fgAnsi = undefined;
		}
		try {
			reportedMode = typeof theme.getColorMode === "function" ? theme.getColorMode() : undefined;
		} catch {
			reportedMode = undefined;
		}
		if (
			theme !== lastSyncedTheme ||
			fgAnsi !== lastSyncedThemeFgAnsi ||
			reportedMode !== lastSyncedThemeColorMode
		) {
			lastSyncedTheme = theme;
			lastSyncedThemeFgAnsi = fgAnsi;
			lastSyncedThemeColorMode = reportedMode;
			syncColorMode(theme);
		}
	};
	const getActiveTheme = (): Theme | undefined => {
		const theme = activeCtx?.ui.theme ?? activeTheme;
		syncColorModeIfThemeChanged(theme);
		return theme;
	};
	const getCurrentConfig = () => currentConfig;

	// Public, display-only markdown transformer (Pi >= 0.87.1): compress visible thinking
	// blocks into a compact trail. Registered once; toggling the feature is read live.
	registerThinkingTrail(pi, () => currentConfig.features.thinkingTrail);
	registerShellCallRenderer(pi, () => currentConfig.features.messageStyle);

	const activity = createFooterActivity(state, sessionLifecycle, refresh);
	const editor = createEditorInstallation({
		getTheme: getActiveTheme,
		getConfig: getCurrentConfig,
		getMeta: () => ({ modelLabel: state.modelLabel, providerLabel: state.providerLabel }),
		getThinkingLevel: () => (sessionLifecycle.isCurrent() ? pi.getThinkingLevel() : "off"),
		onMount: (tui) => {
			activeTui = tui;
		},
	});

	const refreshInteractiveState = (ctx: ExtensionContext, project = false) => {
		if (!sessionLifecycle.isCurrent() || !isInteractiveTui(ctx)) return;
		reconcileEditor(ctx);
		syncState(state, ctx);
		if (project) activity.schedule(ctx);
		refresh();
	};

	const installPrototypePatches = (ctx: ExtensionContext) => {
		if (prototypePatchesInstalled) return;
		// Pi clones all settings on each read. Share only the inset across cards
		// rendered synchronously, then recheck the scrollbar on the next turn.
		let fullscreenInset: number | undefined;
		const getTranscriptRightInset = () => {
			if (activeTui?.mode !== "fullscreen") return transcriptRightInset(pi, activeTui);
			if (fullscreenInset === undefined) {
				fullscreenInset = transcriptRightInset(pi, activeTui);
				queueMicrotask(() => {
					fullscreenInset = undefined;
				});
			}
			return fullscreenInset;
		};
		const cleanup = installComponents([
			() => installSelectorBorderStyle(getActiveTheme),
			() => installUserMessageStyle(getActiveTheme, getCurrentConfig, getTranscriptRightInset),
			() => installToolExecutionStyle(getActiveTheme, getTranscriptRightInset),
			() => installCustomMessageStyle(getActiveTheme, getTranscriptRightInset),
		]);
		cleanupPrototypePatches = () => {
			try {
				cleanup();
			} catch {
				// All disposers have been attempted. Session shutdown must still finish.
			}
		};
		prototypePatchesInstalled = true;
		applyThinkingLabel(ctx);
	};

	const uninstallPrototypePatches = (ctx?: ExtensionContext) => {
		const wasInstalled = prototypePatchesInstalled;
		const cleanup = cleanupPrototypePatches;
		cleanupPrototypePatches = () => {};
		prototypePatchesInstalled = false;
		cleanup();
		if (wasInstalled && ctx) applyThinkingLabel(ctx, false);
	};

	/** The footer is off screen (removed, or replaced by another extension): stop feeding it. */
	const releaseFooterState = () => {
		activity.stop();
		footerInstalled = false;
		requestFooterRender = undefined;
		syncFooterAnimation = undefined;
		getActiveExtensionStatuses = () => new Map();
	};

	const installStatusLine = (ctx: ExtensionContext) => {
		if (footerInstalled) return;
		const token = ++footerToken;
		installFooter(ctx, state, getCurrentConfig, {
			setRequestRender: (fn) => {
				if (token === footerToken) requestFooterRender = fn;
			},
			scheduleProjectRefresh: () => {
				if (token === footerToken) activity.schedule(ctx);
			},
			setExtensionStatusesGetter(fn) {
				if (token === footerToken) getActiveExtensionStatuses = fn ?? (() => new Map());
			},
			getLiveContext: () => liveContext.get(),
			getCompactionReserveTokens: (model) => configuredCompactionReserveTokens(pi, model),
			onMount: (tui) => {
				if (token === footerToken) activeTui = tui;
			},
			beforeRender: () => {
				getActiveTheme();
			},
			isAgentWorking: () => agentWorking && !uiPromptActive,
			setAnimationSync: (fn) => {
				if (token === footerToken) syncFooterAnimation = fn;
			},
			// Pi disposes our footer when any extension calls setFooter. Without this the
			// timers and probes kept running for an invisible footer and re-enabling did nothing.
			onDisposed: () => {
				if (token !== footerToken) return;
				footerToken += 1;
				releaseFooterState();
			},
		});
		footerInstalled = true;
		activity.configure(ctx, currentConfig);
		refresh();
	};

	const uninstallStatusLine = (ctx: ExtensionContext) => {
		const owned = footerInstalled;
		footerToken += 1;
		releaseFooterState();
		// Clearing restores Pi's footer: only do it while the footer is still ours.
		if (owned) ctx.ui.setFooter(undefined);
	};

	/**
	 * `claimFooter`: install our footer if it is missing. Only session start and an explicit
	 * status-line enable claim it; once another extension has replaced it, other settings
	 * changes must not silently take it back.
	 */
	const applyConfiguredUi = (ctx: ExtensionContext, claimFooter: boolean): ApplyUiResult => {
		const result: ApplyUiResult = { editorBlocked: false };
		if (!isInteractiveTui(ctx)) return result;
		activeTheme = ctx.ui.theme;
		syncColorModeIfThemeChanged(activeTheme);

		if (currentConfig.features.messageStyle) installPrototypePatches(ctx);
		else if (prototypePatchesInstalled) uninstallPrototypePatches(ctx);

		result.editorBlocked = currentConfig.features.editor ? !editor.install(ctx) : !editor.uninstall(ctx);

		if (currentConfig.features.statusLine) {
			if (claimFooter) installStatusLine(ctx);
		} else if (footerInstalled) {
			uninstallStatusLine(ctx);
		}
		return result;
	};

	/** Adopt a new config: re-plan probes/timers/animation and repaint immediately. */
	const applyConfig = (next: PolishedTuiConfig) => {
		currentConfig = next;
		syncFooterAnimation?.();
		if (activeCtx && footerInstalled) activity.configure(activeCtx, next);
		refresh();
	};

	const loadConfigForSession = (ctx: ExtensionContext) => {
		const loaded = loadConfigWithDiagnostics();
		currentConfig = loaded.config;
		// RPC/print sessions still need the saved values (e.g. `/zentui thinking toggle` saves
		// a toggle of them); notices and the one-time migration stay with the TUI as before.
		if (!isInteractiveTui(ctx)) return;
		if (loaded.problem && loaded.problem !== lastConfigProblem) {
			ctx.ui.notify(
				`Zentui config is invalid, using defaults (settings changes are not saved until it is fixed): ${loaded.problem}`,
				"warning",
			);
		}
		lastConfigProblem = loaded.problem;
		if (loaded.hasLegacyFixedEditor && !fixedEditorNoticeShown) {
			fixedEditorNoticeShown = true;
			try {
				// One-time migration so the block (and any notice) is not repeated on every launch.
				currentConfig = removeLegacyFixedEditorConfig();
			} catch (error) {
				ctx.ui.notify(
					`Zentui could not update ${getConfigPath()} (${describeConfigError(error)}). Remove the obsolete fixedEditor key manually.`,
					"warning",
				);
			}
			if (loaded.legacyFixedEditorEnabled) {
				let tuiMode: string | undefined;
				try {
					tuiMode = pi.getSettings()?.tuiMode ?? "fullscreen";
				} catch {
					// Older hosts without getSettings(): use the generic message.
				}
				ctx.ui.notify(fixedEditorRemovedMessage(tuiMode), "info");
			}
		}
	};

	const teardownPreviousUi = (previousCtx: ExtensionContext, nextCtx: ExtensionContext | undefined) => {
		const sameCtx = previousCtx === nextCtx;
		uninstallPrototypePatches(previousCtx);
		if (footerInstalled && (!sameCtx || !currentConfig.features.statusLine)) {
			uninstallStatusLine(previousCtx);
		} else {
			footerToken += 1;
			releaseFooterState();
		}
		if (!sameCtx || !currentConfig.features.editor) editor.uninstall(previousCtx);
		editor.forget();
	};

	const installUi = (ctx: ExtensionContext) => {
		const previousCtx = activeCtx;
		const previousTuiCtx = previousCtx && isInteractiveTui(previousCtx) ? previousCtx : undefined;

		if (!isInteractiveTui(ctx)) {
			if (previousTuiCtx) teardownPreviousUi(previousTuiCtx, undefined);
			activeCtx = undefined;
			activeTheme = undefined;
			activeTui = undefined;
			resetSyncedTheme();
			return;
		}

		teardownPreviousUi(previousTuiCtx ?? ctx, ctx);

		activeCtx = ctx;
		activeTheme = ctx.ui.theme;
		resetSyncedTheme();
		syncColorModeIfThemeChanged(ctx.ui.theme);
		syncState(state, ctx);
		applyConfiguredUi(ctx, true);
		refresh();
	};

	const reconcileEditor = (ctx: ExtensionContext) => {
		if (!sessionLifecycle.isCurrent() || !isInteractiveTui(ctx) || !currentConfig.features.editor) return;
		if (!editor.isCurrent(ctx) && editor.install(ctx)) refresh();
	};

	/** Idempotent: the lifecycle guard makes repeated shutdowns no-ops. */
	const cleanupUi = (ctx?: ExtensionContext) => {
		if (!ctx || !sessionLifecycle.isCurrent()) return;
		sessionLifecycle.shutdown();
		agentWorking = false;
		uiPromptActive = false;
		try {
			uninstallPrototypePatches(isInteractiveTui(ctx) ? ctx : undefined);
			if (isInteractiveTui(ctx)) {
				try {
					uninstallStatusLine(ctx);
				} finally {
					editor.uninstall(ctx);
				}
			}
		} finally {
			footerToken += 1;
			releaseFooterState();
			editor.forget();
			activeTheme = undefined;
			activeTui = undefined;
			activeCtx = undefined;
			resetSyncedTheme();
			requestFooterRender = undefined;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		sessionLifecycle.start();
		liveContext.clear();
		agentWorking = false;
		uiPromptActive = false;
		state.sessionStartEpoch = Date.now();
		invalidateSessionCaches();
		loadConfigForSession(ctx);
		installUi(ctx);
		sessionLifecycle.defer(() => reconcileEditor(ctx));
	});

	// Pi awaits every session_start handler before discovering resources. Unlike a
	// timed settle window, this also catches editors installed after slow startup work.
	pi.on("resources_discover", (_event, ctx) => {
		reconcileEditor(ctx);
	});

	registerZentuiSettingsCommand(pi, {
		sessionLifecycle,
		getConfig: getCurrentConfig,
		setColorSources: (patch) => applyConfig(saveColorSourcesPatch(patch)),
		setUiFeatures(patch, ctx) {
			const thinkingTrail = currentConfig.features.thinkingTrail;
			applyConfig(saveUiFeaturesPatch(patch));
			const result = applyConfiguredUi(ctx, patch.statusLine === true);
			// Pi's Markdown caches lines by text+width and re-runs transformers only on a miss:
			// displayed thinking keeps its old form unless every component is invalidated.
			if (currentConfig.features.thinkingTrail !== thinkingTrail && sessionLifecycle.isCurrent()) {
				activeTui?.invalidate();
				activeTui?.requestRender();
			}
			return {
				applied: !(patch.editor !== undefined && result.editorBlocked),
				reason: result.editorBlocked
					? "another extension is currently managing the editor; reload Pi to apply this change"
					: undefined,
			};
		},
		setFooterSegments: (patch) => applyConfig(saveFooterSegmentsPatch(patch)),
		setFooterFormat: (value) => applyConfig(saveFooterFormatPatch(value)),
		setIconMode: (mode) => applyConfig(saveIconsModePatch(mode)),
		setContextStyle: (style) => applyConfig(saveContextStylePatch(style)),
		setSeparator: (separator) => applyConfig(saveSeparatorPatch(separator)),
		setPathDisplay: (patch) => applyConfig(savePathDisplayPatch(patch)),
		setGitBranch: (patch) => applyConfig(saveGitBranchPatch(patch)),
		getActiveExtensionStatuses() {
			return getActiveExtensionStatuses();
		},
		setExtensionStatusPlacement: (key, placement) =>
			applyConfig(saveExtensionStatusPlacement(key, placement)),
		setExtensionStatusColorMode: (key, colorMode) =>
			applyConfig(saveExtensionStatusColorMode(key, colorMode)),
		setAnimations: (patch) => applyConfig(saveAnimationsPatch(patch)),
		requestRender: refresh,
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		liveContext.clear();
		cleanupUi(ctx);
	});

	const syncInteractiveState = (_event: unknown, ctx: ExtensionContext) => {
		refreshInteractiveState(ctx);
	};
	const syncInteractiveAndProjectState = (_event: unknown, ctx: ExtensionContext) => {
		refreshInteractiveState(ctx, true);
	};
	const syncAfterHistoryChange = (_event: unknown, ctx: ExtensionContext) => {
		invalidateSessionCaches();
		refreshInteractiveState(ctx, true);
	};

	pi.on("agent_start", (event, ctx) => {
		liveContext.clear();
		agentWorking = true;
		syncFooterAnimation?.();
		syncInteractiveState(event, ctx);
	});
	pi.on("agent_end", (event, ctx) => {
		liveContext.clear();
		agentWorking = false;
		syncFooterAnimation?.();
		syncInteractiveAndProjectState(event, ctx);
	});
	pi.on("agent_settled", () => {
		liveContext.clear();
		agentWorking = false;
		uiPromptActive = false;
		syncFooterAnimation?.();
	});
	pi.on("ui_prompt_start", () => {
		uiPromptActive = true;
		syncFooterAnimation?.();
	});
	pi.on("ui_prompt_end", () => {
		uiPromptActive = false;
		syncFooterAnimation?.();
	});
	pi.on("model_select", (event, ctx) => {
		liveContext.clear();
		syncInteractiveState(event, ctx);
	});
	pi.on("thinking_level_select", syncInteractiveState);
	pi.on("message_update", (event) => {
		liveContext.update(event.message);
	});
	pi.on("message_end", (event, ctx) => {
		// Pi notifies extensions before persisting a successful message, so retain its live
		// context until agent_end; failed messages clear immediately instead of showing stale usage.
		if (
			event.message.role === "assistant" &&
			(event.message.stopReason === "error" || event.message.stopReason === "aborted")
		) {
			liveContext.clear();
		}
		syncAfterHistoryChange(event, ctx);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		liveContext.clear();
		syncInteractiveState(event, ctx);
	});
	pi.on("tool_execution_end", syncInteractiveAndProjectState);
	pi.on("session_compact", (event, ctx) => {
		liveContext.clear();
		syncAfterHistoryChange(event, ctx);
	});
	pi.on("session_tree", (event, ctx) => {
		liveContext.clear();
		syncAfterHistoryChange(event, ctx);
	});
}
