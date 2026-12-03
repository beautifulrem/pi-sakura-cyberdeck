// Pairwise cross-feature E2E tests (P1-P10) — UI, Theme, Config, Modals & Animations.
// Strictly black-box: imports only node:*, @earendil-works/pi-tui, and ./helpers/*.ts.

import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { EditorTheme, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	assert256ColorOnly,
	assertIdentityCachedRender,
	assertLinesWithinWidth,
	assertNoBidiOverrides,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertNonMutatingRender,
	assertSgrBalancedOrReset,
	assertTruecolorOnly,
	assertZeroAnsi,
	makeMouseEvent,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	MATRIX_CONFIG_NAME,
	ZENTUI_CONFIG_NAME,
	createGitRepo,
	createTempSandbox,
	getActiveSandboxCount,
	readMatrixConfig,
	readZentuiConfig,
	writeMatrixConfig,
	writeOversizedConfig,
	writeRawConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	assertPrototypesStock,
	createAltTheme,
	createDefaultKeybindings,
	createNoColorTheme,
	createPiHost,
	getAgentDir,
	loadPackTheme,
	useFakeClock,
} from "./helpers/pi-harness.ts";
import type { ModalHandle, PiHostDriver } from "./helpers/pi-harness.ts";

function restoreEnvVar(name: string, saved: string | undefined): void {
	if (saved === undefined) {
		delete process.env[name];
	} else {
		process.env[name] = saved;
	}
}

function assertPi170ModalHint(lines: readonly string[], width: number, label: string): void {
	assertLinesWithinWidth(lines, width, label);
	assertNoNaNInAnsi(lines, label);
	const hint = stripAnsi(lines[lines.length - 2] ?? "");
	assert.ok(
		hint.includes("Tab/Shift+Tab to switch sections"),
		`${label}: expected section hint in ${JSON.stringify(hint)}`,
	);
	assert.ok(
		hint.includes("enter/space to change"),
		`${label}: expected Pi 1.7.0 lowercase 'enter/space to change' hint in ${JSON.stringify(hint)}`,
	);
	assert.ok(
		hint.includes("escape/ctrl+c to close"),
		`${label}: expected 'escape/ctrl+c to close' hint in ${JSON.stringify(hint)}`,
	);
}

function clickModalRow(modal: ModalHandle, x: number, y: number, width: number, height: number): void {
	modal.sendMouse({ type: "press", button: "left", x, y, width, height });
	modal.sendMouse({ type: "click", button: "left", x, y, width, height });
}

test("post-import --agent-dir switch + /zentui CLI edits + reload persistence", async () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const sandbox = createTempSandbox("sakura-t3-p1-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDirA = sandbox.mkdir("profile-a");
		const agentDirB = sandbox.path("nested", "deeper", "profile-b");
		const workDir = sandbox.mkdir("p1-work");

		writeZentuiConfig(agentDirA, {
			features: { copyFriendly: false, thinkingTrail: true, messageStyle: true },
			animations: { footerPulse: false },
			footerFormat: "$cwd $fill $cost",
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDirA,
			cwd: workDir,
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});

		// 1. Verify Profile A active on initial startup.
		await driver.startSession("startup");
		const footA = stripAnsi(driver.renderFooter(100)[0] ?? "");
		assert.ok(footA.includes("p1-work"), `expected cwd in Profile A footer: ${footA}`);
		assert.ok(footA.includes("$0.000"), `expected cost in Profile A footer: ${footA}`);
		assert.equal(footA.includes("↑0 ↓0"), false, `Profile A custom format must exclude tokens: ${footA}`);

		const edA = driver.createEditor({ text: "hello" }).render(60);
		assert.ok(
			stripAnsi(edA[2] ?? "").startsWith("│ "),
			`expected left rail on editor body row when copyFriendly=false, got ${JSON.stringify(stripAnsi(edA[2] ?? ""))}`,
		);
		const trailA = stripAnsi(
			driver.applyMarkdownTransformers("Step one\n\nStep two", {
				messageType: "assistant-thinking",
				availableWidth: 80,
			}),
		);
		assert.ok(trailA.includes("✦ Thought trail"), `expected Thought trail enabled in Profile A: ${trailA}`);

		// 2. Switch PI_CODING_AGENT_DIR post-import to nonexistent nested Profile B.
		await driver.shutdownSession("reload");
		assertPrototypesStock("P1 after reload shutdown to profile B");
		process.env.PI_CODING_AGENT_DIR = agentDirB;
		assert.equal(getAgentDir(), agentDirB);
		assert.equal(existsSync(agentDirB), false, "nested agentDirB must not exist before first write");

		await driver.startSession("reload");
		const footBDefault = stripAnsi(driver.renderFooter(100)[0] ?? "");
		assert.ok(footBDefault.includes("↑0 ↓0"), `Profile B defaults must include tokens: ${footBDefault}`);
		assert.ok(footBDefault.includes("$0.000"), `Profile B defaults must include cost: ${footBDefault}`);
		assert.equal(
			existsSync(join(agentDirB, ZENTUI_CONFIG_NAME)),
			false,
			"loading defaults must not create config file",
		);

		// 3. Apply /zentui CLI edits targeting Profile B + verify thinking-trail CLI surface.
		const completions = await driver.getCompletions("zentui", "thinking");
		assert.ok(completions !== null, "expected non-null completions for /zentui thinking");
		const completionValues = completions.map((item) => item.value);
		assert.ok(
			completionValues.includes("thinking-trail disable"),
			`expected 'thinking-trail disable' in completions: ${JSON.stringify(completionValues)}`,
		);
		assert.ok(
			completionValues.includes("thinking-trail enable"),
			`expected 'thinking-trail enable' in completions: ${JSON.stringify(completionValues)}`,
		);

		await driver.runCommand("zentui", "invalid-unknown-arg");
		const usageNote = driver.notifications.at(-1);
		assert.equal(usageNote?.type, "warning");
		assert.ok(
			usageNote?.message.includes("thinking-trail"),
			`expected usage warning to document thinking-trail, got: ${JSON.stringify(usageNote?.message)}`,
		);

		await driver.runCommand("zentui", "copy-friendly enable");
		assert.equal(driver.notifications.at(-1)?.type, "info");
		assert.equal(driver.notifications.at(-1)?.message, "Copy-friendly mode: enabled");

		await driver.runCommand("zentui", "thinking-trail disable");
		assert.equal(driver.notifications.at(-1)?.type, "info");
		assert.equal(driver.notifications.at(-1)?.message, "Thought trail: disabled");

		await driver.runCommand("zentui", "pulse enable");
		assert.equal(driver.notifications.at(-1)?.type, "info");
		assert.equal(driver.notifications.at(-1)?.message, "Footer pulse animation: enabled");

		await driver.runCommand("zentui", 'format "$cwd $fill $tokens"');
		assert.equal(driver.notifications.at(-1)?.type, "info");
		assert.equal(driver.notifications.at(-1)?.message, "Footer format: $cwd $fill $tokens");

		// Verify atomic save in Profile B + Profile A completely untouched.
		assert.equal(existsSync(join(agentDirB, ZENTUI_CONFIG_NAME)), true);
		assert.deepStrictEqual(
			readdirSync(agentDirB).filter((f) => f.endsWith(".tmp")),
			[],
			"atomic write must leave zero .tmp files",
		);
		const savedB = readZentuiConfig(agentDirB);
		assert.equal((savedB.features as Record<string, unknown>).copyFriendly, true);
		assert.equal((savedB.features as Record<string, unknown>).thinkingTrail, false);
		assert.equal((savedB.animations as Record<string, unknown>).footerPulse, true);
		assert.equal(savedB.footerFormat, "$cwd $fill $tokens");

		const savedA = readZentuiConfig(agentDirA);
		assert.equal((savedA.features as Record<string, unknown>).copyFriendly, false);
		assert.equal((savedA.features as Record<string, unknown>).thinkingTrail, true);
		assert.equal((savedA.animations as Record<string, unknown>).footerPulse, false);
		assert.equal(savedA.footerFormat, "$cwd $fill $cost");

		// 4. Reload persistence in Profile B.
		await driver.shutdownSession("reload");
		assertPrototypesStock("P1 before Profile B reload");
		await driver.startSession("reload");

		const footBReloaded = stripAnsi(driver.renderFooter(100)[0] ?? "");
		assert.ok(footBReloaded.includes("p1-work"));
		assert.ok(footBReloaded.includes("↑0 ↓0"));
		assert.equal(footBReloaded.includes("$0.000"), false);

		const edB = driver.createEditor({ text: "hello" }).render(60);
		assert.equal(
			stripAnsi(edB[2] ?? "").startsWith("│ "),
			false,
			`copyFriendly=true must remove left rail after reload, got ${JSON.stringify(stripAnsi(edB[2] ?? ""))}`,
		);
		assert.equal(
			driver.applyMarkdownTransformers("Step one\n\nStep two", {
				messageType: "assistant-thinking",
				availableWidth: 80,
			}),
			"Step one\n\nStep two",
			"thinkingTrail=false must persist across reload",
		);

		// 5. Disabling messageStyle persists cleanly across reload.
		await driver.runCommand("zentui", "messages disable");
		assert.equal(driver.notifications.at(-1)?.type, "info");
		assert.equal(driver.notifications.at(-1)?.message, "Message & tool styling: disabled");
		assertPrototypesStock("P1 after messages disable");
		assert.equal(driver.hiddenThinkingLabel, undefined);

		await driver.shutdownSession("reload");
		await driver.startSession("reload");
		assertPrototypesStock("P1 messages stays disabled after reload");
		assert.equal(driver.hiddenThinkingLabel, undefined);
	} finally {
		await driver?.dispose();
		restoreEnvVar("PI_CODING_AGENT_DIR", savedAgentDir);
		sandbox.cleanup();
	}
	assertPrototypesStock("P1 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P1 must not leak temp sandboxes");
});

