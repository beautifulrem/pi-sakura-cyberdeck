import { stripVTControlCharacters } from "node:util";
import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteProvider,
	type EditorComponent,
	type EditorTheme,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { getColorMode } from "../shared/color";
import { normalizeWidth, sameLines } from "../shared/tui-context";
import type { PolishedTuiConfig } from "./config";
import { renderSakuraGradient, SAKURA_MACARON_GRADIENT } from "./gradient";
import {
	EDITOR_ACCENT_FALLBACK,
	EDITOR_BORDER_FALLBACK,
	renderStyleForSourceOrFallback,
	safeThemeFg,
} from "./style";

type WrappedEditor = EditorComponent & {
	isShowingAutocomplete?: () => boolean;
	focused?: boolean;
	onEscape?: () => void;
	onCtrlD?: () => void;
	onPasteImage?: () => void;
	onExtensionShortcut?: (data: string) => boolean;
	actionHandlers?: Map<unknown, () => void>;
	wantsKeyRelease?: boolean;
	disableSubmit?: boolean;
	getLines?: () => string[];
	getCursor?: () => unknown;
	getMode?: () => unknown;
	getPaddingX?: () => number;
	getAutocompleteMaxVisible?: () => number;
	addToHistory?: (text: string) => void;
	getExpandedText?: () => string;
	insertTextAtCursor?: (text: string) => void;
	setAutocompleteProvider?: (provider: AutocompleteProvider) => void;
	setPaddingX?: (padding: number) => void;
	setAutocompleteMaxVisible?: (maxVisible: number) => void;
};

type EditorMeta = {
	modelLabel: string;
	providerLabel: string;
};

