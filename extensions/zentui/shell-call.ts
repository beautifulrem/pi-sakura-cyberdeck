import type { ExtensionAPI, Theme, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { highlightCode } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ColorMode, getColorMode } from "../shared/color";
import { normalizeWidth } from "../shared/tui-context";
import { sanitizeDisplayText } from "./extension-status";
import { safeThemeFg } from "./style";

type CallRenderer = NonNullable<NonNullable<ReturnType<ToolRendererResolver>>["renderCall"]>;
type CallContext = Parameters<CallRenderer>[2];

const EMPTY_LINES: readonly string[] = [];
const PREVIEW_LINES = 5;
const SYNTAX_ROLES = [
	"toolOutput",
	"syntaxKeyword",
	"syntaxType",
	"syntaxNumber",
	"syntaxString",
	"syntaxVariable",
	"syntaxComment",
	"syntaxFunction",
	"syntaxOperator",
	"syntaxPunctuation",
	"text",
	"muted",
];

const PI_THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
const themeStyleCache = new WeakMap<object, Partial<Record<ColorMode, string>>>();

function themeCacheKey(theme: Theme | undefined): object | undefined {
	if (!theme || typeof theme !== "object") return undefined;
	try {
		const fgAnsi = (theme as unknown as { fgAnsi?: unknown }).fgAnsi;
		if (fgAnsi instanceof Map) return fgAnsi;
	} catch {
		return undefined;
	}
	return theme;
}

function themeSyntaxSignature(theme: Theme, mode: ColorMode): string {
	if (mode === "none") return "none";
	const key = themeCacheKey(theme);
	const cached = key ? themeStyleCache.get(key)?.[mode] : undefined;
	if (cached !== undefined) return cached;
	let sig = mode;
	for (const role of SYNTAX_ROLES) {
		sig += `\0${safeThemeFg(theme, role, "x")}`;
	}
	sig += `\0${safeThemeFg(theme, "accent", "x")}`;
	if (key) {
		const entry = themeStyleCache.get(key) ?? {};
		entry[mode] = sig;
		themeStyleCache.set(key, entry);
	}
	return sig;
}

type ShellPreview = {
	command: string;
	style: string;
	globalTheme: unknown;
	width: number;
	expanded: boolean;
	timeout: unknown;
	hint: string;
};

function samePreview(cached: ShellPreview, next: ShellPreview): boolean {
	return (
		cached.command === next.command &&
		cached.style === next.style &&
		cached.globalTheme === next.globalTheme &&
		cached.width === next.width &&
		cached.expanded === next.expanded &&
		Object.is(cached.timeout, next.timeout) &&
		cached.hint === next.hint
	);
}

function highlightCommand(raw: string, language: string, mode: ColorMode): string {
	// Preserve physical lines and indentation. Sanitize only the display copy.
	const command = raw
		.split("\n")
		.map((line) => sanitizeDisplayText(line.replace(/\t/g, "    ")))
		.join("\n");
	if (mode === "none") return command;
	try {
		const lines = highlightCode(command, language);
		return Array.isArray(lines) ? lines.join("\n") : command;
	} catch {
		return command;
	}
}

/** Only the call header changes. Pi still owns execution, timers, results and truncation notices. */
class ShellCall implements Component {
	native: Component | undefined;
	private args: { command?: unknown; timeout?: unknown } = {};
	private theme!: Theme;
	private context!: CallContext;
	private language: string;
	private prompt: string;
	private readonly promptWidth: number;
	private enabled: () => boolean;
	private cache: (ShellPreview & { lines: readonly string[]; highlighted: string }) | undefined;

	constructor(language: string, prompt: string, enabled: () => boolean) {
		this.language = language;
		this.prompt = prompt;
		this.promptWidth = visibleWidth(prompt);
		this.enabled = enabled;
	}

	update(args: unknown, theme: Theme, context: CallContext) {
		this.args = args && typeof args === "object" ? args : {};
		this.theme = theme;
		this.context = context;
	}

	invalidate() {
		const key = themeCacheKey(this.theme);
		if (key) themeStyleCache.delete(key);
		this.cache = undefined;
		this.native?.invalidate();
	}

	private wrapPreview(preview: ShellPreview, highlighted: string): readonly string[] {
		const { width: safeWidth, expanded, timeout, hint } = preview;
		const suffix =
			typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
				? safeThemeFg(this.theme, "muted", ` (timeout ${timeout}s)`)
				: "";
		const prompt = safeThemeFg(this.theme, "accent", `${this.prompt} `);
		const text = safeThemeFg(this.theme, "toolOutput", highlighted || "...") + suffix;
		// Hanging indent is visual only: never insert shell operators/newlines into the actual command.
		const indent = safeWidth >= this.promptWidth + 3 ? this.promptWidth + 1 : 0;
		const rows = wrapTextWithAnsi(text, Math.max(1, safeWidth - indent));
		const shown = expanded ? rows : rows.slice(0, PREVIEW_LINES);
		const lines = shown.map((row, i) => `${i === 0 && indent ? prompt : " ".repeat(indent)}${row}`);
		if (shown.length < rows.length) {
			lines.push(
				truncateToWidth(
					safeThemeFg(this.theme, "muted", `… +${rows.length - shown.length} lines · ${hint}`),
					safeWidth,
				),
			);
		}
		return lines.map((line) => truncateToWidth(line, safeWidth, ""));
	}

	render(width: number): readonly string[] {
		const safeWidth = normalizeWidth(width);
		if (safeWidth <= 0) return EMPTY_LINES;
		if (!this.enabled() || typeof this.args.command !== "string") {
			return this.native?.render(safeWidth) ?? EMPTY_LINES;
		}
		const mode = getColorMode();
		const style = themeSyntaxSignature(this.theme, mode);
		const globalTheme = mode === "none" ? undefined : (globalThis as Record<symbol, unknown>)[PI_THEME_KEY];
		const timeout = this.args.timeout;
		const rawHint = this.context.keyHint?.("app.tools.expand", "to expand") ?? "expand tool output";
		const hint = mode === "none" ? sanitizeDisplayText(rawHint) : rawHint;
		const preview: ShellPreview = {
			command: this.args.command,
			style,
			globalTheme,
			width: safeWidth,
			expanded: this.context.expanded,
			timeout,
			hint,
		};
		const cached = this.cache;
		if (cached && samePreview(cached, preview)) return cached.lines;

		// A resize or expansion only changes wrapping. Reuse the sanitized,
		// highlighted source without splitting the entire command again.
		const highlighted =
			cached &&
			cached.command === preview.command &&
			cached.style === style &&
			cached.globalTheme === globalTheme
				? cached.highlighted
				: highlightCommand(preview.command, this.language, mode);
		const lines = this.wrapPreview(preview, highlighted);
		this.cache = { ...preview, highlighted, lines };
		return lines;
	}
}

export function registerShellCallRenderer(pi: ExtensionAPI, enabled: () => boolean): void {
	if (typeof pi.registerToolRenderer !== "function") return;
	pi.registerToolRenderer((name, next) => {
		const original = next();
		if ((name !== "bash" && name !== "powershell") || !original?.renderCall) return original;
		return {
			...original,
			renderCall(args, theme, context) {
				const component =
					context.lastComponent instanceof ShellCall
						? context.lastComponent
						: new ShellCall(name === "bash" ? "bash" : "powershell", name === "bash" ? "❯" : "PS>", enabled);
				// The native call renderer starts Pi's timer and may maintain row-local state.
				component.native = original.renderCall!(args, theme, { ...context, lastComponent: component.native });
				component.update(args, theme, context);
				return component;
			},
		};
	});
}