test("live color-mode transition truecolor -> 256color -> NO_COLOR/none across header, matrix, footer, editor", async (t: TestContext) => {
	const savedNoColor = process.env.NO_COLOR;
	const clock = useFakeClock(t);
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["header", "matrix", "zentui", "claude-shimmer"],
			theme: loadPackTheme("truecolor"),
			trusted: false,
			contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", COLORTERM: "truecolor" },
		});

		await driver.startSession("startup");
		clock.tick(10);
		await driver.runCommand("sakura-matrix", "preview");
		const editor = driver.createEditor({ text: "sakura gradient" });

		// Stage 1: truecolor
		const hTrue = driver.renderHeader(80);
		const mTrue = driver.renderWidget("sakura-matrix-engine", 80);
		const fTrue = driver.renderFooter(100);
		const eTrue = editor.render(80);

		assert.equal(hTrue.length, 14);
		assert.equal(mTrue.length, 4);
		assert.equal(fTrue.length, 1);

		for (const [label, lines, width] of [
			["P2 truecolor header", hTrue, 80],
			["P2 truecolor matrix", mTrue, 80],
			["P2 truecolor footer", fTrue, 100],
			["P2 truecolor editor", eTrue, 80],
		] as const) {
			assertTruecolorOnly(lines, label);
			assertLinesWithinWidth(lines, width, label);
			assertNoNaNInAnsi(lines, label);
		}
		assertIdentityCachedRender(driver.headerComponent!, 80, "P2 truecolor header cache");
		assertIdentityCachedRender(driver.footerComponent!, 100, "P2 truecolor footer cache");
		assertIdentityCachedRender(editor, 80, "P2 truecolor editor cache");
		const plainTrueFooter = stripAnsi(fTrue[0] ?? "");
		assert.ok(plainTrueFooter.includes("25%/200k"));
		assert.ok(plainTrueFooter.includes("█") || plainTrueFooter.includes("░"));

		// Stage 2: live switch truecolor -> 256color
		driver.switchTheme(loadPackTheme("256color"));
		// Render standalone editor FIRST (switchTheme does NOT call editor.invalidate()).
		const e256 = editor.render(80);
		const f256 = driver.renderFooter(100);
		const h256 = driver.renderHeader(80);
		const m256 = driver.renderWidget("sakura-matrix-engine", 80);

		for (const [label, lines, width] of [
			["P2 256color editor", e256, 80],
			["P2 256color footer", f256, 100],
			["P2 256color header", h256, 80],
			["P2 256color matrix", m256, 80],
		] as const) {
			assert256ColorOnly(lines, label);
			assertLinesWithinWidth(lines, width, label);
			assertNoNaNInAnsi(lines, label);
		}
		for (const line of h256) assertSgrBalancedOrReset(line, "P2 256color header");
		for (const line of m256) assertSgrBalancedOrReset(line, "P2 256color matrix");
		assertSgrBalancedOrReset(f256[0]!, "P2 256color footer");
		assert.ok(stripAnsi(h256.join("\n")).includes("SAKURA CYBERDECK"));
		assert.ok(stripAnsi(f256[0] ?? "").includes("25%/200k"));
		assert.ok(stripAnsi(e256.join("\n")).includes("sakura gradient"));

		// Stage 3: live transition 256color -> NO_COLOR="1" WITHOUT tui.invalidate()
		const invBefore = driver.tui.invalidateCount;
		process.env.NO_COLOR = "1";
		await driver.emit("agent_start");
		assert.equal(driver.tui.invalidateCount, invBefore, "NO_COLOR transition must not call tui.invalidate()");

		const hNone = driver.renderHeader(80);
		const mNone = driver.renderWidget("sakura-matrix-engine", 80);
		const fNone = driver.renderFooter(100);
		const eNone = editor.render(80);

		assertZeroAnsi(hNone, { label: "P2 header NO_COLOR" });
		assertZeroAnsi(mNone, { label: "P2 matrix NO_COLOR" });
		assertZeroAnsi(fNone, { label: "P2 footer NO_COLOR" });
		const stripPiEditorCursor = (line: string): string => line.replaceAll(/\x1b_pi:\/?f?c\x07/g, "");
		const colorSgrRe = /\x1b\[(?:[0-9;]*;)?(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;
		const assertNoColorBoldOnlyEditor = (lines: readonly string[], label: string): void => {
			assertZeroAnsi([lines[0]!, lines.at(-1)!], { label: `${label} borders` });
			for (let idx = 0; idx < lines.length; idx += 1) {
				const cleaned = stripPiEditorCursor(lines[idx]!).replaceAll("\x1b[28m", "");
				assert.equal(
					colorSgrRe.test(cleaned),
					false,
					`${label} line ${idx} must emit zero ANSI color SGR: ${JSON.stringify(lines[idx])}`,
				);
				assert.equal(
					cleaned.includes("\x1b[0m\x1b[0m"),
					false,
					`${label} line ${idx} must not emit redundant \\x1b[0m\\x1b[0m resets: ${JSON.stringify(lines[idx])}`,
				);
				assertSgrBalancedOrReset(cleaned, `${label} line ${idx}`);
				assertZeroAnsi(cleaned.replaceAll("\x1b[1m", "").replaceAll("\x1b[0m", ""), {
					label: `${label} line ${idx} bold-only`,
				});
			}
		};
		assertNoColorBoldOnlyEditor(eNone, "P2 editor NO_COLOR");
		assert.equal(eNone[0], "─".repeat(80));
		assert.equal(eNone.at(-1), "─".repeat(80));

		await driver.emit("agent_end", { messages: [] });
		await driver.emit("agent_settled", { aborted: false });

		// Stage 4: live transition via theme.getColorMode() === "none" with NO_COLOR unset (F5)
		delete process.env.NO_COLOR;
		driver.switchTheme(loadPackTheme("truecolor"));
		await driver.runCommand("sakura-matrix", "preview");

		assertTruecolorOnly(editor.render(80), "P2 restored truecolor editor");
		assertTruecolorOnly(driver.renderFooter(100), "P2 restored truecolor footer");
		assertTruecolorOnly(driver.renderHeader(80), "P2 restored truecolor header");
		assertTruecolorOnly(driver.renderWidget("sakura-matrix-engine", 80), "P2 restored truecolor matrix");

		driver.switchTheme(createNoColorTheme());
		const eThemeNone = editor.render(80);
		const fThemeNone = driver.renderFooter(100);
		const hThemeNone = driver.renderHeader(80);
		const mThemeNone = driver.renderWidget("sakura-matrix-engine", 80);
		assertNoColorBoldOnlyEditor(eThemeNone, "P2 editor theme=none");
		assertZeroAnsi(fThemeNone, { label: "P2 footer theme=none" });
		assertZeroAnsi(hThemeNone, { label: "P2 header theme=none" });
		assertZeroAnsi(mThemeNone, { label: "P2 matrix theme=none" });

		// Restore module-level colorMode back to "truecolor" before teardown
		delete process.env.NO_COLOR;
		driver.switchTheme(loadPackTheme("truecolor"));
		assertTruecolorOnly(driver.renderFooter(100), "P2 final truecolor restore");
	} finally {
		if (driver && driver.ctx.ui.theme.getColorMode() !== "truecolor") {
			delete process.env.NO_COLOR;
			driver.switchTheme(loadPackTheme("truecolor"));
			try {
				driver.renderFooter(100);
			} catch {
				// Best-effort colorMode restoration on failure teardown.
			}
		}
		clock.restore();
		restoreEnvVar("NO_COLOR", savedNoColor);
		await driver?.dispose();
	}
	assertPrototypesStock("P2 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P2 must not leak temp sandboxes");
});

