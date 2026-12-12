import { homedir, hostname, userInfo } from "node:os";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type {
	ColorSource,
	ColorSpec,
	ContextStyle,
	ContextThresholds,
	GitBranchMaxLength,
	PathDisplayMode,
} from "./config";
import { sanitizeDisplayText } from "./extension-status";
import type { GitCommitInfo, GitMetricsInfo } from "./git";
import { type GaugeTier, renderMacaronGauge } from "./gradient";
import type { IconMode } from "./icons";
import { resolveOsIcon, resolvePackageIcon, resolveRuntimeSymbol } from "./icons";
import type { PackageVersionResult } from "./package-version";
import type { RuntimeInfo } from "./runtime";
import { renderStyleForSource } from "./style";
import type { UsageTotals } from "./session-usage";

export {
	computeUsageTotals,
	getCachedContextUsage,
	getUsageTotals,
	invalidateSessionCaches,
	type UsageSessionEntry,
	type UsageTotals,
} from "./session-usage";

/**
 * Starship `git_commit` style — render a short hash, optionally with an
 * exact-match tag. See https://starship.rs/config/#git-commit
 *
 * Visibility is decided by the caller; this helper only formats the data.
 * `hashLength` is clamped to [4, 40] upstream.
 */
export function formatGitCommitSegment(
	theme: Pick<Theme, "fg">,
	commit: GitCommitInfo | undefined,
	config: { hashLength: number; onlyDetached: boolean; showTag: boolean },
	colorSource: ColorSource,
	style: ColorSpec,
): string {
	if (!commit?.oid) return "";
	// Starship's only_detached hides the whole module when attached.
	if (config.onlyDetached && !commit.detached) return "";
	const hash = commit.oid.slice(0, config.hashLength);
	const tag = config.showTag && commit.tag ? commit.tag : "";
	if (!hash && !tag) return "";
	const label = [hash, tag].filter(Boolean).join(" ");
	return renderStyleForSource(theme, colorSource, style, label);
}

/**
 * Starship `git_metrics` style — render `+added −deleted` line counts.
 * See https://starship.rs/config/#git-metrics
 *
 * When `onlyNonzero` is true, each zero component is omitted independently
 * and the whole segment hides at 0/0.
 */
export function formatGitMetricsSegment(
	theme: Pick<Theme, "fg">,
	metrics: GitMetricsInfo | null | undefined,
	config: { onlyNonzero: boolean },
	colorSource: ColorSource,
	addedStyle: ColorSpec,
	deletedStyle: ColorSpec,
): string {
	if (!metrics) return "";
	const showAdded = !config.onlyNonzero || metrics.added > 0;
	const showDeleted = !config.onlyNonzero || metrics.deleted > 0;
	if (!showAdded && !showDeleted) return "";
	const parts: string[] = [];
	if (showAdded) {
		parts.push(renderStyleForSource(theme, colorSource, addedStyle, `+${metrics.added}`));
	}
	if (showDeleted) {
		parts.push(renderStyleForSource(theme, colorSource, deletedStyle, `−${metrics.deleted}`));
	}
	return parts.join(" ");
}

export type ContextColorTier = "normal" | "warning" | "error";

export function formatCount(value: number): string {
	if (value < 1000) return value.toString();
	const thousandsTenths = Math.round(value / 100) / 10;
	if (thousandsTenths < 10) return `${thousandsTenths.toFixed(1)}k`;
	const thousands = Math.round(value / 1000);
	if (thousands < 1000) return `${thousands}k`;
	const millionsTenths = Math.round(value / 100_000) / 10;
	if (millionsTenths < 10) return `${millionsTenths.toFixed(1)}M`;
	return `${Math.round(value / 1_000_000)}M`;
}

