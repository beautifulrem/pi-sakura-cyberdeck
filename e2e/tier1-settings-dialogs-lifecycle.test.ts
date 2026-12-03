// SettingsList Hint Adaptation, Dialog Mouse/Keys & Zentui Lifecycle
// Features covered: F3 (5), F6 (6), F11 (6) — Total: 17 tests.

import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import {
	assertLinesWithinWidth,
	assertNoBidiOverrides,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertSgrBalancedOrReset,
	assertZeroAnsi,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	createTempSandbox,
	getActiveSandboxCount,
	readZentuiConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	CustomEditor,
	assertPrototypesStock,
	createAltTheme,
	createNoColorTheme,
	createPiHost,
	isPrototypesStock,
	loadPackTheme,
	useFakeClock,
	withCustomKeybindings,
} from "./helpers/pi-harness.ts";
import type { FakeClock, PiHostDriver } from "./helpers/pi-harness.ts";

type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

function parseRange(lines: readonly string[]): { start: number; end: number; total: number } {
	const footer = stripAnsi(lines[lines.length - 1] ?? "");
	const match = /(\d+)-(\d+)\/(\d+)/.exec(footer);
	assert.ok(match, `Expected range <start>-<end>/<total> in footer, got ${JSON.stringify(footer)}`);
	return {
		start: Number.parseInt(match[1]!, 10),
		end: Number.parseInt(match[2]!, 10),
		total: Number.parseInt(match[3]!, 10),
	};
}

// ---------------------------------------------------------------------------
// Feature F3 — Pi 1.7.0 SettingsList Hint Adaptation (5 tests)
// ---------------------------------------------------------------------------

