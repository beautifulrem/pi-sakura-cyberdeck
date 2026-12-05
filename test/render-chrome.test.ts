import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	DynamicBorder,
	initTheme,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { Box } from "@earendil-works/pi-tui";
import {
	type Component,
	Container,
	getCapabilities,
	ScrollView,
	setCapabilities,
	type Terminal,
	Text,
	TuiAltScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { getColorMode, paintFg, setColorMode } from "../extensions/shared/color";
import { renderStyleForSource, safeThemeFg } from "../extensions/zentui/style";
import { renderSakuraFrameGradient } from "../extensions/zentui/gradient";
import type { PolishedTuiConfig } from "../extensions/zentui/config";
import {
	collectPanelBgWrappers,
	stripPanelBg,
	TOOL_PANEL_BG_TOKENS,
	USER_MESSAGE_BG_TOKENS,
} from "../extensions/zentui/panel-bg";
import { patchSelectorBorderStyle } from "../extensions/zentui/selector-border";
import {
	applyThinkingLabel,
	SAKURA_HIDDEN_THINKING_LABEL,
} from "../extensions/zentui/thinking-message";
import {
	formatCustomCardLabel,
	installCustomMessageStyle,
} from "../extensions/zentui/custom-message";
import {
	diffStats,
	frameBottom,
	frameTop,
	installToolExecutionStyle,
	mapCardMouseEvent,
} from "../extensions/zentui/tool-execution";
import { installUserMessageStyle } from "../extensions/zentui/user-message";

type AnyRecord = Record<string, any>;

const strip = (s: string) =>
	s.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

// Snapshot the stock prototype methods before any patch is installed.
const stockToolRender = ToolExecutionComponent.prototype.render;
const stockUserRender = UserMessageComponent.prototype.render;

const config = {
	features: { copyFriendly: false },
	icons: { rail: "▐" },
} as unknown as PolishedTuiConfig;

let activeTheme: Theme | undefined;
let cleanups: Array<() => void> = [];
before(() => {
	initTheme("dark");
	cleanups = [installToolExecutionStyle(() => activeTheme), installUserMessageStyle(() => activeTheme, () => config)];
});
after(() => {
	for (const cleanup of cleanups.reverse()) cleanup();
	assert.equal(ToolExecutionComponent.prototype.render, stockToolRender);
	assert.equal(UserMessageComponent.prototype.render, stockUserRender);
});

const ui = { requestRender() {} } as never;

function textComponent(text: string): Component {
	return new Text(text, 0, 0);
}

const TRICKY_BODY = [
	"ok looks like a status word",
	"Successfully sounds like success",
	"error: this is just output",
	"read_file is not a title",
	"    indented/path/like.ts",
	"\x1b[31mcolored\x1b[39m and trailing dots ...",
	"┌──────────┐",
	"───",
	"漢字かな交じり 🌸🎉 emoji",
].join("\n");

function makeTool(options: { body?: string; renderShell?: "default" | "self"; name?: string } = {}) {
	const body = options.body ?? TRICKY_BODY;
	return new ToolExecutionComponent(
		options.name ?? "read_file",
		"call-1",
		{ path: "a.ts" },
		{},
		{
			renderShell: options.renderShell,
			renderCall: (args: unknown) => textComponent(`read ${(args as AnyRecord).path}`),
			renderResult: () => textComponent(body),
		},
		ui,
		"/tmp",
	);
}

function finish(tool: ToolExecutionComponent, isError: boolean, text = "done", diff?: string) {
	tool.updateResult(
		{ content: [{ type: "text", text }], isError, ...(diff === undefined ? {} : { details: { diff } }) } as never,
		false,
	);
}

const BG_SGR = /\x1b\[(?:4[0-7]|48;|10[0-7])/;

test("tool card keeps Pi's body lines byte-for-byte inside the frame except stripping outer panel fill", () => {
	const tool = makeTool();
	finish(tool, false);
	const width = 60;
	const inner = stockToolRender.call(tool, width - 3);
	const out = tool.render(width);
	const bgWrappers = collectPanelBgWrappers(TOOL_PANEL_BG_TOKENS, activeTheme);
	assert.ok(bgWrappers.length > 0, "dark theme defines solid tool panel backgrounds");

	assert.equal(out[0], "", "Pi's spacer row stays above the frame");
	assert.equal(out.length, inner.length + 2, "only a title row and a bottom row are added");
	assert.match(strip(out[1]!), /^╭─ ✓ READ FILE · COMPLETE ─+╮$/);
	assert.match(strip(out.at(-1)!), /^╰─+╯$/);
	for (let i = 1; i < inner.length; i++) {
		const line = out[i + 1]!;
		const expectedBody = stripPanelBg(inner[i]!, bgWrappers);
		assert.equal(BG_SGR.test(line), false, `body line ${i} has no solid panel background fill`);
		assert.ok(line.includes(expectedBody), `body line ${i} content and foreground ANSI unchanged`);
		assert.equal(strip(line), `┃ ${strip(inner[i]!)}│`);
	}
	const plainBody = out.map(strip).join("\n");
	for (const expected of ["ok looks like", "Successfully sounds", "error: this is", "    indented/path", "trailing dots ...", "┌──────────┐"]) {
		assert.ok(plainBody.includes(expected), `kept: ${expected}`);
	}
	assert.ok(!/[✓×›]\s*(?:ok|Successfully|error)/.test(plainBody), "no injected status glyphs");
});

test("tool status comes from component state, not body text", () => {
	const failed = makeTool({ body: "Successfully wrote everything" });
	finish(failed, true);
	assert.match(strip(failed.render(50)[1]!), /× READ FILE · FAILED/);

	const ok = makeTool({ body: "error: looks bad but is fine" });
	finish(ok, false);
	assert.match(strip(ok.render(50)[1]!), /✓ READ FILE · COMPLETE/);

	const running = makeTool();
	assert.match(strip(running.render(50)[1]!), /◆ READ FILE · RUNNING/);
	running.updateResult({ content: [{ type: "text", text: "partial" }], isError: false }, true);
	assert.match(strip(running.render(50)[1]!), /RUNNING/);
});

test("expanded tool output is not capped", () => {
	const long = Array.from({ length: 450 }, (_, i) => `line ${i}`).join("\n");
	const tool = makeTool({ body: long });
	finish(tool, false);
	(tool as unknown as { setExpanded(v: boolean): void }).setExpanded(true);
	const inner = stockToolRender.call(tool, 77);
	const out = tool.render(80);
	assert.equal(out.length, inner.length + 2);
	assert.ok(strip(out.join("\n")).includes("line 449"));
});

test("settled tool card is cached (same array while nothing changed)", () => {
	const tool = makeTool();
	finish(tool, false);
	const first = tool.render(70);
	assert.equal(tool.render(70), first);
	assert.notEqual(tool.render(71), first);
	finish(tool, true);
	const failed = tool.render(71);
	assert.match(strip(failed[1]!), /FAILED/);
});

test("diff tools add +N −M from the result diff, not from rendered text", () => {
	assert.deepEqual(diffStats("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n+extra"), { added: 2, removed: 1 });
	assert.equal(diffStats(""), undefined);
	assert.equal(diffStats(undefined), undefined);
	assert.deepEqual(diffStats("@@ -1 +1 @@\n---old\n+++new"), { added: 1, removed: 1 });
	assert.deepEqual(diffStats("--- a/x\n+++ b/x\n@@ -1 +1 @@\n---old\n+++new\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-a\n+b"), { added: 2, removed: 2 });

	const tool = makeTool({ name: "edit" });
	finish(tool, false, "ok", "--- a/x\n+++ b/x\n@@\n-a\n+b\n+c");
	assert.match(strip(tool.render(60)[1]!), /^╭─ ✓ EDIT · \+2 −1 · COMPLETE ─+╮$/);

	const plain = makeTool({ name: "bash" });
	finish(plain, false);
	assert.match(strip(plain.render(60)[1]!), /^╭─ ✓ BASH · COMPLETE ─+╮$/);
});

test("tool titles use one continuous frame gradient across borders, status words and diff counts", () => {
	const previous = getColorMode();
	try {
		activeTheme = new Theme({ error: "#010203", success: "#040506", toolTitle: "#070809", muted: "#778899", text: "#ffffff", thinkingXhigh: "#998877" } as never, { selectedBg: "#111111" } as never, "truecolor");
		const running = makeTool({ name: "bash" });
		const complete = makeTool({ name: "bash" });
		finish(complete, false);
		const failed = makeTool({ name: "bash" });
		finish(failed, true);
		const edit = makeTool({ name: "edit", renderShell: "self" });
		finish(edit, false, "ok", "@@ -1 +1,2 @@\n-old\n+new\n+extra");
		const cases = [
			[running, "◆ BASH · RUNNING"], [complete, "✓ BASH · COMPLETE"],
			[failed, "× BASH · FAILED"], [edit, "✓ EDIT · +2 −1 · COMPLETE"],
		] as const;
		for (const mode of ["truecolor", "256color", "none"] as const) {
			setColorMode(mode);
			for (const width of [12, 24, 60, 120]) {
				for (const [tool, label] of cases) {
					const lines = tool.render(width);
					assert.equal(lines[1], renderSakuraFrameGradient(frameTop(label, width)), `${mode}/${width}/${label}`);
					assert.equal(lines.at(-1), renderSakuraFrameGradient(frameBottom(width)));
					assert.equal(visibleWidth(lines[1]!), width);
					assert.equal(tool.render(width), lines, "unchanged cards remain cached");
				}
			}
		}
	} finally {
		activeTheme = undefined;
		setColorMode(previous);
	}
});

test("semantic chrome follows theme changes and pack colors honor NO_COLOR", () => {
	const previous = getColorMode();
	const sources = config.colorSources;
	try {
		setColorMode("truecolor");
		activeTheme = new Theme({ error: "#010203", accent: "#112233", borderMuted: "#334455", muted: "#778899", text: "#ffffff", thinkingXhigh: "#998877" } as never, { selectedBg: "#111111" } as never, "truecolor");
		const failed = makeTool({ name: "bash" });
		finish(failed, true);
		const first = failed.render(60);
		assert.equal(first[1], renderSakuraFrameGradient(frameTop("× BASH · FAILED", 60)));
		assert.ok(first[2]!.startsWith(activeTheme.fg("error", "┃ ")));
		assert.ok(first[2]!.endsWith("\x1b[38;2;159;211;242m│\x1b[39m"), "right rail matches sky-blue right corner");
		activeTheme = new Theme({ error: "#030201", accent: "#221133", borderMuted: "#443355", muted: "#778899", text: "#ffffff", thinkingXhigh: "#998877" } as never, { selectedBg: "#111111" } as never, "truecolor");
		const repainted = failed.render(60);
		assert.notEqual(repainted, first, "theme changes invalidate settled chrome");
		assert.equal(repainted[1], first[1], "theme changes affect the status rail, not the brand-gradient title");
		assert.ok(repainted[2]!.startsWith(activeTheme.fg("error", "┃ ")));
		config.colorSources = { userMessages: "theme" } as never;
		const user = new UserMessageComponent("hello");
		const themed = user.render(60);
		assert.equal(themed[0], renderSakuraFrameGradient("─".repeat(60)));
		assert.ok(themed.some((line) => line.startsWith(activeTheme!.fg("accent", `${config.icons.rail} `))), "rail follows the active theme");
		config.colorSources = { userMessages: "terminal" } as never;
		const terminal = user.render(60);
		assert.notEqual(terminal, themed, "color source toggle repaints cached rails");
		assert.equal(terminal[0], themed[0], "color source never replaces the gradient border");
		setColorMode("none");
		assert.equal(safeThemeFg(activeTheme, "error", "label"), "label");
		assert.equal(renderStyleForSource(activeTheme, "theme", "error", "label"), "label");
	} finally {
		activeTheme = undefined;
		config.colorSources = sources;
		setColorMode(previous);
	}
});

test("running tool cards keep a sky-blue left rail even when theme toolTitle is white/neutral", () => {
	const previous = getColorMode();
	try {
		activeTheme = new Theme(
			{
				error: "#ff4455",
				success: "#22cc66",
				toolTitle: "#ffffff",
				muted: "#778899",
				text: "#ffffff",
				thinkingXhigh: "#998877",
			} as never,
			{ selectedBg: "#111111" } as never,
			"truecolor",
		);
		const running = makeTool({ name: "subagent" });
		setColorMode("truecolor");
		const truecolorLines = running.render(60);
		assert.ok(
			truecolorLines[2]!.startsWith(paintFg([159, 211, 242], "┃ ", "truecolor")),
			"running left rail must be sky blue (#9FD3F2) in truecolor",
		);
		assert.equal(
			truecolorLines[2]!.startsWith(activeTheme.fg("toolTitle", "┃ ")),
			false,
			"running left rail must not inherit neutral/white toolTitle",
		);

		setColorMode("256color");
		const color256Lines = running.render(60);
		assert.notEqual(color256Lines, truecolorLines, "color mode switch invalidates running card cache");
		assert.ok(
			color256Lines[2]!.startsWith(paintFg([159, 211, 242], "┃ ", "256color")),
			"running left rail must use 256-color sky blue",
		);

		setColorMode("none");
		const noColorLines = running.render(60);
		assert.ok(noColorLines[2]!.startsWith("┃ "), "running left rail honors NO_COLOR");

		setColorMode("truecolor");
		finish(running, false);
		const doneLines = running.render(60);
		assert.ok(
			doneLines[2]!.startsWith(activeTheme.fg("success", "┃ ")),
			"completed left rail still follows theme success",
		);
	} finally {
		activeTheme = undefined;
		setColorMode(previous);
	}
});

test("self-rendered tools (e.g. edit) are framed too", () => {
	const tool = makeTool({ renderShell: "self" });
	finish(tool, false);
	const width = 60;
	const inner = stockToolRender.call(tool, width - 3);
	const out = tool.render(width);
	assert.equal(out.length, inner.length + 2, "title row and bottom row are added");
	assert.match(strip(out[1]!), /^╭─ ✓ READ FILE · COMPLETE ─+╮$/);
	assert.match(strip(out.at(-1)!), /^╰─+╯$/);
	for (let i = 1; i < inner.length; i++) {
		assert.equal(strip(out[i + 1]!), `┃ ${strip(inner[i]!)}│`, `body line ${i} wrapped, not rewritten`);
	}
});

test("tool and user cards never exceed the requested width (CJK/emoji)", () => {
	const tool = makeTool({ body: `${"漢🌸".repeat(40)}\n${"x".repeat(200)}` });
	finish(tool, false);
	const user = new UserMessageComponent(`${"日本語🎉".repeat(30)}\n\n1) item`);
	for (let width = 12; width <= 90; width += 7) {
		for (const line of tool.render(width)) assert.ok(visibleWidth(line) <= width, `tool @${width}`);
		for (const line of user.render(width)) assert.ok(visibleWidth(line) <= width, `user @${width}`);
	}
});

test("fullscreen click on the framed body still toggles expansion; frame rows are inert", () => {
	const tool = makeTool({ body: Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n") });
	finish(tool, false);
	const width = 60;
	const out = tool.render(width);
	const state = tool as unknown as { expanded: boolean };
	const event = (y: number, x = 10) => ({
		type: "click" as const,
		button: "left" as const,
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height: out.length,
		shift: false,
		alt: false,
		ctrl: false,
	});

	assert.equal(tool.handleMouse(event(1)), undefined, "title row");
	assert.equal(tool.handleMouse(event(out.length - 1)), undefined, "bottom row");
	assert.equal(tool.handleMouse(event(4, 0)), undefined, "rail column");
	assert.equal(state.expanded, false);

	const row = out.findIndex((line) => strip(line).includes("row 3"));
	assert.ok(row > 1);
	const result = tool.handleMouse(event(row));
	assert.ok(result, "click handled by Pi's result region");
	assert.equal(state.expanded, true);
});

test("user message keeps Pi's markdown options, transforms and OSC 133 markers with transparent interior", () => {
	const text = "1) first\n2) second\n\n\\*not emphasis\\*";
	const user = new UserMessageComponent(text);
	const width = 50;
	const out = user.render(width);
	const inner = stockUserRender.call(user, width - 2);
	const bgWrappers = collectPanelBgWrappers(USER_MESSAGE_BG_TOKENS, activeTheme);
	assert.ok(bgWrappers.length > 0, "dark theme defines solid userMessageBg");

	assert.equal(out.length, inner.length + 2);
	assert.match(strip(out[0]!), /^─{50}$/);
	assert.match(strip(out.at(-1)!), /^─{50}$/);
	const osc133 = /^(?:\x1b\]133;[ABC]\x07)+/;
	for (let i = 0; i < inner.length; i++) {
		// Pi's leading OSC 133 markers move in front of the rail; outer panel fill is stripped and the rest passes through.
		const markers = osc133.exec(inner[i]!)?.[0] ?? "";
		const expectedBody = stripPanelBg(inner[i]!.slice(markers.length), bgWrappers);
		assert.equal(BG_SGR.test(out[i + 1]!), false, `inner line ${i} has no solid panel background fill`);
		assert.ok(out[i + 1]!.startsWith(markers), `inner line ${i} keeps its prompt markers first`);
		assert.ok(out[i + 1]!.endsWith(expectedBody), `inner line ${i} passed through`);
		assert.equal(strip(out[i + 1]!), `▐ ${strip(inner[i]!)}`);
	}
	const plain = out.map(strip).join("\n");
	assert.ok(plain.includes("1) first"), "ordered list marker preserved");
	assert.ok(plain.includes("*not emphasis*") || plain.includes("\\*not emphasis\\*"));
	assert.ok(out[1]!.startsWith("\x1b]133;A\x07"));
	assert.ok(out.at(-2)!.startsWith("\x1b]133;B\x07\x1b]133;C\x07"));
	assert.equal(user.render(width), out, "cached while unchanged");
});

test("user message honours copy-friendly mode (no rail, full-width transparent body)", () => {
	const copyConfig = { features: { copyFriendly: true }, icons: { rail: "▐" } } as unknown as PolishedTuiConfig;
	const cleanup = installUserMessageStyle(undefined, () => copyConfig);
	try {
		const user = new UserMessageComponent("hello");
		const out = user.render(40);
		const inner = stockUserRender.call(user, 40);
		const bgWrappers = collectPanelBgWrappers(USER_MESSAGE_BG_TOKENS);
		const osc133 = /^(?:\x1b\]133;[ABC]\x07)+/;
		const expected = inner.map((line) => {
			const markers = osc133.exec(line)?.[0] ?? "";
			return `${markers}${stripPanelBg(line.slice(markers.length), bgWrappers)}`;
		});
		assert.deepEqual(out.slice(1, -1), expected);
		for (const row of out.slice(1, -1)) {
			assert.equal(BG_SGR.test(row), false, "copy-friendly user message keeps transparent interior");
		}
	} finally {
		cleanup();
		cleanups[1] = installUserMessageStyle(() => activeTheme, () => config);
	}
});

test("selector border only recolors DynamicBorder rows at first/last position", () => {
	class FakeSelector extends Container {
		constructor(first: Component, last: Component) {
			super();
			this.addChild(first);
			this.addChild(new Text("───", 0, 0));
			this.addChild(last);
		}
	}
	const cleanup = patchSelectorBorderStyle(FakeSelector.prototype);
	try {
		const bordered = new FakeSelector(new DynamicBorder(), new DynamicBorder()).render(20);
		assert.match(strip(bordered[0]!), /^─{20}$/);
		assert.ok(bordered[0]!.includes("\x1b[38;"), "gradient applied");
		assert.equal(strip(bordered[1]!).trim(), "───");
		assert.ok(!bordered[1]!.includes("\x1b[38;2;242"), "middle content untouched");

		const plain = new FakeSelector(new Text("─────", 0, 0), new Text("x", 0, 0));
		const stock = Container.prototype.render.call(plain, 20);
		assert.deepEqual(plain.render(20), stock, "non-DynamicBorder rows stay stock");
	} finally {
		cleanup();
	}
});

test("thinking label uses the public setHiddenThinkingLabel API and fails safe", () => {
	const calls: Array<string | undefined> = [];
	applyThinkingLabel({ ui: { setHiddenThinkingLabel: (label?: string) => calls.push(label) } });
	applyThinkingLabel({ ui: { setHiddenThinkingLabel: (label?: string) => calls.push(label) } }, false);
	assert.equal(strip(calls[0] ?? ""), SAKURA_HIDDEN_THINKING_LABEL);
	assert.equal(calls[1], undefined);
	assert.equal(calls.length, 2);
	assert.doesNotThrow(() => applyThinkingLabel({ ui: {} }));
	assert.doesNotThrow(() => applyThinkingLabel({}));
	assert.doesNotThrow(() =>
		applyThinkingLabel({
			ui: {
				setHiddenThinkingLabel() {
					throw new Error("unsupported");
				},
			},
		}),
	);
});

// 1x1 PNG
const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function finishWithImage(tool: ToolExecutionComponent) {
	tool.updateResult(
		{
			content: [
				{ type: "text", text: "Read image file [image/png]" },
				{ type: "image", data: PNG_1X1, mimeType: "image/png" },
			],
			isError: false,
		} as never,
		false,
	);
}

test("image results are framed on every terminal; image rows only gain the left rail", () => {
	const original = getCapabilities();
	try {
		for (const images of [null, "kitty", "iterm2"] as const) {
			setCapabilities({ ...original, images });
			for (const renderShell of ["default", "self"] as const) {
				const tool = makeTool({ renderShell, body: "Read image file [image/png]" });
				finishWithImage(tool);
				const width = 60;
				const inner = stockToolRender.call(tool, width - 3);
				const out = tool.render(width);
				const label = `${images ?? "no-images"}/${renderShell}`;

				assert.equal(out.length, inner.length + 2, `${label}: title and bottom rows added`);
				assert.match(strip(out[1]!), /^╭─ ✓ READ FILE · COMPLETE ─+╮$/, label);
				assert.match(strip(out.at(-1)!), /^╰─+╯$/, label);
				// Expected image rows come from the stock output and the protocol under test, not from
				// the renderer's own classifier.
				const protocolPrefix = images === "kitty" ? "\x1b_G" : images === "iterm2" ? "\x1b]1337;File=" : undefined;
				const isImageRow = (line: string) => protocolPrefix !== undefined && line.includes(protocolPrefix);
				const imageRows = inner.filter(isImageRow);
				assert.equal(imageRows.length, images ? 1 : 0, `${label}: Pi drew the image as expected`);
				const bgWrappers = collectPanelBgWrappers(TOOL_PANEL_BG_TOKENS, activeTheme);
				for (let i = 1; i < inner.length; i++) {
					const line = out[i + 1]!;
					if (isImageRow(inner[i]!)) {
						assert.ok(line.endsWith(inner[i]!), `${label}: image row ${i} passed through untouched`);
						assert.equal(strip(line.slice(0, line.length - inner[i]!.length)), "┃ ", `${label}: left rail only`);
					} else {
						const expectedBody = stripPanelBg(inner[i]!, bgWrappers);
						assert.equal(visibleWidth(line), width, `${label}: row ${i} fills the card`);
						assert.ok(strip(line).startsWith("┃ ") && strip(line).endsWith("│"), `${label}: row ${i} has both rails`);
						assert.ok(line.includes(expectedBody), `${label}: row ${i} content unchanged`);
					}
				}
			}
		}
	} finally {
		setCapabilities(original);
	}
});

test("short text rows are padded so the right rail lines up", () => {
	// Pi's image spacer and the Kitty placeholder rows under a picture are "" (not padded).
	const original = getCapabilities();
	try {
		setCapabilities({ ...original, images: "kitty" });
		const tool = makeTool({ body: "Read image file [image/png]" });
		finishWithImage(tool);
		const width = 40;
		const inner = stockToolRender.call(tool, width - 3);
		const shortRows = inner
			.map((line, i) => [line, i] as const)
			.filter(([line, i]) => i > 0 && !line.includes("\x1b_G") && visibleWidth(line) < width - 3);
		assert.ok(shortRows.length > 0, "fixture has a body row narrower than the card");
		const card = tool.render(width);
		for (const [, i] of shortRows) {
			assert.equal(visibleWidth(card[i + 1]!), width, `row ${i} padded to the card width`);
			assert.ok(strip(card[i + 1]!).endsWith("│"), `row ${i} ends with the right rail`);
		}
	} finally {
		setCapabilities(original);
	}
});

test("rows wider than the card are clipped so the right rail stays inside", () => {
	const wide: Component = { render: () => ["x".repeat(200), "漢🌸".repeat(80)], invalidate() {} };
	const tool = new ToolExecutionComponent(
		"read_file",
		"call-wide",
		{ path: "a.ts" },
		{},
		{ renderShell: "self", renderCall: () => wide, renderResult: () => textComponent("ok") },
		ui,
		"/tmp",
	);
	finish(tool, false);
	for (const width of [20, 40, 61]) {
		const card = tool.render(width);
		for (const line of card.slice(1)) {
			assert.ok(visibleWidth(line) <= width, `width ${width}: ${visibleWidth(line)}`);
			assert.ok(/[│╮╯]$/.test(strip(line)), `width ${width}: row keeps its right edge`);
		}
	}
});

test("railLine resets unclosed SGR before padding/right rail and omits resets in NO_COLOR mode", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));

	const bgComp: Component = {
		render: () => ["\x1b[41mred bg unclosed", "\x1b[32mclosed\x1b[0m", "plain text"],
		invalidate() {},
	};
	const tool = new ToolExecutionComponent(
		"read_file",
		"call-sgr",
		{ path: "a.ts" },
		{},
		{ renderShell: "self", renderCall: () => bgComp, renderResult: () => textComponent("ok") },
		ui,
		"/tmp",
	);
	finish(tool, false);

	setColorMode("truecolor");
	const colored = tool.render(40);
	const unclosedRow = colored.find((l) => l.includes("red bg unclosed"))!;
	assert.ok(unclosedRow.includes("red bg unclosed\x1b[0m "), "unclosed SGR must reset before padding");
	const closedRow = colored.find((l) => l.includes("closed"))!;
	assert.ok(!closedRow.includes("\x1b[0m\x1b[0m"), "already-reset body must not duplicate reset");

	setColorMode("none");
	const plain = tool.render(40);
	const plainBgRow = plain.find((l) => l.includes("red bg unclosed"))!;
	assert.ok(!plainBgRow.includes("red bg unclosed\x1b[0m"), "NO_COLOR must not inject reset");
});