export function formatProviderLabel(provider: string | undefined): string {
	if (!provider) return "Unknown";

	const known: Record<string, string> = {
		anthropic: "Anthropic",
		gemini: "Google",
		google: "Google",
		ollama: "Ollama",
		openai: "OpenAI",
		"openai-codex": "OpenAI",
	};

	return known[provider] ?? provider.replace(/[-_]/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

export function buildTokenLabel(totals: UsageTotals, cacheHitIcon = "󰆼"): string {
	const parts: string[] = [];
	if (totals.input) parts.push(`↑${formatCount(totals.input)}`);
	if (totals.output) parts.push(`↓${formatCount(totals.output)}`);

	const hasCacheTokens = totals.cacheRead > 0 || totals.cacheWrite > 0;
	if (hasCacheTokens && totals.latestCacheHitRate !== undefined) {
		const cacheHitRate = `${totals.latestCacheHitRate.toFixed(1)}%`;
		parts.push(cacheHitIcon ? `${cacheHitIcon} ${cacheHitRate}` : cacheHitRate);
	}
	return parts.length > 0 ? parts.join(" ") : "↑0 ↓0";
}

export function buildCostLabel(totals: UsageTotals): string {
	return `$${totals.cost.toFixed(3)}`;
}

export function buildSessionDurationLabel(startEpoch: number, now = Date.now()): string {
	const totalSeconds = Math.max(0, Math.floor((now - startEpoch) / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

type ModelIdentityLike = {
	readonly provider?: unknown;
	readonly id?: unknown;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonNegativeSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readModelOverrideReserve(
	modelOverrides: unknown,
	modelKey: string,
): { matched: true; value: number | undefined } | { matched: false } {
	if (!isPlainRecord(modelOverrides)) return { matched: true, value: undefined };
	if (!Object.hasOwn(modelOverrides, modelKey)) return { matched: false };
	const entry = modelOverrides[modelKey];
	if (!isPlainRecord(entry)) return { matched: true, value: undefined };
	if (entry.reserveTokens === undefined) return { matched: false };
	return { matched: true, value: parseNonNegativeSafeInt(entry.reserveTokens) };
}

/**
 * Resolve an explicitly configured Pi compaction `reserveTokens` value from `pi.getSettings()`.
 *
 * Follows Pi's `SettingsManager.getCompactionSettings(model)` precedence:
 * - `compaction.enabled === false` disables automatic compaction, so no reserve is subtracted.
 * - `compaction.modelOverrides["provider/modelId"].reserveTokens` wins over top-level
 *   `compaction.reserveTokens` (including an explicit `0`).
 * - Omitting both leaves Pi's built-in 16,384 default unapplied so the raw model window stays
 *   unchanged for unconfigured setups; malformed entries fail safe to `undefined`.
 */
export function resolveConfiguredCompactionReserveTokens(
	settings: unknown,
	model: ModelIdentityLike | undefined,
): number | undefined {
	if (!isPlainRecord(settings)) return undefined;
	const compaction = settings.compaction;
	if (!isPlainRecord(compaction) || compaction.enabled === false) return undefined;

	const provider = typeof model?.provider === "string" ? model.provider : "";
	const id = typeof model?.id === "string" ? model.id : "";
	const modelKey = provider && id ? `${provider}/${id}` : undefined;
	if (modelKey !== undefined && compaction.modelOverrides !== undefined) {
		const override = readModelOverrideReserve(compaction.modelOverrides, modelKey);
		if (override.matched) return override.value;
	}

	if (compaction.reserveTokens === undefined) return undefined;
	return parseNonNegativeSafeInt(compaction.reserveTokens);
}

/**
 * Compute the effective usable context window after subtracting an explicit compaction reserve.
 * Falls back to `rawWindow` when no positive reserve applies or when `reserve >= rawWindow`.
 */
export function resolveEffectiveContextWindow(
	rawWindow: number | undefined,
	compactionReserveTokens: number | undefined,
): number | undefined {
	if (rawWindow === undefined || !Number.isFinite(rawWindow) || rawWindow <= 0) return rawWindow;
	if (
		compactionReserveTokens === undefined ||
		!Number.isFinite(compactionReserveTokens) ||
		compactionReserveTokens <= 0
	) {
		return rawWindow;
	}
	const effective = rawWindow - compactionReserveTokens;
	return effective > 0 ? effective : rawWindow;
}

export function resolveContextPercent(options: {
	rawWindow: number | undefined;
	effectiveWindow: number | undefined;
	contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
	liveTokens: number | undefined;
}): number | null | undefined {
	const { rawWindow, effectiveWindow, contextUsage, liveTokens } = options;
	const hasValidWindow =
		effectiveWindow !== undefined && Number.isFinite(effectiveWindow) && effectiveWindow > 0;
	if (liveTokens !== undefined && hasValidWindow) {
		return (liveTokens / effectiveWindow) * 100;
	}
	if (effectiveWindow !== rawWindow && hasValidWindow) {
		const tokens = contextUsage?.tokens;
		return tokens !== null && tokens !== undefined ? (tokens / effectiveWindow) * 100 : contextUsage?.percent;
	}
	return contextUsage?.percent;
}

export function contextColorTier(
	percent: number | null | undefined,
	thresholds: ContextThresholds = { warning: 70, error: 90 },
): ContextColorTier {
	if (percent === null || percent === undefined || !Number.isFinite(percent)) return "normal";
	if (percent >= thresholds.error) return "error";
	if (percent >= thresholds.warning) return "warning";
	return "normal";
}

function buildContextGauge(
	percent: number,
	width = 10,
	ascii = false,
	phase = 0,
	tier: GaugeTier = "normal",
): string {
	if (ascii) {
		const clamped = Math.max(0, Math.min(100, percent));
		const filled = Math.round((clamped / 100) * width);
		return `${"#".repeat(filled)}${"-".repeat(Math.max(0, width - filled))}`;
	}
	// Caller wraps with [] for text+gauge / gauge styles.
	return renderMacaronGauge(percent, width, { phase, tier });
}

function formatContextPercentLabel(
	percent: number | null | undefined,
	contextWindow: number | undefined,
): string {
	if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return "--";
	const percentLabel =
		percent === null || percent === undefined || !Number.isFinite(percent)
			? "?"
			: `${Math.max(0, Math.min(999, Math.round(percent)))}%`;
	return `${percentLabel}/${formatCount(contextWindow)}`;
}

export function buildContextDisplayLabel(options: {
	percent: number | null | undefined;
	contextWindow: number | undefined;
	style?: ContextStyle;
	asciiGauge?: boolean;
	/** 0..1 pulse phase for macaron shimmer. */
	phase?: number;
	/** Context threshold tier (passed through to gauge options). */
	tier?: GaugeTier;
}): string {
	const { percent, contextWindow, style = "text", asciiGauge = false, phase = 0, tier = "normal" } = options;
	if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return "--";

	if (style !== "gauge" && style !== "text+gauge") {
		return formatContextPercentLabel(percent, contextWindow);
	}

	const numericPercent =
		percent === null || percent === undefined || !Number.isFinite(percent)
			? 0
			: Math.max(0, Math.min(100, percent));
	const gauge = buildContextGauge(numericPercent, 10, asciiGauge, phase, tier);

	if (style === "gauge") return `[${gauge}]`;
	return `[${gauge}] ${formatContextPercentLabel(percent, contextWindow)}`;
}

export function formatRuntimeSegment(
	theme: Pick<Theme, "fg">,
	runtime: RuntimeInfo | undefined,
	prefixStyle: ColorSpec,
	colorSource: ColorSource,
	mode: IconMode = "auto",
): string {
	if (!runtime) return "";
	const symbol = resolveRuntimeSymbol(runtime.name, runtime.symbol, mode);
	const label = runtime.version ? `${symbol} ${runtime.version}` : symbol;
	return `${renderStyleForSource(theme, colorSource, prefixStyle, "via")} ${renderStyleForSource(theme, colorSource, runtime.style, label)}`;
}

/**
 * Render the package-version segment in Starship `is <glyph> <version>` shape.
 *
 * Distinct from the runtime segment: this surfaces the project's own
 * manifest version (e.g. `package.json#version`), not the installed
 * toolchain version. Glyph comes from the Starship Nerd Font preset
 * (https://starship.rs/presets/nerd-font); default color `208` matches
 * the Starship `package` module default
 * (https://starship.rs/config/#package-version).
 */
export function formatPackageVersionSegment(
	theme: Pick<Theme, "fg">,
	pkg: PackageVersionResult | undefined,
	colorSource: ColorSource,
	mode: IconMode = "auto",
	configuredIcon: string = "",
	versionStyle: ColorSpec = "208",
): string {
	if (!pkg) return "";
	const icon = resolvePackageIcon(configuredIcon, mode);
	const label = `${icon} ${pkg.version}`;
	return `${renderStyleForSource(theme, colorSource, "", "is")} ${renderStyleForSource(theme, colorSource, versionStyle, label)}`;
}

export type FormatCwdOptions = {
	mode?: PathDisplayMode;
	/** Trailing directory components to keep in full mode. 0 = unlimited. */
	depth?: number;
	home?: string;
};

function normalizeDisplayPath(cwd: string): string {
	const withSlashes = cwd.replace(/\\/g, "/");
	if (withSlashes === "/" || /^\/+$/.test(withSlashes)) return "/";
	const stripped = withSlashes.replace(/\/+$/, "");
	return stripped === "" ? withSlashes : stripped;
}

let cachedHomedirEnvKey: string | undefined;
let cachedHomedirValue = "";

/** Resolve `homedir()` once per env snapshot; refreshes immediately if tests mutate HOME/USERPROFILE. */
export function getCachedHomedir(): string {
	const envKey = `${process.env.HOME ?? "\x01"}\0${process.env.USERPROFILE ?? "\x01"}\0${process.env.HOMEDRIVE ?? "\x01"}\0${process.env.HOMEPATH ?? "\x01"}`;
	if (cachedHomedirEnvKey === envKey) return cachedHomedirValue;
	try {
		cachedHomedirValue = homedir();
	} catch {
		cachedHomedirValue = "";
	}
	cachedHomedirEnvKey = envKey;
	return cachedHomedirValue;
}

function toHomePath(path: string, home: string): string {
	if (!home) return path;
	const homeNorm = home.replace(/\\/g, "/").replace(/\/+$/, "");
	if (!homeNorm) return path;
	const caseInsensitive =
		/^[A-Za-z]:(?:\/|$)/.test(homeNorm) || /^\/\/[^/]/.test(homeNorm) || process.platform === "win32";
	if (caseInsensitive) {
		if (
			path.length >= homeNorm.length &&
			path.slice(0, homeNorm.length).toLowerCase() === homeNorm.toLowerCase() &&
			(path.length === homeNorm.length || path[homeNorm.length] === "/")
		) {
			return path.length === homeNorm.length ? "~" : `~${path.slice(homeNorm.length)}`;
		}
		return path;
	}
	if (path === homeNorm) return "~";
	if (path.startsWith(`${homeNorm}/`)) return `~${path.slice(homeNorm.length)}`;
	return path;
}

/** Starship-style: keep last `depth` components; prefix with `…/` when parents were dropped. */
function applyPathDepth(path: string, depth: number): string {
	if (!Number.isFinite(depth) || depth <= 0) return path;
	const limit = Math.floor(depth);
	if (path === "~" || path === "/") return path;

	let components: string[];
	if (path.startsWith("~/")) {
		components = path.slice(2).split("/").filter(Boolean);
	} else if (/^[A-Za-z]:\//.test(path)) {
		components = path.slice(3).split("/").filter(Boolean);
	} else if (path.startsWith("/")) {
		components = path.slice(1).split("/").filter(Boolean);
	} else {
		components = path.split("/").filter(Boolean);
	}

	if (components.length <= limit) return path;
	return `…/${components.slice(-limit).join("/")}`;
}

export function formatCwdLabel(cwd: string, cwdIcon: string, options?: FormatCwdOptions): string {
	const mode = options?.mode ?? "basename";
	const normalized = normalizeDisplayPath(sanitizeDisplayText(cwd));
	let pathText: string;
	if (mode === "full") {
		const home = options?.home ?? getCachedHomedir();
		pathText = applyPathDepth(toHomePath(normalized, home), options?.depth ?? 0);
	} else if (normalized === "/") {
		pathText = "/";
	} else {
		const parts = normalized.split("/").filter(Boolean);
		pathText = parts[parts.length - 1] ?? normalized;
	}
	return cwdIcon ? `${cwdIcon} ${pathText}` : pathText;
}

function stripAnsi(text: string): string {
	return text.replace(/\u001B\[[0-9;]*m/g, "");
}

export function formatGitBranchText(branch: string, maxLength: GitBranchMaxLength = "full"): string {
	if (maxLength === "full" || visibleWidth(branch) <= maxLength) return branch;
	return stripAnsi(truncateToWidth(branch, maxLength, "…"));
}

let userHostLabel: string | undefined;

/** `user@host`, resolved once per process (userInfo() hits the passwd database). */
export function formatUsernameHostLabel(icon: string): string {
	if (userHostLabel === undefined) {
		try {
			const user = sanitizeDisplayText(userInfo().username);
			const host = sanitizeDisplayText(hostname());
			userHostLabel = user && host ? `${user}@${host}` : "";
		} catch {
			userHostLabel = "";
		}
	}
	if (!userHostLabel) return "";
	return icon ? `${icon} ${userHostLabel}` : userHostLabel;
}

export function formatTimeLabel(icon: string, nowMs = Date.now()): string {
	const now = new Date(nowMs);
	const hours = String(now.getHours()).padStart(2, "0");
	const minutes = String(now.getMinutes()).padStart(2, "0");
	const label = `${hours}:${minutes}`;
	return icon ? `${icon} ${label}` : label;
}

export function formatOsLabel(
	configuredIcon: string,
	mode: IconMode = "auto",
	platform: string = process.platform,
): string {
	return resolveOsIcon(configuredIcon, mode, platform);
}
