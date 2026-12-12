// CommonMark allows at most three spaces before a fence. Changelog list items
// strip their own indentation before passing a line to these helpers.
const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*\r?$/;

export function matchFenceOpen(line: string): string | undefined {
	const match = FENCE_OPEN.exec(line);
	if (!match) return undefined;
	const marker = match[1]!;
	// CommonMark §4.5: backtick fence info strings cannot contain backticks
	// (inline spans like ```code``` on a single line do not open a fenced block).
	if (marker[0] === "`" && line.indexOf("`", match.index + match[0].length) !== -1) {
		return undefined;
	}
	return marker;
}

export function closesFence(line: string, fence: string): boolean {
	const match = FENCE_CLOSE.exec(line);
	return !!match && match[1]![0] === fence[0] && match[1]!.length >= fence.length;
}
