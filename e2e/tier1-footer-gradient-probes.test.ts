// Footer Layout/Pulse/Cache, Gradients/Styles & Async Probes
// Features covered: F7 (6), F8 (5), F9 (6) — Total: 17 tests.

import assert from "node:assert/strict";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	assert256ColorOnly,
	assertIdentityCachedRender,
	assertLinesWithinWidth,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertNonMutatingRender,
	assertSgrBalancedOrReset,
	assertTruecolorOnly,
	assertZeroAnsi,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	REPO_ROOT,
	createGitRepo,
	createProjectDir,
	createTempSandbox,
	createToolShimBin,
	getActiveSandboxCount,
	runNodeWithHost,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	Container,
	assertPrototypesStock,
	createNoColorTheme,
	createPiHost,
	loadPackTheme,
	useFakeClock,
} from "./helpers/pi-harness.ts";
import type { FakeClock, PiHostDriver } from "./helpers/pi-harness.ts";

function extractTruecolorFg(line: string): Array<[number, number, number]> {
	const triples: Array<[number, number, number]> = [];
	for (const match of line.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)) {
		triples.push([
			Number.parseInt(match[1]!, 10),
			Number.parseInt(match[2]!, 10),
			Number.parseInt(match[3]!, 10),
		]);
	}
	return triples;
}

// ---------------------------------------------------------------------------
// Feature F7 — Starship Footer Layout, footerFormat, Pulse & Caching (6 tests)
// ---------------------------------------------------------------------------

test("default footer renders built-in left and right segments with context gauge, token counts, cache-hit rate, and cost", async () => {
	const sandbox = createTempSandbox("e2e-f7-default-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("sakura-app");
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			gitBranch: "feat/hud",
			contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
			env: { ...CLEAR_TERMINAL_ENV },
		});

		driver.addSessionEntry({
			type: "message",
			id: "e1",
			message: {
				role: "assistant",
				usage: { input: 1200, output: 350, cacheRead: 4800, cacheWrite: 0, cost: { total: 0.042 } },
			},
		});
		driver.addSessionEntry({
			type: "message",
			id: "e2",
			message: {
				role: "toolResult",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.008 } },
			},
		});

		await driver.startSession("startup");
		const lines = driver.renderFooter(140);
		assert.equal(lines.length, 1);

		const plain = stripAnsi(lines[0]!);
		assert.ok(plain.includes("sakura-app"), `includes cwd basename: ${plain}`);
		assert.ok(plain.includes("on ") && plain.includes("feat/hud"), `includes branch: ${plain}`);
		assert.ok(plain.includes("[███░░░░░░░]"), `includes 25% 10-cell gauge: ${plain}`);
		assert.ok(plain.includes("25%/200k"), `includes context ratio: ${plain}`);
		assert.ok(plain.includes("↑1.2k"), `includes input tokens: ${plain}`);
		assert.ok(plain.includes("↓350"), `includes output tokens: ${plain}`);
		assert.ok(plain.includes("80.0%"), `includes cache hit rate 80.0%: ${plain}`);
		assert.ok(plain.includes("$0.050"), `includes summed session cost $0.050: ${plain}`);
		assert.ok(plain.includes(" › "), `includes default chevron separator: ${plain}`);
		assert.ok(plain.indexOf("feat/hud") < plain.indexOf("25%/200k"), "left segments precede right segments");

		assertLinesWithinWidth(lines, 140, "F7-T1");
		assertNoNaNInAnsi(lines, "F7-T1");
		assertNoHostileControls(lines, { label: "F7-T1" });
		assertSgrBalancedOrReset(lines[0]!, "F7-T1");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F7-T1");
	assert.equal(getActiveSandboxCount(), 0, "F7-T1 zero leaked sandboxes");
});

