import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	getKeybindings,
	KeybindingsManager,
	SettingsList,
	setKeybindings,
	TUI_KEYBINDINGS,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { defaultConfig, mergeConfig, type PolishedTuiConfig } from "../extensions/zentui/config";
import {
	FIXED_EDITOR_REMOVED_MESSAGE,
	fixedEditorRemovedMessage,
	parseDirectCommand,
	parseFormatCommand,
	registerZentuiSettingsCommand,
	sectionTabAtColumn,
	usageText,
	withSectionFooter,
} from "../extensions/zentui/settings-command";

test("direct commands require an exact target and action", () => {
	assert.deepEqual(parseDirectCommand("editor disable", defaultConfig), {
		kind: "feature",
		feature: "editor",
		enabled: false,
	});
	assert.deepEqual(parseDirectCommand("  StatusLine   OFF ", defaultConfig), {
		kind: "feature",
		feature: "statusLine",
		enabled: false,
	});
	assert.deepEqual(parseDirectCommand("messages toggle", defaultConfig), {
		kind: "feature",
		feature: "messageStyle",
		enabled: !defaultConfig.features.messageStyle,
	});
	assert.deepEqual(parseDirectCommand("pulse on", defaultConfig), {
		kind: "footerPulse",
		enabled: true,
	});
	for (const input of [
		"editor",
		"disable editor",
		"editor disable now",
		"the editor disable",
		"editor_disable",
		"my-editor off",
		"copy friendly off",
		"constructor on",
		"__proto__ off",
	]) {
		assert.deepEqual(parseDirectCommand(input, defaultConfig), { kind: "invalid" }, input);
	}
});

test("fixed-editor commands never touch the main editor", () => {
	for (const input of ["fixed-editor disable", "fixed-editor enable", "fixed_editor toggle", "fixededitor off"]) {
		const command = parseDirectCommand(input, defaultConfig);
		assert.notEqual(command.kind, "feature", input);
	}
	assert.equal(parseDirectCommand("fixed-editor disable", defaultConfig).kind, "removed");
});

test("/zentui fixed-editor disable notifies instead of disabling the editor", async () => {
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const pi = {
		registerCommand(_name: string, options: { handler: typeof handler }) {
			handler = options.handler;
		},
	};
	const calls: string[] = [];
	const notices: string[] = [];
	const unexpected = (name: string) => () => {
		calls.push(name);
		return { applied: true };
	};
	registerZentuiSettingsCommand(pi as never, {
		sessionLifecycle: {} as never,
		getConfig: () => defaultConfig,
		setColorSources: unexpected("setColorSources"),
		setUiFeatures: unexpected("setUiFeatures"),
		setFooterSegments: unexpected("setFooterSegments"),
		setFooterFormat: unexpected("setFooterFormat"),
		setIconMode: unexpected("setIconMode"),
		setContextStyle: unexpected("setContextStyle"),
		setSeparator: unexpected("setSeparator"),
		setPathDisplay: unexpected("setPathDisplay"),
		setGitBranch: unexpected("setGitBranch"),
		getActiveExtensionStatuses: () => new Map(),
		setExtensionStatusPlacement: unexpected("setExtensionStatusPlacement"),
		setExtensionStatusColorMode: unexpected("setExtensionStatusColorMode"),
		setAnimations: unexpected("setAnimations"),
		requestRender: () => {},
	});
	const ctx = { hasUI: true, mode: "tui", ui: { notify: (message: string) => notices.push(message) } };
	assert.ok(handler);
	await handler("fixed-editor disable", ctx);
	await handler("editor please", ctx);
	assert.deepEqual(calls, []);
	assert.deepEqual(notices, [FIXED_EDITOR_REMOVED_MESSAGE, usageText()]);
	await handler("editor off", ctx);
	assert.deepEqual(calls, ["setUiFeatures"]);
});