test("diffStats handles CRLF and empty context lines inside unified diff hunks", () => {
	const crlfDiff = [
		"--- a/first.ts",
		"+++ b/first.ts",
		"@@ -1,3 +1,3 @@",
		" before",
		"",
		"-old",
		"+new",
		"\\ No newline at end of file",
		"--- a/second.ts",
		"+++ b/second.ts",
		"@@ -1,1 +1,2 @@",
		" keep",
		"+added",
	].join("\r\n");
	assert.deepEqual(diffStats(crlfDiff), { added: 2, removed: 1 });
});

test("frameTop preserves grapheme clusters and tool/user/selector components guard invalid widths cleanly", () => {
	for (const width of [10, 15, 25, 40]) {
		const top = frameTop("TOOL 👨‍👩‍👧‍👦 🇯🇵", width);
		assert.equal(visibleWidth(top), width, `width=${width}: ${top}`);
		assert.ok(!top.includes("\u200d─"), "must never split a ZWJ grapheme cluster");
	}
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, 0.5]) {
		assert.equal(frameTop("TOOL", bad), "");
		assert.equal(frameBottom(bad), "");
	}

	const tool = makeTool({ body: "ok" });
	finish(tool, false);
	const user = new UserMessageComponent("hello", {
		paddingX: 0,
		paddingY: 0,
		codeBlockIndent: "  ",
	} as never);
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, 0.5]) {
		assert.deepEqual(tool.render(bad), [], `tool w=${String(bad)}`);
		assert.deepEqual(user.render(bad), [], `user w=${String(bad)}`);
	}
});

