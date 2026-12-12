import { stripVTControlCharacters } from "node:util";

/**
 * Temporary `borderColor` marker used while rendering the base editor: Pi's
 * Editor draws its top/bottom rules through `borderColor`, so marked lines are
 * exactly the borders and everything after the last one is the autocomplete
 * list. Marked lines are replaced by Zentui's frame and never reach the terminal.
 */
export const BORDER_MARK = "\u0000zentui-border\u0000";

/**
 * Invisible tag on the model/provider line Zentui renders. Only tagged lines are
 * ever treated as stale Zentui chrome — user text is never inspected.
 */
export const META_MARK = "\x1b[28m\x1b[28m";

let borderMarkCalls = 0;
/** Module-level stable marker function so wrapped caching editors keyed on `borderColor` hit cache. */
function markBorder(text: string): string {
	borderMarkCalls += 1;
	return `${BORDER_MARK}${text}`;
}

type BorderColorHost = { borderColor?: (text: string) => string; invalidate?: () => void };

type MarkedBorderPrevious = {
	rawLines: readonly string[];
	lines: readonly string[];
	borders: readonly number[];
};

function extractMarkedBorders(lines: readonly string[]): {
	lines: readonly string[];
	borders: number[];
} {
	const borders: number[] = [];
	for (let index = 0; index < lines.length; index++) {
		if (lines[index]!.includes(BORDER_MARK)) borders.push(index);
	}
	if (borders.length > 0) {
		return { lines: lines.map((line) => line.replaceAll(BORDER_MARK, "")), borders };
	}
	return { lines, borders };
}

function markHostBorders(host: BorderColorHost): BorderColorHost["borderColor"] {
	try {
		const original = host.borderColor;
		if (typeof original !== "function") return undefined;
		host.borderColor = markBorder;
		return original;
	} catch {
		// Third-party editors can expose a read-only color. Render without markers.
		return undefined;
	}
}

function mayHaveCachedBorders(lines: readonly string[]): boolean {
	return lines.length >= 2 && !lines.some(isZentuiMetaLine) && isHorizontalBorder(lines[0] ?? "");
}

/** Render `host` with marked borders; returns the raw/stripped lines and the border indexes found. */
export function renderWithMarkedBorders(
	host: BorderColorHost,
	render: () => readonly string[],
	previous?: MarkedBorderPrevious,
	allowInvalidateRetry = false,
	retriedUnmarkedRaw?: readonly string[],
): {
	rawLines: readonly string[];
	lines: readonly string[];
	borders: readonly number[];
	retriedUnmarkedRaw: readonly string[] | undefined;
} {
	const original = markHostBorders(host);
	if (!original) {
		const rawLines = render();
		return { rawLines, lines: rawLines, borders: [], retriedUnmarkedRaw };
	}
	let rawLines: readonly string[];
	const callsBefore = borderMarkCalls;
	let nextRetriedRaw = retriedUnmarkedRaw;
	try {
		rawLines = render();
		if (previous && rawLines === previous.rawLines) {
			return {
				rawLines,
				lines: previous.lines,
				borders: previous.borders,
				retriedUnmarkedRaw,
			};
		}
		const firstPass = extractMarkedBorders(rawLines);
		if (
			firstPass.borders.length === 0 &&
			borderMarkCalls === callsBefore &&
			allowInvalidateRetry &&
			rawLines !== retriedUnmarkedRaw &&
			mayHaveCachedBorders(rawLines) &&
			typeof host.invalidate === "function"
		) {
			// A wrapped caching editor may have cached unmarked borders before wrapping;
			// invalidate once while `markBorder` is installed so its real borders are discovered.
			host.invalidate();
			rawLines = render();
			const retryPass = extractMarkedBorders(rawLines);
			nextRetriedRaw = retryPass.borders.length === 0 ? rawLines : undefined;
			return {
				rawLines,
				lines: retryPass.lines,
				borders: retryPass.borders,
				retriedUnmarkedRaw: nextRetriedRaw,
			};
		}
		return {
			rawLines,
			lines: firstPass.lines,
			borders: firstPass.borders,
			retriedUnmarkedRaw: firstPass.borders.length > 0 ? undefined : nextRetriedRaw,
		};
	} finally {
		host.borderColor = original;
	}
}

export function plainRenderedText(line: string): string {
	return line.includes("\x1b") ? stripVTControlCharacters(line) : line;
}

export function isHorizontalBorder(line: string): boolean {
	const plain = plainRenderedText(line).trim();
	return plain.length > 0 && /^(?:─+|─+ [↑↓] \d+ more ─*)$/.test(plain);
}

export function isZentuiMetaLine(line: string): boolean {
	return line.includes(META_MARK);
}