test("format command needs the exact `format` keyword", () => {
	assert.deepEqual(parseFormatCommand('format "$cwd $fill $context"'), { value: "$cwd $fill $context" });
	assert.deepEqual(parseFormatCommand("format clear"), { value: undefined });
	assert.deepEqual(parseFormatCommand("format"), { value: undefined });
	assert.equal(parseFormatCommand("formatting on"), undefined);
});

test("the fixed-editor notice is tailored to the current TUI mode", () => {
	assert.equal(fixedEditorRemovedMessage(undefined), FIXED_EDITOR_REMOVED_MESSAGE);
	assert.equal(fixedEditorRemovedMessage("regular"), FIXED_EDITOR_REMOVED_MESSAGE);
	const fullscreen = fixedEditorRemovedMessage("fullscreen");
	assert.notEqual(fullscreen, FIXED_EDITOR_REMOVED_MESSAGE);
	assert.match(fullscreen, /fullscreen/i);
});

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

const ansiSettingsListTheme = {
	label: (text: string, selected: boolean) => (selected ? `\x1b[1m${text}\x1b[22m` : text),
	value: (text: string, selected: boolean) => (selected ? `\x1b[36m${text}\x1b[39m` : text),
	description: (text: string) => `\x1b[2m${text}\x1b[22m`,
	cursor: "❯ ",
	hint: (text: string) => `\x1b[2m${text}\x1b[0m`,
};

type SettingsModalComponent = {
	capturesViewportInput?: boolean;
	render(width: number): readonly string[];
	invalidate(): void;
	handleInput(data: string): void;
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
};

async function openSettingsModal(
	initialConfig: PolishedTuiConfig = defaultConfig,
	statuses = new Map<string, string>(),
) {
	let config = initialConfig;
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const changes: Array<{ kind: string; value: unknown }> = [];
	const notices: string[] = [];
	let renderRequests = 0;

	const pi = {
		registerCommand(_name: string, options: { handler: typeof handler }) {
			handler = options.handler;
		},
	};
	registerZentuiSettingsCommand(pi as never, {
		sessionLifecycle: { defer: (fn: () => void) => fn() } as never,
		getConfig: () => config,
		setColorSources: (patch) => {
			changes.push({ kind: "colorSources", value: patch });
			config = mergeConfig({ ...config, colorSources: { ...config.colorSources, ...patch } });
		},
		setUiFeatures: (patch) => {
			changes.push({ kind: "features", value: patch });
			config = mergeConfig({ ...config, features: { ...config.features, ...patch } });
			return { applied: true };
		},
		setFooterSegments: (patch) => {
			changes.push({ kind: "footerSegments", value: patch });
			config = mergeConfig({ ...config, footerSegments: { ...config.footerSegments, ...patch } });
		},
		setFooterFormat: () => {},
		setIconMode: () => {},
		setContextStyle: () => {},
		setSeparator: () => {},
		setPathDisplay: () => {},
		setGitBranch: () => {},
		getActiveExtensionStatuses: () => statuses,
		setExtensionStatusPlacement: (key, value) => { changes.push({ kind: key, value }); },
		setExtensionStatusColorMode: () => {},
		setAnimations: () => {},
		requestRender: () => {},
		settingsListTheme: ansiSettingsListTheme,
	});

	let component: SettingsModalComponent | undefined;
	let doneCalled = 0;
	const tui = {
		requestRender: () => {
			renderRequests += 1;
		},
		invalidate: () => {},
	};
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			theme: plainTheme,
			notify: (message: string) => notices.push(message),
			custom: async (factory: (...args: unknown[]) => SettingsModalComponent) => {
				component = factory(tui, plainTheme, {}, () => {
					doneCalled += 1;
				});
			},
		},
	};

	await handler!("", ctx);
	assert.ok(component);
	return {
		component,
		changes,
		notices,
		renderRequests: () => renderRequests,
		doneCalled: () => doneCalled,
	};
}

function mouseEvent(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 120,
		height: 15,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	};
}

