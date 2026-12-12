import { fgAnsi, getColorMode, type ColorMode, type RGB } from "../shared/color";
import { mixRgb, normalizeWidth } from "../shared/tui-context";
import { clamp, DEFAULT_CONFIG, LIMITS } from "./config";

const GLYPHS = [..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾗﾘﾙﾚﾛﾜﾝ"];
const BG: RGB = [20, 17, 26];
const TEXT: RGB = [247, 238, 248];
const CANDY: readonly RGB[] = [
  [242, 167, 198], // sakura
  [246, 188, 154], // peach
  [239, 195, 230], // petal
  [199, 184, 245], // lavender
  [159, 211, 242], // sky
  [174, 229, 197], // mint
];

export type Phase = "thinking" | "working" | "tool";

export interface Drop {
  x: number;
  offset: number;
  speed: number;
  length: number;
  gap: number;
  seed: number;
  color: RGB;
  colorIndex?: number;
}

function mulberry32(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let n = value;
    n = Math.imul(n ^ (n >>> 15), n | 1);
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
    return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
  };
}

function colorize(char: string, color: RGB, bold: boolean, colorMode: ColorMode): string {
  const open = fgAnsi(color, colorMode);
  if (!open) return char;
  return `${bold ? "\x1b[1m" : ""}${open}${char}\x1b[0m`;
}

const TRAIL_SLOTS = 8;
let cachedAnsiTableMode: ColorMode | undefined;
let cachedAnsiTable: string[] = [];

function getAnsiPrefixTable(colorMode: ColorMode): readonly string[] {
  if (cachedAnsiTableMode === colorMode) return cachedAnsiTable;
  const table: string[] = [];
  if (colorMode !== "none") {
    for (let ci = 0; ci < CANDY.length; ci++) {
      const base = CANDY[ci]!;
      for (let ti = 0; ti < TRAIL_SLOTS; ti++) {
        const rgb =
          ti === 0 ? mixRgb(base, TEXT, 0.58) : ti === 1 ? base : mixRgb(base, BG, clamp((ti - 1) * 0.16, 0, 0.72));
        const open = fgAnsi(rgb, colorMode);
        table[ci * TRAIL_SLOTS + ti] = open ? `${ti <= 1 ? "\x1b[1m" : ""}${open}` : "";
      }
    }
  }
  cachedAnsiTableMode = colorMode;
  cachedAnsiTable = table;
  return table;
}

function stableGlyph(seed: number, row: number, timeSlice: number): string {
  let hash = Math.imul(seed ^ (row + 17), 0x45d9f3b);
  hash = Math.imul(hash ^ timeSlice, 0x45d9f3b);
  hash ^= hash >>> 16;
  return GLYPHS[Math.abs(hash) % GLYPHS.length] ?? "0";
}

function normalizeHeight(height: number): number {
  return Number.isFinite(height)
    ? clamp(Math.round(height), LIMITS.height.min, LIMITS.height.max)
    : DEFAULT_CONFIG.height;
}

export function createDrops(width: number, density: number, height: number): Drop[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth <= 0) return [];
  const safeHeight = normalizeHeight(height);
  const safeDensity = Number.isFinite(density)
    ? clamp(density, LIMITS.density.min, LIMITS.density.max)
    : DEFAULT_CONFIG.density;
  const random = mulberry32((safeWidth * 2654435761) ^ 0x53414b55);
  const columns = Array.from({ length: Math.ceil(safeWidth / 2) }, (_, index) => index * 2);
  const active = columns.filter(() => random() < safeDensity);
  const selected = active.length >= 8 ? active : columns.slice(0, Math.min(columns.length, 8));
  // Cap at 96 drops, sampled evenly across the width: keeping the first 96 left the right
  // side of wide terminals dry. Narrower widths keep exactly the same drops as before.
  const capped =
    selected.length > 96
      ? Array.from({ length: 96 }, (_, index) => selected[Math.floor((index * selected.length) / 96)]!)
      : selected;
  return capped.map((x, index) => {
    const length = 3 + Math.floor(random() * 5);
    const gap = 1 + Math.floor(random() * 5);
    const cycle = safeHeight + length + gap;
    const colorIndex = index % CANDY.length;
    return {
      x,
      offset: random() * cycle,
      speed: 5.5 + random() * 7.5,
      length,
      gap,
      seed: Math.floor(random() * 0x7fffffff) ^ (index * 7919),
      color: CANDY[colorIndex]!,
      colorIndex,
    };
  });
}