test("custom footerFormat supports $var, ${var}, aliases, 0/1/2 $fill zones, conditional (...) groups, and orphan separator cleanup", async () => {
	const sandbox = createTempSandbox("e2e-f7-format-");
	let driver: PiHostDriver | undefined;
	let driverCanon: PiHostDriver | undefined;
	let driverAlias: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("sakura-fmt");
		writeZentuiConfig(agentDir, {
			footerFormat: "${directory}( on $branch)( | $git_state)$fill($os)$fill$context$sep$tokens$sep$cost",
			separator: "pipe",
			icons: { mode: "ascii" },
			contextStyle: "text",
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			gitBranch: "main",
			contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const expectedOs = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux";

		const withBranch = driver.renderFooter(120);
		assertLinesWithinWidth(withBranch, 120, "F7-T2 withBranch");
		assertNoNaNInAnsi(withBranch, "F7-T2 withBranch");
		assertSgrBalancedOrReset(withBranch[0]!, "F7-T2 withBranch");
		const withBranchPlain = stripAnsi(withBranch[0]!);
		assert.ok(withBranchPlain.includes("sakura-fmt"));
		assert.ok(withBranchPlain.includes(" on * main"), `expected ASCII branch segment: ${withBranchPlain}`);
		assert.ok(withBranchPlain.includes(expectedOs), `expected middle $os segment (${expectedOs}): ${withBranchPlain}`);
		assert.ok(withBranchPlain.includes("40%/200k | ↑0 ↓0 | $0.000"), `expected right zone: ${withBranchPlain}`);
		assert.equal(
			withBranchPlain.slice(0, withBranchPlain.indexOf(expectedOs)).includes("|"),
			false,
			"empty conditional ( | $git_state) drops cleanly without orphan pipe",
		);
		assert.ok(
			withBranchPlain.indexOf("sakura-fmt") < withBranchPlain.indexOf(expectedOs) &&
				withBranchPlain.indexOf(expectedOs) < withBranchPlain.indexOf("40%/200k"),
			"3 zones ordered left < center < right",
		);

		driver.emitBranchChange(null);
		const noBranch = driver.renderFooter(120);
		assertLinesWithinWidth(noBranch, 120, "F7-T2 noBranch");
		assertNoNaNInAnsi(noBranch, "F7-T2 noBranch");
		assertSgrBalancedOrReset(noBranch[0]!, "F7-T2 noBranch");
		const noBranchPlain = stripAnsi(noBranch[0]!);
		assert.ok(noBranchPlain.includes("sakura-fmt"));
		assert.equal(noBranchPlain.includes(" on "), false, "conditional ( on $branch) dropped when branch is null");

		await driver.runCommand("zentui", 'format "$cwd | $fill | $cost"');
		const oneFill = driver.renderFooter(120);
		assertLinesWithinWidth(oneFill, 120, "F7-T2 oneFill");
		assertNoNaNInAnsi(oneFill, "F7-T2 oneFill");
		assertSgrBalancedOrReset(oneFill[0]!, "F7-T2 oneFill");
		const oneFillPlain = stripAnsi(oneFill[0]!);
		assert.ok(oneFillPlain.trimStart().startsWith("sakura-fmt"));
		assert.ok(oneFillPlain.trimEnd().endsWith("$0.000"));
		assert.equal(oneFillPlain.includes("|"), false, "orphan pipes adjacent to $fill stripped cleanly");

		await driver.runCommand("zentui", 'format "$cwd($sep$git_status) $cost"');
		const zeroFill = driver.renderFooter(120);
		assertLinesWithinWidth(zeroFill, 120, "F7-T2 zeroFill");
		assertNoNaNInAnsi(zeroFill, "F7-T2 zeroFill");
		assertSgrBalancedOrReset(zeroFill[0]!, "F7-T2 zeroFill");
		assert.equal(stripAnsi(zeroFill[0]!).trim(), "sakura-fmt $0.000");

		await driver.dispose();
		driver = undefined;

		// Remaining 6 canonical vars ($session_duration, $git_commit, $git_tag, $git_metrics, $git_added, $git_deleted)
		// + remaining 6 aliases ($status, $state, $duration, $separator, $commit, $tag) in an alias-only format
		// proving project-refresh schedules git & clock probes for aliases too.
		const fmtRepo = createGitRepo(sandbox, {
			dir: "fmt-git-vars",
			branch: "main",
			tag: "v3.1.4",
			detached: true,
			initialFiles: { "app.txt": "line1\nline2\nline3\n" },
			modified: { "app.txt": "line1\nchanged\nextra1\nextra2\n" },
			staged: { "staged.txt": "hello\n" },
			operationState: "merge",
		});
		const shortHash = fmtRepo.headOid!.slice(0, 7);

		const canonAgent = sandbox.mkdir("agent-canon");
		writeZentuiConfig(canonAgent, {
			footerFormat: "$git_commit | $git_tag | $git_metrics | $git_added | $git_deleted | $session_duration",
			icons: { mode: "ascii" },
			gitCommit: { hashLength: 7, onlyDetached: true, showTag: true },
		});
		driverCanon = await createPiHost({
			extensions: ["zentui"],
			agentDir: canonAgent,
			cwd: fmtRepo.cwd,
			trusted: true,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driverCanon.startSession("startup");
		await driverCanon.waitForCondition(
			() => {
				const p = stripAnsi(driverCanon!.renderFooter(160)[0] ?? "");
				return p.includes(shortHash) && p.includes("| v3.1.4 |") && p.includes("+4 −2") && /\|\s*\d+s\s*$/.test(p);
			},
			{ timeoutMs: 5_000, label: "F7-T2 remaining 6 canonical vars" },
		);
		const canonLines = driverCanon.renderFooter(160);
		assertLinesWithinWidth(canonLines, 160, "F7-T2 canonical vars");
		assertNoNaNInAnsi(canonLines, "F7-T2 canonical vars");
		assertSgrBalancedOrReset(canonLines[0]!, "F7-T2 canonical vars");
		const canonPlain = stripAnsi(canonLines[0]!);
		assert.ok(canonPlain.includes(shortHash), `expected $git_commit ${shortHash}: ${canonPlain}`);
		assert.ok(canonPlain.includes("| v3.1.4 |"), `expected standalone $git_tag v3.1.4: ${canonPlain}`);
		assert.ok(canonPlain.includes("| +4 −2 |"), `expected $git_metrics +4 −2: ${canonPlain}`);
		assert.ok(canonPlain.includes("| +4 |"), `expected standalone $git_added +4: ${canonPlain}`);
		assert.ok(canonPlain.includes("| −2 |"), `expected standalone $git_deleted −2: ${canonPlain}`);
		assert.match(canonPlain, /\|\s*\d+s\s*$/, `expected $session_duration: ${canonPlain}`);
		await driverCanon.dispose();
		driverCanon = undefined;

		// Fresh host with an ALIAS-ONLY footerFormat (zero canonical $git_* or $session_duration variables)
		const aliasAgent = sandbox.mkdir("agent-alias");
		writeZentuiConfig(aliasAgent, {
			footerFormat: "$status$separator$state$separator$commit$separator$tag$separator$duration",
			separator: "pipe",
			icons: { mode: "ascii" },
			gitCommit: { hashLength: 7, onlyDetached: true, showTag: true },
		});
		driverAlias = await createPiHost({
			extensions: ["zentui"],
			agentDir: aliasAgent,
			cwd: fmtRepo.cwd,
			trusted: true,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driverAlias.startSession("startup");
		await driverAlias.waitForCondition(
			() => {
				const p = stripAnsi(driverAlias!.renderFooter(160)[0] ?? "");
				return (
					p.includes("[!+]") &&
					p.includes("MERGING") &&
					p.includes(shortHash) &&
					p.includes("| v3.1.4 |") &&
					/\|\s*\d+s\s*$/.test(p)
				);
			},
			{ timeoutMs: 5_000, label: "F7-T2 alias-only footerFormat probe scheduling" },
		);
		const aliasLines = driverAlias.renderFooter(160);
		assertLinesWithinWidth(aliasLines, 160, "F7-T2 alias-only vars");
		assertNoNaNInAnsi(aliasLines, "F7-T2 alias-only vars");
		assertSgrBalancedOrReset(aliasLines[0]!, "F7-T2 alias-only vars");
		const aliasPlain = stripAnsi(aliasLines[0]!);
		assert.ok(aliasPlain.includes("[!+]"), `expected $status [!+]: ${aliasPlain}`);
		assert.ok(aliasPlain.includes("MERGING"), `expected $state MERGING: ${aliasPlain}`);
		assert.ok(aliasPlain.includes(shortHash), `expected $commit ${shortHash}: ${aliasPlain}`);
		assert.ok(aliasPlain.includes("| v3.1.4 |"), `expected standalone $tag v3.1.4: ${aliasPlain}`);
		assert.match(aliasPlain, /\|\s*\d+s\s*$/, `expected $duration: ${aliasPlain}`);
		assert.ok(aliasPlain.includes(" | "), `expected $separator pipe delimiter: ${aliasPlain}`);
	} finally {
		await driverAlias?.dispose();
		await driverCanon?.dispose();
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F7-T2");
	assert.equal(getActiveSandboxCount(), 0, "F7-T2 zero leaked sandboxes");
});

test("footer honors contextStyle, separator, pathDisplay depth, iconMode, and optional segment toggles", async () => {
	const sandbox = createTempSandbox("e2e-f7-options-");
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	try {
		const cwd = sandbox.mkdir("workspace/alpha/beta/gamma");
		const agentDir1 = sandbox.mkdir("agent1");
		const agentDir2 = sandbox.mkdir("agent2");

		writeZentuiConfig(agentDir1, {
			contextStyle: "text",
			separator: "dot",
			pathDisplay: { mode: "full", depth: 2 },
			icons: { mode: "ascii" },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: false,
				gitStatus: false,
				runtime: false,
				context: true,
				tokens: true,
				cost: true,
				username: true,
				time: true,
				sessionDuration: true,
			},
		});

		writeZentuiConfig(agentDir2, {
			contextStyle: "gauge",
			separator: "none",
			pathDisplay: { mode: "basename", depth: 0 },
			icons: { mode: "ascii" },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: false,
				gitStatus: false,
				runtime: false,
				context: true,
				tokens: true,
				cost: true,
			},
		});

		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDir1,
			cwd,
			trusted: false,
			contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver1.startSession("startup");
		const lines1 = driver1.renderFooter(140);
		assertLinesWithinWidth(lines1, 140, "F7-T3 driver1");
		assertNoNaNInAnsi(lines1, "F7-T3 driver1");
		const plain1 = stripAnsi(lines1[0]!);
		assert.ok(plain1.includes("…/beta/gamma"), `pathDisplay full depth 2: ${plain1}`);
		assert.ok(plain1.includes("50%/200k"), `contextStyle text: ${plain1}`);
		assert.equal(plain1.includes("["), false, "text-only contextStyle omits gauge brackets");
		assert.ok(plain1.includes(" · "), `dot separator: ${plain1}`);
		assert.ok(plain1.includes("up for "), `sessionDuration segment: ${plain1}`);
		assert.match(plain1, /\b\d{2}:\d{2}\b/, `time segment: ${plain1}`);
		assert.match(plain1, /\S+@\S+/, `username segment: ${plain1}`);

		await driver1.dispose();
		driver1 = undefined;

		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDir2,
			cwd,
			trusted: false,
			contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver2.startSession("startup");
		const lines2 = driver2.renderFooter(140);
		assertLinesWithinWidth(lines2, 140, "F7-T3 driver2");
		assertNoNaNInAnsi(lines2, "F7-T3 driver2");
		const plain2 = stripAnsi(lines2[0]!);
		assert.ok(plain2.includes("gamma"), `basename mode renders gamma: ${plain2}`);
		assert.equal(plain2.includes("…/beta"), false, "basename mode omits parent path");
		assert.ok(plain2.includes("[#####-----]"), `ASCII gauge-only at 50%: ${plain2}`);
		assert.equal(plain2.includes("50%/200k"), false, "gauge-only omits numeric ratio text");
		assert.equal(plain2.includes(" · "), false, "separator: none omits dot");
		assert.equal(plain2.includes(" › "), false, "separator: none omits chevron");

		// Cold subprocess verifying toHomePath ("~/proj/app" and "~") with pathDisplay: { mode: "full", depth: 0 }
		const fakeHome = sandbox.mkdir("fake-home");
		const projAppCwd = sandbox.mkdir("fake-home/proj/app");
		const homeAgentDir = sandbox.mkdir("agent-home");
		writeZentuiConfig(homeAgentDir, {
			footerFormat: "$cwd",
			pathDisplay: { mode: "full", depth: 0 },
		});
		const harnessUrl = pathToFileURL(resolve(REPO_ROOT, "e2e/helpers/pi-harness.ts")).href;
		const assertionsUrl = pathToFileURL(resolve(REPO_ROOT, "e2e/helpers/assertions.ts")).href;
		const homeScript = `
import { createPiHost } from ${JSON.stringify(harnessUrl)};
import { stripAnsi } from ${JSON.stringify(assertionsUrl)};

const driver = await createPiHost({
	extensions: ["zentui"],
	agentDir: ${JSON.stringify(homeAgentDir)},
	cwd: ${JSON.stringify(projAppCwd)},
	trusted: false,
});
try {
	await driver.startSession("startup");
	const subPlain = stripAnsi(driver.renderFooter(120)[0] ?? "").trim();
	driver.setCwd(${JSON.stringify(fakeHome)});
	driver.footerComponent?.invalidate();
	const rootPlain = stripAnsi(driver.renderFooter(120)[0] ?? "").trim();
	process.stdout.write(JSON.stringify({ subPlain, rootPlain }));
} finally {
	await driver.dispose();
}
`;
		const homeRes = runNodeWithHost(homeScript, {
			env: { ...CLEAR_TERMINAL_ENV, HOME: fakeHome, PI_CODING_AGENT_DIR: homeAgentDir },
			timeoutMs: 30_000,
		});
		assert.equal(homeRes.timedOut, false, "toHomePath subprocess must not time out");
		assert.equal(homeRes.status, 0, `toHomePath subprocess failed:\n${homeRes.stderr}\n${homeRes.stdout}`);
		const homeOut = JSON.parse(homeRes.stdout) as { subPlain: string; rootPlain: string };
		assert.equal(homeOut.subPlain, "~/proj/app", `expected ~/proj/app home abbreviation, got ${JSON.stringify(homeOut.subPlain)}`);
		assert.equal(homeOut.subPlain.includes(fakeHome), false, "raw HOME prefix must be collapsed to ~");
		assert.equal(homeOut.rootPlain, "~", `expected exact ~ for HOME root, got ${JSON.stringify(homeOut.rootPlain)}`);
	} finally {
		await driver2?.dispose();
		await driver1?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F7-T3");
	assert.equal(getActiveSandboxCount(), 0, "F7-T3 zero leaked sandboxes");
});

test("static footer preserves array identity across identical renders inside Pi Container and invalidates on state, width, or invalidate()", async () => {
	const sandbox = createTempSandbox("e2e-f7-cache-");
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: sandbox.mkdir("agent"),
			cwd: sandbox.mkdir("cwd"),
			trusted: false,
			gitBranch: "main",
			contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");
		const footer = driver.footerComponent;
		assert.ok(footer, "footer mounted");

		const first = assertIdentityCachedRender(footer, 100, "F7-T4 direct");
		assertNonMutatingRender(footer, 100, 120, "F7-T4 non-mutating");

		const container = new Container();
		container.addChild(footer);
		const c1 = container.render(100);
		const c2 = container.render(100);
		assert.strictEqual(c2, c1, "Pi Container identity cache hits on static footer");

		footer.invalidate();
		const afterInvalidate = footer.render(100);
		assert.notStrictEqual(afterInvalidate, first, "invalidate() clears static cache reference");
		assert.equal(afterInvalidate[0], first[0], "re-rendered static frame matches visual content");

		const wide = footer.render(120);
		assert.notStrictEqual(wide, afterInvalidate, "width change returns fresh array");
		assertLinesWithinWidth(wide, 120, "F7-T4 wide");

		driver.emitBranchChange("release/2.0");
		const afterBranch = footer.render(100);
		assert.ok(stripAnsi(afterBranch[0]!).includes("release/2.0"), "branch change updates footer immediately");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F7-T4");
	assert.equal(getActiveSandboxCount(), 0, "F7-T4 zero leaked sandboxes");
});

test("footerPulse animates while agent works, pauses on ui_prompt_start/end, stops on agent_end, and stays off for text-only $context", async (t: TestContext) => {
	const sandbox = createTempSandbox("e2e-f7-pulse-");
	let clock: FakeClock | undefined;
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	try {
		clock = useFakeClock(t);
		const cwd = sandbox.mkdir("cwd");
		const agentDir1 = sandbox.mkdir("agent1");
		const agentDir2 = sandbox.mkdir("agent2");

		writeZentuiConfig(agentDir1, {
			animations: { footerPulse: true },
			footerFormat: "$cwd $fill $context",
			contextStyle: "text+gauge",
			icons: { mode: "nerd" },
		});
		writeZentuiConfig(agentDir2, {
			animations: { footerPulse: true },
			footerFormat: "$context",
			contextStyle: "text",
			icons: { mode: "nerd" },
		});

		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDir1,
			cwd,
			trusted: false,
			contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver1.startSession("startup");
		clock.tick(20);

		const idleRenders = driver1.tui.requestRenderCount;
		clock.step(1_000, 250);
		assert.equal(driver1.tui.requestRenderCount, idleRenders, "zero pulse renders while idle");

		await driver1.emit("agent_start");
		const frameA = driver1.renderFooter(100)[0]!;
		clock.step(500, 250);
		const frameB = driver1.renderFooter(100)[0]!;
		assert.ok(driver1.tui.requestRenderCount > idleRenders, "pulse schedules renders while agent works");
		assert.notEqual(frameB, frameA, "pulse shifts ANSI phase across frames");
		assert.equal(stripAnsi(frameB), stripAnsi(frameA), "pulse keeps plain text identical");

		await driver1.emit("ui_prompt_start", { reason: "ui_prompt", kind: "custom" });
		const pausedRenders = driver1.tui.requestRenderCount;
		clock.step(750, 250);
		assert.equal(driver1.tui.requestRenderCount, pausedRenders, "pulse pauses during ui_prompt");

		await driver1.emit("ui_prompt_end", { reason: "ui_prompt", kind: "custom" });
		clock.step(500, 250);
		assert.ok(driver1.tui.requestRenderCount > pausedRenders, "pulse resumes after ui_prompt_end");

		await driver1.emit("agent_end", { messages: [] });
		const afterEnd = driver1.tui.requestRenderCount;
		clock.step(750, 250);
		assert.equal(driver1.tui.requestRenderCount, afterEnd, "pulse stops cleanly on agent_end");
		assertIdentityCachedRender(driver1.footerComponent!, 100, "F7-T5 post-agent_end static cache");

		await driver1.dispose();
		driver1 = undefined;

		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDir2,
			cwd,
			trusted: false,
			contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver2.startSession("startup");
		clock.tick(20);
		await driver2.emit("agent_start");
		const textOnlyRenders = driver2.tui.requestRenderCount;
		clock.step(1_000, 250);
		assert.equal(driver2.tui.requestRenderCount, textOnlyRenders, "no pulse timer for text-only $context");
	} finally {
		await driver2?.dispose();
		await driver1?.dispose();
		clock?.restore();
		sandbox.cleanup();
	}

	assertPrototypesStock("F7-T5");
	assert.equal(getActiveSandboxCount(), 0, "F7-T5 zero leaked sandboxes");
});

test("narrow widths, CJK paths, right-only footerFormat, and dual-side extension statuses never overflow column budget", async () => {
	const sandbox = createTempSandbox("e2e-f7-narrow-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("樱花工作区-long-project-name");
		writeZentuiConfig(agentDir, {
			extensionStatuses: {
				placements: { "left-ext": "left", "right-ext": "right" },
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			gitBranch: "feature/中文分支名称",
			contextUsage: { tokens: 90_000, contextWindow: 200_000, percent: 45 },
			extensionStatuses: {
				"left-ext": "LONG_LEFT_EXTENSION_STATUS_TEXT",
				"right-ext": "R1",
			},
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		for (const width of [25, 36, 48, 60, 80, 120] as const) {
			const lines = driver.renderFooter(width);
			assert.equal(lines.length, 1, `width ${width}: single line`);
			assertLinesWithinWidth(lines, width, `F7-T6 width ${width}`);
			assertNoNaNInAnsi(lines, `F7-T6 width ${width}`);
			assertSgrBalancedOrReset(lines[0]!, `F7-T6 width ${width}`);
			if (width === 48) {
				const plain48 = stripAnsi(lines[0]!);
				assert.ok(plain48.includes("45%/200k") && plain48.includes("$0.000"), `width 48 keeps right segments: ${plain48}`);
			}
		}

		// Exercise narrow expandedLeftBudget: pick a tight width where builtInLeft + 1 + builtInRight < innerWidth
		// and available === 7 so initial leftBudget === 0 (leftStatus drops), rightStatus "R1" fits with remaining === 2,
		// and expandedLeftBudget = Math.max(0, 2 - 3) = 0 prevents leftStatus from overflowing and truncating right built-ins.
		driver.setExtensionStatus("left-ext", undefined);
		driver.setExtensionStatus("right-ext", undefined);
		const wideBuiltInPlain = stripAnsi(driver.renderFooter(240)[0]!).trim();
		const splitIdx = wideBuiltInPlain.search(/\s{4,}/);
		assert.ok(splitIdx > 0, `wide built-in footer separates left and right areas: ${JSON.stringify(wideBuiltInPlain)}`);
		const builtInLeftWidth = visibleWidth(wideBuiltInPlain.slice(0, splitIdx));
		const builtInRightWidth = visibleWidth(wideBuiltInPlain.slice(splitIdx).trimStart());
		driver.setExtensionStatus("left-ext", "LONG_LEFT_EXTENSION_STATUS_TEXT");
		driver.setExtensionStatus("right-ext", "R1");

		const tightDualWidth = builtInLeftWidth + 1 + builtInRightWidth + 7 + 2;
		const tightDualLines = driver.renderFooter(tightDualWidth);
		assert.equal(tightDualLines.length, 1, "tight dual-side width renders single line");
		assertLinesWithinWidth(tightDualLines, tightDualWidth, "F7-T6 tight dual-side expandedLeftBudget");
		assertNoNaNInAnsi(tightDualLines, "F7-T6 tight dual-side expandedLeftBudget");
		assertSgrBalancedOrReset(tightDualLines[0]!, "F7-T6 tight dual-side expandedLeftBudget");
		const tightDualPlain = stripAnsi(tightDualLines[0]!);
		assert.ok(tightDualPlain.includes("R1"), `tight dual-side width retains rightStatus R1: ${tightDualPlain}`);
		assert.ok(
			tightDualPlain.includes("45%/200k") && tightDualPlain.includes("$0.000"),
			`tight dual-side width keeps right built-ins intact without overflow truncation: ${tightDualPlain}`,
		);
		assert.equal(
			tightDualPlain.includes("LONG_LEFT") || tightDualPlain.includes("L…"),
			false,
			`tight dual-side width drops leftStatus cleanly: ${tightDualPlain}`,
		);

		await driver.runCommand("zentui", 'format "$fill$context $tokens $cost"');
		const narrowRight = driver.renderFooter(25);
		assertLinesWithinWidth(narrowRight, 25, "F7-T6 right-only width 25");
		assertNoNaNInAnsi(narrowRight, "F7-T6 right-only width 25");
		assertSgrBalancedOrReset(narrowRight[0]!, "F7-T6 right-only width 25");
		const narrowPlain = stripAnsi(narrowRight[0]!);
		assert.ok(narrowPlain.trim().length > 0, "right-only narrow format is non-blank");
		assert.ok(narrowPlain.includes("45%/200k"), `right-only narrow format includes context: ${narrowPlain}`);
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F7-T6");
	assert.equal(getActiveSandboxCount(), 0, "F7-T6 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F8 — Gradient & Starship Style Rendering (5 tests)
// ---------------------------------------------------------------------------

test("Sakura gradient renders multi-stop truecolor transitions across footer cwd and linear frame borders with coalesced ANSI", async () => {
	const sandbox = createTempSandbox("e2e-f8-gradient-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("sakura-cyberdeck-workspace");
		writeZentuiConfig(agentDir, {
			footerFormat: "$cwd $fill $context",
			contextStyle: "text+gauge",
			icons: { mode: "nerd" },
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			theme: loadPackTheme("truecolor"),
			contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const footerLines = driver.renderFooter(100);
		const editor = driver.createEditor({ text: "hello" });
		const editorLines = editor.render(80);

		assertTruecolorOnly(footerLines, "F8-T1 footer");
		assertTruecolorOnly([editorLines[0]!], "F8-T1 editor top border");
		assertNoNaNInAnsi(footerLines, "F8-T1 footer");
		assertSgrBalancedOrReset(footerLines[0]!, "F8-T1 footer");
		assertSgrBalancedOrReset(editorLines[0]!, "F8-T1 editor top border");

		const footerCwdEnd = footerLines[0]!.indexOf("\x1b[0m");
		assert.ok(footerCwdEnd > 0, "footer cwd ends with SGR reset");
		const footerCwdPrefix = footerLines[0]!.slice(0, footerCwdEnd);
		const footerRgbs = extractTruecolorFg(footerCwdPrefix);
		assert.ok(footerRgbs.length >= 5, "footer cwd emits >= 5 truecolor gradient steps");
		assert.deepEqual(footerRgbs[0], [242, 167, 198], "footer cwd starts with Sakura pink #F2A7C6");
		const distinctFooterRgbs = new Set(footerRgbs.map((rgb) => rgb.join(",")));
		assert.ok(distinctFooterRgbs.size >= 5, "footer cwd spans >= 5 distinct RGB stops");
		assert.deepEqual(footerRgbs[footerRgbs.length - 1], [159, 211, 242], "footer cwd finishes at Sky #9FD3F2");

		const topBorder = editorLines[0]!;
		const borderRgbs = extractTruecolorFg(topBorder);
		assert.ok(borderRgbs.length >= 5, "editor top border has multi-stop gradient");
		assert.deepEqual(borderRgbs[0], [242, 167, 198], "editor top hairline starts with Sakura pink #F2A7C6");
		assert.deepEqual(
			borderRgbs[borderRgbs.length - 1],
			[159, 211, 242],
			"editor top hairline ends with Sky #9FD3F2",
		);
		const wideTopBorder = editor.render(200)[0]!;
		assertLinesWithinWidth([wideTopBorder], 200, "F8-T1 wide editor top border");
		assertTruecolorOnly([wideTopBorder], "F8-T1 wide editor top border");
		assertSgrBalancedOrReset(wideTopBorder, "F8-T1 wide editor top border");
		const wideRgbCount = (wideTopBorder.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []).length;
		assert.ok(
			wideRgbCount >= 20 && wideRgbCount < 180,
			`wide truecolor border coalesces repeated adjacent RGB cells (expected 20..179 sequences across 200 cols, got ${wideRgbCount})`,
		);
		assert.doesNotMatch(
			wideTopBorder,
			/(\x1b\[38;2;\d+;\d+;\d+m)─(?:\x1b\[(?:0|39)m)?\1/,
			"coalesces consecutive identical truecolor sequences across adjacent ─ cells on wide editor border",
		);

		const selector = driver.createSelector("model", { bordered: true });
		const selectorTopBorder = selector.render(80)[0]!;
		assertTruecolorOnly([selectorTopBorder], "F8-T1 selector border");
		assertSgrBalancedOrReset(selectorTopBorder, "F8-T1 selector border");
		const frameRgbs = extractTruecolorFg(selectorTopBorder);
		assert.ok(frameRgbs.length >= 5, "selector top border has multi-stop linear gradient");
		assert.deepEqual(frameRgbs[0], [242, 167, 198], "selector border starts with Sakura pink #F2A7C6");
		assert.deepEqual(
			frameRgbs[frameRgbs.length - 1],
			[159, 211, 242],
			"selector border finishes at Sky #9FD3F2",
		);
		assert.doesNotMatch(
			selectorTopBorder,
			/(\x1b\[38;2;\d+;\d+;\d+m)─(?:\x1b\[(?:0|39)m)?\1/,
			"coalesces consecutive identical truecolor sequences across adjacent ─ cells on selector border",
		);
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F8-T1");
	assert.equal(getActiveSandboxCount(), 0, "F8-T1 zero leaked sandboxes");
});

test("Macaron 10-cell context gauge transitions cleanly across normal, warning, and error threshold tiers with single-run track", async () => {
	const sandbox = createTempSandbox("e2e-f8-gauge-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");
		writeZentuiConfig(agentDir, {
			footerFormat: "$context",
			contextStyle: "text+gauge",
			contextThresholds: { warning: 70, error: 90 },
			icons: { mode: "nerd" },
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			theme: loadPackTheme("truecolor"),
			contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const normalLine = driver.renderFooter(80)[0]!;
		assertTruecolorOnly(normalLine, "F8-T2 normal");
		assertNoNaNInAnsi(normalLine, "F8-T2 normal");
		assertSgrBalancedOrReset(normalLine, "F8-T2 normal");
		assert.ok(stripAnsi(normalLine).includes("[████░░░░░░] 40%/200k"));
		assert.ok(
			normalLine.includes("\x1b[38;2;180;168;184m░░░░░░\x1b[39m"),
			"normal gauge paints 6-cell unfilled track in one contiguous ANSI span",
		);
		const normalFilledSection = normalLine.slice(0, normalLine.indexOf("░"));
		const normalFilledDistinct = new Set(extractTruecolorFg(normalFilledSection).map((c) => c.join(",")));
		assert.ok(normalFilledDistinct.size >= 2, "normal filled gauge uses multi-stop Sakura spectrum");

		driver.setContextUsage({ tokens: 150_000, contextWindow: 200_000, percent: 75 });
		driver.setLeafId("leaf-75");
		await driver.emit("turn_end");
		const warningLine = driver.renderFooter(80)[0]!;
		assertTruecolorOnly(warningLine, "F8-T2 warning");
		assertNoNaNInAnsi(warningLine, "F8-T2 warning");
		assertSgrBalancedOrReset(warningLine, "F8-T2 warning");
		assert.ok(stripAnsi(warningLine).includes("[████████░░] 75%/200k"));
		assert.ok(warningLine.includes("38;2;243;217;139m"), "warning text uses butter #F3D98B");
		assert.ok(
			warningLine.includes("\x1b[38;2;180;168;184m░░\x1b[39m"),
			"warning gauge paints 2-cell unfilled track in one call",
		);
		const warningFilledEnd = warningLine.indexOf("\x1b[39m");
		assert.ok(warningFilledEnd > 0);
		const warningFilledRgbs = extractTruecolorFg(warningLine.slice(warningLine.indexOf("["), warningFilledEnd));
		assert.ok(warningFilledRgbs.length >= 4, "warning gauge keeps multi-stop Sakura Macaron gradient");
		assert.ok(
			warningFilledRgbs[0]![0]! > warningFilledRgbs[0]![2]!,
			`warning gauge starts sakura pink, got (${warningFilledRgbs[0]!.join(",")})`,
		);
		assert.ok(
			warningFilledRgbs.at(-1)![2]! > warningFilledRgbs.at(-1)![0]!,
			`warning gauge ends sky blue, got (${warningFilledRgbs.at(-1)!.join(",")})`,
		);

		driver.setContextUsage({ tokens: 190_000, contextWindow: 200_000, percent: 95 });
		driver.setLeafId("leaf-95");
		await driver.emit("turn_end");
		const errorLine = driver.renderFooter(80)[0]!;
		assertTruecolorOnly(errorLine, "F8-T2 error");
		assertNoNaNInAnsi(errorLine, "F8-T2 error");
		assertSgrBalancedOrReset(errorLine, "F8-T2 error");
		assert.ok(stripAnsi(errorLine).includes("[██████████] 95%/200k"));
		assert.equal(errorLine.includes("░"), false, "95% error gauge has zero unfilled cells");
		assert.ok(errorLine.includes("38;2;255;143;163m"), "error text uses coral #FF8FA3");
		const errorFilledRgbs = extractTruecolorFg(errorLine.slice(errorLine.indexOf("["), errorLine.indexOf("]")));
		assert.ok(errorFilledRgbs.length >= 4, "error gauge keeps multi-stop Sakura Macaron gradient");
		assert.ok(
			errorFilledRgbs[0]![0]! > errorFilledRgbs[0]![2]!,
			`error gauge starts sakura pink, got (${errorFilledRgbs[0]!.join(",")})`,
		);
		assert.ok(
			errorFilledRgbs.at(-1)![2]! > errorFilledRgbs.at(-1)![0]!,
			`error gauge ends sky blue, got (${errorFilledRgbs.at(-1)!.join(",")})`,
		);
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F8-T2");
	assert.equal(getActiveSandboxCount(), 0, "F8-T2 zero leaked sandboxes");
});

test("Starship color specs support modifiers (bold, dim, italic, underline), named/256/hex colors, fg:/bg:, and mixed bg: + theme tokens", async () => {
	const sandbox = createTempSandbox("e2e-f8-specs-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");
		writeZentuiConfig(agentDir, {
			footerFormat: "$git_branch $tokens $cost $time",
			colorSources: { starship: "terminal" },
			icons: { mode: "ascii" },
			colors: {
				gitBranch: "bold italic underline #12AB34",
				tokens: "dim 208",
				cost: "fg:bright-cyan bg:#102030",
				time: "bg:#221133 accent",
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd,
			trusted: false,
			gitBranch: "spec-test",
			theme: loadPackTheme("truecolor"),
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const lines = driver.renderFooter(140);
		const raw = lines[0]!;
		const plain = stripAnsi(raw);
		assert.ok(plain.includes("spec-test"));
		assert.ok(plain.includes("↑0 ↓0"));
		assert.ok(plain.includes("$0.000"));
		assert.match(plain, /\b\d{2}:\d{2}\b/);

		assert.ok(raw.includes("\x1b[1;3;4;38;2;18;171;52m"), "bold italic underline #12AB34");
		assert.ok(raw.includes("\x1b[2;38;5;208m"), "dim 208");
		assert.ok(raw.includes("\x1b[96;48;2;16;32;48m"), "fg:bright-cyan bg:#102030");
		assert.ok(raw.includes("\x1b[48;2;34;17;51m"), "mixed bg:#221133 background preserved");
		assert.ok(raw.includes("\x1b[38;2;242;167;198m"), "mixed theme token 'accent' foreground preserved");

		assertNoNaNInAnsi(lines, "F8-T3");
		assertSgrBalancedOrReset(raw, "F8-T3");
		assertLinesWithinWidth(lines, 140, "F8-T3");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F8-T3");
	assert.equal(getActiveSandboxCount(), 0, "F8-T3 zero leaked sandboxes");
});

test("colorSources.starship switches named and dim colors between terminal palette and Pi theme tokens while preserving explicit hex colors", async () => {
	const sandbox = createTempSandbox("e2e-f8-sources-");
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	try {
		const cwd = sandbox.mkdir("cwd");
		const agent1 = sandbox.mkdir("agent1");
		const agent2 = sandbox.mkdir("agent2");

		const shared = {
			footerFormat: "$tokens $cost $time",
			icons: { mode: "ascii" },
			colors: { tokens: "bold green", cost: "#F3D98B", time: "dim" },
		};
		writeZentuiConfig(agent1, { ...shared, colorSources: { starship: "terminal" } });
		writeZentuiConfig(agent2, { ...shared, colorSources: { starship: "theme" } });

		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agent1,
			cwd,
			trusted: false,
			theme: loadPackTheme("truecolor"),
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver1.startSession("startup");
		const termLine = driver1.renderFooter(100)[0]!;
		assertNoNaNInAnsi(termLine, "F8-T4 terminal");
		assertSgrBalancedOrReset(termLine, "F8-T4 terminal");
		assert.ok(termLine.includes("\x1b[1;32m"), "terminal mode maps bold green to ANSI 1;32");
		assert.ok(termLine.includes("\x1b[2m"), "terminal mode maps dim to ANSI 2");
		assert.ok(termLine.includes("\x1b[38;2;243;217;139m"), "terminal mode preserves explicit hex #F3D98B");

		await driver1.dispose();
		driver1 = undefined;

		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agent2,
			cwd,
			trusted: false,
			theme: loadPackTheme("truecolor"),
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver2.startSession("startup");
		const themeLine = driver2.renderFooter(100)[0]!;
		assertNoNaNInAnsi(themeLine, "F8-T4 theme");
		assertSgrBalancedOrReset(themeLine, "F8-T4 theme");
		const expectedThemeTokens = driver2.ctx.ui.theme.bold(driver2.ctx.ui.theme.fg("success", "↑0 ↓0"));
		assert.ok(themeLine.includes(expectedThemeTokens), "theme mode styles bold green via theme.bold(theme.fg('success', ...))");
		assert.ok(themeLine.includes("\x1b[38;2;174;229;197m"), "theme mode maps green to sakura success (#AEE5C5)");
		assert.equal(themeLine.includes("\x1b[1;32m"), false, "theme mode does not emit raw ANSI green");
		assert.ok(themeLine.includes("\x1b[38;2;135;124;143m"), "theme mode maps dim to sakura dim (#877C8F)");
		assert.ok(themeLine.includes("\x1b[38;2;243;217;139m"), "theme mode preserves explicit hex #F3D98B");
	} finally {
		await driver2?.dispose();
		await driver1?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F8-T4");
	assert.equal(getActiveSandboxCount(), 0, "F8-T4 zero leaked sandboxes");
});

test("Sakura gradient and Macaron gauge degrade cleanly across 256color mode and NO_COLOR mode with zero NaN or malformed ANSI", async () => {
	const sandbox = createTempSandbox("e2e-f8-degrade-");
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	let driver3: PiHostDriver | undefined;
	try {
		const cwd = sandbox.mkdir("sakura-color-modes");
		const agent1 = sandbox.mkdir("agent1");
		const agent2 = sandbox.mkdir("agent2");
		const agent3 = sandbox.mkdir("agent3");
		const sharedConfig = {
			footerFormat: "$cwd $fill $context",
			contextStyle: "text+gauge",
			icons: { mode: "nerd" },
		};
		writeZentuiConfig(agent1, sharedConfig);
		writeZentuiConfig(agent2, sharedConfig);
		writeZentuiConfig(agent3, sharedConfig);

		// Run NO_COLOR -> 256color -> truecolor so module-level colorMode always finishes restored to "truecolor".
		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agent1,
			cwd,
			trusted: false,
			theme: createNoColorTheme(),
			env: { ...CLEAR_TERMINAL_ENV, NO_COLOR: "1" },
			contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 },
		});
		await driver1.startSession("startup");
		const footerLinesNoColor = driver1.renderFooter(100);
		assertZeroAnsi(footerLinesNoColor, { label: "F8-T5 NO_COLOR footer" });
		assert.ok(footerLinesNoColor[0]!.includes("sakura-color-modes"));
		assert.ok(footerLinesNoColor[0]!.includes("[█████░░░░░] 50%/200k"));
		assertLinesWithinWidth(footerLinesNoColor, 100, "F8-T5 NO_COLOR footer");

		await driver1.dispose();
		driver1 = undefined;

		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agent2,
			cwd,
			trusted: false,
			theme: loadPackTheme("256color"),
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 },
		});
		await driver2.startSession("startup");
		const footerLines256 = driver2.renderFooter(100);
		const editorLines256 = driver2.createEditor({ text: "hello" }).render(80);
		const border256 = editorLines256[0]!;
		assert256ColorOnly(footerLines256, "F8-T5 256color footer");
		assert256ColorOnly([border256], "F8-T5 256color editor top border");
		assert.ok(stripAnsi(footerLines256[0]!).includes("[█████░░░░░] 50%/200k"));
		assertSgrBalancedOrReset(footerLines256[0]!, "F8-T5 256color footer");
		const seq256Count = (border256.match(/\x1b\[38;5;\d+m/g) ?? []).length;
		assert.ok(
			seq256Count >= 2 && seq256Count <= 30,
			`256-color border coalesces 80 cells into <= 30 ANSI spans, got ${seq256Count}`,
		);
		assert.doesNotMatch(
			border256,
			/(\x1b\[38;5;\d+m)─(?:\x1b\[(?:0|39)m)?\1/,
			"coalesces consecutive identical 256-color sequences across adjacent ─ cells on editor border",
		);

		await driver2.dispose();
		driver2 = undefined;

		driver3 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agent3,
			cwd,
			trusted: false,
			theme: loadPackTheme("truecolor"),
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 },
		});
		await driver3.startSession("startup");
		const footerLinesTruecolor = driver3.renderFooter(100);
		assertTruecolorOnly(footerLinesTruecolor, "F8-T5 truecolor recovery footer");
		assertLinesWithinWidth(footerLinesTruecolor, 100, "F8-T5 truecolor recovery footer");
	} finally {
		await driver3?.dispose();
		await driver2?.dispose();
		await driver1?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F8-T5");
	assert.equal(getActiveSandboxCount(), 0, "F8-T5 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F9 — Non-Blocking Async Project Probes (6 tests, REAL CLOCK ONLY!)
// ---------------------------------------------------------------------------

test("real git repository probe reports branch, dirty status glyphs, stash, ahead/behind counts, and line metrics", async () => {
	const sandbox = createTempSandbox("e2e-f9-git-full-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const repo = createGitRepo(sandbox, {
			branch: "feat/probes",
			initialFiles: { "app.txt": "line1\nline2\nline3\n" },
			modified: { "app.txt": "line1\nchanged\nadded1\nadded2\n" },
			staged: { "staged.txt": "hello\n" },
			untracked: { "new.txt": "untracked\n" },
			stash: true,
			ahead: 2,
			behind: 1,
		});
		writeZentuiConfig(agentDir, {
			icons: { mode: "ascii" },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: true,
				gitStatus: true,
				gitCounts: true,
				gitMetrics: true,
				runtime: false,
				context: false,
				tokens: false,
				cost: false,
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: repo.cwd,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		await driver.waitForCondition(
			() => {
				const p = stripAnsi(driver!.renderFooter(140)[0]!);
				return p.includes("feat/probes") && p.includes("[$1!+?^2v1]") && p.includes("+4 −2");
			},
			{ timeoutMs: 5_000, label: "real git status & metrics probe" },
		);

		const lines = driver.renderFooter(140);
		const plain = stripAnsi(lines[0]!);
		assert.ok(plain.includes("on * feat/probes"), `expected branch segment: ${plain}`);
		assert.ok(plain.includes("[$1!+?^2v1]"), `expected exact glyph order [$1!+?^2v1]: ${plain}`);
		assert.ok(plain.includes("+4 −2"), `expected numstat +4 −2: ${plain}`);
		assertLinesWithinWidth(lines, 140, "F9-T1");
		assertNoNaNInAnsi(lines, "F9-T1");
		assertSgrBalancedOrReset(lines[0]!, "F9-T1");

		// Remaining git status glyphs: deleted (✘), renamed (»), and conflict (=) in nerd/unicode mode
		const delRenRepo = createGitRepo(sandbox, {
			dir: "repo-del-ren",
			branch: "feat/del-ren",
			deleted: ["removed.txt"],
			renamed: [["old-name.txt", "new-name.txt"]],
		});
		const conflictRepo = createGitRepo(sandbox, {
			dir: "repo-conflict",
			branch: "feat/conflict",
			conflict: true,
		});

		writeZentuiConfig(agentDir, {
			icons: { mode: "nerd" },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: true,
				gitStatus: true,
				gitCounts: false,
				gitMetrics: false,
				runtime: false,
				context: false,
				tokens: false,
				cost: false,
			},
		});
		driver.setCwd(delRenRepo.cwd);
		await driver.startSession("reload");
		await driver.waitForCondition(
			() => {
				const p = stripAnsi(driver!.renderFooter(140)[0] ?? "");
				return p.includes("feat/del-ren") && p.includes("✘") && p.includes("»");
			},
			{ timeoutMs: 5_000, label: "deleted ✘ and renamed » git glyphs" },
		);
		const delRenLines = driver.renderFooter(140);
		const delRenPlain = stripAnsi(delRenLines[0]!);
		assert.ok(delRenPlain.includes("✘"), `expected deleted glyph ✘ in: ${delRenPlain}`);
		assert.ok(delRenPlain.includes("»"), `expected renamed glyph » in: ${delRenPlain}`);
		assertLinesWithinWidth(delRenLines, 140, "F9-T1 del-ren");
		assertNoNaNInAnsi(delRenLines, "F9-T1 del-ren");
		assertSgrBalancedOrReset(delRenLines[0]!, "F9-T1 del-ren");

		driver.setCwd(conflictRepo.cwd);
		await driver.emit("agent_end", { messages: [] });
		await driver.waitForCondition(
			() => {
				const p = stripAnsi(driver!.renderFooter(140)[0] ?? "");
				return p.includes("feat/conflict") && p.includes("=");
			},
			{ timeoutMs: 5_000, label: "conflict = git glyph" },
		);
		const conflictLines = driver.renderFooter(140);
		const conflictPlain = stripAnsi(conflictLines[0]!);
		assert.ok(conflictPlain.includes("="), `expected conflict glyph = in: ${conflictPlain}`);
		assertLinesWithinWidth(conflictLines, 140, "F9-T1 conflict");
		assertNoNaNInAnsi(conflictLines, "F9-T1 conflict");
		assertSgrBalancedOrReset(conflictLines[0]!, "F9-T1 conflict");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F9-T1");
	assert.equal(getActiveSandboxCount(), 0, "F9-T1 zero leaked sandboxes");
});

test("real git detached HEAD with exact tag and async git operation states (REBASING step progress and MERGING)", async () => {
	const sandbox = createTempSandbox("e2e-f9-git-states-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const detachedRepo = createGitRepo(sandbox, {
			dir: "repo-detached",
			branch: "main",
			tag: "v2.4.0",
			detached: true,
		});
		const rebaseRepo = createGitRepo(sandbox, {
			dir: "repo-rebase",
			branch: "main",
			operationState: "rebase-merge",
			rebaseStep: { current: 2, total: 5 },
		});
		const mergeRepo = createGitRepo(sandbox, {
			dir: "repo-merge",
			branch: "main",
			operationState: "merge",
		});

		writeZentuiConfig(agentDir, {
			icons: { mode: "ascii" },
			gitCommit: { hashLength: 7, onlyDetached: true, showTag: true },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: true,
				gitStatus: true,
				gitCommit: true,
				runtime: false,
				context: false,
				tokens: false,
				cost: false,
			},
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: detachedRepo.cwd,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		await driver.waitForCondition(
			() => stripAnsi(driver!.renderFooter(140)[0]!).includes("v2.4.0"),
			{ timeoutMs: 5_000, label: "detached tag probe" },
		);
		const detachedLines = driver.renderFooter(140);
		const detachedPlain = stripAnsi(detachedLines[0]!);
		assert.ok(detachedPlain.includes("on * HEAD"), `expected detached HEAD: ${detachedPlain}`);
		assert.ok(detachedPlain.includes(detachedRepo.headOid!.slice(0, 7)), `expected 7-char hash: ${detachedPlain}`);
		assert.ok(detachedPlain.includes("v2.4.0"), `expected exact tag v2.4.0: ${detachedPlain}`);
		assertLinesWithinWidth(detachedLines, 140, "F9-T2 detached");
		assertNoNaNInAnsi(detachedLines, "F9-T2 detached");

		driver.setCwd(rebaseRepo.cwd);
		await driver.emit("agent_end", { messages: [] });
		await driver.waitForCondition(
			() => stripAnsi(driver!.renderFooter(140)[0]!).includes("REBASING 2/5"),
			{ timeoutMs: 5_000, label: "REBASING 2/5 probe" },
		);
		const rebaseLines = driver.renderFooter(140);
		const rebasePlain = stripAnsi(rebaseLines[0]!);
		assert.ok(rebasePlain.includes("REBASING 2/5"));
		assert.equal(rebasePlain.includes("v2.4.0"), false);
		assertLinesWithinWidth(rebaseLines, 140, "F9-T2 rebase");
		assertNoNaNInAnsi(rebaseLines, "F9-T2 rebase");

		driver.setCwd(mergeRepo.cwd);
		await driver.emit("agent_end", { messages: [] });
		await driver.waitForCondition(
			() => stripAnsi(driver!.renderFooter(140)[0]!).includes("MERGING"),
			{ timeoutMs: 5_000, label: "MERGING probe" },
		);
		const mergeLines = driver.renderFooter(140);
		const mergePlain = stripAnsi(mergeLines[0]!);
		assert.ok(mergePlain.includes("MERGING"));
		assert.equal(mergePlain.includes("REBASING"), false);
		assertLinesWithinWidth(mergeLines, 140, "F9-T2 merge");
		assertNoNaNInAnsi(mergeLines, "F9-T2 merge");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F9-T2");
	assert.equal(getActiveSandboxCount(), 0, "F9-T2 zero leaked sandboxes");
});

test("bare git repository is handled cleanly without spurious [git n/a] error", async () => {
	const sandbox = createTempSandbox("e2e-f9-bare-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const workRepo = createGitRepo(sandbox, {
			dir: "work-repo",
			branch: "seed-branch",
			modified: { "README.md": "dirty\n" },
		});
		const bareRepo = createGitRepo(sandbox, {
			dir: "bare-repo.git",
			bare: true,
			branch: "main",
			initialCommit: true,
		});
		// Sentinel package.json provides a deterministic completion signal for the bare-repo refresh batch
		writeFileSync(join(bareRepo.dir, "package.json"), JSON.stringify({ name: "bare-sentinel", version: "8.8.8" }), "utf8");

		writeZentuiConfig(agentDir, {
			icons: { mode: "ascii" },
			footerFormat: "$cwd $git_branch $git_status $package",
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: workRepo.cwd,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		await driver.waitForCondition(
			() => {
				const p = stripAnsi(driver!.renderFooter(140)[0]!);
				return p.includes("seed-branch") && p.includes("[!]");
			},
			{ timeoutMs: 5_000, label: "work-repo probe" },
		);

		driver.setCwd(bareRepo.cwd);
		await driver.emit("agent_end", { messages: [] });
		await driver.waitForCondition(
			() => stripAnsi(driver!.renderFooter(140)[0]!).includes("8.8.8"),
			{ timeoutMs: 5_000, label: "bare-repo refresh settled" },
		);

		const bareLines = driver.renderFooter(140);
		const barePlain = stripAnsi(bareLines[0]!);
		assert.ok(barePlain.includes("bare-repo.git") && barePlain.includes("is pkg 8.8.8"), `bare plain: ${barePlain}`);
		assert.equal(barePlain.includes("seed-branch"), false, "previous work-tree branch cleared");
		assert.equal(barePlain.includes("[git n/a]"), false, "bare repo MUST NOT display spurious [git n/a] error");
		assertLinesWithinWidth(bareLines, 140, "F9-T3");
		assertNoNaNInAnsi(bareLines, "F9-T3");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F9-T3");
	assert.equal(getActiveSandboxCount(), 0, "F9-T3 zero leaked sandboxes");
});

test("runtime probe enforces priority (bun > nodejs), Python python3-to-python fallback, and pin-file mtime cache refresh", async () => {
	const sandbox = createTempSandbox("e2e-f9-runtime-");
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	try {
		const agentDir1 = sandbox.mkdir("agent1");
		const agentDir2 = sandbox.mkdir("agent2");
		const bunProj = createProjectDir(sandbox, {
			dir: "bun-proj",
			packageJson: { name: "app", version: "1.0.0" },
			bunLock: true,
		});
		const bunShim = createToolShimBin(sandbox, { bun: 'echo "1.2.3"' }, { dir: "bin-bun" });

		const pyProj = createProjectDir(sandbox, {
			dir: "py-proj",
			pyprojectToml: { name: "pyapp", version: "2.3.4" },
			pinFiles: { ".python-version": "3.12.7\n" },
		});
		const pyShim = createToolShimBin(
			sandbox,
			{ python: 'IFS= read -r ver < .python-version; printf "Python %s\\n" "$ver"' },
			{ dir: "bin-py" },
		);

		writeZentuiConfig(agentDir1, {
			icons: { mode: "ascii" },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: false,
				gitStatus: false,
				runtime: true,
				context: false,
				tokens: false,
				cost: false,
			},
		});
		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDir1,
			cwd: bunProj.dir,
			env: bunShim.env({ ...CLEAR_TERMINAL_ENV }),
		});
		await driver1.startSession("startup");
		await driver1.waitForCondition(
			() => stripAnsi(driver1!.renderFooter(120)[0]!).includes("via bun v1.2.3"),
			{ timeoutMs: 5_000, label: "bun priority probe" },
		);
		const bunLines = driver1.renderFooter(120);
		const bunPlain = stripAnsi(bunLines[0]!);
		assert.ok(bunPlain.includes("via bun v1.2.3"));
		assert.equal(bunPlain.includes("via node"), false, "bun.lock priority beats package.json nodejs");
		assertLinesWithinWidth(bunLines, 120, "F9-T4 bun");
		assertNoNaNInAnsi(bunLines, "F9-T4 bun");

		await driver1.dispose();
		driver1 = undefined;

		writeZentuiConfig(agentDir2, {
			icons: { mode: "ascii" },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: false,
				gitStatus: false,
				runtime: true,
				packageVersion: true,
				context: false,
				tokens: false,
				cost: false,
			},
		});
		// python3 is absent from PATH; ONLY python exists in pyShim.binDir
		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDir2,
			cwd: pyProj.dir,
			env: { ...CLEAR_TERMINAL_ENV, PATH: pyShim.binDir },
		});
		await driver2.startSession("startup");
		await driver2.waitForCondition(
			() => {
				const p = stripAnsi(driver2!.renderFooter(120)[0]!);
				return p.includes("via py v3.12.7") && p.includes("is pkg 2.3.4");
			},
			{ timeoutMs: 5_000, label: "python fallback probe" },
		);
		const pyInitial = driver2.renderFooter(120);
		assertLinesWithinWidth(pyInitial, 120, "F9-T4 py initial");
		assertNoNaNInAnsi(pyInitial, "F9-T4 py initial");

		const pinPath = pyProj.path(".python-version");
		writeFileSync(pinPath, "3.13.1\n", "utf8");
		const bumped = new Date(Date.now() + 3_000);
		utimesSync(pinPath, bumped, bumped);

		await driver2.startSession("reload");
		await driver2.waitForCondition(
			() => stripAnsi(driver2!.renderFooter(120)[0]!).includes("via py v3.13.1"),
			{ timeoutMs: 5_000, label: "pin-file mtime refresh" },
		);
		const pyUpdated = driver2.renderFooter(120);
		assert.ok(stripAnsi(pyUpdated[0]!).includes("via py v3.13.1"));
		assertLinesWithinWidth(pyUpdated, 120, "F9-T4 py updated");
		assertNoNaNInAnsi(pyUpdated, "F9-T4 py updated");

		await driver2.dispose();
		driver2 = undefined;

		// Remaining 4 runtimes: deno (deno.json), golang (go.mod), ruby (Gemfile), java (pom.xml, stderr version output)
		const denoProj = createProjectDir(sandbox, { dir: "rt-deno", denoJson: { tasks: {} } });
		const goProj = createProjectDir(sandbox, { dir: "rt-go", goMod: "module example.com/sakura\n\ngo 1.23\n" });
		const rubyProj = createProjectDir(sandbox, { dir: "rt-ruby", files: { Gemfile: 'source "https://rubygems.org"\n' } });
		const javaProj = createProjectDir(sandbox, { dir: "rt-java", files: { "pom.xml": "<project></project>\n" } });
		const multiRuntimeShim = createToolShimBin(
			sandbox,
			{
				deno: 'printf "deno 2.1.4 (stable, release, x86_64-unknown-linux-gnu)\\n"',
				go: 'printf "go version go1.23.4 linux/amd64\\n"',
				ruby: 'printf "ruby 3.3.6 (2024-11-05 revision 75015d4c1f) [x86_64-linux]\\n"',
				java: 'printf \'openjdk version "21.0.5" 2024-10-15\\nOpenJDK Runtime Environment (build 21.0.5+11)\\n\' >&2',
			},
			{ dir: "bin-multi-rt" },
		);
		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agentDir1,
			cwd: denoProj.dir,
			env: { ...CLEAR_TERMINAL_ENV, PATH: multiRuntimeShim.binDir },
		});
		await driver2.startSession("startup");
		const runtimeChecks: ReadonlyArray<{ dir: string; expected: string; prev?: string; label: string }> = [
			{ dir: denoProj.dir, expected: "via deno v2.1.4", label: "deno" },
			{ dir: goProj.dir, expected: "via go v1.23.4", prev: "2.1.4", label: "golang" },
			{ dir: rubyProj.dir, expected: "via rb v3.3.6", prev: "1.23.4", label: "ruby" },
			{ dir: javaProj.dir, expected: "via java v21.0.5", prev: "3.3.6", label: "java" },
		];
		for (let i = 0; i < runtimeChecks.length; i += 1) {
			const check = runtimeChecks[i]!;
			if (i > 0) {
				driver2.setCwd(check.dir);
				await driver2.emit("agent_end", { messages: [] });
			}
			await driver2.waitForCondition(
				() => stripAnsi(driver2!.renderFooter(120)[0] ?? "").includes(check.expected),
				{ timeoutMs: 5_000, label: `runtime ${check.label} probe` },
			);
			const rtLines = driver2.renderFooter(120);
			const rtPlain = stripAnsi(rtLines[0]!);
			assert.ok(rtPlain.includes(check.expected), `${check.label}: expected ${check.expected}, got ${rtPlain}`);
			if (check.prev) {
				assert.equal(rtPlain.includes(check.prev), false, `${check.label}: clears previous version ${check.prev}`);
			}
			assertLinesWithinWidth(rtLines, 120, `F9-T4 ${check.label}`);
			assertNoNaNInAnsi(rtLines, `F9-T4 ${check.label}`);
			assertSgrBalancedOrReset(rtLines[0]!, `F9-T4 ${check.label}`);
		}
	} finally {
		await driver2?.dispose();
		await driver1?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F9-T4");
	assert.equal(getActiveSandboxCount(), 0, "F9-T4 zero leaked sandboxes");
});

test("package version probe parses package.json, Cargo.toml workspace inheritance, pyproject.toml poetry, and composer.json", async () => {
	const sandbox = createTempSandbox("e2e-f9-pkgver-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const nodeProj = createProjectDir(sandbox, {
			dir: "p-node",
			packageJson: { name: "web", version: "v4.2.1" },
		});
		const rustWsProj = createProjectDir(sandbox, {
			dir: "p-rust",
			cargoToml: { name: "my-crate", workspaceVersion: "0.9.5" },
		});
		const poetryProj = createProjectDir(sandbox, {
			dir: "p-py",
			pyprojectToml: { name: "ml-lib", version: "1.8.0", poetry: true },
		});
		const phpProj = createProjectDir(sandbox, {
			dir: "p-php",
			composerJson: { name: "acme/pkg", version: "3.0.2" },
		});

		writeZentuiConfig(agentDir, {
			icons: { mode: "ascii" },
			footerFormat: "$cwd $package [$package_version]",
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			cwd: nodeProj.dir,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const sequence: ReadonlyArray<{ dir: string; expected: string; prev?: string; label: string }> = [
			{ dir: nodeProj.dir, expected: "is pkg 4.2.1 [4.2.1]", label: "package.json" },
			{ dir: rustWsProj.dir, expected: "is pkg 0.9.5 [0.9.5]", prev: "4.2.1", label: "Cargo.toml workspace" },
			{ dir: poetryProj.dir, expected: "is pkg 1.8.0 [1.8.0]", prev: "0.9.5", label: "pyproject.toml poetry" },
			{ dir: phpProj.dir, expected: "is pkg 3.0.2 [3.0.2]", prev: "1.8.0", label: "composer.json" },
		];

		for (let i = 0; i < sequence.length; i += 1) {
			const step = sequence[i]!;
			if (i > 0) {
				driver.setCwd(step.dir);
				await driver.emit("agent_end", { messages: [] });
			}
			await driver.waitForCondition(
				() => stripAnsi(driver!.renderFooter(120)[0]!).includes(step.expected),
				{ timeoutMs: 5_000, label: `package version ${step.label}` },
			);
			const lines = driver.renderFooter(120);
			const plain = stripAnsi(lines[0]!);
			assert.ok(plain.includes(step.expected), `${step.label}: expected ${step.expected}, got ${plain}`);
			if (step.prev) {
				assert.equal(plain.includes(step.prev), false, `${step.label}: clears previous version ${step.prev}`);
			}
			assertLinesWithinWidth(lines, 120, `F9-T5 ${step.label}`);
			assertNoNaNInAnsi(lines, `F9-T5 ${step.label}`);
		}
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F9-T5");
	assert.equal(getActiveSandboxCount(), 0, "F9-T5 zero leaked sandboxes");
});

test("untrusted projects spawn zero git or runtime subprocesses, while trusted projects update live on onBranchChange and cwd switch", async () => {
	const sandbox = createTempSandbox("e2e-f9-trust-");
	let driver1: PiHostDriver | undefined;
	let driver2: PiHostDriver | undefined;
	try {
		const agent1 = sandbox.mkdir("agent1");
		const agent2 = sandbox.mkdir("agent2");
		const repoA = createGitRepo(sandbox, {
			dir: "repo-a",
			branch: "main",
			initialFiles: { "package.json": JSON.stringify({ name: "trusted-a", version: "7.7.7" }) },
		});
		const repoB = createGitRepo(sandbox, {
			dir: "repo-b",
			branch: "develop",
			initialFiles: { "package.json": JSON.stringify({ name: "trusted-b", version: "9.1.0" }) },
			modified: { "README.md": "dirty-b\n" },
		});

		const spyMarker = sandbox.path("subprocess-spy.log");
		const spyShim = createToolShimBin(
			sandbox,
			{
				git: `printf 'git\\n' >> "${spyMarker}"; exit 1`,
				node: `printf 'node\\n' >> "${spyMarker}"; exit 1`,
			},
			{ dir: "bin-spy" },
		);

		const sharedConfig = {
			icons: { mode: "ascii" },
			footerSegments: {
				os: false,
				cwd: true,
				gitBranch: true,
				gitStatus: true,
				runtime: true,
				packageVersion: true,
				context: false,
				tokens: false,
				cost: false,
			},
		};
		writeZentuiConfig(agent1, sharedConfig);
		writeZentuiConfig(agent2, sharedConfig);

		// Part A: Untrusted project spawns zero subprocesses & skips manifest reads
		driver1 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agent1,
			cwd: repoA.cwd,
			trusted: false,
			env: spyShim.env({ ...CLEAR_TERMINAL_ENV }),
		});
		await driver1.startSession("startup");
		const afterStartRenders = driver1.tui.requestRenderCount;
		await driver1.waitForCondition(
			() => driver1!.tui.requestRenderCount > afterStartRenders,
			{ timeoutMs: 3_000, label: "untrusted deferred refresh" },
		);

		// Trigger forced refreshes on agent_end and tool_execution_end via cwd changes so each
		// bypasses the 5s throttle and emits an async afterRefresh() render after refreshProjectState completes.
		driver1.setCwd(repoB.cwd);
		const beforeAgentEndRenders = driver1.tui.requestRenderCount;
		await driver1.emit("agent_end", { messages: [] });
		await driver1.waitForCondition(
			() => driver1!.tui.requestRenderCount >= beforeAgentEndRenders + 2,
			{ timeoutMs: 3_000, label: "untrusted agent_end refresh" },
		);

		driver1.setCwd(repoA.cwd);
		const beforeToolEndRenders = driver1.tui.requestRenderCount;
		await driver1.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: {}, isError: false });
		await driver1.waitForCondition(
			() => driver1!.tui.requestRenderCount >= beforeToolEndRenders + 2,
			{ timeoutMs: 3_000, label: "untrusted tool_execution_end refresh" },
		);

		const untrustedLines = driver1.renderFooter(140);
		const untrustedPlain = stripAnsi(untrustedLines[0]!);
		assert.equal(existsSync(spyMarker), false, "untrusted project MUST NOT invoke git or node subprocesses");
		assert.ok(untrustedPlain.includes("repo-a"), `untrusted still renders cwd: ${untrustedPlain}`);
		assert.equal(untrustedPlain.includes("7.7.7"), false, "untrusted project MUST NOT read package.json");
		assert.equal(untrustedPlain.includes("main"), false, "untrusted project omits probed branch");
		assert.equal(untrustedPlain.includes("[git n/a]"), false, "untrusted project shows no [git n/a] error");
		assertLinesWithinWidth(untrustedLines, 140, "F9-T6 untrusted");
		assertNoNaNInAnsi(untrustedLines, "F9-T6 untrusted");

		await driver1.dispose();
		driver1 = undefined;

		// Part B: Trusted project updates live on onBranchChange and cwd switch
		driver2 = await createPiHost({
			extensions: ["zentui"],
			agentDir: agent2,
			cwd: repoA.cwd,
			trusted: true,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver2.startSession("startup");
		await driver2.waitForCondition(
			() => {
				const p = stripAnsi(driver2!.renderFooter(140)[0]!);
				return p.includes("on * main") && p.includes("is pkg 7.7.7");
			},
			{ timeoutMs: 5_000, label: "trusted repoA initial probe" },
		);

		driver2.emitBranchChange("release/hotfix");
		const afterBranchLines = driver2.renderFooter(140);
		assert.ok(
			stripAnsi(afterBranchLines[0]!).includes("on * release/hotfix"),
			"emitBranchChange updates footer immediately",
		);
		assertLinesWithinWidth(afterBranchLines, 140, "F9-T6 branch change");
		assertNoNaNInAnsi(afterBranchLines, "F9-T6 branch change");

		driver2.emitBranchChange(null);
		driver2.setCwd(repoB.cwd);
		await driver2.emit("agent_end", { messages: [] });
		await driver2.waitForCondition(
			() => {
				const p = stripAnsi(driver2!.renderFooter(140)[0]!);
				return p.includes("repo-b") && p.includes("on * develop") && p.includes("[!]") && p.includes("is pkg 9.1.0");
			},
			{ timeoutMs: 5_000, label: "trusted repoB cwd switch probe" },
		);
		const repoBLines = driver2.renderFooter(140);
		const repoBPlain = stripAnsi(repoBLines[0]!);
		assert.equal(repoBPlain.includes("7.7.7"), false, "old repoA package version cleared");
		assertLinesWithinWidth(repoBLines, 140, "F9-T6 repoB");
		assertNoNaNInAnsi(repoBLines, "F9-T6 repoB");
	} finally {
		await driver2?.dispose();
		await driver1?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F9-T6");
	assert.equal(getActiveSandboxCount(), 0, "F9-T6 zero leaked sandboxes");
});
