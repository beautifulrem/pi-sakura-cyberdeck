import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getColorMode } from "../shared/color";
import { normalizeWidth } from "../shared/tui-context";
import {
	BORDER_MARK,
	META_MARK,
	isHorizontalBorder,
	isZentuiMetaLine,
	plainRenderedText,
} from "./editor-borders";
import type { PolishedTuiConfig } from "./config";
import { renderSakuraGradient, SAKURA_MACARON_GRADIENT } from "./gradient";
import {
	EDITOR_ACCENT_FALLBACK,
	EDITOR_BORDER_FALLBACK,
	renderStyleForSourceOrFallback,
	safeThemeFg,
} from "./style";

export type EditorMeta = {
	modelLabel: string;
	providerLabel: string;
};

export type EditorRender = {
	lines: string[];
	rows: ({ y: number; x: number } | undefined)[];
	baseWidth: number;
	baseHeight: number;
};

type EditorChrome = {
	prompt: string;
	promptWidth: number;
	rail: string;
	railWidth: number;
};

export function plainEditorRender(lines: readonly string[], width: number): EditorRender {
	const safeWidth = normalizeWidth(width);
	if (safeWidth <= 0) {
		return { lines: [], rows: [], baseWidth: 0, baseHeight: 0 };
	}
	const unmarked = lines.some((line) => line.includes(BORDER_MARK))
		? lines.map((line) => line.replaceAll(BORDER_MARK, ""))
		: lines;
	return {
		lines: clampRenderedLines(unmarked, safeWidth),
		rows: unmarked.map((_, y) => ({ y, x: 0 })),
		baseWidth: safeWidth,
		baseHeight: unmarked.length,
	};
}

type PolishedFrameOptions = {
	width: number;
	baseRendered: readonly string[];
	/** Indexes of the base editor's own border lines (see `renderWithMarkedBorders`). */
	borderIndexes: readonly number[];
	isShowingAutocomplete: boolean;
	uiTheme: Theme;
	config: PolishedTuiConfig;
	modelMeta: EditorMeta;
	thinkingLevel: string | undefined;
	rightStatus?: string;
	/** Pi is in bash mode (see `isBashModeText`). */
	bashMode: boolean;
	/** Precomputed editor chrome widths from the caller (avoids duplicate work per render). */
	chrome: EditorChrome;
};

function clampRenderedLines(lines: readonly string[], width: number): string[] {
	const maxWidth = normalizeWidth(width);
	return lines.map((line) => truncateToWidth(line, maxWidth, ""));
}

function fillLine(content: string, width: number): string {
	const safeWidth = normalizeWidth(width);
	if (safeWidth <= 0) return "";
	const widthNow = visibleWidth(content);
	if (widthNow === safeWidth) return content;
	if (widthNow < safeWidth) return `${content}${" ".repeat(safeWidth - widthNow)}`;
	const truncated = truncateToWidth(content, safeWidth, "");
	const pad = safeWidth - visibleWidth(truncated);
	return pad > 0 ? `${truncated}${" ".repeat(pad)}` : truncated;
}

/**
 * Pi 1.5.2's own bash-mode condition (interactive-mode `onChange`), mirrored exactly: the
 * first non-blank character is `!`, which also covers `!!` (run without adding to context).
 * Pi shows it by painting the editor border with `theme.getBashModeBorderColor()`; the frame
 * replaces that border, so it has to show the cue itself.
 */
export function isBashModeText(text: string): boolean {
	return text.trimStart().startsWith("!");
}

/**
 * Text in the theme's `bashMode` colour (what `getBashModeBorderColor` paints), through the
 * package colour mode. `undefined` when the theme has no such token (older hosts), so callers
 * keep their normal colour instead of dropping to an uncoloured frame.
 */
function paintBashMode(uiTheme: Theme, text: string): string | undefined {
	if (getColorMode() === "none") return text;
	try {
		return uiTheme.fg("bashMode", text);
	} catch {
		return undefined;
	}
}

