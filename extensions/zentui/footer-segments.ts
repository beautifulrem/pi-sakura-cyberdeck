import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FOOTER_FORMAT_ALIASES, type PolishedTuiConfig, type SeparatorStyle } from "./config";
import { sanitizeDisplayText } from "./extension-status";
import { parseFooterFormat, renderFormatSplit, stripOrphanSeparators } from "./footer-format";
import {
	buildContextDisplayLabel,
	buildCostLabel,
	buildSessionDurationLabel,
	buildTokenLabel,
	contextColorTier,
	formatCwdLabel,
	formatGitBranchText,
	formatGitCommitSegment,
	formatGitMetricsSegment,
	formatOsLabel,
	formatPackageVersionSegment,
	formatRuntimeSegment,
	formatTimeLabel,
	formatUsernameHostLabel,
	getCachedContextUsage,
	getUsageTotals,
	resolveContextPercent,
	resolveEffectiveContextWindow,
	type UsageTotals,
} from "./format";
import { renderSakuraGradient } from "./gradient";
import { resolveRuntimeSymbol } from "./icons";
import type { LiveContextOverride } from "./live-context";
import type { FooterState } from "./state";
import { renderStyleForSource, type ThemeLike } from "./style";

export const SEPARATOR_TEXT: Record<SeparatorStyle, string> = {
	pipe: " | ",
	dot: " · ",
	chevron: " › ",
	none: " ",
};

export type FooterRenderInput = {
	ctx: ExtensionContext;
	theme: ThemeLike;
	state: FooterState;
	config: PolishedTuiConfig;
	liveBranch: string | null | undefined;
	liveContext: LiveContextOverride | undefined;
	/** Pre-fetched memoized context usage from cache-key check (avoids double lookup on miss). */
	contextUsage?: ReturnType<ExtensionContext["getContextUsage"]>;
	hasContextUsage?: boolean;
	/** Explicitly configured Pi compaction reserveTokens for the active model, if enabled. */
	compactionReserveTokens?: number;
	/** Pre-fetched memoized usage totals from cache-key check (avoids double lookup on miss). */
	usageTotals?: UsageTotals;
	phase: number;
	separator: string;
	separatorRaw: string;
	nowMs: number;
};

export type FooterSegmentContent = {
	left: string;
	middle: string;
	right: string;
};

export type FooterRenderContext = {
	readonly ctx: ExtensionContext;
	readonly theme: ThemeLike;
	readonly state: FooterState;
	readonly config: PolishedTuiConfig;
	readonly colorSource: PolishedTuiConfig["colorSources"]["starship"];
	readonly iconMode: PolishedTuiConfig["icons"]["mode"];
	readonly liveContext: LiveContextOverride | undefined;
	readonly phase: number;
	readonly separator: string;
	readonly separatorRaw: string;
	readonly nowMs: number;
	readonly detachedHead: boolean;
	readonly branchText: string | undefined;
	gitColor: (text: string) => string;
	gitStatusColor: (text: string) => string;
	getGitIcon: () => string;
	getCwdLabel: () => string;
	getGitStatusBlock: () => string;
	getGitStateBlock: () => string;
	getContextSegment: () => string;
	getTotals: () => UsageTotals;
	getTokensSegment: () => string;
	getCostSegment: () => string;
	getOsSegment: () => string;
};

function styleContextSegment(
	theme: ThemeLike,
	colorSource: PolishedTuiConfig["colorSources"]["starship"],
	contextColor: string,
	label: string,
	asciiGauge: boolean,
	style: string,
): string {
	if (!label || label === "--") {
		return renderStyleForSource(theme, colorSource, contextColor, label || "--");
	}
	// Truecolor gauge already carries macaron colors; only tint the trailing text / brackets.
	if (!asciiGauge && (style === "gauge" || style === "text+gauge")) {
		const split = label.match(/^(\[[\s\S]*?\])(\s*)(.*)$/);
		if (split) {
			const [, gaugePart, gap, rest] = split;
			const tintedRest = rest
				? renderStyleForSource(theme, colorSource, contextColor, rest)
				: "";
			return `${gaugePart}${gap}${tintedRest}`;
		}
	}
	return renderStyleForSource(theme, colorSource, contextColor, label);
}