test("withSectionFooter adapts Pi 1.7.0 lowercase, custom keybindings, Pi 1.5.2, ANSI, narrow truncated, and frozen arrays", () => {
	const frozen = Object.freeze([
		"  item",
		"",
		"\x1b[2m  enter/space to change · escape/ctrl+c to cancel\x1b[0m",
	]);
	const pi17 = withSectionFooter(frozen, plainTheme);
	assert.equal(
		pi17.at(-1),
		"  enter/space to change · Tab/Shift+Tab to switch sections · escape/ctrl+c to close",
	);
	// Idempotent when applied twice.
	assert.deepEqual(withSectionFooter(pi17, plainTheme), pi17);

	const customKb = withSectionFooter(["  return/space to change · q to cancel"], plainTheme);
	assert.equal(
		customKb[0],
		"  return/space to change · Tab/Shift+Tab to switch sections · q to close",
	);

	const unboundCancel = withSectionFooter(["  enter/space to change ·  to cancel"], plainTheme);
	assert.equal(unboundCancel[0], "  enter/space to change · Tab/Shift+Tab to switch sections");

	const pi152 = withSectionFooter(["  Enter/Space to change · Esc to cancel"], plainTheme);
	assert.equal(
		pi152[0],
		"  Enter/Space to change · Tab/Shift+Tab to switch sections · Esc to close",
	);

	const ansiWrapped = withSectionFooter(
		["\x1b[2m  \x1b[1menter/space\x1b[22m to change · escape/ctrl+c to cancel\x1b[0m"],
		plainTheme,
	);
	assert.equal(
		ansiWrapped[0],
		"  enter/space to change · Tab/Shift+Tab to switch sections · escape/ctrl+c to close",
	);

	const narrowTruncated = withSectionFooter(["  enter/space to change · escape/..."], plainTheme);
	assert.equal(narrowTruncated[0], "  enter/space to change · Tab/Shift+Tab to switch sections");
});

test("real Pi 1.7.0 SettingsList renders Tab/Shift+Tab hint with default and custom keybindings", async (t) => {
	const previousKb = getKeybindings();
	t.after(() => setKeybindings(previousKb));

	const modal = await openSettingsModal();
	const defaultOut = modal.component.render(120).map(stripVTControlCharacters).join("\n");
	assert.match(defaultOut, /enter\/space to change · Tab\/Shift\+Tab to switch sections · escape\/ctrl\+c to close/);

	setKeybindings(
		new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.select.confirm": "return",
			"tui.select.cancel": "q",
		}),
	);
	const customModal = await openSettingsModal();
	const customOut = customModal.component.render(120).map(stripVTControlCharacters).join("\n");
	assert.match(customOut, /return\/space to change · Tab\/Shift\+Tab to switch sections · q to close/);
});

test("sectionTabAtColumn maps exact tab spans, separators, and narrow width clipping", () => {
	assert.equal(sectionTabAtColumn(0, 120), undefined);
	assert.equal(sectionTabAtColumn(1, 120), undefined);
	assert.equal(sectionTabAtColumn(2, 120), "coloring");
	assert.equal(sectionTabAtColumn(9, 120), "coloring");
	assert.equal(sectionTabAtColumn(10, 120), undefined);
	assert.equal(sectionTabAtColumn(12, 120), undefined);
	assert.equal(sectionTabAtColumn(13, 120), "features");
	assert.equal(sectionTabAtColumn(20, 120), "features");
	assert.equal(sectionTabAtColumn(24, 120), "layout");
	assert.equal(sectionTabAtColumn(29, 120), "layout");
	assert.equal(sectionTabAtColumn(33, 120), "builtinSegments");
	assert.equal(sectionTabAtColumn(49, 120), "builtinSegments");
	assert.equal(sectionTabAtColumn(53, 120), "extensionSegments");
	assert.equal(sectionTabAtColumn(70, 120), "extensionSegments");
	assert.equal(sectionTabAtColumn(71, 120), undefined);

	// Clipped at narrow width = 40.
	assert.equal(sectionTabAtColumn(39, 40), "builtinSegments");
	assert.equal(sectionTabAtColumn(40, 40), undefined);
	assert.equal(sectionTabAtColumn(55, 40), undefined);
	assert.equal(sectionTabAtColumn(5, Number.NaN), undefined);
	assert.equal(sectionTabAtColumn(Number.NaN, 80), undefined);
});