test("ToolExecutionComponent.handleMouse forwards captured drag and release across card chrome", () => {
	const received: Array<{ type: string; x: number; y: number }> = [];
	const tool = makeTool({ renderShell: "self", body: "drag target row" });
	finish(tool, false);
	const width = 50;
	const lines = tool.render(width);
	const bodyRow = lines.findIndex((line) => strip(line).includes("drag target row"));
	assert.ok(bodyRow > 1, `expected body row in card: ${lines.map(strip).join("\n")}`);

	// Hook the real selfRenderContainer on this instance so ToolExecutionComponent.handleMouse
	// itself returns { capture: true } and receives subsequent drag/release on rail cells (x=0).
	const container = (tool as unknown as {
		selfRenderContainer: { handleMouse: (e: { type: string; x: number; y: number }) => unknown };
	}).selfRenderContainer;
	container.handleMouse = (event) => {
		received.push({ type: event.type, x: event.x, y: event.y });
		return event.type === "press" ? { capture: true } : { handled: true };
	};

	const makeMouse = (type: "press" | "drag" | "release" | "move", x: number, y: number) => ({
		type,
		button: type === "move" ? ("none" as const) : ("left" as const),
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height: lines.length,
		shift: false,
		alt: false,
		ctrl: false,
	});

	// Press inside body captures mouse in tool-execution's WeakMap.
	const press = tool.handleMouse(makeMouse("press", 4, bodyRow));
	assert.equal(press?.capture, true);
	// Drag onto left rail (x=0) would normally be dropped by mapCardMouseEvent, but capture forwards it!
	tool.handleMouse(makeMouse("drag", 0, bodyRow));
	// Release onto left rail forwards and clears capture.
	tool.handleMouse(makeMouse("release", 0, bodyRow));
	// Move on left rail after release is dropped by the frame.
	assert.equal(tool.handleMouse(makeMouse("move", 0, bodyRow)), undefined);
	assert.deepEqual(received, [
		{ type: "press", x: 2, y: bodyRow - 2 },
		{ type: "drag", x: -2, y: bodyRow - 2 },
		{ type: "release", x: -2, y: bodyRow - 2 },
	]);

	// mapCardMouseEvent with active capture also maps events over the title row (y=1, x=0).
	const mappedTitleDrag = mapCardMouseEvent(
		makeMouse("drag", 0, 1),
		undefined,
		{ x: 2, y: 1, width: width - 3, height: lines.length - 2 },
	);
	assert.equal(mappedTitleDrag?.x, -2);
	assert.equal(mappedTitleDrag?.y, 0);
});