function buildAheadBehind(state: FooterState, config: PolishedTuiConfig): string {
	const counts = config.footerSegments.gitCounts;
	if (state.ahead > 0 && state.behind > 0) {
		return counts
			? `${config.icons.ahead}${state.ahead}${config.icons.behind}${state.behind}`
			: config.icons.diverged;
	}
	if (state.ahead > 0) return counts ? `${config.icons.ahead}${state.ahead}` : config.icons.ahead;
	if (state.behind > 0) {
		return counts ? `${config.icons.behind}${state.behind}` : config.icons.behind;
	}
	return "";
}

function buildStatusFlags(state: FooterState, config: PolishedTuiConfig): string {
	const icons = config.icons;
	const parts: string[] = [];
	if (state.conflicted > 0) parts.push(icons.conflicted);
	if (state.stashed > 0) {
		parts.push(config.footerSegments.gitCounts ? `${icons.stashed}${state.stashed}` : icons.stashed);
	}
	if (state.deleted > 0) parts.push(icons.deleted);
	if (state.renamed > 0) parts.push(icons.renamed);
	if (state.modified > 0) parts.push(icons.modified);
	if (state.typechanged > 0) parts.push(icons.typechanged);
	if (state.staged > 0) parts.push(icons.staged);
	if (state.untracked > 0) parts.push(icons.untracked);
	return parts.join("");
}

function buildGitStatusBlock(
	state: FooterState,
	config: PolishedTuiConfig,
	gitStatusColor: (text: string) => string,
): string {
	if (state.gitUnavailable) return gitStatusColor("[git n/a]");
	const flags = buildStatusFlags(state, config);
	const aheadBehind = buildAheadBehind(state, config);
	if (!flags && !aheadBehind) return "";
	return gitStatusColor(`[${flags}${aheadBehind}]`);
}

function resolveContextWindow(
	contextUsage: ReturnType<ExtensionContext["getContextUsage"]>,
	modelWindow: number | undefined,
): number | undefined {
	if (contextUsage?.contextWindow !== undefined) return contextUsage.contextWindow;
	return modelWindow !== undefined && modelWindow > 0 ? modelWindow : undefined;
}

function contextColorForTier(
	colors: PolishedTuiConfig["colors"],
	tier: ReturnType<typeof contextColorTier>,
): string {
	if (tier === "error") return colors.contextError;
	if (tier === "warning") return colors.contextWarning;
	return colors.contextNormal;
}

function buildContextSegment(input: FooterRenderInput): string {
	const { ctx, theme, config, liveContext, phase } = input;
	const colorSource = config.colorSources.starship;
	const asciiGauge = config.icons.mode === "ascii";
	const contextUsage = input.hasContextUsage ? input.contextUsage : getCachedContextUsage(ctx);
	// Pi sizes context by the routed physical model; a virtual (routed) model itself
	// reports contextWindow 0, which `??` would keep. Prefer Pi's figure, then a real window,
	// and apply any explicit compaction reserveTokens cap so the gauge tracks the real budget.
	const rawWindow = resolveContextWindow(contextUsage, ctx.model?.contextWindow);
	const contextWindow = resolveEffectiveContextWindow(rawWindow, input.compactionReserveTokens);
	const contextPercent = resolveContextPercent({
		rawWindow,
		effectiveWindow: contextWindow,
		contextUsage,
		liveTokens: liveContext?.tokens,
	});
	const tier = contextColorTier(contextPercent, config.contextThresholds);
	const label = buildContextDisplayLabel({
		percent: contextPercent,
		contextWindow,
		style: config.contextStyle,
		asciiGauge,
		phase,
		tier,
	});
	return styleContextSegment(
		theme,
		colorSource,
		contextColorForTier(config.colors, tier),
		label,
		asciiGauge,
		config.contextStyle,
	);
}

function resolveBranchInfo(
	liveBranch: string | null | undefined,
	state: FooterState,
	config: PolishedTuiConfig,
): { detachedHead: boolean; branchText: string | undefined } {
	const detachedHead =
		liveBranch === "detached" || (!liveBranch && Boolean(state.commit?.detached));
	let branch: string | undefined;
	if (liveBranch && liveBranch !== "detached") {
		branch = sanitizeDisplayText(liveBranch);
	} else if (!detachedHead) {
		branch = state.branch;
	}
	const branchText = branch ? formatGitBranchText(branch, config.gitBranch.maxLength) : undefined;
	return { detachedHead, branchText };
}

