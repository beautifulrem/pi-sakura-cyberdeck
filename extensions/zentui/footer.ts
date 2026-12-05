import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type ColorMode, getColorMode } from "../shared/color";
import { normalizeWidth } from "../shared/tui-context";
import {
	FOOTER_FORMAT_ALIASES,
	type ExtensionStatusesConfig,
	type PolishedTuiConfig,
} from "./config";
import {
	collectExtensionStatusSegments,
	type ExtensionStatusSegment,
	type ExtensionStatusSegmentsByPlacement,
} from "./extension-status";
import { collectFormatVariables, parseFooterFormat } from "./footer-format";
import {
	buildDefaultFooterContent,
	buildFormattedFooterContent,
	createFooterRenderContext,
	SEPARATOR_TEXT,
} from "./footer-segments";
import {
	getCachedContextUsage,
	getCachedHomedir,
	getUsageTotals,
	type UsageTotals,
} from "./format";
import { pulsePhase, renderSakuraGradient } from "./gradient";
import type { LiveContextOverride } from "./live-context";
import type { FooterState } from "./state";
import { renderStyleForSource, safeThemeFg, type ThemeLike } from "./style";

function joinStatusTexts(statusTexts: string[], separator: string): string {
	return statusTexts.filter(Boolean).join(separator);
}

function fitStatusTexts(statusTexts: string[], maxWidth: number, separator: string): string {
	if (maxWidth <= 0) return "";

	const fitted: string[] = [];
	for (const text of statusTexts) {
		const candidate = joinStatusTexts([...fitted, text], separator);
		if (visibleWidth(candidate) <= maxWidth) {
			fitted.push(text);
			continue;
		}

		if (fitted.length === 0) {
			return maxWidth > 1 ? truncateToWidth(text, maxWidth, "…") : "";
		}
		break;
	}

	return joinStatusTexts(fitted, separator);
}

function appendStatusArea(base: string, statusText: string, separator: string): string {
	if (!base) return statusText;
	if (!statusText) return base;
	return `${base}${separator}${statusText}`;
}

function prependStatusArea(base: string, statusText: string, separator: string): string {
	if (!base) return statusText;
	if (!statusText) return base;
	return `${statusText}${separator}${base}`;
}

/**
 * Built-in left/right that do not fit side by side. The right side (context, tokens, cost) is
 * the at-a-glance state, so it stays whole and right-aligned; the left is truncated into what
 * is left after a one-space gap. A right side wider than the line is itself truncated.
 */
function composeBuiltInFooterContent(left: string, right: string, innerWidth: number): string {
	if (!right) return truncateToWidth(left, innerWidth, "");
	const rightWidth = visibleWidth(right);
	if (rightWidth >= innerWidth) return truncateToWidth(right, innerWidth, "");
	const leftText = truncateToWidth(left, Math.max(0, innerWidth - rightWidth - 1), "");
	// Pad from the truncated left's real width: a wide (CJK) character may stop one column short.
	const gap = Math.max(0, innerWidth - visibleWidth(leftText) - rightWidth);
	return `${leftText}${" ".repeat(gap)}${right}`;
}

function fitBothSideStatuses(
	extensionLeft: string[],
	extensionRight: string[],
	available: number,
	leftConnectorWidth: number,
	rightConnectorWidth: number,
	separator: string,
): { leftStatus: string; rightStatus: string } {
	let remaining = available;
	const leftBudget = Math.max(0, Math.floor(available / 2) - leftConnectorWidth);
	let leftStatus = fitStatusTexts(extensionLeft, leftBudget, separator);
	remaining -= leftStatus ? leftConnectorWidth + visibleWidth(leftStatus) : 0;

	const rightBudget = Math.max(0, remaining - rightConnectorWidth);
	const rightStatus = fitStatusTexts(extensionRight, rightBudget, separator);
	remaining -= rightStatus ? rightConnectorWidth + visibleWidth(rightStatus) : 0;

	// If leftStatus was empty, leftConnectorWidth was NOT yet subtracted from remaining.
	const expandedLeftBudget = Math.max(
		0,
		remaining + (leftStatus ? visibleWidth(leftStatus) : -leftConnectorWidth),
	);
	const expandedLeftStatus = fitStatusTexts(extensionLeft, expandedLeftBudget, separator);
	if (visibleWidth(expandedLeftStatus) > visibleWidth(leftStatus)) {
		leftStatus = expandedLeftStatus;
	}
	return { leftStatus, rightStatus };
}

