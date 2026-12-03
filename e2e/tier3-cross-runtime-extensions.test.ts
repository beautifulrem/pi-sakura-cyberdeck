// Pairwise cross-feature E2E tests (P11-P20) — Runtime, Probes, Container, Lifecycle & Coexistence.
// Strictly black-box: imports only node:*, @earendil-works/pi-tui, and ./helpers/*.ts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
	assertIdentityCachedRender,
	assertLinesWithinWidth,
	assertNoBidiOverrides,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertNonMutatingRender,
	assertSgrBalancedOrReset,
	assertTruecolorOnly,
	extractAnsiSequences,
	makeMouseEvent,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	ZENTUI_CONFIG_NAME,
	createGitRepo,
	createProjectDir,
	createSymlinkConfig,
	createTempSandbox,
	createToolShimBin,
	getActiveSandboxCount,
	readMatrixConfig,
	readZentuiConfig,
	writeMatrixConfig,
	writeRawConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	Container,
	assertPrototypesStock,
	createAltTheme,
	createPiHost,
	isPrototypesStock,
	loadPackManifest,
	resolvePackExtensionPaths,
	useFakeClock,
} from "./helpers/pi-harness.ts";
import type { PiHostDriver } from "./helpers/pi-harness.ts";

function resolveRealGitPath(): string {
	const res = spawnSync("which", ["git"], { encoding: "utf8" });
	const found = (res.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
	assert.ok(found && found.startsWith("/"), `Expected real git binary on PATH, got ${JSON.stringify(found)}`);
	return found;
}

function shQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function extractShimmerVerb(plainMsg: string): string {
	const match = /^\S+\s+([\p{L}]+)/u.exec(plainMsg.trim());
	assert.ok(match && match[1], `Expected shimmer verb in workingMessage, got ${JSON.stringify(plainMsg)}`);
	return match[1];
}

test("claude-shimmer + matrix coexistence during full multi-tool agent run and mid-run shutdown", async (t: TestContext) => {
	const clock = useFakeClock(t);
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["claude-shimmer", "matrix"],
			mode: "tui",
			hasUI: true,
			thinkingLevel: "high",
			idle: true,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});

		await driver.startSession("startup");
		await driver.runCommand("sakura-matrix", "on");
		assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix enabled");
		assert.equal(readMatrixConfig(driver.agentDir).enabled, true);
		assert.equal(driver.getWidgetKeys().length, 0);
		assert.equal(driver.workingMessage, undefined);

		// 1. Start agent run
		const runCallsStart = driver.workingMessageCalls.length;
		driver.setIdle(false);
		await driver.emit("agent_start");

		assert.deepStrictEqual(driver.getWidgetKeys(), ["sakura-matrix-engine"]);
		assert.deepStrictEqual(driver.workingIndicator, { frames: [], intervalMs: 90 });
		const initWorkingMsg = ((): string | undefined => driver!.workingMessage)();
		assert.ok(typeof initWorkingMsg === "string" && initWorkingMsg.length > 0);

		const plainInit = stripAnsi(initWorkingMsg);
		assert.ok(plainInit.includes("HIGH"), `expected HIGH in shimmer: ${plainInit}`);
		assert.ok(plainInit.includes("↑"), `expected ↑ in shimmer: ${plainInit}`);
		assert.ok(plainInit.includes("0 tokens"), `expected 0 tokens in shimmer: ${plainInit}`);
		assert.ok(plainInit.includes("00:00"), `expected 00:00 in shimmer: ${plainInit}`);
		const runVerb = extractShimmerVerb(plainInit);

		assertNoNaNInAnsi(initWorkingMsg, "P11 initial shimmer");
		assertSgrBalancedOrReset(initWorkingMsg, "P11 initial shimmer");

		const m0 = driver.renderWidget("sakura-matrix-engine", 80);
		assert.equal(m0.length, 4);
		assertLinesWithinWidth(m0, 80, "P11 matrix m0");
		assertNoNaNInAnsi(m0, "P11 matrix m0");
		for (const line of m0) assertSgrBalancedOrReset(line, "P11 matrix m0");

		// 2. Turn 1: thinking + text + authoritative message_end = 42 tokens
		await driver.emit("turn_start", { turnIndex: 0, timestamp: clock.now() });
		await driver.emit("message_start", { message: { role: "assistant" } });
		await driver.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
		});
		await driver.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "thinking_delta",
				contentIndex: 0,
				delta: "Analyzing repository state and dependencies",
			},
		});
		await driver.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Running checks..." },
		});
		clock.step(540, 90);

		const plainStreaming = stripAnsi(driver.workingMessage ?? "");
		assert.equal(extractShimmerVerb(plainStreaming), runVerb);
		assert.ok(plainStreaming.includes("↓"), `expected ↓ while streaming: ${plainStreaming}`);
		assert.ok(plainStreaming.includes("~"), `expected estimated ~ tokens while streaming: ${plainStreaming}`);
		assert.deepStrictEqual(driver.workingIndicator, { frames: [], intervalMs: 90 });

		const m1 = driver.renderWidget("sakura-matrix-engine", 80);
		assert.notDeepStrictEqual(m1, m0, "matrix must animate across fake-clock ticks");
		assertLinesWithinWidth(m1, 80, "P11 matrix m1");

		await driver.emit("message_end", {
			message: {
				role: "assistant",
				stopReason: "toolUse",
				usage: { input: 100, output: 42 },
				content: [{ type: "text", text: "Running checks..." }],
			},
		});
		const plainAfterTurn1 = stripAnsi(driver.workingMessage ?? "");
		assert.ok(plainAfterTurn1.includes("42 tokens"), `expected exact 42 tokens: ${plainAfterTurn1}`);
		assert.equal(plainAfterTurn1.includes("~"), false, `authoritative tokens must omit ~: ${plainAfterTurn1}`);

		// 3. Multi-tool execution (2 overlapping tools)
		await driver.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: {} });
		await driver.emit("tool_execution_update", { toolCallId: "t1", toolName: "bash", partialResult: {} });
		await driver.emit("tool_execution_start", { toolCallId: "t2", toolName: "read", args: {} });
		clock.step(450, 90);

		assert.deepStrictEqual(driver.getWidgetKeys(), ["sakura-matrix-engine"]);
		assertLinesWithinWidth(driver.renderWidget("sakura-matrix-engine", 80), 80, "P11 matrix during tools");
		assert.ok(typeof driver.workingMessage === "string");
		assert.equal(extractShimmerVerb(stripAnsi(driver.workingMessage)), runVerb);
		assertNoNaNInAnsi(driver.workingMessage, "P11 shimmer during tools");
		assert.deepStrictEqual(driver.workingIndicator, { frames: [], intervalMs: 90 });

		await driver.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: {}, isError: false });
		await driver.emit("tool_execution_end", { toolCallId: "t2", toolName: "read", result: {}, isError: false });

		// 4. Turn 2: final reply = 58 tokens -> accumulated 100 tokens
		await driver.emit("turn_start", { turnIndex: 1, timestamp: clock.now() });
		await driver.emit("message_start", { message: { role: "assistant" } });
		await driver.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "All done." },
		});
		await driver.emit("message_end", {
			message: {
				role: "assistant",
				stopReason: "stop",
				usage: { input: 120, output: 58 },
				content: [{ type: "text", text: "All done." }],
			},
		});
		const plainTurn2 = stripAnsi(driver.workingMessage ?? "");
		assert.ok(plainTurn2.includes("100 tokens"), `expected accumulated 100 tokens: ${plainTurn2}`);
		assert.equal(plainTurn2.includes("~"), false);
		assert.equal(extractShimmerVerb(plainTurn2), runVerb);

		// Every workingMessage call during the active run must be a valid shimmer string with runVerb
		const activeRunCalls = driver.workingMessageCalls.slice(runCallsStart);
		assert.ok(activeRunCalls.length >= 10);
		for (const call of activeRunCalls) {
			assert.equal(typeof call, "string", "shimmer workingMessage must never be clobbered mid-run");
			assert.equal(extractShimmerVerb(stripAnsi(call as string)), runVerb);
		}

		// agent_end clears matrix immediately, completion notice waits for agent_settled
		const noticesBeforeEnd = driver.notifications.length;
		await driver.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "stop", usage: { input: 120, output: 58 } }],
		});
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
		assert.equal(driver.notifications.length, noticesBeforeEnd, "completion notice must wait for agent_settled");

		await driver.emit("agent_settled", { aborted: false });
		assert.equal(driver.workingMessage, undefined);
		assert.equal(driver.workingIndicator, undefined);
		const newNotices = driver.notifications.slice(noticesBeforeEnd);
		assert.equal(newNotices.length, 1);
		assert.equal(newNotices[0]?.type, "info");
		assert.match(stripAnsi(newNotices[0]!.message), /^✻ [A-Za-z]+ for \d+(?:m \d+)?s$/);

		const msgCallsAfterSettle = driver.workingMessageCalls.length;
		const indCallsAfterSettle = driver.workingIndicatorCalls.length;
		const widgetCallsAfterSettle = driver.widgetCalls.length;
		clock.step(2_000, 100);
		assert.equal(driver.workingMessageCalls.length, msgCallsAfterSettle);
		assert.equal(driver.workingIndicatorCalls.length, indCallsAfterSettle);
		assert.equal(driver.widgetCalls.length, widgetCallsAfterSettle);

		// 5. Mid-run session_shutdown cleanup contract)
		await driver.emit("agent_start");
		clock.step(270, 90);
		assert.ok(driver.workingMessage !== undefined);
		assert.ok(driver.workingIndicator !== undefined);
		assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);

		const notificationsBeforeShutdown = driver.notifications.length;
		await driver.shutdownSession("quit");
		assert.equal(driver.workingMessage, undefined, "shimmer must call restoreUi() on session_shutdown");
		assert.equal(driver.workingIndicator, undefined, "shimmer must restore workingIndicator on session_shutdown");
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
		assert.equal(driver.notifications.length, notificationsBeforeShutdown, "mid-run shutdown must not emit completion notice");

		const msgCallsPostShutdown = driver.workingMessageCalls.length;
		const widgetCallsPostShutdown = driver.widgetCalls.length;
		clock.step(2_000, 100);
		assert.equal(driver.workingMessageCalls.length, msgCallsPostShutdown);
		assert.equal(driver.widgetCalls.length, widgetCallsPostShutdown);
	} finally {
		clock.restore();
		await driver?.dispose();
	}
	assertPrototypesStock("P11 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P11 must not leak temp sandboxes");
});