export function createFooterRenderContext(input: FooterRenderInput): FooterRenderContext {
	const { ctx, theme, state, config, liveBranch, liveContext, phase, separator, separatorRaw, nowMs } =
		input;
	const colorSource = config.colorSources.starship;
	const iconMode = config.icons.mode;
	const { detachedHead, branchText } = resolveBranchInfo(liveBranch, state, config);

	const gitColor = (text: string) =>
		renderStyleForSource(theme, colorSource, config.colors.gitBranch, text);
	const gitStatusColor = (text: string) =>
		renderStyleForSource(theme, colorSource, config.colors.gitStatus, text);

	let gitIconCache: string | undefined;
	const getGitIcon = () => {
		if (gitIconCache === undefined) {
			gitIconCache = config.icons.git ? gitColor(config.icons.git) : "";
		}
		return gitIconCache;
	};

	let cwdCache: string | undefined;
	const getCwdLabel = () => {
		if (cwdCache === undefined) {
			const cwdPlain = formatCwdLabel(ctx.cwd, config.icons.cwd, {
				mode: config.pathDisplay.mode,
				depth: config.pathDisplay.depth,
			});
			cwdCache =
				iconMode === "ascii"
					? renderStyleForSource(theme, colorSource, config.colors.cwd, cwdPlain)
					: renderSakuraGradient(cwdPlain, phase * 0.25);
		}
		return cwdCache;
	};

	let statusBlockCache: string | undefined;
	const getGitStatusBlock = () => {
		if (statusBlockCache === undefined) {
			statusBlockCache = buildGitStatusBlock(state, config, gitStatusColor);
		}
		return statusBlockCache;
	};

	let stateBlockCache: string | undefined;
	const getGitStateBlock = () => {
		if (stateBlockCache === undefined) {
			stateBlockCache = state.gitStateLabel ? gitStatusColor(state.gitStateLabel) : "";
		}
		return stateBlockCache;
	};

	let contextCache: string | undefined;
	const getContextSegment = () => {
		if (contextCache === undefined) contextCache = buildContextSegment(input);
		return contextCache;
	};

	let totalsCache: UsageTotals | undefined = input.usageTotals;
	const getTotals = () => {
		if (totalsCache === undefined) totalsCache = getUsageTotals(ctx);
		return totalsCache;
	};

	const getTokensSegment = () =>
		renderStyleForSource(
			theme,
			colorSource,
			config.colors.tokens,
			buildTokenLabel(getTotals(), config.icons.cacheHit),
		);

	const getCostSegment = () =>
		renderStyleForSource(theme, colorSource, config.colors.cost, buildCostLabel(getTotals()));

	const getOsSegment = () => {
		const osPlain = formatOsLabel(config.icons.os, iconMode);
		return iconMode === "ascii"
			? renderStyleForSource(theme, colorSource, config.colors.os, osPlain)
			: renderSakuraGradient(osPlain, (phase + 0.4) % 1);
	};

	return {
		ctx,
		theme,
		state,
		config,
		colorSource,
		iconMode,
		liveContext,
		phase,
		separator,
		separatorRaw,
		nowMs,
		detachedHead,
		branchText,
		gitColor,
		gitStatusColor,
		getGitIcon,
		getCwdLabel,
		getGitStatusBlock,
		getGitStateBlock,
		getContextSegment,
		getTotals,
		getTokensSegment,
		getCostSegment,
		getOsSegment,
	};
}

function renderFormattedRuntime(rc: FooterRenderContext): string {
	if (!rc.state.runtime) return "";
	const symbol = resolveRuntimeSymbol(rc.state.runtime.name, rc.state.runtime.symbol, rc.iconMode);
	const label = rc.state.runtime.version ? `${symbol} ${rc.state.runtime.version}` : symbol;
	return renderStyleForSource(rc.theme, rc.colorSource, rc.state.runtime.style, label);
}

