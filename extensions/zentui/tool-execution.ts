import { type Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type ColorMode, getColorMode, paintFg, type RGB } from "../shared/color";
import { normalizeWidth, resolveRightInset, sameLines } from "../shared/tui-context";
import { renderSakuraFrameGradient, splitGraphemes } from "./gradient";
import {
	collectPanelBgWrappers,
	type PanelBgWrapper,
	panelBgSignature,
	stripPanelBg,
	TOOL_PANEL_BG_TOKENS,
} from "./panel-bg";
import { installPrototypePatch } from "./prototype-patch-registry";
import { safeThemeFg } from "./style";

/**
 * Tool card chrome: sakura gradient title frame + status rail around Pi's own tool rendering.
 *
 * Body lines are Pi's render output at `width - 3` columns, with only Pi's outer panel background
 * fill (`toolPendingBg` / `toolSuccessBg` / `toolErrorBg`) stripped so the framed card stays
 * transparent on any theme; foreground styles, semantic colors, and any ANSI background emitted
 * by tool output itself stay untouched. Only hidden cards stay stock; `renderShell: "self"` tools
 * such as `edit` and results with images (e.g. `read` of a PNG on a vision model, browser
 * screenshots) are framed like any other. Terminal image rows are passed through untouched apart
 * from the left rail (see `railLine`).
 *
 * Why a component hook instead of `pi.registerToolRenderer()`: that API selects a tool's own
 * `renderShell`/`renderCall`/`renderResult`, which draws the *inside* of the tool row. This card
 * frames the whole rendered row (Pi's box, title and status) and remaps mouse hit-testing to it,
 * so it has to hook `ToolExecutionComponent` itself. The hook is registered through
 * `installPrototypePatch` (idempotent, removable, shielded from other Zentui forks).
 */

type Cleanup = () => void;
type ToolStatus = "running" | "ok" | "error";

/** Private ToolExecutionComponent fields read defensively (present in Pi 0.87.1 and 0.99.1). */
type ToolExecutionRuntime = {
	isPartial?: unknown;
	result?: { isError?: unknown; content?: unknown; details?: unknown };
	toolName?: unknown;
	expanded?: unknown;
	hideComponent?: unknown;
};

type MouseEventLike = { type?: unknown; x: number; y: number; width: number; height: number };
type CardMouseCapture = { x: number; y: number; width: number; height: number };

type CardRender = {
	width: number;
	innerWidth: number;
	status: ToolStatus;
	expanded: boolean;
	name: string;
	colorMode: string;
	statusStyle: string;
	bgSignature: string;
	added: number;
	removed: number;
	/** Number of leading inner lines kept outside the frame (Pi's spacer row). */
	prefix: number;
	inner: readonly string[];
	lines: string[];
};

// Fallback only when no active theme is available. Semantic status rails follow Pi's theme.
const STATUS_RGB: Record<ToolStatus, RGB> = {
	running: [159, 211, 242],
	ok: [174, 229, 197],
	error: [255, 143, 163],
};
// Right vertical rail matches the sky-blue (#9FD3F2) right end of the linear frame gradient.
const FRAME_RGB: RGB = [159, 211, 242];
const LEFT_RAIL = "┃ ";
const RIGHT_RAIL = "│";
const LEFT_COLUMNS = 2; // visible width of LEFT_RAIL
const RAIL_COLUMNS = 3; // visible width of LEFT_RAIL + RIGHT_RAIL
const MIN_WIDTH = 12;

function toolStatus(runtime: ToolExecutionRuntime): ToolStatus | undefined {
	if (typeof runtime.isPartial !== "boolean") return undefined; // unknown shape: stay stock
	if (runtime.isPartial) return "running";
	return runtime.result?.isError === true ? "error" : "ok";
}

function toolLabelName(runtime: ToolExecutionRuntime): string {
	const raw = typeof runtime.toolName === "string" && runtime.toolName ? runtime.toolName : "tool";
	// Chrome only (never body content): drop control characters so the frame cannot be corrupted.
	return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replaceAll("_", " ").toUpperCase();
}

// Terminal graphics sequences (same prefixes pi-tui's TUI uses to recognise image rows).
const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";

function isTerminalImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

/**
 * Stock rendering only where a frame cannot work: hidden cards.
 *
 * `renderShell: "self"` tools (e.g. `edit`, which renders its own diff) are framed too — Pi's
 * self-shell render is `["", ...content]`, which the card's `prefix` handling already accounts
 * for, and the card draws rails rather than a second box. Image results are framed as well:
 * whether Pi draws an image, a text fallback or nothing depends on the model (non-vision models
 * never get image blocks from `read`) and the terminal, so skipping the frame for them made the
 * same tool look different from one session to the next.
 */