function fitSideStatuses(
	extensionLeft: string[],
	extensionRight: string[],
	available: number,
	leftConnectorWidth: number,
	rightConnectorWidth: number,
	separator: string,
): { leftStatus: string; rightStatus: string } {
	if (extensionLeft.length > 0 && extensionRight.length > 0) {
		return fitBothSideStatuses(
			extensionLeft,
			extensionRight,
			available,
			leftConnectorWidth,
			rightConnectorWidth,
			separator,
		);
	}
	if (extensionLeft.length > 0) {
		return {
			leftStatus: fitStatusTexts(
				extensionLeft,
				Math.max(0, available - leftConnectorWidth),
				separator,
			),
			rightStatus: "",
		};
	}
	if (extensionRight.length > 0) {
		return {
			leftStatus: "",
			rightStatus: fitStatusTexts(
				extensionRight,
				Math.max(0, available - rightConnectorWidth),
				separator,
			),
		};
	}
	return { leftStatus: "", rightStatus: "" };
}

export function composeFooterContent(
	builtInLeft: string,
	builtInRight: string,
	extensionLeft: string[],
	extensionMiddle: string[],
	extensionRight: string[],
	separator: string,
	innerWidth: number,
): string {
	const safeInnerWidth = normalizeWidth(innerWidth);
	if (safeInnerWidth <= 0) return "";

	const builtInLeftWidth = visibleWidth(builtInLeft);
	const builtInRightWidth = visibleWidth(builtInRight);
	const minimumGap = builtInLeft && builtInRight ? 1 : 0;

	if (builtInLeftWidth + minimumGap + builtInRightWidth > safeInnerWidth) {
		return composeBuiltInFooterContent(builtInLeft, builtInRight, safeInnerWidth);
	}

	const available = Math.max(0, safeInnerWidth - builtInLeftWidth - builtInRightWidth - minimumGap);
	const leftConnectorWidth = builtInLeft && extensionLeft.length > 0 ? visibleWidth(separator) : 0;
	const rightConnectorWidth =
		builtInRight && extensionRight.length > 0 ? visibleWidth(separator) : 0;
	const { leftStatus, rightStatus } = fitSideStatuses(
		extensionLeft,
		extensionRight,
		available,
		leftConnectorWidth,
		rightConnectorWidth,
		separator,
	);

	const left = appendStatusArea(builtInLeft, leftStatus, separator);
	const right = prependStatusArea(builtInRight, rightStatus, separator);
	const gapWidth = Math.max(0, safeInnerWidth - visibleWidth(left) - visibleWidth(right));
	const middle = fitStatusTexts(extensionMiddle, gapWidth, separator);
	const middleWidth = visibleWidth(middle);

	if (!middle || middleWidth <= 0) {
		return `${left}${" ".repeat(gapWidth)}${right}`;
	}

	const leftPadding = Math.floor((gapWidth - middleWidth) / 2);
	const rightPadding = gapWidth - middleWidth - leftPadding;
	return `${left}${" ".repeat(leftPadding)}${middle}${" ".repeat(rightPadding)}${right}`;
}

export type FooterHooks = {
	setRequestRender: (fn: (() => void) | undefined) => void;
	scheduleProjectRefresh: () => void;
	setExtensionStatusesGetter?: (fn: (() => ReadonlyMap<string, string>) | undefined) => void;
	getLiveContext?: () => LiveContextOverride | undefined;
	/** Explicit Pi compaction reserveTokens for the active model when auto-compaction is enabled. */
	getCompactionReserveTokens?: (model: ExtensionContext["model"]) => number | undefined;
	/** True between agent_start and agent_end. */
	isAgentWorking: () => boolean;
	/** Receives a callback that re-evaluates the pulse timer (config change / agent state). */
	setAnimationSync: (fn: (() => void) | undefined) => void;
	/**
	 * Pi disposed this footer: Zentui removed it, or another extension's setFooter
	 * replaced it. Either way it is no longer on screen.
	 */
	onDisposed?: () => void;
	/** The TUI hosting this footer, for whole-screen invalidation (e.g. thought-trail toggles). */
	onMount?: (tui: TUI) => void;
	/** Optional pre-render hook (e.g. re-syncing color mode on mid-session /theme switches). */
	beforeRender?: () => void;
};