function renderEditorFrameBorder(
	text: string,
	config: PolishedTuiConfig,
	uiTheme: Theme,
	colorSource: PolishedTuiConfig["colorSources"]["editor"],
	bashMode = false,
): string {
	const bash = bashMode ? paintBashMode(uiTheme, text) : undefined;
	if (bash !== undefined) return bash;
	if (config.colors.editorBorder === SAKURA_MACARON_GRADIENT) {
		return renderSakuraGradient(text);
	}
	return renderStyleForSourceOrFallback(
		uiTheme,
		colorSource,
		config.colors.editorBorder,
		EDITOR_BORDER_FALLBACK,
		text,
	);
}

/**
 * Pi's editor writes "↑ N more" / "↓ N more" into a border when lines are scrolled out of view
 * (pi-tui `createScrollBorder`). Read it from a *marked* border only, so user text that merely
 * looks like an indicator is never taken for one.
 */
function scrollIndicator(line: string | undefined): string | undefined {
	const match = /([↑↓]) (\d+) more/.exec(plainRenderedText(line ?? ""));
	return match ? `${match[1]} ${match[2]} more` : undefined;
}

/** Full-width frame rule, centring the scroll indicator like Pi does; a plain rule if it cannot fit. */
function frameRule(width: number, indicator: string | undefined): string {
	const safeWidth = normalizeWidth(width);
	const label = indicator ? ` ${indicator} ` : "";
	const labelWidth = visibleWidth(label);
	if (!label || labelWidth + 2 > safeWidth) return "─".repeat(safeWidth);
	const left = Math.floor((safeWidth - labelWidth) / 2);
	return `${"─".repeat(left)}${label}${"─".repeat(safeWidth - left - labelWidth)}`;
}

export function editorThinkingStyle(config: PolishedTuiConfig, level: string): string | undefined {
	switch (level.toLowerCase()) {
		case "minimal":
			return config.colors.editorThinkingMinimal ?? config.colors.editorThinking;
		case "low":
			return config.colors.editorThinkingLow ?? config.colors.editorThinking;
		case "medium":
			return config.colors.editorThinkingMedium ?? config.colors.editorThinking;
		case "high":
			return config.colors.editorThinkingHigh ?? config.colors.editorThinking;
		case "xhigh":
			return config.colors.editorThinkingXhigh ?? config.colors.editorThinking;
		case "max":
			return (
				config.colors.editorThinkingMax ?? config.colors.editorThinkingXhigh ?? config.colors.editorThinking
			);
		default:
			return config.colors.editorThinking;
	}
}

function appendReset(styled: string, reset: string): string {
	if (!reset || !styled || styled.endsWith("\x1b[0m")) return styled;
	return `${styled}${reset}`;
}

function copyFriendlyPrompt(config: PolishedTuiConfig, uiTheme: Theme, reset: string): string {
	const promptIcon = config.icons.editorPrompt;
	if (!promptIcon) return "";
	const styled = renderStyleForSourceOrFallback(
		uiTheme,
		config.colorSources.editor,
		config.colors.editorPrompt ?? config.colors.editorAccent,
		EDITOR_ACCENT_FALLBACK,
		promptIcon,
	);
	return `${appendReset(styled, reset)} `;
}

export function getEditorChromeWidths(
	config: PolishedTuiConfig,
	uiTheme: Theme,
	reset: string,
	bashMode = false,
): EditorChrome {
	if (config.features.copyFriendly) {
		const prompt = copyFriendlyPrompt(config, uiTheme, reset);
		const promptWidth = visibleWidth(prompt);
		return { prompt, promptWidth, rail: "", railWidth: promptWidth };
	}
	// Same glyph in bash mode, so the rail width (and mouse mapping) never changes.
	const styledRail =
		(bashMode ? paintBashMode(uiTheme, config.icons.rail) : undefined) ??
		renderStyleForSourceOrFallback(
			uiTheme,
			config.colorSources.editor,
			config.colors.editorAccent,
			EDITOR_ACCENT_FALLBACK,
			config.icons.rail,
		);
	const rail = `${appendReset(styledRail, reset)} `;
	return { prompt: "", promptWidth: 0, rail, railWidth: visibleWidth(rail) };
}

