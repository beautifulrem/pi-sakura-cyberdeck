// Real-world Pi 1.7.0 coding session workflows (W1-W5).
// Strictly black-box: imports only node:*, @earendil-works/pi-coding-agent, and ./helpers/*.ts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { createEditToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	assertIdentityCachedRender,
	assertLinesWithinWidth,
	assertNoBidiOverrides,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertSgrBalancedOrReset,
	assertTruecolorOnly,
	assertZeroAnsi,
	makeMouseEvent,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	REPO_ROOT,
	ZENTUI_CONFIG_NAME,
	createGitRepo,
	createProjectDir,
	createTempSandbox,
	createToolShimBin,
	getActiveSandboxCount,
	readZentuiConfig,
	runNodeWithHost,
	writeMatrixConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	assertPrototypesStock,
	createNoColorTheme,
	createPiHost,
	loadPackTheme,
	useFakeClock,
} from "./helpers/pi-harness.ts";
import type { ModalHandle, PiHostDriver } from "./helpers/pi-harness.ts";

function resolveRealGitPath(): string {
	const res = spawnSync("which", ["git"], { encoding: "utf8" });
	const found = (res.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
	assert.ok(found && found.startsWith("/"), `Expected real git binary on PATH, got ${JSON.stringify(found)}`);
	return found;
}

function shQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function clickModalRow(modal: ModalHandle, x: number, y: number, width: number, height: number): void {
	modal.sendMouse({ type: "press", button: "left", x, y, width, height });
	modal.sendMouse({ type: "click", button: "left", x, y, width, height });
}

test("full streaming coding session across all 5 extensions with git/package probes, thinking-trail, bash+edit cards, bash editor mode, and clean agent_settled", async (t: TestContext) => {
	const sandbox = createTempSandbox("sakura-w1-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const repo = createGitRepo(sandbox, {
			dir: "app",
			branch: "feat/sakura-session",
			initialFiles: {
				"package.json": `${JSON.stringify({ name: "sakura-demo", version: "2.4.1" }, null, 2)}\n`,
				"src/app.ts": "export const value = 1;\nexport const keep = true;\n",
			},
			modified: { "src/app.ts": "export const value = 2;\nexport const extra = 3;\nexport const keep = true;\n" },
			staged: { "src/staged.ts": "export const staged = true;\n" },
			untracked: { "notes.md": "scratch\n" },
		});

		writeZentuiConfig(agentDir, {
			footerSegments: { packageVersion: true, gitMetrics: true },
		});

		const packTheme = loadPackTheme("truecolor");
		driver = await createPiHost({
			extensions: "all",
			agentDir,
			cwd: repo.cwd,
			theme: packTheme,
			model: { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000 },
			thinkingLevel: "high",
			contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 6 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});

		// Stage 1: Session startup & real async project probes (REAL CLOCK ONLY)
		await driver.startSession("startup");
		await driver.runCommand("zentui", "pulse enable");
		await driver.runCommand("sakura-matrix", "on");

		const headerLines = driver.renderHeader(100);
		assert.equal(headerLines.length, 14);
		assert.ok(stripAnsi(headerLines.join("\n")).includes("SAKURA CYBERDECK"));
		assertLinesWithinWidth(headerLines, 100, "W1 header");
		assertTruecolorOnly(headerLines, "W1 header");
		assertNoNaNInAnsi(headerLines, "W1 header");
		for (const line of headerLines) assertSgrBalancedOrReset(line, "W1 header");
		assertIdentityCachedRender(driver.headerComponent!, 100, "W1 header cache");

		assert.ok(driver.hiddenThinkingLabel && stripAnsi(driver.hiddenThinkingLabel).includes("✦ Thought"));

		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(140)[0] ?? "");
				return plain.includes("feat/sakura-session") && plain.includes("[!+?]") && plain.includes("2.4.1");
			},
			{ timeoutMs: 4_000, label: "W1 initial git+package probes" },
		);

		const initialFooter = driver.renderFooter(140);
		assert.equal(initialFooter.length, 1);
		assertLinesWithinWidth(initialFooter, 140, "W1 initial footer");
		assertTruecolorOnly(initialFooter, "W1 initial footer");
		assertNoNaNInAnsi(initialFooter, "W1 initial footer");
		assertNoBidiOverrides(initialFooter, "W1 initial footer");
		assertNoHostileControls(initialFooter, { label: "W1 initial footer" });
		assertSgrBalancedOrReset(initialFooter[0]!, "W1 initial footer");
		const plainInitialFooter = stripAnsi(initialFooter[0]!);
		assert.ok(plainInitialFooter.includes("6%/200k"));
		assert.match(
			plainInitialFooter,
			/\+\d+\s+−\d+/,
			`W1 initial footer must include real gitMetrics (+added −deleted), got: ${plainInitialFooter}`,
		);
		assertIdentityCachedRender(driver.footerComponent!, 140, "W1 idle footer cache");

		const userMsg = driver.createUserMessage("Refactor src/app.ts and run tests", { messageId: "w1-u1" });
		const userLines = userMsg.render(80);
		assert.match(stripAnsi(userLines[0] ?? ""), /^─{80}$/);
		assert.match(stripAnsi(userLines.at(-1) ?? ""), /^─{80}$/);
		const userBody = userLines.find((l) => stripAnsi(l).includes("Refactor src/app.ts"));
		assert.ok(userBody && stripAnsi(userBody).startsWith("│ "), `expected user rail, got ${JSON.stringify(userBody)}`);
		assertNoHostileControls(userLines, { allowOsc133: true, label: "W1 userMsg" });
		assertLinesWithinWidth(userLines, 80, "W1 userMsg");
		assertTruecolorOnly([userLines[0]!, userLines.at(-1)!], "W1 userMsg sakura borders");
		assert.ok(userBody.includes("\x1b[38;2;242;167;198m"), "W1 userMsg rail must use sakura truecolor");
		assertIdentityCachedRender(userMsg, 80, "W1 userMsg cache");

		// Stage 2: Streaming <thinking> + reply + live context + shimmer + matrix + footerPulse (FAKE CLOCK)
		const clock = useFakeClock(t);
		try {
			await driver.emit("agent_start");
			await driver.emit("turn_start", { turnIndex: 0, timestamp: clock.now() });
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });

			assert.deepStrictEqual(driver.workingIndicator?.frames, []);
			assert.match(stripAnsi(driver.workingMessage ?? ""), /HIGH.*↑|↑.*HIGH/);

			const mLines = driver.renderWidget("sakura-matrix-engine", 100);
			assert.equal(mLines.length, 4);
			assertLinesWithinWidth(mLines, 100, "W1 matrix");
			assertTruecolorOnly(mLines, "W1 matrix");
			assertNoNaNInAnsi(mLines, "W1 matrix");
			for (const l of mLines) assertSgrBalancedOrReset(l, "W1 matrix");

			const streamUsage = { input: 24_000, output: 1, cacheRead: 16_000, cacheWrite: 0, totalTokens: 40_001 };
			await driver.emit("message_update", {
				message: { role: "assistant", usage: streamUsage },
				assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
			});
			await driver.emit("message_update", {
				message: { role: "assistant", usage: streamUsage },
				assistantMessageEvent: {
					type: "thinking_delta",
					contentIndex: 0,
					delta: "Inspect current module.\n\nPlan minimal diff.",
				},
			});
			await driver.emit("message_update", {
				message: { role: "assistant", usage: streamUsage },
				assistantMessageEvent: { type: "text_start", contentIndex: 1 },
			});
			await driver.emit("message_update", {
				message: { role: "assistant", usage: streamUsage },
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 1,
					delta: "<thinking>\nStep A\n```md\n</thinking>\n```\nStep B\n</thinking>\nApplying the refactor now.",
				},
			});

			const rendersBeforePulse = driver.tui.requestRenderCount;
			clock.step(600, 90);

			assert.ok(
				stripAnsi(driver.renderFooter(140)[0] ?? "").includes("20%/200k"),
				"live-context must update footer from 6% to 20%/200k",
			);
			const streamingShimmer = stripAnsi(driver.workingMessage ?? "");
			assert.ok(streamingShimmer.includes("↓") && streamingShimmer.includes("~") && streamingShimmer.includes("HIGH"));
			assertNoNaNInAnsi(driver.workingMessage ?? "", "W1 shimmer");
			assertSgrBalancedOrReset(driver.workingMessage ?? "", "W1 shimmer");
			assert.ok(driver.tui.requestRenderCount > rendersBeforePulse);

			// Thought trail with inner fenced </thinking>
			const inlineReply =
				"<thinking>\r\nInspect src/app.ts\r\n```xml\r\n</thinking>\r\n```\r\n\r\nPrepare edit\r\n</thinking>\r\nHere is the refactored code.";
			const transformed = driver.applyMarkdownTransformers(inlineReply, {
				messageType: "assistant",
				availableWidth: 80,
				isStreaming: false,
			});
			const plainTransformed = stripAnsi(transformed);
			assert.ok(plainTransformed.includes("✦ Thought trail"));
			assert.ok(plainTransformed.includes("Inspect src/app.ts"));
			assert.ok(plainTransformed.includes("Prepare edit"));
			assert.ok(plainTransformed.includes("Here is the refactored code."));
			const afterPrepareIdx = plainTransformed.indexOf("Prepare edit");
			assert.equal(plainTransformed.slice(afterPrepareIdx).includes("</thinking>"), false);

			const assistantMsg = driver.createAssistantMessage({
				thinking: "First reasoning step\n\nSecond reasoning step",
				text: "Done.",
			});
			const assistantLines = assistantMsg.render(80);
			assert.ok(stripAnsi(assistantLines.join("\n")).includes("✦ Thought trail · 2 steps"));
			assertLinesWithinWidth(assistantLines, 80, "W1 assistantMsg");
			assertNoNaNInAnsi(assistantLines, "W1 assistantMsg");

			// Stage 3: bash & edit ToolExecutionComponents + click-to-expand
			const turn1Usage = {
				input: 24_000,
				output: 320,
				cacheRead: 16_000,
				cacheWrite: 0,
				totalTokens: 40_320,
				cost: { input: 0.03, output: 0.02, cacheRead: 0.005, cacheWrite: 0, total: 0.055 },
			};
			await driver.emit("message_end", {
				message: { role: "assistant", stopReason: "toolUse", usage: turn1Usage, content: [{ type: "text", text: "Applying." }] },
			});
			driver.addSessionEntry({
				type: "message",
				id: "m1",
				message: { role: "assistant", usage: turn1Usage },
			});

			await driver.emit("tool_execution_start", {
				toolCallId: "tc-bash",
				toolName: "bash",
				args: { command: "npm test" },
			});
			clock.step(270, 90);
			assert.ok(driver.workingMessage !== undefined);
			assert.ok(stripAnsi(driver.renderFooter(140)[0] ?? "").includes("6%/200k"));

			const bashCmd = Array.from({ length: 8 }, (_, i) => `echo "step_${i + 1}"`).join("\n");
			const bashOut = Array.from({ length: 12 }, (_, i) => `out_${i + 1}`).join("\n");
			const bashCard = driver.createToolExecution({
				toolName: "bash",
				useBashToolDefinition: true,
				args: { command: bashCmd, timeout: 60 },
				started: true,
				argsComplete: true,
				expanded: false,
				isPartial: false,
				result: { content: [{ type: "text", text: bashOut }], isError: false },
			});

			const collapsed = bashCard.render(80);
			const plainCollapsed = collapsed.map(stripAnsi);
			assert.ok(plainCollapsed[1]!.includes("✓ BASH · COMPLETE"));
			assert.ok(plainCollapsed.join("\n").includes("❯"));
			assert.ok(plainCollapsed.join("\n").includes("… +3 lines"));
			assertLinesWithinWidth(collapsed, 80, "W1 bashCard collapsed");
			assertNoNaNInAnsi(collapsed, "W1 bashCard collapsed");
			for (const l of collapsed) assertSgrBalancedOrReset(l, "W1 bashCard collapsed");

			const cmdRow = plainCollapsed.findIndex((l) => l.includes("❯"));
			assert.ok(cmdRow >= 2);
			for (const pt of [
				{ x: 10, y: 1 },
				{ x: 0, y: cmdRow },
				{ x: 79, y: cmdRow },
				{ x: 10, y: collapsed.length - 1 },
			]) {
				assert.equal(
					bashCard.handleMouse(
						makeMouseEvent({ type: "click", button: "left", x: pt.x, y: pt.y, width: 80, height: collapsed.length }),
					),
					undefined,
				);
			}

			const expandRes = bashCard.handleMouse(
				makeMouseEvent({ type: "click", button: "left", x: 5, y: cmdRow, width: 80, height: collapsed.length }),
			);
			assert.equal(expandRes?.handled, true);
			const expanded = bashCard.render(80);
			const plainExpanded = expanded.map(stripAnsi).join("\n");
			assert.ok(expanded.length > collapsed.length);
			assert.ok(plainExpanded.includes("step_8"));
			assert.ok(plainExpanded.includes("(timeout 60s)"));
			assert.ok(plainExpanded.includes("out_1"));
			assert.equal(plainExpanded.includes("… +3 lines"), false);

			const collapseRes = bashCard.handleMouse(
				makeMouseEvent({ type: "click", button: "left", x: 5, y: cmdRow, width: 80, height: expanded.length }),
			);
			assert.equal(collapseRes?.handled, true);
			assert.equal(bashCard.render(80).length, collapsed.length);

			const editCard = driver.createToolExecution({
				toolName: "edit",
				toolDefinition: createEditToolDefinition(driver.cwd),
				args: { path: "src/app.ts", oldText: "old", newText: "new1\nnew2" },
				started: true,
				argsComplete: true,
				isPartial: false,
				result: {
					content: [{ type: "text", text: "Updated src/app.ts" }],
					details: { diff: "@@ -1,3 +1,4 @@\r\n keep\r\n-old\r\n+new1\r\n+new2\r\n end\r\n" },
					isError: false,
				},
			});
			const editLines = editCard.render(80);
			assert.ok(stripAnsi(editLines[1] ?? "").includes("✓ EDIT · +2 −1 · COMPLETE"));
			assertLinesWithinWidth(editLines, 80, "W1 editCard");
			assertTruecolorOnly([editLines[1]!, editLines.at(-1)!], "W1 editCard sakura frame");
			assert.ok(editLines.some((l) => l.includes("┃") && l.includes("\x1b[38;2;174;229;197m")));
			assertNoNaNInAnsi(editLines, "W1 editCard");
			for (const l of editLines) assertSgrBalancedOrReset(l, "W1 editCard");
			const editClick = editCard.handleMouse(
				makeMouseEvent({ type: "click", button: "left", x: 5, y: 2, width: 80, height: editLines.length }),
			);
			assert.equal(editClick?.handled, true);

			await driver.emit("tool_execution_end", {
				toolCallId: "tc-bash",
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
			await driver.emit("turn_start", { turnIndex: 1, timestamp: clock.now() });
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_end", {
				message: { role: "assistant", stopReason: "stop", usage: { input: 24_500, output: 180 }, content: [{ type: "text", text: "Done." }] },
			});

			// Stage 4: Editor bash mode switch (!git status) & back
			const editor = driver.createEditor({ text: "summarize changes" });
			const normalLines = editor.render(80);
			assertLinesWithinWidth(normalLines, 80, "W1 editor normal");
			assertTruecolorOnly(normalLines, "W1 editor normal");
			assertIdentityCachedRender(editor, 80, "W1 editor normal cache");
			const plainMeta = stripAnsi(normalLines.at(-2) ?? "");
			assert.ok(plainMeta.includes("claude-sonnet-4-6") && plainMeta.includes("high"));

			editor.setText("!git status");
			const bashLines = editor.render(80);
			assert.notEqual(bashLines[0], normalLines[0]);
			assert.ok(bashLines[0]!.includes(packTheme.getFgAnsi("bashMode")));
			assertLinesWithinWidth(bashLines, 80, "W1 editor bash");
			assertNoNaNInAnsi(bashLines, "W1 editor bash");
			for (const l of bashLines) assertSgrBalancedOrReset(l, "W1 editor bash");

			editor.setText("ready for next task");
			const restoredLines = editor.render(80);
			assert.equal(restoredLines[0], normalLines[0]);

			// Stage 5: Completion at agent_settled & clean teardown
			clock.step(1_200, 90);
			await driver.emit("agent_end", {
				messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] }],
			});
			await driver.emit("agent_settled", { aborted: false });

			const completionNotices = driver.notifications.filter((n) =>
				/^✻ [A-Z][a-z]+ for \d+(?:m \d+)?s$/.test(stripAnsi(n.message)),
			);
			assert.equal(completionNotices.length, 1);
			assert.equal(driver.workingMessage, undefined);
			assert.equal(driver.workingIndicator, undefined);
			assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);

			const settledRenders = driver.tui.requestRenderCount;
			clock.step(1_000, 250);
			assert.equal(driver.tui.requestRenderCount, settledRenders);
			const settledFooter = assertIdentityCachedRender(driver.footerComponent!, 140, "W1 settled footer cache");
			assert.ok(stripAnsi(settledFooter[0] ?? "").includes("$0.055"));
		} finally {
			clock.restore();
		}

		await driver.shutdownSession("quit");
		assertPrototypesStock("W1 post-shutdown");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("W1 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W1 must not leak temp sandboxes");
});