test("SettingsModal captures viewport input and handles tab clicks, list clicks, borders, and wheel scrolling", async () => {
	const modal = await openSettingsModal();
	assert.equal(modal.component.capturesViewportInput, true);

	const initialLines = modal.component.render(120);
	const height = initialLines.length;

	// Borders and tab separators are inert.
	assert.equal(modal.component.handleMouse?.(mouseEvent({ y: 0, x: 5, height })), undefined);
	assert.equal(modal.component.handleMouse?.(mouseEvent({ y: 1, x: 0, height })), undefined);
	assert.equal(modal.component.handleMouse?.(mouseEvent({ y: 1, x: 11, height })), undefined);
	assert.equal(modal.component.handleMouse?.(mouseEvent({ y: 2, x: 5, height })), undefined);
	assert.equal(modal.component.handleMouse?.(mouseEvent({ y: height - 1, x: 5, height })), undefined);

	// Pressing "Features" tab (x=13..20, y=1) switches section; follow-up synthesized click is idempotent.
	const rendersBeforeSwitch = modal.renderRequests();
	const pressTab = modal.component.handleMouse?.(mouseEvent({ type: "press", y: 1, x: 14, height }));
	assert.deepEqual(pressTab, { handled: true, focus: true, render: true });
	assert.equal(modal.renderRequests(), rendersBeforeSwitch + 1);

	const clickSameTab = modal.component.handleMouse?.(mouseEvent({ type: "click", y: 1, x: 14, height }));
	assert.deepEqual(clickSameTab, { handled: true, focus: true, render: false });
	assert.equal(modal.renderRequests(), rendersBeforeSwitch + 1);

	const featuresLines = modal.component.render(120).map(stripVTControlCharacters);
	assert.ok(featuresLines.some((line) => line.includes("Status line")));

	// Switch back to Coloring tab via direct click, then press + click row 0 (y = 3) to toggle starship color source.
	const switchBack = modal.component.handleMouse?.(mouseEvent({ type: "click", y: 1, x: 3, height }));
	assert.deepEqual(switchBack, { handled: true, focus: true, render: true });
	const coloringLines = modal.component.render(120);
	const listHeight = coloringLines.length;

	const pressItem = modal.component.handleMouse?.(
		mouseEvent({ type: "press", y: 3, x: 5, height: listHeight }),
	);
	assert.equal(pressItem?.handled, true);
	const clickItem = modal.component.handleMouse?.(
		mouseEvent({ type: "click", y: 3, x: 5, height: listHeight }),
	);
	assert.equal(clickItem?.handled, true);
	assert.equal(modal.changes.length, 1);
	assert.equal(modal.changes[0]?.kind, "colorSources");

	// Wheel down moves selection to item 1; wheel down again at bottom boundary contains overscroll.
	const rendersBeforeWheel = modal.renderRequests();
	const wheelDown = modal.component.handleMouse?.(
		mouseEvent({ type: "wheel", button: "none", y: 1, x: 5, height: listHeight, wheelDelta: 3 }),
	);
	assert.deepEqual(wheelDown, { handled: true, render: true });
	assert.equal(modal.renderRequests(), rendersBeforeWheel + 1);

	const wheelAtBottom = modal.component.handleMouse?.(
		mouseEvent({ type: "wheel", button: "none", y: 1, x: 5, height: listHeight, wheelDelta: 3 }),
	);
	assert.deepEqual(wheelAtBottom, { handled: true, render: false });

	const wheelUp = modal.component.handleMouse?.(
		mouseEvent({ type: "wheel", button: "none", y: 3, x: 5, height: listHeight, wheelDelta: -3 }),
	);
	assert.deepEqual(wheelUp, { handled: true, render: true });

	const wheelAtTop = modal.component.handleMouse?.(
		mouseEvent({ type: "wheel", button: "none", y: 3, x: 5, height: listHeight, wheelDelta: -3 }),
	);
	assert.deepEqual(wheelAtTop, { handled: true, render: false });
});

