import { LruCache } from "../shared/lru-cache";

/**
 * Starship-style footer format string parser and renderer.
 *
 * Pure module (no TUI/config imports) so it is fully unit-testable.
 *
 * Supports conditional groups: `( ... )` is dropped when every nested
 * variable (and nested group) renders empty.
 */

/**
 * Alias → canonical variable name mapping for `footerFormat`.
 * `$fill` is special (not a variable) and handled by the parser.
 */
export const FOOTER_FORMAT_ALIASES: Record<string, string> = {
	directory: "cwd",
	branch: "git_branch",
	status: "git_status",
	state: "git_state",
	commit: "git_commit",
	tag: "git_tag",
	duration: "session_duration",
	separator: "sep",
};

export function canonicalFormatVar(raw: string): string {
	return Object.hasOwn(FOOTER_FORMAT_ALIASES, raw) ? FOOTER_FORMAT_ALIASES[raw]! : raw;
}

const canonicalCache = new WeakMap<readonly FormatToken[], ReadonlySet<string>>();

/** All consumers agree about aliases, including names inside conditional groups. */
export function canonicalFormatVariables(format: string): ReadonlySet<string> {
	const tokens = parseFooterFormat(format);
	const cached = canonicalCache.get(tokens);
	if (cached) return cached;
	const result = new Set(Array.from(collectFormatVariables(tokens), canonicalFormatVar));
	canonicalCache.set(tokens, result);
	return result;
}

type GroupToken = {
	kind: "group";
	tokens: FormatToken[];
	/** Group holds at least one content variable or nested group (decided at parse time). */
	hasContent: boolean;
	/** Group holds only separator variables and whitespace text. */
	onlySeparators: boolean;
};

export type FormatToken =
	| { kind: "text"; value: string }
	| { kind: "var"; name: string }
	| { kind: "fill" }
	| GroupToken;

const TOKEN_REGEX = /\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}|\$([a-zA-Z_][a-zA-Z0-9_]*)/y;

/**
 * Separator vars only style gaps between content; they must not keep a group
 * alive when every real content var is empty (e.g. `($sep$tokens)` drops if
 * tokens is empty).
 */
const NON_CONTENT_VARS = new Set(["sep", "separator"]);

const parseCache = new LruCache<FormatToken[]>(8);
const formatVariablesCache = new WeakMap<readonly FormatToken[], ReadonlySet<string>>();

/**
 * Tokenize a format string into text/var/fill/group tokens. Results are cached
 * per format string, so calling this every frame is O(1) after the first parse.
 *
 * `$name` and `${name}` both produce a variable token. A variable named
 * `fill` becomes a fill token instead. Parentheses form conditional groups
 * that drop entirely when all nested vars are empty.
 */
export function parseFooterFormat(format: string): FormatToken[] {
	if (!format) return [];
	const cached = parseCache.get(format);
	if (cached) return cached;
	const tokens = parseTokensIterative(format);
	parseCache.set(format, tokens);
	return tokens;
}

/** Collect every variable name referenced in a parsed token tree (iterative, WeakMap-cached). */
export function collectFormatVariables(tokens: readonly FormatToken[]): ReadonlySet<string> {
	const cached = formatVariablesCache.get(tokens);
	if (cached) return cached;
	const vars = new Set<string>();
	const pending: Array<readonly FormatToken[]> = [tokens];
	while (pending.length > 0) {
		const slice = pending.pop()!;
		for (const token of slice) {
			if (token.kind === "var") {
				vars.add(token.name);
			} else if (token.kind === "group") {
				pending.push(token.tokens);
			}
		}
	}
	formatVariablesCache.set(tokens, vars);
	return vars;
}

function makeGroup(tokens: FormatToken[]): GroupToken {
	let hasContent = false;
	let sawSeparator = false;
	let onlySeparatorsAndSpace = true;
	for (const child of tokens) {
		if (child.kind === "group") {
			hasContent = true;
			onlySeparatorsAndSpace = false;
		} else if (child.kind === "var") {
			if (NON_CONTENT_VARS.has(child.name)) sawSeparator = true;
			else {
				hasContent = true;
				onlySeparatorsAndSpace = false;
			}
		} else if (child.kind === "text" && child.value.trim() !== "") {
			onlySeparatorsAndSpace = false;
		}
	}
	return {
		kind: "group",
		tokens,
		hasContent,
		onlySeparators: sawSeparator && onlySeparatorsAndSpace,
	};
}