test("all 5 extensions across mode tui vs rpc vs print vs tui+hasUI:false", async () => {
	const manifest = loadPackManifest();
	assert.equal(manifest.pi?.extensions?.length, 5);
	assert.equal(resolvePackExtensionPaths("all").length, 5);

	const sandbox = createTempSandbox("sakura-t3-p12-");
	try {
		// Scenario 1: mode: "tui", hasUI: true
		{
			const agentDir = sandbox.mkdir("s1-tui-agent");
			const cwd = sandbox.mkdir("s1-tui-work");
			writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
			writeZentuiConfig(agentDir, { projectRefreshIntervalMs: 0 });
			let driver: PiHostDriver | undefined;
			try {
				driver = await createPiHost({
					extensions: "all",
					agentDir,
					cwd,
					mode: "tui",
					hasUI: true,
					trusted: false,
					env: { ...CLEAR_TERMINAL_ENV },
				});
				assert.deepStrictEqual([...driver.loadedExtensions], ["header", "matrix", "zentui", "claude-shimmer", "changelog"]);
				const cmds = driver.getRegisteredCommands();
				assert.ok(cmds.includes("zentui"));
				assert.ok(cmds.includes("sakura-matrix"));
				assert.ok(cmds.includes("sakura-changelog"));
				assert.ok(driver.toolRendererCount >= 1);
				assert.ok(driver.markdownTransformerCount >= 1);

				await driver.startSession("startup");
				assert.equal(driver.renderHeader(80).length, 14);
				assert.equal(driver.renderFooter(100).length, 1);
				assert.ok(driver.editorFactory !== undefined);
				assert.equal(stripAnsi(driver.hiddenThinkingLabel ?? ""), "✦ Thought");
				assert.equal(isPrototypesStock().ok, false);

				await driver.emit("agent_start");
				assert.ok(driver.workingMessage !== undefined);
				assert.ok(driver.workingIndicator !== undefined);
				assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);

				await driver.emit("agent_end", { messages: [] });
				await driver.emit("agent_settled", { aborted: false });
				await driver.shutdownSession("quit");
				assert.equal(driver.headerComponent, undefined);
				assert.equal(driver.footerComponent, undefined);
				assert.equal(driver.editorFactory, undefined);
				assert.equal(driver.workingMessage, undefined);
				assert.equal(driver.workingIndicator, undefined);
				assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
				assertPrototypesStock("P12 Scenario 1 post-shutdown");
			} finally {
				await driver?.dispose();
			}
			assertPrototypesStock("P12 Scenario 1 dispose");
		}

		// Scenario 2: mode: "rpc", hasUI: true
		{
			const agentDir = sandbox.mkdir("s2-rpc-agent");
			const cwd = sandbox.mkdir("s2-rpc-work");
			writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
			let driver: PiHostDriver | undefined;
			try {
				driver = await createPiHost({
					extensions: "all",
					agentDir,
					cwd,
					mode: "rpc",
					hasUI: true,
					trusted: false,
					env: { ...CLEAR_TERMINAL_ENV },
				});
				await driver.startSession("startup");
				await driver.emit("agent_start");
				await driver.emit("agent_end", { messages: [] });
				await driver.emit("agent_settled", { aborted: false });

				assert.equal(driver.headerCalls, 0);
				assert.equal(driver.footerCalls, 0);
				assert.equal(driver.editorCalls, 0);
				assert.equal(driver.hiddenThinkingLabelCalls.length, 0);
				assert.equal(driver.workingMessageCalls.length, 0);
				assert.equal(driver.workingIndicatorCalls.length, 0);
				assert.equal(driver.widgetCalls.length, 0);
				assertPrototypesStock("P12 Scenario 2 rpc");

				await driver.runCommand("zentui", "");
				assert.equal(driver.activeModal, undefined);

				await driver.runCommand("zentui", "thinking-trail disable");
				assert.equal((readZentuiConfig(agentDir).features as Record<string, unknown>).thinkingTrail, false);
				assert.ok(driver.notifications.some((n) => n.type === "info" && n.message === "Thought trail: disabled"));

				await driver.runCommand("sakura-matrix", "preview");
				assert.ok(
					driver.notifications.some(
						(n) => n.type === "warning" && n.message.includes("Sakura Matrix preview needs the interactive terminal UI"),
					),
				);
				assert.equal(driver.getWidgetKeys().length, 0);

				await driver.runCommand("sakura-changelog", "1.5.3");
				assert.equal(driver.activeModal, undefined);
				assert.ok(driver.notifications.some((n) => n.type === "info" && n.message.includes("1.5.3")));

				await driver.shutdownSession("quit");
				assertPrototypesStock("P12 Scenario 2 post-shutdown");
			} finally {
				await driver?.dispose();
			}
			assertPrototypesStock("P12 Scenario 2 dispose");
		}

		// Scenario 3: mode: "print", hasUI: false
		{
			const agentDir = sandbox.mkdir("s3-print-agent");
			const cwd = sandbox.mkdir("s3-print-work");
			writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
			let driver: PiHostDriver | undefined;
			try {
				driver = await createPiHost({
					extensions: "all",
					agentDir,
					cwd,
					mode: "print",
					hasUI: false,
					trusted: false,
					uiThrows: { notify: true },
					env: { ...CLEAR_TERMINAL_ENV },
				});
				await driver.startSession("startup");
				await driver.emit("agent_start");
				await driver.emit("agent_end", { messages: [] });
				await driver.emit("agent_settled", { aborted: false });

				assert.equal(driver.headerCalls, 0);
				assert.equal(driver.footerCalls, 0);
				assert.equal(driver.editorCalls, 0);
				assert.equal(driver.workingMessageCalls.length, 0);
				assert.equal(driver.workingIndicatorCalls.length, 0);
				assert.equal(driver.widgetCalls.length, 0);
				assert.equal(driver.hiddenThinkingLabelCalls.length, 0);
				assertPrototypesStock("P12 Scenario 3 print");

				await driver.runCommand("zentui", "copy-friendly enable");
				assert.equal((readZentuiConfig(agentDir).features as Record<string, unknown>).copyFriendly, true);
				assert.equal(driver.notifications.length, 0);

				// changelog must guard ctx.ui.notify with ctx.hasUI
				await driver.runCommand("sakura-changelog", "1.5.3");
				assert.equal(driver.notifications.length, 0);
				assert.equal(driver.activeModal, undefined);

				await driver.shutdownSession("quit");
				assertPrototypesStock("P12 Scenario 3 post-shutdown");
			} finally {
				await driver?.dispose();
			}
			assertPrototypesStock("P12 Scenario 3 dispose");
		}

		// Scenario 4: mode: "tui", hasUI: false (unified isInteractiveTui guard)
		{
			const agentDir = sandbox.mkdir("s4-tui-noui-agent");
			const cwd = sandbox.mkdir("s4-tui-noui-work");
			writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
			let driver: PiHostDriver | undefined;
			try {
				driver = await createPiHost({
					extensions: "all",
					agentDir,
					cwd,
					mode: "tui",
					hasUI: false,
					trusted: false,
					uiThrows: { notify: true },
					env: { ...CLEAR_TERMINAL_ENV },
				});
				await driver.startSession("startup");
				await driver.emit("agent_start");
				await driver.emit("agent_end", { messages: [] });
				await driver.emit("agent_settled", { aborted: false });
				await driver.runCommand("zentui", "");
				await driver.runCommand("sakura-changelog", "1.5.3");

				assert.equal(driver.headerCalls, 0);
				assert.equal(driver.footerCalls, 0);
				assert.equal(driver.editorCalls, 0);
				assert.equal(driver.workingMessageCalls.length, 0);
				assert.equal(driver.workingIndicatorCalls.length, 0);
				assert.equal(driver.widgetCalls.length, 0);
				assert.equal(driver.hiddenThinkingLabelCalls.length, 0);
				assert.equal(driver.activeModal, undefined);
				assert.equal(driver.notifications.length, 0);
				assertPrototypesStock("P12 Scenario 4 tui+hasUI:false");

				await driver.shutdownSession("quit");
			} finally {
				await driver?.dispose();
			}
			assertPrototypesStock("P12 Scenario 4 dispose");
		}
	} finally {
		sandbox.cleanup();
	}
	assertPrototypesStock("P12 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P12 must not leak temp sandboxes");
});