function composeMetadataLine(left: string, right: string | undefined, width: number): string {
	if (!right) return left;
	const maxWidth = normalizeWidth(width);
	const rightWidth = visibleWidth(right);
	if (rightWidth >= maxWidth) return truncateToWidth(right, maxWidth, "");

	const leftWidth = Math.max(0, maxWidth - rightWidth - 1);
	const leftText = truncateToWidth(left, leftWidth, "");
	const gap = " ".repeat(Math.max(1, maxWidth - visibleWidth(leftText) - rightWidth));
	return `${leftText}${gap}${right}`;
}

/**
 * A wrapped base editor may itself render a Zentui frame (another extension
 * wrapping our editor). Drop only lines Zentui tagged, plus the blank spacer
 * lines directly around them.
 */
function removeZentuiMetaLines(lines: readonly string[]): {
	lines: readonly string[];
	indexes: number[];
} {
	if (!lines.some(isZentuiMetaLine)) return { lines, indexes: lines.map((_, i) => i) };
	const result: string[] = [];
	const indexes: number[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (isZentuiMetaLine(line)) continue;
		const blank = !plainRenderedText(line).trim();
		const nearMeta = isZentuiMetaLine(lines[index - 1] ?? "") || isZentuiMetaLine(lines[index + 1] ?? "");
		if (blank && nearMeta) continue;
		result.push(line);
		indexes.push(index);
	}
	// The stale frame also leaves its leading spacer line behind.
	if (result.length > 0 && !plainRenderedText(result[0] ?? "").trim()) {
		result.shift();
		indexes.shift();
	}
	return { lines: result, indexes };
}

/** Only infer unmarked borders for a previously tagged Sakura frame. Plain
 * horizontal rules inside a borderless editor can be real user content. */
function previousFrameBottom(lines: readonly string[], autocomplete: boolean): number | undefined {
	if (!lines.some(isZentuiMetaLine) || !isHorizontalBorder(lines[0] ?? "")) return undefined;
	for (let index = lines.length - 1; index >= 1; index--) {
		if (isHorizontalBorder(lines[index]!)) return index;
		if (!autocomplete) break;
	}
	return undefined;
}

function splitEditorRender(
	lines: readonly string[],
	borderIndexes: readonly number[],
	isShowingAutocomplete: boolean,
) {
	const marked = borderIndexes.length >= 2;
	const bottom = marked ? borderIndexes.at(-1) : previousFrameBottom(lines, isShowingAutocomplete);
	if (bottom === undefined) {
		return { body: lines, autocomplete: [], bodyStart: 0, autocompleteStart: lines.length };
	}
	const bodyStart = marked ? borderIndexes[0]! + 1 : 1;
	return {
		body: lines.slice(bodyStart, bottom),
		autocomplete: lines.slice(bottom + 1),
		bodyStart,
		autocompleteStart: bottom + 1,
	};
}

