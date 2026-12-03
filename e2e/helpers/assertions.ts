// Black-box E2E assertion helpers for ANSI hygiene, terminal width bounds,
// SGR balance, BiDi/control safety, color modes, identity caching, immutability, and mouse events.

import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";

const ANSI_SEQUENCE_RE =
	/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|[@-Z\\-_])/g;
// Matches any CSI sequence stopping at its first final byte (0x40..0x7E) so non-SGR CSI
// (e.g. \x1b[2Kmain) never bleeds into following visible text, while malformed SGR params
// containing intermediate/sign/dot bytes (e.g. \x1b[38;2;-1;0;0m or 1.5) still stop at 'm'.
const CSI_SEQUENCE_RE = /\x1b\[([0-? -/]*)([@-~])/g;
// Catches JS interpolation bugs (NaN, Infinity, undefined, null) inside any CSI sequence,
// including space/intermediate bytes and unterminated CSI, without false-positiving on
// visible text after a CSI final byte (e.g. \x1b[2KNaN, \x1b[6n + "ull").
const CSI_BAD_LITERAL_RE = /\x1b\[(?:[0-? -/]*[:-? -/])?(?:NaN|Infinity|undefined|null)/i;
// Catches JS scientific-notation floats (e.g. 1e-7, 1e+21) interpolated into CSI parameters.
const CSI_SCI_NOTATION_RE = /\x1b\[(?:[0-? -/]*[:-? -/])?\d+(?:\.\d+)?[eE][+-]?\d+[0-? -/]*m?/;
// Header-only extractors for Kitty/iTerm2 image protocols so opaque base64 bodies are never scanned.
const KITTY_HEADER_RE = /\x1b_G([^;\x07\x1b]*)(?:;[^\x07\x1b]*)?(?:\x07|\x1b\\)/g;
const ITERM2_HEADER_RE = /\x1b\]1337;File=([^:\x07\x1b]*)(?::[^\x07\x1b]*)?(?:\x07|\x1b\\)/g;
const KITTY_BAD_HEADER_VAL_RE = /(?:^|[,=])(?:NaN|Infinity|undefined|null)(?=[,=]|$)/i;
const ITERM2_BAD_NUMERIC_PARAM_RE = /(?:^|;)(?:size|width|height|inline)=(?:NaN|Infinity|undefined|null)(?=;|$)/i;
const BIDI_OVERRIDE_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const IMAGE_PROTOCOL_RE = /\x1b_G|\x1b\]1337;File=/;
const OSC_133_SRC = "\\x1b\\]133;[A-D](?:;[\\x20-\\x7e]*)?(?:\\x07|\\x1b\\\\)";
const KITTY_IMAGE_SRC = "\\x1b_G[\\x20-\\x7e]*\\x1b\\\\";
const ITERM2_IMAGE_SRC = "(?:\\x1b\\[\\d+A)?\\x1b\\]1337;File=[\\x20-\\x7e]*(?:\\x07|\\x1b\\\\)";
const VALID_SGR_SRC = "\\x1b\\[[0-9;:]*m";
const CURSOR_RESET_SRC = "\\x1b\\[0?m";
const C1_INTRODUCER_RE = /[\u0090\u0098\u009b-\u009f]/;
const HOSTILE_CTRL_STRING_RE = /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/;
const HOSTILE_CTRL_LINE_RE = /[\x00-\x08\x0a-\x1f\x7f\u0080-\u009f]/;

interface ParsedSgrEvent {
	readonly kind: "reset" | "code" | "truecolor" | "color256" | "underline-style" | "color-other";
	readonly code: number;
	readonly channels?: readonly [number, number, number];
	readonly index256?: number;
	readonly subCode?: number;
}

function toLines(input: string | readonly string[]): readonly string[] {
	return typeof input === "string" ? [input] : input;
}

function formatLabel(label: string | undefined, fallback: string): string {
	return label ? `[${label}] ` : `[${fallback}] `;
}

function assertByteChannel(raw: string | undefined, contextPrefix: string, fullSeq: string, kind: string): number {
	assert.ok(
		raw !== undefined && /^\d+$/.test(raw),
		`${contextPrefix}has invalid ${kind} parameter ${JSON.stringify(raw)} in ${JSON.stringify(fullSeq)}`,
	);
	const val = Number.parseInt(raw, 10);
	assert.ok(
		Number.isInteger(val) && val >= 0 && val <= 255,
		`${contextPrefix}has out-of-range ${kind} value ${val} in ${JSON.stringify(fullSeq)}`,
	);
	return val;
}

function parseSgrTokens(rawParams: string, fullSeq: string, contextPrefix: string): ParsedSgrEvent[] {
	assert.ok(
		!/NaN|Infinity|undefined|null|-/i.test(rawParams),
		`${contextPrefix}contains invalid SGR parameters ${JSON.stringify(fullSeq)}`,
	);
	assert.ok(
		/^[0-9;:]*$/.test(rawParams),
		`${contextPrefix}contains non-numeric SGR parameters ${JSON.stringify(fullSeq)}`,
	);

	const events: ParsedSgrEvent[] = [];
	const parts = rawParams === "" ? ["0"] : rawParams.split(";");

	for (let p = 0; p < parts.length; p += 1) {
		const token = parts[p]!;
		if (token.includes(":")) {
			const sub = token.split(":");
			assert.ok(
				/^\d+$/.test(sub[0] ?? ""),
				`${contextPrefix}has malformed colon SGR parameter ${JSON.stringify(token)} in ${JSON.stringify(fullSeq)}`,
			);
			const head = Number.parseInt(sub[0]!, 10);
			if (head === 38 || head === 48 || head === 58) {
				assert.ok(
					sub.length >= 2 && /^\d+$/.test(sub[1] ?? ""),
					`${contextPrefix}has malformed colon color mode in ${JSON.stringify(fullSeq)}`,
				);
				const mode = Number.parseInt(sub[1]!, 10);
				if (mode === 2) {
					let rRaw: string | undefined;
					let gRaw: string | undefined;
					let bRaw: string | undefined;
					if (sub.length === 5) {
						rRaw = sub[2];
						gRaw = sub[3];
						bRaw = sub[4];
					} else if (sub.length >= 6) {
						assert.ok(
							/^\d*$/.test(sub[2] ?? ""),
							`${contextPrefix}has malformed colorspace id in ${JSON.stringify(fullSeq)}`,
						);
						rRaw = sub[3];
						gRaw = sub[4];
						bRaw = sub[5];
						for (let extra = 6; extra < sub.length; extra += 1) {
							assert.ok(
								/^\d*$/.test(sub[extra] ?? ""),
								`${contextPrefix}has malformed trailing colon parameter in ${JSON.stringify(fullSeq)}`,
							);
						}
					} else {
						assert.fail(`${contextPrefix}has truncated colon truecolor sequence in ${JSON.stringify(fullSeq)}`);
					}
					const r = assertByteChannel(rRaw, contextPrefix, fullSeq, "truecolor channel");
					const g = assertByteChannel(gRaw, contextPrefix, fullSeq, "truecolor channel");
					const b = assertByteChannel(bRaw, contextPrefix, fullSeq, "truecolor channel");
					events.push({ kind: "truecolor", code: head, channels: [r, g, b] });
				} else if (mode === 5) {
					assert.equal(
						sub.length,
						3,
						`${contextPrefix}has malformed colon 256-color sequence in ${JSON.stringify(fullSeq)}`,
					);
					const idx = assertByteChannel(sub[2], contextPrefix, fullSeq, "256-color index");
					events.push({ kind: "color256", code: head, index256: idx });
				} else if (mode === 0 || mode === 1) {
					for (let s = 2; s < sub.length; s += 1) {
						assert.ok(
							/^\d*$/.test(sub[s] ?? ""),
							`${contextPrefix}has malformed colon color parameter in ${JSON.stringify(fullSeq)}`,
						);
					}
					events.push({ kind: "color-other", code: head });
				} else {
					assert.fail(
						`${contextPrefix}has unsupported colon extended color mode ${mode} in ${JSON.stringify(fullSeq)}`,
					);
				}
			} else if (head === 4) {
				assert.equal(
					sub.length,
					2,
					`${contextPrefix}has malformed underline sub-parameter in ${JSON.stringify(fullSeq)}`,
				);
				assert.ok(
					/^\d*$/.test(sub[1] ?? ""),
					`${contextPrefix}has malformed underline sub-parameter in ${JSON.stringify(fullSeq)}`,
				);
				const subCode = sub[1] === "" ? 1 : Number.parseInt(sub[1]!, 10);
				assert.ok(
					subCode >= 0 && subCode <= 5,
					`${contextPrefix}has unsupported underline sub-parameter ${subCode} in ${JSON.stringify(fullSeq)}`,
				);
				events.push({ kind: "underline-style", code: 4, subCode });
			} else {
				assert.fail(
					`${contextPrefix}has unsupported colon SGR parameter ${JSON.stringify(token)} in ${JSON.stringify(fullSeq)}`,
				);
			}
			continue;
		}

		const code = token === "" ? 0 : Number.parseInt(token, 10);
		if (code === 0) {
			events.push({ kind: "reset", code: 0 });
		} else if (code === 38 || code === 48 || code === 58) {
			const modeToken = parts[p + 1];
			assert.ok(
				modeToken !== undefined && /^\d+$/.test(modeToken),
				`${contextPrefix}has incomplete or malformed extended color parameter in ${JSON.stringify(fullSeq)}`,
			);
			const mode = Number.parseInt(modeToken, 10);
			if (mode === 2) {
				const r = assertByteChannel(parts[p + 2], contextPrefix, fullSeq, "truecolor channel");
				const g = assertByteChannel(parts[p + 3], contextPrefix, fullSeq, "truecolor channel");
				const b = assertByteChannel(parts[p + 4], contextPrefix, fullSeq, "truecolor channel");
				events.push({ kind: "truecolor", code, channels: [r, g, b] });
				p += 4;
			} else if (mode === 5) {
				const idx = assertByteChannel(parts[p + 2], contextPrefix, fullSeq, "256-color index");
				events.push({ kind: "color256", code, index256: idx });
				p += 2;
			} else if (mode === 0 || mode === 1) {
				events.push({ kind: "color-other", code });
				p += 1;
			} else {
				assert.fail(
					`${contextPrefix}has unsupported extended color mode ${mode} in ${JSON.stringify(fullSeq)}`,
				);
			}
		} else {
			events.push({ kind: "code", code });
		}
	}

	return events;
}

function collectSgrColorCounts(
	input: string | readonly string[],
	prefix: string,
): { truecolorCount: number; color256Count: number; indices256: number[] } {
	const lines = toLines(input);
	let truecolorCount = 0;
	let color256Count = 0;
	const indices256: number[] = [];

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		for (const match of line.matchAll(CSI_SEQUENCE_RE)) {
			if (match[2] !== "m") continue;
			const events = parseSgrTokens(match[1] ?? "", match[0], `${prefix}line ${i} `);
			for (const ev of events) {
				if (ev.kind === "truecolor") {
					truecolorCount += 1;
				} else if (ev.kind === "color256") {
					color256Count += 1;
					if (ev.index256 !== undefined) indices256.push(ev.index256);
				}
			}
		}
	}

	return { truecolorCount, color256Count, indices256 };
}