test("withSectionFooter injects Tab/Shift+Tab at narrow width 27 (space before ...) and never corrupts description rows", () => {
	const realList = new SettingsList(
		[
			{
				id: "sample",
				label: "Sample",
				description: "Click item to change",
				currentValue: "on",
				values: ["on", "off"],
			},
		],
		8,
		ansiSettingsListTheme,
		() => {},
		() => {},
	);

	// At width 27, Pi 1.7.0 renders `"  enter/space to change ..."` (with space before `...`).
	const raw27 = realList.render(27);
	assert.equal(stripVTControlCharacters(raw27.at(-1) ?? ""), "  enter/space to change ...");
	const adapted27 = withSectionFooter(raw27, plainTheme).map(stripVTControlCharacters);
	assert.equal(adapted27.at(-1), "  enter/space to change · Tab/Shift+Tab to switch sections");

	// At width 25, real hint clips `"to change"` (`"  enter/space to chang..."`); description must stay intact.
	const raw25 = realList.render(25);
	const adapted25 = withSectionFooter(raw25, plainTheme).map(stripVTControlCharacters);
	assert.ok(adapted25.some((line) => line.trim() === "Click item to change"), adapted25.join("\n"));
	assert.equal(
		adapted25.some((line) => line.includes("Tab/Shift+Tab")),
		false,
		`description row must not be rewritten:\n${adapted25.join("\n")}`,
	);

	// Sweep all narrow widths 10..60: whenever the real hint retains "to change", Tab/Shift+Tab is injected;
	// description lines are never rewritten at any width.
	for (let width = 10; width <= 60; width += 1) {
		const raw = realList.render(width);
		const rawHint = stripVTControlCharacters(raw.at(-1) ?? "");
		const adapted = withSectionFooter(raw, plainTheme).map(stripVTControlCharacters);
		const adaptedHint = adapted.at(-1) ?? "";
		if (rawHint.includes("to change")) {
			assert.ok(adaptedHint.includes("Tab/Shift+Tab"), `missed hint at w=${width}: ${rawHint}`);
		}
		for (let i = 0; i < adapted.length - 1; i += 1) {
			assert.equal(
				adapted[i]?.includes("Tab/Shift+Tab"),
				false,
				`corrupted non-hint row ${i} at w=${width}: ${adapted[i]}`,
			);
		}
	}
});

