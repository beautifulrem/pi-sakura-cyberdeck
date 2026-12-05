import type { Theme, ThemeBg } from "@earendil-works/pi-coding-agent";

/**
 * Outer panel-background wrapper produced by Pi's `theme.bg(token, line)` around framed
 * transcript cards (`UserMessageComponent`, `ToolExecutionComponent`, `CustomMessageComponent`,
 * and summary/skill cards).
 *
 * When Zentui draws its own Sakura frame around those cards, keeping Pi's solid theme panel fill
 * (e.g. from Pi's default `system`, `dark`, or `light` themes) paints a colored rectangle inside
 * the transparent border. Stripping only the active theme's matching outer panel wrapper leaves
 * card interiors transparent while keeping foreground styles, semantic colors, and any ANSI
 * background emitted by tool output itself untouched.
 */

export type PanelBgWrapper = {
	readonly open: string;
	readonly close: string;
};

export const EMPTY_PANEL_BG_WRAPPERS: readonly PanelBgWrapper[] = Object.freeze([]);
export const USER_MESSAGE_BG_TOKENS: readonly ThemeBg[] = Object.freeze(["userMessageBg"]);
export const TOOL_PANEL_BG_TOKENS: readonly ThemeBg[] = Object.freeze([
	"toolPendingBg",
	"toolSuccessBg",
	"toolErrorBg",
]);
export const CUSTOM_MESSAGE_BG_TOKENS: readonly ThemeBg[] = Object.freeze([
	"customMessageBg",
	"toolPendingBg",
	"toolSuccessBg",
	"toolErrorBg",
]);

const SENTINEL = "\u0000";
const PI_THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
const PI_THEME_KEY_OLD = Symbol.for("@mariozechner/pi-coding-agent:theme");

function isTransparentBgSequence(open: string): boolean {
	return open === "" || open === "\x1b[49m" || open === "\x1b[0m";
}

function getGlobalPiTheme(): Theme | undefined {
	const g = globalThis as Record<symbol, unknown>;
	const candidate = g[PI_THEME_KEY] ?? g[PI_THEME_KEY_OLD];
	return candidate && typeof (candidate as { bg?: unknown }).bg === "function"
		? (candidate as Theme)
		: undefined;
}

function readThemeBgWrapper(theme: Theme | undefined, token: ThemeBg): PanelBgWrapper | undefined {
	if (!theme || typeof theme.bg !== "function") return undefined;
	try {
		const wrapped = theme.bg(token, SENTINEL);
		if (typeof wrapped !== "string") return undefined;
		const idx = wrapped.indexOf(SENTINEL);
		if (idx < 0) return undefined;
		const open = wrapped.slice(0, idx);
		if (isTransparentBgSequence(open)) return undefined;
		const close = wrapped.slice(idx + SENTINEL.length);
		return { open, close };
	} catch {
		return undefined;
	}
}

export function collectPanelBgWrappers(
	tokens: readonly ThemeBg[],
	activeTheme?: Theme,
): readonly PanelBgWrapper[] {
	const globalTheme = getGlobalPiTheme();
	const themes =
		globalTheme && activeTheme && globalTheme !== activeTheme
			? [globalTheme, activeTheme]
			: globalTheme
				? [globalTheme]
				: activeTheme
					? [activeTheme]
					: [];
	if (themes.length === 0) return EMPTY_PANEL_BG_WRAPPERS;
	const out: PanelBgWrapper[] = [];
	for (const theme of themes) {
		for (const token of tokens) {
			const wrapper = readThemeBgWrapper(theme, token);
			if (!wrapper) continue;
			if (!out.some((existing) => existing.open === wrapper.open && existing.close === wrapper.close)) {
				out.push(wrapper);
			}
		}
	}
	return out.length > 0 ? out : EMPTY_PANEL_BG_WRAPPERS;
}

export function panelBgSignature(wrappers: readonly PanelBgWrapper[]): string {
	if (wrappers.length === 0) return "";
	let sig = "";
	for (let i = 0; i < wrappers.length; i += 1) {
		const w = wrappers[i]!;
		sig += i === 0 ? `${w.open}\u0001${w.close}` : `\u0002${w.open}\u0001${w.close}`;
	}
	return sig;
}

/**
 * Strip a matching outer Pi panel background wrapper from a single rendered row.
 * Never strips arbitrary inner ANSI backgrounds from tool output.
 */
export function stripPanelBg(line: string, wrappers: readonly PanelBgWrapper[]): string {
	if (wrappers.length === 0 || line.length === 0) return line;
	for (const { open, close } of wrappers) {
		if (!line.startsWith(open)) continue;
		if (close.length === 0) return line.slice(open.length);
		if (line.endsWith(close) && line.length >= open.length + close.length) {
			return line.slice(open.length, line.length - close.length);
		}
	}
	return line;
}