test("colorSources (theme vs terminal) + copyFriendly across PolishedEditor, UserMessageComponent, and Footer gradients", async () => {
	const sandbox = createTempSandbox("sakura-t3-p13-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const altTheme = createAltTheme("truecolor");

		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			colorSources: { starship: "terminal", editor: "terminal", userMessages: "terminal" },
			features: { copyFriendly: false },
			colors: {
				editorBorder: "sakura-macaron-gradient",
				editorAccent: "bold blue",
				editorModel: "bold green",
				gitBranch: "bold purple",
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: sandbox.mkdir("work"),
			theme: altTheme,
			gitBranch: "feature/palette",
			contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const editor = driver.createEditor({ text: "hello cyberdeck" });
		const userMsg = driver.createUserMessage("prompt from user");

		// Phase 1: colorSources = "terminal", copyFriendly = false
		const edTerm = editor.render(80);
		assertTruecolorOnly([edTerm[0]!, edTerm.at(-1)!], "P13 editor terminal sakura borders");
		const edTermBody = edTerm.find((l) => stripAnsi(l).includes("hello cyberdeck"));
		assert.ok(edTermBody, "expected editor body line with 'hello cyberdeck'");
		assert.ok(stripAnsi(edTermBody).startsWith("│ "), `expected editor rail '│ ', got ${JSON.stringify(stripAnsi(edTermBody))}`);
		assert.ok(edTermBody.includes("\x1b[1;34m"), `expected terminal SGR bold blue on editor rail: ${JSON.stringify(edTermBody)}`);
		assert.equal(edTermBody.includes(altTheme.getFgAnsi("syntaxFunction")), false);

		const edTermMeta = edTerm.at(-2)!;
		assert.ok(edTermMeta.includes("\x1b[1;32m"), `expected terminal SGR bold green on editor model: ${JSON.stringify(edTermMeta)}`);
		assert.equal(edTermMeta.includes(altTheme.getFgAnsi("success")), false);

		const umTerm = userMsg.render(80);
		assertTruecolorOnly([umTerm[0]!, umTerm.at(-1)!], "P13 userMsg terminal sakura borders");
		const umTermBody = umTerm.find((l) => stripAnsi(l).includes("prompt from user"));
		assert.ok(umTermBody, "expected userMsg body line");
		assert.ok(
			stripAnsi(umTermBody).startsWith("│ "),
			`expected userMsg rail '│ ', got ${JSON.stringify(stripAnsi(umTermBody))}`,
		);
		assert.ok(umTermBody.includes("\x1b[38;2;242;167;198m"), "expected fixed sakura RGB on userMsg rail in terminal mode");
		assert.equal(umTermBody.includes(altTheme.getFgAnsi("accent")), false);

		const ftTerm = driver.renderFooter(100);
		assert.ok(stripAnsi(ftTerm[0]!).includes("feature/palette"));
		assert.ok(ftTerm[0]!.includes("\x1b[1;35m"), "expected terminal SGR bold purple on gitBranch");
		assert.equal(ftTerm[0]!.includes(altTheme.getFgAnsi("syntaxKeyword")), false);
		assert.ok(ftTerm[0]!.includes("\x1b[38;2;"), "footer gradients must retain 24-bit truecolor in terminal mode");

		// Phase 2: Switch colorSources to "theme" live via /zentui modal (Coloring tab)
		const modal = await driver.openCommandModal("zentui");
		modal.render(90);
		modal.sendKey("\r"); // Starship/footer colors: terminal -> theme
		modal.sendKey("\x1b[B"); // Down
		modal.sendKey("\r"); // Editor + previous messages: terminal -> theme
		modal.sendKey("\x1b"); // Esc
		await modal.settled;

		assert.deepStrictEqual(readZentuiConfig(agentDir).colorSources, {
			starship: "theme",
			editor: "theme",
			userMessages: "theme",
		});

		const edTheme = editor.render(80);
		assert.equal(edTheme[0], edTerm[0], "editor Sakura gradient top border must remain unchanged");
		const edThemeBody = edTheme.find((l) => stripAnsi(l).includes("hello cyberdeck"))!;
		assert.ok(edThemeBody.includes(altTheme.getFgAnsi("syntaxFunction")));
		assert.equal(edThemeBody.includes("\x1b[1;34m"), false);
		const edThemeMeta = edTheme.at(-2)!;
		assert.ok(edThemeMeta.includes(altTheme.getFgAnsi("success")));
		assert.equal(edThemeMeta.includes("\x1b[1;32m"), false);

		const umTheme = userMsg.render(80);
		assert.equal(umTheme[0], umTerm[0], "userMsg Sakura gradient top border must remain unchanged");
		const umThemeBody = umTheme.find((l) => stripAnsi(l).includes("prompt from user"))!;
		assert.ok(umThemeBody.includes(altTheme.getFgAnsi("accent")));
		assert.equal(umThemeBody.includes("\x1b[38;2;242;167;198m"), false);

		const ftTheme = driver.renderFooter(100);
		assert.ok(ftTheme[0]!.includes(altTheme.getFgAnsi("syntaxKeyword")));
		assert.equal(ftTheme[0]!.includes("\x1b[1;35m"), false);
		assert.ok(ftTheme[0]!.includes("\x1b[38;2;"));
		assertNoNaNInAnsi(ftTheme, "P13 footer theme mode");

		// Phase 3: Toggle copyFriendly ON & OFF live via /zentui copy-friendly
		await driver.runCommand("zentui", "copy-friendly enable");
		assert.equal(driver.notifications.at(-1)?.message, "Copy-friendly mode: enabled");
		assert.equal((readZentuiConfig(agentDir).features as Record<string, unknown>).copyFriendly, true);

		const edCopy = editor.render(80);
		assertTruecolorOnly([edCopy[0]!, edCopy.at(-1)!], "P13 editor copyFriendly sakura borders");
		for (const row of edCopy.slice(1, -1)) {
			const plainRow = stripAnsi(row);
			assert.equal(plainRow.includes("│"), false, `copyFriendly editor row must omit rail: ${JSON.stringify(plainRow)}`);
			assert.equal(plainRow.includes("▐"), false, `copyFriendly editor row must omit rail: ${JSON.stringify(plainRow)}`);
		}
		assert.ok(stripAnsi(edCopy.at(-2)!).startsWith(" "));
		assert.ok(stripAnsi(edCopy.join("\n")).includes("hello cyberdeck"));
		assertLinesWithinWidth(edCopy, 80, "P13 editor copyFriendly");
		assertNoNaNInAnsi(edCopy, "P13 editor copyFriendly");

		const umCopy = userMsg.render(80);
		assertTruecolorOnly([umCopy[0]!, umCopy.at(-1)!], "P13 userMsg copyFriendly sakura borders");
		const umCopyBody = umCopy.find((l) => stripAnsi(l).includes("prompt from user"))!;
		assert.equal(stripAnsi(umCopyBody).includes("│"), false);
		assert.equal(stripAnsi(umCopyBody).includes("▐"), false);
		assertLinesWithinWidth(umCopy, 80, "P13 userMsg copyFriendly");
		assertNoHostileControls(umCopy, { allowOsc133: true, label: "P13 userMsg copyFriendly" });

		const ftCopy = driver.renderFooter(100);
		assert.equal(ftCopy[0], ftTheme[0]);
		assertLinesWithinWidth(ftCopy, 100, "P13 footer copyFriendly");

		await driver.runCommand("zentui", "copy-friendly disable");
		const edRestored = editor.render(80);
		const edRestoredBody = edRestored.find((l) => stripAnsi(l).includes("hello cyberdeck"))!;
		assert.ok(stripAnsi(edRestoredBody).startsWith("│ "));
		assert.ok(edRestoredBody.includes(altTheme.getFgAnsi("syntaxFunction")));

		const umRestored = userMsg.render(80);
		const umRestoredBody = umRestored.find((l) => stripAnsi(l).includes("prompt from user"))!;
		assert.ok(stripAnsi(umRestoredBody).startsWith("│ "));
		assert.ok(umRestoredBody.includes(altTheme.getFgAnsi("accent")));
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P13 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P13 must not leak temp sandboxes");
});

test("Thought trail (CRLF + inner fenced </thinking>) + hiddenThinkingLabel + live /zentui thinking-trail toggle", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			mode: "tui",
			hasUI: true,
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		// 1. Startup surface verification
		assert.ok(driver.markdownTransformerCount >= 1);
		assert.equal(stripAnsi(driver.hiddenThinkingLabel ?? ""), "✦ Thought");
		assertTruecolorOnly(driver.hiddenThinkingLabel!, "P14 hiddenThinkingLabel");

		const hiddenAssistant = driver.createAssistantMessage(
			{ thinking: "Secret hidden reasoning", text: "Visible answer" },
			{ hideThinkingBlock: true },
		);
		const hiddenRendered = stripAnsi(hiddenAssistant.render(80).join("\n"));
		assert.ok(hiddenRendered.includes("✦ Thought"));
		assert.equal(hiddenRendered.includes("Secret hidden reasoning"), false);

		// 2. completions & usage text check
		const comps = await driver.getCompletions("zentui", "thinking");
		assert.ok(comps !== null);
		const compValues = comps.map((c) => c.value);
		assert.ok(compValues.includes("thinking-trail enable"));
		assert.ok(compValues.includes("thinking-trail disable"));

		await driver.runCommand("zentui", "bogus");
		assert.equal(driver.notifications.at(-1)?.type, "warning");
		assert.ok(driver.notifications.at(-1)?.message.includes("thinking-trail"));

		// 3. CRLF + fenced </thinking> transformation
		const crlfReply = [
			"```xml",
			"<thinking>literal example</thinking>",
			"```",
			"",
			"<thinking>",
			"Step one inspecting fenced close",
			"```xml",
			"</thinking>",
			"```",
			"",
			"Step two after inner fence",
			"</thinking>",
			"",
			"Final visible reply.",
		].join("\r\n");

		const transformed = driver.applyMarkdownTransformers(crlfReply, {
			messageType: "assistant",
			availableWidth: 80,
			isStreaming: false,
		});
		const plainTransformed = stripAnsi(transformed);
		assert.ok(plainTransformed.includes("✦ Thought trail · 2 steps"), `got:\n${plainTransformed}`);
		assert.ok(plainTransformed.includes("Step one inspecting fenced close"));
		assert.ok(plainTransformed.includes("Step two after inner fence"));
		assert.ok(plainTransformed.includes("Final visible reply."));
		assert.ok(plainTransformed.includes("<thinking>literal example</thinking>"));
		// Only the literal inside the leading code fence may contain </thinking>, none leaked after trail
		const afterTrailIdx = plainTransformed.indexOf("Step two after inner fence");
		assert.ok(afterTrailIdx > 0);
		assert.equal(
			plainTransformed.slice(afterTrailIdx).includes("</thinking>"),
			false,
			"inner fenced </thinking> must not close thinking block early or leak raw tag",
		);

		const visibleAssistant = driver.createAssistantMessage(
			{ thinking: "Structured one\r\n\r\nStructured two", text: crlfReply },
			{ hideThinkingBlock: false },
		);
		const assistantLines = visibleAssistant.render(80);
		const assistantPlain = stripAnsi(assistantLines.join("\n"));
		assert.ok(assistantPlain.includes("✦ Thought trail · 2 steps"));
		assert.ok(assistantPlain.includes("├─ ◇"));
		assert.ok(assistantPlain.includes("╰─ ◇"));
		assertLinesWithinWidth(assistantLines, 80, "P14 assistantMsg");
		assertNoNaNInAnsi(assistantLines, "P14 assistantMsg");
		assertNoBidiOverrides(assistantLines, "P14 assistantMsg");

		const thinkingMd = driver.createThinkingMarkdown("Step alpha\r\n\r\nStep beta", {
			messageType: "assistant-thinking",
		});
		const mdLines = thinkingMd.render(80);
		const mdPlain = stripAnsi(mdLines.join("\n"));
		assert.ok(mdPlain.includes("✦ Thought trail · 2 steps"));
		assert.ok(mdPlain.includes("├─ ◇"));
		assert.ok(mdPlain.includes("╰─ ◇"));
		assertLinesWithinWidth(mdLines, 80, "P14 thinkingMd");
		assertNoNaNInAnsi(mdLines, "P14 thinkingMd");
		assertNoBidiOverrides(mdLines, "P14 thinkingMd");

		// 4. Live /zentui thinking-trail disable
		const invBefore = driver.tui.invalidateCount;
		const renBefore = driver.tui.requestRenderCount;
		await driver.runCommand("zentui", "thinking-trail disable");
		assert.equal(driver.notifications.at(-1)?.type, "info");
		assert.equal(driver.notifications.at(-1)?.message, "Thought trail: disabled");
		assert.equal((readZentuiConfig(driver.agentDir).features as Record<string, unknown>).thinkingTrail, false);
		assert.ok(driver.tui.invalidateCount > invBefore);
		assert.ok(driver.tui.requestRenderCount > renBefore);
		assert.equal(stripAnsi(driver.hiddenThinkingLabel ?? ""), "✦ Thought");
		assert.equal(
			driver.applyMarkdownTransformers(crlfReply, {
				messageType: "assistant",
				availableWidth: 80,
				isStreaming: false,
			}),
			crlfReply,
		);

		thinkingMd.invalidate();
		const disabledMdPlain = stripAnsi(thinkingMd.render(80).join("\n"));
		assert.ok(disabledMdPlain.includes("Step alpha") && disabledMdPlain.includes("Step beta"));
		assert.equal(disabledMdPlain.includes("✦ Thought trail"), false);

		// 5. Live /zentui thinking-trail enable
		const invBefore2 = driver.tui.invalidateCount;
		await driver.runCommand("zentui", "thinking-trail enable");
		assert.equal(driver.notifications.at(-1)?.message, "Thought trail: enabled");
		assert.equal((readZentuiConfig(driver.agentDir).features as Record<string, unknown>).thinkingTrail, true);
		assert.ok(driver.tui.invalidateCount > invBefore2);

		thinkingMd.invalidate();
		assert.ok(stripAnsi(thinkingMd.render(80).join("\n")).includes("✦ Thought trail · 2 steps"));
		assert.ok(
			stripAnsi(
				driver.applyMarkdownTransformers(crlfReply, {
					messageType: "assistant",
					availableWidth: 80,
					isStreaming: false,
				}),
			).includes("✦ Thought trail · 2 steps"),
		);

		// 6. Independence check with /zentui messages disable|enable
		await driver.runCommand("zentui", "messages disable");
		assert.equal(driver.hiddenThinkingLabel, undefined);
		assertPrototypesStock("P14 messages disable");
		assert.ok(
			stripAnsi(
				driver.applyMarkdownTransformers("A\n\nB", {
					messageType: "assistant-thinking",
					availableWidth: 80,
				}),
			).includes("✦ Thought trail · 2 steps"),
		);

		await driver.runCommand("zentui", "messages enable");
		assert.equal(stripAnsi(driver.hiddenThinkingLabel ?? ""), "✦ Thought");

		await driver.shutdownSession("quit");
		assert.equal(driver.hiddenThinkingLabel, undefined);
	} finally {
		await driver?.dispose();
	}
	assertPrototypesStock("P14 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P14 must not leak temp sandboxes");
});

