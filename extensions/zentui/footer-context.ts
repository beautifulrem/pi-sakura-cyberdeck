import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PolishedTuiConfig } from "./config";
import { sanitizeDisplayText } from "./extension-status";
import {
	buildContextDisplayLabel,
	buildCostLabel,
	buildTokenLabel,
	contextColorTier,
	formatCwdLabel,
	formatGitBranchText,
	formatOsLabel,
	getCachedContextUsage,
	getUsageTotals,
	resolveContextPercent,
	resolveEffectiveContextWindow,
	type UsageTotals,
} from "./format";
import { renderSakuraGradient } from "./gradient";
import type { LiveContextOverride } from "./live-context";
import type { FooterState } from "./state";
import { renderStyleForSource, type ThemeLike } from "./style";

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

export type FooterRenderContext = {
	readonly theme: ThemeLike;
	readonly state: FooterState;
	readonly config: PolishedTuiConfig;
	readonly colorSource: PolishedTuiConfig["colorSources"]["starship"];
	readonly iconMode: PolishedTuiConfig["icons"]["mode"];
	readonly separator: string;
	readonly separatorRaw: string;
	readonly nowMs: number;
	readonly detachedHead: boolean;
	readonly branchText: string | undefined;
	gitColor: (text: string) => string;
	getGitIcon: () => string;
	getCwdLabel: () => string;
	getGitStatusBlock: () => string;
	getGitStateBlock: () => string;
	getContextSegment: () => string;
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
			const tintedRest = rest ? renderStyleForSource(theme, colorSource, contextColor, rest) : "";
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
	const detachedHead = liveBranch === "detached" || (!liveBranch && Boolean(state.commit?.detached));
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
	const { ctx, theme, state, config, liveBranch, phase, separator, separatorRaw, nowMs } = input;
	const colorSource = config.colorSources.starship;
	const iconMode = config.icons.mode;
	const { detachedHead, branchText } = resolveBranchInfo(liveBranch, state, config);

	const gitColor = (text: string) => renderStyleForSource(theme, colorSource, config.colors.gitBranch, text);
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
		theme,
		state,
		config,
		colorSource,
		iconMode,
		separator,
		separatorRaw,
		nowMs,
		detachedHead,
		branchText,
		gitColor,
		getGitIcon,
		getCwdLabel,
		getGitStatusBlock,
		getGitStateBlock,
		getContextSegment,
		getTokensSegment,
		getCostSegment,
		getOsSegment,
	};
}