test("/zentui modal adapts Pi 1.7.0 default lowercase SettingsList hint to include Tab/Shift+Tab section navigation", async () => {
	const sandbox = createTempSandbox("e2e-f3-default-hint-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			theme: loadPackTheme("truecolor"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const modal = await driver.openCommandModal("zentui");
		const lines = modal.render(100);

		assert.ok(lines.length >= 7, "modal has top border, tabs, divider, list items, hint, bottom border");
		assert.equal(stripAnsi(lines[0]!), "─".repeat(100));
		assert.ok(
			stripAnsi(lines[1]!).includes("Coloring / Features / Layout / Built-in segments / Extension segments"),
			"tab bar lists all 5 Zentui sections",
		);
		assert.equal(stripAnsi(lines[2]!), "─".repeat(100));
		assert.equal(stripAnsi(lines[lines.length - 1]!), "─".repeat(100));

		const hintPlain = stripAnsi(lines[lines.length - 2]!);
		assert.equal(
			hintPlain.trim(),
			"enter/space to change · Tab/Shift+Tab to switch sections · escape/ctrl+c to close",
		);
		assert.equal(hintPlain.includes("to cancel"), false, "replaces Pi 'to cancel' with 'to close'");
		assertLinesWithinWidth(lines, 100, "F3-T1 modal");
		assertNoNaNInAnsi(lines, "F3-T1 modal");
		assertNoHostileControls(lines, { label: "F3-T1 modal" });

		modal.sendKey("\x1b");
		assert.equal(modal.isClosed(), true, "Esc closes /zentui modal");
		await modal.settled;
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F3-T1");
	assert.equal(getActiveSandboxCount(), 0, "F3-T1 zero leaked sandboxes");
});

test("/zentui modal preserves adapted Pi 1.7.0 hint across all 5 sections via Tab and Shift+Tab wrapping", async () => {
	const sandbox = createTempSandbox("e2e-f3-tabs-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			extensionStatuses: { "demo-ext": "ready" },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const modal = await driver.openCommandModal("zentui");

		const assertAdaptedHint = (lines: readonly string[], sectionLabel: string): string => {
			const hintPlain = stripAnsi(lines[lines.length - 2]!);
			assert.ok(
				hintPlain.includes("Tab/Shift+Tab to switch sections"),
				`${sectionLabel}: hint includes Tab/Shift+Tab`,
			);
			assert.equal(
				hintPlain.split("Tab/Shift+Tab").length - 1,
				1,
				`${sectionLabel}: Tab/Shift+Tab appears exactly once`,
			);
			assertLinesWithinWidth(lines, 100, `F3-T2 ${sectionLabel}`);
			assertNoNaNInAnsi(lines, `F3-T2 ${sectionLabel}`);
			return stripAnsi(lines.join("\n"));
		};

		const expectedSections: ReadonlyArray<{ label: string; tokens: readonly string[] }> = [
			{ label: "Coloring", tokens: ["Starship/footer colors", "Editor + previous messages"] },
			{ label: "Features", tokens: ["Editor", "Thought trail", "Footer pulse animation"] },
			{ label: "Layout", tokens: ["Context style", "Separator", "Icon mode"] },
			{ label: "Built-in segments", tokens: ["Current directory", "(1/15)"] },
			{ label: "Extension segments", tokens: ["demo-ext placement", "demo-ext color"] },
			{ label: "Coloring (wrapped)", tokens: ["Starship/footer colors"] },
		];

		for (let i = 0; i < expectedSections.length; i += 1) {
			if (i > 0) modal.sendKey("\t");
			const section = expectedSections[i]!;
			const plain = assertAdaptedHint(modal.render(100), section.label);
			for (const token of section.tokens) {
				assert.ok(plain.includes(token), `${section.label}: expected ${JSON.stringify(token)}`);
			}
		}

		// Shift+Tab wraps backward from Coloring (0) to Extension segments (4)
		modal.sendKey("\x1b[Z");
		const backPlain = assertAdaptedHint(modal.render(100), "Extension segments (Shift+Tab)");
		assert.ok(backPlain.includes("demo-ext placement"), "Shift+Tab wraps back to Extension segments");

		modal.sendKey("\x1b");
		assert.equal(modal.isClosed(), true, "Esc closes /zentui modal");
		await modal.settled;
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F3-T2");
	assert.equal(getActiveSandboxCount(), 0, "F3-T2 zero leaked sandboxes");
});

test("/zentui modal adapts custom Pi 1.7.0 keybindings in the SettingsList hint line", async () => {
	const sandbox = createTempSandbox("e2e-f3-custom-kb-");
	try {
		await withCustomKeybindings(
			{ "tui.select.confirm": "ctrl+y", "tui.select.cancel": "ctrl+q" },
			async () => {
				let driver: PiHostDriver | undefined;
				try {
					driver = await createPiHost({
						extensions: ["zentui"],
						agentDir: sandbox.mkdir("agent"),
						cwd: sandbox.mkdir("cwd"),
						trusted: false,
						env: { ...CLEAR_TERMINAL_ENV },
					});
					await driver.startSession("startup");

					const modal = await driver.openCommandModal("zentui");
					const lines = modal.render(100);
					const expectedHint = "ctrl+y/space to change · Tab/Shift+Tab to switch sections · ctrl+q to close";
					assert.equal(stripAnsi(lines[lines.length - 2]!).trim(), expectedHint);

					modal.sendKey("\x19"); // ctrl+y cycles Starship/footer colors (terminal -> theme)
					const afterConfirm = modal.render(100);
					assert.equal(stripAnsi(afterConfirm[afterConfirm.length - 2]!).trim(), expectedHint);

					modal.sendKey("\x11"); // ctrl+q closes modal
					assert.equal(modal.isClosed(), true, "custom ctrl+q cancels/closes modal");
					await modal.settled;

					const saved = readZentuiConfig(driver.agentDir) as { colorSources?: { starship?: string } };
					assert.equal(saved.colorSources?.starship, "theme");
				} finally {
					await driver?.dispose();
				}
			},
		);
		assert.ok(
			getKeybindings().getKeys("tui.select.confirm").includes("enter"),
			"default keybindings restored after withCustomKeybindings",
		);
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F3-T3");
	assert.equal(getActiveSandboxCount(), 0, "F3-T3 zero leaked sandboxes");
});

test("/zentui modal keeps adapted Tab/Shift+Tab hint idempotent across repeated renders and live setting edits", async () => {
	const sandbox = createTempSandbox("e2e-f3-idempotent-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const modal = await driver.openCommandModal("zentui");
		const r1 = modal.render(100);
		const r2 = modal.render(100);

		modal.sendKey("\r"); // toggle Starship/footer colors -> theme
		const r3 = modal.render(100);

		modal.sendKey("\t");
		modal.sendKey("\t"); // Layout
		modal.sendKey(" "); // cycle Context style: text+gauge -> text
		const r4 = modal.render(100);

		const expected = "enter/space to change · Tab/Shift+Tab to switch sections · escape/ctrl+c to close";
		for (const [idx, frame] of [r1, r2, r3, r4].entries()) {
			const hintPlain = stripAnsi(frame[frame.length - 2]!);
			assert.ok(hintPlain.includes(expected), `render #${idx + 1}: expected adapted hint`);
			assert.equal(hintPlain.split("Tab/Shift+Tab").length - 1, 1, `render #${idx + 1}: single Tab/Shift+Tab`);
			assertLinesWithinWidth(frame, 100, `F3-T4 render #${idx + 1}`);
		}

		modal.sendKey("\x1b");
		assert.equal(modal.isClosed(), true);
		await modal.settled;

		const saved = readZentuiConfig(driver.agentDir) as {
			colorSources?: { starship?: string };
			contextStyle?: string;
		};
		assert.equal(saved.colorSources?.starship, "theme");
		assert.equal(saved.contextStyle, "text");
		assert.ok(
			driver.notifications.some((n) => n.message === "Context style: text" && n.type === "info"),
			"notifies Context style: text",
		);
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F3-T4");
	assert.equal(getActiveSandboxCount(), 0, "F3-T4 zero leaked sandboxes");
});

test("/zentui modal adapts truncated mid-width Pi 1.7.0 hints and renders clean NO_COLOR hint chrome", async () => {
	const sandbox = createTempSandbox("e2e-f3-width-nocolor-");
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	try {
		// Run NO_COLOR pass first and truecolor pass second so module-level colorMode finishes restored to "truecolor".
		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent1"),
			cwd: sandbox.mkdir("cwd1"),
			theme: createNoColorTheme(),
			env: { ...CLEAR_TERMINAL_ENV, NO_COLOR: "1" },
			trusted: false,
		});
		await driver1.startSession("startup");

		const modal1 = await driver1.openCommandModal("zentui");
		const linesNoColor = modal1.render(100);
		assert.equal(
			stripAnsi(linesNoColor[linesNoColor.length - 2]!).trim(),
			"enter/space to change · Tab/Shift+Tab to switch sections · escape/ctrl+c to close",
		);
		const zentuiOwnedChrome = [
			linesNoColor[0]!,
			linesNoColor[1]!,
			linesNoColor[2]!,
			linesNoColor[linesNoColor.length - 2]!,
			linesNoColor[linesNoColor.length - 1]!,
		];
		assertZeroAnsi(zentuiOwnedChrome, { label: "F3-T5 NO_COLOR Zentui chrome" });
		assertLinesWithinWidth(linesNoColor, 100, "F3-T5 NO_COLOR");
		assertNoNaNInAnsi(linesNoColor, "F3-T5 NO_COLOR");

		modal1.sendKey("\x1b");
		assert.equal(modal1.isClosed(), true);
		await modal1.settled;
		await driver1.dispose();
		driver1 = undefined;

		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent2"),
			cwd: sandbox.mkdir("cwd2"),
			theme: loadPackTheme("truecolor"),
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			trusted: false,
		});
		await driver2.startSession("startup");

		const modal2 = await driver2.openCommandModal("zentui");
		const lines70 = modal2.render(70);
		assertLinesWithinWidth(lines70, 70, "F3-T5 width 70");
		assert.ok(
			stripAnsi(lines70[lines70.length - 2]!).includes("enter/space to change · Tab/Shift+Tab to switch sections"),
			"width 70 preserves Tab/Shift+Tab to switch sections",
		);

		const lines45 = modal2.render(45);
		assertLinesWithinWidth(lines45, 45, "F3-T5 width 45");
		assert.ok(
			stripAnsi(lines45[lines45.length - 2]!).startsWith("  enter/space to change · Tab/Shift+Tab"),
			`width 45 injects Tab/Shift+Tab even on truncated Pi hint, got ${JSON.stringify(stripAnsi(lines45[lines45.length - 2]!))}`,
		);

		modal2.sendKey("\x1b");
		assert.equal(modal2.isClosed(), true);
		await modal2.settled;
	} finally {
		await driver2?.dispose();
		await driver1?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F3-T5");
	assert.equal(getActiveSandboxCount(), 0, "F3-T5 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F6 — Pi 1.7.0 Dialog Mouse & Keybinding Support (6 tests)
// ---------------------------------------------------------------------------

test("/zentui SettingsModal switches section tabs directly via left mouse click and press on the tab bar", async () => {
	const sandbox = createTempSandbox("e2e-f6-tabs-mouse-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const modal = await driver.openCommandModal("zentui");
		let lines = modal.render(100);
		const tabBar = stripAnsi(lines[1]!);
		const layoutX = tabBar.indexOf("Layout") + 1;
		const builtinX = tabBar.indexOf("Built-in segments") + 1;
		const featuresX = tabBar.indexOf("Features") + 1;
		assert.ok(layoutX > 0 && builtinX > layoutX && featuresX > 0, "tab coordinates resolved from tab bar");

		const res1 = modal.sendMouse({ type: "click", button: "left", x: layoutX, y: 1, width: 100, height: lines.length });
		assert.deepEqual(res1, { handled: true, focus: true, render: true });
		lines = modal.render(100);
		const layoutPlain = stripAnsi(lines.join("\n"));
		assert.ok(layoutPlain.includes("Context style") && layoutPlain.includes("Separator"));

		const res2 = modal.sendMouse({
			type: "press",
			button: "left",
			x: builtinX,
			y: 1,
			width: 100,
			height: lines.length,
		});
		assert.deepEqual(res2, { handled: true, focus: true, render: true });
		lines = modal.render(100);
		const builtinPlain = stripAnsi(lines.join("\n"));
		assert.ok(builtinPlain.includes("Current directory") && builtinPlain.includes("(1/15)"));

		const res3 = modal.sendMouse({
			type: "click",
			button: "left",
			x: builtinX,
			y: 1,
			width: 100,
			height: lines.length,
		});
		assert.deepEqual(res3, { handled: true, focus: true, render: false });

		const res4 = modal.sendMouse({
			type: "click",
			button: "left",
			x: featuresX,
			y: 1,
			width: 100,
			height: lines.length,
		});
		assert.deepEqual(res4, { handled: true, focus: true, render: true });
		lines = modal.render(100);
		assert.ok(stripAnsi(lines.join("\n")).includes("Thought trail"));
		assertLinesWithinWidth(lines, 100, "F6-T1 modal");
		assertNoNaNInAnsi(lines, "F6-T1 modal");

		modal.sendKey("\x1b");
		assert.equal(modal.isClosed(), true);
		await modal.settled;
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F6-T1");
	assert.equal(getActiveSandboxCount(), 0, "F6-T1 zero leaked sandboxes");
});

test("/zentui SettingsModal forwards left press and click into SettingsList items to select and persist settings", async () => {
	const sandbox = createTempSandbox("e2e-f6-list-click-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const modal = await driver.openCommandModal("zentui");
		let lines = modal.render(100);
		const layoutX = stripAnsi(lines[1]!).indexOf("Layout") + 1;
		assert.ok(layoutX > 0);
		modal.sendMouse({ type: "click", button: "left", x: layoutX, y: 1, width: 100, height: lines.length });
		lines = modal.render(100);

		const sepRow = lines.findIndex((line) => stripAnsi(line).includes("Separator"));
		assert.equal(sepRow, 4, "Separator is the 2nd item row (row 4 below 3 header rows)");

		const pressRes = modal.sendMouse({
			type: "press",
			button: "left",
			x: 6,
			y: sepRow,
			width: 100,
			height: lines.length,
		});
		assert.equal(pressRes?.handled, true);
		assert.equal(pressRes?.focus, true);

		const clickRes = modal.sendMouse({
			type: "click",
			button: "left",
			x: 6,
			y: sepRow,
			width: 100,
			height: lines.length,
		});
		assert.equal(clickRes?.handled, true);

		const afterClick = modal.render(100);
		assert.ok(stripAnsi(afterClick[sepRow]!).includes("none"), "Separator value updated to none in UI");
		assert.ok(
			driver.notifications.some((n) => n.message === "Separator: none" && n.type === "info"),
			"notifies Separator: none",
		);
		assert.equal((readZentuiConfig(driver.agentDir) as { separator?: string }).separator, "none");

		modal.sendKey("\x1b");
		assert.equal(modal.isClosed(), true);
		await modal.settled;
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F6-T2");
	assert.equal(getActiveSandboxCount(), 0, "F6-T2 zero leaked sandboxes");
});

test("/zentui SettingsModal handles mouse wheel scrolling across multi-page Built-in segments list", async () => {
	const sandbox = createTempSandbox("e2e-f6-list-wheel-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const modal = await driver.openCommandModal("zentui");
		const startLines = modal.render(100);
		const builtinX = stripAnsi(startLines[1]!).indexOf("Built-in segments") + 1;
		assert.ok(builtinX > 0);
		modal.sendMouse({ type: "click", button: "left", x: builtinX, y: 1, width: 100, height: startLines.length });
		const initial = modal.render(100);
		assert.ok(stripAnsi(initial.join("\n")).includes("(1/15)"));

		const rendersBefore = driver.tui.requestRenderCount;
		for (let i = 0; i < 3; i += 1) {
			const res = modal.sendMouse({
				type: "wheel",
				button: "none",
				x: 10,
				y: 5,
				wheelDelta: 1,
				width: 100,
				height: initial.length,
			});
			assert.deepEqual(res, { handled: true, render: true });
		}
		const afterDown = modal.render(100);
		assert.ok(stripAnsi(afterDown.join("\n")).includes("(4/15)"));

		for (let i = 0; i < 2; i += 1) {
			const res = modal.sendMouse({
				type: "wheel",
				button: "none",
				x: 10,
				y: 5,
				wheelDelta: -1,
				width: 100,
				height: initial.length,
			});
			assert.deepEqual(res, { handled: true, render: true });
		}
		const afterUp = modal.render(100);
		assert.ok(stripAnsi(afterUp.join("\n")).includes("(2/15)"));

		// Scroll back to index 0, then verify top boundary clamp returns render: false
		modal.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: -1, width: 100, height: initial.length });
		const atTop = modal.sendMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 5,
			wheelDelta: -1,
			width: 100,
			height: initial.length,
		});
		assert.deepEqual(atTop, { handled: true, render: false });

		assert.ok(driver.tui.requestRenderCount > rendersBefore, "wheel scrolling triggers tui.requestRender()");
		assertLinesWithinWidth(afterDown, 100, "F6-T3 afterDown");
		assertLinesWithinWidth(afterUp, 100, "F6-T3 afterUp");

		modal.sendKey("\x1b");
		assert.equal(modal.isClosed(), true);
		await modal.settled;
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F6-T3");
	assert.equal(getActiveSandboxCount(), 0, "F6-T3 zero leaked sandboxes");
});

test("/sakura-changelog viewer scrolls smoothly with mouse wheel up and down", async () => {
	const sandbox = createTempSandbox("e2e-f6-changelog-wheel-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["changelog"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			terminal: { columns: 100, rows: 24 },
			env: { ...CLEAR_TERMINAL_ENV },
		});

		const modal = await driver.openCommandModal("sakura-changelog");
		const initial = modal.render(100);
		const r0 = parseRange(initial);
		assert.equal(r0.start, 1);
		assert.equal(r0.end, 16);
		assert.ok(r0.total > 25, `Expected changelog total > 25 lines, got ${r0.total}`);

		const rendersBefore = driver.tui.requestRenderCount;
		const res1 = modal.sendMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 5,
			wheelDelta: 3,
			width: 100,
			height: initial.length,
		});
		assert.deepEqual(res1, { handled: true, render: true });
		const afterDown1 = modal.render(100);
		const r1 = parseRange(afterDown1);
		assert.equal(r1.start, 4);
		assert.equal(r1.end, 19);
		assert.notEqual(stripAnsi(afterDown1[0]!), stripAnsi(initial[0]!));

		const res2 = modal.sendMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 5,
			wheelDelta: 5,
			width: 100,
			height: initial.length,
		});
		assert.deepEqual(res2, { handled: true, render: true });
		const afterDown2 = modal.render(100);
		const r2 = parseRange(afterDown2);
		assert.equal(r2.start, 9);
		assert.equal(r2.end, 24);

		const res3 = modal.sendMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 5,
			wheelDelta: -4,
			width: 100,
			height: initial.length,
		});
		assert.deepEqual(res3, { handled: true, render: true });
		const afterUp = modal.render(100);
		const r3 = parseRange(afterUp);
		assert.equal(r3.start, 5);
		assert.equal(r3.end, 20);

		const clickRes = modal.sendMouse({
			type: "click",
			button: "left",
			x: 10,
			y: 5,
			width: 100,
			height: initial.length,
		});
		assert.equal(clickRes, undefined, "non-wheel click is not consumed by changelog viewer");
		assert.ok(driver.tui.requestRenderCount >= rendersBefore + 3);
		assertLinesWithinWidth(afterUp, 100, "F6-T4 afterUp");
		assertNoNaNInAnsi(afterUp, "F6-T4 afterUp");

		modal.sendKey("q");
		assert.equal(modal.isClosed(), true);
		await modal.settled;
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F6-T4");
	assert.equal(getActiveSandboxCount(), 0, "F6-T4 zero leaked sandboxes");
});

