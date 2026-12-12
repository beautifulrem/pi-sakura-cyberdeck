import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ColorMode } from "../shared/color";
import type { ExtensionStatusesConfig, PolishedTuiConfig } from "./config";
import type { ExtensionStatusSegmentsByPlacement } from "./extension-status";
import { canonicalFormatVariables } from "./footer-format";
import type { FooterRenderInput } from "./footer-context";
import { getCachedHomedir } from "./format";
import type { LiveContextOverride } from "./live-context";
import type { UsageTotals } from "./session-usage";
import type { FooterState } from "./state";
import { safeThemeFg, type ThemeLike } from "./style";

export type FooterFrame = Omit<FooterRenderInput, "phase" | "separator" | "separatorRaw"> & {
	width: number;
	colorMode: ColorMode;
	vis: FooterVisibility;
	rawStatuses: ReadonlyMap<string, string>;
	extStatusConfigKey: string;
};

type FooterVisibility = {
	needsContext: boolean;
	needsUsage: boolean;
	needsTime: boolean;
	needsDuration: boolean;
	needsCwd: boolean;
};

export function getFooterVisibility(config: PolishedTuiConfig): FooterVisibility {
	if (config.footerFormat) {
		const vars = canonicalFormatVariables(config.footerFormat);
		return {
			needsContext: vars.has("context"),
			needsUsage: vars.has("tokens") || vars.has("cost"),
			needsTime: vars.has("time"),
			needsDuration: vars.has("session_duration"),
			needsCwd: vars.has("cwd"),
		};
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

export function serializeExtensionStatusConfig(cfg: ExtensionStatusesConfig): string {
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
export function resolveThemeCacheKey(theme: ThemeLike, colorMode: string): unknown {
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
export const EMPTY_EXTENSION_STATUSES: ExtensionStatusSegmentsByPlacement = Object.freeze({
	left: [],
	middle: [],
	right: [],
});

export function sameStatusMap(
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

export function snapshotStatusMap(statuses: ReadonlyMap<string, string>): readonly StatusEntry[] {
	if (statuses.size === 0) return EMPTY_STATUS_ENTRIES;
	const entries: StatusEntry[] = [];
	for (const [key, value] of statuses.entries()) {
		entries.push([key, value]);
	}
	return entries;
}

export type ExtensionStatusCache = {
	entries: readonly StatusEntry[];
	configKey: string;
	colorMode: ColorMode;
	segments: ExtensionStatusSegmentsByPlacement;
};

export type FooterFrameCache =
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

export function matchesStaticFrameCache(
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

export function buildStaticFrameKey(frame: FooterFrame): string {
	const {
		ctx,
		config,
		vis,
		liveBranch,
		state,
		extStatusConfigKey,
		usageTotals,
		contextUsage,
		liveContext,
		compactionReserveTokens,
		nowMs,
	} = frame;
	const { cwd } = ctx;
	const modelContextWindow = ctx.model?.contextWindow;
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