function parseTokensIterative(format: string): FormatToken[] {
	const root: FormatToken[] = [];
	const stack: FormatToken[][] = [root];
	const end = format.length;
	let index = 0;
	let textStart = 0;

	const flushText = (until: number) => {
		if (until > textStart) {
			stack[stack.length - 1]!.push({ kind: "text", value: format.slice(textStart, until) });
		}
	};

	while (index < end) {
		const ch = format[index];

		if (ch === "(") {
			flushText(index);
			stack.push([]);
			index += 1;
			textStart = index;
			continue;
		}

		if (ch === ")") {
			// Nested groups close on `)`. Unmatched top-level `)` is literal text so
			// trailing tokens like `$cwd) $tokens` are not discarded.
			if (stack.length === 1) {
				index += 1;
				continue;
			}
			flushText(index);
			const groupTokens = stack.pop()!;
			stack[stack.length - 1]!.push(makeGroup(groupTokens));
			index += 1;
			textStart = index;
			continue;
		}

		if (ch === "$") {
			TOKEN_REGEX.lastIndex = index;
			const match = TOKEN_REGEX.exec(format);
			if (match) {
				flushText(index);
				const name = match[1] ?? match[2] ?? "";
				stack[stack.length - 1]!.push(
					name === "fill" ? { kind: "fill" } : { kind: "var", name },
				);
				index += match[0].length;
				textStart = index;
				continue;
			}
		}

		index += 1;
	}

	flushText(end);
	while (stack.length > 1) {
		const groupTokens = stack.pop()!;
		stack[stack.length - 1]!.push(makeGroup(groupTokens));
	}
	return root;
}

/**
 * Render tokens into `{ left, middle, right }` based on `$fill` markers.
 *
 * - No fill: everything → `left`; `middle` and `right` are `""`.
 * - One fill: tokens before → `left`, tokens after → `right`; `middle` is `""`.
 * - Two fills: before the first → `left`, between the two → `middle`
 *   (centered by the caller via the existing middle-zone logic), after the
 *   second → `right`.
 * - Additional fills beyond the first two are ignored.
 * - `$fill` inside a group is ignored (renders empty).
 *
 * Text tokens contribute their `value` verbatim (unstyled/plain); var tokens
 * contribute `renderVariable(name)` (already styled by caller). No automatic
 * spaces are inserted — the user controls all spacing. Every variable is
 * rendered at most once per call.
 */
export function renderFormatSplit(
	tokens: readonly FormatToken[],
	renderVariable: (name: string) => string,
): { left: string; middle: string; right: string } {
	const fills: number[] = [];
	for (let index = 0; index < tokens.length && fills.length < 2; index++) {
		if (tokens[index]?.kind === "fill") fills.push(index);
	}
	const [first, second] = fills;
	const slice = (start: number, end: number) =>
		renderTokensIterative(tokens, start, end, renderVariable).text;
	if (first === undefined) return { left: slice(0, tokens.length), middle: "", right: "" };
	if (second === undefined) {
		return { left: slice(0, first), middle: "", right: slice(first + 1, tokens.length) };
	}
	return {
		left: slice(0, first),
		middle: slice(first + 1, second),
		right: slice(second + 1, tokens.length),
	};
}

type RenderFrame = {
	tokens: readonly FormatToken[];
	index: number;
	end: number;
	group: GroupToken | undefined;
	text: string;
	hasVisibleContent: boolean;
};

/**
 * Iterative single-pass renderer: handles arbitrarily nested groups without
 * call-stack recursion while preserving exact conditional visibility rules.
 */
