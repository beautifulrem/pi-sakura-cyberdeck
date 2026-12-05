import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type ColorMode, getColorMode, paintFg, type RGB } from "../shared/color";
import { normalizeWidth, resolveRightInset, sameLines } from "../shared/tui-context";
import {
	type CardMouseCapture,
	FRAME_RGB,
	frameBottom,
	frameTop,
	LEFT_RAIL,
	MIN_CARD_WIDTH,
	patchCardMouse,
	RAIL_COLUMNS,
	railLine,
	RIGHT_RAIL,
} from "./card-frame";
import { renderSakuraFrameGradient } from "./gradient";
import {
	collectPanelBgWrappers,
	CUSTOM_MESSAGE_BG_TOKENS,
	type PanelBgWrapper,
	panelBgSignature,
} from "./panel-bg";
import { installPrototypePatch } from "./prototype-patch-registry";
import { safeThemeFg } from "./style";

/**
 * Extension and system message card chrome: Sakura gradient rounded frame + lavender/theme rail
 * around Pi's `CustomMessageComponent` (used by extensions such as `@spences10/pi-lsp`'s
 * `[lsp-diagnostics]`, `pi.sendMessage`, and custom message renderers) as well as Pi's sibling
 * `customMessageBg` cards (`BranchSummaryMessageComponent`, `CompactionSummaryMessageComponent`,
 * and `SkillInvocationMessageComponent`).
 *
 * Body rows remain Pi's (or the plugin's) own render output at `cardWidth - 3` columns, with
 * only Pi's matching outer panel background fill stripped so cards stay transparent on any theme.
 * Wide plugin rows are clipped to the frame width, short unpadded rows are padded so the right
 * rail lines up, unclosed SGR is closed before the right rail, terminal images keep the left rail
 * only, and mouse clicks/drags map cleanly back to Pi's inner layout.
 */

type Cleanup = () => void;

type CustomMessageRuntime = {
	message?: { customType?: unknown };
	skillBlock?: { name?: unknown };
};

type CustomMessageCard = {
	width: number;
	innerWidth: number;
	label: string;
	colorMode: ColorMode;
	railStyle: string;
	bgSignature: string;
	prefix: number;
	inner: readonly string[];
	lines: string[];
};

// Fallback left rail when no active theme is available (sakura-macaron.json lavender #C7B8F5).
const CUSTOM_RAIL_RGB: RGB = [199, 184, 245];

