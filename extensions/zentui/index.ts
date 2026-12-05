import type {
	ExtensionAPI,
	ExtensionContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { syncColorMode } from "../shared/color";
import { isInteractiveTui } from "../shared/tui-context";
import {
	type AnimationsConfig,
	type ColorSourcesConfig,
	type ContextStyle,
	defaultConfig,
	type ExtensionStatusColorMode,
	type ExtensionStatusPlacement,
	type FooterSegmentsConfig,
	type GitBranchConfig,
	type IconMode,
	loadConfigWithDiagnostics,
	type PathDisplayConfig,
	type PolishedTuiConfig,
	removeLegacyFixedEditorConfig,
	type SeparatorStyle,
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
	type UiFeaturesConfig,
} from "./config";
import { installFooter } from "./footer";
import {
	invalidateSessionCaches,
	resolveConfiguredCompactionReserveTokens,
} from "./format";
import { emptyGitStatus, readGitStatus } from "./git";
import { LiveContextController } from "./live-context";
import { readPackageVersionResult } from "./package-version";
import {
	createProjectRefreshScheduler,
	type ProjectProbePlan,
	planProjectProbes,
	type ScheduleProjectRefreshOptions,
	type StopProjectRefreshInterval,
	startProjectRefreshInterval,
} from "./project-refresh";
import { applyProjectRefreshToState } from "./project-state";
import { readRuntimeInfo } from "./runtime";
import { installSelectorBorderStyle } from "./selector-border";
import { SessionLifecycle } from "./session-lifecycle";
import { registerShellCallRenderer } from "./shell-call";
import { fixedEditorRemovedMessage, registerZentuiSettingsCommand } from "./settings-command";
import { createInitialState, type FooterState, syncState } from "./state";
import { applyThinkingLabel } from "./thinking-message";
import { registerThinkingTrail } from "./thinking-trail";
import { installCustomMessageStyle } from "./custom-message";
import { installToolExecutionStyle } from "./tool-execution";
import { PolishedEditor, WrappedPolishedEditor } from "./ui";
import { installUserMessageStyle } from "./user-message";

// Pack-unique keys so upstream pi-zentui and pi-sakura-cyberdeck never mistake each other's factories.
const ZENTUI_EDITOR_FACTORY = Symbol.for("pi-sakura-cyberdeck.zentui.editor-factory");
const ZENTUI_EDITOR_BASE_FACTORY = Symbol.for("pi-sakura-cyberdeck.zentui.editor-base-factory");

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

type ZentuiEditorFactory = EditorFactory & {
	[ZENTUI_EDITOR_FACTORY]?: true;
	[ZENTUI_EDITOR_BASE_FACTORY]?: EditorFactory;
};

type ApplyUiResult = {
	editorBlocked: boolean;
};

type EditorInstallMode = "none" | "standalone" | "wrapper";

function isZentuiEditorFactory(factory: EditorFactory | undefined): boolean {
	return Boolean((factory as ZentuiEditorFactory | undefined)?.[ZENTUI_EDITOR_FACTORY]);
}

function getZentuiEditorBaseFactory(factory: EditorFactory | undefined): EditorFactory | undefined {
	return (factory as ZentuiEditorFactory | undefined)?.[ZENTUI_EDITOR_BASE_FACTORY];
}

/** Probes run git / version managers inside the project; skip them when the user declined trust. */
function isProjectTrusted(ctx: ExtensionContext): boolean {
	try {
		const check = (ctx as { isProjectTrusted?: () => boolean }).isProjectTrusted;
		return typeof check === "function" ? check.call(ctx) !== false : true;
	} catch {
		return true;
	}
}

function sameProjectProbes(a: ProjectProbePlan, b: ProjectProbePlan): boolean {
	if (a.runtime !== b.runtime || a.packageVersion !== b.packageVersion) return false;
	if (!a.git && !b.git) return true;
	if (!a.git || !b.git) return false;
	return (
		a.git.readStatus === b.git.readStatus &&
		a.git.readState === b.git.readState &&
		a.git.readExactTag === b.git.readExactTag &&
		a.git.readMetrics === b.git.readMetrics &&
		a.git.ignoreSubmodules === b.git.ignoreSubmodules
	);
}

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
	/** Bumped on every config change; keys the probe plan below. */
	let configVersion = 0;
	let probePlan: { version: number; plan: ProjectProbePlan } | undefined;
	let activeCtx: ExtensionContext | undefined;
	let activeTheme: Theme | undefined;
	/** Pi's TUI, as seen by our footer or editor factory; needed to drop cached renders and inspect mode. */
	let activeTui: ActiveTuiLike | undefined;
	let requestFooterRender: (() => void) | undefined;
	let syncFooterAnimation: (() => void) | undefined;
	let getActiveExtensionStatuses: () => ReadonlyMap<string, string> = () => new Map();
	let stopRefreshInterval: StopProjectRefreshInterval = () => {};
	let cleanupPrototypePatches: () => void = () => {};
	let footerInstalled = false;
	/** Identifies the current footer install, so a stale instance's dispose cannot release it. */
	let footerToken = 0;
	let editorInstalled = false;
	let editorInstallMode: EditorInstallMode = "none";
	let installedEditorFactory: EditorFactory | undefined;
	let wrappedEditorFactory: EditorFactory | undefined;
	let prototypePatchesInstalled = false;
	let clockTimer: ReturnType<typeof setTimeout> | undefined;
	let lastProjectCwd: string | undefined;
	let lastScheduledProjectCwd: string | undefined;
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
	const makeLiveThemeGetter = (fallbackTheme: Theme): (() => Theme) => () =>
		getActiveTheme() ?? fallbackTheme;
	const getCurrentConfig = () => currentConfig;

	// Public, display-only markdown transformer (Pi >= 0.87.1): compress visible thinking
	// blocks into a compact trail. Registered once; toggling the feature is read live.
	registerThinkingTrail(pi, () => currentConfig.features.thinkingTrail);
	registerShellCallRenderer(pi, () => currentConfig.features.messageStyle);
	const getThinkingLevel = () =>
		sessionLifecycle.isCurrent() ? pi.getThinkingLevel() : ("off" as const);
	const getProbePlan = (): ProjectProbePlan => {
		if (probePlan?.version !== configVersion) {
			probePlan = { version: configVersion, plan: planProjectProbes(currentConfig) };
		}
		return probePlan.plan;
	};

	type ProjectRefreshTarget = { cwd: string; generation: number; trusted: boolean };
	const refreshProjectState = async (
		{ cwd, generation, trusted }: ProjectRefreshTarget,
		signal: AbortSignal,
	) => {
		if (signal.aborted || !sessionLifecycle.isCurrent(generation)) return;
		if (!trusted) {
			// Untrusted project: no subprocesses, no manifest reads; show nothing stale.
			lastProjectCwd = applyProjectRefreshToState(state, {
				cwd,
				previousCwd: lastProjectCwd,
				git: { kind: "not_a_repo" },
				runtime: { kind: "ok", runtime: undefined },
				packageVersion: { kind: "ok", result: null },
			});
			return;
		}
		const plan = getProbePlan();
		const [git, runtime, packageVersion] = await Promise.all([
			plan.git ? readGitStatus(cwd, { ...plan.git, signal }) : undefined,
			plan.runtime ? readRuntimeInfo(cwd, { signal }) : undefined,
			plan.packageVersion ? readPackageVersionResult(cwd, { signal }) : undefined,
		]);
		if (signal.aborted || !sessionLifecycle.isCurrent(generation)) return;
		lastProjectCwd = applyProjectRefreshToState(state, {
			cwd,
			previousCwd: lastProjectCwd,
			git,
			runtime,
			packageVersion,
		});
	};

	const projectRefreshScheduler = createProjectRefreshScheduler(refreshProjectState, refresh);
	const scheduleProjectRefresh = (
		ctx: ExtensionContext,
		options?: ScheduleProjectRefreshOptions,
	) => {
		const generation = sessionLifecycle.currentGeneration();
		if (!sessionLifecycle.isCurrent(generation) || !footerInstalled) return;
		const plan = getProbePlan();
		if (!plan.git && !plan.runtime && !plan.packageVersion) return;
		const cwdChanged = lastScheduledProjectCwd !== undefined && lastScheduledProjectCwd !== ctx.cwd;
		lastScheduledProjectCwd = ctx.cwd;
		projectRefreshScheduler.schedule(
			{ cwd: ctx.cwd, generation, trusted: isProjectTrusted(ctx) },
			cwdChanged ? { ...options, force: true } : options,
		);
	};

	const refreshInteractiveState = (ctx: ExtensionContext, project = false) => {
		if (!sessionLifecycle.isCurrent() || !isInteractiveTui(ctx)) return;
		reconcileEditor(ctx);
		syncState(state, ctx);
		if (project) scheduleProjectRefresh(ctx);
		refresh();
	};

	const stopProjectRefresh = () => {
		stopRefreshInterval();
		stopRefreshInterval = () => {};
		lastScheduledProjectCwd = undefined;
		projectRefreshScheduler.stop();
	};

	const restartProjectRefreshInterval = (ctx: ExtensionContext) => {
		stopRefreshInterval();
		stopRefreshInterval = () => {};
		const plan = getProbePlan();
		if (!footerInstalled || (!plan.git && !plan.runtime && !plan.packageVersion)) return;
		stopRefreshInterval = startProjectRefreshInterval(currentConfig.projectRefreshIntervalMs, () =>
			scheduleProjectRefresh(ctx),
		);
	};

	const stopClockTimer = () => {
		if (clockTimer) clearTimeout(clockTimer);
		clockTimer = undefined;
	};

	/**
	 * One self-rescheduling timeout, only while time/duration is visible: wakes at
	 * the next minute boundary for HH:MM, or when the duration label changes
	 * (every second below one hour, every minute after).
	 */
	const startClockTimer = () => {
		stopClockTimer();
		const generation = sessionLifecycle.currentGeneration();
		if (
			!sessionLifecycle.isCurrent(generation) ||
			!footerInstalled ||
			!currentConfig.features.statusLine
		) {
			return;
		}
		const { clock, duration } = getProbePlan();
		if (!clock && !duration) return;
		const schedule = () => {
			if (!sessionLifecycle.isCurrent(generation) || !footerInstalled) return;
			const now = Date.now();
			let delay = Number.POSITIVE_INFINITY;
			if (clock) delay = 60_000 - (now % 60_000);
			if (duration && state.sessionStartEpoch && Number.isFinite(state.sessionStartEpoch)) {
				const elapsed = Math.max(0, now - state.sessionStartEpoch);
				const step = elapsed < 3_600_000 ? 1_000 : 60_000;
				delay = Math.min(delay, step - (elapsed % step));
			}
			if (!Number.isFinite(delay)) return;
			clockTimer = setTimeout(
				() => {
					clockTimer = undefined;
					if (!sessionLifecycle.isCurrent(generation) || !footerInstalled) return;
					refresh();
					schedule();
				},
				Math.max(50, delay + 20),
			);
			clockTimer.unref?.();
		};
		schedule();
	};

	const installPrototypePatches = (ctx: ExtensionContext) => {
		if (prototypePatchesInstalled) return;
		const disposers: Array<() => void> = [];
		const tryInstall = (install: () => () => void) => {
			try {
				disposers.push(install());
			} catch {
				// Host prototype method missing or changed: keep remaining surfaces & session startup intact.
			}
		};
		const getTranscriptRightInset = () => transcriptRightInset(pi, activeTui);
		tryInstall(() => installSelectorBorderStyle(getActiveTheme, getCurrentConfig));
		tryInstall(() => installUserMessageStyle(getActiveTheme, getCurrentConfig, getTranscriptRightInset));
		tryInstall(() => installToolExecutionStyle(getActiveTheme, getTranscriptRightInset));
		tryInstall(() => installCustomMessageStyle(getActiveTheme, getTranscriptRightInset));
		cleanupPrototypePatches = () => {
			for (let i = disposers.length - 1; i >= 0; i -= 1) {
				try {
					disposers[i]?.();
				} catch {
					// Continue restoring remaining prototypes even if one disposer fails.
				}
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

	const editorMeta = () => ({
		modelLabel: state.modelLabel,
		providerLabel: state.providerLabel,
	});

	const makeEditorFactory = (ctx: ExtensionContext): ZentuiEditorFactory => {
		const liveTheme = makeLiveThemeGetter(ctx.ui.theme);
		const factory = ((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => {
			activeTui = tui;
			return new PolishedEditor(
				tui,
				theme,
				keybindings,
				liveTheme,
				getCurrentConfig,
				editorMeta,
				getThinkingLevel,
			);
		}) as ZentuiEditorFactory;
		factory[ZENTUI_EDITOR_FACTORY] = true;
		return factory;
	};

	const makeWrappedEditorFactory = (
		ctx: ExtensionContext,
		baseFactory: EditorFactory,
	): ZentuiEditorFactory => {
		const liveTheme = makeLiveThemeGetter(ctx.ui.theme);
		const factory = ((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => {
			activeTui = tui;
			return new WrappedPolishedEditor(
				baseFactory(tui, theme, keybindings),
				liveTheme,
				getCurrentConfig,
				editorMeta,
				getThinkingLevel,
			);
		}) as ZentuiEditorFactory;
		factory[ZENTUI_EDITOR_FACTORY] = true;
		factory[ZENTUI_EDITOR_BASE_FACTORY] = baseFactory;
		return factory;
	};

	const resetEditorTracking = () => {
		wrappedEditorFactory = undefined;
		installedEditorFactory = undefined;
		editorInstallMode = "none";
		editorInstalled = false;
	};

	const installEditor = (ctx: ExtensionContext): boolean => {
		const currentFactory = ctx.ui.getEditorComponent();
		if (currentFactory && currentFactory === installedEditorFactory) {
			editorInstalled = true;
			return true;
		}

		const currentZentuiBaseFactory = getZentuiEditorBaseFactory(currentFactory);
		let nextFactory: ZentuiEditorFactory;
		if (currentFactory && isZentuiEditorFactory(currentFactory)) {
			wrappedEditorFactory = currentZentuiBaseFactory;
			nextFactory = currentZentuiBaseFactory
				? makeWrappedEditorFactory(ctx, currentZentuiBaseFactory)
				: makeEditorFactory(ctx);
			editorInstallMode = currentZentuiBaseFactory ? "wrapper" : "standalone";
		} else if (currentFactory) {
			wrappedEditorFactory = currentFactory;
			nextFactory = makeWrappedEditorFactory(ctx, currentFactory);
			editorInstallMode = "wrapper";
		} else {
			wrappedEditorFactory = undefined;
			nextFactory = makeEditorFactory(ctx);
			editorInstallMode = "standalone";
		}
		ctx.ui.setEditorComponent(nextFactory);
		installedEditorFactory = nextFactory;
		editorInstalled = true;
		return true;
	};

	const uninstallEditor = (ctx: ExtensionContext): boolean => {
		const currentFactory = ctx.ui.getEditorComponent();
		if (currentFactory && !isZentuiEditorFactory(currentFactory)) return false;

		ctx.ui.setEditorComponent(
			getZentuiEditorBaseFactory(currentFactory) ??
				(editorInstallMode === "wrapper" && wrappedEditorFactory ? wrappedEditorFactory : undefined),
		);
		resetEditorTracking();
		return true;
	};

	/** The footer is off screen (removed, or replaced by another extension): stop feeding it. */
	const releaseFooterState = () => {
		stopClockTimer();
		stopProjectRefresh();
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
				requestFooterRender = fn;
			},
			scheduleProjectRefresh: () => scheduleProjectRefresh(ctx),
			setExtensionStatusesGetter(fn) {
				getActiveExtensionStatuses = fn ?? (() => new Map());
			},
			getLiveContext: () => liveContext.get(),
			getCompactionReserveTokens: (model) => configuredCompactionReserveTokens(pi, model),
			onMount: (tui) => {
				activeTui = tui;
			},
			beforeRender: () => {
				getActiveTheme();
			},
			isAgentWorking: () => agentWorking && !uiPromptActive,
			setAnimationSync: (fn) => {
				syncFooterAnimation = fn;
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
		stopProjectRefresh();
		restartProjectRefreshInterval(ctx);
		// Paint the footer shell first; project probes run on the next tick.
		refresh();
		sessionLifecycle.defer(() => {
			scheduleProjectRefresh(ctx, { force: true });
			startClockTimer();
		});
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

		if (currentConfig.features.editor) {
			const currentFactory = ctx.ui.getEditorComponent();
			const editorMissingOrReplaced = !editorInstalled || !isZentuiEditorFactory(currentFactory);
			if (editorMissingOrReplaced) result.editorBlocked = !installEditor(ctx);
		} else if (editorInstalled) {
			result.editorBlocked = !uninstallEditor(ctx);
		}

		if (currentConfig.features.statusLine) {
			if (claimFooter) installStatusLine(ctx);
		} else if (footerInstalled) {
			uninstallStatusLine(ctx);
		}
		return result;
	};

	/** Adopt a new config: re-plan probes/timers/animation and repaint immediately. */
	const applyConfig = (next: PolishedTuiConfig) => {
		const previousPlan = getProbePlan();
		currentConfig = next;
		configVersion += 1;
		syncFooterAnimation?.();
		const ctx = activeCtx;
		if (ctx && footerInstalled && sessionLifecycle.isCurrent()) {
			restartProjectRefreshInterval(ctx);
			startClockTimer();
			// Skip the throttle only when the project probes themselves changed: cycling e.g.
			// the separator or toggling clock/duration must not spawn git/runtime probes.
			if (!sameProjectProbes(getProbePlan(), previousPlan)) {
				scheduleProjectRefresh(ctx, { force: true });
			}
		}
		refresh();
	};

	const loadConfigForSession = (ctx: ExtensionContext) => {
		const loaded = loadConfigWithDiagnostics();
		currentConfig = loaded.config;
		configVersion += 1;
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
			} catch {
				// Read-only config: the notice still shows only once per process.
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
		if (editorInstalled && (!sameCtx || !currentConfig.features.editor)) {
			uninstallEditor(previousCtx);
		}
		resetEditorTracking();
	};

	const installUi = (ctx: ExtensionContext) => {
		const previousCtx = activeCtx;
		const previousTuiCtx = previousCtx && isInteractiveTui(previousCtx) ? previousCtx : undefined;
		stopClockTimer();
		stopProjectRefresh();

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
		if (ctx.ui.getEditorComponent() === installedEditorFactory) return;
		// installEditor composes with the foreign factory, preserving its input and autocomplete.
		installEditor(ctx);
		refresh();
	};

	/** Idempotent: the lifecycle guard makes repeated shutdowns no-ops. */
	const cleanupUi = (ctx?: ExtensionContext) => {
		if (!ctx || !sessionLifecycle.isCurrent()) return;
		sessionLifecycle.shutdown();
		agentWorking = false;
		uiPromptActive = false;
		try {
			stopClockTimer();
			stopProjectRefresh();
			uninstallPrototypePatches(isInteractiveTui(ctx) ? ctx : undefined);
			requestFooterRender = undefined;
			syncFooterAnimation = undefined;
			getActiveExtensionStatuses = () => new Map();
			if (isInteractiveTui(ctx)) {
				// Another extension's footer (ours was disposed) is not ours to remove.
				if (footerInstalled) ctx.ui.setFooter(undefined);
				const currentFactory = ctx.ui.getEditorComponent();
				if (!currentFactory || isZentuiEditorFactory(currentFactory)) {
					ctx.ui.setEditorComponent(
						getZentuiEditorBaseFactory(currentFactory) ??
							(editorInstallMode === "wrapper" && wrappedEditorFactory
								? wrappedEditorFactory
								: undefined),
					);
				}
			}
		} finally {
			footerToken += 1;
			resetEditorTracking();
			footerInstalled = false;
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
		lastProjectCwd = undefined;
		lastScheduledProjectCwd = undefined;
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
		setColorSources(patch: Partial<ColorSourcesConfig>) {
			applyConfig(saveColorSourcesPatch(patch));
		},
		setUiFeatures(patch: Partial<UiFeaturesConfig>, ctx: ExtensionContext) {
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
		setFooterSegments(patch: Partial<FooterSegmentsConfig>) {
			applyConfig(saveFooterSegmentsPatch(patch));
		},
		setFooterFormat(value: string) {
			applyConfig(saveFooterFormatPatch(value));
		},
		setIconMode(mode: IconMode) {
			applyConfig(saveIconsModePatch(mode));
		},
		setContextStyle(style: ContextStyle) {
			applyConfig(saveContextStylePatch(style));
		},
		setSeparator(separator: SeparatorStyle) {
			applyConfig(saveSeparatorPatch(separator));
		},
		setPathDisplay(patch: Partial<PathDisplayConfig>) {
			applyConfig(savePathDisplayPatch(patch));
		},
		setGitBranch(patch: Partial<GitBranchConfig>) {
			applyConfig(saveGitBranchPatch(patch));
		},
		getActiveExtensionStatuses() {
			return getActiveExtensionStatuses();
		},
		setExtensionStatusPlacement(key: string, placement: ExtensionStatusPlacement) {
			applyConfig(saveExtensionStatusPlacement(key, placement));
		},
		setExtensionStatusColorMode(key: string, colorMode: ExtensionStatusColorMode) {
			applyConfig(saveExtensionStatusColorMode(key, colorMode));
		},
		setAnimations(patch: Partial<AnimationsConfig>) {
			applyConfig(saveAnimationsPatch(patch));
		},
		requestRender() {
			refresh();
		},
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
