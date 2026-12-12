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
import { paintFg, syncColorMode } from "../shared/color";
import { isInteractiveTui, mixRgb } from "../shared/tui-context";
import {
  CORAL,
  EFFORT_TAGS,
  HIGHLIGHT,
  LAVENDER,
  MINT,
  MUTED,
  SAKURA,
  SKY,
  SPINNER_FRAMES,
  animatedDots,
  colorSweep,
  tweenTokens,
} from "./animation";
import {
  type AssistantTokenMessage,
  type AssistantUpdateEventLike,
  type TokenReading,
  createMessageTokens,
  finalTokenReading,
} from "./tokens";

export { colorSweep, sweepPosition, tweenTokens } from "./animation";
export {
  type AssistantTokenMessage,
  type TokenReading,
  estimateOutputTokens,
  estimateTextTokens,
  finalTokenReading,
  liveTokenReading,
  reportedOutputTokens,
} from "./tokens";
export { isInteractiveTui, mixRgb as blend } from "../shared/tui-context";

type SpinnerMode = "requesting" | "thinking" | "responding" | "tool-input" | "tool-use";
export type RunOutcome = "completed" | "aborted" | "error";

// ─── Verbs ────────────────────────────────────────────────────────

export const VERBS = [
  "Baking",
  "Blooming",
  "Brewing",
  "Caramelizing",
  "Choreographing",
  "Churning",
  "Cogitating",
  "Composing",
  "Concocting",
  "Contemplating",
  "Crafting",
  "Crystallizing",
  "Cultivating",
  "Deliberating",
  "Doodling",
  "Dreaming",
  "Drizzling",
  "Dusting",
  "Embellishing",
  "Enchanting",
  "Fermenting",
  "Flambéing",
  "Fluttering",
  "Folding",
  "Frosting",
  "Garnishing",
  "Glazing",
  "Harmonizing",
  "Imagining",
  "Infusing",
  "Kneading",
  "Leavening",
  "Marinating",
  "Meandering",
  "Mulling",
  "Musing",
  "Noodling",
  "Orchestrating",
  "Percolating",
  "Polishing",
  "Pondering",
  "Proofing",
  "Puttering",
  "Ruminating",
  "Sautéing",
  "Sculpting",
  "Simmering",
  "Sketching",
  "Sparkling",
  "Sprouting",
  "Steeping",
  "Tempering",
  "Tinkering",
  "Unfurling",
  "Weaving",
  "Whisking",
  "Zesting",
] as const;

const COMPLETION_VERBS = [
  "Baked",
  "Brewed",
  "Churned",
  "Cooked",
  "Frosted",
  "Glazed",
  "Kneaded",
  "Polished",
  "Simmered",
  "Sparkled",
  "Tempered",
  "Whisked",
] as const;

// ─── Timing ───────────────────────────────────────────────────────

/** The only animation clock (~11 Hz). */
export const TICK_MS = 90;
const STALL_TIMEOUT_MS = 3_000;
const STALL_FADE_MS = 2_000;
const THINKING_GLOW_DELAY_MS = 1_800;
const THINKING_GLOW_PERIOD_MS = 1_600;
const TOOL_PULSE_PERIOD_MS = 1_400;

const NATIVE_DATE = globalThis.Date;
const NATIVE_DATE_NOW = Date.now;
const HAS_NATIVE_DATE_NOW =
  typeof NATIVE_DATE_NOW === "function" && Function.prototype.toString.call(NATIVE_DATE_NOW).includes("[native code]");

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
export function outcomeFromStopReason(stopReason: string | undefined): RunOutcome {
  if (stopReason === "aborted") return "aborted";
  if (stopReason === "error") return "error";
  return "completed";
}

/**
 * Plain-text completion notice: only successful runs get one. Pi already reports
 * aborts ("Operation aborted") and errors in the chat, so we stay quiet then.
 */
export function completionNotice(
  outcome: RunOutcome,
  elapsedMs: number,
  random: () => number = Math.random,
): string | undefined {
  if (outcome !== "completed") return undefined;
  const done = COMPLETION_VERBS[Math.floor(random() * COMPLETION_VERBS.length) % COMPLETION_VERBS.length];
  return `✻ ${done} for ${formatDuration(elapsedMs)}`;
}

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
  const messageTokens = createMessageTokens();

  // Animation & dialog pause state.
  let timer: ReturnType<typeof setInterval> | null = null;
  let uiTouched = false;
  let promptActive = false;
  let promptPausedAt = 0;
  let clockPausedByPrompt = false;
  let tick = 0;
  let displayedTokens = 0;

  function tokenTarget(): TokenReading {
    const live = messageTokens.reading();
    return { tokens: completedTokens + live.tokens, estimated: completedEstimated || live.estimated };
  }

  function effortTag(now: number): string | undefined {
    let level = "";
    try {
      level = String(pi.getThinkingLevel() || "").toLowerCase();
    } catch {}
    const info = Object.hasOwn(EFFORT_TAGS, level)
      ? EFFORT_TAGS[level]
      : level !== "off" && /^[a-z0-9_-]+$/.test(level)
        ? { tag: level.toUpperCase(), color: LAVENDER }
        : undefined;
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

  function buildMessage(target: TokenReading): string {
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
    const arrow = mode === "requesting" ? "↑" : "↓";
    parts.push(paintFg(SKY, `${arrow} ${target.estimated ? "~" : ""}${formatTokenCount(displayedTokens)}`));
    parts.push(paintFg(MUTED, formatDigital(Math.max(0, now - runStart))));
    const hud = `${paintFg(MUTED, "( ")}${parts.join(paintFg(MUTED, " · "))}${paintFg(MUTED, " )")}`;
    return `${glyph} ${verbText} ${hud}`;
  }

  function updateDisplay(target = tokenTarget()) {
    const ctx = ctx_;
    if (!ctx || !timer) return;
    try {
      ctx.ui.setWorkingMessage(buildMessage(target));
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
      const target = tokenTarget();
      displayedTokens = tweenTokens(displayedTokens, target.tokens);
      updateDisplay(target);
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
    } catch {}
    try {
      ctx.ui.setWorkingIndicator();
    } catch {}
  }

  function resetMessage() {
    mode = "requesting";
    messageTokens.reset();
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

  function setMode(next: SpinnerMode) {
    if (mode === next) return;
    mode = next;
    updateDisplay();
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
    const evt = event?.assistantMessageEvent as AssistantUpdateEventLike | null | undefined;
    messageTokens.update(message, evt);
    if (!evt || typeof evt.type !== "string") return;
    if ((evt.type === "thinking_delta" || evt.type === "toolcall_delta") && typeof evt.delta === "string") {
      lastStreamAt = nowMs();
    }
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