const ANSI_ESCAPE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g;
const LINE_BREAK_OR_TAB = /[\r\n\t]+/g;
const UNSAFE_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function formatCustomCardLabel(raw: unknown, fallback = "MESSAGE"): string {
	if (typeof raw !== "string") return fallback;
	const clean = raw
		.replace(ANSI_ESCAPE, "")
		.replace(LINE_BREAK_OR_TAB, " ")
		.replace(UNSAFE_CONTROLS, "")
		.replace(/[_-]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return clean ? clean.toUpperCase() : fallback;
}

function customLeftRail(theme: Theme | undefined, colorMode: ColorMode): string {
	if (colorMode === "none") return LEFT_RAIL;
	if (theme) {
		const styled = safeThemeFg(theme, "customMessageLabel", LEFT_RAIL);
		const isUnstyled =
			styled === LEFT_RAIL ||
			styled === `${LEFT_RAIL}\x1b[39m` ||
			styled === `\x1b[39m${LEFT_RAIL}\x1b[39m` ||
			styled === `\x1b[0m${LEFT_RAIL}\x1b[39m`;
		if (!isUnstyled) return styled;
	}
	return paintFg(CUSTOM_RAIL_RGB, LEFT_RAIL, colorMode);
}

function buildCustomCard(
	inner: readonly string[],
	prefix: number,
	width: number,
	label: string,
	left: string,
	colorMode: ColorMode,
	bgWrappers: readonly PanelBgWrapper[],
): string[] {
	const right = paintFg(FRAME_RGB, RIGHT_RAIL, colorMode);
	const lines: string[] = inner.slice(0, prefix);
	lines.push(renderSakuraFrameGradient(frameTop(label, width)));
	const innerWidth = width - RAIL_COLUMNS;
	for (let i = prefix; i < inner.length; i += 1) {
		lines.push(railLine(inner[i]!, innerWidth, left, right, colorMode, bgWrappers));
	}
	lines.push(renderSakuraFrameGradient(frameBottom(width)));
	return lines;
}

export function patchCustomMessagePrototype(
	prototype: object,
	labelFor: (runtime: CustomMessageRuntime) => string,
	getTheme?: () => Theme | undefined,
	getRightInset?: () => number,
): Cleanup {
	const cards = new WeakMap<object, CustomMessageCard>();
	const captures = new WeakMap<object, CardMouseCapture>();

	const cleanupRender = installPrototypePatch(
		prototype,
		"render",
		"custom-message-render",
		({ predecessor, receiver, args }) => {
			const rawWidth = args[0];
			if (typeof rawWidth !== "number") {
				cards.delete(receiver as object);
				return Reflect.apply(predecessor, receiver, args);
			}
			const width = normalizeWidth(rawWidth);
			if (width <= 0) {
				cards.delete(receiver as object);
				return [];
			}
			if (width < MIN_CARD_WIDTH) {
				cards.delete(receiver as object);
				return Reflect.apply(predecessor, receiver, width === rawWidth ? args : [width, ...args.slice(1)]);
			}

			const rightInset = resolveRightInset(getRightInset, width, MIN_CARD_WIDTH);
			const cardWidth = width - rightInset;
			const innerWidth = cardWidth - RAIL_COLUMNS;
			const inner = Reflect.apply(predecessor, receiver, [innerWidth, ...args.slice(1)]);
			if (!Array.isArray(inner) || inner.length === 0) {
				cards.delete(receiver as object);
				return inner;
			}

			const lines = inner as string[];
			const prefix = lines[0] === "" ? 1 : 0; // Pi's Spacer(1) row stays above the frame
			if (prefix >= lines.length) {
				// Spacer-only / empty custom renderer output: never draw a hollow frame.
				cards.delete(receiver as object);
				return inner;
			}

			const label = labelFor(receiver as CustomMessageRuntime);
			const theme = getTheme?.();
			const colorMode = getColorMode();
			const railStyle = customLeftRail(theme, colorMode);
			const bgWrappers = collectPanelBgWrappers(CUSTOM_MESSAGE_BG_TOKENS, theme);
			const bgSignature = panelBgSignature(bgWrappers);
			const cached = cards.get(receiver as object);
			if (
				cached &&
				cached.width === width &&
				cached.innerWidth === innerWidth &&
				cached.label === label &&
				cached.colorMode === colorMode &&
				cached.railStyle === railStyle &&
				cached.bgSignature === bgSignature &&
				sameLines(cached.inner, lines)
			) {
				return cached.lines;
			}

			const rendered = buildCustomCard(lines, prefix, cardWidth, label, railStyle, colorMode, bgWrappers);
			cards.set(receiver as object, {
				width,
				innerWidth,
				label,
				colorMode,
				railStyle,
				bgSignature,
				prefix,
				inner: lines,
				lines: rendered,
			});
			return rendered;
		},
	);

	let cleanupMouse: Cleanup | undefined;
	const hasMouse = typeof (prototype as { handleMouse?: unknown }).handleMouse === "function";
	if (hasMouse) {
		try {
			cleanupMouse = patchCardMouse(prototype, "custom-message-mouse", cards, captures);
		} catch (error) {
			try {
				cleanupRender();
			} catch {
				// Best-effort rollback; preserve original install error.
			}
			throw error;
		}
	}

	return () => {
		try {
			cleanupMouse?.();
		} finally {
			cleanupRender();
		}
	};
}

type CustomMessageTarget = {
	exportName: string;
	labelFor: (runtime: CustomMessageRuntime) => string;
};

const TARGETS: readonly CustomMessageTarget[] = [
	{
		exportName: "CustomMessageComponent",
		labelFor: (runtime) => `◇ ${formatCustomCardLabel(runtime.message?.customType, "MESSAGE")}`,
	},
	{
		exportName: "BranchSummaryMessageComponent",
		labelFor: () => "◇ BRANCH",
	},
	{
		exportName: "CompactionSummaryMessageComponent",
		labelFor: () => "◇ COMPACTION",
	},
	{
		exportName: "SkillInvocationMessageComponent",
		labelFor: (runtime) => {
			const name = formatCustomCardLabel(runtime.skillBlock?.name, "");
			return name ? `◇ SKILL · ${name}` : "◇ SKILL";
		},
	},
];

function runCleanupsIsolated(list: readonly Cleanup[]): { hasError: boolean; firstError: unknown } {
	let firstError: unknown;
	let hasError = false;
	for (let i = list.length - 1; i >= 0; i -= 1) {
		try {
			list[i]?.();
		} catch (err) {
			if (!hasError) {
				hasError = true;
				firstError = err;
			}
		}
	}
	return { hasError, firstError };
}

export function installCustomMessageStyle(
	getTheme?: () => Theme | undefined,
	getRightInset?: () => number,
): Cleanup {
	const host = piCodingAgent as Record<string, unknown>;
	const cleanups: Cleanup[] = [];
	for (const target of TARGETS) {
		const ctor = host[target.exportName] as { prototype?: unknown } | undefined;
		if (!ctor || typeof ctor !== "function" || !ctor.prototype || typeof ctor.prototype !== "object") {
			continue;
		}
		try {
			cleanups.push(patchCustomMessagePrototype(ctor.prototype, target.labelFor, getTheme, getRightInset));
		} catch {
			// Skip unavailable or mutated host component without blocking remaining custom message cards.
		}
	}
	return () => {
		const { hasError, firstError } = runCleanupsIsolated(cleanups);
		if (hasError) throw firstError;
	};
}
