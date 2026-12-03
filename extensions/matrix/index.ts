/**
 * Sakura Matrix: a short candy-colored rain widget shown above the editor while
 * the agent works. Opt-in (`/sakura-matrix on`), interactive TUI only, and a pure
 * widget: it never touches Pi's working message/indicator (the shimmer owns those).
 * One timer runs only while the rain is visible; idle CPU is zero.
 */
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { fgAnsi, getColorMode, syncColorMode, type ColorMode, type RGB } from "../shared/color";
import {
  describeConfigError,
  readJsonConfigFile,
  writeJsonConfigAtomically,
} from "../shared/config-file";
import { isInteractiveTui, mixRgb, normalizeWidth } from "../shared/tui-context";

const WIDGET_KEY = "sakura-matrix-engine";
const CONFIG_FILENAME = "sakura-cyberdeck-matrix.json";

/** Resolve the Matrix config path lazily so Pi `--agent-dir` / `PI_CODING_AGENT_DIR` changes after import take effect. */
export function getConfigPath(): string {
  return join(getAgentDir(), CONFIG_FILENAME);
}
const PREVIEW_MS = 5_000;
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

type Phase = "thinking" | "working" | "tool";
type Timer = ReturnType<typeof setTimeout>;

export interface MatrixConfig {
  enabled: boolean;
  fps: number;
  density: number;
  height: number;
}

interface Drop {
  x: number;
  offset: number;
  speed: number;
  length: number;
  gap: number;
  seed: number;
  color: RGB;
  colorIndex?: number;
}

export const LIMITS = {
  fps: { min: 8, max: 18 },
  density: { min: 0.45, max: 0.95 },
  height: { min: 3, max: 6 },
} as const;

export const DEFAULT_CONFIG: Readonly<MatrixConfig> = {
  enabled: false,
  fps: 10,
  density: 0.65,
  height: 4,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Normalize any parsed JSON into a valid config (unknown/invalid fields fall back to defaults). */
export function normalizeConfig(parsed: unknown): MatrixConfig {
  const raw = (parsed && typeof parsed === "object" ? parsed : {}) as Partial<Record<keyof MatrixConfig, unknown>>;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
    fps: Math.round(clamp(numberOr(raw.fps, DEFAULT_CONFIG.fps), LIMITS.fps.min, LIMITS.fps.max)),
    density: Math.round(clamp(numberOr(raw.density, DEFAULT_CONFIG.density), LIMITS.density.min, LIMITS.density.max) * 100) / 100,
    height: Math.round(clamp(numberOr(raw.height, DEFAULT_CONFIG.height), LIMITS.height.min, LIMITS.height.max)),
  };
}

export function loadConfig(path = getConfigPath()): { config: MatrixConfig; error?: string } {
  const state = readJsonConfigFile(path);
  if (state.kind === "missing") return { config: { ...DEFAULT_CONFIG } };
  if (state.kind === "valid") return { config: normalizeConfig(state.record) };
  return { config: { ...DEFAULT_CONFIG }, error: describeConfigError(state.error) };
}

/** Returns an error message instead of throwing. */
export function saveConfig(config: MatrixConfig, path = getConfigPath()): string | undefined {
  try {
    writeJsonConfigAtomically(path, `${JSON.stringify(normalizeConfig(config), null, 2)}\n`);
    return undefined;
  } catch (error) {
    return describeConfigError(error);
  }
}

export type MatrixCommand =
  | { type: "status" }
  | { type: "help" }
  | { type: "on" }
  | { type: "off" }
  | { type: "preview" }
  | { type: "set"; key: "fps" | "density" | "height"; value: number }
  | { type: "invalid"; message: string };