test("interactive /zentui CLI + 5-tab SettingsModal (Tab/Shift+Tab + mouse), deferred editor toggle, atomic custom --agent-dir persistence, and reload restoration", async () => {
	const sandbox = createTempSandbox("sakura-w2-");
	let driver: PiHostDriver | undefined;
	try {
		const customAgentDir = sandbox.path("profiles", "nested", "custom-agent");
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: customAgentDir,
			cwd: sandbox.mkdir("work"),
			extensionStatuses: { "ci-status": "build green" },
			gitBranch: "main",
			contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		// Stage 1: /zentui CLI commands & completions
		const trailComp = await driver.getCompletions("zentui", "thinking");
		assert.ok(
			trailComp !== null &&
				trailComp.some((c) => c.value === "thinking-trail disable") &&
				trailComp.some((c) => c.value === "thinking-trail enable"),
			`expected thinking-trail completions, got ${JSON.stringify(trailComp)}`,
		);

		await driver.runCommand("zentui", 'format "$cwd ($git_branch)$fill$context $cost"');
		assert.equal(driver.notifications.at(-1)?.message, "Footer format: $cwd ($git_branch)$fill$context $cost");
		const fmtFooter = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.ok(
			fmtFooter.includes("main") &&
				fmtFooter.includes("25%/200k") &&
				fmtFooter.includes("$0.000") &&
				!fmtFooter.includes("↑0 ↓0"),
			`unexpected custom footer: ${fmtFooter}`,
		);
		assert.equal(existsSync(join(customAgentDir, ZENTUI_CONFIG_NAME)), true);
		assert.deepStrictEqual(
			readdirSync(customAgentDir).filter((f) => f.endsWith(".tmp")),
			[],
		);

		await driver.runCommand("zentui", "format clear");
		assert.equal(driver.notifications.at(-1)?.message, "Footer format cleared (using default layout)");

		await driver.runCommand("zentui", "thinking-trail disable");
		assert.equal(driver.notifications.at(-1)?.message, "Thought trail: disabled");
		assert.equal(
			driver.applyMarkdownTransformers("step one", { messageType: "assistant-thinking", availableWidth: 80 }),
			"step one",
		);

		await driver.runCommand("zentui", "thinking-trail enable");
		assert.equal(driver.notifications.at(-1)?.message, "Thought trail: enabled");
		assert.ok(
			stripAnsi(
				driver.applyMarkdownTransformers("step one", { messageType: "assistant-thinking", availableWidth: 80 }),
			).includes("✦ Thought trail"),
		);

		await driver.runCommand("zentui", "fixed-editor on");
		assert.equal(driver.notifications.at(-1)?.type, "warning");
		assert.ok(driver.notifications.at(-1)?.message.includes("fixed-editor was removed"));

		await driver.runCommand("zentui", "bogus arg");
		assert.equal(driver.notifications.at(-1)?.type, "warning");
		assert.ok(driver.notifications.at(-1)?.message.includes("Usage: /zentui"));
		assert.ok(driver.notifications.at(-1)?.message.includes("thinking-trail"));

		// Stage 2: Interactive 5-tab SettingsModal (Tab/Shift+Tab + mouse)
		const modal = await driver.openCommandModal("zentui");
		const lines0 = modal.render(90);
		assertLinesWithinWidth(lines0, 90, "W2 modal initial");
		assertNoNaNInAnsi(lines0, "W2 modal initial");
		for (const l of lines0) assertSgrBalancedOrReset(l, "W2 modal initial");

		const tabRow = stripAnsi(lines0[1] ?? "");
		assert.ok(tabRow.includes("Coloring / Features / Layout / Built-in segments / Extension segments"));
		const hint0 = stripAnsi(lines0[lines0.length - 2] ?? "");
		assert.ok(
			hint0.includes("enter/space to change"),
			`expected lowercase Pi 1.7.0 hint 'enter/space to change', got: ${hint0}`,
		);
		assert.ok(hint0.includes("Tab/Shift+Tab to switch sections"));

		const expectedTabMarkers = [
			"Editor",
			"Context style",
			"Current directory",
			"ci-status placement",
			"Starship/footer colors",
		];
		for (const marker of expectedTabMarkers) {
			modal.sendKey("\t");
			const tLines = modal.render(90);
			const plain = tLines.map(stripAnsi).join("\n");
			assert.ok(plain.includes(marker), `Tab cycle expected ${JSON.stringify(marker)} in:\n${plain}`);
			assert.ok(plain.includes("Tab/Shift+Tab to switch sections"));
		}

		modal.sendKey("\x1b[Z"); // Shift+Tab -> wraps back to Extension segments
		assert.ok(modal.render(90).map(stripAnsi).join("\n").includes("ci-status placement"));

		const rowOf = (lines: readonly string[], label: string): number => {
			const idx = lines.findIndex((l) => stripAnsi(l).includes(label));
			assert.ok(idx >= 3, `Expected row matching ${JSON.stringify(label)}, got ${idx}`);
			return idx;
		};

		// Mouse tab click -> Features
		const featTabRes = modal.sendMouse({
			type: "click",
			button: "left",
			x: tabRow.indexOf("Features") + 1,
			y: 1,
			width: 90,
			height: lines0.length,
		});
		assert.equal(featTabRes?.handled, true);
		const featLines = modal.render(90);

		const notesBeforeTrailClick = driver.notifications.length;
		clickModalRow(modal, 10, rowOf(featLines, "Thought trail"), 90, featLines.length);
		assert.ok(driver.notifications.slice(notesBeforeTrailClick).some((n) => n.message === "Thought trail: disabled"));
		const notesBeforeCopyClick = driver.notifications.length;
		clickModalRow(modal, 10, rowOf(featLines, "Copy-friendly mode"), 90, featLines.length);
		assert.ok(driver.notifications.slice(notesBeforeCopyClick).some((n) => n.message === "Copy-friendly mode: enabled"));
		const notesBeforePulseClick = driver.notifications.length;
		clickModalRow(modal, 10, rowOf(featLines, "Footer pulse animation"), 90, featLines.length);
		assert.ok(
			driver.notifications.slice(notesBeforePulseClick).some((n) => n.message === "Footer pulse animation: enabled"),
		);

		// Mouse tab click -> Layout
		modal.sendMouse({
			type: "click",
			button: "left",
			x: tabRow.indexOf("Layout") + 1,
			y: 1,
			width: 90,
			height: featLines.length,
		});
		const layoutLines = modal.render(90);
		const notesBeforeContextClick = driver.notifications.length;
		clickModalRow(modal, 10, rowOf(layoutLines, "Context style"), 90, layoutLines.length);
		assert.ok(driver.notifications.slice(notesBeforeContextClick).some((n) => n.message === "Context style: text"));
		const sepY = rowOf(layoutLines, "Separator");
		const notesBeforeSepClick = driver.notifications.length;
		clickModalRow(modal, 10, sepY, 90, layoutLines.length);
		modal.render(90);
		clickModalRow(modal, 10, sepY, 90, layoutLines.length);
		assert.ok(driver.notifications.slice(notesBeforeSepClick).some((n) => n.message === "Separator: pipe"));
		const liveLayoutFooter = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.ok(liveLayoutFooter.includes(" | "));
		assert.equal(liveLayoutFooter.includes("█"), false);
		assert.equal(liveLayoutFooter.includes("░"), false);

		// Mouse tab click -> Built-in segments + wheel scroll
		modal.sendMouse({
			type: "click",
			button: "left",
			x: tabRow.indexOf("Built-in segments") + 1,
			y: 1,
			width: 90,
			height: layoutLines.length,
		});
		const segBefore = modal.render(90).map(stripAnsi);
		const wheelRes = modal.sendMouse({
			type: "wheel",
			button: "none",
			wheelDelta: 4,
			x: 10,
			y: 5,
			width: 90,
			height: segBefore.length,
		});
		assert.equal(wheelRes?.handled, true);
		assert.notEqual(modal.render(90).map(stripAnsi).join("\n"), segBefore.join("\n"));

		// Mouse tab click -> Extension segments
		modal.sendMouse({
			type: "click",
			button: "left",
			x: tabRow.indexOf("Extension segments") + 1,
			y: 1,
			width: 90,
			height: segBefore.length,
		});
		const extLines = modal.render(90);
		const ciPlaceY = rowOf(extLines, "ci-status placement");
		const notesBeforeCiPlaceClick = driver.notifications.length;
		clickModalRow(modal, 10, ciPlaceY, 90, extLines.length); // right -> off
		modal.render(90);
		clickModalRow(modal, 10, ciPlaceY, 90, extLines.length); // off -> left
		assert.ok(
			driver.notifications
				.slice(notesBeforeCiPlaceClick)
				.some((n) => n.message === "Third-party status ci-status placement: left"),
		);
		const ciColorY = rowOf(extLines, "ci-status color");
		const notesBeforeCiColorClick = driver.notifications.length;
		clickModalRow(modal, 10, ciColorY, 90, extLines.length); // zentui -> original
		assert.ok(
			driver.notifications
				.slice(notesBeforeCiColorClick)
				.some((n) => n.message === "Third-party status ci-status color: original"),
		);

		// Stage 3: Deferred Editor toggle inside modal
		modal.sendMouse({
			type: "click",
			button: "left",
			x: tabRow.indexOf("Features") + 1,
			y: 1,
			width: 90,
			height: extLines.length,
		});
		const featLines2 = modal.render(90);
		const notesBeforeEditorClick = driver.notifications.length;
		clickModalRow(modal, 10, rowOf(featLines2, "Editor"), 90, featLines2.length);
		await modal.settled;
		assert.equal(modal.isClosed(), true);
		await driver.waitForCondition(() => driver!.editorFactory === undefined, {
			timeoutMs: 2_000,
			label: "W2 deferred editor disable",
		});
		assert.ok(driver.notifications.slice(notesBeforeEditorClick).some((n) => n.message === "Editor: disabled"));

		// Stage 4: Atomic persistence & reload restoration
		assert.deepStrictEqual(
			readdirSync(customAgentDir).filter((f) => f.endsWith(".tmp")),
			[],
		);
		const saved = readZentuiConfig(customAgentDir);
		const savedFeatures = saved.features as Record<string, boolean>;
		assert.equal(savedFeatures.editor, false);
		assert.equal(savedFeatures.messageStyle, true);
		assert.equal(savedFeatures.thinkingTrail, false);
		assert.equal(savedFeatures.copyFriendly, true);
		assert.equal((saved.animations as Record<string, boolean>).footerPulse, true);
		assert.equal(saved.contextStyle, "text");
		assert.equal(saved.separator, "pipe");
		const savedExt = saved.extensionStatuses as {
			placements: Record<string, string>;
			colorModes: Record<string, string>;
		};
		assert.equal(savedExt.placements["ci-status"], "left");
		assert.equal(savedExt.colorModes["ci-status"], "original");

		await driver.shutdownSession("reload");
		assertPrototypesStock("W2 post-shutdown");
		await driver.startSession("reload");

		assert.equal(driver.editorFactory, undefined);
		const reloadedFooter = stripAnsi(driver.renderFooter(120)[0] ?? "");
		assert.equal(reloadedFooter.includes("█"), false);
		assert.equal(reloadedFooter.includes("░"), false);
		assert.ok(reloadedFooter.includes(" | "));
		assert.ok(reloadedFooter.includes("build green"));
		assert.ok(reloadedFooter.indexOf("build green") < reloadedFooter.indexOf("25%/200k"));
		assert.equal(
			driver.applyMarkdownTransformers("step one", { messageType: "assistant-thinking", availableWidth: 80 }),
			"step one",
		);
		const reloadedUser = driver.createUserMessage("copy me").render(60);
		assert.equal(stripAnsi(reloadedUser[1] ?? "").includes("│"), false);
		assert.equal(stripAnsi(reloadedUser[1] ?? "").includes("▐"), false);

		await driver.shutdownSession("quit");
		assertPrototypesStock("W2 final");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("W2 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W2 must not leak temp sandboxes");
});

test("hostile terminal, widths 1..160, CJK paths/branches, hostile statuses/commands, mid-session none theme, and cold NO_COLOR=1 / TERM=dumb subprocesses", async () => {
	const sandbox = createTempSandbox("sakura-w3-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const repo = createGitRepo(sandbox, {
			dir: "桜サイバー/プロジェクト",
			branch: "feat/桜マカロン-機能",
			initialFiles: { "README.md": "日本語テスト\n" },
			modified: { "README.md": "日本語テスト更新\n" },
		});

		writeZentuiConfig(agentDir, {
			extensionStatuses: {
				placements: { "orig-sgr": "left", "bidi-status": "right", constructor: "right" },
				colorModes: { "orig-sgr": "original", "bidi-status": "zentui" },
			},
		});
		writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });

		driver = await createPiHost({
			extensions: "all",
			agentDir,
			cwd: repo.cwd,
			gitBranch: repo.branch,
			extensionStatuses: {
				"bidi-status": "\u202eevil\u202c \x1b]0;pwned\x07 \x1b[2J ok",
				"orig-sgr": "\x1b[31munclosed-red __ZENTUI_SGR_0__ \u202aRTL\u202c",
				constructor: "safe-ctor",
			},
			contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});

		// Stage 1: Full width sweep + non-finite guards across all 5 extensions
		await driver.startSession("startup");
		await driver.waitForCondition(
			() => stripAnsi(driver!.renderFooter(160)[0] ?? "").includes("feat/桜マカロン-機能"),
			{ timeoutMs: 4_000, label: "W3 CJK git probe" },
		);
		await driver.emit("agent_start");

		const editor = driver.createEditor({ text: "こんにちは 世界" });
		const asciiEditor = driver.createEditor({ text: "hello cyberdeck" });
		const userMsg = driver.createUserMessage("桜プロンプトテスト");
		const bashTool = driver.createToolExecution({
			toolName: "bash",
			args: { command: "echo '\x1b]0;pwn\x07\u202e\x1b[31m桜\x1b[0m' && ls", timeout: Number.NaN },
			started: true,
			argsComplete: true,
			isPartial: false,
			result: { isError: false, content: [{ type: "text", text: "桜出力\nline2" }] },
		});
		const thinkingMd = driver.createThinkingMarkdown("桜思考ステップ確認\n\n二番目のステップ", {
			messageType: "assistant-thinking",
		});

		const stripPiEditorCursor = (line: string): string => line.replaceAll(/\x1b_pi:\/?f?c\x07/g, "");
		for (const w of [1, 5, 10, 20, 40, 80, 160]) {
			const header = driver.renderHeader(w);
			const footer = driver.renderFooter(w);
			const matrix = driver.renderWidget("sakura-matrix-engine", w);
			const ascEdLines = asciiEditor.render(w);
			const umLines = userMsg.render(w);
			const toolLines = bashTool.render(w);
			const thinkLines = thinkingMd.render(w);

			const checks: Array<readonly [string, readonly string[], boolean, boolean, boolean]> = [
				// [name, lines, allowOsc133, checkBidi, checkWidthAtThisW]
				["header", header, false, true, true],
				["footer", footer, false, true, true],
				["matrix", matrix, false, true, true],
				["asciiEditor", ascEdLines, false, false, true],
				// Pi 1.7.0 stock Markdown/Box/Text cannot fit 2-col CJK glyphs ("桜") into w=1; assert strict width bounds for w>=5.
				["userMsg", umLines, true, false, w >= 5],
				["bashTool", toolLines, false, true, w >= 5],
				["thinkingMd", thinkLines, false, false, w >= 5],
			];
			// Pi 1.7.0 stock Editor.wordWrapLine requires inner content width >= 2 for 2-column CJK glyphs (w >= 5).
			if (w >= 5) {
				checks.push(["cjkEditor", editor.render(w), false, false, true]);
			}

			for (const [name, lines, allowOsc133, checkBidi, checkWidth] of checks) {
				if (checkWidth) {
					assertLinesWithinWidth(lines, w, `W3 ${name} w=${w}`);
				}
				assertNoNaNInAnsi(lines, `W3 ${name} w=${w}`);
				const sanitizedForHostileCheck =
					name === "asciiEditor" || name === "cjkEditor" ? lines.map(stripPiEditorCursor) : lines;
				assertNoHostileControls(sanitizedForHostileCheck, { allowOsc133, label: `W3 ${name} w=${w}` });
				if (checkBidi) {
					assertNoBidiOverrides(lines, `W3 ${name} w=${w}`);
				}
			}
		}

		for (const badWidth of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const badSurfaces: ReadonlyArray<readonly [string, () => readonly string[]]> = [
				["header", () => driver!.renderHeader(badWidth)],
				["footer", () => driver!.renderFooter(badWidth)],
				["matrix", () => driver!.renderWidget("sakura-matrix-engine", badWidth)],
				["editor", () => editor.render(badWidth)],
				["bashTool", () => bashTool.render(badWidth)],
				["userMsg", () => userMsg.render(badWidth)],
			];
			for (const [surfaceName, renderFn] of badSurfaces) {
				const lines = renderFn();
				assert.ok(Array.isArray(lines), `W3 ${surfaceName} w=${String(badWidth)} must return string[]`);
				assertNoNaNInAnsi(lines, `W3 ${surfaceName} w=${String(badWidth)}`);
				if (Number.isFinite(badWidth) && badWidth <= 0) {
					assertLinesWithinWidth(lines, 0, `W3 ${surfaceName} w=${String(badWidth)}`);
				}
			}
		}

		const f160 = driver.renderFooter(160)[0]!;
		const plain160 = stripAnsi(f160);
		assert.ok(plain160.includes("__ZENTUI_SGR_0__"), "placeholder collision must not corrupt literal __ZENTUI_SGR_0__");
		assert.ok(plain160.includes("unclosed-red"));
		assert.ok(plain160.includes("safe-ctor"));
		assert.equal(plain160.includes("pwned"), false);
		assertNoBidiOverrides(f160, "W3 footer BiDi");
		assertSgrBalancedOrReset(f160, "W3 footer unclosed SGR terminated by reset");
		assert.match(
			f160,
			/\x1b\[31munclosed-red __ZENTUI_SGR_0__ RTL\x1b\[0m/,
			`W3 unclosed original SGR must preserve __ZENTUI_SGR_0__, strip BiDi, and terminate immediately with \\x1b[0m before adjacent segments, got: ${JSON.stringify(f160)}`,
		);

		const bash80 = bashTool.render(80);
		const plainBash80 = stripAnsi(bash80.join("\n"));
		assert.equal(plainBash80.includes("NaN"), false);
		assert.equal(plainBash80.includes("(timeout"), false);
		assertNoBidiOverrides(bash80, "W3 bash80 BiDi");

		// Stage 2: Mid-session /theme switch to "none" theme
		driver.switchTheme(createNoColorTheme());
		const colorSgrRe = /\x1b\[(?:[0-9;]*;)?(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;
		const noColorEditor = editor.render(80);
		assertZeroAnsi([noColorEditor[0]!, noColorEditor.at(-1)!], {
			label: "W3 mid-session none editor borders",
		});
		for (let idx = 0; idx < noColorEditor.length; idx += 1) {
			const cleaned = stripPiEditorCursor(noColorEditor[idx]!).replaceAll("\x1b[28m", "");
			assert.equal(
				colorSgrRe.test(cleaned),
				false,
				`W3 mid-session none editor line ${idx} must emit zero ANSI color SGR: ${JSON.stringify(noColorEditor[idx])}`,
			);
			assert.equal(
				cleaned.includes("\x1b[0m\x1b[0m"),
				false,
				`W3 mid-session none editor line ${idx} must not emit redundant \\x1b[0m\\x1b[0m resets: ${JSON.stringify(noColorEditor[idx])}`,
			);
			assertSgrBalancedOrReset(cleaned, `W3 mid-session none editor line ${idx}`);
			assertZeroAnsi(cleaned.replaceAll("\x1b[1m", "").replaceAll("\x1b[0m", ""), {
				label: `W3 mid-session none editor line ${idx} bold-only`,
			});
		}

		const f160NoneLines = driver.renderFooter(160);
		const f160None = f160NoneLines[0]!;
		assert.equal(
			colorSgrRe.test(f160None),
			false,
			`W3 mid-session none footer must emit zero ANSI color SGR: ${JSON.stringify(f160None)}`,
		);
		assert.equal(
			f160None.includes("\x1b[31m"),
			false,
			`W3 mid-session none footer must strip original SGR \\x1b[31m: ${JSON.stringify(f160None)}`,
		);
		assert.equal(
			f160None.includes("\x1b[0m\x1b[0m"),
			false,
			`W3 mid-session none footer must not emit redundant \\x1b[0m\\x1b[0m resets: ${JSON.stringify(f160None)}`,
		);
		assertZeroAnsi(f160None.replaceAll("\x1b[1m", "").replaceAll("\x1b[0m", ""), {
			label: "W3 mid-session none footer bold-only",
		});
		assertSgrBalancedOrReset(f160None, "W3 mid-session none footer");
		assertNoBidiOverrides(f160NoneLines, "W3 mid-session none footer");
		assertNoHostileControls(f160NoneLines, { label: "W3 mid-session none footer" });
		assertZeroAnsi(driver.renderHeader(80), { label: "W3 mid-session none header" });
		assertZeroAnsi(driver.renderWidget("sakura-matrix-engine", 80), { label: "W3 mid-session none matrix" });

		// Restore module-level colorMode back to "truecolor" before shutdown & teardown
		driver.switchTheme(loadPackTheme("truecolor"));
		assertTruecolorOnly(driver.renderFooter(160), "W3 restored truecolor footer");
		assertTruecolorOnly(driver.renderHeader(80), "W3 restored truecolor header");

		await driver.emit("agent_end", { messages: [] });
		await driver.emit("agent_settled", { aborted: false });
		await driver.shutdownSession("quit");
		assertPrototypesStock("W3 before subprocesses");
		await driver.dispose();
		driver = undefined;

		// Stage 3: Cold-start NO_COLOR=1 & TERM=dumb subprocess verification
		const coldScript = `
import assert from "node:assert/strict";
import { createPiHost } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "e2e/helpers/pi-harness.ts")).href)};
import { assertZeroAnsi, assertLinesWithinWidth, assertSgrBalancedOrReset } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "e2e/helpers/assertions.ts")).href)};
import { writeMatrixConfig, writeZentuiConfig } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "e2e/helpers/fixtures.ts")).href)};

const agentDir = process.env.PI_CODING_AGENT_DIR;
const cwd = process.env.W3_SUB_CWD;
writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
writeZentuiConfig(agentDir, { extensionStatuses: { colorModes: { "sgr-test": "original" } } });
const driver = await createPiHost({
  extensions: "all",
  agentDir,
  cwd,
  trusted: false,
  extensionStatuses: { "sgr-test": "\\x1b[31mred-status" },
  contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
});
try {
  await driver.startSession("startup");
  await driver.emit("agent_start");
  const header = driver.renderHeader(80);
  const footer = driver.renderFooter(100);
  const matrix = driver.renderWidget("sakura-matrix-engine", 80);
  const bashEditor = driver.createEditor({ text: "!git status" }).render(80);
  const normalEditor = driver.createEditor({ text: "sakura cyberdeck" }).render(80);
  const shimmer = driver.workingMessage ?? "";
  assertZeroAnsi(header, { label: "cold header" });
  assertZeroAnsi(footer, { label: "cold footer" });
  assertZeroAnsi(matrix, { label: "cold matrix" });
  assertZeroAnsi(shimmer, { label: "cold shimmer" });
  const stripCursor = (l) => l.replaceAll(/\\x1b_pi:\\/?f?c\\x07/g, "");
  const colorSgrRe = /\\x1b\\[(?:[0-9;]*;)?(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;
  assertZeroAnsi([bashEditor[0], ...bashEditor.slice(1, -2).map(stripCursor), bashEditor.at(-1)], { label: "cold bash editor borders+body" });
  assertZeroAnsi([normalEditor[0], normalEditor.at(-1)], { label: "cold normal editor borders" });
  for (const [label, lines] of [["cold bash editor", bashEditor], ["cold normal editor", normalEditor]]) {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const cleaned = stripCursor(lines[idx]).replaceAll("\\x1b[28m", "");
      assert.equal(colorSgrRe.test(cleaned), false, label + " line " + idx + " color SGR leaked");
      assert.equal(cleaned.includes("\\x1b[0m\\x1b[0m"), false, label + " line " + idx + " double reset");
      assertSgrBalancedOrReset(cleaned, label + " line " + idx);
      assertZeroAnsi(cleaned.replaceAll("\\x1b[1m", "").replaceAll("\\x1b[0m", ""), { label: label + " line " + idx + " bold-only" });
    }
  }
  assertLinesWithinWidth(footer, 100, "cold footer width");
  await driver.emit("agent_end", { messages: [] });
  await driver.emit("agent_settled", { aborted: false });
  await driver.shutdownSession("quit");
  console.log("COLD_NONE_OK");
} finally {
  await driver.dispose();
}
`;

		const noColorRes = runNodeWithHost(coldScript, {
			env: {
				...CLEAR_TERMINAL_ENV,
				NO_COLOR: "1",
				COLORTERM: "truecolor",
				TERM: "xterm-256color",
				PI_CODING_AGENT_DIR: sandbox.mkdir("sub-nocolor"),
				W3_SUB_CWD: sandbox.mkdir("sub-nocolor-work"),
			},
			timeoutMs: 35_000,
		});
		assert.equal(noColorRes.timedOut, false);
		assert.equal(noColorRes.status, 0, `NO_COLOR=1 subprocess failed:\n${noColorRes.stderr}`);
		assert.ok(noColorRes.stdout.includes("COLD_NONE_OK"));

		const dumbRes = runNodeWithHost(coldScript, {
			env: {
				...CLEAR_TERMINAL_ENV,
				TERM: "dumb",
				PI_CODING_AGENT_DIR: sandbox.mkdir("sub-dumb"),
				W3_SUB_CWD: sandbox.mkdir("sub-dumb-work"),
			},
			timeoutMs: 35_000,
		});
		assert.equal(dumbRes.timedOut, false);
		assert.equal(dumbRes.status, 0, `TERM=dumb subprocess failed:\n${dumbRes.stderr}`);
		assert.ok(dumbRes.stdout.includes("COLD_NONE_OK"));
	} finally {
		if (driver && driver.ctx.ui.theme.getColorMode() !== "truecolor") {
			driver.switchTheme(loadPackTheme("truecolor"));
			try {
				driver.renderFooter(160);
			} catch {
				// Best-effort colorMode restoration on failure teardown.
			}
		}
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("W3 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W3 must not leak temp sandboxes");
});

test("multi-turn tool loop, ui_prompt pause & stall freeze, pre-message API error suppression, authoritative token accumulation, and clean agent_settled", async (t: TestContext) => {
	const sandbox = createTempSandbox("sakura-w4-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		writeZentuiConfig(agentDir, {
			animations: { footerPulse: true },
			footerSegments: { gitBranch: false, gitStatus: false, runtime: false },
		});
		writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });

		driver = await createPiHost({
			extensions: ["zentui", "claude-shimmer", "matrix"],
			agentDir,
			cwd: sandbox.mkdir("work"),
			trusted: false,
			thinkingLevel: "high",
			contextUsage: { tokens: 10_000, contextWindow: 200_000, percent: 5 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");
		await driver.waitForCondition(() => driver!.footerComponent !== undefined, {
			timeoutMs: 2_000,
			label: "W4 footer mounted",
		});

		const clock = useFakeClock(t);
		try {
			// Stage 1: Pre-message API error run (0 completion notices)
			await driver.emit("agent_start");
			await driver.emit("turn_start", { turnIndex: 0, timestamp: clock.now() });
			clock.step(360, 90);
			assert.ok(driver.workingMessage !== undefined);
			assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);

			await driver.emit("agent_end", {
				messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
			});
			await driver.emit("agent_settled", { aborted: false });

			assert.equal(
				driver.notifications.filter((n) => stripAnsi(n.message).startsWith("✻ ")).length,
				0,
				"pre-message API error must never emit a completion notice",
			);
			assert.equal(driver.workingMessage, undefined);
			assert.equal(driver.workingIndicator, undefined);
			assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
			const rendersAfterErr = driver.tui.requestRenderCount;
			clock.step(600, 250);
			assert.equal(driver.tui.requestRenderCount, rendersAfterErr);

			// Stage 2: Multi-turn recovery + mid-stream dialog pause & stall freeze
			await driver.emit("agent_start");
			await driver.emit("turn_start", { turnIndex: 0, timestamp: clock.now() });
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_update", {
				message: { role: "assistant", usage: { output: 1 } },
				assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
			});
			await driver.emit("message_update", {
				message: { role: "assistant", usage: { output: 1 } },
				assistantMessageEvent: {
					type: "thinking_delta",
					contentIndex: 0,
					delta: "Analyzing repository state thoroughly...",
				},
			});
			await driver.emit("message_update", {
				message: { role: "assistant", usage: { input: 20_000, output: 1, totalTokens: 20_001 } },
				assistantMessageEvent: { type: "text_start", contentIndex: 1 },
			});
			await driver.emit("message_update", {
				message: { role: "assistant", usage: { input: 20_000, output: 1, totalTokens: 20_001 } },
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 1,
					delta: "Let me inspect the source files first.",
				},
			});

			clock.step(2_000, 100);
			const prePauseMsg = stripAnsi(driver.workingMessage ?? "");
			assert.ok(prePauseMsg.includes("↓") && prePauseMsg.includes("~"));
			assert.equal(driver.renderWidget("sakura-matrix-engine", 80).length, 4);

			// Blocking dialog opens for 6,000ms (> 3s stall + 2s fade)
			await driver.emit("ui_prompt_start", { reason: "ui_prompt", kind: "select", title: "Confirm tool run" });
			const msgCallsPaused = driver.workingMessageCalls.length;
			const renderCountPaused = driver.tui.requestRenderCount;
			clock.step(6_000, 100);
			assert.equal(driver.workingMessageCalls.length, msgCallsPaused, "claude-shimmer clock must pause during ui_prompt");
			assert.equal(
				driver.tui.requestRenderCount,
				renderCountPaused,
				"matrix and footerPulse must pause during ui_prompt",
			);

			// Dialog closes -> resume + stall timer frozen
			await driver.emit("ui_prompt_end", { reason: "ui_prompt", kind: "select", title: "Confirm tool run" });
			clock.step(180, 90);
			assert.ok(driver.workingMessageCalls.length > msgCallsPaused);
			assert.ok(driver.tui.requestRenderCount > renderCountPaused);

			const rawWorking = ((): string | undefined => driver!.workingMessage)() ?? "";
			const sgrParts = rawWorking.split("\x1b[39m");
			const verbOnly = sgrParts[1] ?? "";
			const verbRgbTriples = [...verbOnly.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].map(
				(m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const,
			);
			assert.ok(verbRgbTriples.length >= 3, `expected truecolor RGB sweep on verb only, got: ${JSON.stringify(rawWorking)}`);
			assert.ok(
				verbRgbTriples.some(([r, _g, b]) => r <= 235 && b >= 225),
				`expected non-coral lavender/sky verb colors proving stall timer froze during 6s dialog, got: ${JSON.stringify(verbRgbTriples)}`,
			);

			// Finalize Turn 1 with authoritative 150 tokens
			await driver.emit("message_end", {
				message: {
					role: "assistant",
					stopReason: "toolUse",
					usage: { input: 20_000, output: 150, totalTokens: 20_150 },
				},
			});
			const turn1Msg = stripAnsi(driver.workingMessage ?? "");
			assert.ok(turn1Msg.includes("150 tokens") && !turn1Msg.includes("~"));

			// Tool execution round (including extra unclosed tool start before Turn 2 turn_start reset)
			await driver.emit("tool_execution_start", { toolCallId: "t1", toolName: "read", args: { path: "src/app.ts" } });
			await driver.emit("tool_execution_start", { toolCallId: "t-orphan", toolName: "grep", args: {} });
			clock.step(360, 90);
			await driver.emit("tool_execution_end", { toolCallId: "t1", toolName: "read", result: { content: [] }, isError: false });

			// Turn 2: turn_start resets activeToolCount from 1 (t-orphan) -> 0, verified via t2 start+end returning to ↑
			await driver.emit("turn_start", { turnIndex: 1, timestamp: clock.now() });
			await driver.emit("tool_execution_start", { toolCallId: "t2", toolName: "read", args: { path: "src/app.ts" } });
			await driver.emit("tool_execution_end", { toolCallId: "t2", toolName: "read", result: { content: [] }, isError: false });
			clock.step(90, 90);
			const afterT2Msg = stripAnsi(driver.workingMessage ?? "");
			assert.ok(
				afterT2Msg.includes("↑"),
				`turn_start must reset activeToolCount (0->1->0 returns to ↑ requesting mode), got: ${afterT2Msg}`,
			);

			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_update", {
				message: { role: "assistant" },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Applied the fix cleanly." },
			});
			await driver.emit("message_end", {
				message: {
					role: "assistant",
					stopReason: "stop",
					usage: { input: 22_000, output: 250, totalTokens: 22_250 },
				},
			});
			clock.step(270, 90);
			assert.match(stripAnsi(driver.workingMessage ?? ""), /↓ 400 tokens/);

			// Stage 3: Clean agent_settled & zero post-settle renders
			await driver.emit("agent_end", {
				messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Applied the fix cleanly." }] }],
			});
			await driver.emit("agent_settled", { aborted: false });

			const notices = driver.notifications.filter((n) =>
				/^✻ [A-Z][a-z]+ for \d+(?:m \d+)?s$/.test(stripAnsi(n.message)),
			);
			assert.equal(notices.length, 1);
			assert.equal(driver.workingMessage, undefined);
			assert.equal(driver.workingIndicator, undefined);
			assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);

			const doneRenders = driver.tui.requestRenderCount;
			clock.step(1_000, 250);
			assert.equal(driver.tui.requestRenderCount, doneRenders);
		} finally {
			clock.restore();
		}

		await driver.shutdownSession("quit");
		assertPrototypesStock("W4 post-shutdown");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("W4 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W4 must not leak temp sandboxes");
});

