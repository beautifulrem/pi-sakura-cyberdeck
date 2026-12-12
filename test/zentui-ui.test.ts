import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getColorMode, setColorMode } from "../extensions/shared/color";
import { defaultConfig, mergeConfig } from "../extensions/zentui/config";
import { PolishedEditor, WrappedPolishedEditor } from "../extensions/zentui/ui";

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
} as never;

/** Minimal Pi-Editor-like base: borders drawn through `borderColor`, autocomplete after the bottom rule. */
function fakeBase(body: string[], autocomplete: string[] = []) {
	return {
		borderColor: (text: string) => text,
		isShowingAutocomplete: () => autocomplete.length > 0,
		render(width: number) {
			const rule = this.borderColor("─".repeat(width));
			return [rule, ...body, rule, ...autocomplete];
		},
		invalidate() {},
		handleInput() {},
		getText: () => body.join("\n"),
		setText() {},
	};
}

function renderPlain(base: ReturnType<typeof fakeBase>, config = defaultConfig, thinking = "off") {
	const editor = new WrappedPolishedEditor(
		base as never,
		theme,
		() => config,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => thinking,
	);
	return editor.render(60).map((line) => stripVTControlCharacters(line));
}

test("user text mentioning the model and provider is never stripped", () => {
	const lines = renderPlain(fakeBase(["compare gpt-5 with OpenAI", "second line"]));
	assert.ok(lines.some((line) => line.includes("compare gpt-5 with OpenAI")));
	assert.ok(lines.some((line) => line.includes("second line")));
	// Exactly one rendered meta line.
	assert.equal(lines.filter((line) => /gpt-5\s+OpenAI\s*$/.test(line.trim())).length, 1);
});

test("autocomplete lines after the bottom border stay below the frame", () => {
	const base = fakeBase(["/mod"], ["→ /model  pick a model", "  /modes  list modes"]);
	const lines = renderPlain(base);
	assert.equal(lines.at(-2)?.trim(), "→ /model  pick a model");
	assert.equal(lines.at(-1)?.trim(), "/modes  list modes");
	assert.ok(lines.findIndex((line) => line.includes("/mod")) < lines.length - 3);
	assert.equal(typeof base.borderColor, "function");
	assert.equal(base.borderColor("x"), "x", "borderColor is restored after render");
});

test("a nested Zentui frame from a wrapped base loses only its tagged meta line", () => {
	const inner = new WrappedPolishedEditor(
		fakeBase(["hello OpenAI gpt-5"]) as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	const outer = new WrappedPolishedEditor(
		inner as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	const lines = outer.render(60).map((line) => stripVTControlCharacters(line));
	assert.ok(lines.some((line) => line.includes("hello OpenAI gpt-5")));
});

test("borderless editors retain every visible row", () => {
	const base = { ...fakeBase([]), render: () => ["first user line", "middle user line", "last user line"] };
	const lines = renderPlain(base);
	for (const row of ["first user line", "middle user line", "last user line"]) {
		assert.ok(lines.some((line) => line.includes(row)), row);
	}
	const rules = renderPlain({ ...fakeBase([]), render: () => ["────", "body", "────"] });
	assert.equal(rules.filter((line) => line.trimEnd().endsWith("────") && line.trimEnd().length < 20).length, 2,
		"literal horizontal rules are content, not proven borders");
});

test("wrapped editors forward mouse geometry and live viewport capture", () => {
	for (const copyFriendly of [false, true]) {
		const config = mergeConfig({ features: { copyFriendly } });
		const received: unknown[] = [];
		const base = {
			...fakeBase(["first", "second"], ["completion"]),
			capturesViewportInput: true,
			handleMouse(event: unknown) { received.push(event); return { handled: true }; },
		};
		const editor = new WrappedPolishedEditor(base as never, theme, () => config,
			() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }), () => "off");
		const lines = editor.render(60).map(stripVTControlCharacters);
		const event = { type: "click", button: "left", x: 4, y: 2, width: 60, height: lines.length,
			screenX: 4, screenY: 2, shift: false, alt: false, ctrl: false } as const;
		const body = lines.findIndex((line) => line.includes("first"));
		const offset = lines[body]!.indexOf("first");
		editor.handleMouse({ ...event, y: body });
		assert.deepEqual(received.pop(), { ...event, x: 4 - offset, y: 1, width: 60 - offset, height: 5 });
		editor.handleMouse({ ...event, x: 3, y: lines.length - 1 });
		assert.deepEqual(received.pop(), { ...event, x: 3, y: 4, width: 60 - offset, height: 5 });
		editor.handleMouse({ ...event, y: 0 });
		assert.equal(received.length, 0, "chrome never moves the cursor");
		assert.equal(editor.capturesViewportInput, true);
		base.capturesViewportInput = false;
		assert.equal(editor.capturesViewportInput, false);
	}
});