export function renderPolishedFrame({
	width,
	baseRendered,
	borderIndexes,
	isShowingAutocomplete,
	uiTheme,
	config,
	modelMeta,
	thinkingLevel,
	rightStatus,
	bashMode,
	chrome,
}: PolishedFrameOptions): EditorRender {
	const safeWidth = normalizeWidth(width);
	if (safeWidth <= 2) return plainEditorRender(baseRendered, safeWidth);

	const colorSource = config.colorSources.editor;
	const { prompt, promptWidth, rail, railWidth } = chrome;
	const innerWidth = Math.max(0, safeWidth - railWidth);

	const split = splitEditorRender(baseRendered, borderIndexes, isShowingAutocomplete);
	const cleaned = removeZentuiMetaLines(split.body);
	const editorLines = cleaned.lines;
	const autocompleteLines = split.autocomplete;
	const fittedAutocomplete =
		autocompleteLines.length > 0 ? clampRenderedLines(autocompleteLines, safeWidth) : [];

	const model = renderStyleForSourceOrFallback(
		uiTheme,
		colorSource,
		config.colors.editorModel,
		EDITOR_ACCENT_FALLBACK,
		modelMeta.modelLabel,
	);
	const provider = renderStyleForSourceOrFallback(
		uiTheme,
		colorSource,
		config.colors.editorProvider,
		"text",
		modelMeta.providerLabel,
	);
	const renderedModelMeta = [model, provider].filter(Boolean).join(safeThemeFg(uiTheme, "borderMuted", "  "));
	const metaParts = [renderedModelMeta];
	if (thinkingLevel && thinkingLevel !== "off") {
		metaParts.push(
			renderStyleForSourceOrFallback(
				uiTheme,
				colorSource,
				editorThinkingStyle(config, thinkingLevel),
				"muted",
				thinkingLevel,
			),
		);
	}
	const meta = `${META_MARK}${metaParts.filter(Boolean).join(safeThemeFg(uiTheme, "border", "  "))}`;

	// The frame replaces Pi's own borders, so carry over their hidden-line counts.
	const marked = borderIndexes.length >= 2;
	const topIndicator = marked ? scrollIndicator(baseRendered[borderIndexes[0]!]) : undefined;
	const bottomIndicator = marked ? scrollIndicator(baseRendered[borderIndexes.at(-1)!]) : undefined;
	const top = renderEditorFrameBorder(
		frameRule(safeWidth, topIndicator),
		config,
		uiTheme,
		colorSource,
		bashMode,
	);
	const bottom = renderEditorFrameBorder(
		frameRule(safeWidth, bottomIndicator),
		config,
		uiTheme,
		colorSource,
		bashMode,
	);

	let renderedLines: string[];
	if (config.features.copyFriendly) {
		const fittedPrompt = promptWidth > safeWidth ? truncateToWidth(prompt, safeWidth, "") : prompt;
		const fittedContinuation = " ".repeat(Math.min(promptWidth, safeWidth));
		const copyFriendlyMeta = composeMetadataLine(meta, rightStatus, Math.max(0, safeWidth - 1));
		renderedLines = [
			top,
			"",
			...editorLines.map(
				(line, index) => `${index === 0 ? fittedPrompt : fittedContinuation}${fillLine(line, innerWidth)}`,
			),
			"",
			` ${truncateToWidth(copyFriendlyMeta, Math.max(0, safeWidth - 1), "")}`,
			bottom,
			...fittedAutocomplete,
		];
	} else {
		const fittedRail = railWidth > safeWidth ? truncateToWidth(rail, safeWidth, "") : rail;
		const blankRailedRow = `${fittedRail}${" ".repeat(innerWidth)}`;
		const railedMeta = composeMetadataLine(meta, rightStatus, innerWidth);
		renderedLines = [
			top,
			blankRailedRow,
			...editorLines.map((line) => `${fittedRail}${fillLine(line, innerWidth)}`),
			blankRailedRow,
			`${fittedRail}${fillLine(railedMeta, innerWidth)}`,
			bottom,
			...fittedAutocomplete,
		];
	}

	return {
		lines: renderedLines,
		rows: [
			undefined,
			undefined,
			...cleaned.indexes.map((i) => ({ y: split.bodyStart + i, x: railWidth })),
			undefined,
			undefined,
			undefined,
			...autocompleteLines.map((_, i) => ({ y: split.autocompleteStart + i, x: 0 })),
		],
		baseWidth: innerWidth,
		baseHeight: baseRendered.length,
	};
}
