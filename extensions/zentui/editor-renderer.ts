import type { Theme } from "@earendil-works/pi-coding-agent";
import type { EditorComponent } from "@earendil-works/pi-tui";
import { getColorMode } from "../shared/color";
import { normalizeWidth, sameLines } from "../shared/tui-context";
import type { PolishedTuiConfig } from "./config";
import { renderWithMarkedBorders } from "./editor-borders";
import {
	type EditorMeta,
	type EditorRender,
	editorThinkingStyle,
	getEditorChromeWidths,
	isBashModeText,
	plainEditorRender,
	renderPolishedFrame,
} from "./editor-frame";
import { sanitizeDisplayText } from "./extension-status";
import { SAKURA_MACARON_GRADIENT } from "./gradient";
import {
	EDITOR_ACCENT_FALLBACK,
	EDITOR_BORDER_FALLBACK,
	renderStyleForSourceOrFallback,
	safeThemeFg,
} from "./style";

export type EditorMouseEvent = Parameters<NonNullable<EditorComponent["handleMouse"]>>[0];
type EditorMouseResult = ReturnType<NonNullable<EditorComponent["handleMouse"]>>;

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

function readVimStatus(editor: EditorHost, uiTheme: Theme): string | undefined {
	let mode: unknown;
	try {
		mode = editor.getMode?.();
	} catch {
		return undefined;
	}
	if (typeof mode !== "string") return undefined;
	const normalized = sanitizeDisplayText(mode).trim();
	if (!normalized) return undefined;
	const label = `${normalized.toUpperCase()} `;
	return safeThemeFg(uiTheme, vimModeColor(normalized), label);
}

type EditorFrameCache =
	| { kind: "empty"; layout: EditorRender }
	| { kind: "plain"; width: number; baseLines: readonly string[]; layout: EditorRender }
	| (FramedCacheLookup & { kind: "framed"; rawBaseLines: readonly string[]; layout: EditorRender });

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

function sameChrome(cached: FramedCacheLookup, next: FramedCacheLookup): boolean {
	return (
		cached.copyFriendly === next.copyFriendly &&
		cached.colorSource === next.colorSource &&
		cached.editorBorder === next.editorBorder &&
		cached.editorModel === next.editorModel &&
		cached.editorProvider === next.editorProvider &&
		cached.editorThinking === next.editorThinking &&
		cached.prompt === next.prompt &&
		cached.rail === next.rail
	);
}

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
		sameChrome(cached, next) &&
		sameNumbers(cached.borderIndexes, next.borderIndexes) &&
		sameLines(cached.baseLines, next.baseLines)
	);
}

export type ThemeSource = Theme | (() => Theme);

export function resolveTheme(source: ThemeSource): Theme {
	return typeof source === "function" ? source() : source;
}

type EditorHost = Pick<EditorComponent, "borderColor" | "getText" | "invalidate"> & {
	isShowingAutocomplete?(): boolean;
	getMode?(): unknown;
};

type EditorOptions = {
	host: EditorHost;
	wrapped: boolean;
	uiTheme: ThemeSource;
	getConfig: () => PolishedTuiConfig;
	getModelMeta: () => EditorMeta;
	getThinkingLevel: () => string | undefined;
	renderBase: (width: number) => readonly string[];
	dispatchMouse: (event: EditorMouseEvent) => EditorMouseResult;
};

/** Standalone and third-party editors share one layout, cache and mouse transform. */
export class EditorRenderer {
	private readonly options: EditorOptions;
	private layout: EditorRender | undefined;
	private mouseCapture: EditorMouseCapture | undefined;
	private frameCache: EditorFrameCache | undefined;
	private retriedUnmarkedRaw: readonly string[] | undefined;

	constructor(options: EditorOptions) {
		this.options = options;
	}

	invalidate(): void {
		this.frameCache = undefined;
		this.retriedUnmarkedRaw = undefined;
	}

	handleMouse(event: EditorMouseEvent) {
		try {
			const forwarded = forwardEditorMouse(event, this.layout, this.mouseCapture, this.options.dispatchMouse);
			this.mouseCapture = forwarded.capture;
			return forwarded.result;
		} finally {
			if (event.type === "release") this.mouseCapture = undefined;
		}
	}

	render(width: number): string[] {
		const { host, wrapped, renderBase, getConfig, getModelMeta, getThinkingLevel } = this.options;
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
			const baseLines = renderBase(safeWidth);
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

		const config = getConfig();
		const uiTheme = resolveTheme(this.options.uiTheme);
		const colorMode = getColorMode();
		const reset = colorMode === "none" ? "" : "\x1b[0m";
		const bashMode = isBashModeText(host.getText());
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
			host,
			() => renderBase(innerWidth),
			previousBorders,
			wrapped,
			this.retriedUnmarkedRaw,
		);
		this.retriedUnmarkedRaw = marked.retriedUnmarkedRaw;

		let showingAutocomplete = false;
		try {
			showingAutocomplete = host.isShowingAutocomplete?.() === true;
		} catch {}
		const modelMeta = getModelMeta();
		const thinkingLevel = getThinkingLevel();
		const rightStatus = wrapped ? readVimStatus(host, uiTheme) : undefined;
		const editorThinking =
			thinkingLevel && thinkingLevel !== "off" ? editorThinkingStyle(config, thinkingLevel) : undefined;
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
}
