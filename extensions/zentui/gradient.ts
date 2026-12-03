import { fgAnsi, getColorMode, paintFg, type RGB } from "../shared/color";
import { mixRgb, normalizeWidth, sampleGradientStops } from "../shared/tui-context";

export type { RGB } from "../shared/color";
export { mixRgb as mix } from "../shared/tui-context";

export const SAKURA_MACARON_GRADIENT = "sakura-macaron-gradient";
const SAKURA_MACARON_STOPS: readonly RGB[] = [
	[242, 167, 198], // sakura pink  #F2A7C6
	[252, 201, 185], // sakura-iro   #FCC9B9
	[239, 195, 230], // petal        #EFC3E6
	[199, 184, 245], // lavender     #C7B8F5
	[159, 211, 242], // sky macaron  #9FD3F2
];

const RESET = "\x1b[0m";
const FG_RESET = "\x1b[39m";
const GRADIENT_CACHE_LIMIT = 256;
const GAUGE_CACHE_LIMIT = 64;
/** LRU of static (phase 0) gradients; animated frames are never cached. */
const gradientCache = new Map<string, string>();
let gradientCacheMode = getColorMode();
/** Dedicated LRU of static (phase 0) gauges so gradientCacheSize() semantics stay untouched. */
const gaugeCache = new Map<string, string>();
let gaugeCacheMode = getColorMode();

/** Soft period for footer shimmer / pulse (ms). */
const FOOTER_PULSE_PERIOD_MS = 1800;

/** Continuous 0..1 phase from wall clock. */
export function pulsePhase(now = Date.now(), periodMs = FOOTER_PULSE_PERIOD_MS): number {
	const p = Number.isFinite(periodMs) && periodMs > 0 ? periodMs : FOOTER_PULSE_PERIOD_MS;
	const safeNow = Number.isFinite(now) ? now : 0;
	return (((safeNow % p) + p) % p) / p;
}

function sampleSakuraGradient(position: number, phase = 0): RGB {
	return sampleGradientStops(SAKURA_MACARON_STOPS, position, phase);
}

const graphemeSegmenter =
	typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
		? new Intl.Segmenter(undefined, { granularity: "grapheme" })
		: undefined;

/** Split into user-perceived characters; ASCII fast path avoids the segmenter. */
export function splitGraphemes(text: string): string[] {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII range check
	if (/^[\x00-\x7f]*$/.test(text) || !graphemeSegmenter) return [...text];
	return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
}

function cacheGet(key: string): string | undefined {
	const mode = getColorMode();
	if (mode !== gradientCacheMode) {
		gradientCache.clear();
		gradientCacheMode = mode;
		return undefined;
	}
	const cached = gradientCache.get(key);
	if (cached !== undefined) {
		// Refresh recency (Map preserves insertion order).
		gradientCache.delete(key);
		gradientCache.set(key, cached);
	}
	return cached;
}

function cacheSet(key: string, value: string): void {
	if (gradientCache.size >= GRADIENT_CACHE_LIMIT) {
		const oldest = gradientCache.keys().next().value;
		if (oldest !== undefined) gradientCache.delete(oldest);
	}
	gradientCache.set(key, value);
}

function gaugeCacheGet(key: string, mode: ReturnType<typeof getColorMode>): string | undefined {
	if (mode !== gaugeCacheMode) {
		gaugeCache.clear();
		gaugeCacheMode = mode;
		return undefined;
	}
	const cached = gaugeCache.get(key);
	if (cached !== undefined) {
		gaugeCache.delete(key);
		gaugeCache.set(key, cached);
	}
	return cached;
}

function gaugeCacheSet(key: string, value: string): void {
	if (gaugeCache.size >= GAUGE_CACHE_LIMIT) {
		const oldest = gaugeCache.keys().next().value;
		if (oldest !== undefined) gaugeCache.delete(oldest);
	}
	gaugeCache.set(key, value);
}

/** Test helper: current number of cached gradient strings. */
export function gradientCacheSize(): number {
	return gradientCache.size;
}

function paintPositions(text: string, colorAt: (position: number) => RGB, reset = true): string {
	const mode = getColorMode();
	if (mode === "none") return text;
	const chars = splitGraphemes(text);
	if (chars.length === 0) return text;
	const span = Math.max(1, chars.length - 1);
	let rendered = "";
	let lastAnsi = "";
	for (let index = 0; index < chars.length; index++) {
		const char = chars[index] ?? "";
		if (char === " ") {
			rendered += char;
			continue;
		}
		const ansi = fgAnsi(colorAt(index / span), mode);
		if (ansi !== lastAnsi) {
			rendered += ansi;
			lastAnsi = ansi;
		}
		rendered += char;
	}
	return reset && lastAnsi ? `${rendered}${RESET}` : rendered;
}