function renderTokensIterative(
	tokens: readonly FormatToken[],
	start: number,
	end: number,
	renderVariable: (name: string) => string,
): { text: string; hasVisibleContent: boolean } {
	const stack: RenderFrame[] = [
		{ tokens, index: start, end, group: undefined, text: "", hasVisibleContent: false },
	];

	while (stack.length > 0) {
		const frame = stack[stack.length - 1]!;
		if (frame.index >= frame.end) {
			stack.pop();
			if (stack.length === 0) {
				return { text: frame.text, hasVisibleContent: frame.hasVisibleContent };
			}
			const parent = stack[stack.length - 1]!;
			const group = frame.group!;
			// A group is dropped iff it has content vars/groups and none rendered.
			// Text-only groups always show and mark the parent as having visible content.
			if (!group.hasContent || frame.hasVisibleContent) {
				parent.text += frame.text;
				parent.hasVisibleContent = true;
			}
			continue;
		}

		const token = frame.tokens[frame.index++];
		if (!token || token.kind === "fill") continue;
		if (token.kind === "text") {
			frame.text += token.value;
			continue;
		}
		if (token.kind === "var") {
			const rendered = renderVariable(token.name);
			frame.text += rendered;
			if (rendered !== "" && !NON_CONTENT_VARS.has(token.name)) {
				frame.hasVisibleContent = true;
			}
			continue;
		}
		if (token.onlySeparators) continue;
		stack.push({
			tokens: token.tokens,
			index: 0,
			end: token.tokens.length,
			group: token,
			text: "",
			hasVisibleContent: false,
		});
	}

	return { text: "", hasVisibleContent: false };
}