const MAX_REUSABLE_CELLS = 8192;
const reusableCellBuffer: string[] = [];
const rowDirty = new Uint8Array(LIMITS.height.max);

function trailCell(drop: Drop, trail: number, glyph: string, ansiTable: readonly string[], mode: ColorMode): string {
  if (mode === "none") return glyph;
  const ci = drop.colorIndex;
  if (ci !== undefined && Number.isInteger(ci) && ci >= 0 && ci < CANDY.length) {
    const prefix = ansiTable[ci * TRAIL_SLOTS + Math.min(trail, TRAIL_SLOTS - 1)];
    return prefix ? `${prefix}${glyph}\x1b[0m` : glyph;
  }
  const color =
    trail === 0
      ? mixRgb(drop.color, TEXT, 0.58)
      : trail === 1
        ? drop.color
        : mixRgb(drop.color, BG, clamp((trail - 1) * 0.16, 0, 0.72));
  return colorize(glyph, color, trail <= 1, mode);
}

function dropHead(drop: Drop, width: number, height: number, elapsed: number, speed: number): number | undefined {
  if (!Number.isInteger(drop.x) || drop.x < 0 || drop.x >= width) return undefined;
  const cycle = height + drop.length + drop.gap;
  if (!Number.isFinite(cycle) || cycle <= 0) return undefined;
  const head = ((drop.offset + elapsed * drop.speed * speed) % cycle) - drop.gap;
  return Number.isFinite(head) ? Math.floor(head) : undefined;
}

export function renderSakuraMatrix(
  width: number,
  height: number,
  elapsedSeconds: number,
  phase: Phase,
  drops: readonly Drop[],
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth <= 0) return [];
  const safeHeight = normalizeHeight(height);
  const safeElapsed = Number.isFinite(elapsedSeconds) ? Math.max(0, elapsedSeconds) : 0;
  const totalCells = safeHeight * safeWidth;
  const cells: string[] = totalCells <= MAX_REUSABLE_CELLS ? reusableCellBuffer : [];
  if (cells.length < totalCells) cells.length = totalCells;
  cells.fill(" ", 0, totalCells);
  rowDirty.fill(0, 0, safeHeight);

  const colorMode = getColorMode();
  const ansiTable = getAnsiPrefixTable(colorMode);
  const timeSlice = Math.floor(safeElapsed * 8);
  const phaseSpeed = phase === "tool" ? 1.12 : phase === "thinking" ? 1.06 : 1;

  for (const drop of drops) {
    const first = dropHead(drop, safeWidth, safeHeight, safeElapsed, phaseSpeed);
    if (first === undefined) continue;
    // Only visible cells can contribute. Even a malformed long trail costs
    // at most one pass over the six visible rows.
    for (let row = Math.min(first, safeHeight - 1); row >= 0; row--) {
      const trail = first - row;
      if (trail >= drop.length) break;
      const glyph = stableGlyph(drop.seed + trail * 97, row, timeSlice);
      cells[row * safeWidth + drop.x] = trailCell(drop, trail, glyph, ansiTable, colorMode);
      rowDirty[row] = 1;
    }
  }

  const blankRow = " ".repeat(safeWidth);
  const lines: string[] = [];
  for (let row = 0; row < safeHeight; row++) {
    if (rowDirty[row] === 0) {
      lines[row] = blankRow;
      continue;
    }
    const base = row * safeWidth;
    let line = "";
    for (let col = 0; col < safeWidth; col++) {
      line += cells[base + col]!;
    }
    lines[row] = line;
  }
  return lines;
}