export function stripAnsi(text: string): string {
	return stripTerminalSequences(text).replace(ANSI_SEQUENCE_RE, "");
}

export function extractAnsiSequences(input: string | readonly string[]): string[] {
	const found: string[] = [];
	for (const line of toLines(input)) {
		const matches = line.match(ANSI_SEQUENCE_RE);
		if (matches) {
			for (const seq of matches) found.push(seq);
		}
	}
	return found;
}

export function countAnsiSequences(input: string | readonly string[]): number {
	return extractAnsiSequences(input).length;
}

export function assertLinesWithinWidth(
	lines: readonly string[],
	width: number,
	labelOrOpts?: string | { label?: string; skipImages?: boolean },
): void {
	const opts = typeof labelOrOpts === "string" ? { label: labelOrOpts } : (labelOrOpts ?? {});
	const prefix = formatLabel(opts.label, "assertLinesWithinWidth");
	assert.ok(Number.isFinite(width), `${prefix}width must be finite, got ${String(width)}`);
	const limit = Math.max(0, Math.floor(width));
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (opts.skipImages && IMAGE_PROTOCOL_RE.test(line)) continue;
		const actual = visibleWidth(line);
		assert.ok(
			actual <= limit,
			`${prefix}line ${i} visibleWidth ${actual} exceeds width ${limit}: ${JSON.stringify(line)}`,
		);
	}
}

