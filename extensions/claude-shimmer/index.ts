/**
 * Sakura-macaron Claude-style working spinner for Pi (interactive TUI only).
 *
 * Fork of pi-claude-shimmer, recolored for sakura-macaron:
 * - One verb per agent run, swept by a soft white highlight over sakura → sky stops
 * - Thinking: the effort tag breathes between its tier color and petal white
 * - Stall: after ~3s without stream updates the verb fades toward coral
 * - Tools: while a tool executes, the verb pulses toward mint
 * - HUD: ( EFFORT · ↓ N tokens · mm:ss ); "~" marks a live estimate
 *
 * Lightweight by design: a single ~11 Hz clock drives the glyph, sweep, dots and
 * token tween while the agent streams; zero timers when idle; no output outside TUI.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getColorMode, paintFg, rgbTo256, syncColorMode, type RGB } from "../shared/color";
import { isInteractiveTui, mixRgb } from "../shared/tui-context";

export { isInteractiveTui, mixRgb as blend } from "../shared/tui-context";

type SpinnerMode = "requesting" | "thinking" | "responding" | "tool-input" | "tool-use";
export type RunOutcome = "completed" | "aborted" | "error";

// ─── Verbs ────────────────────────────────────────────────────────

export const VERBS = [
  "Baking", "Blooming", "Brewing", "Caramelizing", "Choreographing",
  "Churning", "Cogitating", "Composing", "Concocting", "Contemplating",
  "Crafting", "Crystallizing", "Cultivating", "Deliberating", "Doodling",
  "Dreaming", "Drizzling", "Dusting", "Embellishing", "Enchanting",
  "Fermenting", "Flambéing", "Fluttering", "Folding", "Frosting",
  "Garnishing", "Glazing", "Harmonizing", "Imagining", "Infusing",
  "Kneading", "Leavening", "Marinating", "Meandering", "Mulling",
  "Musing", "Noodling", "Orchestrating", "Percolating", "Polishing",
  "Pondering", "Proofing", "Puttering", "Ruminating", "Sautéing",
  "Sculpting", "Simmering", "Sketching", "Sparkling", "Sprouting",
  "Steeping", "Tempering", "Tinkering", "Unfurling", "Weaving",
  "Whisking", "Zesting",
] as const;

const COMPLETION_VERBS = [
  "Baked", "Brewed", "Churned", "Cooked", "Frosted", "Glazed", "Kneaded",
  "Polished", "Simmered", "Sparkled", "Tempered", "Whisked",
] as const;

// ─── Palette (sakura-macaron theme vars) ──────────────────────────

const SAKURA: RGB = [242, 167, 198]; // #F2A7C6
const PEACH: RGB = [246, 188, 154]; // #F6BC9A
const PETAL: RGB = [239, 195, 230]; // #EFC3E6
const LAVENDER: RGB = [199, 184, 245]; // #C7B8F5
const SKY: RGB = [159, 211, 242]; // #9FD3F2
const MINT: RGB = [174, 229, 197]; // #AEE5C5
const CORAL: RGB = [255, 143, 163]; // #FF8FA3
const MUTED: RGB = [169, 155, 174]; // #A99BAE
const HIGHLIGHT: RGB = [255, 248, 252]; // petal white
const SWEEP_STOPS: readonly RGB[] = [SAKURA, PEACH, PETAL, LAVENDER, SKY];

// Claude-style ping-pong spinner glyphs.
const GLYPHS = ["·", "✢", "✳", "✶", "✻", "✽"];
const SPINNER_FRAMES = [...GLYPHS, ...[...GLYPHS].reverse()];

// ─── Timing ───────────────────────────────────────────────────────

/** The only animation clock (~11 Hz). */
export const TICK_MS = 90;
const SHIMMER_BAND = 5;
const DOTS_EVERY_TICKS = 10;
const STALL_TIMEOUT_MS = 3_000;
const STALL_FADE_MS = 2_000;
const THINKING_GLOW_DELAY_MS = 1_800;
const THINKING_GLOW_PERIOD_MS = 1_600;
const TOOL_PULSE_PERIOD_MS = 1_400;

const NATIVE_DATE = globalThis.Date;
const NATIVE_DATE_NOW = Date.now;
const HAS_NATIVE_DATE_NOW =
  typeof NATIVE_DATE_NOW === "function" &&
  Function.prototype.toString.call(NATIVE_DATE_NOW).includes("[native code]");