test("/zentui modal tab click + list click + wheel scroll + Pi 1.7.0 hint + live apply & reload", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		// 1. Open /zentui modal
		const modal = await driver.openCommandModal("zentui");
		let lines = modal.render(90);
		assertPi170ModalHint(lines, 90, "P3 initial Coloring tab");
		assert.ok(stripAnsi(lines[3] ?? "").includes("Starship/footer colors"));

		// 2. Tab click -> Layout (y = 1)
		const layoutTabX = stripAnsi(lines[1] ?? "").indexOf("Layout") + 1;
		assert.ok(layoutTabX > 0, "Layout tab must be present on row 1");
		const tabRes = modal.sendMouse({
			type: "click",
			button: "left",
			x: layoutTabX,
			y: 1,
			width: 90,
			height: lines.length,
		});
		assert.equal(tabRes?.handled, true);
		assert.equal(tabRes?.render, true);
		lines = modal.render(90);
		assertPi170ModalHint(lines, 90, "P3 Layout tab after click");
		assert.ok(stripAnsi(lines[3] ?? "").includes("Context style"));
		assert.ok(stripAnsi(lines[4] ?? "").includes("Separator"));

		// 3. List click on Separator (y = 4) twice (chevron -> none -> pipe) + live footer update
		clickModalRow(modal, 10, 4, 90, lines.length);
		lines = modal.render(90);
		clickModalRow(modal, 10, 4, 90, lines.length);
		lines = modal.render(90);
		assert.ok(
			driver.notifications.some((n) => n.type === "info" && n.message === "Separator: pipe"),
			"expected 'Separator: pipe' notification",
		);
		assert.ok(stripAnsi(driver.renderFooter(100)[0] ?? "").includes(" | "));

		// 4. List click on Context style (y = 3) once (text+gauge -> text) + live footer update
		clickModalRow(modal, 10, 3, 90, lines.length);
		lines = modal.render(90);
		assert.ok(
			driver.notifications.some((n) => n.type === "info" && n.message === "Context style: text"),
			"expected 'Context style: text' notification",
		);
		const footAfterText = stripAnsi(driver.renderFooter(100)[0] ?? "");
		assert.ok(footAfterText.includes("25%/200k"));
		assert.equal(footAfterText.includes("█"), false);
		assert.equal(footAfterText.includes("░"), false);

		// 5. Tab click -> Built-in segments + wheel scroll + click toggle
		const segTabX = stripAnsi(lines[1] ?? "").indexOf("Built-in segments") + 2;
		assert.ok(segTabX > 0, "Built-in segments tab must be present on row 1");
		const segTabRes = modal.sendMouse({
			type: "click",
			button: "left",
			x: segTabX,
			y: 1,
			width: 90,
			height: lines.length,
		});
		assert.equal(segTabRes?.handled, true);
		assert.equal(segTabRes?.render, true);
		lines = modal.render(90);
		assertPi170ModalHint(lines, 90, "P3 Built-in segments tab");
		assert.ok(stripAnsi(lines.join("\n")).includes("(1/15)"));

		for (let i = 0; i < 6; i += 1) {
			const wRes = modal.sendMouse({
				type: "wheel",
				button: "none",
				x: 10,
				y: 5,
				wheelDelta: 1,
				width: 90,
				height: lines.length,
			});
			assert.equal(wRes?.handled, true);
			assert.equal(wRes?.render, true);
		}
		lines = modal.render(90);
		assert.ok(stripAnsi(lines.join("\n")).includes("(7/15)"));

		const wUp = modal.sendMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 5,
			wheelDelta: -1,
			width: 90,
			height: lines.length,
		});
		assert.equal(wUp?.handled, true);
		assert.equal(wUp?.render, true);
		lines = modal.render(90);
		assert.ok(stripAnsi(lines.join("\n")).includes("(6/15)"));

		const timeRowY = lines.findIndex((l) => stripAnsi(l).includes("Current time"));
		assert.ok(timeRowY >= 3, `expected Current time row at y>=3, got ${timeRowY}`);
		clickModalRow(modal, 10, timeRowY, 90, lines.length);
		assert.ok(
			driver.notifications.some((n) => n.type === "info" && n.message === "Current time: enabled"),
			"expected 'Current time: enabled' notification",
		);
		lines = modal.render(90);
		assertPi170ModalHint(lines, 90, "P3 after wheel + click");

		// Border row click must be ignored
		assert.equal(
			modal.sendMouse({ type: "click", button: "left", x: 10, y: 0, width: 90, height: lines.length }),
			undefined,
		);

		// 6. Close modal via Escape + verify disk & reload persistence
		modal.sendKey("\x1b");
		await modal.settled;
		assert.equal(modal.isClosed(), true);

		const saved = readZentuiConfig(driver.agentDir);
		assert.equal(saved.separator, "pipe");
		assert.equal(saved.contextStyle, "text");
		assert.equal((saved.footerSegments as Record<string, unknown>).time, true);

		await driver.shutdownSession("reload");
		assertPrototypesStock("P3 after reload shutdown");
		await driver.startSession("reload");

		const reloadedFooter = stripAnsi(driver.renderFooter(100)[0] ?? "");
		assert.ok(reloadedFooter.includes(" | "));
		assert.ok(reloadedFooter.includes("25%/200k"));
		assert.equal(reloadedFooter.includes("█"), false);
		assert.equal(reloadedFooter.includes("░"), false);
		assert.match(reloadedFooter, /\b\d{2}:\d{2}\b/);
	} finally {
		await driver?.dispose();
	}
	assertPrototypesStock("P3 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P3 must not leak temp sandboxes");
});