test("SettingsModal.handleMouse guards NaN/float coordinates, invalid wheelDelta, out-of-bounds x, and stale lastListHeight", async () => {
	const modal = await openSettingsModal();
	const lines = modal.component.render(120);
	const height = lines.length;

	// Press with y = NaN returns undefined and keeps SettingsList cursor & keyboard nav intact.
	assert.equal(modal.component.handleMouse?.(mouseEvent({ type: "press", x: 5, y: Number.NaN, height })), undefined);
	assert.ok(
		modal.component.render(120).some((line) => stripVTControlCharacters(line).includes("❯")),
		"cursor stays intact after NaN press",
	);
	modal.component.handleInput("\x1b[B");
	assert.ok(
		modal.component.render(120).some((line) => stripVTControlCharacters(line).includes("❯ Editor + previous messages")),
		"keyboard navigation stays intact after NaN press",
	);

	// Press with fractional y = 3.5 floors cleanly to integer row 3 (item 0) without corrupting selectedIndex.
	const floatPress = modal.component.handleMouse?.(mouseEvent({ type: "press", x: 5, y: 3.5, height }));
	assert.deepEqual(floatPress, { handled: true, focus: true });
	assert.ok(
		modal.component.render(120).some((line) => stripVTControlCharacters(line).includes("❯ Starship/footer colors")),
		"fractional y press snaps to integer item 0 with cursor intact",
	);

	// Out-of-bounds and NaN x on list rows return undefined and mutate nothing.
	const changesBefore = modal.changes.length;
	for (const badX of [-5, 120, 200, Number.NaN]) {
		assert.equal(
			modal.component.handleMouse?.(mouseEvent({ type: "click", x: badX, y: 3, width: 120, height })),
			undefined,
			`x=${String(badX)}`,
		);
	}
	assert.equal(modal.changes.length, changesBefore);

	// Wheel with invalid coords returns undefined; wheel with non-finite or zero delta does not scroll.
	const rendersBeforeWheel = modal.renderRequests();
	for (const badWheel of [
		{ y: Number.NaN, height },
		{ y: 3, height: Number.NaN },
		{ y: -1, height },
		{ y: height, height },
		{ x: -1, y: 3, height },
		{ x: 120, y: 3, width: 120, height },
	]) {
		assert.equal(
			modal.component.handleMouse?.(mouseEvent({ type: "wheel", button: "none", wheelDelta: 3, ...badWheel })),
			undefined,
		);
	}
	for (const badDelta of [0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined]) {
		assert.deepEqual(
			modal.component.handleMouse?.(
				mouseEvent({ type: "wheel", button: "none", x: 5, y: 3, height, wheelDelta: badDelta }),
			),
			{ handled: true, render: false },
			`wheelDelta=${String(badDelta)}`,
		);
	}
	assert.equal(modal.renderRequests(), rendersBeforeWheel);
	assert.ok(
		modal.component.render(120).some((line) => stripVTControlCharacters(line).includes("❯ Starship/footer colors")),
		"selection unchanged after invalid wheel events",
	);

	// Render Coloring (short tab), switch to Built-in segments (taller tab), and click row y=10 BEFORE next render().
	const switchTab = modal.component.handleMouse?.(mouseEvent({ type: "press", x: 35, y: 1, width: 120, height }));
	assert.deepEqual(switchTab, { handled: true, focus: true, render: true });
	const tallPress = modal.component.handleMouse?.(mouseEvent({ type: "press", x: 5, y: 10, width: 120, height: 18 }));
	assert.deepEqual(tallPress, { handled: true, focus: true });
	const tallClick = modal.component.handleMouse?.(mouseEvent({ type: "click", x: 5, y: 10, width: 120, height: 18 }));
	assert.deepEqual(tallClick, { handled: true });
	assert.equal(modal.changes.length, changesBefore + 1);
	assert.equal(modal.changes.at(-1)?.kind, "footerSegments");
});

test("usageText and argument completions include thinking-trail commands", () => {
	assert.match(usageText(), /thinking-trail/);
	let completionsFn: ((prefix: string) => Array<{ value: string; label: string }> | null) | undefined;
	registerZentuiSettingsCommand(
		{
			registerCommand(
				_name: string,
				options: { getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null },
			) {
				completionsFn = options.getArgumentCompletions;
			},
		} as never,
		{} as never,
	);
	assert.ok(completionsFn);
	const values = completionsFn("thinking")?.map((item) => item.value) ?? [];
	assert.deepEqual(values, ["thinking-trail enable", "thinking-trail disable", "thinking-trail toggle"]);
});