/**
 * Monotonic elapsed clock (immune to NTP/system-clock jumps in production).
 * Falls back to `Date.now()` only when a test harness replaces global `Date`
 * (e.g., `node:test` `mock.timers.enable({ apis: ["Date"] })`).
 */
function nowMs(): number {
  if (
    typeof performance?.now === "function" &&
    HAS_NATIVE_DATE_NOW &&
    globalThis.Date === NATIVE_DATE &&
    Date.now === NATIVE_DATE_NOW
  ) {
    return performance.now();
  }
  return Date.now();
}

// ─── Pure helpers (exported for tests) ────────────────────────────

export function pickVerb(random: () => number = Math.random): string {
  return VERBS[Math.floor(random() * VERBS.length) % VERBS.length]!;
}

export function formatDuration(ms: number): string {
  const s = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

/** Fixed-width clock: mm:ss, or hh:mm:ss past one hour. */
export function formatDigital(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const h = Math.floor(total / 3600);
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

const SMALL_NUMBER = new Intl.NumberFormat("en-US");
const COMPACT_NUMBER = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function formatTokenCount(n: number): string {
  const value = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  const number = value < 1_000 ? SMALL_NUMBER.format(value) : COMPACT_NUMBER.format(value).replace("K", "k");
  return `${number} ${value === 1 ? "token" : "tokens"}`;
}

/** Fixed-width trailing dots so the HUD never shifts. */
function animatedDots(tick: number): string {
  const cycle = [".  ", ".. ", "..."] as const;
  return cycle[Math.floor(tick / DOTS_EVERY_TICKS) % cycle.length]!;
}

export type AssistantTokenMessage = {
  content?: Array<{
    type?: string;
    text?: string;
    thinking?: string;
    name?: string;
    arguments?: unknown;
  }>;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
  };
  stopReason?: string;
};

function isPositiveFinite(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Provider-reported output tokens, or null when the provider has not reported any. */
export function reportedOutputTokens(message: AssistantTokenMessage | undefined, final = false): number | null {
  const usage = message?.usage;
  const output = usage?.output;
  if (typeof output !== "number" || !Number.isFinite(output) || output < 0) return null;
  if (output > 0) return Math.round(output);
  // Streaming messages start with zero-filled usage. At message_end, non-zero
  // input/cache/total proves the provider reported usage, so output=0 is real.
  const hasFinalUsage =
    final &&
    (isPositiveFinite(usage?.input) ||
      isPositiveFinite(usage?.cacheRead) ||
      isPositiveFinite(usage?.cacheWrite) ||
      isPositiveFinite(usage?.totalTokens));
  return hasFinalUsage ? 0 : null;
}

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const EMOJI_CHAR = /\p{Extended_Pictographic}/u;
// Extended_Pictographic includes text-style symbols such as © ® ™ ‼ that tokenize like normal chars.
const TEXT_SYMBOLS = new Set(["©", "®", "™", "‼", "⁉", "ℹ", "↔", "↕", "↖", "↗", "↘", "↙"]);

/** Quarter-token units make estimates additive across streamed deltas. */
function estimateTextTokenUnits(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      units += 1; // ≈ 4 ASCII chars/token
      continue;
    }
    let char: string;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        char = text.slice(i, i + 2);
        i += 1;
      } else {
        char = text[i]!;
      }
    } else {
      char = text[i]!;
    }
    if (CJK_CHAR.test(char)) units += 4; // ≈ 1 token
    else if (EMOJI_CHAR.test(char) && !TEXT_SYMBOLS.has(char)) units += 8; // ≈ 2 tokens
    else units += 2;
  }
  return units;
}

export function estimateTextTokens(text: string): number {
  return Math.ceil(estimateTextTokenUnits(text) / 4);
}

type ContentBlock = NonNullable<AssistantTokenMessage["content"]>[number];

function toolCallText(name: string | undefined, args: unknown): string {
  try {
    return (name ?? "") + JSON.stringify(args ?? {});
  } catch {
    return name ?? "";
  }
}

function estimateBlockTokenUnits(block: ContentBlock | null | undefined): number {
  if (!block || typeof block !== "object") return 0;
  if (block.type === "text" && typeof block.text === "string") return estimateTextTokenUnits(block.text);
  if (block.type === "thinking" && typeof block.thinking === "string") return estimateTextTokenUnits(block.thinking);
  if (block.type === "toolCall") return estimateTextTokenUnits(toolCallText(block.name, block.arguments));
  return 0;
}