/** One SGR sequence (`\x1b[…m`). */
const ANSI_ONE_GLOBAL = /\x1b\[[0-9;]*m/g;
const SGR_STICKY = /\x1b\[[0-9;]*m/y;
const WS_STICKY = /\s+/y;
/** An SGR made only of resets: full reset or attribute/colour "off" codes (22–29, 39, 49, 59). */
const CLOSE_SGR_EXACT = /^\x1b\[(?:(?:0|2[2-9]|39|49|59)(?:;(?:0|2[2-9]|39|49|59))*)?m$/;

const glyphListCache = new LruCache<readonly string[]>(16);

function getSeparatorGlyphs(glyph: string): readonly string[] {
	const cached = glyphListCache.get(glyph);
	if (cached) return cached;
	// Always treat the classic pipe as a separator too (custom format text often uses it).
	const trimmed = glyph.trim();
	const glyphs =
		trimmed && trimmed !== "|"
			? trimmed.length > 1
				? [trimmed, "|"]
				: ["|", trimmed]
			: ["|"];
	glyphListCache.set(glyph, glyphs);
	return glyphs;
}

function matchGlyphAt(text: string, pos: number, glyphs: readonly string[]): number {
	for (const glyph of glyphs) {
		if (text.startsWith(glyph, pos)) return pos + glyph.length;
	}
	return -1;
}

function matchWsEnd(text: string, pos: number): number {
	WS_STICKY.lastIndex = pos;
	const match = WS_STICKY.exec(text);
	return match ? WS_STICKY.lastIndex : -1;
}

function matchSgr(text: string, pos: number): { end: number; isClose: boolean } | undefined {
	SGR_STICKY.lastIndex = pos;
	const match = SGR_STICKY.exec(text);
	if (!match) return undefined;
	return { end: SGR_STICKY.lastIndex, isClose: CLOSE_SGR_EXACT.test(match[0]) };
}

function matchSpacedGlyph(
	text: string,
	pos: number,
	glyphs: readonly string[],
	splitAdjacentBare: boolean,
): { end: number; wsEnd: number } | undefined {
	const wsEnd = matchWsEnd(text, pos);
	if (wsEnd === -1) return undefined;
	const afterGlyph = matchGlyphAt(text, wsEnd, glyphs);
	if (afterGlyph === -1) return { end: -1, wsEnd };
	const trailEnd = matchWsEnd(text, afterGlyph);
	if (trailEnd === -1) return { end: -1, wsEnd };
	if (splitAdjacentBare && trailEnd - afterGlyph >= 2) {
		const nextAfterGlyph = matchGlyphAt(text, trailEnd, glyphs);
		if (nextAfterGlyph !== -1 && matchWsEnd(text, nextAfterGlyph) !== -1) {
			return { end: trailEnd - 1, wsEnd };
		}
	}
	return { end: trailEnd, wsEnd };
}

type StripToken = { kind: "text" | "sep"; raw: string };

function scanSgrRun(text: string, start: number, wantClose: boolean): number {
	const len = text.length;
	let pos = start;
	while (pos < len && text.charCodeAt(pos) === 0x1b) {
		const sgr = matchSgr(text, pos);
		if (!sgr || sgr.isClose !== wantClose) break;
		pos = sgr.end;
	}
	return pos;
}

function scanEscapeToken(
	rendered: string,
	pos: number,
	glyphs: readonly string[],
): { token: StripToken; next: number } {
	const openEnd = scanSgrRun(rendered, pos, false);
	if (openEnd > pos) {
		const spaced = matchSpacedGlyph(rendered, openEnd, glyphs, false);
		if (spaced && spaced.end !== -1) {
			const closeEnd = scanSgrRun(rendered, spaced.end, true);
			if (closeEnd > spaced.end) {
				return {
					token: { kind: "sep", raw: rendered.slice(pos, closeEnd) },
					next: closeEnd,
				};
			}
		}
		return { token: { kind: "text", raw: rendered.slice(pos, openEnd) }, next: openEnd };
	}
	const sgr = matchSgr(rendered, pos);
	const next = sgr ? sgr.end : pos + 1;
	return { token: { kind: "text", raw: rendered.slice(pos, next) }, next };
}

function scanPlainEnd(rendered: string, start: number): number {
	const len = rendered.length;
	let next = start + 1;
	while (next < len) {
		const c = rendered.charCodeAt(next);
		if (c === 0x1b) break;
		if ((c <= 0x20 || c === 0xa0 || c >= 0x1680) && matchWsEnd(rendered, next) !== -1) break;
		next += 1;
	}
	return next;
}

/**
 * Single-pass linear O(N) tokenizer for bare and ANSI-wrapped separator units.
 *
 * ANSI only belongs to a separator unit as an open…close pair (e.g. `\x1b[2m › \x1b[22;39m`):
 * a literal ` | ` between two styled segments sits between the left segment's reset and
 * the right segment's opener, so removing either SGR would recolour a neighbouring segment.
 */
function tokenizeSeparators(rendered: string, glyphs: readonly string[]): StripToken[] {
	const tokens: StripToken[] = [];
	const len = rendered.length;
	let pos = 0;

	while (pos < len) {
		if (rendered.charCodeAt(pos) === 0x1b) {
			const scanned = scanEscapeToken(rendered, pos, glyphs);
			tokens.push(scanned.token);
			pos = scanned.next;
			continue;
		}

		const spaced = matchSpacedGlyph(rendered, pos, glyphs, true);
		if (spaced) {
			if (spaced.end !== -1) {
				tokens.push({ kind: "sep", raw: rendered.slice(pos, spaced.end) });
				pos = spaced.end;
			} else {
				tokens.push({ kind: "text", raw: rendered.slice(pos, spaced.wsEnd) });
				pos = spaced.wsEnd;
			}
			continue;
		}

		const next = scanPlainEnd(rendered, pos);
		tokens.push({ kind: "text", raw: rendered.slice(pos, next) });
		pos = next;
	}

	return tokens;
}

/**
 * Tidy a rendered format left/middle/right slice:
 * - collapse repeated separators (plain or simple ANSI-wrapped) into one
 * - strip leading/trailing separators
 * - strip leading/trailing whitespace
 * - drop slices that are only ANSI / whitespace after cleanup
 *
 * `separatorGlyph` is the active `$sep` glyph (e.g. `›`); `|` is always recognized.
 */
function isOuterTrimmable(token: StripToken): boolean {
	return token.kind === "sep" || (token.kind === "text" && token.raw.trim() === "");
}

export function stripOrphanSeparators(rendered: string, separatorGlyph = "|"): string {
	if (!rendered) return rendered;
	const tokens = tokenizeSeparators(rendered, getSeparatorGlyphs(separatorGlyph));

	let start = 0;
	while (start < tokens.length && isOuterTrimmable(tokens[start]!)) start += 1;
	let end = tokens.length;
	while (end > start && isOuterTrimmable(tokens[end - 1]!)) end -= 1;

	let result = "";
	let prevWasSep = false;
	for (let i = start; i < end; i++) {
		const token = tokens[i]!;
		if (token.kind === "sep") {
			if (prevWasSep) continue;
			prevWasSep = true;
		} else {
			prevWasSep = false;
		}
		result += token.raw;
	}

	// Strip leading / trailing plain whitespace left by empty groups.
	result = result.trim();
	// Pure ANSI (or empty) leftovers are not useful content.
	if (result.replace(ANSI_ONE_GLOBAL, "").trim() === "") return "";
	return result;
}
