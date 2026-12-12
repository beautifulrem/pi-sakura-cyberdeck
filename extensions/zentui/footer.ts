import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type ColorMode, getColorMode } from "../shared/color";
import { normalizeWidth } from "../shared/tui-context";
import type { PolishedTuiConfig } from "./config";
import {
	type ExtensionStatusCache,
	type FooterFrame,
	type FooterFrameCache,
	EMPTY_EXTENSION_STATUSES,
	buildStaticFrameKey,
	getFooterVisibility,
	matchesStaticFrameCache,
	resolveThemeCacheKey,
	sameStatusMap,
	serializeExtensionStatusConfig,
	snapshotStatusMap,
} from "./footer-cache";
import {
	collectExtensionStatusSegments,
	type ExtensionStatusSegment,
	type ExtensionStatusSegmentsByPlacement,
} from "./extension-status";
import { createFooterRenderContext } from "./footer-context";
import { canonicalFormatVariables } from "./footer-format";
import { buildDefaultFooterContent, buildFormattedFooterContent, SEPARATOR_TEXT } from "./footer-segments";
import { getCachedContextUsage, getUsageTotals } from "./session-usage";
import { pulsePhase, renderSakuraGradient } from "./gradient";
import type { LiveContextOverride } from "./live-context";
import type { FooterState } from "./state";
import { renderStyleForSource, type ThemeLike } from "./style";

function fitStatusTexts(statusTexts: string[], maxWidth: number, separator: string): string {
	if (maxWidth <= 0) return "";
	const fitted: string[] = [];
	const gap = visibleWidth(separator);
	let used = 0;
	for (const text of statusTexts) {
		if (!text) continue;
		const next = used + (fitted.length ? gap : 0) + visibleWidth(text);
		if (next > maxWidth) {
			if (!fitted.length && maxWidth > 1) return truncateToWidth(text, maxWidth, "…");
			break;
		}
		fitted.push(text);
		used = next;
	}
	return fitted.join(separator);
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
			leftStatus: fitStatusTexts(extensionLeft, Math.max(0, available - leftConnectorWidth), separator),
			rightStatus: "",
		};
	}
	if (extensionRight.length > 0) {
		return {
			leftStatus: "",
			rightStatus: fitStatusTexts(extensionRight, Math.max(0, available - rightConnectorWidth), separator),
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
	const rightConnectorWidth = builtInRight && extensionRight.length > 0 ? visibleWidth(separator) : 0;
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

/**
 * The pulse re-renders the whole TUI 4×/s, so it is opt-in
 * (`animations.footerPulse`) and only runs while the agent is working and
 * something on screen is actually phase-tinted.
 */
export function footerWantsPulse(config: PolishedTuiConfig): boolean {
	if (!config.animations.footerPulse || config.icons.mode === "ascii") return false;
	if (config.footerFormat) {
		const vars = canonicalFormatVariables(config.footerFormat);
		return vars.has("cwd") || vars.has("os") || (vars.has("context") && config.contextStyle !== "text");
	}
	const segments = config.footerSegments;
	return (segments.context && config.contextStyle !== "text") || segments.cwd || segments.os;
}

export function installFooter(
	ctx: ExtensionContext,
	state: FooterState,
	getConfig: () => PolishedTuiConfig,
	hooks: FooterHooks,
): void {
	ctx.ui.setFooter((tui, theme, footerData) => {
		let disposed = false;
		let frameCache: FooterFrameCache | undefined;
		let extStatusCache: ExtensionStatusCache | undefined;

		hooks.setRequestRender(() => tui.requestRender());
		hooks.onMount?.(tui);
		hooks.setExtensionStatusesGetter?.(() => footerData.getExtensionStatuses());
		const unsubscribeBranch = footerData.onBranchChange(() => {
			if (disposed) return;
			frameCache = undefined;
			hooks.scheduleProjectRefresh();
			tui.requestRender();
		});

		let pulseTimer: ReturnType<typeof setInterval> | undefined;
		const syncPulse = () => {
			if (disposed) return;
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

		const renderFooterLine = (frame: FooterFrame): string => {
			const { width, theme: activeTheme, config, rawStatuses, extStatusConfigKey, colorMode } = frame;
			const colorSource = config.colorSources.starship;
			const phase = pulseTimer ? pulsePhase() : 0;
			const separatorRaw = SEPARATOR_TEXT[config.separator];
			const separator =
				config.separator === "none" ? separatorRaw : renderSakuraGradient(separatorRaw, phase * 0.5);
			const innerWidth = Math.max(1, width - 2);

			const rc = createFooterRenderContext({ ...frame, phase, separator, separatorRaw });
			const {
				left: contentLeft,
				middle: contentMiddle,
				right: contentRight,
			} = config.footerFormat ? buildFormattedFooterContent(rc) : buildDefaultFooterContent(rc);

			const extensionStatuses = getExtensionStatuses(rawStatuses, config, extStatusConfigKey, colorMode);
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

			const frame: FooterFrame = {
				ctx,
				state,
				config,
				vis,
				width: safeWidth,
				theme: activeTheme,
				colorMode,
				rawStatuses,
				extStatusConfigKey,
				liveBranch,
				liveContext,
				compactionReserveTokens,
				nowMs,
				hasContextUsage: vis.needsContext,
				contextUsage: vis.needsContext ? getCachedContextUsage(ctx) : undefined,
				usageTotals: vis.needsUsage ? getUsageTotals(ctx) : undefined,
			};
			if (pulseTimer !== undefined) {
				frameCache = undefined;
				return [renderFooterLine(frame)];
			}

			const themeKey = resolveThemeCacheKey(activeTheme, colorMode);
			const key = buildStaticFrameKey(frame);
			if (matchesStaticFrameCache(frameCache, safeWidth, colorMode, themeKey, key, rawStatuses)) {
				return frameCache.lines;
			}
			const lines = [renderFooterLine(frame)];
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
				if (disposed) return;
				disposed = true;
				if (pulseTimer) clearInterval(pulseTimer);
				pulseTimer = undefined;
				frameCache = undefined;
				extStatusCache = undefined;
				try {
					unsubscribeBranch();
				} catch {
					// A disposed host may have dropped the listener already.
				}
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
				if (disposed) return [""];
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