test("non-probe settings skip git/runtime rescan while onBranchChange and cwd change refresh probes", async () => {
	const sandbox = createTempSandbox("sakura-t3-p15-");
	let driver: PiHostDriver | undefined;
	try {
		const realGit = resolveRealGitPath();
		const agentDir = sandbox.mkdir("agent");
		const probeLog = sandbox.path("probes.log");

		const countProbes = (prefix: string): number => {
			if (!existsSync(probeLog)) return 0;
			const lines = readFileSync(probeLog, "utf8").split(/\r?\n/).filter(Boolean);
			return lines.filter((l) => {
				if (!l.startsWith(prefix)) return false;
				if (prefix === "git " && l.includes("--version")) return false;
				return true;
			}).length;
		};

		const repoA = createGitRepo(sandbox, {
			dir: "repo-a",
			branch: "main",
			untracked: { "untracked.txt": "u\n" },
		});
		writeFileSync(join(repoA.cwd, "Cargo.toml"), '[package]\nname = "probe-a"\nversion = "1.0.0"\n', "utf8");

		const repoB = createGitRepo(sandbox, {
			dir: "repo-b",
			branch: "release/v2",
		});
		writeFileSync(join(repoB.cwd, "pyproject.toml"), '[project]\nname = "probe-b"\nversion = "2.0.0"\n', "utf8");

		const shim = createToolShimBin(sandbox, {
			git: `printf 'git %s\\n' "$*" >> ${shQuote(probeLog)}\nexec ${shQuote(realGit)} "$@"`,
			rustc: `printf 'rustc %s\\n' "$*" >> ${shQuote(probeLog)}\nprintf 'rustc 1.85.0 (e2e)\\n'`,
			python3: `printf 'python3 %s\\n' "$*" >> ${shQuote(probeLog)}\nprintf 'Python 3.12.7\\n'`,
		});

		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			separator: "chevron",
			footerSegments: {
				time: false,
				sessionDuration: false,
				gitBranch: true,
				gitStatus: true,
				runtime: true,
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: repoA.cwd,
			gitBranch: "main",
			env: shim.env({ ...CLEAR_TERMINAL_ENV }),
			mode: "tui",
			hasUI: true,
		});
		await driver.startSession("startup");

		await driver.waitForCondition(
			() => {
				const line = stripAnsi(driver!.renderFooter(140)[0] ?? "");
				return line.includes("main") && line.includes("[?]") && line.includes("1.85.0");
			},
			{ timeoutMs: 5_000, label: "P15 initial Repo A probes" },
		);

		const gitBefore = countProbes("git ");
		const rustcBefore = countProbes("rustc ");
		assert.ok(gitBefore >= 1 && rustcBefore >= 1);

		// Step 1: Toggle separator, sessionDuration, and time via /zentui modal (must trigger 0 rescans!)
		const modal = await driver.openCommandModal("zentui");
		modal.render(90);
		modal.sendKey("\t"); // Features
		modal.sendKey("\t"); // Layout
		modal.sendKey("\x1b[B"); // Separator
		modal.sendKey("\r"); // chevron -> none
		modal.sendKey("\r"); // none -> pipe
		assert.ok(driver.notifications.some((n) => n.type === "info" && n.message === "Separator: pipe"));

		modal.sendKey("\t"); // Built-in segments
		for (let i = 0; i < 4; i += 1) modal.sendKey("\x1b[B"); // index 4: Session duration
		modal.sendKey("\r");
		assert.ok(driver.notifications.some((n) => n.type === "info" && n.message === "Session duration: enabled"));

		modal.sendKey("\x1b[B");
		modal.sendKey("\x1b[B"); // index 6: Current time
		modal.sendKey("\r");
		assert.ok(driver.notifications.some((n) => n.type === "info" && n.message === "Current time: enabled"));

		modal.sendKey("\x1b");
		await modal.settled;

		const afterNonProbe = stripAnsi(driver.renderFooter(160)[0] ?? "");
		assert.ok(afterNonProbe.includes(" | "), `expected pipe separator: ${afterNonProbe}`);
		assert.match(afterNonProbe, /\b\d{2}:\d{2}\b/, `expected time segment: ${afterNonProbe}`);
		assert.match(afterNonProbe, /up for \d+s/, `expected sessionDuration segment: ${afterNonProbe}`);

		// Fail-fast negative wait window (zero raw setTimeout sleeps)
		let unexpectedRescan = false;
		try {
			await driver.waitForCondition(
				() => countProbes("git ") > gitBefore || countProbes("rustc ") > rustcBefore,
				{ timeoutMs: 250, label: "P15 no-rescan window" },
			);
			unexpectedRescan = true;
		} catch {
			// Expected timeout: zero extraneous rescans occurred within window
		}
		assert.equal(
			unexpectedRescan,
			false,
			`toggling separator/time/sessionDuration must NOT rescan git or runtime (git: ${gitBefore}->${countProbes("git ")}, rustc: ${rustcBefore}->${countProbes("rustc ")})`,
		);
		assert.equal(countProbes("git "), gitBefore, "toggling separator, time, and sessionDuration must NOT rescan git");
		assert.equal(
			countProbes("rustc "),
			rustcBefore,
			"toggling separator, time, and sessionDuration must NOT rescan runtime",
		);

		// Step 2: onBranchChange triggers throttled real git refresh
		writeFileSync(join(repoA.cwd, "README.md"), "modified after branch change\n", "utf8");
		driver.emitBranchChange("feature/switched");
		assert.ok(stripAnsi(driver.renderFooter(160)[0] ?? "").includes("feature/switched"));

		await driver.waitForCondition(
			() =>
				countProbes("git ") > gitBefore &&
				stripAnsi(driver!.renderFooter(160)[0] ?? "").includes("[!?]"),
			{ timeoutMs: 7_500, label: "P15 onBranchChange git refresh" },
		);
		const gitAfterBranch = countProbes("git ");
		assert.ok(gitAfterBranch > gitBefore);
		const lineAfterBranch = stripAnsi(driver.renderFooter(160)[0] ?? "");
		assert.ok(lineAfterBranch.includes("feature/switched") && lineAfterBranch.includes("[!?]"));

		// Step 3: cwd change to Repo B forces immediate probe refresh + runtime switch
		driver.setCwd(repoB.cwd);
		driver.emitBranchChange("release/v2");
		await driver.waitForCondition(
			() => {
				const line = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return (
					line.includes("repo-b") &&
					line.includes("release/v2") &&
					line.includes("3.12.7") &&
					!line.includes("1.85.0") &&
					!line.includes("[!?]")
				);
			},
			{ timeoutMs: 5_000, label: "P15 cwd change probe refresh" },
		);
		assert.ok(countProbes("git ") > gitAfterBranch);
		assert.ok(countProbes("python3 ") >= 1);
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P15 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P15 must not leak temp sandboxes");
});

