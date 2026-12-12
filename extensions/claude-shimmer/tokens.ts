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

export type AssistantUpdateEventLike = {
  type?: string;
  contentIndex?: number;
  delta?: unknown;
  content?: unknown;
  toolCall?: { name?: string; arguments?: unknown } | null;
};

/** Per-message running total. Interleaved blocks replace only their own contribution. */
export function createMessageTokens() {
  let reportedTokens: number | null = null;
  const blockUnits = new Map<number, number>();
  let estimateUnits = 0;

  function reset() {
    reportedTokens = null;
    blockUnits.clear();
    estimateUnits = 0;
  }

  function setBlockUnits(index: number, units: number) {
    const next = Math.max(0, units);
    estimateUnits += next - (blockUnits.get(index) ?? 0);
    blockUnits.set(index, next);
  }

  function appendDelta(index: number, delta: unknown) {
    if (typeof delta !== "string" || !delta) return;
    setBlockUnits(index, (blockUnits.get(index) ?? 0) + estimateTextTokenUnits(delta));
  }

  function updateBlock(index: number, evt: AssistantUpdateEventLike, message?: AssistantTokenMessage) {
    switch (evt.type) {
      case "text_start":
      case "thinking_start":
        setBlockUnits(index, 0);
        break;
      case "text_delta":
      case "thinking_delta":
      case "toolcall_delta":
        appendDelta(index, evt.delta);
        break;
      case "text_end":
      case "thinking_end":
        // Don't even read the full content when incremental deltas covered this block.
        if (!blockUnits.get(index)) appendDelta(index, evt.content);
        break;
      case "toolcall_start": {
        const block = Array.isArray(message?.content) ? message.content[index] : undefined;
        setBlockUnits(index, estimateBlockTokenUnits(block));
        break;
      }
      case "toolcall_end":
        if (evt.toolCall && typeof evt.toolCall === "object") {
          const text = toolCallText(evt.toolCall.name, evt.toolCall.arguments);
          setBlockUnits(index, estimateTextTokenUnits(text));
        }
        break;
    }
  }

  function update(message: AssistantTokenMessage | undefined, evt: AssistantUpdateEventLike | null | undefined) {
    if (evt?.type === "start") reset();
    reportedTokens = reportedOutputTokens(message) ?? reportedTokens;
    if (!evt) return;
    const index = evt.contentIndex;
    if (typeof index === "number" && Number.isSafeInteger(index) && index >= 0) updateBlock(index, evt, message);
  }

  return { reset, update, reading: () => liveTokenReading(reportedTokens, Math.ceil(estimateUnits / 4)) };
}
