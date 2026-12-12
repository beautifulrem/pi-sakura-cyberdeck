import { getColorMode, rgbTo256, type RGB } from "../shared/color";

// ─── Palette (sakura-macaron theme vars) ──────────────────────────

export const SAKURA: RGB = [242, 167, 198]; // #F2A7C6
const PEACH: RGB = [246, 188, 154]; // #F6BC9A
const PETAL: RGB = [239, 195, 230]; // #EFC3E6
export const LAVENDER: RGB = [199, 184, 245]; // #C7B8F5
export const SKY: RGB = [159, 211, 242]; // #9FD3F2
export const MINT: RGB = [174, 229, 197]; // #AEE5C5
export const CORAL: RGB = [255, 143, 163]; // #FF8FA3
export const MUTED: RGB = [169, 155, 174]; // #A99BAE
export const HIGHLIGHT: RGB = [255, 248, 252]; // petal white
const SWEEP_STOPS: readonly RGB[] = [SAKURA, PEACH, PETAL, LAVENDER, SKY];

// Claude-style ping-pong spinner glyphs.
const GLYPHS = ["·", "✢", "✳", "✶", "✻", "✽"];
export const SPINNER_FRAMES = [...GLYPHS, ...[...GLYPHS].reverse()];

const SHIMMER_BAND = 5;
const DOTS_EVERY_TICKS = 10;

export function animatedDots(tick: number): string {
  const cycle = [".  ", ".. ", "..."] as const;
  return cycle[Math.floor(tick / DOTS_EVERY_TICKS) % cycle.length]!;
}

/** Ease the displayed counter toward its target (one step per tick). */
export function tweenTokens(displayed: number, target: number): number {
  const gap = target - displayed;
  const distance = Math.abs(gap);
  if (distance === 0) return target;
  const step =
    distance < 8
      ? distance
      : distance < 40
        ? Math.max(2, Math.ceil(distance * 0.28))
        : distance < 200
          ? Math.max(8, Math.ceil(distance * 0.2))
          : Math.max(24, Math.ceil(distance * 0.14));
  return displayed + Math.sign(gap) * Math.min(distance, step);
}

/**
 * Highlight center for a sweep frame. It starts SHIMMER_BAND cells outside the
 * text and leaves SHIMMER_BAND cells past the other end, so it enters and exits smoothly.
 */
export function sweepPosition(length: number, frame: number, reverse: boolean): number {
  const total = length + SHIMMER_BAND * 2;
  const step = ((frame % total) + total) % total;
  return reverse ? length - 1 + SHIMMER_BAND - step : step - SHIMMER_BAND;
}

const SWEEP_RGB: [number, number, number] = [0, 0, 0];

function clampByte(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(255, Math.round(value))) : 0;
}

function lerpByte(from: number, to: number, amount: number): number {
  return amount === 0 ? from : clampByte(from + (to - from) * amount);
}

/**
 * Macaron sweep with a soft white bloom. `tint` pulls every char toward `tintColor`
 * (stall → coral, tool → mint) while keeping the sweep alive.
 */
export function colorSweep(text: string, frame: number, reverse: boolean, tint = 0, tintColor: RGB = CORAL): string {
  const colorMode = getColorMode();
  if (colorMode === "none" || text.length === 0) return text;
  const chars = [...text];
  const len = chars.length;
  const pos = sweepPosition(len, frame, reverse);
  const safeTint = Number.isFinite(tint) ? Math.max(0, Math.min(1, tint)) : 0;
  const hlAmount = safeTint * 0.6;
  const tr = tintColor[0];
  const tg = tintColor[1];
  const tb = tintColor[2];
  const trClamped = clampByte(tr);
  const tgClamped = clampByte(tg);
  const tbClamped = clampByte(tb);
  const hlR = lerpByte(HIGHLIGHT[0], tr, hlAmount);
  const hlG = lerpByte(HIGHLIGHT[1], tg, hlAmount);
  const hlB = lerpByte(HIGHLIGHT[2], tb, hlAmount);
  const stopSpan = SWEEP_STOPS.length - 1;
  const isTruecolor = colorMode === "truecolor";
  let last256 = -1;
  let out = "";
  for (let i = 0; i < len; i++) {
    const scaled = len <= 1 ? 0 : (i / (len - 1)) * stopSpan;
    const idx = Math.min(stopSpan - 1, Math.floor(scaled));
    const frac = scaled - idx;
    const s0 = SWEEP_STOPS[idx]!;
    const s1 = SWEEP_STOPS[idx + 1]!;
    const stopR = lerpByte(s0[0], s1[0], frac);
    const stopG = lerpByte(s0[1], s1[1], frac);
    const stopB = lerpByte(s0[2], s1[2], frac);
    const baseR = safeTint === 1 ? trClamped : lerpByte(stopR, tr, safeTint);
    const baseG = safeTint === 1 ? tgClamped : lerpByte(stopG, tg, safeTint);
    const baseB = safeTint === 1 ? tbClamped : lerpByte(stopB, tb, safeTint);
    const dist = Math.abs(i - pos);
    const t = dist < SHIMMER_BAND ? 1 - dist / SHIMMER_BAND : 0;
    const bloom = t * t * 0.92;
    const r = lerpByte(baseR, hlR, bloom);
    const g = lerpByte(baseG, hlG, bloom);
    const b = lerpByte(baseB, hlB, bloom);
    if (isTruecolor) {
      out += `\x1b[38;2;${r};${g};${b}m${chars[i]}`;
    } else {
      SWEEP_RGB[0] = r;
      SWEEP_RGB[1] = g;
      SWEEP_RGB[2] = b;
      const code = rgbTo256(SWEEP_RGB);
      if (code !== last256) {
        out += `\x1b[38;5;${code}m`;
        last256 = code;
      }
      out += chars[i];
    }
  }
  return `${out}\x1b[39m`;
}

export const EFFORT_TAGS: Record<string, { tag: string; color: RGB }> = {
  minimal: { tag: "MINIMAL", color: MUTED },
  low: { tag: "LOW", color: SKY },
  medium: { tag: "MEDIUM", color: PETAL },
  high: { tag: "HIGH", color: SAKURA },
  xhigh: { tag: "XHIGH", color: LAVENDER },
  max: { tag: "MAX", color: CORAL },
};