test("/zentui modal against corrupt or symlinked (0o600) sakura-cyberdeck-zentui.json", async () => {
	const sandbox = createTempSandbox("sakura-t3-p16-");
	try {
		// Part A: Corrupt sakura-cyberdeck-zentui.json
		{
			const corruptAgentDir = sandbox.mkdir("agent-corrupt");
			const corruptRaw = "{ invalid json :::\n";
			const corruptPath = writeRawConfig(corruptAgentDir, ZENTUI_CONFIG_NAME, corruptRaw);

			let driver: PiHostDriver | undefined;
			try {
				driver = await createPiHost({
					extensions: ["zentui"],
					agentDir: corruptAgentDir,
					cwd: sandbox.mkdir("work-corrupt"),
					trusted: false,
					env: { ...CLEAR_TERMINAL_ENV },
				});
				await driver.startSession("startup");
				assert.ok(
					driver.notifications.some(
						(n) => n.type === "warning" && /Zentui config is invalid, using defaults/.test(n.message),
					),
					"expected startup warning for corrupt Zentui config",
				);

				const modal = await driver.openCommandModal("zentui");
				const rendered = modal.render(100);
				const plain = rendered.map(stripAnsi).join("\n");
				assert.ok(plain.includes("Tab/Shift+Tab to switch sections"));
				assert.ok(plain.includes("enter/space to change"), `expected lowercase Pi 1.7.0 hint in:\n${plain}`);
				assertLinesWithinWidth(rendered, 100, "P16 Part A modal");
				assertNoNaNInAnsi(rendered, "P16 Part A modal");

				modal.sendKey("\r");
				assert.ok(
					driver.notifications.some(
						(n) =>
							n.type === "error" &&
							/Could not update Zentui settings:.*Refusing to save Zentui config/i.test(n.message),
					),
					"mutating setting with corrupt config must emit refusal error",
				);
				assert.equal(modal.isClosed(), false, "modal must stay open after save refusal");
				assert.ok(stripAnsi(modal.render(100)[3] ?? "").includes("terminal"));
				assert.equal(readFileSync(corruptPath, "utf8"), corruptRaw, "corrupt file must stay byte-for-byte unchanged");
				assert.deepStrictEqual(
					readdirSync(corruptAgentDir).filter((f) => f.endsWith(".tmp")),
					[],
				);

				modal.sendKey("\x1b");
				await modal.settled;
			} finally {
				await driver?.dispose();
			}
			assertPrototypesStock("P16 Part A");
		}

		// Part B: Symlinked sakura-cyberdeck-zentui.json (0o600)
		{
			const linkAgentDir = sandbox.mkdir("agent-link");
			const dotfilesDir = sandbox.mkdir("dotfiles");
			const { linkPath, targetPath } = createSymlinkConfig(
				linkAgentDir,
				ZENTUI_CONFIG_NAME,
				dotfilesDir,
				{ separator: "chevron", colorSources: { starship: "terminal" } },
				0o600,
			);

			let driver: PiHostDriver | undefined;
			try {
				driver = await createPiHost({
					extensions: ["zentui"],
					agentDir: linkAgentDir,
					cwd: sandbox.mkdir("work-link"),
					trusted: false,
					env: { ...CLEAR_TERMINAL_ENV },
				});
				await driver.startSession("startup");
				assert.equal(
					driver.notifications.filter((n) => n.type === "warning" || n.type === "error").length,
					0,
					"symlinked valid config must produce zero startup warnings/errors",
				);

				const modal = await driver.openCommandModal("zentui");
				const rendered = modal.render(100);
				const plain = rendered.map(stripAnsi).join("\n");
				assert.ok(plain.includes("Tab/Shift+Tab to switch sections"));
				assert.ok(plain.includes("enter/space to change"), `expected lowercase Pi 1.7.0 hint in:\n${plain}`);

				modal.sendKey("\r");
				assert.ok(driver.notifications.some((n) => n.type === "info" && n.message === "Starship/footer colors: theme"));
				assert.equal(driver.notifications.filter((n) => n.type === "error").length, 0);

				modal.sendKey("\x1b");
				await modal.settled;

				assert.equal(lstatSync(linkPath).isSymbolicLink(), true, "symlink must be preserved");
				assert.equal(realpathSync(linkPath), realpathSync(targetPath), "symlink target must be preserved");
				assert.equal(statSync(targetPath).mode & 0o777, 0o600, "target file 0o600 mode must be preserved");

				const saved = JSON.parse(readFileSync(targetPath, "utf8")) as Record<string, unknown>;
				assert.equal((saved.colorSources as Record<string, unknown>).starship, "theme");
				assert.equal(saved.separator, "chevron");
				assert.deepStrictEqual(
					readdirSync(linkAgentDir).filter((f) => f.endsWith(".tmp")),
					[],
				);
				assert.deepStrictEqual(
					readdirSync(dotfilesDir).filter((f) => f.endsWith(".tmp")),
					[],
				);

				await driver.shutdownSession("reload");
				await driver.startSession("reload");
				const modal2 = await driver.openCommandModal("zentui");
				assert.ok(stripAnsi(modal2.render(100)[3] ?? "").includes("theme"));
				modal2.sendKey("\x1b");
				await modal2.settled;
			} finally {
				await driver?.dispose();
			}
			assertPrototypesStock("P16 Part B");
		}
	} finally {
		sandbox.cleanup();
	}
	assertPrototypesStock("P16 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P16 must not leak temp sandboxes");
});