test("selector-border WeakMap frame cache preserves array reference identity and guards invalid widths", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	class MockSelector extends Container {
		private body = new Text("item 1", 0, 0);
		constructor() {
			super();
			this.addChild(new DynamicBorder());
			this.addChild(this.body);
			this.addChild(new DynamicBorder());
		}
		setBody(text: string) {
			this.body.setText(text);
		}
	}
	const cleanup = patchSelectorBorderStyle(MockSelector.prototype);
	t.after(cleanup);

	const selector = new MockSelector();
	const first = selector.render(30);
	assert.equal(selector.render(30), first, "unchanged selector returns identical cached array reference");

	const wider = selector.render(40);
	assert.notEqual(wider, first);
	assert.equal(selector.render(40), wider);

	setColorMode("256color");
	const mode256 = selector.render(40);
	assert.notEqual(mode256, wider);

	selector.setBody("item 2");
	const updated = selector.render(40);
	assert.notEqual(updated, mode256);

	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, 0.5]) {
		assert.deepEqual(selector.render(bad), [], `selector w=${String(bad)}`);
	}
});

function withCustomChrome(getRightInset: () => number, run: () => void): void {
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
	const customCleanups = [
		installToolExecutionStyle(() => activeTheme, getRightInset),
		installUserMessageStyle(() => activeTheme, () => config, getRightInset),
	];
	try {
		run();
	} finally {
		for (const cleanup of customCleanups.reverse()) cleanup();
		cleanups = [
			installToolExecutionStyle(() => activeTheme),
			installUserMessageStyle(() => activeTheme, () => config),
		];
	}
}