export function estimateOutputTokens(message: AssistantTokenMessage | undefined): number {
  const content = message?.content;
  if (!Array.isArray(content)) return 0;
  let units = 0;
  for (let i = 0; i < content.length; i++) {
    units += estimateBlockTokenUnits(content[i]);
  }
  return Math.ceil(units / 4);
}

export interface TokenReading {
  tokens: number;
  /** True when the number is (partly) our estimate rather than provider usage. */
  estimated: boolean;
}

/**
 * While streaming, provider usage is often a stub (Anthropic reports output≈1 at
 * message_start), so show whichever is larger; it is only exact when the report
 * already covers the estimate.
 */
export function liveTokenReading(reported: number | null, estimate: number): TokenReading {
  const r = reported ?? 0;
  if (reported !== null && r >= estimate) return { tokens: r, estimated: false };
  return { tokens: Math.max(r, estimate), estimated: estimate > 0 };
}

/**
 * Final usage of a finished assistant message. Only a normal stop is authoritative;
 * aborted/errored messages may carry a stub usage, so they keep the larger value.
 */
export function finalTokenReading(message: AssistantTokenMessage | undefined): TokenReading {
  const reported = reportedOutputTokens(message, true);
  const interrupted = message?.stopReason === "aborted" || message?.stopReason === "error";
  if (!interrupted && reported !== null) return { tokens: reported, estimated: false };
  const estimate = estimateOutputTokens(message);
  return liveTokenReading(reported, estimate);
}

export function outcomeFromStopReason(stopReason: string | undefined): RunOutcome {
  if (stopReason === "aborted") return "aborted";
  if (stopReason === "error") return "error";
  return "completed";
}

/**
 * Plain-text completion notice: only successful runs get one. Pi already reports
 * aborts ("Operation aborted") and errors in the chat, so we stay quiet then.
 */
export function completionNotice(outcome: RunOutcome, elapsedMs: number, random: () => number = Math.random): string | undefined {
  if (outcome !== "completed") return undefined;
  const done = COMPLETION_VERBS[Math.floor(random() * COMPLETION_VERBS.length) % COMPLETION_VERBS.length];
  return `✻ ${done} for ${formatDuration(elapsedMs)}`;
}