test("Pi Container wrapping Header + Editor + UserMessage + ToolCard + Footer identity caching & non-mutation", async () => {
	const sandbox = createTempSandbox("sakura-t3-p17-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const project = createProjectDir(sandbox, {
			packageJson: { name: "container-test", version: "1.2.3" },
		});

		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			animations: { footerPulse: false },
			footerSegments: { time: false, sessionDuration: false, packageVersion: true },
		});

		driver = await createPiHost({
			extensions: ["header", "zentui"],
			agentDir,
			cwd: project.dir,
			gitBranch: "main",
			contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		await driver.waitForCondition(
			() => stripAnsi(driver!.renderFooter(90)[0] ?? "").includes("1.2.3"),
			{ timeoutMs: 4_000, label: "P17 initial footer probes settled" },
		);

		const header = driver.headerComponent!;
		const editor = driver.createEditor({ text: "hello cyberdeck" });
		const userMsg = driver.createUserMessage("Prompt inside Container");
		const toolCard = driver.createToolExecution({
			toolName: "bash",
			useBashToolDefinition: true,
			args: { command: "echo ready" },
			started: true,
			argsComplete: true,
			result: { content: [{ type: "text", text: "ready" }], isError: false },
			isPartial: false,
		});
		const footer = driver.footerComponent!;

		for (const [label, comp] of [
			["header", header],
			["editor", editor],
			["userMessage", userMsg],
			["toolCard", toolCard],
			["footer", footer],
		] as const) {
			assertIdentityCachedRender(comp, 90, `P17-${label}-cache`);
			assertNonMutatingRender(comp, 90, 72, `P17-${label}-freeze`);
		}

		const container = new Container();
		container.addChild(header);
		container.addChild(editor);
		container.addChild(userMsg);
		container.addChild(toolCard);
		container.addChild(footer);

		const frame90 = assertIdentityCachedRender(container, 90, "P17-Container-90");
		const plain90 = stripAnsi(frame90.join("\n"));
		assert.ok(plain90.includes("SAKURA CYBERDECK"));
		assert.ok(plain90.includes("hello cyberdeck"));
		assert.ok(plain90.includes("Prompt inside Container"));
		assert.ok(plain90.includes("BASH"));
		assert.ok(plain90.includes("COMPLETE"));
		assert.ok(plain90.includes("1.2.3"));

		assertLinesWithinWidth(frame90, 90, "P17-Container-90");
		assertNoNaNInAnsi(frame90, "P17-Container-90");
		assertNoBidiOverrides(frame90, "P17-Container-90");
		// Strip only Pi 1.7.0's own Editor fake-cursor APC marker (\x1b_pi:fc\x07 / \x1b_pi:/fc\x07 / \x1b_pi:c\x07)
		assertNoHostileControls(
			frame90.map((l) => l.replaceAll(/\x1b_pi:\/?f?c\x07/g, "")),
			{ allowOsc133: true, label: "P17-Container-90" },
		);

		assertNonMutatingRender(container, 90, 72, "P17-Container-freeze");

		const frame72 = assertIdentityCachedRender(container, 72, "P17-Container-72");
		assert.notStrictEqual(frame72, frame90);
		assertLinesWithinWidth(frame72, 72, "P17-Container-72");

		editor.setText("updated prompt");
		container.invalidate();
		const frameUpdated = container.render(72);
		assert.notStrictEqual(frameUpdated, frame72);
		assert.ok(stripAnsi(frameUpdated.join("\n")).includes("updated prompt"));
		assertIdentityCachedRender(container, 72, "P17-Container-post-update");

		// Incoming frozen readonly string[] from custom ToolDefinition must never throw
		const frozenTool = driver.createToolExecution({
			toolName: "custom_frozen",
			args: { x: 1 },
			started: true,
			argsComplete: true,
			isPartial: false,
			result: { content: [{ type: "text", text: "ok" }], isError: false },
			toolDefinition: {
				renderCall: () => ({
					render: (): readonly string[] => Object.freeze(["frozen call row"]),
					invalidate: (): void => {},
				}),
				renderResult: () => ({
					render: (): readonly string[] => Object.freeze(["frozen result row"]),
					invalidate: (): void => {},
				}),
			},
		});
		const frozen90 = assertIdentityCachedRender(frozenTool, 90, "P17-frozenTool-90");
		assertLinesWithinWidth(frozen90, 90, "P17-frozenTool-90");
		assertLinesWithinWidth(frozenTool.render(72), 72, "P17-frozenTool-72");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P17 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P17 must not leak temp sandboxes");
});