function makeFakeTerminal(columns: number, rows: number): Terminal {
	return {
		columns,
		rows,
		kittyProtocolActive: false,
		start() {},
		stop() {},
		async drainInput() {},
		write() {},
		moveBy() {},
		hideCursor() {},
		showCursor() {},
		clearLine() {},
		clearFromCursor() {},
		clearScreen() {},
		setTitle() {},
		setProgress() {},
		setProgramStatus() {},
	};
}

test("tool and user cards honor getRightInset, align mouse hit-testing, clamp at MIN_WIDTH, and invalidate cache", () => {
	let inset: unknown = 1;
	let shouldThrow = false;
	withCustomChrome(
		() => {
			if (shouldThrow) throw new Error("inset boom");
			return inset as number;
		},
		() => {
			const tool = makeTool({ body: Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n") });
			finish(tool, false);
			const user = new UserMessageComponent("aligned user message");

			const width = 60;
			const toolInset = tool.render(width);
			const userInset = user.render(width);
			assert.equal(visibleWidth(toolInset[1]!), 59, "tool top border reserves 1 column");
			assert.match(strip(toolInset[1]!), /^╭─ ✓ READ FILE · COMPLETE ─+╮$/);
			assert.equal(visibleWidth(toolInset.at(-1)!), 59, "tool bottom border reserves 1 column");
			assert.match(strip(toolInset.at(-1)!), /^╰─+╯$/);
			for (let i = 2; i < toolInset.length - 1; i++) {
				assert.equal(visibleWidth(toolInset[i]!), 59, `tool body row ${i} reserves 1 column`);
				assert.ok(strip(toolInset[i]!).endsWith("│"), `tool body row ${i} ends with right rail`);
			}
			assert.equal(strip(userInset[0]!), "─".repeat(59), "user top border aligns with tool card");
			assert.equal(strip(userInset.at(-1)!), "─".repeat(59), "user bottom border aligns with tool card");
			for (const line of userInset) assert.ok(visibleWidth(line) <= 59);

			// Cache identity holds while inset is unchanged, and invalidates immediately when inset changes.
			assert.equal(tool.render(width), toolInset);
			assert.equal(user.render(width), userInset);

			// Mouse hit-testing uses layout width (60), rejects right rail (58) and scrollbar gutter (59), accepts body.
			const bodyRow = toolInset.findIndex((line) => strip(line).includes("row 3"));
			assert.ok(bodyRow > 1);
			const clickAt = (x: number, y: number) => ({
				type: "click" as const,
				button: "left" as const,
				x,
				y,
				screenX: x,
				screenY: y,
				width,
				height: toolInset.length,
				shift: false,
				alt: false,
				ctrl: false,
			});
			const state = tool as unknown as { expanded: boolean };
			assert.equal(tool.handleMouse(clickAt(58, bodyRow)), undefined, "right rail column is inert");
			assert.equal(tool.handleMouse(clickAt(59, bodyRow)), undefined, "scrollbar gutter column is inert");
			assert.equal(state.expanded, false);
			assert.ok(tool.handleMouse(clickAt(10, bodyRow)), "body click toggles expansion under right inset");
			assert.equal(state.expanded, true);

			// Narrow MIN_WIDTH clamping: inset must not push card below MIN_WIDTH.
			const minTool = makeTool({ body: "tiny" });
			finish(minTool, false);
			assert.equal(visibleWidth(minTool.render(12)[1]!), 12, "tool clamps inset at MIN_WIDTH=12");
			assert.equal(strip(user.render(8)[0]!), "─".repeat(8), "user clamps inset at MIN_WIDTH=8");

			// Switching inset 1 -> 0 invalidates cached renders at the exact same width.
			inset = 0;
			const toolFull = tool.render(width);
			const userFull = user.render(width);
			assert.notEqual(toolFull, toolInset);
			assert.notEqual(userFull, userInset);
			assert.equal(visibleWidth(toolFull[1]!), 60);
			assert.equal(strip(userFull[0]!), "─".repeat(60));

			// Invalid / throwing inset getters fall back safely to 0.
			for (const bad of [-2, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
				inset = bad;
				assert.equal(visibleWidth(minTool.render(40)[1]!), 40);
			}
			shouldThrow = true;
			assert.equal(visibleWidth(minTool.render(40)[1]!), 40);
		},
	);
});

test("real TuiAltScreen + ScrollView auto scrollbar never overwrites tool card right borders", () => {
	const width = 60;
	const height = 14;
	let inset = 1;
	withCustomChrome(
		() => inset,
		() => {
			const doc = new Container();
			doc.addChild(new Text(Array.from({ length: 12 }, (_, i) => `history line ${i + 1}`).join("\n"), 0, 0));
			const user = new UserMessageComponent("Run search");
			const tool = makeTool({
				name: "web_search",
				body: "query 1\nquery 2\n2/2 queries",
			});
			finish(tool, false);
			doc.addChild(user);
			doc.addChild(tool);
			doc.addChild(new Text("after card", 0, 0));

			const scrollView = new ScrollView(doc, {
				follow: "end",
				primary: true,
				scrollbar: "auto",
			});
			const tui = new TuiAltScreen(makeFakeTerminal(width, height), false);
			tui.setLayoutRoot(scrollView);
			try {
				tui.start();
				// Initial render measures overflow; scroll up 1 row so transient auto scrollbar paints on col W - 1.
				tui.renderNow();
				scrollView.scrollBy(-1);
				tui.renderNow();
				assert.equal(scrollView.isScrollbarVisible, true, "transient auto scrollbar is visible");

				const autoScreen = tui.getScreenLines().map(strip);
				const userHairlines = autoScreen.filter((line) => line.startsWith("─".repeat(width - 1)));
				assert.equal(userHairlines.length, 2, `both user message hairlines align to col ${width - 2}`);
				for (const rule of userHairlines) {
					assert.match(rule[width - 1]!, /^[│┃█]$/, `scrollbar painted at col ${width - 1}: ${JSON.stringify(rule)}`);
				}
				const topRow = autoScreen.find((line) => line.startsWith("╭─"));
				const bottomRow = autoScreen.find((line) => line.startsWith("╰─"));
				assert.ok(topRow, `expected top border on screen:\n${autoScreen.join("\n")}`);
				assert.ok(bottomRow, `expected bottom border on screen:\n${autoScreen.join("\n")}`);
				assert.equal(visibleWidth(topRow), width);
				assert.equal(topRow[width - 2], "╮", `right top corner intact at col ${width - 2}: ${JSON.stringify(topRow)}`);
				assert.match(topRow[width - 1]!, /^[│┃█]$/, `scrollbar painted at col ${width - 1}: ${JSON.stringify(topRow)}`);
				assert.equal(visibleWidth(bottomRow), width);
				assert.equal(bottomRow[width - 2], "╯", `right bottom corner intact at col ${width - 2}: ${JSON.stringify(bottomRow)}`);
				assert.match(bottomRow[width - 1]!, /^[│┃█]$/, `scrollbar painted at col ${width - 1}: ${JSON.stringify(bottomRow)}`);

				const topIdx = autoScreen.indexOf(topRow);
				const bottomIdx = autoScreen.indexOf(bottomRow);
				assert.ok(bottomIdx > topIdx + 1);
				for (let row = topIdx + 1; row < bottomIdx; row++) {
					const line = autoScreen[row]!;
					assert.equal(visibleWidth(line), width);
					assert.ok(line.startsWith("┃ "), `body row ${row} keeps left rail: ${JSON.stringify(line)}`);
					assert.equal(line[width - 2], "│", `body row ${row} keeps right border at col ${width - 2}: ${JSON.stringify(line)}`);
					assert.match(line[width - 1]!, /^[│┃█]$/, `body row ${row} keeps scrollbar at col ${width - 1}: ${JSON.stringify(line)}`);
				}

				// Switching to Pi's "always" scrollbar (inset = 0) produces the exact same frame geometry.
				inset = 0;
				scrollView.setScrollbar("always");
				tui.invalidate();
				tui.renderNow();
				const alwaysScreen = tui.getScreenLines().map(strip);
				const alwaysTop = alwaysScreen.find((line) => line.startsWith("╭─"));
				const alwaysBottom = alwaysScreen.find((line) => line.startsWith("╰─"));
				assert.ok(alwaysTop && alwaysBottom);
				assert.equal(alwaysTop[width - 2], "╮");
				assert.match(alwaysTop[width - 1]!, /^[│┃█]$/);
				assert.equal(alwaysBottom[width - 2], "╯");
				assert.match(alwaysBottom[width - 1]!, /^[│┃█]$/);
			} finally {
				scrollView.setScrollbar("hidden");
				tui.stop({ preserveScreen: true });
			}
		},
	);
});

test("custom extension messages (e.g. [lsp-diagnostics]) render in transparent Sakura cards across themes, widths, and insets", () => {
	const previous = getColorMode();
	let customTheme: Theme | undefined;
	let inset = 0;
	const cleanup = installCustomMessageStyle(() => customTheme, () => inset);
	try {
		setColorMode("truecolor");
		initTheme("dark");
		customTheme = new Theme(
			{
				customMessageLabel: "#ff4466",
				customMessageText: "#f0e6f5",
				muted: "#778899",
				text: "#ffffff",
				thinkingXhigh: "#998877",
			} as never,
			{ customMessageBg: "#332244", selectedBg: "#111111" } as never,
			"truecolor",
		);

		const lsp = new CustomMessageComponent({
			role: "custom",
			customType: "lsp-diagnostics",
			display: true,
			content: [
				"Automatic LSP diagnostics after edits:",
				"",
				"Checked 1 file(s): 0 diagnostic(s), 0 clean, 1 error(s)",
				"",
				"typescript LSP unavailable for /workspace/project/extensions/zentui/tool-execution.ts",
				'Reason: command "typescript-language-server" not found',
				"Command: typescript-language-server",
				"Workspace: /workspace/project",
				"Hint: Install TypeScript LSP with: pnpm add -D typescript typescript-language-server",
			].join("\n"),
			timestamp: 1,
		});

		const first = lsp.render(76);
		assert.equal(first[0], "", "leading Pi Spacer(1) stays outside the frame");
		assert.equal(first[1], renderSakuraFrameGradient(frameTop("◇ LSP DIAGNOSTICS", 76)));
		assert.equal(first.at(-1), renderSakuraFrameGradient(frameBottom(76)));
		assert.equal(lsp.render(76), first, "unchanged custom message card stays cached");
		for (let i = 1; i < first.length; i++) {
			assert.equal(visibleWidth(first[i]!), 76, `row ${i} fits width`);
			assert.equal(/\x1b\[(?:4[0-7]|48;)/.test(first[i]!), false, `row ${i} strips customMessageBg`);
		}
		const skyLeftRail = paintFg([159, 211, 242], "┃ ", "truecolor");
		for (let i = 2; i < first.length - 1; i++) {
			assert.ok(
				first[i]!.startsWith(skyLeftRail),
				"custom message left rail stays neutral sky blue (#9FD3F2) instead of reddish theme token",
			);
			assert.equal(first[i]!.startsWith(customTheme.fg("customMessageLabel", "┃ ")), false);
			assert.ok(first[i]!.endsWith("\x1b[38;2;159;211;242m│\x1b[39m"));
		}
		const plainBody = first.slice(2, -1).map(strip).join("\n");
		assert.match(plainBody, /\[lsp-diagnostics\]/);
		assert.match(plainBody, /Automatic LSP diagnostics after edits:/);
		assert.match(plainBody, /typescript-language-server/);

		// Theme switch with a different panel background invalidates cache while keeping sky-blue rail.
		customTheme = new Theme(
			{
				customMessageLabel: "#cc3355",
				customMessageText: "#ffffff",
				muted: "#778899",
				text: "#ffffff",
				thinkingXhigh: "#998877",
			} as never,
			{ customMessageBg: "#223344", selectedBg: "#111111" } as never,
			"truecolor",
		);
		const rethemed = lsp.render(76);
		assert.notEqual(rethemed, first, "panel background change invalidates custom card cache");
		assert.ok(rethemed[2]!.startsWith(skyLeftRail));

		// 256color mode adapts the sky-blue left rail cleanly.
		setColorMode("256color");
		const color256Lines = lsp.render(76);
		assert.notEqual(color256Lines, rethemed);
		assert.ok(color256Lines[2]!.startsWith(paintFg([159, 211, 242], "┃ ", "256color")));
		setColorMode("truecolor");

		// Fullscreen auto-scrollbar right inset reserves 1 column cleanly.
		inset = 1;
		const insetLines = lsp.render(76);
		assert.notEqual(insetLines, rethemed);
		assert.equal(visibleWidth(insetLines[1]!), 75);
		assert.equal(visibleWidth(insetLines.at(-1)!), 75);
		for (let i = 2; i < insetLines.length - 1; i++) {
			assert.equal(visibleWidth(insetLines[i]!), 75);
		}
		inset = 0;

		// NO_COLOR strips ANSI from borders and rails.
		setColorMode("none");
		const plain = lsp.render(76);
		assert.equal(plain[1], frameTop("◇ LSP DIAGNOSTICS", 76));
		assert.ok(plain[2]!.startsWith("┃ "));
		assert.ok(plain[2]!.endsWith("│"));
	} finally {
		cleanup();
		setColorMode(previous);
		initTheme("dark");
	}
});

test("custom message cards robustly adapt custom plugin renderers, wide/unclosed ANSI, images, empty output, and hostile labels", () => {
	const previous = getColorMode();
	let customTheme: Theme | undefined;
	const cleanup = installCustomMessageStyle(() => customTheme);
	try {
		setColorMode("truecolor");

		// Hostile customType label sanitization.
		assert.equal(
			formatCustomCardLabel("\x1b[31m\x1b]8;;https://evil\x07lsp_diag-v2\x1b]8;;\x07\x1b[0m\u202e\ninfo"),
			"LSP DIAG V2 INFO",
		);
		assert.equal(formatCustomCardLabel("\x1b[31m\x1b[0m"), "MESSAGE");

		// Custom renderer returning raw wide lines, short lines, unclosed SGR, inner ANSI bg, and Kitty/iTerm2 images.
		const kitty = "\x1b_Ga=T,f=100;AAAA\x1b\\";
		const iterm = "\x1b]1337;File=inline=1:AAAA\x07";
		const custom = new CustomMessageComponent(
			{ role: "custom", customType: "plugin-widget", display: true, content: "", timestamp: 1 },
			() => ({
				render: () => [
					"short",
					"x".repeat(90),
					"\x1b[31munclosed red",
					"\x1b[41minner alert\x1b[49m",
					kitty,
					iterm,
				],
				invalidate() {},
			}),
		);
		const lines = custom.render(40);
		assert.equal(lines[0], "");
		assert.equal(lines[1], renderSakuraFrameGradient(frameTop("◇ PLUGIN WIDGET", 40)));
		assert.equal(lines.at(-1), renderSakuraFrameGradient(frameBottom(40)));
		assert.equal(visibleWidth(lines[2]!), 40, "short line padded to card width");
		assert.equal(visibleWidth(lines[3]!), 40, "overflowing plugin row clipped inside frame");
		assert.ok(lines[4]!.includes("\x1b[31munclosed red\x1b[0m"), "unclosed SGR reset before right rail");
		assert.ok(lines[5]!.includes("\x1b[41minner alert\x1b[49m"), "inner plugin ANSI background preserved");
		assert.ok(lines[6]!.endsWith(kitty) && !lines[6]!.endsWith("│"), "Kitty row keeps left rail only");
		assert.ok(lines[7]!.endsWith(iterm) && !lines[7]!.endsWith("│"), "iTerm2 row keeps left rail only");

		// Custom renderer using Box with toolErrorBg still gets transparent interior.
		const dark = new Theme(
			{ customMessageLabel: "#c7b8f5", error: "#ff8fa3", text: "#ffffff", muted: "#778899", thinkingXhigh: "#998877" } as never,
			{ toolErrorBg: "#4a1e24", customMessageBg: "#332244", selectedBg: "#111111" } as never,
			"truecolor",
		);
		customTheme = dark;
		const errBox = new CustomMessageComponent(
			{ role: "custom", customType: "diag-alert", display: true, content: "", timestamp: 1 },
			() => {
				const box = new Box(1, 1, (t) => dark.bg("toolErrorBg", t));
				box.addChild(new Text(dark.fg("error", "1 error found"), 0, 0));
				return box;
			},
		);
		const errLines = errBox.render(50);
		for (let i = 1; i < errLines.length; i++) {
			assert.equal(errLines[i]!.includes("\x1b[48;2;74;30;36m"), false, "outer toolErrorBg stripped");
		}
		assert.ok(errLines.some((l) => l.includes(dark.fg("error", "1 error found"))));

		// Spacer-only empty custom renderer does not draw a hollow card (patch still active).
		const empty = new CustomMessageComponent(
			{ role: "custom", customType: "silent-plugin", display: true, content: "", timestamp: 1 },
			() => ({ render: () => [], invalidate() {} }),
		);
		assert.deepEqual(empty.render(50), [""]);
		// Confirm the patch is indeed still installed for non-empty custom messages.
		const nonEmpty = new CustomMessageComponent(
			{ role: "custom", customType: "alive-plugin", display: true, content: "", timestamp: 1 },
			() => new Text("ok", 0, 0),
		);
		assert.equal(nonEmpty.render(50)[1], renderSakuraFrameGradient(frameTop("◇ ALIVE PLUGIN", 50)));

		// Interactive custom renderer drag capture forwards drag/release over frame rails and clears on release.
		const mouseLog: Array<{ type: string; x: number }> = [];
		const childComp = {
			render: () => ["interactive child"],
			invalidate() {},
			handleMouse: (e: { type: string; x: number }) => {
				mouseLog.push({ type: e.type, x: e.x });
				return e.type === "press" ? { capture: true } : { handled: true };
			},
		};
		const interactive = new CustomMessageComponent(
			{ role: "custom", customType: "child-capture", display: true, content: "", timestamp: 1 },
			() => childComp,
		);
		const interactiveLines = interactive.render(50);
		const mkEv = (type: "press" | "drag" | "release" | "move", x: number) => ({
			type,
			button: type === "move" ? "none" : "left",
			x,
			y: 2,
			screenX: x,
			screenY: 2,
			width: 50,
			height: interactiveLines.length,
		});
		const pressRes = interactive.handleMouse(mkEv("press", 5) as never) as { capture?: boolean } | undefined;
		assert.equal(pressRes?.capture, true);
		interactive.handleMouse(mkEv("drag", 0) as never);
		interactive.handleMouse(mkEv("release", 0) as never);
		assert.equal(interactive.handleMouse(mkEv("move", 0) as never), undefined);
		assert.deepEqual(mouseLog, [
			{ type: "press", x: 3 },
			{ type: "drag", x: -2 },
			{ type: "release", x: -2 },
		]);
	} finally {
		cleanup();
		setColorMode(previous);
	}
});

test("summary and skill cards are framed cleanly and remap mouse clicks to expand/collapse", () => {
	const previous = getColorMode();
	const cleanup = installCustomMessageStyle();
	try {
		setColorMode("truecolor");
		initTheme("dark");

		const branch = new BranchSummaryMessageComponent({
			role: "branchSummary",
			summary: "Branch details here",
			fromId: "a",
			timestamp: 1,
		});
		const compaction = new CompactionSummaryMessageComponent({
			role: "compactionSummary",
			summary: "Compacted details here",
			tokensBefore: 12000,
			timestamp: 1,
		});
		const skill = new SkillInvocationMessageComponent({
			name: "deep-research",
			location: "/tmp/deep-research/SKILL.md",
			content: "Skill prompt body",
			userMessage: "",
		});

		const branchLines = branch.render(60);
		assert.equal(branchLines[0], renderSakuraFrameGradient(frameTop("◇ BRANCH", 60)));
		assert.equal(branchLines.at(-1), renderSakuraFrameGradient(frameBottom(60)));
		for (const l of branchLines) assert.equal(/\x1b\[(?:4[0-7]|48;)/.test(l), false);

		const compLines = compaction.render(60);
		assert.equal(compLines[0], renderSakuraFrameGradient(frameTop("◇ COMPACTION", 60)));
		assert.equal(compLines.at(-1), renderSakuraFrameGradient(frameBottom(60)));

		const skillLines = skill.render(60);
		assert.equal(skillLines[0], renderSakuraFrameGradient(frameTop("◇ SKILL · DEEP RESEARCH", 60)));
		assert.equal(skillLines.at(-1), renderSakuraFrameGradient(frameBottom(60)));

		// Clicking top border or left rail does not toggle skill expansion.
		assert.equal((skill as unknown as { expanded: boolean }).expanded, false);
		assert.equal(
			skill.handleMouse({ type: "click", button: "left", x: 5, y: 0, width: 60, height: skillLines.length } as never),
			undefined,
		);
		assert.equal(
			skill.handleMouse({ type: "click", button: "left", x: 0, y: 2, width: 60, height: skillLines.length } as never),
			undefined,
		);
		assert.equal((skill as unknown as { expanded: boolean }).expanded, false);

		// Clicking inside the framed body toggles expansion through remapped coordinates.
		const hit = skill.handleMouse({
			type: "click",
			button: "left",
			x: 6,
			y: 2,
			width: 60,
			height: skillLines.length,
		} as never) as { handled?: boolean } | undefined;
		assert.equal(hit?.handled, true);
		assert.equal((skill as unknown as { expanded: boolean }).expanded, true);
		const expandedLines = skill.render(60);
		assert.ok(expandedLines.map(strip).join("\n").includes("Skill prompt body"));
	} finally {
		cleanup();
		setColorMode(previous);
		initTheme("dark");
	}
});

