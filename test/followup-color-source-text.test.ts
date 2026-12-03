import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getColorMode, setColorMode } from "../extensions/shared/color";
import { defaultConfig } from "../extensions/zentui/config";
import { SAKURA_MACARON_GRADIENT } from "../extensions/zentui/gradient";
import { registerZentuiSettingsCommand } from "../extensions/zentui/settings-command";
import { renderStyleForSource, styleCacheSize } from "../extensions/zentui/style";

const identity = (text: string) => text;
const markerTheme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>`, bold: identity, italic: identity, underline: identity };

test("the theme colour source leaves hex colours alone and maps named colours", () => {
	const previous = getColorMode();
	setColorMode("truecolor");
	try {
		const hexDefaults = Object.entries(defaultConfig.colors).filter(([, spec]) => spec && spec !== SAKURA_MACARON_GRADIENT);
		assert.ok(hexDefaults.length > 20);
		for (const [key, spec] of hexDefaults) {
			assert.match(spec!, /#[0-9A-F]{6}/i, `${key} default is a hex colour`);
			assert.equal(
				renderStyleForSource(markerTheme, "theme", spec!, "x"),
				renderStyleForSource(markerTheme, "terminal", spec!, "x"),
				`${key}: hex default looks the same in both sources`,
			);
		}
		assert.equal(renderStyleForSource(markerTheme, "theme", "green", "x"), "<success>x</success>");
		assert.notEqual(renderStyleForSource(markerTheme, "terminal", "green", "x"), "<success>x</success>");
		// Built-in runtime styles are named, so they do follow the theme.
		assert.equal(renderStyleForSource(markerTheme, "theme", "bold green", "x"), "<success>x</success>");
		// Theme tokens such as accent resolve through the theme in both sources.
		assert.equal(renderStyleForSource(markerTheme, "terminal", "accent", "x"), "<accent>x</accent>");
	} finally {
		setColorMode(previous);
	}
});

async function colorDescriptions(): Promise<string[]> {
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const pi = { registerCommand: (_name: string, options: { handler: typeof handler }) => { handler = options.handler; } };
	const noop = () => ({ applied: true });
	const listTheme = { label: identity, value: identity, description: identity, cursor: "> ", hint: identity };
	registerZentuiSettingsCommand(pi as never, {
		sessionLifecycle: {} as never,
		getConfig: () => defaultConfig,
		setColorSources: noop, setUiFeatures: noop, setFooterSegments: noop, setFooterFormat: noop,
		setIconMode: noop, setContextStyle: noop, setSeparator: noop, setPathDisplay: noop, setGitBranch: noop,
		getActiveExtensionStatuses: () => new Map(),
		setExtensionStatusPlacement: noop, setExtensionStatusColorMode: noop, setAnimations: noop,
		requestRender: () => {},
		settingsListTheme: listTheme as never,
	});
	const screens: string[] = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify() {},
			custom: async (factory: (...args: unknown[]) => { render(width: number): string[]; handleInput?(data: string): void }) => {
				let finished = false;
				const component = factory({ requestRender() {}, invalidate() {} }, markerTheme, {}, () => { finished = true; });
				screens.push(stripVTControlCharacters(component.render(200).join("\n")));
				component.handleInput?.("\x1b[B");
				screens.push(stripVTControlCharacters(component.render(200).join("\n")));
				return finished ? undefined : undefined;
			},
		},
	};
	await handler!("", ctx);
	return screens;
}

test("colour-source descriptions say hex defaults are not remapped", async () => {
	const [starship, editor] = await colorDescriptions();
	assert.ok(starship && editor);
	for (const screen of [starship, editor]) {
		assert.match(screen, /hex/i, screen);
		assert.match(screen, /named/i, screen);
	}
	assert.match(editor!, /rail/i, "the sent-message rail follows the theme");
	assert.match(editor!, /gradient/i, "Sakura gradient borders are kept");
});

test("style cache is bounded, theme-independent, maps dim to dim, and preserves mixed theme+bg specs", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const themeA = { fg: (c: string, text: string) => `<A:${c}>${text}</A:${c}>` };
	const themeB = { fg: (c: string, text: string) => `<B:${c}>${text}</B:${c}>` };

	assert.equal(renderStyleForSource(themeA, "theme", "bold green", "x"), "<A:success>x</A:success>");
	assert.equal(
		renderStyleForSource(themeB, "theme", "bold green", "x"),
		"<B:success>x</B:success>",
		"cached compiled style must never leak previous theme instance",
	);

	assert.equal(renderStyleForSource(markerTheme, "theme", "dim", "x"), "<dim>x</dim>");
	assert.equal(renderStyleForSource(markerTheme, "theme", "bold dimmed", "x"), "<dim>x</dim>");
	assert.equal(renderStyleForSource(markerTheme, "theme", "red dimmed", "x"), "<error>x</error>");

	const mixedNamedBg = renderStyleForSource(markerTheme, "theme", "accent bg:blue", "x");
	assert.equal(mixedNamedBg, "\x1b[44m<accent>x</accent>\x1b[0m");
	const mixedHexBg = renderStyleForSource(markerTheme, "theme", "bold accent bg:#112233", "x");
	assert.equal(mixedHexBg, "\x1b[1;48;2;17;34;51m<accent>x</accent>\x1b[0m");

	for (let i = 0; i < 300; i++) {
		renderStyleForSource(markerTheme, "terminal", `fg:${i % 256} ${i % 2 ? "bold" : "italic"} ${" ".repeat(i % 4)}`, "x");
	}
	assert.ok(styleCacheSize() <= 128, `styleCacheSize()=${styleCacheSize()} exceeded 128`);

	setColorMode("256color");
	renderStyleForSource(markerTheme, "terminal", "#F2A7C6", "x");
	assert.equal(styleCacheSize(), 1, "color mode switch clears style cache");
});