test("wrapped editors retain captured drag/release targets outside the frame", () => {
	const received: unknown[] = [];
	const base = {
		...fakeBase(["body"]),
		handleMouse(event: unknown) { received.push(event); return { capture: true }; },
	};
	const editor = new WrappedPolishedEditor(base as never, theme, () => defaultConfig,
		() => ({ modelLabel: "m", providerLabel: "P" }), () => "off");
	const lines = editor.render(60);
	const press = { type: "press", button: "left", x: 4, y: 2, width: 60, height: lines.length,
		screenX: 14, screenY: 12, shift: false, alt: false, ctrl: false } as const;
	const result = editor.handleMouse(press);
	assert.equal(result?.capture, true);
	editor.handleMouse({ ...press, type: "release", y: 0, screenY: 10 });
	assert.equal(received.length, 2, "release on top border still reaches the capturing base");
	assert.deepEqual(received[1], { ...press, type: "release", x: 2, y: -1, screenY: 10, width: 58, height: 3 });
	editor.handleMouse({ ...press, type: "click", y: 0 });
	assert.equal(received.length, 2, "release ends capture, chrome clicks are inert again");
});

test("thinking level max renders with its own color", () => {
	const config = mergeConfig({ colors: { editorThinkingMax: "#010203" } });
	const editor = new WrappedPolishedEditor(
		fakeBase(["x"]) as never,
		theme,
		() => config,
		() => ({ modelLabel: "m", providerLabel: "P" }),
		() => "max",
	);
	const meta = editor.render(40).find((line) => stripVTControlCharacters(line).includes("max"));
	assert.ok(meta);
	assert.ok(/38;2;1;2;3m|38;5;16m/.test(meta), meta);
});

