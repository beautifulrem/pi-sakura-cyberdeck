import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getColorMode, setColorMode } from "../extensions/shared/color";
import {
	gradientCacheSize,
	pulsePhase,
	renderMacaronGauge,
	renderSakuraFrameGradient,
	renderSakuraGradient,
	renderSakuraGradientOpen,
	splitGraphemes,
} from "../extensions/zentui/gradient";

test("animated frames never grow the gradient cache", () => {
	setColorMode("truecolor");
	renderSakuraGradient("stable-cache-probe");
	const size = gradientCacheSize();
	for (let frame = 1; frame < 400; frame++) renderSakuraGradient("stable-cache-probe", frame / 400);
	assert.equal(gradientCacheSize(), size);
	const cached = renderSakuraGradient("stable-cache-probe");
	assert.equal(renderSakuraGradient("stable-cache-probe"), cached);
});

test("gradient follows the color mode", () => {
	setColorMode("truecolor");
	assert.match(renderSakuraGradient("ab"), /\x1b\[38;2;/);
	setColorMode("256color");
	const indexed = renderSakuraGradient("ab");
	assert.match(indexed, /\x1b\[38;5;\d+m/);
	assert.doesNotMatch(indexed, /38;2;/);
	setColorMode("none");
	assert.equal(renderSakuraGradient("ab"), "ab");
	setColorMode("truecolor");
});

const TECHNOLOGIST = "\u{1F469}\u200D\u{1F4BB}";
const E_ACUTE = "e\u0301";

test("grapheme clusters are painted as one unit", () => {
	assert.deepEqual(splitGraphemes("abc"), ["a", "b", "c"]);
	assert.deepEqual(splitGraphemes(`${TECHNOLOGIST}${E_ACUTE}`), [TECHNOLOGIST, E_ACUTE]);
	setColorMode("truecolor");
	const rendered = renderSakuraGradient(`${TECHNOLOGIST}${E_ACUTE}x`);
	assert.ok(rendered.includes(TECHNOLOGIST), "ZWJ sequence must not be split by color codes");
	assert.ok(rendered.includes(E_ACUTE), "combining mark must stay attached");
});

test("non-finite phases never emit NaN or grow the gradient cache", () => {
	setColorMode("truecolor");
	const base = renderSakuraGradient("nan-phase-check", 0);
	const sizeBefore = gradientCacheSize();
	const nanRendered = renderSakuraGradient("nan-phase-check", Number.NaN);
	assert.equal(nanRendered, base);
	assert.equal(nanRendered.includes("NaN"), false);
	assert.equal(gradientCacheSize(), sizeBefore);

	const gauge = renderMacaronGauge(50, 10, { phase: Number.NaN });
	assert.equal(gauge.includes("NaN"), false);
	assert.equal(Number.isFinite(pulsePhase(Number.NaN, Number.NaN)), true);
});

test("renderMacaronGauge guards Infinity, NaN, and non-positive widths cleanly", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");
	const oneCell = renderMacaronGauge(50, 1);
	assert.ok(oneCell.length > 0);
	assert.equal(oneCell.includes("NaN"), false);
	for (const width of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 0, -5, 0.5]) {
		const rendered = renderMacaronGauge(50, width);
		assert.equal(rendered, oneCell, `width=${String(width)}`);
		assert.equal(rendered.includes("NaN"), false, `width=${String(width)}`);
	}
});

test("renderSakuraGradientOpen caches static strings and paintPositions coalesces consecutive ANSI runs", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");
	const openA = renderSakuraGradientOpen("├─ ◇ cache-open-probe");
	const sizeAfterFirst = gradientCacheSize();
	const openB = renderSakuraGradientOpen("├─ ◇ cache-open-probe");
	assert.equal(openB, openA);
	assert.equal(gradientCacheSize(), sizeAfterFirst);
	assert.ok(!openA.endsWith("\x1b[0m"), "open gradient must not append reset");

	setColorMode("none");
	assert.equal(renderSakuraGradientOpen("├─ ◇ "), "├─ ◇ ");

	setColorMode("256color");
	const border = renderSakuraFrameGradient("─".repeat(120));
	assert.equal(stripVTControlCharacters(border), "─".repeat(120));
	const escapes = border.match(/\x1b\[38;5;\d+m/g) ?? [];
	assert.ok(escapes.length > 0 && escapes.length < 40, `expected coalesced 256color runs, got ${escapes.length}`);
});