export function assertNoNaNInAnsi(input: string | readonly string[], label?: string): void {
	const prefix = formatLabel(label, "assertNoNaNInAnsi");
	const lines = toLines(input);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const badLiteral = CSI_BAD_LITERAL_RE.exec(line);
		assert.equal(
			badLiteral,
			null,
			`${prefix}line ${i} contains NaN/Infinity/undefined/null inside CSI sequence ${JSON.stringify(badLiteral?.[0] ?? "")}: ${JSON.stringify(line)}`,
		);

		const sciNotation = CSI_SCI_NOTATION_RE.exec(line);
		assert.equal(
			sciNotation,
			null,
			`${prefix}line ${i} contains scientific-notation number inside CSI sequence ${JSON.stringify(sciNotation?.[0] ?? "")}: ${JSON.stringify(line)}`,
		);

		for (const match of line.matchAll(CSI_SEQUENCE_RE)) {
			if (match[2] !== "m") continue;
			parseSgrTokens(match[1] ?? "", match[0], `${prefix}line ${i} `);
		}

		// Inspect only non-base64 numeric/key=val headers for Kitty & iTerm2 image protocols;
		// never scan opaque base64 image payloads or OSC 8 hyperlink URIs.
		for (const match of line.matchAll(KITTY_HEADER_RE)) {
			const header = match[1] ?? "";
			assert.ok(
				!KITTY_BAD_HEADER_VAL_RE.test(header),
				`${prefix}line ${i} contains NaN/Infinity/undefined/null in Kitty graphics header ${JSON.stringify(header)}`,
			);
		}
		for (const match of line.matchAll(ITERM2_HEADER_RE)) {
			const header = match[1] ?? "";
			assert.ok(
				!ITERM2_BAD_NUMERIC_PARAM_RE.test(header),
				`${prefix}line ${i} contains NaN/Infinity/undefined/null in iTerm2 image header ${JSON.stringify(header)}`,
			);
		}
	}
}

