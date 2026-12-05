import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ColorMode, RGB } from "../shared/color";
import { normalizeWidth } from "../shared/tui-context";
import { splitGraphemes } from "./gradient";
import { type PanelBgWrapper, stripPanelBg } from "./panel-bg";
import { installPrototypePatch, type PrototypePatchAdapter } from "./prototype-patch-registry";

/**
 * Shared Sakura rounded-card frame geometry, row rail formatting, and mouse hit-test remapping
 * used by tool execution cards and extension/system custom message cards.
 */

// Right vertical rail matches the sky-blue (#9FD3F2) right end of the linear frame gradient.
export const FRAME_RGB: RGB = [159, 211, 242];
export const LEFT_RAIL = "┃ ";
export const RIGHT_RAIL = "│";
export const LEFT_COLUMNS = 2; // visible width of LEFT_RAIL
export const RAIL_COLUMNS = 3; // visible width of LEFT_RAIL + RIGHT_RAIL
export const MIN_CARD_WIDTH = 12;

export type MouseEventLike = { type?: unknown; x: number; y: number; width: number; height: number };
export type CardMouseCapture = { x: number; y: number; width: number; height: number };
export type CardGeometry = {
	width: number;
	innerWidth: number;
	/** Number of leading inner lines kept outside the frame (Pi's spacer row). */
	prefix: number;
	inner: readonly string[];
};

// Terminal graphics sequences (same prefixes pi-tui's TUI uses to recognise image rows).
const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";

export function isTerminalImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

/**
 * One body row inside the rails.
 *
 * - Text rows: Pi's line unchanged apart from stripping its matching outer panel background fill,
 *   clipped if wider than `innerWidth`, and padded with spaces when shorter so the right rail
 *   always lines up. Unclosed SGR is closed before padding and the right rail.
 * - Terminal image rows: left rail + Pi's line, nothing after it so nothing draws over the image.
 */
export function railLine(
	rawLine: string,
	innerWidth: number,
	left: string,
	right: string,
	colorMode: ColorMode,
	bgWrappers: readonly PanelBgWrapper[],
): string {
	const line = typeof rawLine === "string" ? rawLine : "";
	if (isTerminalImageLine(line)) return `${left}${line}`;
	const clean = stripPanelBg(line, bgWrappers);
	const lineWidth = visibleWidth(clean);
	let body = clean;
	let bodyWidth = lineWidth;
	if (lineWidth > innerWidth) {
		body = truncateToWidth(clean, innerWidth, "");
		bodyWidth = visibleWidth(body);
	}
	const pad = innerWidth - bodyWidth;
	const reset =
		colorMode !== "none" && body.includes("\x1b[") && !body.endsWith("\x1b[0m") ? "\x1b[0m" : "";
	return `${left}${body}${reset}${pad > 0 ? " ".repeat(pad) : ""}${right}`;
}

/** `╭─ label ───╮` fitted to exactly `width` cells (label clipped per grapheme, no ellipsis). */
export function frameTop(label: string, width: number): string {
	const safeWidth = normalizeWidth(width);
	if (safeWidth <= 1) return safeWidth === 1 ? "╭" : "";
	const inner = safeWidth - 2;
	let used = 0;
	let text = "";
	for (const grapheme of splitGraphemes(`─ ${label} `)) {
		const w = visibleWidth(grapheme);
		if (used + w > inner) break;
		text += grapheme;
		used += w;
	}
	return `╭${text}${"─".repeat(Math.max(0, inner - used))}╮`;
}

export function frameBottom(width: number): string {
	const safeWidth = normalizeWidth(width);
	if (safeWidth <= 1) return safeWidth === 1 ? "╰" : "";
	return `╰${"─".repeat(safeWidth - 2)}╯`;
}

/**
 * Map a mouse event on a framed card back to Pi's own layout (inner width, rows without the
 * frame). Returns undefined for frame/rail cells unless an active press capture is in effect.
 */
export function mapCardMouseEvent<T extends MouseEventLike>(
	event: T,
	card: CardGeometry | undefined,
	capture?: CardMouseCapture,
): T | undefined {
	if (capture && (event.type === "drag" || event.type === "release" || event.type === "move")) {
		return {
			...event,
			x: event.x - capture.x,
			y: event.y - capture.y,
			width: capture.width,
			height: capture.height,
		};
	}
	if (!card) return undefined;
	const { prefix, inner } = card;
	const bodyEnd = prefix + 1 + (inner.length - prefix); // exclusive row index of the body
	let y: number;
	if (event.y < prefix) y = event.y;
	else if (event.y > prefix && event.y < bodyEnd) y = event.y - 1;
	else return undefined;
	const x = event.x - LEFT_COLUMNS;
	if (x < 0 || x >= card.innerWidth) return undefined; // rail cells
	return { ...event, y, x, width: card.innerWidth, height: inner.length };
}

/**
 * Patch a framed card prototype's `handleMouse` so clicks and drag captures map cleanly through
 * the Sakura top border and left/right rails back to Pi's inner layout.
 */
export function patchCardMouse(
	prototype: object,
	adapter: PrototypePatchAdapter,
	cards: WeakMap<object, CardGeometry>,
	captures: WeakMap<object, CardMouseCapture>,
): () => void {
	return installPrototypePatch(prototype, "handleMouse", adapter, ({ predecessor, receiver, args }) => {
		const receiverObj = receiver as object;
		const event = args[0] as MouseEventLike | undefined;
		const card = cards.get(receiverObj);
		const capture = captures.get(receiverObj);
		const isCapturedEvent =
			capture !== undefined &&
			(event?.type === "drag" || event?.type === "release" || event?.type === "move");
		if (!event || typeof event.x !== "number" || typeof event.y !== "number") {
			if (event?.type === "release") captures.delete(receiverObj);
			return Reflect.apply(predecessor, receiver, args);
		}
		if (!isCapturedEvent && (!card || event.width !== card.width)) {
			if (event.type === "release") captures.delete(receiverObj);
			return Reflect.apply(predecessor, receiver, args);
		}
		const mapped = mapCardMouseEvent(event, card, capture);
		if (!mapped) {
			if (event.type === "release") captures.delete(receiverObj);
			return undefined;
		}
		try {
			const result = Reflect.apply(predecessor, receiver, [mapped, ...args.slice(1)]) as
				| { capture?: unknown }
				| undefined;
			if (event.type === "release") {
				captures.delete(receiverObj);
			} else if (result && typeof result === "object" && result.capture) {
				captures.set(receiverObj, {
					x: event.x - mapped.x,
					y: event.y - mapped.y,
					width: mapped.width,
					height: mapped.height,
				});
			} else if (event.type === "press") {
				captures.delete(receiverObj);
			}
			return result;
		} finally {
			if (event.type === "release") captures.delete(receiverObj);
		}
	});
}