test("SettingsModal.render returns [] on non-positive or non-finite widths and falls back when global Pi theme is uninitialized", async () => {
	const themeSym = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const globals = globalThis as Record<symbol, unknown>;
	const savedGlobalTheme = globals[themeSym];
	globals[themeSym] = undefined;
	try {
		let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		const pi = {
			registerCommand(_name: string, options: { handler: typeof handler }) {
				handler = options.handler;
			},
		};
		registerZentuiSettingsCommand(pi as never, {
			sessionLifecycle: { defer: (fn: () => void) => fn() } as never,
			getConfig: () => defaultConfig,
			setColorSources: () => {},
			setUiFeatures: () => ({ applied: true }),
			setFooterSegments: () => {},
			setFooterFormat: () => {},
			setIconMode: () => {},
			setContextStyle: () => {},
			setSeparator: () => {},
			setPathDisplay: () => {},
			setGitBranch: () => {},
			getActiveExtensionStatuses: () => new Map(),
			setExtensionStatusPlacement: () => {},
			setExtensionStatusColorMode: () => {},
			setAnimations: () => {},
			requestRender: () => {},
		});
		let component: SettingsModalComponent | undefined;
		await handler!("", {
			hasUI: true,
			mode: "tui",
			ui: {
				theme: plainTheme,
				notify: () => {},
				custom: async (factory: (...args: unknown[]) => SettingsModalComponent) => {
					component = factory({ requestRender: () => {}, invalidate: () => {} }, plainTheme, {}, () => {});
				},
			},
		});
		assert.ok(component);
		for (const badWidth of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			assert.deepEqual(component.render(badWidth), [], `width=${String(badWidth)}`);
		}
		const okLines = component.render(100);
		assert.ok(okLines.length >= 5, "fallback SettingsListTheme renders cleanly");
	} finally {
		globals[themeSym] = savedGlobalTheme;
	}
});