export function assertNoBidiOverrides(input: string | readonly string[], label?: string): void {
	const prefix = formatLabel(label, "assertNoBidiOverrides");
	const lines = toLines(input);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const match = BIDI_OVERRIDE_RE.exec(line);
		assert.equal(
			match,
			null,
			`${prefix}line ${i} contains BiDi override U+${match ? match[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0") : ""}: ${JSON.stringify(line)}`,
		);
	}
}

export function assertNoHostileControls(
	input: string | readonly string[],
	opts?: { allowOsc133?: boolean; allowImages?: boolean; label?: string },
): void {
	const prefix = formatLabel(opts?.label, "assertNoHostileControls");
	const isArray = typeof input !== "string";
	const lines = toLines(input);
	const ctrlRe = isArray ? HOSTILE_CTRL_LINE_RE : HOSTILE_CTRL_STRING_RE;

	// Build a single-pass alternation and replace allowed sequences with a neutral space
	// separator so adjacent tokens cannot fuse across a stripped escape sequence.
	const allowedSources: string[] = [VALID_SGR_SRC];
	if (opts?.allowOsc133) {
		allowedSources.push(OSC_133_SRC);
	}
	if (opts?.allowImages) {
		allowedSources.push(KITTY_IMAGE_SRC, ITERM2_IMAGE_SRC);
	}
	const allowedRe = new RegExp(allowedSources.join("|"), "g");

	for (let i = 0; i < lines.length; i += 1) {
		const cleaned = lines[i]!.replace(allowedRe, " ");

		const escIdx = cleaned.indexOf("\x1b");
		assert.equal(
			escIdx,
			-1,
			`${prefix}line ${i} contains hostile escape sequence at offset ${escIdx}: ${JSON.stringify(lines[i])}`,
		);
		const ctrlMatch = ctrlRe.exec(cleaned);
		assert.equal(
			ctrlMatch,
			null,
			`${prefix}line ${i} contains hostile control char 0x${ctrlMatch ? ctrlMatch[0].codePointAt(0)?.toString(16).padStart(2, "0") : ""}: ${JSON.stringify(lines[i])}`,
		);
	}
}