test("wrapped editor treats base.render() output as readonly string[] without mutating frozen arrays", () => {
	const frozenBase = {
		borderColor: (text: string) => text,
		isShowingAutocomplete: () => true,
		render(width: number): readonly string[] {
			const rule = this.borderColor("─".repeat(width));
			return Object.freeze([rule, "hello frozen", rule, "→ /help"]);
		},
		invalidate() {},
		handleInput() {},
		getText: () => "hello frozen",
		setText() {},
	};
	const editor = new WrappedPolishedEditor(
		frozenBase as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	const wide = editor.render(60).map(stripVTControlCharacters);
	assert.ok(wide.some((line) => line.includes("hello frozen")));
	assert.ok(wide.some((line) => line.includes("→ /help")));

	const narrow = editor.render(2).map(stripVTControlCharacters);
	assert.equal(narrow.length, 4);

	// Borderless frozen output and nested Zentui meta-line frozen output also stay non-mutating.
	const borderlessFrozen = {
		...frozenBase,
		borderColor: undefined,
		render: (): readonly string[] => Object.freeze(["", "\x1b[28m\x1b[28mgpt-5", "", "still here"]),
	};
	const outer = new WrappedPolishedEditor(
		borderlessFrozen as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	const nested = outer.render(60).map(stripVTControlCharacters);
	assert.ok(nested.some((line) => line.includes("still here")));
});

test("PolishedEditor and WrappedPolishedEditor return [] without throwing on non-finite, negative, zero, or sub-1 widths", () => {
	const identity = (text: string) => text;
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
	const editorTheme = {
		borderColor: identity,
		selectList: {
			selectedPrefix: identity,
			selectedText: identity,
			description: identity,
			scrollInfo: identity,
			noMatch: identity,
		},
	};
	const invalidWidths = [
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		Number.NaN,
		-5,
		-0,
		0,
		0.5,
	];

	for (const copyFriendly of [false, true]) {
		const config = mergeConfig({ features: { copyFriendly } });
		const wrapped = new WrappedPolishedEditor(
			fakeBase(["hello world"]) as never,
			theme,
			() => config,
			() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
			() => "high",
		);
		const real = new PolishedEditor(
			tui as never,
			editorTheme as never,
			{ matches: () => false } as never,
			theme,
			() => config,
			() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
			() => "high",
		);
		real.setText("hello world");

		for (const width of invalidWidths) {
			assert.deepEqual(wrapped.render(width), [], `wrapped copyFriendly=${copyFriendly} w=${String(width)}`);
			assert.deepEqual(real.render(width), [], `real copyFriendly=${copyFriendly} w=${String(width)}`);
		}

		for (const line of wrapped.render(10.7)) {
			assert.ok(visibleWidth(line) <= 10, `wrapped fractional width exceeded: ${line}`);
		}
		for (const line of real.render(10.7)) {
			assert.ok(visibleWidth(line) <= 10, `real fractional width exceeded: ${line}`);
		}
	}
});

test("PolishedEditor and WrappedPolishedEditor frame caches preserve array identity and invalidate on every change", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const identity = (text: string) => text;
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
	const editorTheme = {
		borderColor: identity,
		selectList: {
			selectedPrefix: identity,
			selectedText: identity,
			description: identity,
			scrollInfo: identity,
			noMatch: identity,
		},
	};
	let cfg = mergeConfig({});
	let modelMeta = { modelLabel: "gpt-5", providerLabel: "OpenAI" };
	let thinking: string | undefined = "low";
	let themeTag = "A";
	const mutableTheme = {
		fg: (c: string, text: string) => `<${themeTag}:${c}>${text}</${themeTag}:${c}>`,
		bold: identity,
		italic: identity,
		underline: identity,
	} as never;

	const real = new PolishedEditor(
		tui as never,
		editorTheme as never,
		{ matches: () => false } as never,
		mutableTheme,
		() => cfg,
		() => modelMeta,
		() => thinking,
	);
	real.setText("hello");
	const r1 = real.render(60);
	assert.equal(real.render(60), r1, "PolishedEditor returns exact cached array reference");
	const rZero = real.render(0);
	assert.equal(real.render(0), rZero);
	const rTwo = real.render(2);
	assert.equal(real.render(2), rTwo);

	const r60 = real.render(60);
	real.invalidate();
	const afterInv = real.render(60);
	assert.notEqual(afterInv, r60);
	assert.equal(real.render(60), afterInv);

	// Text / bash mode toggle invalidates
	real.setText("!ls");
	const bashFrame = real.render(60);
	assert.notEqual(bashFrame, afterInv);

	// Thinking level change invalidates
	thinking = "high";
	const highFrame = real.render(60);
	assert.notEqual(highFrame, bashFrame);

	// Model label change invalidates
	modelMeta = { modelLabel: "claude-4", providerLabel: "Anthropic" };
	const modelFrame = real.render(60);
	assert.notEqual(modelFrame, highFrame);

	// Color mode change invalidates
	setColorMode("256color");
	const modeFrame = real.render(60);
	assert.notEqual(modeFrame, modelFrame);

	// Mutable theme change invalidates
	themeTag = "B";
	const themeFrame = real.render(60);
	assert.notEqual(themeFrame, modeFrame);

	// Config mutation invalidates
	cfg = mergeConfig({ features: { copyFriendly: true } });
	const cfFrame = real.render(60);
	assert.notEqual(cfFrame, themeFrame);

	// WrappedPolishedEditor identity cache + vim mode invalidation
	let vimMode = "normal";
	const base = { ...fakeBase(["body"]), getMode: () => vimMode };
	const wrapped = new WrappedPolishedEditor(
		base as never,
		mutableTheme,
		() => cfg,
		() => modelMeta,
		() => thinking,
	);
	const w1 = wrapped.render(60);
	assert.equal(wrapped.render(60), w1);
	vimMode = "insert";
	const w2 = wrapped.render(60);
	assert.notEqual(w2, w1);
	wrapped.invalidate();
	assert.notEqual(wrapped.render(60), w2);
});

test("NO_COLOR emits zero redundant reset pairs and narrow custom prefixes never exceed width", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("none");

	for (const colorSource of ["terminal", "theme"] as const) {
		for (const copyFriendly of [false, true]) {
			const cfg = mergeConfig({
				colorSources: { editor: colorSource },
				colors:
					colorSource === "theme"
						? { editorAccent: "accent", editorPrompt: "accent" }
						: undefined,
				features: { copyFriendly },
				icons: { editorPrompt: ">>>>", rail: "||||" },
			});
			const wrapped = new WrappedPolishedEditor(
				fakeBase(["hello"], ["completion-option-that-is-very-long"]) as never,
				theme,
				() => cfg,
				() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
				() => "high",
			);
			const wide = wrapped.render(40);
			for (const line of wide) {
				assert.ok(!line.includes("\x1b[0m\x1b[0m"), `redundant reset in ${JSON.stringify(line)}`);
			}
			if (colorSource === "theme") {
				// Rail/prompt rows (rows 1..3) must carry zero spurious \x1b[0m in theme+NO_COLOR mode.
				for (const line of wide.slice(1, 4)) {
					assert.ok(!line.includes("\x1b[0m"), `spurious reset in theme+NO_COLOR: ${JSON.stringify(line)}`);
				}
			}
			for (const width of [3, 4, 5]) {
				for (const line of wrapped.render(width)) {
					assert.ok(visibleWidth(line) <= width, `width=${width} overflowed: ${visibleWidth(line)}`);
				}
			}
		}
	}
});