test("mid-session /theme switch + editor bash mode + tool card + user message + cache invalidation", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			theme: loadPackTheme("truecolor"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", COLORTERM: "truecolor" },
		});
		await driver.startSession("startup");

		const editor = driver.createEditor({ text: "!git status" });
		const tool = driver.createToolExecution({
			toolName: "bash",
			args: { command: "echo ready" },
			started: true,
			argsComplete: true,
			result: { content: [{ type: "text", text: "ready\n" }], isError: false },
		});
		const userMsg = driver.createUserMessage("Check production deploy");

		// 1. Baseline under sakura-macaron + identity caching & frozen non-mutation
		assertIdentityCachedRender(editor, 70, "P4 editor bash sakura");
		assertNonMutatingRender(editor, 70, 60, "P4 editor non-mutate");
		const edCached = assertIdentityCachedRender(editor, 70, "P4 editor bash sakura re-primed");
		const toolBefore = assertIdentityCachedRender(tool, 70, "P4 tool sakura");
		const userBefore = assertIdentityCachedRender(userMsg, 70, "P4 userMsg sakura");

		const edSnapshot = [...edCached];
		const toolSnapshot = [...toolBefore];
		const userSnapshot = [...userBefore];
		if (!Object.isFrozen(edCached)) Object.freeze(edCached);
		if (!Object.isFrozen(toolBefore)) Object.freeze(toolBefore);
		if (!Object.isFrozen(userBefore)) Object.freeze(userBefore);

		// Verify sakura-macaron truecolor ANSI signatures
		assert.ok(edCached[0]!.includes("\x1b[38;2;174;229;197m"));
		assert.ok(edCached.at(-1)!.includes("\x1b[38;2;174;229;197m"));
		assert.ok(edCached[2]!.includes("\x1b[38;2;174;229;197m"));
		assert.equal(edCached[0]!.includes("\x1b[38;2;255;158;0m"), false);

		assert.ok(toolBefore.some((l) => l.includes("┃") && l.includes("\x1b[38;2;174;229;197m")));
		assert.equal(toolBefore.join("\n").includes("\x1b[38;2;52;211;153m"), false);

		assert.ok(userBefore[1]!.includes("\x1b[38;2;242;167;198m"));
		assert.equal(userBefore[1]!.includes("\x1b[38;2;0;209;255m"), false);

		assertLinesWithinWidth(edCached, 70, "P4 editor sakura");
		assertLinesWithinWidth(toolBefore, 70, "P4 tool sakura");
		assertLinesWithinWidth(userBefore, 70, "P4 userMsg sakura");
		assertNoNaNInAnsi(edCached, "P4 editor sakura");
		assertNoNaNInAnsi(toolBefore, "P4 tool sakura");
		assertNoNaNInAnsi(userBefore, "P4 userMsg sakura");
		assertNoHostileControls(userBefore, { allowOsc133: true, label: "P4 userMsg sakura" });

		// 2. Mid-session /theme switch WITHOUT calling invalidate() on standalone instances
		driver.switchTheme(createAltTheme("truecolor"));
		const edAfter = editor.render(70);
		const toolAfter = tool.render(70);
		const userAfter = userMsg.render(70);

		assert.notStrictEqual(edAfter, edCached, "editor cache MUST invalidate on live theme switch");
		assert.notStrictEqual(toolAfter, toolBefore, "tool card cache MUST invalidate on live theme switch");
		assert.notStrictEqual(userAfter, userBefore, "user message cache MUST invalidate on live theme switch");

		assert.deepStrictEqual([...edCached], edSnapshot);
		assert.deepStrictEqual([...toolBefore], toolSnapshot);
		assert.deepStrictEqual([...userBefore], userSnapshot);

		// Live repainted cyber-ocean-alt chrome ANSI
		assert.ok(edAfter[0]!.includes("\x1b[38;2;255;158;0m"), "editor top border must repaint with alt bashMode");
		assert.ok(
			edAfter.at(-1)!.includes("\x1b[38;2;255;158;0m"),
			"editor bottom border must repaint with alt bashMode",
		);
		assert.equal(edAfter[0]!.includes("\x1b[38;2;174;229;197m"), false);
		assert.ok(edAfter[2]!.includes("\x1b[38;2;255;158;0m"), "editor rail must repaint with alt bashMode");

		assert.ok(
			toolAfter.some((l) => l.includes("┃") && l.includes("\x1b[38;2;52;211;153m")),
			"tool rail must repaint with alt success token",
		);
		assert.equal(
			toolAfter.some((l) => l.includes("┃") && l.includes("\x1b[38;2;174;229;197m")),
			false,
			"tool rail must not keep stale sakura success color",
		);

		assert.ok(userAfter[1]!.includes("\x1b[38;2;0;209;255m"), "userMsg rail must repaint with alt accent token");
		assert.equal(
			userAfter[1]!.includes("\x1b[38;2;242;167;198m"),
			false,
			"userMsg rail must not keep stale sakura accent color",
		);

		// Identity re-caching under the new theme
		assert.strictEqual(editor.render(70), edAfter);
		assert.strictEqual(tool.render(70), toolAfter);
		assert.strictEqual(userMsg.render(70), userAfter);

		// 3. Exit bash mode (!git status -> normal prompt)
		editor.setText("normal prompt");
		const edNormal = editor.render(70);
		assert.notStrictEqual(edNormal, edAfter);
		assert.equal(edNormal[0]!.includes("\x1b[38;2;255;158;0m"), false);
		assertTruecolorOnly(edNormal[0]!, "P4 restored sakura border gradient");
		const gradientStops = new Set(edNormal[0]!.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []);
		assert.ok(gradientStops.size >= 3, `expected multi-stop sakura gradient border, got ${gradientStops.size} stops`);
		assert.strictEqual(editor.render(70), edNormal);
		assertLinesWithinWidth(edNormal, 70, "P4 editor normal");
		assertNoNaNInAnsi(edNormal, "P4 editor normal");
	} finally {
		await driver?.dispose();
	}
	assertPrototypesStock("P4 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P4 must not leak temp sandboxes");
});

test("custom footerFormat + real git/manifest/runtime probes + extension statuses + narrow CJK", async () => {
	const sandbox = createTempSandbox("sakura-t3-p5-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const repo = createGitRepo(sandbox, {
			dir: "桜プロジェクト-app",
			branch: "feat/桜-ui",
			initialFiles: {
				"package.json": `${JSON.stringify({ name: "sakura-demo", version: "2.4.7" }, null, 2)}\n`,
			},
			ahead: 1,
			modified: { "README.md": "edited line\n" },
			staged: { "staged.txt": "staged line\n" },
			untracked: { "new.txt": "untracked line\n" },
		});

		writeZentuiConfig(agentDir, {
			footerFormat: "$cwd ($git_branch) ($git_status) ($package) ($runtime)$fill$context $tokens $cost",
			contextStyle: "text+gauge",
			extensionStatuses: {
				defaultPlacement: "right",
				placements: { "ext-left": "left", "ext-mid": "middle", "ext-right": "right" },
				colorModes: {},
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: repo.cwd,
			trusted: true,
			gitBranch: null,
			contextUsage: { tokens: 60_000, contextWindow: 200_000, percent: 30 },
			extensionStatuses: {
				"ext-left": "左状態",
				"ext-mid": "中央",
				"ext-right": "右OK",
			},
			env: { ...CLEAR_TERMINAL_ENV },
		});

		driver.addSessionEntry({
			id: "p5-e1",
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 1200, output: 350, cacheRead: 0, cacheWrite: 0, cost: { total: 0.042 } },
			},
		});

		await driver.startSession("startup");

		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(200)[0] ?? "");
				return (
					plain.includes("feat/桜-ui") &&
					plain.includes("[!+?↑]") &&
					plain.includes("2.4.7") &&
					/v\d+\.\d+\.\d+/.test(plain)
				);
			},
			{ timeoutMs: 5_000, label: "P5 git + package + runtime probes" },
		);

		const wide = driver.renderFooter(200);
		assert.equal(wide.length, 1);
		assertLinesWithinWidth(wide, 200, "P5 wide");
		assertNoNaNInAnsi(wide, "P5 wide");
		assertNoBidiOverrides(wide, "P5 wide");
		assertNoHostileControls(wide, { label: "P5 wide" });
		assertSgrBalancedOrReset(wide[0]!, "P5 wide");

		const plain = stripAnsi(wide[0]!);
		assert.ok(plain.includes("桜プロジェクト-app"));
		assert.ok(plain.includes("feat/桜-ui"));
		assert.ok(plain.includes("[!+?↑]"));
		assert.ok(plain.includes("is ") && plain.includes("2.4.7"));
		assert.match(plain, /v\d+\.\d+\.\d+/);
		assert.ok(plain.includes("30%/200k"));
		assert.ok(plain.includes("↑1.2k ↓350"));
		assert.ok(plain.includes("$0.042"));
		assert.equal(plain.includes("[git n/a]"), false);

		assert.ok(plain.indexOf("桜プロジェクト-app") < plain.indexOf("左状態"));
		assert.ok(plain.indexOf("左状態") < plain.indexOf("中央"));
		assert.ok(plain.indexOf("中央") < plain.indexOf("右OK"));
		assert.ok(plain.indexOf("右OK") < plain.indexOf("30%/200k"));

		assertIdentityCachedRender(driver.footerComponent!, 200, "P5 static cache");

		for (const w of [80, 50, 40, 35, 25, 18, 10, 5, 1]) {
			const lines = driver.renderFooter(w);
			assert.equal(lines.length, 1);
			assertLinesWithinWidth(lines, w, `P5 narrow CJK width=${w}`);
			assertNoNaNInAnsi(lines, `P5 narrow CJK width=${w}`);
			assertNoBidiOverrides(lines, `P5 narrow CJK width=${w}`);
			assertNoHostileControls(lines, { label: `P5 narrow CJK width=${w}` });
		}

		// At width=50 (innerWidth=48 >= 39-char right summary, while full left+right overflows),
		// right summary stays 100% intact while left truncates cleanly.
		const plain50 = stripAnsi(driver.renderFooter(50)[0] ?? "");
		assert.ok(plain50.includes("30%/200k"), `width=50 must preserve right summary: ${plain50}`);
		assert.ok(plain50.includes("$0.042"), `width=50 must preserve cost: ${plain50}`);

		// At width=40 (innerWidth=38 < 39-char right summary) and width=18, right side truncates cleanly rather than rendering blank.
		const plain40 = stripAnsi(driver.renderFooter(40)[0] ?? "");
		assert.ok(plain40.includes("30%/200k"), `width=40 must preserve leading right summary: ${plain40}`);

		const plain18 = stripAnsi(driver.renderFooter(18)[0] ?? "");
		assert.ok(plain18.trim().length > 0, "narrow footer at width=18 must truncate right side rather than render blank");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P5 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P5 must not leak temp sandboxes");
});