export function assertSgrBalancedOrReset(line: string, label?: string): void {
	const prefix = formatLabel(label, "assertSgrBalancedOrReset");
	let fg = false;
	let bg = false;
	let boldDim = false;
	let italic = false;
	let underline = false;
	let blink = false;
	let inverse = false;
	let conceal = false;
	let strike = false;
	let overline = false;
	let underlineColor = false;

	for (const match of line.matchAll(CSI_SEQUENCE_RE)) {
		if (match[2] !== "m") continue;
		const events = parseSgrTokens(match[1] ?? "", match[0], prefix);
		for (const ev of events) {
			if (ev.kind === "reset") {
				fg = false;
				bg = false;
				boldDim = false;
				italic = false;
				underline = false;
				blink = false;
				inverse = false;
				conceal = false;
				strike = false;
				overline = false;
				underlineColor = false;
			} else if (ev.kind === "truecolor" || ev.kind === "color256" || ev.kind === "color-other") {
				if (ev.code === 38) fg = true;
				else if (ev.code === 48) bg = true;
				else if (ev.code === 58) underlineColor = true;
			} else if (ev.kind === "underline-style") {
				underline = (ev.subCode ?? 1) !== 0;
			} else {
				const code = ev.code;
				if (code === 1 || code === 2) {
					boldDim = true;
				} else if (code === 22) {
					boldDim = false;
				} else if (code === 3) {
					italic = true;
				} else if (code === 23) {
					italic = false;
				} else if (code === 4 || code === 21) {
					underline = true;
				} else if (code === 24) {
					underline = false;
				} else if (code === 5 || code === 6) {
					blink = true;
				} else if (code === 25) {
					blink = false;
				} else if (code === 7) {
					inverse = true;
				} else if (code === 27) {
					inverse = false;
				} else if (code === 8) {
					conceal = true;
				} else if (code === 28) {
					conceal = false;
				} else if (code === 9) {
					strike = true;
				} else if (code === 29) {
					strike = false;
				} else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
					fg = true;
				} else if (code === 39) {
					fg = false;
				} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
					bg = true;
				} else if (code === 49) {
					bg = false;
				} else if (code === 53) {
					overline = true;
				} else if (code === 55) {
					overline = false;
				} else if (code === 59) {
					underlineColor = false;
				}
			}
		}
	}

	const open: string[] = [];
	if (fg) open.push("fg");
	if (bg) open.push("bg");
	if (boldDim) open.push("bold/dim");
	if (italic) open.push("italic");
	if (underline) open.push("underline");
	if (blink) open.push("blink");
	if (inverse) open.push("inverse");
	if (conceal) open.push("conceal");
	if (strike) open.push("strikethrough");
	if (overline) open.push("overline");
	if (underlineColor) open.push("underline-color");

	assert.equal(
		open.length,
		0,
		`${prefix}unclosed SGR attribute(s) [${open.join(", ")}] at end of line: ${JSON.stringify(line)}`,
	);
}