function isFrameable(runtime: ToolExecutionRuntime): boolean {
	return runtime.hideComponent !== true;
}

/**
 * One body row inside the rails.
 *
 * - Text rows: Pi's line unchanged, padded with spaces only when it is shorter than the inner
 *   width (Pi's Box rows already fill it; image spacers and image placeholder rows are `""`), so
 *   the right rail always lines up.
 * - Terminal image rows: left rail + Pi's line, nothing after it. Kitty draws without moving the
 *   cursor and iTerm2 rows start with a cursor-up, so any text placed after the sequence would land
 *   on top of the picture; the image itself is drawn one rail further right, which Pi already
 *   leaves room for (images are at most `width - 2` cells wide).
 */
function railLine(
	line: string,
	innerWidth: number,
	left: string,
	right: string,
	colorMode: ColorMode,
	bgWrappers: readonly PanelBgWrapper[],
): string {
	if (isTerminalImageLine(line)) return `${left}${line}`;
	const clean = stripPanelBg(line, bgWrappers);
	// A self-rendered tool may return rows wider than the width it was given; clip them so the
	// right rail stays inside the card instead of being cut off by the terminal.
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

export type DiffStats = { added: number; removed: number };

/**
 * `+N −M` from the tool result's own unified diff (`result.details.diff`, as Pi's edit tool
 * provides). Read, never rewritten — unlike counting markers in the rendered body.
 */
export function diffStats(diff: string | undefined): DiffStats | undefined {
	if (typeof diff !== "string" || !diff) return undefined;
	let added = 0;
	let removed = 0;
	let oldLeft = 0;
	let newLeft = 0;
	for (const line of diff.split(/\r?\n/)) {
		const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunk) {
			oldLeft = Number(hunk[2] ?? 1);
			newLeft = Number(hunk[4] ?? 1);
			continue;
		}
		const inHunk = oldLeft > 0 || newLeft > 0;
		if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) continue;
		if (line.startsWith("+")) {
			added += 1;
			newLeft = Math.max(0, newLeft - 1);
		} else if (line.startsWith("-")) {
			removed += 1;
			oldLeft = Math.max(0, oldLeft - 1);
		} else if (line.startsWith(" ") || (inHunk && line === "")) {
			oldLeft = Math.max(0, oldLeft - 1);
			newLeft = Math.max(0, newLeft - 1);
		}
	}
	return added || removed ? { added, removed } : undefined;
}

/**
 * Diff stats per result object. Pi replaces `result` on every update, so cached frames reuse the
 * counts without re-parsing a possibly large diff; the stored diff string still guards against a
 * result whose details were changed in place.
 */
const resultStats = new WeakMap<object, { diff: string | undefined; stats: DiffStats | undefined }>();

function statsForResult(result: ToolExecutionRuntime["result"]): DiffStats | undefined {
	const details = result?.details as { diff?: unknown } | undefined;
	const diff = typeof details?.diff === "string" ? details.diff : undefined;
	if (!result || typeof result !== "object") return diffStats(diff);
	const known = resultStats.get(result);
	if (known && known.diff === diff) return known.stats;
	const stats = diffStats(diff);
	resultStats.set(result, { diff, stats });
	return stats;
}

function statsSuffix(stats: DiffStats | undefined): string {
	if (!stats) return "";
	const parts: string[] = [];
	if (stats.added > 0) parts.push(`+${stats.added}`);
	if (stats.removed > 0) parts.push(`−${stats.removed}`);
	return parts.length ? ` · ${parts.join(" ")}` : "";
}