test("SettingsModal onChange dispatches all 5 tabs, defers editor close, invalidates thinkingTrail, and recovers on errors", async () => {
	let config = mergeConfig({});
	const calls: string[] = [];
	const notices: Array<{ message: string; level?: string }> = [];
	let invalidations = 0;
	let deferredCalls: Array<() => void> = [];
	let doneCalls = 0;
	let failNextSeparator = false;

	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	registerZentuiSettingsCommand(
		{
			registerCommand(_name: string, options: { handler: typeof handler }) {
				handler = options.handler;
			},
		} as never,
		{
			sessionLifecycle: {
				defer: (fn: () => void) => {
					deferredCalls.push(fn);
					return () => {};
				},
			} as never,
			getConfig: () => config,
			setColorSources: (patch) => {
				calls.push(`color:${JSON.stringify(patch)}`);
				config = mergeConfig({ ...config, colorSources: { ...config.colorSources, ...patch } });
			},
			setUiFeatures: (patch) => {
				calls.push(`feature:${JSON.stringify(patch)}`);
				config = mergeConfig({ ...config, features: { ...config.features, ...patch } });
				return { applied: true };
			},
			setFooterSegments: (patch) => {
				calls.push(`segment:${JSON.stringify(patch)}`);
				config = mergeConfig({ ...config, footerSegments: { ...config.footerSegments, ...patch } });
			},
			setFooterFormat: () => {},
			setIconMode: (mode) => {
				calls.push(`icon:${mode}`);
				config = mergeConfig({ ...config, icons: { ...config.icons, mode } });
			},
			setContextStyle: (style) => {
				calls.push(`context:${style}`);
				config = mergeConfig({ ...config, contextStyle: style });
			},
			setSeparator: (sep) => {
				if (failNextSeparator) {
					failNextSeparator = false;
					throw new Error("disk full");
				}
				calls.push(`separator:${sep}`);
				config = mergeConfig({ ...config, separator: sep });
			},
			setPathDisplay: (patch) => {
				calls.push(`path:${JSON.stringify(patch)}`);
				config = mergeConfig({ ...config, pathDisplay: { ...config.pathDisplay, ...patch } });
			},
			setGitBranch: (patch) => {
				calls.push(`branch:${JSON.stringify(patch)}`);
				config = mergeConfig({ ...config, gitBranch: { ...config.gitBranch, ...patch } });
			},
			getActiveExtensionStatuses: () => new Map([["my-ext", "running"]]),
			setExtensionStatusPlacement: (key, placement) => {
				calls.push(`extPlacement:${key}=${placement}`);
			},
			setExtensionStatusColorMode: (key, mode) => {
				calls.push(`extColor:${key}=${mode}`);
			},
			setAnimations: (patch) => {
				calls.push(`anim:${JSON.stringify(patch)}`);
				config = mergeConfig({ ...config, animations: { ...config.animations, ...patch } });
			},
			requestRender: () => {},
			settingsListTheme: ansiSettingsListTheme,
		},
	);

	let component!: SettingsModalComponent;
	await handler!("", {
		hasUI: true,
		mode: "tui",
		ui: {
			theme: plainTheme,
			notify: (message: string, level?: string) => notices.push({ message, level }),
			custom: async (factory: (...args: unknown[]) => SettingsModalComponent) => {
				component = factory(
					{
						requestRender: () => {},
						invalidate: () => {
							invalidations += 1;
						},
					},
					plainTheme,
					{},
					() => {
						doneCalls += 1;
					},
				);
			},
		},
	});

	// Tab 1: Coloring
	component.handleInput(" ");
	assert.ok(calls.some((c) => c.startsWith("color:")));

	// Tab 2: Features — thinkingTrail triggers invalidate(), footerPulse updates animations, editor defers after done()
	component.handleInput("\t");
	for (let i = 0; i < 3; i++) component.handleInput("\x1b[B");
	component.handleInput(" "); // thinkingTrail
	assert.equal(invalidations, 1);
	for (let i = 0; i < 2; i++) component.handleInput("\x1b[B");
	component.handleInput(" "); // footerPulse
	assert.ok(calls.some((c) => c.startsWith("anim:")));
	for (let i = 0; i < 5; i++) component.handleInput("\x1b[A");
	component.handleInput(" "); // editor: calls done() BEFORE running deferred callback
	assert.equal(doneCalls, 1);
	assert.equal(deferredCalls.length, 1);
	assert.equal(calls.some((c) => c.includes('"editor":false')), false);
	deferredCalls[0]!();
	assert.equal(calls.some((c) => c.includes('"editor":false')), true);

	// Tab 3: Layout — exercise all 6 layout items + error recovery on separator
	component.handleInput("\t");
	component.handleInput(" "); // contextStyle
	component.handleInput("\x1b[B");
	failNextSeparator = true;
	component.handleInput(" "); // separator throws -> error recovery notifies & rebuilds list
	assert.ok(notices.some((n) => n.level === "error" && /disk full/.test(n.message)));
	component.handleInput("\x1b[B");
	component.handleInput(" "); // separator succeeds
	component.handleInput("\x1b[B");
	component.handleInput(" "); // pathDisplay
	component.handleInput("\x1b[B");
	component.handleInput(" "); // pathDepth
	component.handleInput("\x1b[B");
	component.handleInput(" "); // branchLength
	component.handleInput("\x1b[B");
	component.handleInput(" "); // iconMode
	for (const prefix of ["context:", "separator:", "path:{\"mode\"", "path:{\"depth\"", "branch:", "icon:"]) {
		assert.ok(calls.some((c) => c.startsWith(prefix)), `missing ${prefix} in ${calls.join(", ")}`);
	}

	// Tab 4: Built-in segments
	component.handleInput("\t");
	component.handleInput(" ");
	assert.ok(calls.some((c) => c.startsWith("segment:")));

	// Tab 5: Extension segments (placement + colorMode)
	component.handleInput("\t");
	component.handleInput(" ");
	component.handleInput("\x1b[B");
	component.handleInput(" ");
	assert.ok(calls.some((c) => c.startsWith("extPlacement:my-ext=")));
	assert.ok(calls.some((c) => c.startsWith("extColor:my-ext=")));
});


test("extension status keys are sanitized for display but saved under the original key", async () => {
	const key = "build\x1b[31m\njob\u202e";
	const { component, changes, notices } = await openSettingsModal(defaultConfig, new Map([[key, "ready"]]));
	component.handleInput("\x1b[Z"); // Shift+Tab to extension segments
	const lines = stripVTControlCharacters(component.render(120).join("\n"));
	assert.match(lines, /build job placement/);
	assert.match(lines, /build job color/);
	assert.ok(!lines.includes("\u202e"));
	component.handleInput(" ");
	assert.equal(changes[0]?.kind, key);
	assert.match(notices[0]!, /^Third-party status build job placement:/);
});