function renderFormattedBranch(rc: FooterRenderContext): string {
	if (!rc.branchText) return "";
	const icon = rc.getGitIcon();
	const styled = rc.gitColor(rc.branchText);
	return icon ? `${icon} ${styled}` : styled;
}

const VARIABLE_RENDERERS: ReadonlyMap<string, (rc: FooterRenderContext) => string> = new Map<
	string,
	(rc: FooterRenderContext) => string
>([
	["cwd", (rc) => rc.getCwdLabel()],
	["git_branch", renderFormattedBranch],
	["git_status", (rc) => rc.getGitStatusBlock()],
	["git_state", (rc) => rc.getGitStateBlock()],
	["runtime", renderFormattedRuntime],
	[
		"session_duration",
		(rc) =>
			rc.state.sessionStartEpoch
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.sessionDuration,
						buildSessionDurationLabel(rc.state.sessionStartEpoch, rc.nowMs),
					)
				: "",
	],
	[
		"username",
		(rc) =>
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.username,
				formatUsernameHostLabel(rc.config.icons.username),
			),
	],
	["os", (rc) => rc.getOsSegment()],
	[
		"time",
		(rc) =>
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.time,
				formatTimeLabel(rc.config.icons.time, rc.nowMs),
			),
	],
	["context", (rc) => rc.getContextSegment()],
	["tokens", (rc) => rc.getTokensSegment()],
	["cost", (rc) => rc.getCostSegment()],
	[
		"package",
		(rc) =>
			formatPackageVersionSegment(
				rc.theme,
				rc.state.packageVersion,
				rc.colorSource,
				rc.iconMode,
				rc.config.icons.package,
				rc.config.colors.packageVersion,
			),
	],
	[
		"package_version",
		(rc) =>
			rc.state.packageVersion?.version
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.packageVersion,
						rc.state.packageVersion.version,
					)
				: "",
	],
	[
		"sep",
		(rc) =>
			renderStyleForSource(rc.theme, rc.colorSource, rc.config.colors.separator, rc.separatorRaw),
	],
	[
		"git_commit",
		(rc) =>
			formatGitCommitSegment(
				rc.theme,
				rc.state.commit,
				rc.config.gitCommit,
				rc.colorSource,
				rc.config.colors.gitCommit,
			),
	],
	[
		"git_tag",
		(rc) =>
			rc.config.gitCommit.showTag && rc.state.commit?.tag
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.gitCommit,
						rc.state.commit.tag,
					)
				: "",
	],
	[
		"git_metrics",
		(rc) =>
			formatGitMetricsSegment(
				rc.theme,
				rc.state.metrics,
				rc.config.gitMetrics,
				rc.colorSource,
				rc.config.colors.gitMetricsAdded,
				rc.config.colors.gitMetricsDeleted,
			),
	],
	[
		"git_added",
		(rc) =>
			rc.state.metrics
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.gitMetricsAdded,
						`+${rc.state.metrics.added}`,
					)
				: "",
	],
	[
		"git_deleted",
		(rc) =>
			rc.state.metrics
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.gitMetricsDeleted,
						`−${rc.state.metrics.deleted}`,
					)
				: "",
	],
]);

export function renderFooterVariable(rc: FooterRenderContext, name: string): string {
	const canonical = Object.hasOwn(FOOTER_FORMAT_ALIASES, name)
		? FOOTER_FORMAT_ALIASES[name]!
		: name;
	const renderer = VARIABLE_RENDERERS.get(canonical);
	return renderer ? renderer(rc) : "";
}

function buildDetachedCommitTag(rc: FooterRenderContext): string {
	if (!rc.config.footerSegments.gitCommit || !rc.state.commit?.oid) return "";
	const shortHash = rc.state.commit.oid.slice(0, rc.config.gitCommit.hashLength);
	const tag = rc.config.gitCommit.showTag && rc.state.commit.tag ? rc.state.commit.tag : "";
	const inner = tag ? `${shortHash} ${tag}` : shortHash;
	return renderStyleForSource(rc.theme, rc.colorSource, rc.config.colors.gitCommit, `(${inner})`);
}