/** Ease the displayed counter toward its target (one step per tick). */
export function tweenTokens(displayed: number, target: number): number {
  const gap = target - displayed;
  const distance = Math.abs(gap);
  if (distance === 0) return target;
  const step =
    distance < 8 ? distance :
    distance < 40 ? Math.max(2, Math.ceil(distance * 0.28)) :
    distance < 200 ? Math.max(8, Math.ceil(distance * 0.2)) :
    Math.max(24, Math.ceil(distance * 0.14));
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

const EFFORT_TAGS: Record<string, { tag: string; color: RGB }> = {
  minimal: { tag: "MINIMAL", color: MUTED },
  low: { tag: "LOW", color: SKY },
  medium: { tag: "MEDIUM", color: PETAL },
  high: { tag: "HIGH", color: SAKURA },
  xhigh: { tag: "XHIGH", color: LAVENDER },
  max: { tag: "MAX", color: CORAL },
};

type AssistantUpdateEventLike = {
  type?: string;
  contentIndex?: number;
  delta?: unknown;
  content?: unknown;
  toolCall?: { name?: string; arguments?: unknown } | null;
};

// ─── Extension ────────────────────────────────────────────────────

export default function claudeShimmer(pi: ExtensionAPI) {
  let ctx_: ExtensionContext | null = null;

  // Agent run (agent_start … agent_settled; spans retries and tool rounds).
  let runActive = false;
  let runStart = 0;
  let verb = "";
  let runOutcome: RunOutcome = "completed";
  let completedAssistantMessage = false;
  let completedTokens = 0;
  let completedEstimated = false;

  // Current assistant message.
  let mode: SpinnerMode = "requesting";
  let thinkingStart = 0;
  let lastStreamAt: number | null = null;
  let activeToolCount = 0;
  let toolStart = 0;
  let reportedTokens: number | null = null;
  const blockUnits = new Map<number, number>();
  let estimateUnits = 0;

  // Animation & dialog pause state.
  let timer: ReturnType<typeof setInterval> | null = null;
  let uiTouched = false;
  let promptActive = false;
  let promptPausedAt = 0;
  let clockPausedByPrompt = false;
  let tick = 0;
  let displayedTokens = 0;

  const currentEstimate = () => Math.ceil(estimateUnits / 4);

  function tokenTarget(): TokenReading {
    const live = liveTokenReading(reportedTokens, currentEstimate());
    return { tokens: completedTokens + live.tokens, estimated: completedEstimated || live.estimated };
  }

  function effortTag(now: number): string | undefined {
    let level = "";
    try {
      level = String(pi.getThinkingLevel() || "").toLowerCase();
    } catch {}
    const info = level && level !== "off" ? EFFORT_TAGS[level] ?? { tag: level.toUpperCase(), color: LAVENDER } : undefined;
    const tag = info?.tag ?? (mode === "thinking" ? "THINK" : "");
    if (!tag) return undefined;
    const base = info?.color ?? LAVENDER;
    const thinkElapsed = Math.max(0, now - thinkingStart);
    if (mode === "thinking" && thinkElapsed > THINKING_GLOW_DELAY_MS) {
      const phase = ((thinkElapsed - THINKING_GLOW_DELAY_MS) / THINKING_GLOW_PERIOD_MS) * Math.PI * 2;
      return paintFg(mixRgb(base, HIGHLIGHT, (Math.sin(phase) + 1) / 2), tag);
    }
    return paintFg(base, tag);
  }

  function stallAmount(now: number): number {
    if (promptActive || mode === "tool-use" || mode === "tool-input" || activeToolCount > 0 || lastStreamAt === null) {
      return 0;
    }
    return Math.max(0, Math.min(1, (Math.max(0, now - lastStreamAt) - STALL_TIMEOUT_MS) / STALL_FADE_MS));
  }

  function buildMessage(): string {
    const now = nowMs();
    const glyph = paintFg(SAKURA, SPINNER_FRAMES[tick % SPINNER_FRAMES.length]!);
    const text = `${verb}${animatedDots(tick)}`;
    const reverse = mode !== "requesting";
    let verbText: string;
    if (mode === "tool-use") {
      const pulse = (Math.sin((Math.max(0, now - toolStart) / TOOL_PULSE_PERIOD_MS) * Math.PI * 2) + 1) / 2;
      verbText = colorSweep(text, tick, reverse, 0.25 + pulse * 0.5, MINT);
    } else {
      verbText = colorSweep(text, tick, reverse, stallAmount(now), CORAL);
    }

    const parts: string[] = [];
    const effort = effortTag(now);
    if (effort) parts.push(effort);
    const target = tokenTarget();
    const arrow = mode === "requesting" ? "↑" : "↓";
    parts.push(paintFg(SKY, `${arrow} ${target.estimated ? "~" : ""}${formatTokenCount(displayedTokens)}`));
    parts.push(paintFg(MUTED, formatDigital(Math.max(0, now - runStart))));
    const hud = `${paintFg(MUTED, "( ")}${parts.join(paintFg(MUTED, " · "))}${paintFg(MUTED, " )")}`;
    return `${glyph} ${verbText} ${hud}`;
  }

  function updateDisplay() {
    const ctx = ctx_;
    if (!ctx || !timer) return;
    try {
      ctx.ui.setWorkingMessage(buildMessage());
      uiTouched = true;
    } catch {
      // UI disposed mid-tick (session replaced/shutdown): stop quietly.
      stopClock();
    }
  }

  function startClock() {
    if (promptActive) {
      clockPausedByPrompt = true;
      return;
    }
    if (timer || !isInteractiveTui(ctx_)) return;
    try {
      // Glyph lives inside the message so our clock is the only one; hide Pi's.
      ctx_!.ui.setWorkingIndicator({ frames: [], intervalMs: TICK_MS });
      uiTouched = true;
    } catch {
      return;
    }
    timer = setInterval(() => {
      tick++;
      displayedTokens = tweenTokens(displayedTokens, tokenTarget().tokens);
      updateDisplay();
    }, TICK_MS);
    timer.unref?.();
    updateDisplay();
  }

  function stopClock() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function restoreUi() {
    uiTouched = false;
    const ctx = ctx_;
    if (!ctx || !isInteractiveTui(ctx)) return;
    try {
      ctx.ui.setWorkingMessage();
      ctx.ui.setWorkingIndicator();
    } catch {}
  }

  function resetMessage() {
    mode = "requesting";
    reportedTokens = null;
    blockUnits.clear();
    estimateUnits = 0;
    lastStreamAt = null;
  }

  function resetSessionState() {
    stopClock();
    if (runActive || uiTouched) restoreUi();
    runActive = false;
    uiTouched = false;
    promptActive = false;
    promptPausedAt = 0;
    clockPausedByPrompt = false;
    activeToolCount = 0;
    completedAssistantMessage = false;
    resetMessage();
  }

  function setBlockUnits(index: number, units: number) {
    const next = Math.max(0, units);
    estimateUnits += next - (blockUnits.get(index) ?? 0);
    blockUnits.set(index, next);
  }

  function setMode(next: SpinnerMode) {
    if (mode === next) return;
    mode = next;
    updateDisplay();
  }

  function applyMessageEstimate(
    evt: AssistantUpdateEventLike,
    message: AssistantTokenMessage | undefined,
    hasIndex: boolean,
  ): void {
    switch (evt.type) {
      case "start":
        blockUnits.clear();
        estimateUnits = 0;
        break;
      case "text_start":
      case "thinking_start":
        if (hasIndex) setBlockUnits(evt.contentIndex!, 0);
        break;
      case "text_delta":
      case "thinking_delta":
      case "toolcall_delta":
        if (hasIndex && typeof evt.delta === "string" && evt.delta.length > 0) {
          setBlockUnits(evt.contentIndex!, (blockUnits.get(evt.contentIndex!) ?? 0) + estimateTextTokenUnits(evt.delta));
        }
        if (typeof evt.delta === "string") lastStreamAt = nowMs();
        break;
      case "text_end":
      case "thinking_end":
        // Deltas accumulate exact additive quarter-token units; only scan evt.content when no non-empty deltas ran.
        if (
          hasIndex &&
          (blockUnits.get(evt.contentIndex!) ?? 0) === 0 &&
          typeof evt.content === "string" &&
          evt.content.length > 0
        ) {
          setBlockUnits(evt.contentIndex!, estimateTextTokenUnits(evt.content));
        }
        break;
      case "toolcall_start":
        if (hasIndex) {
          const block = Array.isArray(message?.content) ? message.content[evt.contentIndex!] : undefined;
          setBlockUnits(evt.contentIndex!, block ? estimateBlockTokenUnits(block) : 0);
        }
        break;
      case "toolcall_end":
        if (hasIndex && evt.toolCall && typeof evt.toolCall === "object") {
          setBlockUnits(evt.contentIndex!, estimateTextTokenUnits(toolCallText(evt.toolCall.name, evt.toolCall.arguments)));
        }
        break;
    }
  }

  function applySpinnerMode(eventType: string): void {
    switch (eventType) {
      case "thinking_start":
        thinkingStart = nowMs();
        setMode("thinking");
        break;
      case "thinking_delta":
        if (mode !== "thinking") {
          thinkingStart = nowMs();
          setMode("thinking");
        }
        break;
      case "text_start":
      case "text_delta":
        lastStreamAt = nowMs();
        setMode("responding");
        break;
      case "toolcall_start":
        setMode("tool-input");
        break;
    }
  }

  function finishRun() {
    stopClock();
    clockPausedByPrompt = false;
    if (!runActive) return;
    const elapsed = Math.max(0, nowMs() - runStart);
    const outcome = runOutcome;
    const hadCompletion = completedAssistantMessage;
    runActive = false;
    completedAssistantMessage = false;
    activeToolCount = 0;
    restoreUi();
    const notice = hadCompletion ? completionNotice(outcome, elapsed) : undefined;
    if (notice && ctx_ && isInteractiveTui(ctx_)) {
      try {
        ctx_.ui.notify(`${paintFg(SAKURA, notice.slice(0, 1))}${paintFg(MUTED, notice.slice(1))}`, "info");
      } catch {}
    }
  }

  // ── Events ──────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    resetSessionState();
    ctx_ = ctx ?? null;
    if (isInteractiveTui(ctx)) syncColorMode(ctx.ui?.theme);
  });

  pi.on("agent_start", (_event, ctx) => {
    ctx_ = ctx ?? null;
    if (!isInteractiveTui(ctx)) return;
    syncColorMode(ctx.ui?.theme);
    if (!runActive) {
      // New run: everything below stays stable across tool rounds and retries.
      runActive = true;
      runStart = nowMs();
      verb = pickVerb();
      runOutcome = "completed";
      completedAssistantMessage = false;
      completedTokens = 0;
      completedEstimated = false;
      displayedTokens = 0;
      tick = 0;
    } else {
      // Retry after error/continuation: require a completed assistant message in this attempt.
      completedAssistantMessage = false;
    }
    resetMessage();
    activeToolCount = 0;
    startClock();
  });

  pi.on("turn_start", (_event, ctx) => {
    ctx_ = ctx ?? null;
    if (!runActive) return;
    activeToolCount = 0;
    resetMessage();
    startClock();
  });

  pi.on("message_start", (event, ctx) => {
    if (!runActive || event?.message?.role !== "assistant") return;
    ctx_ = ctx ?? null;
    resetMessage();
  });

  pi.on("message_update", (event, ctx) => {
    if (!runActive) return;
    ctx_ = ctx ?? null;
    const message = event?.message as AssistantTokenMessage | undefined;
    reportedTokens = reportedOutputTokens(message) ?? reportedTokens;
    const evt = event?.assistantMessageEvent as AssistantUpdateEventLike | null | undefined;
    if (!evt || typeof evt.type !== "string") return;
    const hasIndex =
      typeof evt.contentIndex === "number" && Number.isInteger(evt.contentIndex) && evt.contentIndex >= 0;

    // Incremental estimate keyed by contentIndex (streams may interleave blocks).
    applyMessageEstimate(evt, message, hasIndex);
    applySpinnerMode(evt.type);
  });

  pi.on("message_end", (event, ctx) => {
    if (!runActive || event?.message?.role !== "assistant") return;
    ctx_ = ctx ?? null;
    const message = event.message as AssistantTokenMessage;
    const final = finalTokenReading(message);
    // Exactly once per finalized assistant message; totals accumulate across tool turns.
    completedTokens += final.tokens;
    completedEstimated ||= final.estimated;
    const outcome = outcomeFromStopReason(message.stopReason);
    runOutcome = outcome;
    if (outcome === "completed") completedAssistantMessage = true;
    resetMessage();
    mode = "responding";
    // Snap so a correction (either direction) lands before tools run.
    displayedTokens = completedTokens;
    updateDisplay();
  });

  pi.on("tool_execution_start", (_event, ctx) => {
    if (!runActive) return;
    ctx_ = ctx ?? null;
    if (activeToolCount++ === 0) toolStart = nowMs();
    setMode("tool-use");
  });

  pi.on("tool_execution_end", (_event, ctx) => {
    if (!runActive) return;
    ctx_ = ctx ?? null;
    activeToolCount = Math.max(0, activeToolCount - 1);
    if (activeToolCount === 0) setMode("requesting");
  });

  pi.on("ui_prompt_start", () => {
    if (promptActive) return;
    promptActive = true;
    promptPausedAt = nowMs();
    clockPausedByPrompt = timer !== null;
    stopClock();
  });

  pi.on("ui_prompt_end", () => {
    if (!promptActive) return;
    const now = nowMs();
    const pausedMs = Math.max(0, now - promptPausedAt);
    const shouldResume = clockPausedByPrompt;
    promptActive = false;
    promptPausedAt = 0;
    clockPausedByPrompt = false;
    if (lastStreamAt !== null) {
      lastStreamAt = Math.min(now, lastStreamAt + pausedMs);
    }
    if (runActive && shouldResume) startClock();
  });

  // Pi removes its working loader at agent_end; a retry/continuation restarts us
  // via agent_start. The run (verb, clock, totals) only ends at agent_settled.
  pi.on("agent_end", (event, ctx) => {
    stopClock();
    clockPausedByPrompt = false;
    if (!runActive) return;
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    let last: AssistantTokenMessage | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as (AssistantTokenMessage & { role?: unknown }) | null | undefined;
      if (m?.role === "assistant") {
        last = m;
        break;
      }
    }
    if (last) {
      const outcome = outcomeFromStopReason(last.stopReason);
      runOutcome = outcome;
      if (outcome === "completed") completedAssistantMessage = true;
    }
    try {
      if (ctx?.signal?.aborted) runOutcome = "aborted";
    } catch {}
  });

  pi.on("agent_settled", (event, ctx) => {
    ctx_ = ctx ?? null;
    // Esc after agent_end (auto-compaction, agent_before_settle work) only shows up here:
    // Pi 1.5.2 reports it as aborted. Older Pi sends no field, so check strictly.
    if (runActive && event?.aborted === true) runOutcome = "aborted";
    finishRun();
  });

  pi.on("session_shutdown", () => {
    resetSessionState();
    ctx_ = null;
  });
}