export function assertZeroAnsi(
	input: string | readonly string[],
	opts?: { allowCursorReset?: boolean; allowOsc133?: boolean; label?: string },
): void {
	const prefix = formatLabel(opts?.label, "assertZeroAnsi");
	const lines = toLines(input);
	const allowedSources: string[] = [];
	if (opts?.allowOsc133) {
		allowedSources.push(OSC_133_SRC);
	}
	if (opts?.allowCursorReset) {
		allowedSources.push(CURSOR_RESET_SRC);
	}
	const allowedRe = allowedSources.length > 0 ? new RegExp(allowedSources.join("|"), "g") : null;

	for (let i = 0; i < lines.length; i += 1) {
		const cleaned = allowedRe ? lines[i]!.replace(allowedRe, " ") : lines[i]!;
		const seqs = extractAnsiSequences(cleaned);
		assert.equal(
			seqs.length,
			0,
			`${prefix}line ${i} expected zero ANSI sequences, found ${JSON.stringify(seqs)} in ${JSON.stringify(lines[i])}`,
		);
		assert.equal(
			cleaned.includes("\x1b"),
			false,
			`${prefix}line ${i} contains raw ESC byte: ${JSON.stringify(lines[i])}`,
		);
		const c1Match = C1_INTRODUCER_RE.exec(cleaned);
		assert.equal(
			c1Match,
			null,
			`${prefix}line ${i} contains 8-bit C1 control sequence introducer U+${c1Match ? c1Match[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0") : ""}: ${JSON.stringify(lines[i])}`,
		);
	}
}

export function assertTruecolorOnly(input: string | readonly string[], label?: string): void {
	const prefix = formatLabel(label, "assertTruecolorOnly");
	assertNoNaNInAnsi(input, label ?? "assertTruecolorOnly");
	const stats = collectSgrColorCounts(input, prefix);
	assert.ok(
		stats.truecolorCount > 0,
		`${prefix}expected at least one 24-bit truecolor SGR sequence (38;2;... / 48;2;...)`,
	);
	assert.equal(
		stats.color256Count,
		0,
		`${prefix}unexpected 256-color SGR sequence (38;5;... / 48;5;...) in truecolor output`,
	);
}

export function assert256ColorOnly(input: string | readonly string[], label?: string): void {
	const prefix = formatLabel(label, "assert256ColorOnly");
	assertNoNaNInAnsi(input, label ?? "assert256ColorOnly");
	const stats = collectSgrColorCounts(input, prefix);
	assert.ok(
		stats.color256Count > 0,
		`${prefix}expected at least one 256-color SGR sequence (38;5;... / 48;5;...)`,
	);
	assert.equal(
		stats.truecolorCount,
		0,
		`${prefix}unexpected 24-bit truecolor sequence (38;2;... / 48;2;...) in 256color output`,
	);
	for (const idx of stats.indices256) {
		assert.ok(idx >= 0 && idx <= 255, `${prefix}256-color index out of range [0..255]: ${idx}`);
	}
}

export function assertIdentityCachedRender(
	component: Pick<Component, "render">,
	width: number,
	label?: string,
): readonly string[] {
	const prefix = formatLabel(label, "assertIdentityCachedRender");
	const first = component.render(width);
	const second = component.render(width);
	assert.strictEqual(
		second,
		first,
		`${prefix}expected consecutive render(${width}) calls to return identical cached array reference`,
	);
	return first;
}

export function assertNonMutatingRender(
	component: Pick<Component, "render">,
	width: number,
	secondWidth?: number,
	label?: string,
): readonly string[] {
	const prefix = formatLabel(label, "assertNonMutatingRender");
	const first = component.render(width);
	const snapshot = [...first];
	if (!Object.isFrozen(first)) {
		Object.freeze(first);
	}
	component.render(width);
	assert.deepStrictEqual(
		[...first],
		snapshot,
		`${prefix}subsequent render(${width}) mutated previously returned array`,
	);
	if (secondWidth !== undefined) {
		component.render(secondWidth);
		assert.deepStrictEqual(
			[...first],
			snapshot,
			`${prefix}subsequent render(${secondWidth}) mutated previously returned array`,
		);
	}
	return first;
}

export function makeMouseEvent(partial: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
	const x = partial.x ?? 0;
	const y = partial.y ?? 0;
	return {
		type: partial.type ?? "click",
		button: partial.button ?? "left",
		x,
		y,
		screenX: partial.screenX ?? x,
		screenY: partial.screenY ?? y,
		width: partial.width ?? 80,
		height: partial.height ?? 24,
		shift: partial.shift ?? false,
		alt: partial.alt ?? false,
		ctrl: partial.ctrl ?? false,
		...(partial.wheelDelta !== undefined ? { wheelDelta: partial.wheelDelta } : {}),
		...(partial.clickCount !== undefined ? { clickCount: partial.clickCount } : {}),
	};
}