function canonicalFormatVar(raw: string): string {
	return Object.hasOwn(FOOTER_FORMAT_ALIASES, raw) ? FOOTER_FORMAT_ALIASES[raw]! : raw;
}

/**
 * The pulse re-renders the whole TUI 4×/s, so it is opt-in
 * (`animations.footerPulse`) and only runs while the agent is working and
 * something on screen is actually phase-tinted.
 */
export function footerWantsPulse(config: PolishedTuiConfig): boolean {
	if (!config.animations.footerPulse || config.icons.mode === "ascii") return false;
	if (config.footerFormat) {
		for (const raw of collectFormatVariables(parseFooterFormat(config.footerFormat))) {
			const canonical = canonicalFormatVar(raw);
			if (canonical === "cwd" || canonical === "os") return true;
			if (canonical === "context" && config.contextStyle !== "text") return true;
		}
		return false;
	}
	const segments = config.footerSegments;
	return (segments.context && config.contextStyle !== "text") || segments.cwd || segments.os;
}

type FooterVisibility = {
	needsContext: boolean;
	needsUsage: boolean;
	needsTime: boolean;
	needsDuration: boolean;
	needsCwd: boolean;
};

function getFooterVisibility(config: PolishedTuiConfig): FooterVisibility {
	if (config.footerFormat) {
		let needsContext = false;
		let needsUsage = false;
		let needsTime = false;
		let needsDuration = false;
		let needsCwd = false;
		for (const raw of collectFormatVariables(parseFooterFormat(config.footerFormat))) {
			const canonical = canonicalFormatVar(raw);
			if (canonical === "context") needsContext = true;
			else if (canonical === "tokens" || canonical === "cost") needsUsage = true;
			else if (canonical === "time") needsTime = true;
			else if (canonical === "session_duration") needsDuration = true;
			else if (canonical === "cwd") needsCwd = true;
		}
		return { needsContext, needsUsage, needsTime, needsDuration, needsCwd };
	}
	const s = config.footerSegments;
	return {
		needsContext: s.context,
		needsUsage: s.tokens || s.cost,
		needsTime: s.time,
		needsDuration: s.sessionDuration,
		needsCwd: s.cwd,
	};
}

function str(value: string | number | boolean | null | undefined): string {
	return value === undefined || value === null ? "" : String(value);
}

function serializeRecord(record: Record<string, string>): string {
	const keys = Object.keys(record);
	if (keys.length === 0) return "";
	keys.sort();
	let out = "";
	for (const key of keys) {
		out += `${key}=${record[key]}\x1e`;
	}
	return out;
}

function serializeExtensionStatusConfig(cfg: ExtensionStatusesConfig): string {
	return `${cfg.defaultPlacement}\x1f${serializeRecord(cfg.placements)}\x1f${serializeRecord(cfg.colorModes)}`;
}

function serializeFooterColors(colors: PolishedTuiConfig["colors"]): string {
	return [
		colors.cwd,
		colors.gitBranch,
		colors.gitStatus,
		colors.contextNormal,
		colors.contextWarning,
		colors.contextError,
		colors.tokens,
		colors.cost,
		colors.separator,
		colors.runtimePrefix,
		colors.extensionStatus,
		colors.sessionDuration,
		colors.packageVersion,
		colors.gitCommit,
		colors.gitMetricsAdded,
		colors.gitMetricsDeleted,
		colors.username,
		colors.time,
		colors.os,
	].join("\x1e");
}

function serializeFooterIcons(icons: PolishedTuiConfig["icons"]): string {
	return [
		icons.mode,
		icons.cwd,
		icons.git,
		icons.ahead,
		icons.behind,
		icons.diverged,
		icons.conflicted,
		icons.untracked,
		icons.stashed,
		icons.modified,
		icons.staged,
		icons.renamed,
		icons.deleted,
		icons.typechanged,
		icons.cacheHit,
		icons.username,
		icons.time,
		icons.os,
		icons.package,
	].join("\x1e");
}

function serializeFooterSegmentsConfig(s: PolishedTuiConfig["footerSegments"]): string {
	return [
		s.cwd,
		s.gitBranch,
		s.gitStatus,
		s.gitCounts,
		s.gitCommit,
		s.gitMetrics,
		s.runtime,
		s.context,
		s.tokens,
		s.cost,
		s.sessionDuration,
		s.username,
		s.time,
		s.os,
		s.packageVersion,
	]
		.map((flag) => (flag ? "1" : "0"))
		.join("");
}