test("/sakura-changelog viewer honors custom Pi 1.7.0 tui.select.* keybindings for scrolling and closing", async () => {
	const sandbox = createTempSandbox("e2e-f6-changelog-kb-");
	try {
		await withCustomKeybindings(
			{
				"tui.select.down": "ctrl+n",
				"tui.select.up": "ctrl+p",
				"tui.select.pageDown": "ctrl+f",
				"tui.select.pageUp": "ctrl+b",
				"tui.select.cancel": "ctrl+w",
			},
			async () => {
				let driver: PiHostDriver | undefined;
				try {
					driver = await createPiHost({
						extensions: ["changelog"],
						agentDir: sandbox.mkdir("agent"),
						cwd: sandbox.mkdir("cwd"),
						terminal: { columns: 100, rows: 24 },
						env: { ...CLEAR_TERMINAL_ENV },
					});

					const modal = await driver.openCommandModal("sakura-changelog");
					const r0 = parseRange(modal.render(100));
					assert.equal(r0.start, 1);
					assert.equal(r0.end, 16);

					modal.sendKey("\x0e"); // ctrl+n -> down 1
					const r1 = parseRange(modal.render(100));
					assert.equal(r1.start, 2);
					assert.equal(r1.end, 17);

					modal.sendKey("\x06"); // ctrl+f -> pageDown 16
					const lines2 = modal.render(100);
					const r2 = parseRange(lines2);
					assert.equal(r2.start, 18);
					assert.equal(r2.end, 33);
					assertLinesWithinWidth(lines2, 100, "F6-T5 pageDown");

					modal.sendKey("\x02"); // ctrl+b -> pageUp 16
					const r3 = parseRange(modal.render(100));
					assert.equal(r3.start, 2);
					assert.equal(r3.end, 17);

					modal.sendKey("\x10"); // ctrl+p -> up 1
					const r4 = parseRange(modal.render(100));
					assert.equal(r4.start, 1);
					assert.equal(r4.end, 16);

					modal.sendKey("\x17"); // ctrl+w -> cancel
					assert.equal(modal.isClosed(), true, "custom ctrl+w closes changelog viewer");
					await modal.settled;
				} finally {
					await driver?.dispose();
				}
			},
		);
		assert.ok(
			getKeybindings().getKeys("tui.select.cancel").includes("escape"),
			"default keybindings restored after withCustomKeybindings",
		);
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F6-T5");
	assert.equal(getActiveSandboxCount(), 0, "F6-T5 zero leaked sandboxes");
});

test("/sakura-changelog viewer supports default navigation keys (arrows, j/k, PgUp/PgDn, Home/End) and closes on Esc, q, and Enter", async () => {
	const sandbox = createTempSandbox("e2e-f6-changelog-keys-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["changelog"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			terminal: { columns: 100, rows: 24 },
			env: { ...CLEAR_TERMINAL_ENV },
		});

		const modal = await driver.openCommandModal("sakura-changelog");
		const initLines = modal.render(100);
		assertLinesWithinWidth(initLines, 100, "F6-T6 initial");
		const { total } = parseRange(initLines);
		assert.ok(total > 32, `Expected changelog total > 32 lines, got ${total}`);

		const navSteps: ReadonlyArray<{ key: string; label: string; start: number; end: number }> = [
			{ key: "\x1b[B", label: "Down", start: 2, end: 17 },
			{ key: "j", label: "j", start: 3, end: 18 },
			{ key: "k", label: "k", start: 2, end: 17 },
			{ key: "\x1b[A", label: "Up", start: 1, end: 16 },
			{ key: " ", label: "Space/PgDn", start: 17, end: 32 },
			{ key: "\x1b[5~", label: "PgUp", start: 1, end: 16 },
			{ key: "G", label: "G (End)", start: total - 15, end: total },
			{ key: "g", label: "g (Home)", start: 1, end: 16 },
		];
		for (const step of navSteps) {
			modal.sendKey(step.key);
			const rendered = modal.render(100);
			assertLinesWithinWidth(rendered, 100, `F6-T6 ${step.label}`);
			const range = parseRange(rendered);
			assert.equal(range.start, step.start, `${step.label}: start`);
			assert.equal(range.end, step.end, `${step.label}: end`);
		}

		modal.sendKey("\x1b");
		assert.equal(modal.isClosed(), true, "Esc closes changelog viewer");
		await modal.settled;

		for (const [label, key] of [
			["q", "q"],
			["Enter", "\r"],
		] as const) {
			const nextModal = await driver.openCommandModal("sakura-changelog");
			assertLinesWithinWidth(nextModal.render(100), 100, `F6-T6 ${label}`);
			nextModal.sendKey(key);
			assert.equal(nextModal.isClosed(), true, `${label} closes changelog viewer`);
			await nextModal.settled;
		}
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F6-T6");
	assert.equal(getActiveSandboxCount(), 0, "F6-T6 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F11 — Zentui Core Lifecycle, Extension Status & /zentui CLI (6 tests)
// ---------------------------------------------------------------------------

test("Pi 1.7.0 session_start and session_shutdown cycle cleanly across startup, new, resume, fork, reload, and quit restoring stock prototypes", async () => {
	const sandbox = createTempSandbox("e2e-f11-lifecycle-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});

		const assertInstalled = (stage: string): void => {
			assert.notEqual(driver!.footerComponent, undefined, `${stage}: footer installed`);
			assert.notEqual(driver!.editorFactory, undefined, `${stage}: editor factory installed`);
			assert.equal(stripAnsi(driver!.hiddenThinkingLabel ?? ""), "✦ Thought", `${stage}: thinking label installed`);
			assert.equal(isPrototypesStock().ok, false, `${stage}: prototype patches active while running`);
			assertLinesWithinWidth(driver!.renderFooter(100), 100, `${stage}: footer render`);
		};

		const assertUninstalled = (stage: string): void => {
			assertPrototypesStock(stage);
			assert.equal(driver!.footerComponent, undefined, `${stage}: footer cleared`);
			assert.equal(driver!.editorFactory, undefined, `${stage}: editor cleared`);
			assert.equal(driver!.hiddenThinkingLabel, undefined, `${stage}: hiddenThinkingLabel cleared`);
		};

		await driver.startSession("startup");
		assertInstalled("startup");

		for (const reason of ["new", "resume", "fork", "reload"] as const) {
			await driver.shutdownSession(reason);
			assertUninstalled(`after shutdown(${reason})`);
			await driver.startSession(reason);
			assertInstalled(`after start(${reason})`);
		}

		await driver.shutdownSession("quit");
		assertUninstalled("after shutdown(quit)");

		// Repeated shutdown is idempotent
		await driver.shutdownSession("quit");
		assertPrototypesStock("after repeated shutdown(quit)");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F11-T1");
	assert.equal(getActiveSandboxCount(), 0, "F11-T1 zero leaked sandboxes");
});

test("mid-session /theme switch updates editor chrome, bash mode color, footer, and colorMode live without session restart", async () => {
	const sandbox = createTempSandbox("e2e-f11-live-theme-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			theme: loadPackTheme("truecolor"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const editor = driver.createEditor({ text: "!echo sakura" });
		const sakuraLines = editor.render(80);
		assert.ok(
			sakuraLines[0]!.includes("\x1b[38;2;174;229;197m"),
			"initial bashMode border uses sakura mint (#AEE5C5)",
		);

		driver.switchTheme(createAltTheme("truecolor"));
		editor.invalidate();
		const altLines = editor.render(80);
		assertLinesWithinWidth(altLines, 80, "F11-T2 alt theme editor");
		assert.ok(
			altLines[0]!.includes("\x1b[38;2;255;158;0m"),
			"after /theme switch, bashMode border updates live to alt peach (#FF9E00)",
		);
		assert.equal(
			altLines[0]!.includes("\x1b[38;2;174;229;197m"),
			false,
			"no stale sakura mint after /theme switch",
		);

		driver.switchTheme(createNoColorTheme());
		editor.invalidate();
		const noColorEditorLines = editor.render(80);
		const noColorFooterLines = driver.renderFooter(100);
		assertZeroAnsi(noColorFooterLines, { label: "F11-T2 footer after switch to no-color theme" });
		assert.ok(noColorEditorLines.length >= 4, "no-color editor renders borders, rail, and body");
		assertZeroAnsi(
			[noColorEditorLines[0]!, noColorEditorLines[1]!, noColorEditorLines[noColorEditorLines.length - 1]!],
			{ label: "F11-T2 editor borders/rail after switch to no-color theme" },
		);
		assert.doesNotMatch(
			noColorEditorLines.join("\n"),
			/\x1b\[(?:[0-9;:]*;)?(?:3[0-7]|4[0-7]|9[0-7]|10[0-7]|38|48)(?:[;:][0-9;:]*)?m/,
			"editor emits zero color SGR sequences after switch to no-color theme",
		);
		assertLinesWithinWidth(noColorEditorLines, 80, "F11-T2 no-color editor");
		assertNoNaNInAnsi(noColorEditorLines, "F11-T2 no-color editor");

		// Switch back to Sakura truecolor so bashMode recovers live and module-level colorMode finishes restored.
		driver.switchTheme(loadPackTheme("truecolor"));
		editor.invalidate();
		const restoredEditorLines = editor.render(80);
		assertLinesWithinWidth(restoredEditorLines, 80, "F11-T2 restored truecolor editor");
		assert.ok(
			restoredEditorLines[0]!.includes("\x1b[38;2;174;229;197m"),
			"after switching back to sakura truecolor theme, bashMode border recovers live (#AEE5C5)",
		);
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F11-T2");
	assert.equal(getActiveSandboxCount(), 0, "F11-T2 zero leaked sandboxes");
});

test("agent_settled stops footerPulse safely and session_start reload cleanly uninstalls disabled features and clock timers", async (t: TestContext) => {
	const sandbox = createTempSandbox("e2e-f11-reload-settled-");
	let clock: FakeClock | undefined;
	let driver: PiHostDriver | undefined;
	try {
		clock = useFakeClock(t);
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");

		writeZentuiConfig(agentDir, {
			features: { editor: true, statusLine: true, messageStyle: true },
			footerFormat: "$cwd $fill $context $tokens $cost",
			contextStyle: "text+gauge",
			animations: { footerPulse: true },
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			contextUsage: { tokens: 40_000, contextWindow: 200_000, percent: 20 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});

		// Part A: agent_settled safety reset stops footerPulse even without agent_end
		await driver.startSession("startup");
		clock.tick(20);
		await driver.emit("agent_start");
		const beforePulse = driver.tui.requestRenderCount;
		clock.step(600, 100);
		assert.ok(driver.tui.requestRenderCount >= beforePulse + 2, "pulse ticks while agent is working");

		await driver.emit("agent_settled", { aborted: false });
		const afterSettled = driver.tui.requestRenderCount;
		clock.step(1_000, 250);
		assert.equal(driver.tui.requestRenderCount, afterSettled, "agent_settled stops footerPulse");

		// Part A2: Pi 1.7.0 wired events — model_select, thinking_level_select, session_tree, and session_compact
		const editor = driver.createEditor({ text: "wired events" });
		const initMeta = stripAnsi(editor.render(80).at(-2) ?? "");
		assert.ok(initMeta.includes("claude-sonnet-4-6") && initMeta.includes("Anthropic") && initMeta.includes("high"));

		// Stream liveContext -> model_select clears liveContext and updates editor metadata live
		await driver.emit("agent_start");
		await driver.emit("message_update", {
			message: { role: "assistant", usage: { totalTokens: 100_000 } },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streaming" },
		});
		clock.step(260, 130);
		assert.ok(
			stripAnsi(driver.renderFooter(120)[0] ?? "").includes("50%/200k"),
			"streaming liveContext updates footer to 50%/200k before model_select",
		);

		driver.setModel({ provider: "openai", id: "gpt-5", contextWindow: 100_000 });
		driver.setContextUsage({ tokens: 20_000, contextWindow: 100_000, percent: 20 });
		await driver.emit("model_select", { model: driver.ctx.model });
		const afterModelFooter = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.equal(afterModelFooter.includes("50%/200k"), false, "model_select clears streaming liveContext");
		assert.ok(afterModelFooter.includes("20%/100k"), `model_select restores baseline context for new model: ${afterModelFooter}`);
		const afterModelMeta = stripAnsi(editor.render(80).at(-2) ?? "");
		assert.ok(afterModelMeta.includes("gpt-5") && afterModelMeta.includes("OpenAI"), `model_select updates editor: ${afterModelMeta}`);
		assert.equal(afterModelMeta.includes("claude-sonnet-4-6"), false, "old model cleared from editor metadata");

		// thinking_level_select cycles high -> xhigh -> max -> off live
		for (const level of ["xhigh", "max", "off"] as const) {
			driver.setThinkingLevel(level);
			await driver.emit("thinking_level_select", { thinkingLevel: level });
			const lines = editor.render(80);
			assertLinesWithinWidth(lines, 80, `F11-T3 thinking_level_select ${level}`);
			assertNoNaNInAnsi(lines, `F11-T3 thinking_level_select ${level}`);
			const metaPlain = stripAnsi(lines.at(-2) ?? "");
			if (level === "off") {
				assert.equal(/\b(?:high|xhigh|max|off)\b/.test(metaPlain), false, `off thinking level omitted from editor: ${metaPlain}`);
			} else {
				assert.ok(metaPlain.includes(level), `editor metadata shows ${level}: ${metaPlain}`);
			}
		}
		await driver.emit("agent_settled", { aborted: false });

		// session_tree refreshes footer token/cost totals from updated sessionManager entries
		driver.addSessionEntry({
			type: "message",
			id: "tree-1",
			message: {
				role: "assistant",
				usage: { input: 2_000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0.025 } },
			},
		});
		driver.setLeafId("tree-1");
		await driver.emit("session_tree");
		const tree1Plain = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.ok(tree1Plain.includes("↑2.0k ↓500") && tree1Plain.includes("$0.025"), `session_tree #1 usage: ${tree1Plain}`);

		driver.clearSessionEntries();
		driver.addSessionEntry({
			type: "message",
			id: "tree-2",
			message: {
				role: "assistant",
				usage: { input: 5_000, output: 1_200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.09 } },
			},
		});
		driver.setLeafId("tree-2");
		await driver.emit("session_tree");
		const tree2Plain = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.ok(tree2Plain.includes("↑5.0k ↓1.2k") && tree2Plain.includes("$0.090"), `session_tree #2 usage: ${tree2Plain}`);
		assert.equal(tree2Plain.includes("$0.025"), false, "session_tree replaces stale session cost");

		// session_compact clears active streaming liveContext AND refreshes session usage
		await driver.emit("agent_start");
		await driver.emit("message_update", {
			message: { role: "assistant", usage: { totalTokens: 80_000 } },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "pre-compact" },
		});
		clock.step(260, 130);
		const preCompactPlain = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.ok(
			preCompactPlain.includes("80%/100k"),
			`streaming liveContext active at 80%/100k before session_compact, got: ${preCompactPlain}`,
		);
		driver.clearSessionEntries();
		driver.addSessionEntry({
			type: "message",
			id: "compact-1",
			message: {
				role: "assistant",
				usage: { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.125 } },
			},
		});
		driver.setLeafId("compact-1");
		driver.setContextUsage({ tokens: 10_000, contextWindow: 100_000, percent: 10 });
		await driver.emit("session_compact");
		const compactPlain = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.equal(compactPlain.includes("80%/100k"), false, "session_compact clears streaming liveContext");
		assert.ok(compactPlain.includes("10%/100k"), `session_compact renders compacted context: ${compactPlain}`);
		assert.ok(
			compactPlain.includes("↑1.0k ↓200") && compactPlain.includes("$0.125"),
			`session_compact refreshes session tokens/cost: ${compactPlain}`,
		);
		await driver.emit("agent_settled", { aborted: false });

		// Part B: clockTimer active, then clean uninstall on session_start("reload") without session_shutdown
		writeZentuiConfig(agentDir, {
			features: { editor: true, statusLine: true, messageStyle: true },
			footerFormat: "",
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: false,
				gitStatus: false,
				runtime: false,
				context: true,
				tokens: false,
				cost: false,
				time: true,
				sessionDuration: true,
			},
			animations: { footerPulse: false },
		});
		await driver.startSession("reload");
		clock.tick(20);
		const beforeClock = driver.tui.requestRenderCount;
		clock.step(1_200, 100);
		const clockRenders = driver.tui.requestRenderCount;
		assert.ok(clockRenders > beforeClock, "clockTimer ticks while statusLine + sessionDuration enabled");

		writeZentuiConfig(agentDir, {
			features: { editor: false, statusLine: false, messageStyle: false },
			footerSegments: { time: true, sessionDuration: true },
		});
		await driver.startSession("reload");
		clock.tick(20);
		const afterDisable = driver.tui.requestRenderCount;
		clock.step(65_000, 5_000);

		assert.equal(driver.footerComponent, undefined, "installUi uninstalls footer when statusLine disabled");
		assert.equal(driver.editorFactory, undefined, "installUi uninstalls editor when editor disabled");
		assert.equal(driver.hiddenThinkingLabel, undefined, "installUi clears hiddenThinkingLabel when messageStyle disabled");
		assertPrototypesStock("installUi uninstalls prototype patches on reload");
		assert.equal(
			driver.tui.requestRenderCount,
			afterDisable,
			"stopClockTimer prevents clock ticks after statusLine disabled",
		);
	} finally {
		await driver?.dispose();
		clock?.restore();
		sandbox.cleanup();
	}

	assertPrototypesStock("F11-T3");
	assert.equal(getActiveSandboxCount(), 0, "F11-T3 zero leaked sandboxes");
});

test("foreign custom editor and foreign footer coexist with Zentui and are cleanly restored on disable and session_shutdown", async () => {
	const sandbox = createTempSandbox("e2e-f11-coexist-");
	let driver: PiHostDriver | undefined;
	try {
		class ForeignInsertEditor extends CustomEditor {
			getMode(): string {
				return "INSERT";
			}
		}

		const foreignEditorFactory: EditorFactory = (tui, theme, kb) => new ForeignInsertEditor(tui, theme, kb);
		const foreignFooterFactory = () => ({
			render: (): readonly string[] => ["FOREIGN FOOTER"],
			invalidate(): void {},
			dispose(): void {},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});

		driver.ctx.ui.setEditorComponent(foreignEditorFactory);
		await driver.startSession("startup");

		assert.notStrictEqual(driver.editorFactory, foreignEditorFactory, "Zentui wraps foreign editor factory");
		const editor = driver.createEditor({ text: "hello foreign" });
		const rendered = editor.render(80);
		const plain = stripAnsi(rendered.join("\n"));
		assert.ok(plain.includes("hello foreign"), "renders editor text");
		assert.ok(plain.includes("INSERT"), "renders foreign Vim mode badge");
		assert.ok(plain.includes("─".repeat(80)), "renders Sakura frame borders");

		await driver.runCommand("zentui", "editor disable");
		assert.strictEqual(driver.editorFactory, foreignEditorFactory, "editor disable restores foreign editor");

		await driver.runCommand("zentui", "editor enable");
		assert.notStrictEqual(driver.editorFactory, foreignEditorFactory, "editor enable re-wraps foreign editor");

		driver.ctx.ui.setFooter(foreignFooterFactory);
		await driver.runCommand("zentui", "statusline disable");
		assert.strictEqual(driver.footerFactory, foreignFooterFactory, "statusline disable leaves foreign footer intact");

		await driver.shutdownSession("quit");
		assert.strictEqual(driver.footerFactory, foreignFooterFactory, "quit leaves foreign footer intact");
		assert.strictEqual(driver.editorFactory, foreignEditorFactory, "quit restores foreign editor factory");
		assertPrototypesStock("after quit with foreign editor/footer");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F11-T4");
	assert.equal(getActiveSandboxCount(), 0, "F11-T4 zero leaked sandboxes");
});

test("extension statuses enforce placement sorting, BiDi stripping, collision-free SGR, original-mode SGR reset, and NO_COLOR stripping", async () => {
	const sandbox = createTempSandbox("e2e-f11-ext-status-");
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");

		writeZentuiConfig(agentDir, {
			footerFormat: "$cwd",
			extensionStatuses: {
				defaultPlacement: "right",
				placements: {
					"zeta-l": "left",
					"alpha-l": "left",
					"beta-m": "middle",
					"gamma-r": "right",
					"hidden-x": "off",
				},
				colorModes: {
					"zeta-l": "zentui",
					"alpha-l": "zentui",
					"beta-m": "original",
					"gamma-r": "original",
				},
			},
		});

		// Run NO_COLOR pass first and truecolor pass second so module-level colorMode finishes restored to "truecolor".
		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			theme: createNoColorTheme(),
			env: { ...CLEAR_TERMINAL_ENV, NO_COLOR: "1" },
			extensionStatuses: {
				"beta-m": "\x1b[32mOK __ZENTUI_SGR_0__",
			},
		});
		await driver1.startSession("startup");
		const noColorLines = driver1.renderFooter(140);
		assert.ok(stripAnsi(noColorLines[0]!).includes("OK __ZENTUI_SGR_0__"));
		assertZeroAnsi(noColorLines, { label: "F11-T5 NO_COLOR strips original-mode SGR" });

		await driver1.dispose();
		driver1 = undefined;

		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			theme: loadPackTheme("truecolor"),
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			extensionStatuses: {
				// Insert zeta-l before alpha-l so alphabetical intra-placement sorting is actively verified.
				"zeta-l": "zetaLeft",
				"alpha-l": "left\u202eStatus",
				"beta-m": "\x1b[32mOK __ZENTUI_SGR_0__",
				"gamma-r": "\x1b[36mRIGHT\u2066TAG",
				"hidden-x": "OFF_HIDDEN",
			},
		});
		await driver2.startSession("startup");
		const lines = driver2.renderFooter(140);
		const plain = stripAnsi(lines[0]!);
		assert.ok(plain.includes("leftStatus"), "alpha-l rendered with BiDi stripped");
		assert.ok(plain.includes("zetaLeft"), "zeta-l rendered");
		assert.ok(plain.includes("OK __ZENTUI_SGR_0__"), "literal placeholder text is not corrupted");
		assert.ok(plain.includes("RIGHTTAG"), "gamma-r rendered with BiDi stripped");
		assert.equal(plain.includes("OFF_HIDDEN"), false, "off placement hides status");
		assert.ok(
			plain.indexOf("leftStatus") < plain.indexOf("zetaLeft"),
			"intra-placement alphabetical key sort puts alpha-l before zeta-l",
		);
		assert.ok(
			plain.indexOf("zetaLeft") < plain.indexOf("OK __ZENTUI_SGR_0__") &&
				plain.indexOf("OK __ZENTUI_SGR_0__") < plain.indexOf("RIGHTTAG"),
			"left < middle < right placement order enforced",
		);
		assert.ok(lines[0]!.includes("\x1b[32m"), "original mode preserves valid SGR color under truecolor");
		assertNoBidiOverrides(lines, "F11-T5 BiDi stripped in zentui & original modes");
		assertNoHostileControls(lines, { label: "F11-T5" });
		assertSgrBalancedOrReset(lines[0]!, "F11-T5 unclosed original SGR terminated with reset");
		assertLinesWithinWidth(lines, 140, "F11-T5 truecolor");
	} finally {
		await driver2?.dispose();
		await driver1?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F11-T5");
	assert.equal(getActiveSandboxCount(), 0, "F11-T5 zero leaked sandboxes");
});

