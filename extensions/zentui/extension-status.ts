import { stripVTControlCharacters } from "node:util";
import { getColorMode } from "../shared/color";
import type {
	ExtensionStatusColorMode,
	ExtensionStatusPlacement,
	PolishedTuiConfig,
} from "./config";
import { getExtensionStatusColorMode, getExtensionStatusPlacement } from "./config";

export type ExtensionStatusSegment = {
	key: string;
	text: string;
	placement: ExtensionStatusPlacement;
	colorMode: ExtensionStatusColorMode;
};

export type ExtensionStatusSegmentsByPlacement = {
	left: ExtensionStatusSegment[];
	middle: ExtensionStatusSegment[];
	right: ExtensionStatusSegment[];
};

function compareKeys(a: ExtensionStatusSegment, b: ExtensionStatusSegment): number {
	return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const UNSAFE_DISPLAY_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching full SGR reset sequences
const RESET_SGR_PATTERN = /^\x1b\[0*m$/;

/**
 * Make an externally sourced string (cwd, branch, tag, runtime/package version,
 * user@host) safe for a single footer line: strips ANSI/OSC sequences, C0/C1
 * control characters and bidi overrides so repository content cannot inject
 * terminal escapes or reorder the status line.
 */
export function sanitizeDisplayText(value: string): string {
	return stripVTControlCharacters(value).replace(UNSAFE_DISPLAY_CHARS, "");
}

function normalizeStatusWhitespace(value: string): string {
	return value
		.replace(/[\r\n\t\f\v]+/g, " ")
		.replace(UNSAFE_DISPLAY_CHARS, "")
		.replace(/\s+/g, " ")
		.trim();
}

export function sanitizeExtensionStatusText(value: string): string {
	return normalizeStatusWhitespace(stripVTControlCharacters(value));
}

function isResetSgr(sequence: string): boolean {
	return RESET_SGR_PATTERN.test(sequence);
}

function consumeCsi(value: string, start: number): { end: number; safeSgr?: string } {
	let pos = start + 2;
	let allSgrParams = true;
	while (pos < value.length) {
		const code = value.charCodeAt(pos);
		if (code >= 0x30 && code <= 0x3f) {
			if (code > 0x3b) allSgrParams = false;
			pos += 1;
			continue;
		}
		break;
	}
	let hasIntermediates = false;
	while (pos < value.length) {
		const code = value.charCodeAt(pos);
		if (code >= 0x20 && code <= 0x2f) {
			hasIntermediates = true;
			pos += 1;
			continue;
		}
		break;
	}
	if (pos < value.length) {
		const finalCode = value.charCodeAt(pos);
		if (finalCode >= 0x40 && finalCode <= 0x7e) {
			const end = pos + 1;
			if (allSgrParams && !hasIntermediates && finalCode === 0x6d) {
				return { end, safeSgr: value.slice(start, end) };
			}
			return { end };
		}
	}
	return { end: pos };
}

function consumeStringSequence(value: string, start: number, allowBel: boolean): number {
	let pos = start + 2;
	while (pos < value.length) {
		const code = value.charCodeAt(pos);
		if (allowBel && code === 0x07) return pos + 1;
		if (code === 0x9c) return pos + 1;
		if (code === 0x1b && pos + 1 < value.length && value.charCodeAt(pos + 1) === 0x5c) {
			return pos + 2;
		}
		pos += 1;
	}
	return value.length;
}

function consumeEscapeSequence(value: string, start: number): { end: number; safeSgr?: string } {
	if (start + 1 >= value.length) return { end: start + 1 };
	const next = value.charCodeAt(start + 1);
	if (next === 0x5b) return consumeCsi(value, start);
	if (next === 0x5d) return { end: consumeStringSequence(value, start, true) };
	if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
		return { end: consumeStringSequence(value, start, false) };
	}
	if (next >= 0x20 && next <= 0x2f) {
		let pos = start + 2;
		while (pos < value.length) {
			const code = value.charCodeAt(pos);
			if (code >= 0x20 && code <= 0x2f) {
				pos += 1;
				continue;
			}
			if (code >= 0x30 && code <= 0x7e) return { end: pos + 1 };
			return { end: pos };
		}
		return { end: pos };
	}
	if (next >= 0x30 && next <= 0x7e) return { end: start + 2 };
	return { end: start + 1 };
}

function cleanTextChunk(chunk: string): string {
	return stripVTControlCharacters(chunk)
		.replace(/[\r\n\t\f\v]+/g, " ")
		.replace(UNSAFE_DISPLAY_CHARS, "")
		.replace(/\s+/g, " ");
}

function sanitizeExtensionStatusOriginalText(value: string): string {
	if (getColorMode() === "none" || !value.includes("\x1b")) {
		return sanitizeExtensionStatusText(value);
	}

	const out: string[] = [];
	const pendingSgr: string[] = [];
	let hasVisible = false;
	let pendingSpace = false;
	let hasSgr = false;
	let lastEmittedSgr: string | undefined;

	const emitSgr = (seq: string) => {
		out.push(seq);
		hasSgr = true;
		lastEmittedSgr = seq;
	};

	const pushText = (rawChunk: string) => {
		if (!rawChunk) return;
		const cleaned = cleanTextChunk(rawChunk);
		if (!cleaned) return;
		if (cleaned === " ") {
			if (hasVisible) pendingSpace = true;
			return;
		}
		const leadingSpace = cleaned.startsWith(" ");
		const trailingSpace = cleaned.endsWith(" ");
		const core = cleaned.trim();
		if (hasVisible && (pendingSpace || leadingSpace)) out.push(" ");
		for (const seq of pendingSgr) emitSgr(seq);
		pendingSgr.length = 0;
		out.push(core);
		hasVisible = true;
		pendingSpace = trailingSpace;
	};

	const pushSgr = (seq: string) => {
		if (isResetSgr(seq)) {
			pendingSgr.length = 0;
			if (hasVisible && hasSgr && (!lastEmittedSgr || !isResetSgr(lastEmittedSgr))) {
				emitSgr(seq);
			}
			return;
		}
		if (!hasVisible || pendingSpace) {
			pendingSgr.push(seq);
		} else {
			emitSgr(seq);
		}
	};

	let pos = 0;
	while (pos < value.length) {
		const escIndex = value.indexOf("\x1b", pos);
		if (escIndex === -1) {
			pushText(value.slice(pos));
			break;
		}
		if (escIndex > pos) pushText(value.slice(pos, escIndex));
		const { end, safeSgr } = consumeEscapeSequence(value, escIndex);
		if (safeSgr) pushSgr(safeSgr);
		pos = end;
	}

	if (!hasVisible) return "";
	if (hasSgr && (!lastEmittedSgr || !isResetSgr(lastEmittedSgr))) {
		out.push("\x1b[0m");
	}
	return out.join("");
}

export function collectExtensionStatusSegments(
	statuses: ReadonlyMap<string, string>,
	config: PolishedTuiConfig,
): ExtensionStatusSegmentsByPlacement {
	const segments: ExtensionStatusSegmentsByPlacement = {
		left: [],
		middle: [],
		right: [],
	};
	const allowOriginalSgr = getColorMode() !== "none";

	for (const [key, value] of statuses.entries()) {
		const placement = getExtensionStatusPlacement(config, key);
		if (placement === "off") continue;

		const colorMode = getExtensionStatusColorMode(config, key);
		const text =
			colorMode === "original" && allowOriginalSgr
				? sanitizeExtensionStatusOriginalText(value)
				: sanitizeExtensionStatusText(value);
		if (!text) continue;

		segments[placement].push({ key, text, placement, colorMode });
	}

	segments.left.sort(compareKeys);
	segments.middle.sort(compareKeys);
	segments.right.sort(compareKeys);
	return segments;
}