export const HELP_TEXT = [
  "/sakura-matrix status        show current settings",
  "/sakura-matrix on | off      enable or disable the rain while the agent works",
  "/sakura-matrix preview       show the rain for 5 seconds",
  `/sakura-matrix fps N         frame rate (${LIMITS.fps.min}-${LIMITS.fps.max})`,
  `/sakura-matrix density N     column density (${LIMITS.density.min}-${LIMITS.density.max})`,
  `/sakura-matrix height N      rows (${LIMITS.height.min}-${LIMITS.height.max})`,
].join("\n");

export function parseMatrixCommand(args: string): MatrixCommand {
  const trimmed = typeof args === "string" ? args.trim() : "";
  if (!trimmed) return { type: "status" };
  const tokens = trimmed.toLowerCase().split(/\s+/);
  const command = tokens[0]!;
  const value = tokens[1];
  switch (command) {
    case "status":
      if (tokens.length > 1) {
        return { type: "invalid", message: `Unexpected arguments for "status".\n${HELP_TEXT}` };
      }
      return { type: "status" };
    case "help":
    case "?":
      if (tokens.length > 1) {
        return { type: "invalid", message: `Unexpected arguments for "${command}".\n${HELP_TEXT}` };
      }
      return { type: "help" };
    case "on":
    case "off":
    case "preview":
      if (tokens.length > 1) {
        return { type: "invalid", message: `Unexpected arguments for "${command}".\n${HELP_TEXT}` };
      }
      return { type: command };
    case "fps":
    case "density":
    case "height": {
      const { min, max } = LIMITS[command];
      const n = Number(value);
      if (tokens.length !== 2 || value === undefined || !Number.isFinite(n) || n < min || n > max) {
        return { type: "invalid", message: `Usage: /sakura-matrix ${command} <${min}-${max}>` };
      }
      const rounded = command === "density" ? Math.round(n * 100) / 100 : Math.round(n);
      return { type: "set", key: command, value: rounded };
    }
    default:
      return { type: "invalid", message: `Unknown subcommand "${command}".\n${HELP_TEXT}` };
  }
}