test("/zentui CLI toggles all targets including thinking-trail, manages footer format, guards fixed-editor, and lists thinking-trail in usage and completions", async () => {
	const sandbox = createTempSandbox("e2e-f11-cli-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		await driver.runCommand("zentui", "thinking-trail disable");
		await driver.runCommand("zentui", "thinking-trail toggle");
		await driver.runCommand("zentui", "copy-friendly on");
		await driver.runCommand("zentui", "pulse enable");
		await driver.runCommand("zentui", 'format "$cwd $fill $context"');
		await driver.runCommand("zentui", "format clear");

		const expectedMessages = [
			"Thought trail: disabled",
			"Thought trail: enabled",
			"Copy-friendly mode: enabled",
			"Footer pulse animation: enabled",
			"Footer format: $cwd $fill $context",
			"Footer format cleared (using default layout)",
		];
		assert.deepEqual(
			driver.notifications.slice(0, expectedMessages.length).map((n) => n.message),
			expectedMessages,
		);

		const saved = readZentuiConfig(driver.agentDir) as {
			features?: { thinkingTrail?: boolean; copyFriendly?: boolean };
			animations?: { footerPulse?: boolean };
			footerFormat?: string;
		};
		assert.equal(saved.features?.thinkingTrail, true);
		assert.equal(saved.features?.copyFriendly, true);
		assert.equal(saved.animations?.footerPulse, true);
		assert.equal(saved.footerFormat, "");

		const completions = await driver.getCompletions("zentui", "thinking");
		assert.ok(Array.isArray(completions), "getCompletions('zentui', 'thinking') returns suggestions");
		const compValues = completions.map((c) => c.value);
		assert.ok(compValues.includes("thinking-trail enable"), "completions include thinking-trail enable");
		assert.ok(compValues.includes("thinking-trail disable"), "completions include thinking-trail disable");
		assert.ok(compValues.includes("thinking-trail toggle"), "completions include thinking-trail toggle");

		await driver.runCommand("zentui", "unknown-arg");
		const usageNotice = driver.notifications[driver.notifications.length - 1];
		assert.equal(usageNotice?.type, "warning");
		assert.ok(usageNotice?.message.includes("Usage: /zentui"), "unknown-arg prints /zentui usage");
		assert.ok(usageNotice?.message.includes("thinking-trail"), "usage text documents thinking-trail target");

		await driver.runCommand("zentui", "fixed-editor enable");
		const removedNotice = driver.notifications[driver.notifications.length - 1];
		assert.equal(removedNotice?.type, "warning");
		assert.ok(removedNotice?.message.includes("Zentui fixed-editor was removed"));
		assert.ok(removedNotice?.message.includes("tuiMode"));
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F11-T6");
	assert.equal(getActiveSandboxCount(), 0, "F11-T6 zero leaked sandboxes");
});