function serializeFooterConfig(config: PolishedTuiConfig): string {
	return [
		config.footerFormat,
		config.separator,
		config.contextStyle,
		config.contextThresholds.warning,
		config.contextThresholds.error,
		config.pathDisplay.mode,
		config.pathDisplay.depth,
		config.gitBranch.maxLength,
		config.colorSources.starship,
		config.gitCommit.hashLength,
		config.gitCommit.onlyDetached ? "1" : "0",
		config.gitCommit.showTag ? "1" : "0",
		config.gitMetrics.onlyNonzero ? "1" : "0",
		serializeFooterSegmentsConfig(config.footerSegments),
		serializeFooterIcons(config.icons),
		serializeFooterColors(config.colors),
	].join("\x1f");
}

function serializeFooterState(state: FooterState): string {
	const commit = state.commit;
	const metrics = state.metrics;
	const runtime = state.runtime;
	const pkg = state.packageVersion;
	return [
		str(state.branch),
		state.ahead,
		state.behind,
		state.conflicted,
		state.untracked,
		state.stashed,
		state.modified,
		state.staged,
		state.renamed,
		state.deleted,
		state.typechanged,
		state.gitUnavailable ? "1" : "0",
		str(state.gitStateLabel),
		str(commit?.oid),
		commit?.detached ? "1" : "0",
		str(commit?.tag),
		metrics ? `${metrics.added},${metrics.deleted}` : "",
		runtime ? `${runtime.name}\x1e${runtime.symbol}\x1e${runtime.style}\x1e${str(runtime.version)}` : "",
		pkg ? `${pkg.ecosystem}\x1e${pkg.version}` : "",
		str(state.sessionStartEpoch),
	].join("\x1f");
}

function serializeUsageTotals(totals: UsageTotals): string {
	return `${totals.input},${totals.output},${totals.cacheRead},${totals.cacheWrite},${str(totals.latestCacheHitRate)},${totals.cost}`;
}

function serializeContextInputs(
	contextUsage: ReturnType<ExtensionContext["getContextUsage"]>,
	liveContext: LiveContextOverride | undefined,
	modelContextWindow: number | undefined,
	compactionReserveTokens: number | undefined,
): string {
	return `${str(contextUsage?.tokens)},${str(contextUsage?.contextWindow)},${str(contextUsage?.percent)},${str(liveContext?.tokens)},${str(modelContextWindow)},${str(compactionReserveTokens)}`;
}

function computeTimeBucketKey(
	vis: FooterVisibility,
	sessionStartEpoch: number | undefined,
	nowMs: number,
): string {
	let timeBucket = "";
	if (vis.needsTime) {
		const date = new Date(nowMs);
		timeBucket = String(date.getHours() * 60 + date.getMinutes());
	}
	let durationBucket = "";
	if (vis.needsDuration && sessionStartEpoch !== undefined) {
		const secs = Math.max(0, Math.floor((nowMs - sessionStartEpoch) / 1000));
		durationBucket = String(secs < 3600 ? secs : 3600 + Math.floor(secs / 60));
	}
	return `${timeBucket}\x1e${durationBucket}`;
}

function safeThemeStyleSample(theme: ThemeLike, method: "bold" | "italic" | "underline"): string {
	try {
		const fn = theme[method];
		return typeof fn === "function" ? fn.call(theme, "x") : "";
	} catch {
		return "";
	}
}

function readOptionalThemeMeta(theme: ThemeLike): string {
	const candidate = theme as { name?: unknown; getColorMode?: () => unknown };
	let name = "";
	let mode = "";
	try {
		if (typeof candidate.name === "string") name = candidate.name;
		if (typeof candidate.getColorMode === "function") {
			const reported = candidate.getColorMode();
			if (typeof reported === "string") mode = reported;
		}
	} catch {
		// Ignore throwing mock getters.
	}
	return [
		name,
		mode,
		safeThemeStyleSample(theme, "bold"),
		safeThemeStyleSample(theme, "italic"),
		safeThemeStyleSample(theme, "underline"),
	].join("\x1e");
}

