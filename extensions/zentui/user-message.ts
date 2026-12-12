import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getColorMode, paintFg, type RGB } from "../shared/color";
import { normalizeWidth, resolveRightInset, sameLines } from "../shared/tui-context";
import type { PolishedTuiConfig } from "./config";
import { renderSakuraFrameGradient } from "./gradient";
import {
	collectPanelBgWrappers,
	EMPTY_PANEL_BG_WRAPPERS,
	type PanelBgWrapper,
	panelBgSignature,
	stripPanelBg,
	USER_MESSAGE_BG_TOKENS,
} from "./panel-bg";
import { componentPrototype } from "./host-components";
import { installPrototypePatch } from "./prototype-patch-registry";
import { safeThemeFg } from "./style";

/**
 * User prompt chrome: gradient hairlines above/below plus a sakura rail on the left.
 *
 * The message body is Pi's own UserMessageComponent render (markdown options, extension
 * markdown transformers, outputPad, OSC 133 prompt markers) at the reduced width, with only Pi's
 * outer `userMessageBg` panel fill stripped so the framed card stays transparent on any theme
 * while leading OSC 133 markers remain in front of the rail (see `railLine`). Copy-friendly mode
 * drops the rail so copied text has no extra glyphs.
 */

type Cleanup = () => void;

type UserMessageCard = {
	width: number;
	chromeKey: string;
	inner: readonly string[];
	lines: string[];
};

const RAIL_RGB: RGB = [242, 167, 198];
const MIN_WIDTH = 8;

function railFor(config: PolishedTuiConfig | undefined): { text: string; columns: number } {
	if (!config || config.features?.copyFriendly) return { text: "", columns: 0 };
	const glyph = typeof config.icons?.rail === "string" ? config.icons.rail : "▐";
	// Control characters would corrupt the row; fall back to the default glyph.
	const safe = /[\u0000-\u001f\u007f-\u009f]/.test(glyph) || visibleWidth(glyph) > 2 ? "▐" : glyph;
	const text = `${safe} `;
	return { text, columns: visibleWidth(text) };
}

/**
 * Leading OSC 133 prompt markers, matched exactly like Pi's own start-anchored
 * `OSC133_ZONE_PREFIX` (pi-tui tui-main-screen/layout/tui-alt-screen). Pi strips them only at
 * line start and fullscreen prompt navigation only finds rows that start with 133;A.
 */
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

function railLine(
	line: string,
	rail: string,
	bgWrappers: readonly PanelBgWrapper[],
): string {
	if (!rail && bgWrappers.length === 0) return line;
	// Keep Pi's markers in front of the rail: behind it they would leak to the terminal (a false
	// shell-prompt mark that also ends OSC 7501 program status) and prompt navigation would miss them.
	const markers = OSC133_ZONE_PREFIX.exec(line)?.[0] ?? "";
	const body = stripPanelBg(line.slice(markers.length), bgWrappers);
	return `${markers}${rail}${body}`;
}

export function renderUserMessageCard(
	inner: readonly string[],
	width: number,
	rail: string,
	border = renderSakuraFrameGradient("─".repeat(normalizeWidth(width))),
	bgWrappers: readonly PanelBgWrapper[] = EMPTY_PANEL_BG_WRAPPERS,
): string[] {
	const lines: string[] = [border];
	for (const line of inner) lines.push(railLine(line, rail, bgWrappers));
	lines.push(border);
	return lines;
}

export function installUserMessageStyle(
	getTheme?: () => Theme | undefined,
	getConfig?: () => PolishedTuiConfig,
	getRightInset?: () => number,
): Cleanup {
	const prototype = componentPrototype("UserMessageComponent");
	if (!prototype) return () => {};
	const cards = new WeakMap<object, UserMessageCard>();
	return installPrototypePatch(
		prototype,
		"render",
		"user-message-render",
		({ predecessor, receiver, args }) => {
			const rawWidth = args[0];
			if (typeof rawWidth !== "number") {
				return Reflect.apply(predecessor, receiver, args);
			}
			const width = normalizeWidth(rawWidth);
			if (width <= 0) {
				cards.delete(receiver as object);
				return [];
			}
			if (width < MIN_WIDTH) {
				cards.delete(receiver as object);
				return Reflect.apply(predecessor, receiver, width === rawWidth ? args : [width, ...args.slice(1)]);
			}
			const rightInset = resolveRightInset(getRightInset, width, MIN_WIDTH);
			const cardWidth = width - rightInset;
			const config = getConfig?.();
			const rail = railFor(config);
			const inner = Reflect.apply(predecessor, receiver, [cardWidth - rail.columns, ...args.slice(1)]);
			if (!Array.isArray(inner) || inner.length === 0) {
				cards.delete(receiver as object);
				return inner;
			}

			const lines = inner as string[];
			const activeTheme = getTheme?.();
			const railTheme = config?.colorSources?.userMessages === "theme" ? activeTheme : undefined;
			const bgWrappers = collectPanelBgWrappers(USER_MESSAGE_BG_TOKENS, activeTheme);
			// The brand frame stays gradient; colorSources.userMessages controls the rail only.
			const border = renderSakuraFrameGradient("─".repeat(cardWidth));
			const paintedRail = rail.text
				? railTheme
					? safeThemeFg(railTheme, "accent", rail.text)
					: paintFg(RAIL_RGB, rail.text)
				: "";
			const chromeKey = `${cardWidth}\0${paintedRail}\0${border}\0${getColorMode()}\0${panelBgSignature(bgWrappers)}`;
			const cached = cards.get(receiver as object);
			if (
				cached &&
				cached.width === width &&
				cached.chromeKey === chromeKey &&
				sameLines(cached.inner, lines)
			) {
				return cached.lines;
			}
			const card = renderUserMessageCard(lines, cardWidth, paintedRail, border, bgWrappers);
			cards.set(receiver as object, { width, chromeKey, inner: lines, lines: card });
			return card;
		},
	);
}