test("streaming live-context + footerPulse + ui_prompt pause/resume + agent_settled stop", async (t: TestContext) => {
	const clock = useFakeClock(t);
	const sandbox = createTempSandbox("sakura-t3-p6-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		writeZentuiConfig(agentDir, {
			animations: { footerPulse: true },
			contextStyle: "text+gauge",
			icons: { mode: "nerd" },
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: sandbox.mkdir("work"),
			trusted: false,
			model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
			contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", COLORTERM: "truecolor" },
		});

		// 1. Idle startup: zero pulse renders
		await driver.startSession("startup");
		clock.tick(10);
		const idleRenders = driver.tui.requestRenderCount;
		clock.step(1_000, 100);
		assert.equal(driver.tui.requestRenderCount, idleRenders, "footerPulse must NOT tick while idle");
		const idleLine = assertIdentityCachedRender(driver.footerComponent!, 120, "P6 idle static")[0]!;
		assert.ok(stripAnsi(idleLine).includes("10%/200k"));

		// 2. Start streaming: footerPulse ticks every 250ms
		await driver.emit("agent_start");
		const beforePulse = driver.tui.requestRenderCount;
		const pulseFrame1 = driver.renderFooter(120)[0]!;
		clock.step(500, 250);
		assert.ok(
			driver.tui.requestRenderCount >= beforePulse + 2,
			"footerPulse must tick every 250ms during agent run",
		);
		const pulseFrame2 = driver.renderFooter(120)[0]!;
		assert.notEqual(pulseFrame2, pulseFrame1, "pulse phase must shift gradient ANSI across frames");
		assert.equal(stripAnsi(pulseFrame2), stripAnsi(pulseFrame1));

		// 3. Streaming live-context update (250ms debounce)
		await driver.emit("message_update", {
			message: {
				role: "assistant",
				usage: { input: 80_000, output: 10_000, cacheRead: 10_000, cacheWrite: 0, totalTokens: 100_000 },
			},
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streaming" },
		});
		clock.step(250, 50);
		assert.ok(
			stripAnsi(driver.renderFooter(120)[0] ?? "").includes("50%/200k"),
			"live-context must update footer to 50%/200k",
		);

		// 4. ui_prompt_start pauses footerPulse AND live-context dedupes unchanged tokens
		await driver.emit("ui_prompt_start", { reason: "ui_prompt", kind: "custom" });
		const pausedRenders = driver.tui.requestRenderCount;
		const pausedCached = assertIdentityCachedRender(driver.footerComponent!, 120, "P6 paused static");
		assert.ok(stripAnsi(pausedCached[0] ?? "").includes("50%/200k"));

		await driver.emit("message_update", {
			message: { role: "assistant", usage: { totalTokens: 100_000 } },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "dup" },
		});
		clock.step(1_000, 100);
		assert.equal(
			driver.tui.requestRenderCount,
			pausedRenders,
			"ZERO pulse ticks during ui_prompt_start AND ZERO debounced renders for unchanged token count",
		);

		await driver.emit("message_update", {
			message: { role: "assistant", usage: { totalTokens: 150_000 } },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "more" },
		});
		clock.step(250, 50);
		assert.equal(
			driver.tui.requestRenderCount,
			pausedRenders + 1,
			"changed live-context must trigger exactly one debounced render",
		);
		assert.ok(stripAnsi(driver.renderFooter(120)[0] ?? "").includes("75%/200k"));

		// 5. ui_prompt_end resumes footerPulse
		await driver.emit("ui_prompt_end", { reason: "ui_prompt", kind: "custom" });
		const resumedRenders = driver.tui.requestRenderCount;
		clock.step(500, 250);
		assert.ok(
			driver.tui.requestRenderCount >= resumedRenders + 2,
			"footerPulse must resume after ui_prompt_end",
		);
		assert.ok(stripAnsi(driver.renderFooter(120)[0] ?? "").includes("75%/200k"));

		// 6. agent_settled stops footerPulse even without agent_end
		await driver.emit("agent_settled", { aborted: false });
		const settledRenders = driver.tui.requestRenderCount;
		clock.step(1_000, 100);
		assert.equal(
			driver.tui.requestRenderCount,
			settledRenders,
			"agent_settled MUST stop footerPulse even if agent_end was missed",
		);
		assertIdentityCachedRender(driver.footerComponent!, 120, "P6 settled static cache");

		// 7. Subsequent turn confirms agent_end clears live-context back to session baseline (10%/200k)
		// Advance past the 5s project-refresh throttle boundary so Step 7's agent_end never schedules a borderline delayed refresh.
		clock.step(500, 100);
		await driver.emit("agent_start");
		await driver.emit("message_update", {
			message: { role: "assistant", usage: { totalTokens: 160_000 } },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "t2" },
		});
		clock.step(250, 50);
		assert.ok(stripAnsi(driver.renderFooter(120)[0] ?? "").includes("80%/200k"));

		await driver.emit("agent_end", { messages: [] });
		assert.ok(
			stripAnsi(driver.renderFooter(120)[0] ?? "").includes("10%/200k"),
			"agent_end must clear live-context back to baseline 10%",
		);
		const postEndRenders = driver.tui.requestRenderCount;
		clock.step(750, 250);
		assert.equal(driver.tui.requestRenderCount, postEndRenders);
	} finally {
		clock.restore();
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P6 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P6 must not leak temp sandboxes");
});

