import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	CustomMessageComponent,
	initTheme,
	Theme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text, visibleWidth } from "@earendil-works/pi-tui";
import { mergeConfig } from "../extensions/zentui/config";
import { installCustomMessageStyle } from "../extensions/zentui/custom-message";
import {
	collectPanelBgWrappers,
	CUSTOM_MESSAGE_BG_TOKENS,
	panelBgSignature,
	stripPanelBg,
	TOOL_PANEL_BG_TOKENS,
	USER_MESSAGE_BG_TOKENS,
} from "../extensions/zentui/panel-bg";
import { installToolExecutionStyle } from "../extensions/zentui/tool-execution";
import { installUserMessageStyle } from "../extensions/zentui/user-message";

const BG_SGR = /\x1b\[(?:4[0-7]|48;|10[0-7])/;
const PI_THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
const PI_THEME_KEY_OLD = Symbol.for("@mariozechner/pi-coding-agent:theme");

const strip = (s: string) =>
	s.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

const shippedThemeJson = JSON.parse(
	readFileSync(new URL("../themes/sakura-macaron.json", import.meta.url), "utf8"),
) as { vars: Record<string, string | number>; colors: Record<string, string | number> };

function loadSakuraTheme(mode: "truecolor" | "256color" = "truecolor"): Theme {
	const resolved = Object.fromEntries(
		Object.entries(shippedThemeJson.colors).map(([role, value]) => [
			role,
			typeof value === "string" && value in shippedThemeJson.vars ? shippedThemeJson.vars[value]! : value,
		]),
	);
	return new Theme(resolved as never, resolved as never, mode);
}

function setGlobalThemeForTest(next: Theme): () => void {
	const g = globalThis as Record<symbol, unknown>;
	const prev = g[PI_THEME_KEY];
	const prevOld = g[PI_THEME_KEY_OLD];
	g[PI_THEME_KEY] = next;
	g[PI_THEME_KEY_OLD] = next;
	return () => {
		g[PI_THEME_KEY] = prev;
		g[PI_THEME_KEY_OLD] = prevOld;
	};
}

const ui = { requestRender() {} } as never;

test("stripPanelBg strips only matching outer theme panel wrappers and leaves inner ANSI untouched", () => {
	const darkLike = new Theme(
		{ text: "#ffffff", muted: "#778899", thinkingXhigh: "#998877", accent: "#f2a7c6" } as never,
		{
			selectedBg: "#222222",
			userMessageBg: "#1a345c",
			customMessageBg: "#332244",
			toolPendingBg: "#2a2a30",
			toolSuccessBg: "#1e381e",
			toolErrorBg: "#4a1e24",
		} as never,
		"truecolor",
	);
	const restore = setGlobalThemeForTest(darkLike);
	try {
		const userWrappers = collectPanelBgWrappers(USER_MESSAGE_BG_TOKENS, darkLike);
		assert.equal(userWrappers.length, 1);
		assert.equal(userWrappers[0]!.open, "\x1b[48;2;26;52;92m");
		assert.equal(userWrappers[0]!.close, "\x1b[49m");
		assert.notEqual(panelBgSignature(userWrappers), "");

		// Standard Pi Box/Markdown row: strips outer bg wrapper, preserves inner fg & inner bg.
		const wrapped = `${userWrappers[0]!.open} \x1b[31mred\x1b[39m \x1b[41minner bg\x1b[49m   ${userWrappers[0]!.close}`;
		assert.equal(stripPanelBg(wrapped, userWrappers), " \x1b[31mred\x1b[39m \x1b[41minner bg\x1b[49m   ");

		// Unrelated background sequence on a self-rendered line is untouched.
		const customSelf = "\x1b[41mcritical alert\x1b[49m";
		assert.equal(stripPanelBg(customSelf, userWrappers), customSelf);

		// Single-layer strip: an inner identical bg token inside an outer wrapper survives.
		const doubleWrapped = `${userWrappers[0]!.open}${userWrappers[0]!.open}inner${userWrappers[0]!.close}${userWrappers[0]!.close}`;
		assert.equal(
			stripPanelBg(doubleWrapped, userWrappers),
			`${userWrappers[0]!.open}inner${userWrappers[0]!.close}`,
		);

		// Transparent sakura-macaron theme emits no panel wrappers (zero-allocation fast path).
		const sakura = loadSakuraTheme("truecolor");
		const restoreSakura = setGlobalThemeForTest(sakura);
		try {
			const sakuraWrappers = collectPanelBgWrappers(TOOL_PANEL_BG_TOKENS, sakura);
			assert.equal(sakuraWrappers.length, 0);
			assert.equal(panelBgSignature(sakuraWrappers), "");
		} finally {
			restoreSakura();
		}

		// 256color indexed panel backgrounds are also captured and stripped.
		const indexed = new Theme(
			{ text: 15, muted: 245, thinkingXhigh: 141 } as never,
			{
				selectedBg: 237,
				userMessageBg: 24,
				customMessageBg: 53,
				toolPendingBg: 236,
				toolSuccessBg: 22,
				toolErrorBg: 52,
			} as never,
			"256color",
		);
		const restore256 = setGlobalThemeForTest(indexed);
		try {
			const wrappers256 = collectPanelBgWrappers(TOOL_PANEL_BG_TOKENS, indexed);
			assert.equal(wrappers256.length, 3);
			assert.equal(stripPanelBg("\x1b[48;5;22m ok   \x1b[49m", wrappers256), " ok   ");
		} finally {
			restore256();
		}

		// Throwing mock themes fail safe without throwing.
		const broken = {
			bg() {
				throw new Error("boom");
			},
		} as unknown as Theme;
		const restoreBroken = setGlobalThemeForTest(broken);
		try {
			assert.deepEqual(collectPanelBgWrappers(USER_MESSAGE_BG_TOKENS, broken), []);
		} finally {
			restoreBroken();
		}
	} finally {
		restore();
	}
});

test("framed user messages and tool cards stay transparent on dark, light, and custom solid-panel themes", () => {
	const stockUserRender = UserMessageComponent.prototype.render;
	const stockToolRender = ToolExecutionComponent.prototype.render;
	let config = mergeConfig({});
	let currentTheme: Theme | undefined;
	const cleanupUser = installUserMessageStyle(() => currentTheme, () => config);
	const cleanupTool = installToolExecutionStyle(() => currentTheme);

	try {
		for (const themeName of ["dark", "light"] as const) {
			initTheme(themeName);
			currentTheme = (globalThis as Record<symbol, unknown>)[PI_THEME_KEY] as Theme;

			// User message: normal (both colorSources) and copyFriendly modes.
			for (const colorSource of ["theme", "terminal"] as const) {
				for (const copyFriendly of [false, true] as const) {
					config = mergeConfig({
						colorSources: { userMessages: colorSource },
						features: { copyFriendly },
					});
					const user = new UserMessageComponent("Check the build output\n\n- `code` item\n\n```ts\nconst ok = 1;\n```");
					const stock = stockUserRender.call(user, 60);
					assert.ok(
						stock.some((line) => BG_SGR.test(line)),
						`${themeName}: stock UserMessageComponent paints solid userMessageBg`,
					);
					const rendered = user.render(60);
					assert.ok(rendered.length >= 5);
					assert.ok(rendered[1]!.startsWith("\x1b]133;A\x07"), `${themeName}: OSC 133;A preserved`);
					assert.ok(rendered.at(-2)!.startsWith("\x1b]133;B\x07\x1b]133;C\x07"), `${themeName}: OSC 133;B/C preserved`);
					for (const line of rendered) {
						assert.equal(
							BG_SGR.test(line),
							false,
							`${themeName}/${colorSource}/copyFriendly=${copyFriendly}: no solid bg fill in ${JSON.stringify(line)}`,
						);
						assert.ok(visibleWidth(line) <= 60);
					}
				}
			}

			// Tool cards: running (toolPendingBg), complete (toolSuccessBg), failed (toolErrorBg),
			// across real read, bash, edit (renderShell: "self"), and generic fallback (contentText).
			const readTool = new ToolExecutionComponent(
				"read",
				"r1",
				{ path: "README.md" },
				{},
				createReadToolDefinition(process.cwd()),
				ui,
				process.cwd(),
			);
			const bashTool = new ToolExecutionComponent(
				"bash",
				"b1",
				{ command: "ls -la" },
				{},
				createBashToolDefinition(process.cwd()),
				ui,
				process.cwd(),
			);
			const editTool = new ToolExecutionComponent(
				"edit",
				"e1",
				{ path: "README.md", edits: [{ oldText: "old", newText: "new" }] },
				{},
				createEditToolDefinition(process.cwd()),
				ui,
				process.cwd(),
			);
			const fallbackTool = new ToolExecutionComponent(
				"custom_mcp",
				"m1",
				{ query: "pi" },
				{},
				undefined,
				ui,
				process.cwd(),
			);

			const tools = [
				["read", readTool],
				["bash", bashTool],
				["edit", editTool],
				["fallback", fallbackTool],
			] as const;

			for (const [label, tool] of tools) {
				// 1. Running (toolPendingBg)
				assert.ok(
					stockToolRender.call(tool, 57).some((line) => BG_SGR.test(line)),
					`${themeName}/${label}/running: stock tool paints toolPendingBg`,
				);
				for (const line of tool.render(60)) {
					assert.equal(BG_SGR.test(line), false, `${themeName}/${label}/running: transparent interior`);
				}

				// 2. Complete (toolSuccessBg)
				tool.updateResult(
					{
						content: [{ type: "text", text: "ok line 1\nok line 2" }],
						...(label === "edit" ? { details: { diff: " 1 keep\n-2 old\n+2 new" } } : {}),
						isError: false,
					} as never,
					false,
				);
				assert.ok(
					stockToolRender.call(tool, 57).some((line) => BG_SGR.test(line)),
					`${themeName}/${label}/complete: stock tool paints toolSuccessBg`,
				);
				for (const line of tool.render(60)) {
					assert.equal(BG_SGR.test(line), false, `${themeName}/${label}/complete: transparent interior`);
				}

				// 3. Failed (toolErrorBg)
				tool.updateResult(
					{ content: [{ type: "text", text: "command failed" }], isError: true } as never,
					false,
				);
				assert.ok(
					stockToolRender.call(tool, 57).some((line) => BG_SGR.test(line)),
					`${themeName}/${label}/failed: stock tool paints toolErrorBg`,
				);
				for (const line of tool.render(60)) {
					assert.equal(BG_SGR.test(line), false, `${themeName}/${label}/failed: transparent interior`);
				}
			}
		}
	} finally {
		cleanupTool();
		cleanupUser();
		initTheme("dark");
	}
});

test("tool output's own ANSI background is preserved inside default-shell Box while Pi panel bg is stripped", () => {
	initTheme("dark");
	const darkTheme = (globalThis as Record<symbol, unknown>)[PI_THEME_KEY] as Theme;
	const cleanup = installToolExecutionStyle(() => darkTheme);
	try {
		const coloredOutput: Component = {
			render: () => ["\x1b[42mPASS\x1b[49m all green", "\x1b[48;2;255;0;0munclosed red bg"],
			invalidate() {},
		};
		const tool = new ToolExecutionComponent(
			"bash",
			"own-bg",
			{ command: "npm test" },
			{},
			{
				renderCall: () => new Text("❯ npm test", 0, 0),
				renderResult: () => coloredOutput,
			},
			ui,
			process.cwd(),
		);
		tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);

		const lines = tool.render(60);
		const panelBg = darkTheme.getBgAnsi("toolSuccessBg");
		assert.ok(panelBg.startsWith("\x1b[48;"), "dark toolSuccessBg is a solid RGB background");
		for (const line of lines) {
			assert.equal(line.includes(panelBg), false, `Pi toolSuccessBg stripped from ${JSON.stringify(line)}`);
		}
		const passLine = lines.find((line) => strip(line).includes("PASS all green"));
		assert.ok(passLine?.includes("\x1b[42mPASS\x1b[49m"), "tool's own green badge bg preserved");
		const unclosedLine = lines.find((line) => strip(line).includes("unclosed red bg"));
		assert.ok(unclosedLine?.includes("\x1b[48;2;255;0;0munclosed red bg"), "tool's own RGB bg preserved");
		assert.ok(unclosedLine?.includes("\x1b[0m"), "unclosed inner bg still resets before right rail");
	} finally {
		cleanup();
	}
});