function statusText(status: ToolStatus, name: string, stats: DiffStats | undefined): string {
	const tail = statsSuffix(stats);
	if (status === "running") return `◆ ${name}${tail} · RUNNING`;
	if (status === "error") return `× ${name}${tail} · FAILED`;
	return `✓ ${name}${tail} · COMPLETE`;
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

function buildCard(
	inner: readonly string[],
	width: number,
	status: ToolStatus,
	name: string,
	stats: DiffStats | undefined,
	theme: Theme | undefined,
	colorMode: ColorMode,
	bgWrappers: readonly PanelBgWrapper[],
): { lines: string[]; prefix: number } {
	const prefix = inner[0] === "" ? 1 : 0; // Pi's Spacer(1) row stays above the frame
	const role = status === "error" ? "error" : status === "ok" ? "success" : "toolTitle";
	const left = theme ? safeThemeFg(theme, role, LEFT_RAIL) : paintFg(STATUS_RGB[status], LEFT_RAIL);
	const right = paintFg(FRAME_RGB, RIGHT_RAIL);
	const lines: string[] = inner.slice(0, prefix);
	// Sample the entire fitted row once: borders, state words and diff counts share one gradient.
	lines.push(renderSakuraFrameGradient(frameTop(statusText(status, name, stats), width)));
	const innerWidth = width - RAIL_COLUMNS;
	for (let i = prefix; i < inner.length; i++) {
		lines.push(railLine(inner[i]!, innerWidth, left, right, colorMode, bgWrappers));
	}
	lines.push(renderSakuraFrameGradient(frameBottom(width)));
	return { lines, prefix };
}

/**
 * Map a mouse event on the framed card back to Pi's own layout (inner width, rows without the
 * frame). Returns undefined for frame/rail cells unless an active press capture is in effect.
 */
export function mapCardMouseEvent<T extends MouseEventLike>(
	event: T,
	card: CardRender | undefined,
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

export function installToolExecutionStyle(
	getTheme?: () => Theme | undefined,
	getRightInset?: () => number,
): Cleanup {
	const cards = new WeakMap<object, CardRender>();
	const captures = new WeakMap<object, CardMouseCapture>();

	const cleanupRender = installPrototypePatch(
		ToolExecutionComponent.prototype,
		"render",
		"tool-execution-render",
		({ predecessor, receiver, args }) => {
			const rawWidth = args[0];
			const runtime = receiver as ToolExecutionRuntime;
			const status = toolStatus(runtime);
			if (typeof rawWidth !== "number") {
				cards.delete(receiver as object);
				return Reflect.apply(predecessor, receiver, args);
			}
			const width = normalizeWidth(rawWidth);
			if (width <= 0) {
				cards.delete(receiver as object);
				return [];
			}
			if (width < MIN_WIDTH || status === undefined || !isFrameable(runtime)) {
				cards.delete(receiver as object);
				return Reflect.apply(predecessor, receiver, width === rawWidth ? args : [width, ...args.slice(1)]);
			}

			const rightInset = resolveRightInset(getRightInset, width, MIN_WIDTH);
			const cardWidth = width - rightInset;
			const innerWidth = cardWidth - RAIL_COLUMNS;
			const inner = Reflect.apply(predecessor, receiver, [innerWidth, ...args.slice(1)]);
			if (!Array.isArray(inner) || inner.length === 0) {
				cards.delete(receiver as object);
				return inner;
			}

			const lines = inner as string[];
			const expanded = runtime.expanded === true;
			const name = toolLabelName(runtime);
			const theme = getTheme?.();
			const colorMode = getColorMode();
			const role = status === "error" ? "error" : status === "ok" ? "success" : "toolTitle";
			const statusStyle = theme ? safeThemeFg(theme, role, "x") : "";
			const bgWrappers = collectPanelBgWrappers(TOOL_PANEL_BG_TOKENS, theme);
			const bgSignature = panelBgSignature(bgWrappers);
			const stats = statsForResult(runtime.result);
			const cached = cards.get(receiver as object);
			if (
				cached &&
				cached.width === width &&
				cached.innerWidth === innerWidth &&
				cached.status === status &&
				cached.expanded === expanded &&
				cached.name === name &&
				cached.colorMode === colorMode &&
				cached.statusStyle === statusStyle &&
				cached.bgSignature === bgSignature &&
				cached.added === (stats?.added ?? 0) &&
				cached.removed === (stats?.removed ?? 0) &&
				sameLines(cached.inner, lines)
			) {
				return cached.lines;
			}

			const card = buildCard(lines, cardWidth, status, name, stats, theme, colorMode, bgWrappers);
			cards.set(receiver as object, {
				width,
				innerWidth,
				status,
				expanded,
				name,
				colorMode,
				statusStyle,
				bgSignature,
				added: stats?.added ?? 0,
				removed: stats?.removed ?? 0,
				prefix: card.prefix,
				inner: lines,
				lines: card.lines,
			});
			return card.lines;
		},
	);

	// Fullscreen click-to-expand and drag selection: Pi hit-tests with its own row/column layout,
	// so translate events from the framed card back to it (skip title row, strip rails, and retain
	// press capture transforms across drag/release onto frame chrome).
	let cleanupMouse: Cleanup;
	try {
		cleanupMouse = installPrototypePatch(
			ToolExecutionComponent.prototype,
			"handleMouse",
			"tool-execution-mouse",
			({ predecessor, receiver, args }) => {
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
			},
		);
	} catch (error) {
		try {
			cleanupRender();
		} catch {
			// Best-effort rollback; preserve original install error.
		}
		throw error;
	}

	return () => {
		try {
			cleanupMouse();
		} finally {
			cleanupRender();
		}
	};
}