test("PolishedEditor forwards captured mouse drag and release over chrome and clears capture on release", () => {
	const identity = (text: string) => text;
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
	const editorTheme = {
		borderColor: identity,
		selectList: {
			selectedPrefix: identity,
			selectedText: identity,
			description: identity,
			scrollInfo: identity,
			noMatch: identity,
		},
	};
	const received: Array<{ type: string; x: number; y: number }> = [];
	const editor = new PolishedEditor(
		tui as never,
		editorTheme as never,
		{ matches: () => false } as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	editor.setText("drag me");
	// Intercept CustomEditor/Editor prototype handleMouse on this instance's prototype chain.
	const proto = Object.getPrototypeOf(PolishedEditor.prototype) as {
		handleMouse?: (event: { type: string; x: number; y: number; width: number; height: number }) => unknown;
	};
	const savedHandleMouse = proto.handleMouse;
	proto.handleMouse = (event) => {
		received.push({ type: event.type, x: event.x, y: event.y });
		return event.type === "press" ? { capture: true } : { handled: true };
	};
	try {
		const lines = editor.render(40);
		// Row 2 is first body row; col 2 is first inner column after rail ("▐ ").
		const pressRes = editor.handleMouse({
			type: "press",
			button: "left",
			x: 2,
			y: 2,
			width: 40,
			height: lines.length,
		} as never);
		assert.deepEqual(pressRes, { capture: true });
		// Drag onto top border (y=0, x=0) — must still forward using press transform!
		editor.handleMouse({
			type: "drag",
			button: "left",
			x: 0,
			y: 0,
			width: 40,
			height: lines.length,
		} as never);
		// Release on left rail (x=0, y=0) — forwarded and clears capture!
		editor.handleMouse({
			type: "release",
			button: "left",
			x: 0,
			y: 0,
			width: 40,
			height: lines.length,
		} as never);
		// Subsequent move on border after release is ignored.
		const afterRelease = editor.handleMouse({
			type: "move",
			button: "none",
			x: 0,
			y: 0,
			width: 40,
			height: lines.length,
		} as never);
		assert.equal(afterRelease, undefined);
	} finally {
		proto.handleMouse = savedHandleMouse;
	}
	assert.deepEqual(received.map((e) => e.type), ["press", "drag", "release"]);
});

test("plainRenderedText preserves literal [?foo], [/bar], and ────[?x] user rows inside nested frames", () => {
	const nestedBase = {
		borderColor: undefined,
		render: () => ["", "\x1b[28m\x1b[28mgpt-5", "[?foo]", "[/bar]", "────[?x]", ""],
		invalidate() {},
		handleInput() {},
		getText: () => "[?foo]\n[/bar]\n────[?x]",
		setText() {},
	};
	const outer = new WrappedPolishedEditor(
		nestedBase as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	const rendered = outer.render(40).map(stripVTControlCharacters).join("\n");
	assert.ok(rendered.includes("[?foo]"), "literal [?foo] must not be treated as blank spacer");
	assert.ok(rendered.includes("[/bar]"), "literal [/bar] must not be treated as blank spacer");
	assert.ok(rendered.includes("────[?x]"), "literal ────[?x] must not be treated as a horizontal border");
});

test("wrapped caching editor hits borderColor cache, retries pre-cached unmarked borders once, and never leaks BORDER_MARK at width 2", () => {
	let renders = 0;
	let cachedKey: unknown;
	let cachedWidth = -1;
	let cachedOut: string[] = [];
	const cachingBase = {
		borderColor: (text: string) => text,
		isShowingAutocomplete: () => false,
		render(width: number) {
			if (cachedKey === this.borderColor && cachedWidth === width) return cachedOut;
			renders += 1;
			cachedKey = this.borderColor;
			cachedWidth = width;
			const rule = this.borderColor("─".repeat(width));
			cachedOut = [rule, "cached-body", rule];
			return cachedOut;
		},
		invalidate() {
			cachedKey = undefined;
			cachedWidth = -1;
		},
		handleInput() {},
		getText: () => "cached-body",
		setText() {},
	};

	const wrapped = new WrappedPolishedEditor(
		cachingBase as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	const first = wrapped.render(40);
	assert.equal(renders, 1);
	assert.equal(wrapped.render(40), first);
	assert.equal(renders, 1, "stable markBorder identity preserves wrapped editor cache hits");

	// Pre-render a caching base that ignores borderColor identity in its cache key (stale unmarked borders).
	let staleCache: string[] = ["─".repeat(38), "stale-body", "─".repeat(38)];
	let staleInvalidations = 0;
	const staleCachingBase = {
		borderColor: (text: string) => text,
		render(width: number) {
			if (staleCache.length > 0) return staleCache;
			const rule = this.borderColor("─".repeat(width));
			staleCache = [rule, "stale-body", rule];
			return staleCache;
		},
		invalidate() {
			staleInvalidations += 1;
			staleCache = [];
		},
		handleInput() {},
		getText: () => "stale-body",
		setText() {},
	};
	const wrappedStale = new WrappedPolishedEditor(
		staleCachingBase as never,
		theme,
		() => defaultConfig,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	const retried = wrappedStale.render(40).map(stripVTControlCharacters);
	assert.equal(staleInvalidations, 1, "single invalidate retry discovers borders");
	assert.equal(retried.filter((line) => /^─+$/.test(line.trim())).length, 2, "no duplicate borders");

	// At width=4 innerWidth=2 caches marked lines; rendering width=2 must strip BORDER_MARK cleanly!
	const width2 = wrapped.render(4);
	assert.ok(width2.every((l) => !l.includes("\u0000zentui-border\u0000")));
	const plain2 = wrapped.render(2);
	assert.ok(plain2.every((l) => !l.includes("\u0000zentui-border\u0000")), "plainEditorRender strips BORDER_MARK");
});

test("PolishedEditor invalidates frame cache when a synthetic mock theme mutates text, muted, italic, or custom tokens without invalidate()", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const identity = (text: string) => text;
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
	const editorTheme = {
		borderColor: identity,
		selectList: {
			selectedPrefix: identity,
			selectedText: identity,
			description: identity,
			scrollInfo: identity,
			noMatch: identity,
		},
	};
	const colors: Record<string, string> = {
		text: "\x1b[38;2;10;20;30m",
		muted: "\x1b[38;2;40;50;60m",
		thinkingHigh: "\x1b[38;2;70;80;90m",
	};
	let italicOpen = "\x1b[3m";
	// Synthetic mock theme with NO `fgAnsi` Map.
	const mockTheme = {
		fg: (color: string, text: string) => `${colors[color] ?? ""}${text}\x1b[39m`,
		bold: identity,
		italic: (text: string) => `${italicOpen}${text}\x1b[23m`,
		underline: identity,
	} as never;

	let cfg = mergeConfig({
		colorSources: { editor: "theme" },
		colors: { editorProvider: "text", editorThinkingHigh: "italic thinkingHigh" },
	});
	const editor = new PolishedEditor(
		tui as never,
		editorTheme as never,
		{ matches: () => false } as never,
		mockTheme,
		() => cfg,
		() => ({ modelLabel: "gpt-5", providerLabel: "prov" }),
		() => "high",
	);
	editor.setText("hello");

	const r1 = editor.render(60);
	assert.equal(editor.render(60), r1, "unchanged synthetic theme hits cache");
	assert.ok(r1.some((line) => line.includes("\x1b[38;2;10;20;30mprov")));

	// Mutate only `text` token without calling invalidate().
	colors.text = "\x1b[38;2;200;50;50m";
	const r2 = editor.render(60);
	assert.notEqual(r2, r1, "text token mutation must invalidate cache");
	assert.ok(r2.some((line) => line.includes("\x1b[38;2;200;50;50mprov")));

	// Mutate custom configured `thinkingHigh` token without calling invalidate().
	colors.thinkingHigh = "\x1b[38;2;12;34;56m";
	const r3 = editor.render(60);
	assert.notEqual(r3, r2, "custom configured editor token mutation must invalidate cache");
	assert.ok(r3.some((line) => line.includes("\x1b[38;2;12;34;56m")));

	// Mutate `italic` modifier without calling invalidate().
	italicOpen = "\x1b[3;4m";
	const r4 = editor.render(60);
	assert.notEqual(r4, r3, "italic modifier mutation must invalidate cache");
	assert.ok(r4.some((line) => line.includes("\x1b[3;4mhigh")));

	// Mutate fallback `muted` token when editorThinking & editorThinkingHigh are unset.
	const baseThemeCfg = mergeConfig({
		colorSources: { editor: "theme" },
		colors: { editorProvider: "text" },
	});
	cfg = {
		...baseThemeCfg,
		colors: { ...baseThemeCfg.colors, editorThinking: undefined, editorThinkingHigh: undefined },
	};
	const r5 = editor.render(60);
	assert.ok(r5.some((line) => line.includes("\x1b[38;2;40;50;60mhigh")));
	colors.muted = "\x1b[38;2;99;88;77m";
	const r6 = editor.render(60);
	assert.notEqual(r6, r5, "muted token mutation must invalidate cache");
	assert.ok(r6.some((line) => line.includes("\x1b[38;2;99;88;77mhigh")));
});

test("PolishedEditor accepts a live () => Theme getter and resolves it before reading colorMode", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const identity = (text: string) => text;
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
	const editorTheme = {
		borderColor: identity,
		selectList: {
			selectedPrefix: identity,
			selectedText: identity,
			description: identity,
			scrollInfo: identity,
			noMatch: identity,
		},
	};
	const makeMockTheme = (tag: string) =>
		({
			fg: (role: string, text: string) => `<${tag}:${role}>${text}</>`,
			bold: identity,
			italic: identity,
			underline: identity,
			fgAnsi: new Map([[tag, tag]]),
		}) as never;

	let activeTheme = makeMockTheme("T1");
	let syncToMode: "truecolor" | "none" = "truecolor";
	const cfg = mergeConfig({
		colorSources: { editor: "theme" },
		colors: { editorModel: "accent" },
	});
	const editor = new PolishedEditor(
		tui as never,
		editorTheme as never,
		{ matches: () => false } as never,
		() => {
			setColorMode(syncToMode);
			return activeTheme;
		},
		() => cfg,
		() => ({ modelLabel: "gpt-5", providerLabel: "OpenAI" }),
		() => "off",
	);
	editor.setText("hi");

	const r1 = editor.render(60);
	assert.ok(r1.join("\n").includes("<T1:accent>gpt-5</>"));

	activeTheme = makeMockTheme("T2");
	const r2 = editor.render(60);
	assert.notEqual(r2, r1);
	assert.ok(r2.join("\n").includes("<T2:accent>gpt-5</>"));

	// Flipping colorMode inside the theme getter must apply on the VERY SAME frame (zero 1-frame lag).
	assert.equal(r2.join("\n").includes("\x1b[38;"), true, "colored sakura border present before flip");
	syncToMode = "none";
	const r3 = editor.render(60);
	assert.notEqual(r3, r2);
	assert.equal(r3.join("\n").includes("<T2:"), false);
	assert.equal(r3.join("\n").includes("\x1b[38;"), false, "no foreground ANSI color on same frame after none flip");
});


test("a third-party editor with a read-only border and unavailable mode still renders", () => {
	const base = Object.freeze({
		...fakeBase(["preserved input"]),
		getMode() { throw new Error("mode plugin not initialized"); },
	});
	const lines = renderPlain(base);
	assert.ok(lines.some((line) => line.includes("preserved input")));
	assert.ok(!lines.join("").includes("zentui-border"));
});