type EditorMouseEvent = Parameters<NonNullable<EditorComponent["handleMouse"]>>[0];
type EditorMouseResult = ReturnType<NonNullable<EditorComponent["handleMouse"]>>;
type EditorRender = {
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

function plainEditorRender(lines: readonly string[], width: number): EditorRender {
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

type EditorMouseCapture = { x: number; y: number; width: number; height: number };

function mapEditorMouse(
	event: EditorMouseEvent,
	layout: EditorRender | undefined,
	capture?: EditorMouseCapture,
): EditorMouseEvent | undefined {
	if (capture && (event.type === "drag" || event.type === "release" || event.type === "move")) {
		return {
			...event,
			x: event.x - capture.x,
			y: event.y - capture.y,
			width: capture.width,
			height: capture.height,
		};
	}
	const row = layout?.rows[event.y];
	if (!layout || !row) return undefined;
	const x = event.x - row.x;
	if (x < 0 || x >= layout.baseWidth) return undefined;
	return { ...event, x, y: row.y, width: layout.baseWidth, height: layout.baseHeight };
}

function forwardEditorMouse(
	event: EditorMouseEvent,
	layout: EditorRender | undefined,
	capture: EditorMouseCapture | undefined,
	dispatch: (mapped: EditorMouseEvent) => EditorMouseResult,
): { result: EditorMouseResult; capture: EditorMouseCapture | undefined } {
	const mapped = mapEditorMouse(event, layout, capture);
	if (!mapped) {
		return { result: undefined, capture: event.type === "release" ? undefined : capture };
	}
	const result = dispatch(mapped);
	// Pi captures the outer editor, not the inner base. Retain the press transform for
	// drag/release outside body bounds rather than dropping the final release on chrome.
	const nextCapture =
		event.type === "release"
			? undefined
			: result?.capture
				? {
						x: event.x - mapped.x,
						y: event.y - mapped.y,
						width: mapped.width,
						height: mapped.height,
					}
				: event.type === "press"
					? undefined
					: capture;
	return { result, capture: nextCapture };
}

/**
 * Temporary `borderColor` marker used while rendering the base editor: Pi's
 * Editor draws its top/bottom rules through `borderColor`, so marked lines are
 * exactly the borders and everything after the last one is the autocomplete
 * list. Marked lines are replaced by Zentui's frame and never reach the terminal.
 */
const BORDER_MARK = "\u0000zentui-border\u0000";

/**
 * Invisible tag on the model/provider line Zentui renders. Only tagged lines are
 * ever treated as stale Zentui chrome — user text is never inspected.
 */
const META_MARK = "\x1b[28m\x1b[28m";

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

/** Render `host` with marked borders; returns the raw/stripped lines and the border indexes found. */
function renderWithMarkedBorders(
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
	const original = host.borderColor;
	if (typeof original !== "function") {
		const rawLines = render();
		return { rawLines, lines: rawLines, borders: [], retriedUnmarkedRaw };
	}
	let rawLines: readonly string[];
	const callsBefore = borderMarkCalls;
	let nextRetriedRaw = retriedUnmarkedRaw;
	host.borderColor = markBorder;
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
			rawLines.length >= 2 &&
			!rawLines.some(isZentuiMetaLine) &&
			isHorizontalBorder(rawLines[0] ?? "") &&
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
	bashMode?: boolean;
	/** Precomputed editor chrome widths from the caller (avoids duplicate work per render). */
	chrome?: EditorChrome;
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
function isBashModeText(text: string): boolean {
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

function editorThinkingStyle(config: PolishedTuiConfig, level: string): string | undefined {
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
				config.colors.editorThinkingMax ??
				config.colors.editorThinkingXhigh ??
				config.colors.editorThinking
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

function getEditorChromeWidths(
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

function plainRenderedText(line: string): string {
	return line.includes("\x1b") ? stripVTControlCharacters(line) : line;
}

function isHorizontalBorder(line: string): boolean {
	const plain = plainRenderedText(line).trim();
	return plain.length > 0 && /^(?:─+|─+ [↑↓] \d+ more ─*)$/.test(plain);
}

function isZentuiMetaLine(line: string): boolean {
	return line.includes(META_MARK);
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
		const nearMeta =
			isZentuiMetaLine(lines[index - 1] ?? "") || isZentuiMetaLine(lines[index + 1] ?? "");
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

/** Split base editor output into body and trailing autocomplete lines. */
function splitEditorRender(
	lines: readonly string[],
	borderIndexes: readonly number[],
	isShowingAutocomplete: boolean,
): {
	body: readonly string[];
	autocomplete: readonly string[];
	bodyStart: number;
	autocompleteStart: number;
} {
	if (borderIndexes.length >= 2) {
		const top = borderIndexes[0] ?? 0;
		const bottom = borderIndexes[borderIndexes.length - 1] ?? lines.length - 1;
		return {
			body: lines.slice(top + 1, bottom),
			autocomplete: lines.slice(bottom + 1),
			bodyStart: top + 1,
			autocompleteStart: bottom + 1,
		};
	}
	// Unmarked horizontal rules may be user content. Only tagged Zentui chrome is safe to infer.
	if (!lines.some(isZentuiMetaLine)) {
		return { body: lines, autocomplete: [], bodyStart: 0, autocompleteStart: lines.length };
	}
	if (isShowingAutocomplete && isHorizontalBorder(lines[0] ?? "")) {
		for (let index = lines.length - 1; index >= 1; index--) {
			if (isHorizontalBorder(lines[index] ?? "")) {
				return {
					body: lines.slice(1, index),
					autocomplete: lines.slice(index + 1),
					bodyStart: 1,
					autocompleteStart: index + 1,
				};
			}
		}
	}
	if (
		lines.length >= 2 &&
		isHorizontalBorder(lines[0] ?? "") &&
		isHorizontalBorder(lines.at(-1) ?? "")
	) {
		return {
			body: lines.slice(1, -1),
			autocomplete: [],
			bodyStart: 1,
			autocompleteStart: lines.length,
		};
	}
	// Borderless custom editors are valid. Never discard rows merely because of their position.
	return { body: lines, autocomplete: [], bodyStart: 0, autocompleteStart: lines.length };
}

function vimModeColor(mode: string): string {
	switch (mode.toLowerCase()) {
		case "insert":
			return "success";
		case "normal":
			return "accent";
		case "ex":
			return "warning";
		case "replace":
			return "error";
		case "visual":
			return "syntaxKeyword";
		default:
			return "muted";
	}
}

function readVimStatus(editor: WrappedEditor, uiTheme: Theme): string | undefined {
	const mode = editor.getMode?.();
	if (typeof mode !== "string") return undefined;
	const normalized = mode.trim();
	if (!normalized) return undefined;
	const label = `${normalized.toUpperCase()} `;
	return safeThemeFg(uiTheme, vimModeColor(normalized), label);
}

function renderPolishedFrame({
	width,
	baseRendered,
	borderIndexes,
	isShowingAutocomplete,
	uiTheme,
	config,
	modelMeta,
	thinkingLevel,
	rightStatus,
	bashMode = false,
	chrome,
}: PolishedFrameOptions): EditorRender {
	const safeWidth = normalizeWidth(width);
	if (safeWidth <= 2) return plainEditorRender(baseRendered, safeWidth);

	const colorSource = config.colorSources.editor;
	const resolvedChrome =
		chrome ??
		getEditorChromeWidths(config, uiTheme, getColorMode() === "none" ? "" : "\x1b[0m", bashMode);
	const { prompt, promptWidth, rail, railWidth } = resolvedChrome;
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
	const renderedModelMeta = [model, provider]
		.filter(Boolean)
		.join(safeThemeFg(uiTheme, "borderMuted", "  "));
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
				(line, index) =>
					`${index === 0 ? fittedPrompt : fittedContinuation}${fillLine(line, innerWidth)}`,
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

type EditorFrameCache =
	| { kind: "empty"; layout: EditorRender }
	| { kind: "plain"; width: number; baseLines: readonly string[]; layout: EditorRender }
	| {
			kind: "framed";
			width: number;
			colorMode: string;
			themeKey: unknown;
			rawBaseLines: readonly string[];
			baseLines: readonly string[];
			borderIndexes: readonly number[];
			isShowingAutocomplete: boolean;
			bashMode: boolean;
			modelLabel: string;
			providerLabel: string;
			thinkingLevel: string | undefined;
			rightStatus: string | undefined;
			copyFriendly: boolean;
			colorSource: PolishedTuiConfig["colorSources"]["editor"];
			editorBorder: string | undefined;
			editorModel: string | undefined;
			editorProvider: string | undefined;
			editorThinking: string | undefined;
			prompt: string;
			rail: string;
			layout: EditorRender;
	  };

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

const FALLBACK_EDITOR_THEME_TOKENS = [
	"border",
	"borderMuted",
	"accent",
	"bashMode",
	"text",
	"muted",
	"dim",
	"success",
	"warning",
	"error",
	"syntaxKeyword",
] as const;

function safeThemeModifier(uiTheme: Theme, method: "bold" | "italic" | "underline"): string {
	try {
		const fn = uiTheme[method];
		return typeof fn === "function" ? fn.call(uiTheme, "x") : "";
	} catch {
		return "";
	}
}

function safeProbeEditorStyle(
	uiTheme: Theme,
	colorSource: PolishedTuiConfig["colorSources"]["editor"],
	style: string | undefined,
	fallback: string | typeof EDITOR_ACCENT_FALLBACK,
): string {
	if (style === SAKURA_MACARON_GRADIENT) return "";
	try {
		return renderStyleForSourceOrFallback(uiTheme, colorSource, style, fallback, "x");
	} catch {
		return "";
	}
}

function editorThemeKey(
	uiTheme: Theme,
	colorMode: string,
	config: PolishedTuiConfig,
	editorThinking: string | undefined,
): unknown {
	if (colorMode === "none") return "none";
	try {
		const fgAnsi = (uiTheme as unknown as { fgAnsi?: unknown }).fgAnsi;
		if (fgAnsi instanceof Map) return fgAnsi;
	} catch {
		// Uninitialized proxy or synthetic mock theme: fall back below.
	}
	const colorSource = config.colorSources.editor;
	const parts: string[] = [];
	for (const token of FALLBACK_EDITOR_THEME_TOKENS) {
		parts.push(safeThemeFg(uiTheme, token, "x"));
	}
	parts.push(
		safeThemeModifier(uiTheme, "bold"),
		safeThemeModifier(uiTheme, "italic"),
		safeThemeModifier(uiTheme, "underline"),
		safeProbeEditorStyle(uiTheme, colorSource, config.colors.editorBorder, EDITOR_BORDER_FALLBACK),
		safeProbeEditorStyle(uiTheme, colorSource, config.colors.editorAccent, EDITOR_ACCENT_FALLBACK),
		safeProbeEditorStyle(
			uiTheme,
			colorSource,
			config.colors.editorPrompt ?? config.colors.editorAccent,
			EDITOR_ACCENT_FALLBACK,
		),
		safeProbeEditorStyle(uiTheme, colorSource, config.colors.editorModel, EDITOR_ACCENT_FALLBACK),
		safeProbeEditorStyle(uiTheme, colorSource, config.colors.editorProvider, "text"),
		safeProbeEditorStyle(uiTheme, colorSource, editorThinking, "muted"),
	);
	return parts.join("\0");
}

type FramedCacheLookup = {
	width: number;
	colorMode: string;
	themeKey: unknown;
	baseLines: readonly string[];
	borderIndexes: readonly number[];
	isShowingAutocomplete: boolean;
	bashMode: boolean;
	modelLabel: string;
	providerLabel: string;
	thinkingLevel: string | undefined;
	rightStatus: string | undefined;
	copyFriendly: boolean;
	colorSource: PolishedTuiConfig["colorSources"]["editor"];
	editorBorder: string | undefined;
	editorModel: string | undefined;
	editorProvider: string | undefined;
	editorThinking: string | undefined;
	prompt: string;
	rail: string;
};

function matchesFramedCache(
	cached: EditorFrameCache | undefined,
	next: FramedCacheLookup,
): cached is Extract<EditorFrameCache, { kind: "framed" }> {
	return (
		cached?.kind === "framed" &&
		cached.width === next.width &&
		cached.colorMode === next.colorMode &&
		cached.themeKey === next.themeKey &&
		cached.isShowingAutocomplete === next.isShowingAutocomplete &&
		cached.bashMode === next.bashMode &&
		cached.modelLabel === next.modelLabel &&
		cached.providerLabel === next.providerLabel &&
		cached.thinkingLevel === next.thinkingLevel &&
		cached.rightStatus === next.rightStatus &&
		cached.copyFriendly === next.copyFriendly &&
		cached.colorSource === next.colorSource &&
		cached.editorBorder === next.editorBorder &&
		cached.editorModel === next.editorModel &&
		cached.editorProvider === next.editorProvider &&
		cached.editorThinking === next.editorThinking &&
		cached.prompt === next.prompt &&
		cached.rail === next.rail &&
		sameNumbers(cached.borderIndexes, next.borderIndexes) &&
		sameLines(cached.baseLines, next.baseLines)
	);
}

type ThemeSource = Theme | (() => Theme);

function resolveTheme(source: ThemeSource): Theme {
	return typeof source === "function" ? source() : source;
}

export class PolishedEditor extends CustomEditor {
	private layout: EditorRender | undefined;
	private mouseCapture: EditorMouseCapture | undefined;
	private frameCache: EditorFrameCache | undefined;
	private readonly getModelMeta: () => EditorMeta;
	private readonly getThinkingLevel: () => string | undefined;
	private readonly getConfig: () => PolishedTuiConfig;
	private readonly uiTheme: ThemeSource;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		uiTheme: ThemeSource,
		getConfig: () => PolishedTuiConfig,
		getModelMeta: () => EditorMeta,
		getThinkingLevel: () => string | undefined,
	) {
		super(tui, theme, keybindings, { paddingX: 0 });
		this.uiTheme = uiTheme;
		this.borderColor = (text: string) => safeThemeFg(resolveTheme(this.uiTheme), "border", text);
		this.getConfig = getConfig;
		this.getModelMeta = getModelMeta;
		this.getThinkingLevel = getThinkingLevel;
	}

	override invalidate(): void {
		this.frameCache = undefined;
		super.invalidate();
	}

	render(width: number): string[] {
		const safeWidth = normalizeWidth(width);
		if (safeWidth <= 0) {
			if (this.frameCache?.kind === "empty") {
				this.layout = this.frameCache.layout;
				return this.frameCache.layout.lines;
			}
			const layout: EditorRender = { lines: [], rows: [], baseWidth: 0, baseHeight: 0 };
			this.frameCache = { kind: "empty", layout };
			return (this.layout = layout).lines;
		}
		if (safeWidth <= 2) {
			const baseLines = super.render(safeWidth);
			if (
				this.frameCache?.kind === "plain" &&
				this.frameCache.width === safeWidth &&
				sameLines(this.frameCache.baseLines, baseLines)
			) {
				this.layout = this.frameCache.layout;
				return this.frameCache.layout.lines;
			}
			const layout = plainEditorRender(baseLines, safeWidth);
			this.frameCache = { kind: "plain", width: safeWidth, baseLines, layout };
			return (this.layout = layout).lines;
		}

		const config = this.getConfig();
		const uiTheme = resolveTheme(this.uiTheme);
		const colorMode = getColorMode();
		const reset = colorMode === "none" ? "" : "\x1b[0m";
		const bashMode = isBashModeText(this.getText());
		const chrome = getEditorChromeWidths(config, uiTheme, reset, bashMode);
		const innerWidth = Math.max(0, safeWidth - chrome.railWidth);
		const previousBorders =
			this.frameCache?.kind === "framed"
				? {
						rawLines: this.frameCache.rawBaseLines,
						lines: this.frameCache.baseLines,
						borders: this.frameCache.borderIndexes,
					}
				: undefined;
		const { rawLines, lines, borders } = renderWithMarkedBorders(
			this,
			() => super.render(innerWidth),
			previousBorders,
		);

		const isShowingAutocomplete = this.isShowingAutocomplete();
		const modelMeta = this.getModelMeta();
		const thinkingLevel = this.getThinkingLevel();
		const editorThinking =
			thinkingLevel && thinkingLevel !== "off"
				? editorThinkingStyle(config, thinkingLevel)
				: undefined;
		const themeKey = editorThemeKey(uiTheme, colorMode, config, editorThinking);
		const lookup: FramedCacheLookup = {
			width: safeWidth,
			colorMode,
			themeKey,
			baseLines: lines,
			borderIndexes: borders,
			isShowingAutocomplete,
			bashMode,
			modelLabel: modelMeta.modelLabel,
			providerLabel: modelMeta.providerLabel,
			thinkingLevel,
			rightStatus: undefined,
			copyFriendly: config.features.copyFriendly,
			colorSource: config.colorSources.editor,
			editorBorder: config.colors.editorBorder,
			editorModel: config.colors.editorModel,
			editorProvider: config.colors.editorProvider,
			editorThinking,
			prompt: chrome.prompt,
			rail: chrome.rail,
		};
		if (matchesFramedCache(this.frameCache, lookup)) {
			this.layout = this.frameCache.layout;
			return this.frameCache.layout.lines;
		}

		const layout = renderPolishedFrame({
			width: safeWidth,
			baseRendered: lines,
			borderIndexes: borders,
			isShowingAutocomplete,
			uiTheme,
			config,
			modelMeta,
			thinkingLevel,
			bashMode,
			chrome,
		});
		this.frameCache = { kind: "framed", ...lookup, rawBaseLines: rawLines, layout };
		return (this.layout = layout).lines;
	}

	handleMouse(event: EditorMouseEvent) {
		try {
			const forwarded = forwardEditorMouse(event, this.layout, this.mouseCapture, (mapped) =>
				super.handleMouse?.(mapped),
			);
			this.mouseCapture = forwarded.capture;
			return forwarded.result;
		} finally {
			if (event.type === "release") this.mouseCapture = undefined;
		}
	}
}

export class WrappedPolishedEditor implements EditorComponent {
	private layout: EditorRender | undefined;
	private mouseCapture: EditorMouseCapture | undefined;
	private frameCache: EditorFrameCache | undefined;
	private retriedUnmarkedRaw: readonly string[] | undefined;
	private readonly base: WrappedEditor;
	private readonly uiTheme: ThemeSource;
	private readonly getConfig: () => PolishedTuiConfig;
	private readonly getModelMeta: () => EditorMeta;
	private readonly getThinkingLevel: () => string | undefined;

	constructor(
		base: WrappedEditor,
		uiTheme: ThemeSource,
		getConfig: () => PolishedTuiConfig,
		getModelMeta: () => EditorMeta,
		getThinkingLevel: () => string | undefined,
	) {
		this.base = base;
		this.uiTheme = uiTheme;
		this.getConfig = getConfig;
		this.getModelMeta = getModelMeta;
		this.getThinkingLevel = getThinkingLevel;
	}

	get capturesViewportInput(): boolean {
		return this.base.capturesViewportInput === true;
	}

	get focused(): boolean {
		return Boolean(this.base.focused);
	}
	set focused(value: boolean) {
		this.base.focused = value;
	}

	get borderColor(): ((str: string) => string) | undefined {
		return this.base.borderColor;
	}
	set borderColor(value: ((str: string) => string) | undefined) {
		this.base.borderColor = value;
	}

	get onSubmit(): ((text: string) => void) | undefined {
		return this.base.onSubmit;
	}
	set onSubmit(value: ((text: string) => void) | undefined) {
		this.base.onSubmit = value;
	}

	get onChange(): ((text: string) => void) | undefined {
		return this.base.onChange;
	}
	set onChange(value: ((text: string) => void) | undefined) {
		this.base.onChange = value;
	}

	get onEscape(): (() => void) | undefined {
		return this.base.onEscape;
	}
	set onEscape(value: (() => void) | undefined) {
		this.base.onEscape = value;
	}

	get onCtrlD(): (() => void) | undefined {
		return this.base.onCtrlD;
	}
	set onCtrlD(value: (() => void) | undefined) {
		this.base.onCtrlD = value;
	}

	get onPasteImage(): (() => void) | undefined {
		return this.base.onPasteImage;
	}
	set onPasteImage(value: (() => void) | undefined) {
		this.base.onPasteImage = value;
	}

	get onExtensionShortcut(): ((data: string) => boolean) | undefined {
		return this.base.onExtensionShortcut;
	}
	set onExtensionShortcut(value: ((data: string) => boolean) | undefined) {
		this.base.onExtensionShortcut = value;
	}

	get actionHandlers(): Map<unknown, () => void> | undefined {
		return this.base.actionHandlers;
	}
	set actionHandlers(value: Map<unknown, () => void> | undefined) {
		this.base.actionHandlers = value;
	}

	get wantsKeyRelease(): boolean | undefined {
		return this.base.wantsKeyRelease;
	}
	set wantsKeyRelease(value: boolean | undefined) {
		this.base.wantsKeyRelease = value;
	}

	get disableSubmit(): boolean | undefined {
		return this.base.disableSubmit;
	}
	set disableSubmit(value: boolean | undefined) {
		this.base.disableSubmit = value;
	}

	render(width: number): string[] {
		const safeWidth = normalizeWidth(width);
		if (safeWidth <= 0) {
			if (this.frameCache?.kind === "empty") {
				this.layout = this.frameCache.layout;
				return this.frameCache.layout.lines;
			}
			const layout: EditorRender = { lines: [], rows: [], baseWidth: 0, baseHeight: 0 };
			this.frameCache = { kind: "empty", layout };
			return (this.layout = layout).lines;
		}
		if (safeWidth <= 2) {
			const baseLines = this.base.render(safeWidth);
			if (
				this.frameCache?.kind === "plain" &&
				this.frameCache.width === safeWidth &&
				sameLines(this.frameCache.baseLines, baseLines)
			) {
				this.layout = this.frameCache.layout;
				return this.frameCache.layout.lines;
			}
			const layout = plainEditorRender(baseLines, safeWidth);
			this.frameCache = { kind: "plain", width: safeWidth, baseLines, layout };
			return (this.layout = layout).lines;
		}

		const config = this.getConfig();
		const uiTheme = resolveTheme(this.uiTheme);
		const colorMode = getColorMode();
		const reset = colorMode === "none" ? "" : "\x1b[0m";
		const bashMode = isBashModeText(this.base.getText());
		const chrome = getEditorChromeWidths(config, uiTheme, reset, bashMode);
		const innerWidth = Math.max(0, safeWidth - chrome.railWidth);
		const previousBorders =
			this.frameCache?.kind === "framed"
				? {
						rawLines: this.frameCache.rawBaseLines,
						lines: this.frameCache.baseLines,
						borders: this.frameCache.borderIndexes,
					}
				: undefined;
		const marked = renderWithMarkedBorders(
			this.base,
			() => this.base.render(innerWidth),
			previousBorders,
			true,
			this.retriedUnmarkedRaw,
		);
		this.retriedUnmarkedRaw = marked.retriedUnmarkedRaw;

		let showingAutocomplete = false;
		try {
			showingAutocomplete = this.base.isShowingAutocomplete?.() === true;
		} catch {}
		const modelMeta = this.getModelMeta();
		const thinkingLevel = this.getThinkingLevel();
		const rightStatus = readVimStatus(this.base, uiTheme);
		const editorThinking =
			thinkingLevel && thinkingLevel !== "off"
				? editorThinkingStyle(config, thinkingLevel)
				: undefined;
		const themeKey = editorThemeKey(uiTheme, colorMode, config, editorThinking);
		const lookup: FramedCacheLookup = {
			width: safeWidth,
			colorMode,
			themeKey,
			baseLines: marked.lines,
			borderIndexes: marked.borders,
			isShowingAutocomplete: showingAutocomplete,
			bashMode,
			modelLabel: modelMeta.modelLabel,
			providerLabel: modelMeta.providerLabel,
			thinkingLevel,
			rightStatus,
			copyFriendly: config.features.copyFriendly,
			colorSource: config.colorSources.editor,
			editorBorder: config.colors.editorBorder,
			editorModel: config.colors.editorModel,
			editorProvider: config.colors.editorProvider,
			editorThinking,
			prompt: chrome.prompt,
			rail: chrome.rail,
		};
		if (matchesFramedCache(this.frameCache, lookup)) {
			this.layout = this.frameCache.layout;
			return this.frameCache.layout.lines;
		}

		const layout = renderPolishedFrame({
			width: safeWidth,
			baseRendered: marked.lines,
			borderIndexes: marked.borders,
			isShowingAutocomplete: showingAutocomplete,
			uiTheme,
			config,
			modelMeta,
			thinkingLevel,
			rightStatus,
			bashMode,
			chrome,
		});
		this.frameCache = { kind: "framed", ...lookup, rawBaseLines: marked.rawLines, layout };
		return (this.layout = layout).lines;
	}

	handleMouse(event: EditorMouseEvent) {
		try {
			const forwarded = forwardEditorMouse(event, this.layout, this.mouseCapture, (mapped) =>
				this.base.handleMouse?.(mapped),
			);
			this.mouseCapture = forwarded.capture;
			return forwarded.result;
		} finally {
			if (event.type === "release") this.mouseCapture = undefined;
		}
	}

	isShowingAutocomplete(): boolean {
		return this.base.isShowingAutocomplete?.() === true;
	}

	invalidate(): void {
		this.frameCache = undefined;
		this.retriedUnmarkedRaw = undefined;
		this.base.invalidate?.();
	}

	handleInput(data: string): void {
		this.base.handleInput(data);
	}

	getText(): string {
		return this.base.getText();
	}

	setText(text: string): void {
		this.base.setText(text);
	}

	addToHistory(text: string): void {
		this.base.addToHistory?.(text);
	}

	insertTextAtCursor(text: string): void {
		this.base.insertTextAtCursor?.(text);
	}

	getExpandedText(): string {
		return this.base.getExpandedText?.() ?? this.base.getText();
	}

	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.base.setAutocompleteProvider?.(provider);
	}

	setPaddingX(padding: number): void {
		this.base.setPaddingX?.(padding);
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.base.setAutocompleteMaxVisible?.(maxVisible);
	}

	getLines(): string[] {
		return this.base.getLines?.() ?? this.base.getText().split("\n");
	}

	getCursor(): unknown {
		return this.base.getCursor?.();
	}

	getMode(): unknown {
		return this.base.getMode?.();
	}

	getPaddingX(): number | undefined {
		return this.base.getPaddingX?.();
	}

	getAutocompleteMaxVisible(): number | undefined {
		return this.base.getAutocompleteMaxVisible?.();
	}
}