/**
 * O(1) theme cache key: prefers Pi `Theme.fgAnsi` Map (automatically tracks Pi's
 * global `theme` Proxy swaps across `/theme` without calling `theme.fg`), falling
 * back to lightweight probes for synthetic mock themes in tests.
 */
function resolveThemeCacheKey(theme: ThemeLike, colorMode: string): unknown {
	if (colorMode === "none") return "none";
	try {
		const fgAnsi = (theme as unknown as { fgAnsi?: unknown }).fgAnsi;
		if (fgAnsi instanceof Map) return fgAnsi;
	} catch {
		// Uninitialized proxy or custom trap: fall back to safeThemeFg probes.
	}
	return [
		readOptionalThemeMeta(theme),
		safeThemeFg(theme, "accent", "x"),
		safeThemeFg(theme, "text", "x"),
		safeThemeFg(theme, "error", "x"),
		safeThemeFg(theme, "warning", "x"),
		safeThemeFg(theme, "muted", "x"),
		safeThemeFg(theme, "success", "x"),
		safeThemeFg(theme, "syntaxKeyword", "x"),
		safeThemeFg(theme, "syntaxFunction", "x"),
		safeThemeFg(theme, "dim", "x"),
	].join("\x1f");
}

type StatusEntry = readonly [string, string];
const EMPTY_STATUS_ENTRIES: readonly StatusEntry[] = Object.freeze([]);
const EMPTY_EXTENSION_STATUSES: ExtensionStatusSegmentsByPlacement = Object.freeze({
	left: [],
	middle: [],
	right: [],
});

function sameStatusMap(
	statuses: ReadonlyMap<string, string>,
	snapshot: readonly StatusEntry[],
): boolean {
	if (statuses.size !== snapshot.length) return false;
	let index = 0;
	for (const [key, value] of statuses.entries()) {
		const entry = snapshot[index++];
		if (!entry || entry[0] !== key || entry[1] !== value) return false;
	}
	return true;
}

function snapshotStatusMap(statuses: ReadonlyMap<string, string>): readonly StatusEntry[] {
	if (statuses.size === 0) return EMPTY_STATUS_ENTRIES;
	const entries: StatusEntry[] = [];
	for (const [key, value] of statuses.entries()) {
		entries.push([key, value]);
	}
	return entries;
}

type ExtensionStatusCache = {
	entries: readonly StatusEntry[];
	configKey: string;
	colorMode: ColorMode;
	segments: ExtensionStatusSegmentsByPlacement;
};

type FooterFrameCache =
	| { kind: "empty"; lines: string[] }
	| {
			kind: "static";
			width: number;
			colorMode: string;
			themeKey: unknown;
			key: string;
			statusEntries: readonly StatusEntry[];
			lines: string[];
	  };

function formatLiveBranchKey(liveBranch: string | null | undefined): string {
	if (liveBranch === undefined) return "\x01";
	if (liveBranch === null) return "\x02";
	return liveBranch;
}

function matchesStaticFrameCache(
	cache: FooterFrameCache | undefined,
	width: number,
	colorMode: string,
	themeKey: unknown,
	key: string,
	rawStatuses: ReadonlyMap<string, string>,
): cache is Extract<FooterFrameCache, { kind: "static" }> {
	if (cache?.kind !== "static") return false;
	if (cache.width !== width || cache.colorMode !== colorMode) return false;
	if (cache.themeKey !== themeKey || cache.key !== key) return false;
	return sameStatusMap(rawStatuses, cache.statusEntries);
}

function buildStaticCwdKey(vis: FooterVisibility, config: PolishedTuiConfig, cwd: string): string {
	if (!vis.needsCwd) return "";
	return config.pathDisplay.mode === "full" ? `${cwd}\x1e${getCachedHomedir()}` : cwd;
}

function buildStaticFrameKey(
	config: PolishedTuiConfig,
	vis: FooterVisibility,
	cwd: string,
	liveBranch: string | null | undefined,
	state: FooterState,
	extStatusConfigKey: string,
	usageTotals: UsageTotals | undefined,
	contextUsage: ReturnType<ExtensionContext["getContextUsage"]>,
	liveContext: LiveContextOverride | undefined,
	modelContextWindow: number | undefined,
	compactionReserveTokens: number | undefined,
	nowMs: number,
): string {
	return [
		serializeFooterConfig(config),
		buildStaticCwdKey(vis, config, cwd),
		formatLiveBranchKey(liveBranch),
		serializeFooterState(state),
		extStatusConfigKey,
		usageTotals ? serializeUsageTotals(usageTotals) : "",
		vis.needsContext
			? serializeContextInputs(contextUsage, liveContext, modelContextWindow, compactionReserveTokens)
			: "",
		computeTimeBucketKey(vis, state.sessionStartEpoch, nowMs),
	].join("\0");
}