export function describeConfig(config: MatrixConfig): string {
  return `Sakura Matrix: ${config.enabled ? "on" : "off"} · ${config.fps} FPS · ${config.height} lines · density ${config.density}`;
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
  const table = new Array<string>(CANDY.length * TRAIL_SLOTS);
  if (colorMode === "none") {
    table.fill("");
  } else {
    for (let ci = 0; ci < CANDY.length; ci++) {
      const base = CANDY[ci]!;
      for (let ti = 0; ti < TRAIL_SLOTS; ti++) {
        const rgb =
          ti === 0
            ? mixRgb(base, TEXT, 0.58)
            : ti === 1
              ? base
              : mixRgb(base, BG, clamp((ti - 1) * 0.16, 0, 0.72));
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

export function createDrops(width: number, density: number, height: number): Drop[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth <= 0) return [];
  const safeHeight = Number.isFinite(height)
    ? clamp(Math.round(height), LIMITS.height.min, LIMITS.height.max)
    : DEFAULT_CONFIG.height;
  const safeDensity = Number.isFinite(density)
    ? clamp(density, LIMITS.density.min, LIMITS.density.max)
    : DEFAULT_CONFIG.density;
  const random = mulberry32((safeWidth * 2654435761) ^ 0x53414b55);
  const columns = Array.from({ length: Math.ceil(safeWidth / 2) }, (_, index) => index * 2);
  const active = columns.filter(() => random() < safeDensity);
  const selected = active.length >= 8 ? active : columns.slice(0, Math.min(columns.length, 8));
  // Cap at 96 drops, sampled evenly across the width: keeping the first 96 left the right
  // side of wide terminals dry. Narrower widths keep exactly the same drops as before.
  const capped = selected.length > 96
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
let reusableCellBuffer: string[] = [];
const rowDirty = new Uint8Array(LIMITS.height.max);

export function renderSakuraMatrix(
  width: number,
  height: number,
  elapsedSeconds: number,
  phase: Phase,
  drops: readonly Drop[],
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth <= 0) return [];
  const safeHeight = Number.isFinite(height)
    ? clamp(Math.round(height), LIMITS.height.min, LIMITS.height.max)
    : DEFAULT_CONFIG.height;
  const safeElapsed = Number.isFinite(elapsedSeconds) ? Math.max(0, elapsedSeconds) : 0;
  const totalCells = safeHeight * safeWidth;
  let cells: string[];
  if (totalCells <= MAX_REUSABLE_CELLS) {
    if (reusableCellBuffer.length < totalCells) {
      reusableCellBuffer = new Array<string>(totalCells);
    }
    cells = reusableCellBuffer;
  } else {
    cells = new Array<string>(totalCells);
  }
  cells.fill(" ", 0, totalCells);
  rowDirty.fill(0, 0, safeHeight);

  const colorMode = getColorMode();
  const ansiTable = getAnsiPrefixTable(colorMode);
  const timeSlice = Math.floor(safeElapsed * 8);
  const phaseSpeed = phase === "tool" ? 1.12 : phase === "thinking" ? 1.06 : 1;

  for (const drop of drops) {
    if (!Number.isInteger(drop.x) || drop.x < 0 || drop.x >= safeWidth) continue;
    const cycle = safeHeight + drop.length + drop.gap;
    if (!Number.isFinite(cycle) || cycle <= 0) continue;
    const head = ((drop.offset + safeElapsed * drop.speed * phaseSpeed) % cycle) - drop.gap;
    const ci = drop.colorIndex;
    const hasTableEntry = ci !== undefined && Number.isInteger(ci) && ci >= 0 && ci < CANDY.length;
    for (let trail = 0; trail < drop.length; trail++) {
      const row = Math.floor(head - trail);
      if (!Number.isInteger(row) || row < 0 || row >= safeHeight) continue;
      const glyph = stableGlyph(drop.seed + trail * 97, row, timeSlice);
      let cell: string;
      if (hasTableEntry) {
        const prefix = ansiTable[ci * TRAIL_SLOTS + (trail < TRAIL_SLOTS ? trail : TRAIL_SLOTS - 1)]!;
        cell = prefix ? `${prefix}${glyph}\x1b[0m` : glyph;
      } else {
        const color = trail === 0
          ? mixRgb(drop.color, TEXT, 0.58)
          : trail === 1
            ? drop.color
            : mixRgb(drop.color, BG, clamp((trail - 1) * 0.16, 0, 0.72));
        cell = colorize(glyph, color, trail <= 1, colorMode);
      }
      cells[row * safeWidth + drop.x] = cell;
      rowDirty[row] = 1;
    }
  }

  const blankRow = " ".repeat(safeWidth);
  const lines = new Array<string>(safeHeight);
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

function isContextIdle(ctx: ExtensionContext): boolean {
  try {
    return typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
  } catch {
    return true;
  }
}

export default function sakuraMatrixExtension(pi: ExtensionAPI): void {
  let config: MatrixConfig = { ...DEFAULT_CONFIG };
  let loadedConfigPath: string | undefined;
  let configWarning: string | undefined;

  let activeContext: ExtensionContext | undefined;
  let phase: Phase = "working";
  let active = false;
  let previewing = false;
  let promptPaused = false;
  let promptPausedAt = 0;
  let timer: Timer | undefined;
  let previewTimer: Timer | undefined;
  let startedAt = 0;
  let nextDeadline = 0;
  let lastHostUpdateAt = 0;
  let frame = 0;
  let generation = 0;
  let requestRender: (() => void) | undefined;
  let cachedKey = "";
  let cachedLines: string[] = [];
  const dropsByWidth = new Map<number, Drop[]>();

  const invalidate = () => {
    cachedKey = "";
    cachedLines = [];
  };

  const reloadConfig = (force = false) => {
    const path = getConfigPath();
    if (!force && loadedConfigPath === path) return;
    const loaded = loadConfig(path);
    config = loaded.config;
    loadedConfigPath = path;
    dropsByWidth.clear();
    invalidate();
    configWarning = loaded.error
      ? `Sakura Matrix: could not read ${path} (${loaded.error}); using defaults. Changing a setting will overwrite that file.`
      : undefined;
  };

  const component = {
    render(width: number): string[] {
      const safeWidth = normalizeWidth(width);
      if (safeWidth <= 0) {
        if (cachedKey === "0") return cachedLines;
        cachedLines = [];
        cachedKey = "0";
        return cachedLines;
      }
      const colorMode = getColorMode();
      const key = `${safeWidth}:${config.height}:${frame}:${phase}:${colorMode}`;
      if (key === cachedKey) return cachedLines;
      let drops = dropsByWidth.get(safeWidth);
      if (!drops) {
        drops = createDrops(safeWidth, config.density, config.height);
        if (dropsByWidth.size >= 4) dropsByWidth.delete(dropsByWidth.keys().next().value ?? safeWidth);
        dropsByWidth.set(safeWidth, drops);
      }
      cachedLines = renderSakuraMatrix(safeWidth, config.height, Math.max(0, performance.now() - startedAt) / 1000, phase, drops);
      cachedKey = key;
      return cachedLines;
    },
    invalidate(): void {
      dropsByWidth.clear();
      invalidate();
    },
  };

  const clearTimers = () => {
    if (timer) clearTimeout(timer);
    if (previewTimer) clearTimeout(previewTimer);
    timer = undefined;
    previewTimer = undefined;
  };

  const schedule = (token: number) => {
    if (!active || promptPaused || token !== generation) return;
    const frameMs = 1000 / config.fps;
    const now = performance.now();
    if (now - nextDeadline > frameMs * 3) nextDeadline = now;
    nextDeadline += frameMs;
    timer = setTimeout(() => {
      if (!active || promptPaused || token !== generation) return;
      frame += 1;
      invalidate();
      // Streaming/tool updates already trigger a host render; skip a redundant one.
      if (performance.now() - lastHostUpdateAt >= frameMs) requestRender?.();
      schedule(token);
    }, Math.max(16, nextDeadline - performance.now()));
    timer.unref?.();
  };

  const stop = () => {
    generation += 1;
    active = false;
    previewing = false;
    clearTimers();
    const ctx = activeContext;
    activeContext = undefined;
    requestRender = undefined;
    lastHostUpdateAt = 0;
    invalidate();
    if (!ctx) return;
    try {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
    } catch {
      // UI may already be disposed during shutdown; cleanup stays idempotent.
    }
  };

  /** Starts the rain; returns false when it cannot run (non-TUI or UI failure). */
  const start = (ctx: ExtensionContext, initialPhase: Phase = "working"): boolean => {
    stop();
    if (!isInteractiveTui(ctx)) return false;
    syncColorMode(ctx.ui?.theme);
    activeContext = ctx;
    active = true;
    phase = initialPhase;
    frame = 0;
    startedAt = performance.now();
    nextDeadline = startedAt;
    dropsByWidth.clear();
    const token = generation;
    try {
      ctx.ui.setWidget(WIDGET_KEY, (tui) => {
        requestRender = () => tui.requestRender();
        return component;
      });
    } catch {
      stop();
      return false;
    }
    schedule(token);
    return true;
  };

  const noteHostUpdate = () => {
    lastHostUpdateAt = performance.now();
  };

  const setPhase = (next: Phase) => {
    noteHostUpdate();
    if (!active || phase === next) return;
    phase = next;
    frame += 1;
    invalidate();
  };

  const notify = (ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info") => {
    try {
      ctx?.ui?.notify?.(message, type);
    } catch {}
  };

  const persist = (ctx: ExtensionContext, done: string) => {
    const path = getConfigPath();
    const error = saveConfig(config, path);
    loadedConfigPath = path;
    if (error) notify(ctx, `${done} (not saved: ${error})`, "warning");
    else notify(ctx, done);
    configWarning = undefined;
  };

  pi.on("session_start", (_event, ctx) => {
    stop();
    promptPaused = false;
    promptPausedAt = 0;
    reloadConfig(true);
    if (!isInteractiveTui(ctx)) return;
    syncColorMode(ctx.ui?.theme);
    if (configWarning) {
      notify(ctx, configWarning, "warning");
      configWarning = undefined;
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    reloadConfig();
    if (config.enabled) start(ctx);
  });
  pi.on("agent_end", () => stop());
  pi.on("agent_settled", () => stop());
  pi.on("session_shutdown", () => {
    stop();
    promptPaused = false;
    promptPausedAt = 0;
  });

  pi.on("ui_prompt_start", () => {
    if (promptPaused) return;
    promptPaused = true;
    promptPausedAt = performance.now();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  });

  pi.on("ui_prompt_end", () => {
    if (!promptPaused) return;
    const pausedMs = Math.max(0, performance.now() - promptPausedAt);
    promptPaused = false;
    promptPausedAt = 0;
    if (!active) return;
    startedAt += pausedMs;
    nextDeadline = performance.now();
    schedule(generation);
  });

  pi.on("message_update", (event) => {
    if (!active) return;
    noteHostUpdate();
    const type = (event?.assistantMessageEvent as { type?: string } | undefined)?.type;
    if (type === "thinking_start" || type === "thinking_delta") setPhase("thinking");
    else if (type === "thinking_end" || type === "text_delta") setPhase("working");
  });

  pi.on("tool_execution_start", () => setPhase("tool"));
  pi.on("tool_execution_update", () => noteHostUpdate());
  pi.on("tool_execution_end", () => setPhase("working"));

  pi.registerCommand("sakura-matrix", {
    description: "Sakura Matrix rain: status | on | off | preview | fps N | density N | height N | help",
    handler: async (args, ctx) => {
      reloadConfig();
      const command = parseMatrixCommand(args ?? "");
      switch (command.type) {
        case "status":
          notify(ctx, describeConfig(config));
          return;
        case "help":
          notify(ctx, HELP_TEXT);
          return;
        case "invalid":
          notify(ctx, command.message, "error");
          return;
        case "on":
          config.enabled = true;
          // Takes effect from the next agent run (or immediately when one is running).
          if (previewing && !isContextIdle(ctx)) {
            // Commands run mid-stream: adopt the running preview as the run's rain so its
            // 5 s timer cannot stop it. An idle preview still expires on its own.
            if (previewTimer) clearTimeout(previewTimer);
            previewTimer = undefined;
            previewing = false;
          } else if (!active && !isContextIdle(ctx)) start(ctx);
          persist(ctx, "Sakura Matrix enabled");
          return;
        case "off":
          config.enabled = false;
          stop();
          persist(ctx, "Sakura Matrix disabled");
          return;
        case "set":
          config[command.key] = command.value;
          dropsByWidth.clear();
          invalidate();
          persist(ctx, describeConfig(config));
          return;
        case "preview": {
          if (!isInteractiveTui(ctx)) {
            notify(ctx, "Sakura Matrix preview needs the interactive terminal UI", "warning");
            return;
          }
          if (active && !previewing) {
            notify(ctx, "Sakura Matrix is already running");
            return;
          }
          if (!start(ctx, "thinking")) {
            notify(ctx, "Sakura Matrix preview could not start", "warning");
            return;
          }
          previewing = true;
          const token = generation;
          previewTimer = setTimeout(() => {
            if (generation === token && previewing) stop();
          }, PREVIEW_MS);
          previewTimer.unref?.();
          notify(ctx, "Sakura Matrix preview: 5 seconds");
          return;
        }
      }
    },
  });
}
