import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters as strip } from "node:util";
import * as host from "@earendil-works/pi-coding-agent";
import { initTheme, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { getColorMode, setColorMode } from "../extensions/shared/color";
import { registerShellCallRenderer } from "../extensions/zentui/shell-call";
import { installToolExecutionStyle } from "../extensions/zentui/tool-execution";

type CallContext = Parameters<NonNullable<NonNullable<ReturnType<ToolRendererResolver>>["renderCall"]>>[2];
initTheme("dark");
const theme = { fg: (_role: string, text: string) => text } as never;

function setup() {
	let resolver!: ToolRendererResolver;
	let enabled = true;
	let nativeCalls = 0;
	const result = () => new Text("native Warning/Error output", 0, 0);
	const original = {
		renderCall: () => { nativeCalls++; return new Text("$ native", 0, 0); },
		renderResult: result,
	};
	registerShellCallRenderer({ registerToolRenderer(fn: ToolRendererResolver) { resolver = fn; } } as never, () => enabled);
	const renderers = resolver("bash", () => original)!;
	const context = { expanded: false, state: {}, keyHint: () => "\x1b[32mCUSTOM-KEY\x1b[39m to expand" } as unknown as CallContext;
	return { resolver, original, renderers, context, nativeCalls: () => nativeCalls, disable: () => { enabled = false; } };
}

test("shell command uses ❯, native syntax, timeout, wrapping and expansion without touching results", (t) => {
	const oldMode = getColorMode();
	t.after(() => setColorMode(oldMode));
	setColorMode("none");
	const h = setup();
	assert.equal(h.renderers.renderResult, h.original.renderResult, "native output renderer stays untouched");
	assert.equal(h.resolver("edit", () => h.original), h.original);
	const command = "cd pi-sakura-cyberdeck && npm run typecheck && npm test";
	const args = { command, timeout: 120 };
	const component = h.renderers.renderCall!(args, theme, h.context);
	assert.equal(component.render(120).map(strip).join("\n"), `❯ ${command} (timeout 120s)`);
	assert.equal(h.nativeCalls(), 1, "native timer/state initialization still runs");
	const long = { command: "printf '%s\\n' \"$HOME\" && echo 中文 👨‍👩‍👧‍👦\n".repeat(20) };
	const folded = h.renderers.renderCall!(long, theme, { ...h.context, lastComponent: component });
	const cachedPreview = folded.render(50);
	assert.equal(folded.render(50), cachedPreview, "unchanged command rows reuse wrapped output");
	assert.doesNotMatch(cachedPreview.join("\n"), /\x1b/, "NO_COLOR also applies to host-colored key hints");
	const preview = cachedPreview.map(strip);
	assert.ok(preview.some((line) => line.includes("CUSTOM-KEY")));
	const expanded = h.renderers.renderCall!(long, theme, { ...h.context, expanded: true, lastComponent: folded });
	assert.equal(expanded, folded, "reuse the row-local component");
	assert.ok(expanded.render(50).length > preview.length);
	const sixLines = h.renderers.renderCall!({ command: Array(6).fill("echo a").join("\n") }, theme, h.context);
	for (const width of [20, 30, 40]) assert.equal(sixLines.render(width).length, 6, "folding never adds wrapped hint rows");
	for (const width of [1, 2, 3, 4, 7, 20, 50]) {
		for (const line of expanded.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
	}
	setColorMode("truecolor");
	const colored = h.renderers.renderCall!({ command: "if true; then echo \"$HOME\"; fi # comment" }, theme, h.context).render(120).join("\n");
	assert.ok(new Set(colored.match(/\x1b\[38;[^m]+m/g)).size >= 3, "keywords, strings, variables and comments get syntax colors");
	h.disable();
	assert.deepEqual(component.render(120).map((line) => strip(line).trimEnd()), ["$ native"], "feature toggle restores native header");
	assert.deepEqual(args, { command, timeout: 120 }, "display changes never alter tool arguments");
});

test("Pi's real Bash renderer retains timers, truncation warnings and output inside the card", (t) => {
	if (typeof host.createBashToolDefinition !== "function") { t.skip("host has no standalone shell definition factory"); return; }
	let resolver!: ToolRendererResolver;
	registerShellCallRenderer({ registerToolRenderer(fn: ToolRendererResolver) { resolver = fn; } } as never, () => true);
	const native = host.createBashToolDefinition("/tmp");
	const renderer = resolver("bash", () => native as never)!;
	assert.equal(renderer.renderResult, native.renderResult);
	const cleanup = installToolExecutionStyle();
	t.after(cleanup);
	const tool = new host.ToolExecutionComponent("bash", "shell-check", {
		command: "cd pi-sakura-cyberdeck && npm run typecheck && npm test", timeout: 120,
	}, {}, renderer, { requestRender() {} } as never, "/tmp");
	tool.markExecutionStarted();
	try {
		assert.match(tool.render(120).map(strip).join("\n"), /◆ BASH · RUNNING/);
	} finally {
		tool.updateResult({ content: [{ type: "text", text: "Warning: literal log\nError: literal log" }],
			isError: false, durationMs: 1234,
			details: { fullOutputPath: "/tmp/full-output.txt", truncation: { truncated: true, truncatedBy: "lines", outputLines: 2, totalLines: 20 } } }, false);
	}
	const lines = tool.render(120).map(strip).join("\n");
	assert.match(lines, /✓ BASH · COMPLETE/);
	assert.match(lines, /❯ cd pi-sakura-cyberdeck && npm run typecheck && npm test \(timeout 120s\)/);
	assert.match(lines, /Warning: literal log/);
	assert.match(lines, /Error: literal log/);
	assert.match(lines, /Full output: \/tmp\/full-output.txt/);
	assert.match(lines, /Truncated:/);
	assert.match(lines, /Took \d+\.\ds/, "native timer completes on old and current hosts");
});

test("shell call display strips hostile terminal controls and invalid arguments fall back", (t) => {
	const oldMode = getColorMode();
	t.after(() => setColorMode(oldMode));
	setColorMode("none");
	const h = setup();
	const component = h.renderers.renderCall!({ command: "echo \x1b[2Jsafe\x1b]0;evil\x07\u202e", timeout: "bad" }, theme, h.context);
	assert.equal(component.render(80).join("\n"), "❯ echo safe");
	const invalid = h.renderers.renderCall!({ command: null }, theme, h.context);
	assert.deepEqual(invalid.render(80).map((line) => strip(line).trimEnd()), ["$ native"]);
	assert.doesNotThrow(() => registerShellCallRenderer({} as never, () => true), "older hosts stay native");
});

test("shell call preserves frozen readonly string[] identity on disabled passthrough and guards invalid widths", (t) => {
	let resolver!: ToolRendererResolver;
	let enabled = false;
	const frozenNativeLines: readonly string[] = Object.freeze(["$ native-frozen"]);
	const seenNativeWidths: number[] = [];
	const original = {
		renderCall: () => ({
			render: (width: number) => {
				seenNativeWidths.push(width);
				return frozenNativeLines;
			},
			invalidate() {},
		}),
	};
	registerShellCallRenderer({ registerToolRenderer(fn: ToolRendererResolver) { resolver = fn; } } as never, () => enabled);
	const renderers = resolver("bash", () => original as never)!;
	const context = { expanded: false, state: {} } as unknown as CallContext;
	const component = renderers.renderCall!({ command: "echo ok" }, theme, context);
	assert.equal(component.render(80), frozenNativeLines, "passthrough preserves exact readonly array identity");
	assert.deepEqual(seenNativeWidths, [80]);

	const invalidWidths = [-5, 0, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
	for (const width of invalidWidths) {
		assert.deepEqual(component.render(width), [], `disabled mock w=${String(width)}`);
	}
	assert.deepEqual(seenNativeWidths, [80], "invalid widths must never invoke native renderer");

	enabled = true;
	for (const width of invalidWidths) {
		assert.deepEqual(component.render(width), [], `enabled mock w=${String(width)}`);
	}

	if (typeof host.createBashToolDefinition !== "function") {
		t.skip("host has no standalone shell definition factory");
		return;
	}
	let realResolver!: ToolRendererResolver;
	let realEnabled = false;
	registerShellCallRenderer({ registerToolRenderer(fn: ToolRendererResolver) { realResolver = fn; } } as never, () => realEnabled);
	const native = host.createBashToolDefinition("/tmp");
	const realRenderers = realResolver("bash", () => native as never)!;
	const realComponent = realRenderers.renderCall!({ command: "echo hi" }, theme, context);
	assert.ok(realComponent.render(80).length > 0, "disabled real native bash renders valid width");
	for (const width of invalidWidths) {
		assert.deepEqual(realComponent.render(width), [], `disabled real bash w=${String(width)}`);
	}
	realEnabled = true;
	assert.ok(realComponent.render(80).length > 0, "enabled real bash renders valid width");
	for (const width of invalidWidths) {
		assert.deepEqual(realComponent.render(width), [], `enabled real bash w=${String(width)}`);
	}
});

test("shell call WeakMap theme signature cache avoids repeated theme.fg calls, caches NaN timeout, and falls back when highlightCode throws", (t) => {
	const oldMode = getColorMode();
	t.after(() => setColorMode(oldMode));
	setColorMode("truecolor");

	let fgCalls = 0;
	const spyTheme = {
		fg: (_role: string, text: string) => {
			fgCalls += 1;
			return text;
		},
	} as never;

	const h = setup();
	const comp = h.renderers.renderCall!({ command: "echo hi", timeout: Number.NaN }, spyTheme, h.context);
	const first = comp.render(80);
	const callsAfterFirst = fgCalls;
	assert.ok(callsAfterFirst > 0);

	// Repeat render with identical NaN timeout hits cache with 0 extra theme.fg calls!
	const second = comp.render(80);
	assert.equal(second, first, "Object.is timeout comparison must hit cache on NaN");
	assert.equal(fgCalls, callsAfterFirst, "WeakMap theme signature cache avoids re-probing theme.fg");

	// invalidate() clears theme cache entry and frame cache.
	comp.invalidate();
	const afterInv = comp.render(80);
	assert.notEqual(afterInv, first);
	assert.ok(fgCalls > callsAfterFirst, "invalidate() must refresh theme signature");

	// Global Pi theme switch invalidates syntax cache even with a constant mock theme.
	const piThemeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const savedGlobalTheme = (globalThis as Record<symbol, unknown>)[piThemeKey];
	try {
		initTheme("light");
		const afterGlobalTheme = comp.render(80);
		assert.notEqual(afterGlobalTheme, afterInv, "global Pi theme change must invalidate syntax cache");

		// Uninitialized global theme causes highlightCode() to throw -> graceful multi-line plain fallback!
		delete (globalThis as Record<symbol, unknown>)[piThemeKey];
		const multi = h.renderers.renderCall!(
			{ command: "echo line1\necho line2" },
			spyTheme,
			h.context,
		);
		const fallback = multi.render(80).map(strip);
		assert.deepEqual(fallback, ["❯ echo line1", "  echo line2"]);
	} finally {
		(globalThis as Record<symbol, unknown>)[piThemeKey] = savedGlobalTheme;
	}

	// Powershell prompt hanging indent uses visibleWidth("PS>") + 1 = 4 spaces.
	const psRenderers = h.resolver("powershell", () => h.original)!;
	const psComp = psRenderers.renderCall!(
		{ command: "Write-Host one\nWrite-Host two" },
		spyTheme,
		h.context,
	);
	const psLines = psComp.render(80).map(strip);
	assert.equal(psLines[0], "PS> Write-Host one");
	assert.equal(psLines[1], "    Write-Host two");
});