/**
 * Same gradient without the trailing reset, so a caller can keep styling the rest of
 * the line (e.g. a colored rail followed by body text).
 */
export function renderSakuraGradientOpen(text: string): string {
	if (!text || getColorMode() === "none") return text;
	const cacheKey = `\0open\0${text}`;
	const cached = cacheGet(cacheKey);
	if (cached !== undefined) return cached;
	const rendered = paintPositions(text, (pos) => sampleSakuraGradient(pos), false);
	cacheSet(cacheKey, rendered);
	return rendered;
}

/** Render Sakura → sky gradient. Optional phase shifts the stops for shimmer. */
export function renderSakuraGradient(text: string, phase = 0): string {
	if (!text || getColorMode() === "none") return text;
	const safePhase = Number.isFinite(phase) ? phase : 0;
	if (safePhase !== 0) return paintPositions(text, (pos) => sampleSakuraGradient(pos, safePhase));
	const cacheKey = `\0lin\0${text}`;
	const cached = cacheGet(cacheKey);
	if (cached !== undefined) return cached;
	const rendered = paintPositions(text, (pos) => sampleSakuraGradient(pos));
	cacheSet(cacheKey, rendered);
	return rendered;
}

/**
 * Box-frame gradient: sakura at BOTH ends, macaron spectrum through the middle.
 * Avoids the linear L→R look where the right corner jumps to sky cyan.
 */
export function renderSakuraFrameGradient(text: string): string {
	if (!text || getColorMode() === "none") return text;
	const cacheKey = `\0frame\0${text}`;
	const cached = cacheGet(cacheKey);
	if (cached !== undefined) return cached;
	// 0 → 1 → 0 so left/right corners share sakura pink.
	const rendered = paintPositions(text, (pos) =>
		sampleSakuraGradient(pos <= 0.5 ? pos * 2 : (1 - pos) * 2),
	);
	cacheSet(cacheKey, rendered);
	return rendered;
}

/** Context fill palettes — stay macaron, shift with severity. */
export type GaugeTier = "normal" | "warning" | "error";

const WARNING_FILL: RGB = [243, 217, 139]; // solid butter — no pink end that looks "healthy"
const ERROR_FILL: RGB = [255, 143, 163]; // solid coral
const GAUGE_TRACK: RGB = [180, 168, 184]; // soft lilac track, readable on light + dark

/**
 * Macaron gauge body (no frame). Fill walks the sakura palette for the normal
 * tier and uses a solid warning/error color otherwise; soft hotspot with phase.
 */
export function renderMacaronGauge(
	percent: number,
	width = 10,
	options: { phase?: number; tier?: GaugeTier } = {},
): string {
	const cells = Math.max(1, normalizeWidth(width));
	const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
	const filled = Math.round((clamped / 100) * cells);
	const mode = getColorMode();
	if (mode === "none") return `${"█".repeat(filled)}${"░".repeat(cells - filled)}`;

	const phase =
		typeof options.phase === "number" && Number.isFinite(options.phase) ? options.phase : 0;
	const safeTier: GaugeTier =
		options.tier === "warning" || options.tier === "error" ? options.tier : "normal";

	const cacheKey = phase === 0 ? `${cells}\0${filled}\0${safeTier}` : undefined;
	if (cacheKey !== undefined) {
		const cached = gaugeCacheGet(cacheKey, mode);
		if (cached !== undefined) return cached;
	}

	let body = "";
	if (filled > 0) {
		let lastAnsi = "";
		for (let i = 0; i < filled; i++) {
			const base =
				safeTier === "warning"
					? WARNING_FILL
					: safeTier === "error"
						? ERROR_FILL
						: sampleSakuraGradient(cells <= 1 ? 0 : i / Math.max(1, filled - 1), phase * 0.2);
			const wave = 0.5 + 0.5 * Math.sin((i / cells + phase) * Math.PI * 2);
			const ansi = fgAnsi(mixRgb(base, [255, 252, 250], wave * 0.15), mode);
			if (ansi !== lastAnsi) {
				body += ansi;
				lastAnsi = ansi;
			}
			body += "█";
		}
		if (lastAnsi) body += FG_RESET;
	}
	if (cells > filled) {
		body += paintFg(GAUGE_TRACK, "░".repeat(cells - filled), mode);
	}

	if (cacheKey !== undefined) gaugeCacheSet(cacheKey, body);
	return body;
}