export function installFooter(
	ctx: ExtensionContext,
	state: FooterState,
	getConfig: () => PolishedTuiConfig,
	hooks: FooterHooks,
): void {
	ctx.ui.setFooter((tui, theme, footerData) => {
		let frameCache: FooterFrameCache | undefined;
		let extStatusCache: ExtensionStatusCache | undefined;

		hooks.setRequestRender(() => tui.requestRender());
		hooks.onMount?.(tui);
		hooks.setExtensionStatusesGetter?.(() => footerData.getExtensionStatuses());
		const unsubscribeBranch = footerData.onBranchChange(() => {
			frameCache = undefined;
			hooks.scheduleProjectRefresh();
			tui.requestRender();
		});

		let pulseTimer: ReturnType<typeof setInterval> | undefined;
		const syncPulse = () => {
			const wanted = footerWantsPulse(getConfig()) && hooks.isAgentWorking();
			if (wanted && !pulseTimer) {
				frameCache = undefined;
				pulseTimer = setInterval(() => tui.requestRender(), 250);
				pulseTimer.unref?.();
			} else if (!wanted && pulseTimer) {
				clearInterval(pulseTimer);
				pulseTimer = undefined;
				frameCache = undefined;
				tui.requestRender(); // settle on the static (cached) frame
			}
		};
		hooks.setAnimationSync(syncPulse);
		syncPulse();

		const getExtensionStatuses = (
			rawStatuses: ReadonlyMap<string, string>,
			config: PolishedTuiConfig,
			extStatusConfigKey: string,
			colorMode: ColorMode,
		): ExtensionStatusSegmentsByPlacement => {
			if (rawStatuses.size === 0) return EMPTY_EXTENSION_STATUSES;
			if (
				extStatusCache &&
				extStatusCache.colorMode === colorMode &&
				extStatusCache.configKey === extStatusConfigKey &&
				sameStatusMap(rawStatuses, extStatusCache.entries)
			) {
				return extStatusCache.segments;
			}
			const segments = collectExtensionStatusSegments(rawStatuses, config);
			extStatusCache = {
				entries: snapshotStatusMap(rawStatuses),
				configKey: extStatusConfigKey,
				colorMode,
				segments,
			};
			return segments;
		};

		const renderFooterLine = (
			width: number,
			activeTheme: ThemeLike,
			colorMode: ColorMode,
			config: PolishedTuiConfig,
			liveBranch: string | null | undefined,
			liveContext: LiveContextOverride | undefined,
			hasContextUsage: boolean,
			contextUsage: ReturnType<ExtensionContext["getContextUsage"]>,
			compactionReserveTokens: number | undefined,
			usageTotals: UsageTotals | undefined,
			rawStatuses: ReadonlyMap<string, string>,
			extStatusConfigKey: string,
			nowMs: number,
		): string => {
			const colorSource = config.colorSources.starship;
			const phase = pulseTimer ? pulsePhase() : 0;
			const separatorRaw = SEPARATOR_TEXT[config.separator];
			const separator =
				config.separator === "none"
					? separatorRaw
					: renderSakuraGradient(separatorRaw, phase * 0.5);
			const innerWidth = Math.max(1, width - 2);

			const rc = createFooterRenderContext({
				ctx,
				theme: activeTheme,
				state,
				config,
				liveBranch,
				liveContext,
				contextUsage,
				hasContextUsage,
				compactionReserveTokens,
				usageTotals,
				phase,
				separator,
				separatorRaw,
				nowMs,
			});
			const {
				left: contentLeft,
				middle: contentMiddle,
				right: contentRight,
			} = config.footerFormat
				? buildFormattedFooterContent(rc)
				: buildDefaultFooterContent(rc);

			const extensionStatuses = getExtensionStatuses(
				rawStatuses,
				config,
				extStatusConfigKey,
				colorMode,
			);
			const renderExtensionStatus = (segment: ExtensionStatusSegment) =>
				segment.colorMode === "original"
					? segment.text
					: renderStyleForSource(activeTheme, colorSource, config.colors.extensionStatus, segment.text);
			const extensionMiddleSegments = extensionStatuses.middle.map(renderExtensionStatus);
			const middleSegments = contentMiddle
				? [contentMiddle, ...extensionMiddleSegments]
				: extensionMiddleSegments;
			const content = composeFooterContent(
				contentLeft,
				contentRight,
				extensionStatuses.left.map(renderExtensionStatus),
				middleSegments,
				extensionStatuses.right.map(renderExtensionStatus),
				separator,
				innerWidth,
			);
			const body = width > 2 ? ` ${truncateToWidth(content, width - 2, "")} ` : content;
			return truncateToWidth(body, width, "");
		};

		const renderStaticOrCached = (safeWidth: number): string[] => {
			hooks.beforeRender?.();
			const colorMode = getColorMode();
			const activeTheme = (ctx.ui as { theme?: ThemeLike } | undefined)?.theme ?? theme;
			const config = getConfig();
			const rawStatuses = footerData.getExtensionStatuses();
			const extStatusConfigKey =
				rawStatuses.size > 0 ? serializeExtensionStatusConfig(config.extensionStatuses) : "";
			const liveBranch = footerData.getGitBranch();
			const vis = getFooterVisibility(config);
			const nowMs = vis.needsTime || vis.needsDuration ? Date.now() : 0;
			const liveContext = vis.needsContext ? hooks.getLiveContext?.() : undefined;
			const compactionReserveTokens = vis.needsContext
				? hooks.getCompactionReserveTokens?.(ctx.model)
				: undefined;

			if (pulseTimer !== undefined) {
				frameCache = undefined;
				return [
					renderFooterLine(
						safeWidth,
						activeTheme,
						colorMode,
						config,
						liveBranch,
						liveContext,
						false,
						undefined,
						compactionReserveTokens,
						undefined,
						rawStatuses,
						extStatusConfigKey,
						nowMs,
					),
				];
			}

			const themeKey = resolveThemeCacheKey(activeTheme, colorMode);
			const usageTotals = vis.needsUsage ? getUsageTotals(ctx) : undefined;
			const contextUsage = vis.needsContext ? getCachedContextUsage(ctx) : undefined;
			const key = buildStaticFrameKey(
				config,
				vis,
				ctx.cwd,
				liveBranch,
				state,
				extStatusConfigKey,
				usageTotals,
				contextUsage,
				liveContext,
				ctx.model?.contextWindow,
				compactionReserveTokens,
				nowMs,
			);

			if (matchesStaticFrameCache(frameCache, safeWidth, colorMode, themeKey, key, rawStatuses)) {
				return frameCache.lines;
			}

			const lines = [
				renderFooterLine(
					safeWidth,
					activeTheme,
					colorMode,
					config,
					liveBranch,
					liveContext,
					vis.needsContext,
					contextUsage,
					compactionReserveTokens,
					usageTotals,
					rawStatuses,
					extStatusConfigKey,
					nowMs,
				),
			];
			frameCache = {
				kind: "static",
				width: safeWidth,
				colorMode,
				themeKey,
				key,
				statusEntries: snapshotStatusMap(rawStatuses),
				lines,
			};
			return lines;
		};

		return {
			dispose: () => {
				if (pulseTimer) clearInterval(pulseTimer);
				pulseTimer = undefined;
				frameCache = undefined;
				extStatusCache = undefined;
				unsubscribeBranch();
				hooks.setRequestRender(undefined);
				hooks.setExtensionStatusesGetter?.(undefined);
				hooks.setAnimationSync(undefined);
				hooks.onDisposed?.();
			},
			invalidate() {
				frameCache = undefined;
				extStatusCache = undefined;
			},
			render(width: number): string[] {
				const safeWidth = normalizeWidth(width);
				if (safeWidth <= 0) {
					if (frameCache?.kind === "empty") return frameCache.lines;
					const lines = [""];
					frameCache = { kind: "empty", lines };
					return lines;
				}
				try {
					return renderStaticOrCached(safeWidth);
				} catch {
					// A stale context after a session switch must never take the TUI down.
					frameCache = undefined;
					return [""];
				}
			},
		};
	});
}