test("hostile extension statuses (BiDi + unclosed SGR + __ZENTUI_SGR_0__) in original vs zentui under truecolor & NO_COLOR", async () => {
	const savedNoColor = process.env.NO_COLOR;
	const sandbox = createTempSandbox("sakura-t3-p7-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const hostileOrig = "\x1b[31mALERT\u202e\u2066__ZENTUI_SGR_0__\x1b]0;pwn\x07\x1b[2Jok";
		const hostileZentui = "\x1b[32mSYNC\u202e\u200f__ZENTUI_SGR_0__\x1b]52;c;ZGF0YQ==\x07\x1b[31mready";

		writeZentuiConfig(agentDir, {
			footerFormat: "$cwd$fill$cost",
			extensionStatuses: {
				defaultPlacement: "right",
				placements: { "ext-orig": "left", "ext-zentui": "right" },
				colorModes: { "ext-orig": "original", "ext-zentui": "zentui" },
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: sandbox.mkdir("p7-app"),
			trusted: false,
			theme: loadPackTheme("truecolor"),
			extensionStatuses: {
				"ext-orig": hostileOrig,
				"ext-zentui": hostileZentui,
			},
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", COLORTERM: "truecolor" },
		});

		// Phase 1: Truecolor
		await driver.startSession("startup");
		const wideLine = driver.renderFooter(120)[0]!;
		const plainWide = stripAnsi(wideLine);

		assert.ok(
			plainWide.includes("ALERT__ZENTUI_SGR_0__ok"),
			`original mode MUST NOT corrupt literal __ZENTUI_SGR_0__, got: ${plainWide}`,
		);
		assert.ok(
			plainWide.includes("SYNC__ZENTUI_SGR_0__ready"),
			`zentui mode MUST preserve literal __ZENTUI_SGR_0__, got: ${plainWide}`,
		);
		assert.equal(plainWide.includes("pwn"), false, "OSC title payload must be stripped");

		assertNoBidiOverrides(wideLine, "P7 truecolor wide");
		assertNoHostileControls(wideLine, { label: "P7 truecolor wide" });
		assertNoNaNInAnsi(wideLine, "P7 truecolor wide");
		assertSgrBalancedOrReset(wideLine, "P7 truecolor wide");

		assert.match(
			wideLine,
			/\x1b\[31mALERT__ZENTUI_SGR_0__ok\x1b\[0m/,
			"unclosed original SGR must be terminated with \\x1b[0m before adjacent footer segments",
		);
		assert.equal(wideLine.includes("\x1b[32m"), false);
		assert.ok(wideLine.includes("\x1b[38;2;239;195;230mSYNC__ZENTUI_SGR_0__ready"));

		for (const w of [50, 35, 25, 16, 8]) {
			const lines = driver.renderFooter(w);
			assertLinesWithinWidth(lines, w, `P7 truecolor w=${w}`);
			assertNoBidiOverrides(lines, `P7 truecolor w=${w}`);
			assertNoHostileControls(lines, { label: `P7 truecolor w=${w}` });
			assertNoNaNInAnsi(lines, `P7 truecolor w=${w}`);
			assertSgrBalancedOrReset(lines[0]!, `P7 truecolor w=${w}`);
		}

		// Phase 2: NO_COLOR="1" + "none" theme
		await driver.shutdownSession("reload");
		process.env.NO_COLOR = "1";
		driver.switchTheme(createNoColorTheme());
		await driver.startSession("reload");

		const wideNoColor = driver.renderFooter(120);
		assertZeroAnsi(wideNoColor, { label: "P7 NO_COLOR wide" });
		assertNoBidiOverrides(wideNoColor, "P7 NO_COLOR wide");
		assertNoHostileControls(wideNoColor, { label: "P7 NO_COLOR wide" });
		assert.ok(wideNoColor[0]!.includes("ALERT__ZENTUI_SGR_0__ok"));
		assert.ok(wideNoColor[0]!.includes("SYNC__ZENTUI_SGR_0__ready"));

		for (const w of [50, 35, 25, 16, 8]) {
			const lines = driver.renderFooter(w);
			assertLinesWithinWidth(lines, w, `P7 NO_COLOR w=${w}`);
			assertZeroAnsi(lines, { allowCursorReset: true, label: `P7 NO_COLOR w=${w}` });
			assertNoBidiOverrides(lines, `P7 NO_COLOR w=${w}`);
			assertNoHostileControls(lines, { label: `P7 NO_COLOR w=${w}` });
		}

		// Restore module-level colorMode back to "truecolor" before teardown
		delete process.env.NO_COLOR;
		driver.switchTheme(loadPackTheme("truecolor"));
		assertTruecolorOnly(driver.renderFooter(120), "P7 restored truecolor");
	} finally {
		if (driver && driver.ctx.ui.theme.getColorMode() !== "truecolor") {
			delete process.env.NO_COLOR;
			driver.switchTheme(loadPackTheme("truecolor"));
			try {
				driver.renderFooter(120);
			} catch {
				// Best-effort colorMode restoration on failure teardown.
			}
		}
		restoreEnvVar("NO_COLOR", savedNoColor);
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P7 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P7 must not leak temp sandboxes");
});

test("WrappedPolishedEditor + deferred modal editor toggle + session_shutdown foreign factory restore", async () => {
	let driver: PiHostDriver | undefined;
	try {
		const foreignMouseEvents: TuiMouseEvent[] = [];
		const foreignFactory = (_tui: TUI, _theme: EditorTheme, _keybindings: unknown) => {
			let text = "";
			const mode = "normal";
			const editorObj = {
				borderColor: (s: string): string => s,
				getMode: (): string => mode,
				getText: (): string => text,
				setText: (next: string): void => {
					text = next;
				},
				isShowingAutocomplete: (): boolean => false,
				handleInput: (_data: string): void => {},
				invalidate: (): void => {},
				handleMouse: (ev: TuiMouseEvent): TuiMouseEventResult | undefined => {
					foreignMouseEvents.push(ev);
					return { handled: true, capture: ev.type === "press" };
				},
				render: (width: number): readonly string[] =>
					Object.freeze([
						editorObj.borderColor("─".repeat(Math.max(1, width))),
						`FOREIGN:${text}`,
						editorObj.borderColor("─".repeat(Math.max(1, width))),
					]),
			};
			return editorObj;
		};

		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", COLORTERM: "truecolor" },
		});

		type EditorFactoryArg = Parameters<typeof driver.ctx.ui.setEditorComponent>[0];
		driver.ctx.ui.setEditorComponent(foreignFactory as unknown as EditorFactoryArg);
		assert.strictEqual(driver.editorFactory, foreignFactory);

		// 1. Start session: WrappedPolishedEditor wraps foreignFactory
		await driver.startSession("startup");
		assert.notStrictEqual(driver.editorFactory, foreignFactory);
		assert.ok(driver.editorFactory !== undefined);

		const wrapped = driver.createEditor({ text: "vim-buf" });
		const lines = assertIdentityCachedRender(wrapped, 70, "P8 WrappedPolishedEditor cache");
		assertLinesWithinWidth(lines, 70, "P8 wrapped");
		assertNoNaNInAnsi(lines, "P8 wrapped");
		assertTruecolorOnly([lines[0]!, lines.at(-1)!], "P8 Sakura gradient borders");
		const plain = stripAnsi(lines.join("\n"));
		assert.ok(plain.includes("FOREIGN:vim-buf"));
		assert.ok(plain.includes("NORMAL"));

		// Mouse forwarding + capture (press -> drag over border -> release -> border ignored)
		wrapped.handleMouse?.(makeMouseEvent({ type: "press", button: "left", x: 5, y: 2, width: 70, height: lines.length }));
		assert.equal(foreignMouseEvents.length, 1);
		assert.equal(foreignMouseEvents[0]!.x, 3);
		assert.equal(foreignMouseEvents[0]!.y, 1);

		wrapped.handleMouse?.(makeMouseEvent({ type: "drag", button: "left", x: 0, y: 0, width: 70, height: lines.length }));
		assert.equal(foreignMouseEvents.length, 2, "drag during mouseCapture must forward even over top border");

		wrapped.handleMouse?.(makeMouseEvent({ type: "release", button: "left", x: 0, y: 0, width: 70, height: lines.length }));
		assert.equal(foreignMouseEvents.length, 3, "release during mouseCapture must forward and clear capture");

		const borderClick = wrapped.handleMouse?.(
			makeMouseEvent({ type: "press", button: "left", x: 0, y: 0, width: 70, height: lines.length }),
		);
		assert.equal(borderClick, undefined);
		assert.equal(foreignMouseEvents.length, 3, "press on border after release must not forward");

		// 2. Toggle Editor OFF inside /zentui modal: verify deferred swap order
		const modal1 = await driver.openCommandModal("zentui");
		let mLines = modal1.render(90);
		const featTabX = stripAnsi(mLines[1] ?? "").indexOf("Features") + 1;
		assert.ok(featTabX > 0);
		modal1.sendMouse({ type: "click", button: "left", x: featTabX, y: 1, width: 90, height: mLines.length });
		mLines = modal1.render(90);
		assert.ok(stripAnsi(mLines[3] ?? "").includes("Editor"));
		assert.ok(stripAnsi(mLines[3] ?? "").includes("enabled"));

		const wrappedFactoryBefore = driver.editorFactory;
		modal1.sendKey("\r");
		assert.equal(modal1.isClosed(), true, "toggling Editor in modal MUST close modal immediately before swapping editor");
		assert.strictEqual(
			driver.editorFactory,
			wrappedFactoryBefore,
			"editor swap MUST be deferred to next tick, never synchronous inside ctx.ui.custom()",
		);

		await modal1.settled;
		await driver.waitForCondition(() => driver!.editorFactory === foreignFactory, {
			timeoutMs: 2_000,
			label: "P8 deferred editor disable restoring foreignFactory",
		});
		assert.strictEqual(driver.editorFactory, foreignFactory);
		assert.ok(driver.notifications.some((n) => n.type === "info" && n.message === "Editor: disabled"));

		const cfgOff = readZentuiConfig(driver.agentDir);
		assert.equal((cfgOff.features as Record<string, unknown>).editor, false);
		assert.equal(
			(cfgOff.features as Record<string, unknown>).messageStyle,
			true,
			"disabling editor must not silently disable messageStyle",
		);

		const rawLines = driver.createEditor({ text: "raw" }).render(60);
		assert.equal(rawLines.length, 3);
		assert.equal(rawLines[1], "FOREIGN:raw");

		// 3. Toggle Editor back ON inside /zentui modal: verify deferred re-wrap
		const modal2 = await driver.openCommandModal("zentui");
		let m2Lines = modal2.render(90);
		const featTabX2 = stripAnsi(m2Lines[1] ?? "").indexOf("Features") + 1;
		modal2.sendMouse({ type: "click", button: "left", x: featTabX2, y: 1, width: 90, height: m2Lines.length });
		m2Lines = modal2.render(90);
		assert.ok(stripAnsi(m2Lines[3] ?? "").includes("disabled"));

		modal2.sendKey("\r");
		assert.equal(modal2.isClosed(), true);
		assert.strictEqual(driver.editorFactory, foreignFactory);

		await modal2.settled;
		await driver.waitForCondition(() => driver!.editorFactory !== foreignFactory && driver!.editorFactory !== undefined, {
			timeoutMs: 2_000,
			label: "P8 deferred editor re-wrap",
		});
		assert.ok(driver.notifications.some((n) => n.type === "info" && n.message === "Editor: enabled"));

		const rewrapped = driver.createEditor({ text: "back" }).render(70);
		const rewrappedPlain = stripAnsi(rewrapped.join("\n"));
		assert.ok(rewrappedPlain.includes("FOREIGN:back"));
		assert.ok(rewrappedPlain.includes("NORMAL"));
		assertTruecolorOnly([rewrapped[0]!, rewrapped.at(-1)!], "P8 rewrapped sakura borders");

		// 4. session_shutdown restores foreignFactory cleanly & is idempotent
		await driver.shutdownSession("quit");
		assert.strictEqual(driver.editorFactory, foreignFactory, "session_shutdown MUST restore wrapped foreignFactory");
		assertPrototypesStock("P8 after session_shutdown");

		await driver.shutdownSession("quit");
		assert.strictEqual(driver.editorFactory, foreignFactory);
	} finally {
		await driver?.dispose();
	}
	assertPrototypesStock("P8 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P8 must not leak temp sandboxes");
});

test("post-import --agent-dir switch + /sakura-matrix save/reload + corrupt & non-regular config protection", async () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const sandbox = createTempSandbox("sakura-t3-p9-");
	let driver: PiHostDriver | undefined;
	try {
		const dirA = sandbox.mkdir("profile-a");
		const dirB = sandbox.path("nested", "deep", "profile-b");
		const dirC = sandbox.mkdir("profile-c-corrupt");
		const dirD = sandbox.mkdir("profile-d-dir-guard");
		const dirE = sandbox.mkdir("profile-e-oversized");

		writeMatrixConfig(dirA, { enabled: true, fps: 14, density: 0.72, height: 5 });
		const corruptRaw = "{ not valid json\n";
		writeRawConfig(dirC, MATRIX_CONFIG_NAME, corruptRaw);
		sandbox.mkdir(`profile-d-dir-guard/${MATRIX_CONFIG_NAME}`);
		writeOversizedConfig(dirE, MATRIX_CONFIG_NAME, 350_000);

		driver = await createPiHost({
			extensions: ["matrix"],
			agentDir: dirA,
			cwd: sandbox.mkdir("work"),
			env: { ...CLEAR_TERMINAL_ENV },
		});

		// 1. Profile A startup & render
		await driver.startSession("startup");
		await driver.runCommand("sakura-matrix", "status");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: on · 14 FPS · 5 lines · density 0.72");

		await driver.emit("agent_start");
		const linesA = driver.renderWidget("sakura-matrix-engine", 60);
		assert.equal(linesA.length, 5);
		assertLinesWithinWidth(linesA, 60, "P9 Profile A matrix");
		assertNoNaNInAnsi(linesA, "P9 Profile A matrix");
		assert.equal(driver.workingMessageCalls.length, 0);
		assert.equal(driver.workingIndicatorCalls.length, 0);

		await driver.emit("agent_end", { messages: [] });
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);

		// 2. Switch PI_CODING_AGENT_DIR post-import -> nonexistent dirB + strict CLI + atomic save & reload
		await driver.shutdownSession("reload");
		process.env.PI_CODING_AGENT_DIR = dirB;
		assert.equal(getAgentDir(), dirB);
		assert.equal(existsSync(dirB), false);

		await driver.startSession("reload");
		await driver.runCommand("sakura-matrix", "status");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");
		assert.equal(existsSync(join(dirB, MATRIX_CONFIG_NAME)), false);

		// Strict extra-token rejection
		await driver.runCommand("sakura-matrix", "on extra-junk");
		assert.equal(driver.notifications.at(-1)?.type, "error");
		assert.equal(existsSync(join(dirB, MATRIX_CONFIG_NAME)), false);

		await driver.runCommand("sakura-matrix", "fps 12 extra");
		assert.equal(driver.notifications.at(-1)?.type, "error");

		// Valid CLI edits + atomic save
		await driver.runCommand("sakura-matrix", "on");
		assert.equal(driver.notifications.at(-1)?.type, "info");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix enabled");

		await driver.runCommand("sakura-matrix", "fps 16");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: on · 16 FPS · 4 lines · density 0.65");

		await driver.runCommand("sakura-matrix", "height 6");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: on · 16 FPS · 6 lines · density 0.65");

		await driver.runCommand("sakura-matrix", "density 0.85");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: on · 16 FPS · 6 lines · density 0.85");

		assert.equal(existsSync(join(dirB, MATRIX_CONFIG_NAME)), true);
		assert.deepStrictEqual(
			readdirSync(dirB).filter((f) => f.endsWith(".tmp")),
			[],
		);
		assert.deepStrictEqual(readMatrixConfig(dirB), { enabled: true, fps: 16, density: 0.85, height: 6 });
		assert.deepStrictEqual(readMatrixConfig(dirA), { enabled: true, fps: 14, density: 0.72, height: 5 });

		await driver.shutdownSession("reload");
		await driver.startSession("reload");
		await driver.runCommand("sakura-matrix", "status");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: on · 16 FPS · 6 lines · density 0.85");
		await driver.emit("agent_start");
		assert.equal(driver.renderWidget("sakura-matrix-engine", 60).length, 6);
		await driver.emit("agent_end", { messages: [] });

		// 3. Switch -> corrupt regular JSON dirC (warn + defaults + non-overwrite on load/status/invalid/run)
		await driver.shutdownSession("reload");
		process.env.PI_CODING_AGENT_DIR = dirC;
		const noteStartC = driver.notifications.length;
		await driver.startSession("reload");
		assert.ok(
			driver.notifications.slice(noteStartC).some((n) => n.type === "warning" && n.message.includes("could not read")),
			"expected matrix load warning on corrupt JSON",
		);
		await driver.runCommand("sakura-matrix", "status");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");
		await driver.emit("agent_start");
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
		await driver.emit("agent_end", { messages: [] });
		await driver.runCommand("sakura-matrix", "fps 99");
		assert.equal(driver.notifications.at(-1)?.type, "error");
		assert.equal(readFileSync(join(dirC, MATRIX_CONFIG_NAME), "utf8"), corruptRaw);

		// 4. Switch -> oversized dirE (> 256 KiB stat guard)
		await driver.shutdownSession("reload");
		process.env.PI_CODING_AGENT_DIR = dirE;
		const noteStartE = driver.notifications.length;
		await driver.startSession("reload");
		assert.ok(
			driver.notifications.slice(noteStartE).some((n) => n.type === "warning" && n.message.includes("could not read")),
			"expected matrix load warning on oversized JSON",
		);
		await driver.runCommand("sakura-matrix", "status");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");
		assert.ok(statSync(join(dirE, MATRIX_CONFIG_NAME)).size >= 350_000);

		// 5. Switch -> non-regular directory dirD (refuses overwrite on save)
		await driver.shutdownSession("reload");
		process.env.PI_CODING_AGENT_DIR = dirD;
		const noteStartD = driver.notifications.length;
		await driver.startSession("reload");
		assert.ok(
			driver.notifications.slice(noteStartD).some((n) => n.type === "warning"),
			"expected matrix load warning when config path is a directory",
		);
		const beforeOnD = driver.notifications.length;
		await driver.runCommand("sakura-matrix", "on");
		assert.ok(
			driver.notifications.slice(beforeOnD).some((n) => n.type === "warning" && n.message.includes("not saved")),
			"saving over non-regular directory config must warn 'not saved'",
		);
		assert.equal(lstatSync(join(dirD, MATRIX_CONFIG_NAME)).isDirectory(), true);
	} finally {
		await driver?.dispose();
		restoreEnvVar("PI_CODING_AGENT_DIR", savedAgentDir);
		sandbox.cleanup();
	}
	assertPrototypesStock("P9 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P9 must not leak temp sandboxes");
});

test("/sakura-changelog pauses shimmer + matrix + footerPulse, wheel & tui.select.* scroll, Ctrl+C resumes", async (t: TestContext) => {
	const clock = useFakeClock(t);
	const sandbox = createTempSandbox("sakura-t3-p10-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		writeZentuiConfig(agentDir, {
			animations: { footerPulse: true },
			contextStyle: "text+gauge",
			icons: { mode: "nerd" },
		});
		writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.7, height: 4 });

		const customKb = createDefaultKeybindings({
			"tui.select.down": "ctrl+n",
			"tui.select.up": "ctrl+p",
			"tui.select.pageDown": "ctrl+f",
			"tui.select.pageUp": "ctrl+b",
		});

		driver = await createPiHost({
			extensions: ["zentui", "matrix", "claude-shimmer", "changelog"],
			agentDir,
			cwd: sandbox.mkdir("work"),
			trusted: false,
			terminal: { columns: 100, rows: 20 },
			keybindings: customKb,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", COLORTERM: "truecolor" },
		});

		// 1. Start session & streaming run so all 3 animations are actively ticking
		await driver.startSession("startup");
		clock.tick(10);
		await driver.emit("agent_start");
		await driver.emit("message_start", { message: { role: "assistant", content: [] } });
		await driver.emit("message_update", {
			message: { role: "assistant", content: [{ type: "text", text: "Hello world" }] },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello world" },
		});

		const shimmerCalls0 = driver.workingMessageCalls.length;
		const renderCount0 = driver.tui.requestRenderCount;
		const matrix0 = driver.renderWidget("sakura-matrix-engine", 80);
		const footer0 = driver.renderFooter(100)[0]!;

		clock.step(600, 50);
		assert.ok(driver.workingMessageCalls.length >= shimmerCalls0 + 4, "claude-shimmer must animate before modal");
		assert.ok(driver.tui.requestRenderCount >= renderCount0 + 6);
		assert.notDeepStrictEqual(driver.renderWidget("sakura-matrix-engine", 80), matrix0, "matrix must animate before modal");
		assert.notEqual(driver.renderFooter(100)[0]!, footer0, "footerPulse must animate before modal");

		// 2. Open /sakura-changelog modal -> ui_prompt_start pauses ALL 3 animations
		const modal = await driver.openCommandModal("sakura-changelog");
		assert.ok(driver.emittedEvents.some((e) => e.event === "ui_prompt_start"));

		const page0 = modal.render(90);
		assertLinesWithinWidth(page0, 90, "P10 changelog page0");
		assertNoNaNInAnsi(page0, "P10 changelog page0");
		assert.match(stripAnsi(page0.at(-1) ?? ""), /^\s*1-12\/\d+\s*·/);

		const shimmerPaused = driver.workingMessageCalls.length;
		const renderPaused = driver.tui.requestRenderCount;
		const matrixPaused = driver.renderWidget("sakura-matrix-engine", 80);
		const footerPaused = assertIdentityCachedRender(driver.footerComponent!, 100, "P10 footer static while modal open");

		// Advance past claude-shimmer's 3s stall + 2s fade window
		clock.step(5_000, 100);
		assert.equal(driver.workingMessageCalls.length, shimmerPaused, "claude-shimmer MUST pause during ui_prompt_start");
		assert.equal(
			driver.tui.requestRenderCount,
			renderPaused,
			"matrix + footerPulse + shimmer MUST NOT requestRender during ui_prompt_start",
		);
		assert.deepStrictEqual(
			driver.renderWidget("sakura-matrix-engine", 80),
			matrixPaused,
			"matrix MUST freeze frame during ui_prompt_start",
		);
		assert.strictEqual(
			driver.renderFooter(100),
			footerPaused,
			"footerPulse MUST stay on static cached frame during ui_prompt_start",
		);

		// 3. Scroll /sakura-changelog via mouse wheel AND custom tui.select.* keybindings
		const wDown = modal.sendMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 5,
			wheelDelta: 3,
			width: 90,
			height: page0.length,
		});
		assert.deepStrictEqual(wDown, { handled: true, render: true });
		const pageWheelDown = modal.render(90);
		assert.match(stripAnsi(pageWheelDown.at(-1) ?? ""), /^\s*4-15\/\d+\s*·/);
		assert.notDeepStrictEqual(pageWheelDown.slice(0, 12), page0.slice(0, 12));

		const wUp = modal.sendMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 5,
			wheelDelta: -1,
			width: 90,
			height: page0.length,
		});
		assert.deepStrictEqual(wUp, { handled: true, render: true });
		assert.match(stripAnsi(modal.render(90).at(-1) ?? ""), /^\s*3-14\/\d+\s*·/);

		// Custom tui.select.* bindings: ctrl+n (down), ctrl+f (pageDown), ctrl+p (up), ctrl+b (pageUp)
		modal.sendKey("\x0e");
		assert.match(stripAnsi(modal.render(90).at(-1) ?? ""), /^\s*4-15\/\d+\s*·/);
		modal.sendKey("\x06");
		assert.match(stripAnsi(modal.render(90).at(-1) ?? ""), /^\s*16-27\/\d+\s*·/);
		modal.sendKey("\x10");
		assert.match(stripAnsi(modal.render(90).at(-1) ?? ""), /^\s*15-26\/\d+\s*·/);
		modal.sendKey("\x02");
		assert.match(stripAnsi(modal.render(90).at(-1) ?? ""), /^\s*3-14\/\d+\s*·/);
		assertLinesWithinWidth(modal.render(90), 90, "P10 scrolled changelog");

		// 4. Close via Ctrl+C -> ui_prompt_end resumes ALL 3 animations & stall timer was frozen
		modal.sendKey("\x03");
		await modal.settled;
		assert.equal(modal.isClosed(), true, "Ctrl+C MUST close /sakura-changelog modal");
		assert.ok(driver.emittedEvents.some((e) => e.event === "ui_prompt_end"));

		const shimmerResumed0 = driver.workingMessageCalls.length;
		const renderResumed0 = driver.tui.requestRenderCount;
		const matrixResumed0 = driver.renderWidget("sakura-matrix-engine", 80);
		const footerResumed0 = driver.renderFooter(100)[0]!;

		// Step 1 shimmer tick and verify verb is NOT stalled to solid coral
		clock.step(100, 50);
		const rawWorking = ((): string | undefined => driver?.workingMessage)() ?? "";
		const sgrParts = rawWorking.split("\x1b[39m");
		const verbOnly = sgrParts[1] ?? "";
		const rgbTriples = [...verbOnly.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].map(
			(m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const,
		);
		assert.ok(rgbTriples.length >= 3, `expected truecolor RGB sweep on verb only, got: ${JSON.stringify(rawWorking)}`);
		assert.ok(
			rgbTriples.some(([r, _g, b]) => r <= 235 && b >= 225),
			`stall timer should have frozen during modal (non-coral lavender/sky RGB expected), got: ${JSON.stringify(rgbTriples)}`,
		);

		clock.step(500, 50);
		assert.ok(driver.workingMessageCalls.length >= shimmerResumed0 + 4, "claude-shimmer must resume after ui_prompt_end");
		assert.ok(driver.tui.requestRenderCount >= renderResumed0 + 5);
		assert.notDeepStrictEqual(
			driver.renderWidget("sakura-matrix-engine", 80),
			matrixResumed0,
			"matrix must resume after ui_prompt_end",
		);
		assert.notEqual(driver.renderFooter(100)[0]!, footerResumed0, "footerPulse must resume after ui_prompt_end");

		// 5. Clean completion
		await driver.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "stop", usage: { input: 200, output: 80 } }],
		});
		await driver.emit("agent_settled", { aborted: false });
		assert.equal(driver.workingMessage, undefined);
		assert.equal(driver.workingIndicator, undefined);
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
		assert.ok(driver.notifications.some((n) => n.type === "info" && stripAnsi(n.message).startsWith("✻ ")));

		const finalRenders = driver.tui.requestRenderCount;
		clock.step(1_000, 100);
		assert.equal(driver.tui.requestRenderCount, finalRenders, "zero residual timers after agent_settled");
	} finally {
		clock.restore();
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P10 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P10 must not leak temp sandboxes");
});