test("live theme switches invalidate cached card frames and uninstalling restores stock panel fills", () => {
	const config = mergeConfig({});
	let currentTheme: Theme | undefined;
	const cleanupUser = installUserMessageStyle(() => currentTheme, () => config);
	const cleanupTool = installToolExecutionStyle(() => currentTheme);
	const user = new UserMessageComponent("theme switch prompt");
	const tool = new ToolExecutionComponent(
		"read",
		"switch-1",
		{ path: "a.ts" },
		{},
		createReadToolDefinition(process.cwd()),
		ui,
		process.cwd(),
	);
	tool.updateResult({ content: [{ type: "text", text: "hi" }], isError: false }, false);

	try {
		initTheme("dark");
		currentTheme = (globalThis as Record<symbol, unknown>)[PI_THEME_KEY] as Theme;
		const darkUser = user.render(60);
		const darkTool = tool.render(60);
		assert.equal(user.render(60), darkUser, "user card cached under dark theme");
		assert.equal(tool.render(60), darkTool, "tool card cached under dark theme");
		for (const line of [...darkUser, ...darkTool]) {
			assert.equal(BG_SGR.test(line), false);
		}

		// Switch to light theme live without calling component.invalidate() first.
		initTheme("light");
		currentTheme = (globalThis as Record<symbol, unknown>)[PI_THEME_KEY] as Theme;
		user.invalidate();
		tool.invalidate();
		const lightUser = user.render(60);
		const lightTool = tool.render(60);
		assert.notEqual(lightUser, darkUser, "user card repainted after dark -> light switch");
		assert.notEqual(lightTool, darkTool, "tool card repainted after dark -> light switch");
		for (const line of [...lightUser, ...lightTool]) {
			assert.equal(BG_SGR.test(line), false, "light theme panel fill also stripped");
		}

		// Switch to sakura-macaron (transparent theme).
		const sakura = loadSakuraTheme("truecolor");
		const restoreSakura = setGlobalThemeForTest(sakura);
		try {
			currentTheme = sakura;
			user.invalidate();
			tool.invalidate();
			const sakuraUser = user.render(60);
			const sakuraTool = tool.render(60);
			assert.notEqual(sakuraUser, lightUser);
			assert.notEqual(sakuraTool, lightTool);
			for (const line of [...sakuraUser, ...sakuraTool]) {
				assert.equal(BG_SGR.test(line), false, "sakura theme remains transparent");
			}
		} finally {
			restoreSakura();
		}
	} finally {
		cleanupTool();
		cleanupUser();
		initTheme("dark");
	}

	// After cleanup, Pi's stock rendering still paints dark theme backgrounds untouched.
	user.invalidate();
	tool.invalidate();
	assert.ok(user.render(60).some((line) => BG_SGR.test(line)), "stock user message restored");
	assert.ok(tool.render(60).some((line) => BG_SGR.test(line)), "stock tool execution restored");
});