test("renderMacaronGauge uses single-span unfilled track, trailing reset, and static cache independent of gradientCacheSize", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));

	setColorMode("none");
	assert.equal(renderMacaronGauge(40, 10), "████░░░░░░");
	assert.equal(renderMacaronGauge(0, 10), "░░░░░░░░░░");
	assert.equal(renderMacaronGauge(100, 10), "██████████");

	setColorMode("truecolor");
	const gradSizeBefore = gradientCacheSize();
	const staticGauge = renderMacaronGauge(30, 10);
	assert.equal(renderMacaronGauge(30, 10), staticGauge);
	assert.equal(gradientCacheSize(), gradSizeBefore, "gaugeCache must not perturb gradientCacheSize()");
	assert.equal(stripVTControlCharacters(staticGauge), "███░░░░░░░");
	assert.ok(staticGauge.endsWith("\x1b[39m"), "trailing fg reset required for bracket styling");
	const trackPart = staticGauge.slice(staticGauge.indexOf("░") - 20);
	assert.equal((trackPart.match(/\x1b\[38;/g) ?? []).length, 1, "unfilled track emitted in one span");

	const fullGauge = renderMacaronGauge(100, 10, { tier: "warning" });
	assert.ok(fullGauge.endsWith("\x1b[39m"));
	const animatedGauge = renderMacaronGauge(30, 10, { phase: 0.25 });
	assert.equal(stripVTControlCharacters(animatedGauge), "███░░░░░░░");
	assert.ok(animatedGauge.endsWith("\x1b[39m"));
});

test("renderMacaronGauge keeps the Sakura Macaron gradient across normal, warning, and error tiers", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	for (const [percent, tier] of [
		[40, "normal"],
		[75, "warning"],
		[95, "error"],
	] as const) {
		const gauge = renderMacaronGauge(percent, 10, { tier });
		const filledEnd = gauge.indexOf("\x1b[39m");
		assert.ok(filledEnd > 0);
		const rgbs = Array.from(gauge.slice(0, filledEnd).matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g), (m) => [
			Number(m[1]),
			Number(m[2]),
			Number(m[3]),
		]);
		assert.ok(rgbs.length >= 3, `${tier} (${percent}%) must render multi-stop Sakura gradient`);
		const first = rgbs[0]!;
		const last = rgbs.at(-1)!;
		assert.ok(first[0]! > first[2]!, `${tier} starts warm sakura pink, got ${first.join(",")}`);
		assert.ok(last[2]! > last[0]!, `${tier} ends cool sky blue, got ${last.join(",")}`);
	}
	assert.equal(
		renderMacaronGauge(75, 10, { tier: "warning" }),
		renderMacaronGauge(75, 10, { tier: "normal" }),
	);
	assert.equal(
		renderMacaronGauge(95, 10, { tier: "error" }),
		renderMacaronGauge(95, 10, { tier: "normal" }),
	);
});

test("renderSakuraGradient cache namespace never collides with open or frame gradient entries", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const openSample = renderSakuraGradientOpen("collision-probe");
	const frameSample = renderSakuraFrameGradient("collision-probe");
	const linOpenKey = renderSakuraGradient("\0open\0collision-probe");
	const linFrameKey = renderSakuraGradient("\0frame\0collision-probe");

	assert.notEqual(linOpenKey, openSample);
	assert.notEqual(linFrameKey, frameSample);
	assert.equal(stripVTControlCharacters(linOpenKey), "\0open\0collision-probe");
	assert.equal(stripVTControlCharacters(linFrameKey), "\0frame\0collision-probe");
	assert.ok(linOpenKey.endsWith("\x1b[0m"));
	assert.ok(linFrameKey.endsWith("\x1b[0m"));
});

test("renderSakuraFrameGradient runs linearly from sakura pink on the left to sky blue on the right", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const frame = renderSakuraFrameGradient("─".repeat(80));
	assert.equal(frame, renderSakuraGradient("─".repeat(80)));
	const rgbs = Array.from(frame.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g), (m) => [
		Number(m[1]),
		Number(m[2]),
		Number(m[3]),
	]);
	assert.ok(rgbs.length >= 5);
	assert.deepEqual(rgbs[0], [242, 167, 198], "left end starts at sakura pink #F2A7C6");
	assert.deepEqual(rgbs.at(-1), [159, 211, 242], "right end finishes at sky blue #9FD3F2");
});
