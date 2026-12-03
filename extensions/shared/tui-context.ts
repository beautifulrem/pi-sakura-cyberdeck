import type { RGB } from "./color";

export interface TuiContextLike {
	readonly mode?: unknown;
	readonly hasUI?: unknown;
}

/**
 * True only in an interactive terminal UI session (excludes RPC, print, JSON,
 * headless/no-op UI, and disposed extension contexts whose getters throw).
 * Falls back to `hasUI === true` on older Pi hosts that do not expose `ctx.mode`.
 */
export function isInteractiveTui(ctx: TuiContextLike | null | undefined): boolean {
	if (!ctx) return false;
	try {
		if (ctx.hasUI !== true) return false;
		const mode = ctx.mode;
		return mode === undefined || mode === "tui";
	} catch {
		return false;
	}
}

/** Normalize a terminal width to a finite non-negative integer column count. */
export function normalizeWidth(width: number): number {
	return Number.isFinite(width) && width > 0 ? Math.floor(width) : 0;
}

/**
 * Resolve an optional right-edge inset (e.g. fullscreen overlay scrollbar clearance) to a
 * non-negative integer, clamping to 0 if applying it would push width below `minWidth`.
 */
export function resolveRightInset(
	getRightInset: (() => number) | undefined,
	width: number,
	minWidth: number,
): number {
	if (!getRightInset) return 0;
	let raw: unknown;
	try {
		raw = getRightInset();
	} catch {
		return 0;
	}
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
	const inset = Math.floor(raw);
	return width - inset >= minWidth ? inset : 0;
}

/**
 * Compare two rendered line arrays, taking an O(1) identity fast path when Pi's
 * Container/Component render cache returns the exact same array reference.
 */
export function sameLines(a: readonly string[] | undefined, b: readonly string[]): boolean {
	if (a === b) return true;
	if (!a || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function clampByte(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.min(255, Math.round(value))) : 0;
}

/** Linearly interpolate two RGB colors with finite/clamped [0, 1] amount and [0, 255] output channels. */
export function mixRgb(from: RGB, to: RGB, amount: number): [number, number, number] {
	const t = Number.isFinite(amount) ? Math.max(0, Math.min(1, amount)) : 0;
	if (t === 0) return [clampByte(from[0]), clampByte(from[1]), clampByte(from[2])];
	if (t === 1) return [clampByte(to[0]), clampByte(to[1]), clampByte(to[2])];
	return [
		clampByte(from[0] + (to[0] - from[0]) * t),
		clampByte(from[1] + (to[1] - from[1]) * t),
		clampByte(from[2] + (to[2] - from[2]) * t),
	];
}

/**
 * Sample a multi-stop RGB gradient at `position` in [0, 1] with optional cyclic `phase`.
 * Bare `phase === 0` keeps `position = 1` on the final stop; non-finite inputs clamp safely.
 */
export function sampleGradientStops(
	stops: readonly RGB[],
	position: number,
	phase = 0,
): [number, number, number] {
	if (stops.length === 0) return [0, 0, 0];
	if (stops.length === 1) {
		const only = stops[0]!;
		return mixRgb(only, only, 0);
	}
	const clamped = Number.isFinite(position) ? Math.max(0, Math.min(1, position)) : 0;
	const safePhase = Number.isFinite(phase) ? phase : 0;
	const normalized = safePhase === 0 ? clamped : (((clamped + safePhase) % 1) + 1) % 1;
	const scaled = normalized * (stops.length - 1);
	const index = Math.min(stops.length - 2, Math.floor(scaled));
	return mixRgb(stops[index]!, stops[index + 1]!, scaled - index);
}