function buildDefaultBranchLabel(rc: FooterRenderContext): string {
	const segments = rc.config.footerSegments;
	const parts: string[] = [];
	if (segments.gitBranch) {
		if (rc.branchText) {
			parts.push("on", rc.getGitIcon(), rc.gitColor(rc.branchText));
		} else if (rc.detachedHead) {
			// `HEAD` uses git-branch style; `(hash)` uses git-commit style
			// (bold green) per Starship `git_commit` format.
			parts.push("on", rc.getGitIcon(), rc.gitColor("HEAD"), buildDetachedCommitTag(rc));
		}
	}
	if (segments.gitStatus) parts.push(rc.getGitStatusBlock());
	if (segments.gitBranch || segments.gitStatus) parts.push(rc.getGitStateBlock());
	return parts.filter(Boolean).join(" ");
}

function buildDefaultSessionDuration(rc: FooterRenderContext): string {
	if (!rc.config.footerSegments.sessionDuration || !rc.state.sessionStartEpoch) return "";
	const timeLabel = buildSessionDurationLabel(rc.state.sessionStartEpoch, rc.nowMs);
	const prefix = renderStyleForSource(rc.theme, rc.colorSource, "", "up for");
	const time = renderStyleForSource(
		rc.theme,
		rc.colorSource,
		rc.config.colors.sessionDuration,
		timeLabel,
	);
	return `${prefix} ${time}`;
}

function buildDefaultLeft(rc: FooterRenderContext): string {
	const segments = rc.config.footerSegments;
	const parts: string[] = [];
	if (segments.os) parts.push(rc.getOsSegment());
	if (segments.username) {
		parts.push(
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.username,
				formatUsernameHostLabel(rc.config.icons.username),
			),
		);
	}
	if (segments.cwd) parts.push(rc.getCwdLabel());
	parts.push(buildDefaultBranchLabel(rc));
	// Skip standalone gitCommit when hash is already folded into the branch display on detached HEAD.
	if (segments.gitCommit && !(rc.detachedHead && segments.gitBranch)) {
		parts.push(
			formatGitCommitSegment(
				rc.theme,
				rc.state.commit,
				rc.config.gitCommit,
				rc.colorSource,
				rc.config.colors.gitCommit,
			),
		);
	}
	if (segments.gitMetrics) {
		parts.push(
			formatGitMetricsSegment(
				rc.theme,
				rc.state.metrics,
				rc.config.gitMetrics,
				rc.colorSource,
				rc.config.colors.gitMetricsAdded,
				rc.config.colors.gitMetricsDeleted,
			),
		);
	}
	if (segments.packageVersion) {
		parts.push(
			formatPackageVersionSegment(
				rc.theme,
				rc.state.packageVersion,
				rc.colorSource,
				rc.iconMode,
				rc.config.icons.package,
				rc.config.colors.packageVersion,
			),
		);
	}
	if (segments.runtime) {
		parts.push(
			formatRuntimeSegment(
				rc.theme,
				rc.state.runtime,
				rc.config.colors.runtimePrefix,
				rc.colorSource,
				rc.iconMode,
			),
		);
	}
	parts.push(buildDefaultSessionDuration(rc));
	return parts.filter(Boolean).join(" ");
}

function buildDefaultRight(rc: FooterRenderContext): string {
	const segments = rc.config.footerSegments;
	const parts: string[] = [];
	if (segments.context) parts.push(rc.getContextSegment());
	if (segments.tokens) parts.push(rc.getTokensSegment());
	if (segments.cost) parts.push(rc.getCostSegment());
	if (segments.time) {
		parts.push(
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.time,
				formatTimeLabel(rc.config.icons.time, rc.nowMs),
			),
		);
	}
	return parts.filter(Boolean).join(rc.separator);
}

export function buildDefaultFooterContent(rc: FooterRenderContext): FooterSegmentContent {
	return {
		left: buildDefaultLeft(rc),
		middle: "",
		right: buildDefaultRight(rc),
	};
}

export function buildFormattedFooterContent(rc: FooterRenderContext): FooterSegmentContent {
	const { left, middle, right } = renderFormatSplit(
		parseFooterFormat(rc.config.footerFormat),
		(name) => renderFooterVariable(rc, name),
	);
	const glyph = rc.separatorRaw.trim();
	return {
		left: stripOrphanSeparators(left, glyph),
		middle: stripOrphanSeparators(middle, glyph),
		right: stripOrphanSeparators(right, glyph),
	};
}