test("ShellCall ToolRenderer inside ToolExecutionComponent card with CRLF diffStats & mouse expand/collapse", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			mode: "tui",
			hasUI: true,
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const multiLineCmd = [
			'if [ -f "package.json" ]; then',
			'  echo "line-2-visible"',
			'  echo "line-3-visible"',
			'  echo "line-4-visible"',
			'  echo "line-5-visible"',
			'  echo "line-6-only-expanded"',
			'  echo "line-7-only-expanded"',
			"fi",
		].join("\n");

		const crlfDiff = [
			"--- a/src/app.ts",
			"+++ b/src/app.ts",
			"@@ -1,4 +1,5 @@",
			" const a = 1;",
			"",
			"-const oldFlag = false;",
			"+const newFlag = true;",
			"+const extraFlag = 2;",
			" export { a };",
		].join("\r\n");

		const outLines = Array.from({ length: 8 }, (_, i) => `out-${i + 1}`).join("\n");

		const tool = driver.createToolExecution({
			toolName: "bash",
			useBashToolDefinition: true,
			args: { command: multiLineCmd, timeout: 30 },
			started: true,
			argsComplete: true,
			expanded: false,
			result: {
				content: [{ type: "text", text: outLines }],
				details: { diff: crlfDiff },
				isError: false,
			},
			isPartial: false,
		});

		// 1. Collapsed render at width 90
		const collapsed = tool.render(90);
		const plainCollapsed = collapsed.map(stripAnsi);
		assert.equal(collapsed[0], "");
		assert.ok(plainCollapsed[1]!.startsWith("╭─") && plainCollapsed[1]!.endsWith("╮"));
		assert.ok(plainCollapsed[1]!.includes("✓ BASH · +2 −1 · COMPLETE"), `top frame: ${plainCollapsed[1]}`);
		assert.ok(plainCollapsed.at(-1)!.startsWith("╰") && plainCollapsed.at(-1)!.endsWith("╯"));
		for (let i = 2; i < plainCollapsed.length - 1; i += 1) {
			assert.ok(
				plainCollapsed[i]!.startsWith("┃ ") && plainCollapsed[i]!.endsWith("│"),
				`body row ${i} must have left/right rails: ${JSON.stringify(plainCollapsed[i])}`,
			);
		}

		const cmdRow = plainCollapsed.findIndex((l) => l.includes("❯"));
		assert.ok(cmdRow >= 2, `expected ❯ shell prompt row, got ${cmdRow}`);
		assert.ok(
			extractAnsiSequences(collapsed[cmdRow]!).length >= 3,
			"expected syntax highlighting ANSI on bash command row",
		);

		const joinedCollapsed = plainCollapsed.join("\n");
		assert.ok(joinedCollapsed.includes("… +3 lines"));
		assert.ok(joinedCollapsed.includes("out-8"));
		assert.equal(joinedCollapsed.includes("line-7-only-expanded"), false);
		assert.equal(joinedCollapsed.includes("(timeout 30s)"), false);

		assertLinesWithinWidth(collapsed, 90, "P18 collapsed");
		assertNoNaNInAnsi(collapsed, "P18 collapsed");
		assertNoBidiOverrides(collapsed, "P18 collapsed");
		for (let i = 0; i < collapsed.length; i += 1) {
			assertSgrBalancedOrReset(collapsed[i]!, `P18-collapsed-${i}`);
		}

		// 2. Negative mouse hit-testing on chrome & rails
		for (const pt of [
			{ x: 10, y: 1 },
			{ x: 10, y: collapsed.length - 1 },
			{ x: 0, y: cmdRow },
			{ x: 1, y: cmdRow },
			{ x: 89, y: cmdRow },
		]) {
			assert.equal(
				tool.handleMouse(
					makeMouseEvent({ type: "click", button: "left", x: pt.x, y: pt.y, width: 90, height: collapsed.length }),
				),
				undefined,
				`chrome click at (${pt.x}, ${pt.y}) must be ignored`,
			);
		}
		assert.strictEqual(tool.render(90), collapsed);

		// 3. Positive click -> EXPAND
		const expandRes = tool.handleMouse(
			makeMouseEvent({ type: "click", button: "left", x: 4, y: cmdRow, width: 90, height: collapsed.length }),
		);
		assert.equal(expandRes?.handled, true);
		const expanded = tool.render(90);
		const plainExpanded = expanded.map(stripAnsi).join("\n");
		assert.ok(expanded.length > collapsed.length);
		assert.ok(plainExpanded.includes("line-6-only-expanded"));
		assert.ok(plainExpanded.includes("line-7-only-expanded"));
		assert.ok(plainExpanded.includes("(timeout 30s)"));
		assert.ok(plainExpanded.includes("out-1") && plainExpanded.includes("out-8"));
		assert.equal(plainExpanded.includes("… +3 lines"), false);
		assert.ok(plainExpanded.includes("✓ BASH · +2 −1 · COMPLETE"));
		assertLinesWithinWidth(expanded, 90, "P18 expanded");
		assertNoNaNInAnsi(expanded, "P18 expanded");

		// 4. Positive click -> COLLAPSE
		const collapseRes = tool.handleMouse(
			makeMouseEvent({ type: "click", button: "left", x: 4, y: cmdRow, width: 90, height: expanded.length }),
		);
		assert.equal(collapseRes?.handled, true);
		const recollapsed = tool.render(90);
		assert.equal(recollapsed.length, collapsed.length);
		const plainRecollapsed = recollapsed.map(stripAnsi).join("\n");
		assert.ok(plainRecollapsed.includes("… +3 lines"));
		assert.equal(plainRecollapsed.includes("line-7-only-expanded"), false);

		// 5. Live /zentui messages disable & enable integration
		await driver.runCommand("zentui", "messages disable");
		assertPrototypesStock("P18 messages disable");
		tool.invalidate();
		const stock = tool.render(90).map(stripAnsi).join("\n");
		assert.equal(stock.includes("╭─"), false);
		assert.equal(stock.includes("❯ "), false);

		await driver.runCommand("zentui", "messages enable");
		tool.invalidate();
		const restored = tool.render(90).map(stripAnsi).join("\n");
		assert.ok(restored.includes("╭─ ✓ BASH · +2 −1 · COMPLETE"));
		assert.ok(restored.includes("❯ "));
	} finally {
		await driver?.dispose();
	}
	assertPrototypesStock("P18 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P18 must not leak temp sandboxes");
});

test("bare git repo + Cargo.toml workspace manifest + python fallback shim via custom footerFormat", async () => {
	const sandbox = createTempSandbox("sakura-t3-p19-");
	let driver: PiHostDriver | undefined;
	try {
		const realGit = resolveRealGitPath();
		const agentDir = sandbox.mkdir("agent");
		const probeLog = sandbox.path("p19-probes.log");

		const bareRepo = createGitRepo(sandbox, {
			dir: "bare-workspace.git",
			bare: true,
			branch: "main",
			initialCommit: true,
		});
		createProjectDir(sandbox, {
			dir: "bare-workspace.git",
			cargoToml: { name: "cyber-crate", workspaceVersion: "2.4.6" },
			files: { "requirements.txt": "pytest==8.0.0\n" },
		});

		const shim = createToolShimBin(sandbox, {
			git: `printf 'git %s\\n' "$*" >> ${shQuote(probeLog)}\nexec ${shQuote(realGit)} "$@"`,
			python: `printf 'python %s\\n' "$*" >> ${shQuote(probeLog)}\nprintf 'Python 3.13.2\\n'`,
		});

		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			footerFormat: "$git_branch $git_status $package $runtime",
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: bareRepo.cwd,
			gitBranch: "main",
			env: { ...CLEAR_TERMINAL_ENV, PATH: shim.binDir },
			mode: "tui",
			hasUI: true,
		});
		await driver.startSession("startup");

		await driver.waitForCondition(
			() => {
				const log = existsSync(probeLog) ? readFileSync(probeLog, "utf8") : "";
				const line = stripAnsi(driver!.renderFooter(140)[0] ?? "");
				return log.includes("git ") && log.includes("python ") && line.includes("2.4.6") && line.includes("3.13.2");
			},
			{ timeoutMs: 5_000, label: "P19 bare repo + Cargo workspace + python fallback probes" },
		);

		const footerLines = driver.renderFooter(140);
		const plain = stripAnsi(footerLines[0] ?? "");
		assert.ok(plain.includes("main"), `expected branch main: ${plain}`);
		assert.ok(plain.includes("is ") && plain.includes("2.4.6"), `expected Cargo workspace 2.4.6: ${plain}`);
		assert.ok(plain.includes("v3.13.2"), `expected python fallback v3.13.2: ${plain}`);
		assert.equal(plain.includes("[git n/a]"), false, `bare git repo must NOT emit spurious [git n/a]: ${plain}`);

		const logContent = readFileSync(probeLog, "utf8");
		assert.ok(
			logContent.includes("rev-parse --is-inside-work-tree") || logContent.includes("status --porcelain=2"),
			`expected git bare-repo probe in log:\n${logContent}`,
		);
		assert.ok(logContent.includes("python --version"), `expected python --version fallback in log:\n${logContent}`);

		driver.emitBranchChange(null);
		const plainNoBranch = stripAnsi(driver.renderFooter(140)[0] ?? "");
		assert.ok(plainNoBranch.includes("2.4.6") && plainNoBranch.includes("v3.13.2"));
		assert.equal(plainNoBranch.includes("[git n/a]"), false);
		assert.equal(
			/^\s{2,}/.test(plainNoBranch),
			false,
			`expected no orphan leading spaces when git branch/status empty: ${JSON.stringify(plainNoBranch)}`,
		);

		assertLinesWithinWidth(footerLines, 140, "P19 footer");
		assertNoNaNInAnsi(footerLines, "P19 footer");
		assertNoBidiOverrides(footerLines, "P19 footer");
		assertSgrBalancedOrReset(footerLines[0]!, "P19 footer");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P19 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P19 must not leak temp sandboxes");
});

