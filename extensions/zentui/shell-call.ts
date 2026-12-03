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
	private syntaxCommand: string | undefined;
	private syntaxStyle = "";
	private syntaxGlobalTheme: unknown;
	private highlighted = "";
	private cache:
		| {
				command: string;
				style: string;
				globalTheme: unknown;
				width: number;
				expanded: boolean;
				timeout: unknown;
				hint: string;
				lines: readonly string[];
		  }
		| undefined;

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
		this.syntaxCommand = undefined;
		this.syntaxStyle = "";
		this.syntaxGlobalTheme = undefined;
		this.cache = undefined;
		this.native?.invalidate();
	}

	render(width: number): readonly string[] {
		const safeWidth = normalizeWidth(width);
		if (safeWidth <= 0) return EMPTY_LINES;
		if (!this.enabled() || typeof this.args.command !== "string") {
			return this.native?.render(safeWidth) ?? EMPTY_LINES;
		}
		const mode = getColorMode();
		const style = themeSyntaxSignature(this.theme, mode);
		const globalTheme =
			mode === "none" ? undefined : (globalThis as Record<symbol, unknown>)[PI_THEME_KEY];
		const timeout = this.args.timeout;
		const rawHint = this.context.keyHint?.("app.tools.expand", "to expand") ?? "expand tool output";
		const hint = mode === "none" ? sanitizeDisplayText(rawHint) : rawHint;
		const cached = this.cache;
		if (
			cached &&
			cached.command === this.args.command &&
			cached.style === style &&
			cached.globalTheme === globalTheme &&
			cached.width === safeWidth &&
			cached.expanded === this.context.expanded &&
			Object.is(cached.timeout, timeout) &&
			cached.hint === hint
		) {
			return cached.lines;
		}
		// Preserve physical lines and indentation; only remove terminal controls from display text.
		const command = this.args.command
			.split("\n")
			.map((line) => sanitizeDisplayText(line.replace(/\t/g, "    ")))
			.join("\n");
		if (
			command !== this.syntaxCommand ||
			style !== this.syntaxStyle ||
			globalTheme !== this.syntaxGlobalTheme
		) {
			// ponytail: Pi's grammar covers shell syntax; embedded heredoc/python -c grammars need an AST renderer.
			if (mode === "none") {
				this.highlighted = command;
			} else {
				try {
					const highlightedLines = highlightCode(command, this.language);
					this.highlighted = Array.isArray(highlightedLines)
						? highlightedLines.join("\n")
						: command;
				} catch {
					this.highlighted = command;
				}
			}
			this.syntaxCommand = command;
			this.syntaxStyle = style;
			this.syntaxGlobalTheme = globalTheme;
		}
		const suffix =
			typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
				? safeThemeFg(this.theme, "muted", ` (timeout ${timeout}s)`)
				: "";
		const prompt = safeThemeFg(this.theme, "accent", `${this.prompt} `);
		const text = safeThemeFg(this.theme, "toolOutput", this.highlighted || "...") + suffix;
		// Hanging indent is visual only: never insert shell operators/newlines into the actual command.
		const indent = safeWidth >= this.promptWidth + 3 ? this.promptWidth + 1 : 0;
		const rows = wrapTextWithAnsi(text, Math.max(1, safeWidth - indent));
		const shown = this.context.expanded ? rows : rows.slice(0, PREVIEW_LINES);
		const lines = shown.map((row, i) => `${i === 0 && indent ? prompt : " ".repeat(indent)}${row}`);
		if (shown.length < rows.length) {
			lines.push(
				truncateToWidth(
					safeThemeFg(this.theme, "muted", `… +${rows.length - shown.length} lines · ${hint}`),
					safeWidth,
				),
			);
		}
		const rendered = lines.map((line) => truncateToWidth(line, safeWidth, ""));
		this.cache = {
			command: this.args.command,
			style,
			globalTheme,
			width: safeWidth,
			expanded: this.context.expanded,
			timeout,
			hint,
			lines: rendered,
		};
		return rendered;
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
				const component = context.lastComponent instanceof ShellCall
					? context.lastComponent : new ShellCall(name === "bash" ? "bash" : "powershell", name === "bash" ? "❯" : "PS>", enabled);
				// The native call renderer starts Pi's timer and may maintain row-local state.
				component.native = original.renderCall!(args, theme, { ...context, lastComponent: component.native });
				component.update(args, theme, context);
				return component;
			},
		};
	});
}