test("real multi-language project workspace & git lifecycle (clean -> dirty/stash/ahead-behind -> MERGING/REBASING -> detached tag -> bare -> untrusted -> Rust workspace -> Python fallback) with footer static render cache", async () => {
	const sandbox = createTempSandbox("sakura-w5-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const realGit = resolveRealGitPath();
		const gitSpyLog = sandbox.path("git-spy.log");

		const countGitSpy = (): number => {
			if (!existsSync(gitSpyLog)) return 0;
			return readFileSync(gitSpyLog, "utf8").split(/\r?\n/).filter(Boolean).length;
		};

		const shimBin = createToolShimBin(sandbox, {
			git: `printf '%s | %s\\n' "$PWD" "$*" >> ${shQuote(gitSpyLog)}\nexec ${shQuote(realGit)} "$@"`,
			rustc: `printf 'rustc 1.83.0 (e2e 2026-01-01)\\n'`,
			python: `printf 'Python 3.12.7\\n'`,
		});

		writeZentuiConfig(agentDir, {
			footerSegments: {
				cwd: true,
				gitBranch: true,
				gitStatus: true,
				gitCounts: true,
				gitCommit: true,
				gitMetrics: true,
				packageVersion: true,
				runtime: true,
				context: true,
				tokens: true,
				cost: true,
			},
		});

		const wsClean = createGitRepo(sandbox, { dir: "ws-clean", branch: "main" });
		const wsDirty = createGitRepo(sandbox, {
			dir: "ws-dirty",
			branch: "feat/active",
			initialFiles: { "a.txt": "1\n2\n3\n" },
			modified: { "a.txt": "1\nchanged\n3\nextra\n" },
			staged: { "staged.txt": "ok\n" },
			untracked: { "u.txt": "new\n" },
			stash: true,
			ahead: 2,
			behind: 1,
		});
		const wsMerging = createGitRepo(sandbox, { dir: "ws-merging", branch: "merge-br", operationState: "merge" });
		const wsRebasing = createGitRepo(sandbox, {
			dir: "ws-rebasing",
			branch: "rebase-br",
			operationState: "rebase-merge",
			rebaseStep: { current: 2, total: 5 },
		});
		const wsDetached = createGitRepo(sandbox, {
			dir: "ws-detached",
			branch: "release",
			tag: "v3.2.0",
			detached: true,
		});
		const wsBare = createGitRepo(sandbox, { dir: "ws-bare.git", bare: true, initialCommit: true });
		const wsUntrusted = createGitRepo(sandbox, {
			dir: "ws-untrusted",
			branch: "secret-branch",
			initialFiles: { "package.json": '{"name":"untrusted","version":"9.9.9"}\n' },
		});
		const wsRust = createProjectDir(sandbox, {
			dir: "ws-rust",
			cargoToml: { name: "cyber-crate", workspaceVersion: "4.5.6" },
		});
		const wsPython = createProjectDir(sandbox, {
			dir: "ws-python",
			pyprojectToml: { name: "sakura-py", version: "0.9.4" },
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: wsClean.cwd,
			env: { ...CLEAR_TERMINAL_ENV, PATH: shimBin.binDir },
		});

		let switchSeq = 0;
		const switchWorkspace = async (nextCwd: string, trusted = true): Promise<void> => {
			switchSeq += 1;
			driver!.setTrusted(trusted);
			driver!.setCwd(nextCwd);
			await driver!.emit("tool_execution_end", {
				toolCallId: `switch-${switchSeq}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		};

		// Stage 1: Clean branch
		await driver.startSession("startup");
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return plain.includes("on ") && plain.includes("main");
			},
			{ timeoutMs: 4_000, label: "W5 stage 1 clean branch" },
		);
		const cleanPlain = stripAnsi(driver.renderFooter(160)[0] ?? "");
		const leftBeforeGauge = cleanPlain.split("[░")[0] ?? cleanPlain;
		assert.doesNotMatch(
			leftBeforeGauge,
			/\[[!+?$\u2191\u2193=]/,
			`clean branch must not emit git status flags: ${cleanPlain}`,
		);
		assert.equal(cleanPlain.includes("[git n/a]"), false);
		assertIdentityCachedRender(driver.footerComponent!, 160, "W5 stage1 static cache");

		// Stage 2: Dirty + staged + untracked + stash + ahead/behind + metrics
		await switchWorkspace(wsDirty.cwd);
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return (
					plain.includes("feat/active") &&
					plain.includes("$1") &&
					plain.includes("!") &&
					plain.includes("+") &&
					plain.includes("?") &&
					plain.includes("↑2↓1")
				);
			},
			{ timeoutMs: 4_000, label: "W5 stage 2 dirty+stash+ahead-behind" },
		);
		const dirtyFooter = driver.renderFooter(160);
		const dirtyPlain = stripAnsi(dirtyFooter[0] ?? "");
		assert.match(
			dirtyPlain,
			/\+\d+\s+−\d+/,
			`W5 Stage 2 dirty footer must include real gitMetrics (+added −deleted), got: ${dirtyPlain}`,
		);
		assertLinesWithinWidth(dirtyFooter, 160, "W5 dirty");
		assertSgrBalancedOrReset(dirtyFooter[0]!, "W5 dirty");
		assertIdentityCachedRender(driver.footerComponent!, 160, "W5 stage2 static cache");

		// Stage 3: MERGING & REBASING 2/5
		await switchWorkspace(wsMerging.cwd);
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return plain.includes("merge-br") && plain.includes("MERGING");
			},
			{ timeoutMs: 4_000, label: "W5 stage 3a MERGING" },
		);

		await switchWorkspace(wsRebasing.cwd);
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return plain.includes("rebase-br") && plain.includes("REBASING 2/5");
			},
			{ timeoutMs: 4_000, label: "W5 stage 3b REBASING 2/5" },
		);

		// Stage 4: Detached tagged HEAD
		await switchWorkspace(wsDetached.cwd);
		const shortOid = wsDetached.headOid!.slice(0, 7);
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return plain.includes("HEAD") && plain.includes(shortOid) && plain.includes("v3.2.0");
			},
			{ timeoutMs: 4_000, label: "W5 stage 4 detached tag" },
		);

		// Stage 5: Bare git repo (no spurious [git n/a])
		await switchWorkspace(wsBare.cwd);
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return !plain.includes("v3.2.0") && plain.includes("ws-bare.git");
			},
			{ timeoutMs: 4_000, label: "W5 stage 5 bare repo" },
		);
		assert.equal(
			stripAnsi(driver.renderFooter(160)[0] ?? "").includes("[git n/a]"),
			false,
			"bare repo must NOT show [git n/a]",
		);

		// Stage 6: Untrusted project -> ZERO subprocesses (fail-fast negative wait)
		const spyBefore = countGitSpy();
		await switchWorkspace(wsUntrusted.cwd, false);
		await driver.waitForCondition(
			() => stripAnsi(driver!.renderFooter(160)[0] ?? "").includes("ws-untrusted"),
			{ timeoutMs: 2_000, label: "W5 stage 6 untrusted cwd rendered" },
		);
		let spawnedInUntrusted = false;
		try {
			await driver.waitForCondition(() => countGitSpy() > spyBefore, {
				timeoutMs: 250,
				label: "W5 untrusted zero-subprocess guard",
			});
			spawnedInUntrusted = true;
		} catch {
			// Expected timeout: zero git subprocesses executed in untrusted workspace
		}
		assert.equal(spawnedInUntrusted, false, "untrusted project must spawn ZERO git subprocesses");
		assert.equal(countGitSpy(), spyBefore);
		const untrustedPlain = stripAnsi(driver.renderFooter(160)[0] ?? "");
		assert.equal(untrustedPlain.includes("secret-branch"), false);
		assert.equal(untrustedPlain.includes("9.9.9"), false);

		// Stage 7: Rust workspace (Cargo.toml workspace version inheritance + rustc shim)
		await switchWorkspace(wsRust.dir, true);
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return plain.includes("4.5.6") && plain.includes("v1.83.0");
			},
			{ timeoutMs: 4_000, label: "W5 stage 7 Rust workspace" },
		);
		assertIdentityCachedRender(driver.footerComponent!, 160, "W5 rust static cache");

		// Stage 8: Python fallback (pyproject.toml + python3 absent -> python shim)
		await switchWorkspace(wsPython.dir, true);
		await driver.waitForCondition(
			() => {
				const plain = stripAnsi(driver!.renderFooter(160)[0] ?? "");
				return plain.includes("0.9.4") && plain.includes("v3.12.7");
			},
			{ timeoutMs: 4_000, label: "W5 stage 8 Python fallback" },
		);
		const pyFooter = driver.renderFooter(160);
		assertLinesWithinWidth(pyFooter, 160, "W5 python");
		assertNoNaNInAnsi(pyFooter, "W5 python");
		assertSgrBalancedOrReset(pyFooter[0]!, "W5 python");
		assertIdentityCachedRender(driver.footerComponent!, 160, "W5 python static cache");

		await driver.shutdownSession("quit");
		assertPrototypesStock("W5 post-shutdown");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}
	assertPrototypesStock("W5 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W5 must not leak temp sandboxes");
});