test("multi-cycle session transitions (startup -> new -> resume -> fork -> reload -> quit) with all 5 extensions", async (t: TestContext) => {
	const clock = useFakeClock(t);
	const sandbox = createTempSandbox("sakura-t3-p20-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("work");

		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			animations: { footerPulse: true },
			footerSegments: { time: true, sessionDuration: true },
		});
		writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });

		driver = await createPiHost({
			extensions: "all",
			agentDir,
			cwd,
			mode: "tui",
			hasUI: true,
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});

		const assertZeroTimerActivity = (label: string, ms = 3_000): void => {
			const r0 = driver!.tui.requestRenderCount;
			const m0 = driver!.workingMessageCalls.length;
			const i0 = driver!.workingIndicatorCalls.length;
			const w0 = driver!.widgetCalls.length;
			clock.step(ms, 100);
			assert.equal(driver!.tui.requestRenderCount, r0, `${label}: leaked render timer`);
			assert.equal(driver!.workingMessageCalls.length, m0, `${label}: leaked shimmer message timer`);
			assert.equal(driver!.workingIndicatorCalls.length, i0, `${label}: leaked shimmer indicator timer`);
			assert.equal(driver!.widgetCalls.length, w0, `${label}: leaked widget timer`);
		};

		// Cycle 1: startup -> active multi-timer run -> mid-run shutdown("new")
		await driver.startSession("startup");
		assert.equal(driver.renderHeader(80).length, 14);
		assert.ok(driver.footerComponent !== undefined);
		assert.ok(driver.editorFactory !== undefined);
		assert.ok(driver.hiddenThinkingLabel !== undefined);
		assert.equal(isPrototypesStock().ok, false);

		driver.setIdle(false);
		await driver.emit("agent_start");
		clock.step(500, 50);
		assert.ok(driver.workingMessage !== undefined);
		assert.ok(driver.workingIndicator !== undefined);
		assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);

		await driver.shutdownSession("new");
		assert.equal(driver.workingMessage, undefined, "Cycle 1: shimmer must call restoreUi() on shutdown(new)");
		assert.equal(driver.workingIndicator, undefined, "Cycle 1: shimmer must clear workingIndicator on shutdown(new)");
		assert.equal(driver.headerComponent, undefined, "Cycle 1: header must dispose on shutdown(new)");
		assert.equal(driver.getWidgetKeys().length, 0);
		assert.equal(driver.footerComponent, undefined);
		assert.equal(driver.editorFactory, undefined);
		assert.equal(driver.hiddenThinkingLabel, undefined);
		assertPrototypesStock("P20 after shutdown(new)");
		assertZeroTimerActivity("P20 after shutdown(new)");

		// Cycle 2: start("new") -> foreign header takeover -> shutdown("resume")
		await driver.startSession("new");
		assert.ok(driver.headerComponent !== undefined);
		assert.ok(driver.footerComponent !== undefined);
		assert.ok(driver.editorFactory !== undefined);
		assert.equal(isPrototypesStock().ok, false);

		let foreignDisposed = false;
		const foreignHeaderFactory = () => ({
			render: (): string[] => ["FOREIGN HEADER"],
			invalidate: (): void => {},
			dispose: (): void => {
				foreignDisposed = true;
			},
		});
		type HeaderFactoryArg = Parameters<typeof driver.ctx.ui.setHeader>[0];
		driver.ctx.ui.setHeader(foreignHeaderFactory as unknown as HeaderFactoryArg);

		await driver.shutdownSession("resume");
		assert.strictEqual(
			driver.headerFactory,
			foreignHeaderFactory,
			"Cycle 2: header ownership-tracked dispose MUST NOT clobber foreign header",
		);
		assert.ok(driver.headerComponent !== undefined);
		assert.equal(foreignDisposed, false);
		assert.equal(driver.renderHeader(40)[0], "FOREIGN HEADER");
		assert.equal(driver.footerComponent, undefined);
		assert.equal(driver.editorFactory, undefined);
		assertPrototypesStock("P20 after shutdown(resume)");
		assertZeroTimerActivity("P20 after shutdown(resume)");

		// Cycle 3: start("resume") -> active run + tool -> shutdown("fork")
		await driver.startSession("resume");
		assert.equal(driver.renderHeader(80).length, 14);
		assert.equal(foreignDisposed, true);
		assert.ok(driver.footerComponent !== undefined);
		assert.ok(driver.editorFactory !== undefined);

		await driver.emit("agent_start");
		await driver.emit("tool_execution_start", { toolCallId: "p20-t1", toolName: "bash", args: {} });
		clock.step(360, 90);
		assert.ok(driver.workingMessage !== undefined);
		assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);

		await driver.shutdownSession("fork");
		assert.equal(driver.workingMessage, undefined);
		assert.equal(driver.workingIndicator, undefined);
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
		assert.equal(driver.headerComponent, undefined);
		assert.equal(driver.footerComponent, undefined);
		assert.equal(driver.editorFactory, undefined);
		assert.equal(driver.hiddenThinkingLabel, undefined);
		assertPrototypesStock("P20 after shutdown(fork)");
		assertZeroTimerActivity("P20 after shutdown(fork)");

		// Cycle 4: start("fork") -> disable features & matrix on disk -> shutdown("reload") -> start("reload")
		await driver.startSession("fork");
		assert.ok(driver.headerComponent !== undefined);
		assert.ok(driver.footerComponent !== undefined);
		assert.ok(driver.editorFactory !== undefined);
		assert.equal(isPrototypesStock().ok, false);

		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			features: { editor: false, statusLine: false, messageStyle: false },
			footerSegments: { time: false, sessionDuration: false },
			animations: { footerPulse: false },
		});
		writeMatrixConfig(agentDir, { enabled: false, fps: 10, density: 0.65, height: 4 });

		await driver.shutdownSession("reload");
		assertPrototypesStock("P20 after shutdown(reload)");

		await driver.startSession("reload");
		assert.equal(driver.footerComponent, undefined);
		assert.equal(driver.editorFactory, undefined);
		assert.equal(driver.hiddenThinkingLabel, undefined);
		assertPrototypesStock("P20 start(reload) disabled");
		assert.equal(driver.renderHeader(80).length, 14);

		await driver.emit("agent_start");
		clock.step(270, 90);
		assert.ok(driver.workingMessage !== undefined);
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);

		// Cycle 5: Direct start("reload") WITHOUT prior shutdown disabling active features + double shutdown("quit")
		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			features: { editor: true, statusLine: true, messageStyle: true },
			animations: { footerPulse: true },
			footerSegments: { time: true, sessionDuration: true },
		});
		writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
		await driver.shutdownSession("reload");
		await driver.startSession("reload");
		await driver.emit("agent_start");
		clock.step(270, 90);
		assert.ok(driver.footerComponent !== undefined);
		assert.ok(driver.editorFactory !== undefined);
		assert.ok(driver.workingMessage !== undefined);
		assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);

		writeZentuiConfig(agentDir, {
			projectRefreshIntervalMs: 0,
			features: { editor: false, statusLine: false, messageStyle: false },
			footerSegments: { time: false, sessionDuration: false },
			animations: { footerPulse: false },
		});
		writeMatrixConfig(agentDir, { enabled: false, fps: 10, density: 0.65, height: 4 });

		await driver.startSession("reload");
		assert.equal(driver.footerComponent, undefined, "direct start(reload) must uninstall disabled footer");
		assert.equal(driver.editorFactory, undefined, "direct start(reload) must uninstall disabled editor");
		assert.equal(driver.hiddenThinkingLabel, undefined);
		assertPrototypesStock("P20 direct start(reload) feature disable");
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
		assertZeroTimerActivity("P20 after direct start(reload) reset");

		await driver.shutdownSession("quit");
		await driver.shutdownSession("quit");
		assert.equal(driver.headerComponent, undefined);
		assert.equal(driver.workingMessage, undefined);
		assert.equal(driver.workingIndicator, undefined);
		assert.equal(driver.getWidgetKeys().length, 0);
		assertPrototypesStock("P20 after double shutdown(quit)");
		assertZeroTimerActivity("P20 after double shutdown(quit)", 5_000);
	} finally {
		clock.restore();
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("P20 teardown");
	assert.equal(getActiveSandboxCount(), 0, "P20 must not leak temp sandboxes");
});