test("custom extension messages stay transparent across dark/light/sakura theme switches and restore cleanly", () => {
	let currentTheme: Theme | undefined;
	const cleanupCustom = installCustomMessageStyle(() => currentTheme);
	const custom = new CustomMessageComponent({
		role: "custom",
		customType: "lsp-diagnostics",
		display: true,
		content: "Checked 1 file(s): 0 diagnostic(s), 0 clean, 1 error(s)",
		timestamp: 1,
	});

	try {
		initTheme("dark");
		currentTheme = (globalThis as Record<symbol, unknown>)[PI_THEME_KEY] as Theme;
		assert.ok(collectPanelBgWrappers(CUSTOM_MESSAGE_BG_TOKENS, currentTheme).length >= 1);
		const darkCustom = custom.render(60);
		for (const line of darkCustom) assert.equal(BG_SGR.test(line), false, "dark customMessageBg stripped");

		initTheme("light");
		currentTheme = (globalThis as Record<symbol, unknown>)[PI_THEME_KEY] as Theme;
		custom.invalidate();
		const lightCustom = custom.render(60);
		assert.notEqual(lightCustom, darkCustom);
		for (const line of lightCustom) assert.equal(BG_SGR.test(line), false, "light customMessageBg stripped");

		const sakura = loadSakuraTheme("truecolor");
		const restoreSakura = setGlobalThemeForTest(sakura);
		try {
			currentTheme = sakura;
			custom.invalidate();
			const sakuraCustom = custom.render(60);
			assert.notEqual(sakuraCustom, lightCustom);
			for (const line of sakuraCustom) assert.equal(BG_SGR.test(line), false);
		} finally {
			restoreSakura();
		}
	} finally {
		cleanupCustom();
		initTheme("dark");
	}

	custom.invalidate();
	assert.ok(custom.render(60).some((line) => BG_SGR.test(line)), "stock customMessageBg restored");
});
