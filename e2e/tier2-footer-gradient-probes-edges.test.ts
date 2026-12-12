// Tier 2 E2E — Boundary, Edge & Negative Corner Cases
// Starship Footer Layout/Format/Pulse/Cache,
//         Gradient & Starship Style Hot-Path,
//         Non-Blocking Async Project Probes & Git Parser.
// Strict black-box: public Pi 1.7.0 APIs and ./helpers/* only.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	assert256ColorOnly,
	assertIdentityCachedRender,
	assertLinesWithinWidth,
	assertNoBidiOverrides,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertNonMutatingRender,
	assertSgrBalancedOrReset,
	assertZeroAnsi,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	ZENTUI_CONFIG_NAME,
	createGitRepo,
	createProjectDir,
	createTempSandbox,
	createToolShimBin,
	getActiveSandboxCount,
	runNodeWithHost,
	writeRawConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	assertPrototypesStock,
	createNoColorTheme,
	createPiHost,
	loadPackTheme,
	useFakeClock,
} from "./helpers/pi-harness.ts";
import type { ContextUsageInfo, PiHostDriver } from "./helpers/pi-harness.ts";

const HELPERS_HARNESS_URL = new URL("./helpers/pi-harness.ts", import.meta.url).href;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function extractMarkerJson<T>(stdout: string, marker: string): T {
	const idx = stdout.lastIndexOf(marker);
	assert.ok(idx !== -1, `Expected marker ${marker} in stdout:\n${stdout}`);
	return JSON.parse(stdout.slice(idx + marker.length).trim()) as T;
}

const ANSI_COLOR_SGR_RE = /\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|58|9[0-7]|10[0-7])(?:[;:]|m)/;

function stripEditorMarkers(line: string): string {
	return line.replace(/\x1b_pi:\/?fc\x07/g, "").replace(/\x1b\[28m/g, "");
}

function assertDegradedEditorLines(
	normalLines: readonly string[],
	bashLines: readonly string[],
	expectedNormalText: string,
	label: string,
): void {
	for (const [kind, lines] of [
		["normal", normalLines],
		["bash", bashLines],
	] as const) {
		assert.ok(lines.length >= 5, `${label} ${kind}: expected framed editor (>= 5 rows), got ${lines.length}`);
		assertZeroAnsi([lines[0]!, lines[lines.length - 1]!], { label: `${label} ${kind} borders` });
		for (let i = 0; i < lines.length; i += 1) {
			const raw = lines[i]!;
			const cleaned = stripEditorMarkers(raw);
			assertNoNaNInAnsi(cleaned, `${label} ${kind} row ${i}`);
			assertNoHostileControls(cleaned, { label: `${label} ${kind} row ${i}` });
			assertSgrBalancedOrReset(cleaned, `${label} ${kind} row ${i}`);
			assert.equal(
				ANSI_COLOR_SGR_RE.test(cleaned),
				false,
				`${label} ${kind} row ${i} emitted ANSI color code under degraded mode: ${JSON.stringify(raw)}`,
			);
			assert.equal(
				raw.includes("\x1b[0m\x1b[0m"),
				false,
				`${label} ${kind} row ${i} emitted redundant double reset: ${JSON.stringify(raw)}`,
			);
		}
	}
	assertZeroAnsi(
		bashLines.slice(1, 4).map((l) => l.replace(/\x1b_pi:\/?fc\x07/g, "")),
		{ label: `${label} bash rail rows 1..3` },
	);
	assert.ok(stripAnsi(normalLines.join("\n")).includes(expectedNormalText), `${label}: missing normal editor text`);
	assert.ok(stripAnsi(bashLines.join("\n")).includes("!ls"), `${label}: missing bash editor text`);
}

function assertDegradedUserMsgChrome(
	lines: readonly string[],
	expectedRailPrefix: string,
	label: string,
): void {
	assert.ok(lines.length >= 3, `${label}: expected framed user message (>= 3 rows), got ${lines.length}`);
	assertZeroAnsi([lines[0]!, lines[lines.length - 1]!], { label: `${label} borders` });
	for (let i = 1; i < lines.length - 1; i += 1) {
		const withoutLeadingOsc = lines[i]!.replace(/^(?:\x1b\]133;[A-D](?:;[\x20-\x7e]*)?(?:\x07|\x1b\\))+/, "");
		assert.ok(
			withoutLeadingOsc.startsWith(expectedRailPrefix),
			`${label} row ${i}: expected zero-ANSI left rail ${JSON.stringify(expectedRailPrefix)} after OSC 133, got: ${JSON.stringify(lines[i])}`,
		);
	}
	assert.ok(stripAnsi(lines.join("\n")).includes("prompt"), `${label}: missing prompt text`);
}

describe("Starship Footer Layout, footerFormat, Pulse & Cache Edges", () => {
	test("extreme/invalid widths (0, -1, NaN, Infinity, fractional) and narrow widths 1..35 with CJK + left/right extension statuses", async () => {
		const sb = createTempSandbox("sakura-e2e-f7-width-");
		let driver: PiHostDriver | undefined;
		try {
			const cjkCwd = sb.mkdir("parent/桜プロジェクト作業ディレクトリ");
			driver = await createPiHost({
				extensions: ["zentui"],
				cwd: cjkCwd,
				trusted: false,
				contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
			});

			// Config 1: Empty built-in left + left & right CJK extension statuses (expandedLeftBudget overflow trigger)
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$fill$context $tokens $cost",
				contextStyle: "text+gauge",
				extensionStatuses: {
					placements: { "ext-l": "left", "ext-r": "right" },
					colorModes: { "ext-l": "zentui", "ext-r": "zentui" },
				},
			});
			await driver.startSession("startup");
			driver.setExtensionStatus("ext-l", "桜ステータス左部表示");
			driver.setExtensionStatus("ext-r", "右ステータス");

			for (const badW of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				const lines = driver.renderFooter(badW);
				assert.ok(Array.isArray(lines));
				assert.equal(lines.length, 1, `Expected 1 empty line for degenerate footer width ${String(badW)}`);
				assert.equal(visibleWidth(lines[0]!), 0, `Expected visibleWidth 0 for width ${String(badW)}`);
				assertNoNaNInAnsi(lines, `F7-1 badW=${String(badW)}`);
			}

			for (const w of [1, 2, 3, 5, 10, 12.9, 15, 20, 25, 30, 35]) {
				const lines = driver.renderFooter(w);
				assert.equal(lines.length, 1);
				assertLinesWithinWidth(lines, Math.floor(w), `F7-1 CJK+ext w=${w}`);
				assertNoNaNInAnsi(lines, `F7-1 CJK+ext w=${w}`);
				assertSgrBalancedOrReset(lines[0]!, `F7-1 CJK+ext w=${w}`);
				assert.equal(LONE_SURROGATE_RE.test(lines[0]!), false, `Broken UTF-16 surrogate at w=${w}`);
			}

			// Config 2: Right-only $fill$context $tokens $cost with NO extension statuses at narrow width 25 (must not render blank)
			driver.setExtensionStatus("ext-l", undefined);
			driver.setExtensionStatus("ext-r", undefined);
			driver.footerComponent!.invalidate();
			const rightOnly25 = driver.renderFooter(25);
			assertLinesWithinWidth(rightOnly25, 25, "F7-1 right-only w=25");
			assertSgrBalancedOrReset(rightOnly25[0]!, "F7-1 right-only w=25");
			const rightOnlyPlain = stripAnsi(rightOnly25[0]!).trim();
			assert.ok(rightOnlyPlain.length > 0, "Right-only $fill footer at width 25 must not collapse to blank");
			assert.ok(
				rightOnlyPlain.includes("25%") || rightOnlyPlain.includes("200k") || rightOnlyPlain.includes("$0.000"),
				`Expected right-side segment visible at width 25, got: ${JSON.stringify(rightOnlyPlain)}`,
			);

			// Config 3: CJK cwd with extreme clamped pathDisplay depths (99 and -5) + gitBranch.maxLength: 0
			const longBranch = "feature/very-long-branch-name-for-maxlength-zero-check";
			for (const depth of [99, -5]) {
				writeZentuiConfig(driver.agentDir, {
					footerFormat: "$cwd $git_branch $context",
					pathDisplay: { mode: "full", depth },
					gitBranch: { maxLength: 0 },
					icons: { mode: "ascii" },
				});
				await driver.startSession("reload");
				driver.emitBranchChange(longBranch);
				// The full path on macOS can take most of a 140-column frame. Test
				// clipping at that width and check the branch cap with enough room.
				const wide = visibleWidth(cjkCwd) + 100;
				for (const w of [1, 2, 5, 10, 15, 25, 35, 140, wide]) {
					const lines = driver.renderFooter(w);
					assertLinesWithinWidth(lines, w, `F7-1 depth=${depth} w=${w}`);
					assertNoNaNInAnsi(lines, `F7-1 depth=${depth} w=${w}`);
					assertSgrBalancedOrReset(lines[0]!, `F7-1 depth=${depth} w=${w}`);
					assert.equal(LONE_SURROGATE_RE.test(lines[0]!), false);
					if (w === wide) {
						const plain = stripAnsi(lines[0]!);
						assert.ok(
							plain.includes("feature/very-long-branch-name…"),
							`Expected gitBranch.maxLength: 0 to clamp safely to default cap (30 chars) at depth=${depth}, got: ${JSON.stringify(plain)}`,
						);
						assert.equal(
							plain.includes("zero-check"),
							false,
							`Expected overlong branch suffix truncated at depth=${depth}, got: ${JSON.stringify(plain)}`,
						);
					}
				}
			}
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F7-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("deeply nested and unbalanced parentheses in footerFormat (6,000+ depth) avoid stack overflow", async () => {
		const sb = createTempSandbox("sakura-e2e-f7-nest-");
		let driver: PiHostDriver | undefined;
		try {
			const cwd = sb.mkdir("nest-target");
			driver = await createPiHost({ extensions: ["zentui"], cwd, trusted: false });

			const cases: Array<{ label: string; format: string; verify: (plain: string) => void }> = [
				{
					label: "6000 balanced nested groups",
					format: `${"(".repeat(6000)}$cwd${")".repeat(6000)}`,
					verify: (plain) => {
						assert.ok(plain.includes("nest-target"), `Expected nest-target to render, got: ${JSON.stringify(plain)}`);
						assert.equal(plain.includes("$cwd"), false, `Expected $cwd token expanded, got: ${JSON.stringify(plain)}`);
					},
				},
				{
					label: "6000 unbalanced open parens",
					format: `${"(".repeat(6000)}$cwd`,
					verify: (plain) => {
						assert.ok(plain.includes("nest-target"), `Expected nest-target to render, got: ${JSON.stringify(plain)}`);
						assert.equal(plain.includes("$cwd"), false, `Expected $cwd token expanded, got: ${JSON.stringify(plain)}`);
					},
				},
				{
					label: "6000 empty nested groups before $cwd",
					format: `${"(".repeat(6000)}$unknown${")".repeat(6000)}$cwd`,
					verify: (plain) => {
						assert.ok(plain.includes("nest-target"), `Expected nest-target to render, got: ${JSON.stringify(plain)}`);
						assert.equal(plain.includes("$cwd"), false, `Expected $cwd token expanded, got: ${JSON.stringify(plain)}`);
						assert.equal(
							plain.includes("$unknown"),
							false,
							`Expected $unknown token dropped, got: ${JSON.stringify(plain)}`,
						);
					},
				},
				{
					label: "500 unmatched closing parens + $cwd",
					format: `${")".repeat(500)} $cwd`,
					verify: (plain) => {
						assert.ok(
							plain.trim().startsWith(")".repeat(50)),
							`Expected literal closing parens preserved, got: ${JSON.stringify(plain)}`,
						);
						assert.equal(plain.includes("$cwd"), false, `Expected raw $cwd not leaked, got: ${JSON.stringify(plain)}`);
					},
				},
			];

			let first = true;
			for (const c of cases) {
				writeZentuiConfig(driver.agentDir, { footerFormat: c.format });
				await driver.startSession(first ? "startup" : "reload");
				first = false;

				const t0 = performance.now();
				const lines = driver.renderFooter(120);
				const elapsed = performance.now() - t0;

				assert.ok(elapsed < 500, `${c.label} render took ${elapsed.toFixed(1)}ms (expected < 500ms)`);
				assert.equal(lines.length, 1);
				assertLinesWithinWidth(lines, 120, c.label);
				assertNoNaNInAnsi(lines, c.label);
				assertSgrBalancedOrReset(lines[0]!, c.label);
				c.verify(stripAnsi(lines[0]!));
			}
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F7-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("adversarial repeated orphan separators in footerFormat strip in linear time without ReDoS or SGR corruption", async () => {
		const sb = createTempSandbox("sakura-e2e-f7-redos-");
		let driver: PiHostDriver | undefined;
		try {
			const cwd = sb.mkdir("linear-sep-dir");
			driver = await createPiHost({
				extensions: ["zentui"],
				cwd,
				trusted: false,
				contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
			});

			const sepModeFormat =
				`${"($missing)$sep".repeat(250)}${" |  | ".repeat(250)}` +
				"$cwd | $cost" +
				`${"$sep$sep |  | ".repeat(250)}` +
				"$tokens" +
				`${"$sep($missing)".repeat(250)}`;
			const noneModeFormat =
				`${"($missing$sep)".repeat(250)}${" |  | ".repeat(250)}` +
				"$cwd | $cost" +
				`${"($missing$sep) |  | ".repeat(250)}` +
				"$tokens" +
				`${" |  | ".repeat(250)}${"($sep$missing)".repeat(250)}`;

			const modes = ["pipe", "dot", "chevron", "none"] as const;
			for (let i = 0; i < modes.length; i += 1) {
				const sepMode = modes[i]!;
				writeZentuiConfig(driver.agentDir, {
					footerFormat: sepMode === "none" ? noneModeFormat : sepModeFormat,
					separator: sepMode,
					icons: { mode: "ascii" },
				});
				await driver.startSession(i === 0 ? "startup" : "reload");

				const t0 = performance.now();
				const lines: readonly string[] = driver.renderFooter(160);
				const elapsed = performance.now() - t0;

				assert.ok(elapsed < 500, `separator=${sepMode} took ${elapsed.toFixed(1)}ms (expected < 500ms linear)`);
				assert.equal(lines.length, 1);
				assertLinesWithinWidth(lines, 160, `F7-3 sep=${sepMode}`);
				assertNoNaNInAnsi(lines, `F7-3 sep=${sepMode}`);
				assertSgrBalancedOrReset(lines[0]!, `F7-3 sep=${sepMode}`);

				const plain = stripAnsi(lines[0]!).trim();
				assert.ok(plain.includes("linear-sep-dir"), `sep=${sepMode} missing cwd: ${plain}`);
				assert.ok(plain.includes("$0.000"), `sep=${sepMode} missing cost: ${plain}`);
				assert.ok(plain.includes("↑0 ↓0"), `sep=${sepMode} missing tokens: ${plain}`);
				assert.ok(plain.startsWith("linear-sep-dir"), `sep=${sepMode} leaked leading orphan separator: ${plain}`);
				assert.ok(plain.endsWith("↓0"), `sep=${sepMode} leaked trailing orphan separator: ${plain}`);
				assert.equal(
					/[|›·]\s*[|›·]/.test(plain),
					false,
					`sep=${sepMode} left consecutive duplicate separators: ${plain}`,
				);
			}
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F7-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("prototype-polluting tokens ($constructor, ${__proto__}, $toString), 3+ $fill zones, nested $fill, unmatched ), and static frame identity cache", async () => {
		const sb = createTempSandbox("sakura-e2e-f7-tokens-");
		let driver: PiHostDriver | undefined;
		try {
			const cwd = sb.mkdir("token-safe-dir");
			driver = await createPiHost({ extensions: ["zentui"], cwd, trusted: false });
			writeZentuiConfig(driver.agentDir, {
				footerFormat:
					"$constructor ${__proto__} $toString $valueOf $hasOwnProperty $unknown_x ($unknown_x) ($sep) (keep-me) ) $cwd $fill MID $fill $cost $fill EXTRA ($fill$cwd)",
				animations: { footerPulse: false },
			});
			await driver.startSession("startup");

			assert.notEqual(driver.footerComponent, undefined);
			const cached = assertIdentityCachedRender(driver.footerComponent!, 120, "F7-4 static cache");
			assertNonMutatingRender(driver.footerComponent!, 120, 100, "F7-4 non-mutating");

			// Verify invalidate() genuinely clears cache and re-populates on next render
			const beforeInv = driver.footerComponent!.render(120);
			driver.footerComponent!.invalidate();
			const afterInv = driver.footerComponent!.render(120);
			const afterInv2 = driver.footerComponent!.render(120);
			assert.notStrictEqual(afterInv, beforeInv, "invalidate() must break cached footer array identity");
			assert.strictEqual(afterInv2, afterInv, "Footer must re-cache identity after invalidate()");

			assertLinesWithinWidth(cached, 120, "F7-4");
			assertNoNaNInAnsi(cached, "F7-4");
			assertSgrBalancedOrReset(cached[0]!, "F7-4");

			const plain = stripAnsi(cached[0]!);
			assert.equal(/function|\[object|native code|Object/.test(plain), false, `Prototype token leaked into footer: ${plain}`);
			assert.ok(plain.includes("keep-me"), `Missing literal text-only group in: ${plain}`);
			assert.ok(plain.includes(")"), `Missing unmatched ) in: ${plain}`);
			assert.ok(plain.includes("token-safe-dir"), `Missing $cwd in: ${plain}`);
			assert.ok(plain.includes("MID"), `Missing MID zone in: ${plain}`);
			assert.ok(plain.includes("$0.000"), `Missing $cost in: ${plain}`);
			assert.ok(plain.includes("EXTRA"), `Missing EXTRA zone in: ${plain}`);
			assert.equal(plain.includes("$constructor"), false);
			assert.equal(plain.includes("${__proto__}"), false);
			assert.equal(plain.includes("$fill"), false);
			assert.equal(plain.includes("$sep"), false);
			assert.ok(plain.indexOf("token-safe-dir") < plain.indexOf("MID"));
			assert.ok(plain.indexOf("MID") < plain.indexOf("$0.000"));
			assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F7-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("footerPulse stays off for text-only $context and ASCII mode, and pauses/resumes across ui_prompt_start/ui_prompt_end", async (t: TestContext) => {
		const clock = useFakeClock(t);
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			contextUsage: { tokens: 60_000, contextWindow: 200_000, percent: 30 },
		});
		try {
			// Case A: text-only $context (no gradient) -> ZERO pulse renders
			writeZentuiConfig(driver.agentDir, {
				animations: { footerPulse: true },
				icons: { mode: "nerd" },
				contextStyle: "text",
				footerFormat: "$context",
			});
			await driver.startSession("startup");
			clock.tick(10);
			await driver.emit("agent_start");
			const cA = driver.tui.requestRenderCount;
			clock.step(1_500, 250);
			assert.equal(
				driver.tui.requestRenderCount,
				cA,
				"footerPulse must not start timer for text-only $context (no gradient)",
			);
			await driver.emit("agent_end");

			// Case B: ASCII mode -> ZERO pulse renders
			writeZentuiConfig(driver.agentDir, {
				animations: { footerPulse: true },
				icons: { mode: "ascii" },
				contextStyle: "text+gauge",
				footerFormat: "$context",
			});
			await driver.startSession("reload");
			clock.tick(10);
			await driver.emit("agent_start");
			const cB = driver.tui.requestRenderCount;
			clock.step(1_500, 250);
			assert.equal(driver.tui.requestRenderCount, cB, "footerPulse must stay off in ASCII mode");
			await driver.emit("agent_end");

			// Case C: Nerd text+gauge -> pulses, pauses on ui_prompt_start, resumes on ui_prompt_end, stops on agent_end
			writeZentuiConfig(driver.agentDir, {
				animations: { footerPulse: true },
				icons: { mode: "nerd" },
				contextStyle: "text+gauge",
				footerFormat: "$context",
			});
			await driver.startSession("reload");
			clock.tick(10);
			await driver.emit("agent_start");
			const cC1 = driver.tui.requestRenderCount;
			clock.step(1_000, 250);
			const cC2 = driver.tui.requestRenderCount;
			assert.ok(cC2 > cC1, "Non-tautological check: footerPulse must tick in nerd text+gauge mode");

			await driver.emit("ui_prompt_start", { reason: "ui_prompt", kind: "custom" });
			const cPaused = driver.tui.requestRenderCount;
			clock.step(1_500, 250);
			assert.equal(driver.tui.requestRenderCount, cPaused, "footerPulse must pause during ui_prompt_start");

			await driver.emit("ui_prompt_end", { reason: "ui_prompt", kind: "custom" });
			const cResumed = driver.tui.requestRenderCount;
			clock.step(1_000, 250);
			assert.ok(driver.tui.requestRenderCount > cResumed, "footerPulse must resume after ui_prompt_end");

			await driver.emit("agent_end");
			const cEnded = driver.tui.requestRenderCount;
			clock.step(1_000, 250);
			assert.equal(driver.tui.requestRenderCount, cEnded, "footerPulse must stop after agent_end");
			assertIdentityCachedRender(driver.footerComponent!, 100, "F7-5 settled static frame");
		} finally {
			await driver.dispose();
			clock.restore();
		}
		assertPrototypesStock("F7-5");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("missing model, zero contextWindow virtual-model fallback, null/NaN usage, and formatCount boundary rollovers (999 -> 1.0k -> 999k -> 1.0M)", async () => {
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			model: undefined,
			contextUsage: undefined,
		});
		try {
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$context | $tokens | $cost",
				contextStyle: "text+gauge",
				icons: { mode: "ascii" },
			});
			await driver.startSession("startup");

			const renderChecked = (label: string): string => {
				const lines = driver.renderFooter(120);
				assertLinesWithinWidth(lines, 120, label);
				assertNoNaNInAnsi(lines, label);
				assertSgrBalancedOrReset(lines[0]!, label);
				return stripAnsi(lines[0]!);
			};

			// Step 1: missing model & undefined usage -> "--"
			const p1 = renderChecked("F7-6 step1");
			assert.ok(p1.includes("--"), `Expected -- for missing model, got: ${p1}`);
			assert.equal(/NaN|Infinity/i.test(p1), false);

			// Step 2: virtual/routed model with contextWindow === 0 -> prefer contextUsage.contextWindow
			driver.setModel({ provider: "openrouter", id: "virtual", contextWindow: 0 });
			driver.setContextUsage({ tokens: 50_000, contextWindow: 200_000, percent: 25 });
			await driver.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
			driver.footerComponent!.invalidate();
			const p2 = renderChecked("F7-6 step2");
			assert.ok(p2.includes("25%/200k"), `Expected virtual model fallback 25%/200k, got: ${p2}`);
			assert.equal(/(?:^|\s)--(?:\s|\||$)/.test(p2), false, `Expected no standalone -- token, got: ${p2}`);

			// Step 3: null tokens & null percent -> "?/200k" with unfilled ASCII gauge
			driver.setContextUsage({ tokens: null, contextWindow: 200_000, percent: null });
			await driver.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
			driver.footerComponent!.invalidate();
			const p3 = renderChecked("F7-6 step3");
			assert.ok(p3.includes("?/200k"), `Expected ?/200k for null usage, got: ${p3}`);
			assert.ok(p3.includes("[----------]"), `Expected unfilled gauge [----------], got: ${p3}`);
			assert.equal(/NaN/i.test(p3), false);

			// Step 4: corrupt NaN/Infinity/negative session usage entries -> zero NaN/Infinity text or ANSI
			driver.addSessionEntry({
				type: "message",
				message: {
					role: "assistant",
					usage: {
						input: Number.NaN,
						output: Number.POSITIVE_INFINITY,
						cacheRead: -10,
						cacheWrite: 0,
						cost: { total: Number.NaN },
					},
				},
			});
			await driver.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
			driver.footerComponent!.invalidate();
			const p4 = renderChecked("F7-6 step4");
			assert.equal(/NaN|Infinity/i.test(p4), false, `Corrupt usage leaked NaN/Infinity: ${p4}`);

			// Step 5: formatCount boundary rollover (999_500 -> 1.0M, NOT 1000k; 999 -> 999)
			driver.clearSessionEntries();
			driver.addSessionEntry({
				type: "message",
				message: {
					role: "assistant",
					usage: {
						input: 999_500,
						output: 999,
						cacheRead: 0,
						cacheWrite: 0,
						cost: { total: 0.005 },
					},
				},
			});
			await driver.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
			driver.footerComponent!.invalidate();
			const p5 = renderChecked("F7-6 step5");
			assert.ok(p5.includes("↑1.0M"), `Expected 999_500 to roll over to ↑1.0M (not 1000k), got: ${p5}`);
			assert.equal(p5.includes("1000k"), false, `1000k rollover bug in: ${p5}`);
			assert.ok(p5.includes("↓999"), `Expected exact ↓999, got: ${p5}`);
			assert.ok(p5.includes("$0.005"), `Expected $0.005, got: ${p5}`);
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F7-6");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Gradient & Starship Style Hot-Path Edges", () => {
	test("degenerate, corrupt, and out-of-range Starship color specs in config never emit NaN or malformed ANSI", async () => {
		for (const mode of ["truecolor", "256color"] as const) {
			const driver = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
				theme: loadPackTheme(mode),
				contextUsage: { tokens: 40_000, contextWindow: 200_000, percent: 20 },
			});
			try {
				writeRawConfig(
					driver.agentDir,
					ZENTUI_CONFIG_NAME,
					JSON.stringify({
						footerFormat: "$os $username $cwd $tokens $cost $context $time",
						colors: {
							os: 12345,
							username: null,
							cwd: "#ZZZZZZ",
							gitBranch: "#12",
							tokens: "fg:999",
							cost: "fg:-5",
							contextNormal: "bold #NaNNaN",
							time: {},
							editorBorder: "",
							editorAccent: "nonexistent-color-xyz",
							separator: "   ",
							extensionStatus: "fg:NaN bg:Infinity",
						},
					}),
				);
				await driver.startSession("startup");
				driver.setExtensionStatus("s1", "ok");

				const footerLines = driver.renderFooter(140);
				const editorLines = driver.createEditor({ text: "test" }).render(80);
				const userLines = driver.createUserMessage("hello").render(80);

				assertLinesWithinWidth(footerLines, 140, `F8-1 ${mode} footer`);
				assertLinesWithinWidth(editorLines, 80, `F8-1 ${mode} editor`);
				assertLinesWithinWidth(userLines, 80, `F8-1 ${mode} userMsg`);

				assertNoNaNInAnsi(footerLines, `F8-1 ${mode} footer`);
				assertNoNaNInAnsi(editorLines, `F8-1 ${mode} editor`);
				assertNoNaNInAnsi(userLines, `F8-1 ${mode} userMsg`);

				assertNoHostileControls(footerLines, { label: `F8-1 ${mode} footer` });
				// Strip Pi 1.7.0 Editor's own fake-cursor APC marker (\x1b_pi:fc\x07 / \x1b_pi:/fc\x07) before checking hostile controls
				assertNoHostileControls(
					editorLines.map((l) => l.replace(/\x1b_pi:\/?fc\x07/g, "")),
					{ label: `F8-1 ${mode} editor` },
				);
				assertNoHostileControls(userLines, { allowOsc133: true, label: `F8-1 ${mode} userMsg` });

				for (const l of [...footerLines, ...editorLines, ...userLines]) {
					assertSgrBalancedOrReset(l, `F8-1 ${mode}`);
				}

				const footerPlain = stripAnsi(footerLines[0]!);
				assert.ok(footerPlain.includes("$0.000"));
				assert.ok(footerPlain.includes("20%/200k"));
				assert.ok(footerPlain.includes("ok"));
				assert.ok(stripAnsi(editorLines.join("\n")).includes("test"));
				assert.ok(stripAnsi(userLines.join("\n")).includes("hello"));
			} finally {
				await driver.dispose();
			}
		}
		assertPrototypesStock("F8-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("extreme and non-finite context percentages (-50%, 0%, 100%, 250%, NaN, Infinity) and inverted contextThresholds clamp 10-cell gauge safely", async (t: TestContext) => {
		const clock = useFakeClock(t);
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			theme: loadPackTheme("truecolor"),
		});
		try {
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$context",
				contextStyle: "text+gauge",
				icons: { mode: "nerd" },
				contextThresholds: { warning: 150, error: -20 },
				animations: { footerPulse: true },
			});
			await driver.startSession("startup");
			clock.tick(10);

			const cases: Array<{ label: string; usage: ContextUsageInfo; expectedGauge: string }> = [
				{ label: "-50%", usage: { tokens: -100, contextWindow: 200_000, percent: -50 }, expectedGauge: "[░░░░░░░░░░]" },
				{ label: "0%", usage: { tokens: 0, contextWindow: 200_000, percent: 0 }, expectedGauge: "[░░░░░░░░░░]" },
				{ label: "100%", usage: { tokens: 200_000, contextWindow: 200_000, percent: 100 }, expectedGauge: "[██████████]" },
				{ label: "250%", usage: { tokens: 500_000, contextWindow: 200_000, percent: 250 }, expectedGauge: "[██████████]" },
				{ label: "NaN", usage: { tokens: Number.NaN, contextWindow: 200_000, percent: Number.NaN }, expectedGauge: "[░░░░░░░░░░]" },
				{
					label: "+Infinity",
					usage: { tokens: Number.POSITIVE_INFINITY, contextWindow: 200_000, percent: Number.POSITIVE_INFINITY },
					expectedGauge: "[░░░░░░░░░░]",
				},
			];

			for (const c of cases) {
				driver.setContextUsage(c.usage);
				await driver.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
				driver.footerComponent!.invalidate();

				// Idle static frame must be identity-cached
				const staticLines = assertIdentityCachedRender(driver.footerComponent!, 80, `F8-2 static ${c.label}`);
				assertLinesWithinWidth(staticLines, 80, `F8-2 static ${c.label}`);
				assertNoNaNInAnsi(staticLines, `F8-2 static ${c.label}`);
				assertSgrBalancedOrReset(staticLines[0]!, `F8-2 static ${c.label}`);
				const staticPlain = stripAnsi(staticLines[0]!);
				const staticMatch = /\[([█░]+)\]/.exec(staticPlain);
				assert.ok(staticMatch, `${c.label} static missing 10-cell gauge in: ${staticPlain}`);
				assert.equal(staticMatch[1]!.length, 10);
				assert.equal(staticMatch[0], c.expectedGauge, `${c.label} static gauge mismatch`);

				// Pulsing render while agent_start active
				await driver.emit("agent_start");
				clock.step(500, 250);
				const pulseLines = driver.renderFooter(80);
				assertLinesWithinWidth(pulseLines, 80, `F8-2 pulse ${c.label}`);
				assertNoNaNInAnsi(pulseLines, `F8-2 pulse ${c.label}`);
				assertSgrBalancedOrReset(pulseLines[0]!, `F8-2 pulse ${c.label}`);
				const pulseMatch = /\[([█░]+)\]/.exec(stripAnsi(pulseLines[0]!));
				assert.ok(pulseMatch && pulseMatch[1]!.length === 10);
				assert.equal(pulseMatch[0], c.expectedGauge, `${c.label} pulsing gauge mismatch`);
				await driver.emit("agent_end");
			}
		} finally {
			await driver.dispose();
			clock.restore();
		}
		assertPrototypesStock("F8-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Starship dim, italic, underline, and mixed fg/bg specs maintain strict SGR reset hygiene across terminal and theme colorSources", async () => {
		const sb = createTempSandbox("sakura-e2e-f8-style-");
		let driver: PiHostDriver | undefined;
		try {
			const cwd = sb.mkdir("style-dir");
			driver = await createPiHost({
				extensions: ["zentui"],
				cwd,
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
				theme: loadPackTheme("truecolor"),
			});

			const compoundColors = {
				cwd: "dim italic fg:#F2A7C6 bg:#2D2438",
				tokens: "bold dimmed bg:blue fg:white",
				cost: "underline bg:236 fg:213",
				time: "dim bg:surface fg:accent",
				separator: "dim",
			};

			// Phase A: terminal colorSource
			writeZentuiConfig(driver.agentDir, {
				colorSources: { starship: "terminal", editor: "terminal", userMessages: "theme" },
				footerFormat: "$cwd$sep$tokens$sep$cost$sep$time",
				colors: compoundColors,
			});
			await driver.startSession("startup");
			const fA = driver.renderFooter(140);
			assertLinesWithinWidth(fA, 140, "F8-3 Phase A");
			assertNoNaNInAnsi(fA, "F8-3 Phase A");
			assertNoHostileControls(fA, { label: "F8-3 Phase A" });
			assertSgrBalancedOrReset(fA[0]!, "F8-3 Phase A");
			assert.match(fA[0]!, /\x1b\[(?:[0-9;]*;)?2(?:;[0-9;]*)?m/, "Expected SGR dim (2) in Phase A");
			assert.match(
				fA[0]!,
				/\x1b\[(?:[0-9;]*;)?(?:4[0-7]|10[0-7]|48;[25];)/,
				"Expected SGR background in Phase A",
			);
			const assertResetsBetweenSegments = (line: string, label: string): void => {
				const sepIdx = line.indexOf(" › ");
				const tokIdx = line.indexOf("↑0 ↓0");
				const costIdx = line.indexOf("$0.000");
				assert.ok(sepIdx > 0 && tokIdx > sepIdx && costIdx > tokIdx, `${label}: expected $cwd › $tokens › $cost in ${line}`);
				const sepEnd = sepIdx + " › ".length;
				const betweenSepAndTok = line.slice(sepEnd, tokIdx);
				const resetMatch = /\x1b\[(?:0?|39)m/.exec(betweenSepAndTok);
				assert.ok(resetMatch, `${label}: separator SGR must reset before $tokens: ${JSON.stringify(betweenSepAndTok)}`);
				assertSgrBalancedOrReset(
					line.slice(0, sepEnd + resetMatch.index + resetMatch[0].length),
					`${label} through first separator reset`,
				);
				const betweenTokAndCost = line.slice(tokIdx + "↑0 ↓0".length, costIdx);
				assert.match(betweenTokAndCost, /\x1b\[0?m/, `${label}: $tokens bg/dim SGR must reset before $cost`);
			};

			assertResetsBetweenSegments(fA[0]!, "F8-3 Phase A");

			// Phase B: theme colorSource
			writeZentuiConfig(driver.agentDir, {
				colorSources: { starship: "theme", editor: "theme", userMessages: "terminal" },
				footerFormat: "$cwd$sep$tokens$sep$cost$sep$time",
				colors: compoundColors,
			});
			await driver.startSession("reload");
			const fB = driver.renderFooter(140);
			const edB = driver.createEditor({ text: "styled" }).render(80);
			const umB = driver.createUserMessage("styled msg").render(80);
			assertLinesWithinWidth(fB, 140, "F8-3 Phase B footer");
			assertLinesWithinWidth(edB, 80, "F8-3 Phase B editor");
			assertLinesWithinWidth(umB, 80, "F8-3 Phase B userMsg");
			assertNoHostileControls(fB, { label: "F8-3 Phase B footer" });
			assertNoHostileControls(
				edB.map((l) => l.replace(/\x1b_pi:\/?fc\x07/g, "")),
				{ label: "F8-3 Phase B editor" },
			);
			assertNoHostileControls(umB, { allowOsc133: true, label: "F8-3 Phase B userMsg" });
			for (const l of [...fB, ...edB, ...umB]) {
				assertNoNaNInAnsi(l, "F8-3 Phase B");
				assertSgrBalancedOrReset(l, "F8-3 Phase B");
			}
			assert.match(fB[0]!, /\x1b\[(?:[0-9;]*;)?2(?:;[0-9;]*)?m/, "Expected SGR dim (2) in Phase B");
			assert.match(
				fB[0]!,
				/\x1b\[(?:[0-9;]*;)?(?:4[0-7]|10[0-7]|48;[25];)/,
				"Expected SGR background in Phase B",
			);
			assertResetsBetweenSegments(fB[0]!, "F8-3 Phase B");

			// Phase C: Bounded style memoization freshness across 30 distinct colors on Starship-styled $cost
			for (let i = 0; i < 29; i += 1) {
				const r = ((i * 7 + 16) % 240).toString(16).padStart(2, "0");
				const g = ((i * 11 + 32) % 240).toString(16).padStart(2, "0");
				const b = ((i * 13 + 48) % 240).toString(16).padStart(2, "0");
				writeZentuiConfig(driver.agentDir, {
					colorSources: { starship: "terminal" },
					footerFormat: "$cost",
					colors: { cost: `bold fg:#${r}${g}${b}` },
				});
				await driver.startSession("reload");
				driver.renderFooter(100);
			}
			writeZentuiConfig(driver.agentDir, {
				colorSources: { starship: "terminal" },
				footerFormat: "$cost",
				colors: { cost: "fg:#12AB34" },
			});
			await driver.startSession("reload");
			const finalLine = driver.renderFooter(100)[0]!;
			assertSgrBalancedOrReset(finalLine, "F8-3 Phase C final");
			assert.ok(
				finalLine.includes("38;2;18;171;52"),
				`Style cache returned stale color instead of #12AB34 (38;2;18;171;52): ${JSON.stringify(finalLine)}`,
			);
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F8-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("gradient painting over empty, single-char, whitespace-only, and wide CJK/emoji grapheme surfaces stays width-accurate and ANSI-valid", async () => {
		const sb = createTempSandbox("sakura-e2e-f8-graph-");
		let driver: PiHostDriver | undefined;
		try {
			const emojiCwd = sb.mkdir("桜🌸🚀テスト");
			driver = await createPiHost({
				extensions: ["header", "zentui"],
				cwd: emojiCwd,
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
				theme: loadPackTheme("truecolor"),
			});
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$cwd",
				features: { editor: true, statusLine: true, messageStyle: true },
			});
			await driver.startSession("startup");

			const checkFrame = (
				lines: readonly string[],
				w: number,
				label: string,
				opts?: { stripEditorCursor?: boolean; blockSgrOnly?: boolean },
			): void => {
				assertLinesWithinWidth(lines, w, label);
				assertNoNaNInAnsi(lines, label);
				const inspected = opts?.stripEditorCursor ? lines.map((l) => l.replace(/\x1b_pi:\/?fc\x07/g, "")) : lines;
				assertNoHostileControls(inspected, { allowOsc133: true, label });
				if (opts?.blockSgrOnly) {
					assertSgrBalancedOrReset(lines[0] ?? "", `${label} top border`);
					assertSgrBalancedOrReset(lines[lines.length - 1] ?? "", `${label} bottom border`);
					assertSgrBalancedOrReset(lines.join(""), `${label} block`);
				}
				for (const line of lines) {
					if (!opts?.blockSgrOnly) {
						assertSgrBalancedOrReset(line, label);
					}
					assert.equal(LONE_SURROGATE_RE.test(line), false, `${label}: lone UTF-16 surrogate in ${JSON.stringify(line)}`);
				}
			};

			// 1. Header at extreme 1..3 char slices
			for (const w of [1, 2, 3]) {
				const hLines = driver.renderHeader(w);
				assert.equal(hLines.length, 14, `Header must keep 14 fixed lines at width ${w}`);
				checkFrame(hLines, w, `F8-4 header w=${w}`);
			}

			// 2. Footer with wide CJK+emoji cwd
			for (const w of [1, 2, 5, 12, 30]) {
				const fLines = driver.renderFooter(w);
				assert.equal(fLines.length, 1);
				checkFrame(fLines, w, `F8-4 footer w=${w}`);
				if (w === 30) {
					assert.ok(stripAnsi(fLines[0]!).includes("桜🌸🚀テスト"), `Wide CJK+emoji cwd damaged at w=30: ${stripAnsi(fLines[0]!)}`);
				}
			}

			// 3. PolishedEditor over empty, single-char, whitespace (w=3,10,20) and wide 2-col graphemes (w=8,10,20)
			for (const text of ["", "a", "   "]) {
				const ed = driver.createEditor({ text });
				for (const w of [3, 10, 20]) {
					checkFrame(ed.render(w), w, `F8-4 editor ${JSON.stringify(text)} w=${w}`, { stripEditorCursor: true });
				}
			}
			for (const text of ["🌸", "桜🌸🚀テスト"]) {
				const ed = driver.createEditor({ text });
				for (const w of [8, 10, 20]) {
					checkFrame(ed.render(w), w, `F8-4 editor ${JSON.stringify(text)} w=${w}`, { stripEditorCursor: true });
				}
			}

			// 4. UserMessageComponent (Pi 1.7.0 stock Markdown wraps colored text across lines, closing fg on final line)
			for (const text of ["", "   ", "🌸", "桜🌸🚀テスト"]) {
				const um = driver.createUserMessage(text);
				for (const w of [8, 12, 20]) {
					checkFrame(um.render(w), w, `F8-4 userMsg ${JSON.stringify(text)} w=${w}`, { blockSgrOnly: true });
				}
			}

			// 5. ToolExecutionComponent (framed from width >= 12)
			for (const toolName of ["a", "桜🚀"]) {
				const tool = driver.createToolExecution({
					toolName,
					args: { path: "桜🌸.ts" },
					result: { content: [{ type: "text", text: "桜🌸👨‍👩‍👧‍👦🚀" }], isError: false },
					isPartial: false,
				});
				for (const w of [12, 20, 30]) {
					checkFrame(tool.render(w), w, `F8-4 tool ${JSON.stringify(toolName)} w=${w}`);
				}
			}
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F8-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("degraded color levels (cold-start NO_COLOR=1, TERM=dumb, theme none, and 256color index bounds) preserve readable gauges and gradients", async () => {
		const buildDegradedScript = (useEnvOnlyTheme: boolean): string => `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const fixtures = await import(${JSON.stringify(new URL("./helpers/fixtures.ts", import.meta.url).href)});
			const theme = harness.loadPackTheme("truecolor");
			if (${String(useEnvOnlyTheme)}) {
				Object.defineProperty(theme, "getColorMode", { value: undefined, configurable: true });
			}
			const driver = await harness.createPiHost({
				extensions: ["header", "zentui"],
				trusted: false,
				theme,
				contextUsage: { tokens: 60_000, contextWindow: 200_000, percent: 30 },
			});
			try {
				fixtures.writeZentuiConfig(driver.agentDir, {
					footerFormat: "$context",
					contextStyle: "text+gauge",
					icons: { mode: "ascii" },
				});
				await driver.startSession("startup");
				const header = driver.renderHeader(80);
				const footerAscii = driver.renderFooter(80);
				const editorNormal = driver.createEditor({ text: "hello" }).render(60);
				const editorBash = driver.createEditor({ text: "!ls" }).render(60);
				const userMsg = driver.createUserMessage("prompt").render(60);

				fixtures.writeZentuiConfig(driver.agentDir, {
					footerFormat: "$context",
					contextStyle: "text+gauge",
					icons: { mode: "nerd" },
				});
				await driver.startSession("reload");
				const footerNerd = driver.renderFooter(80);

				process.stdout.write(
					"__F8_DEG__" +
						JSON.stringify({ header, footerAscii, footerNerd, editorNormal, editorBash, userMsg }) +
						"\\n",
				);
			} finally {
				await driver.dispose();
			}
		`;

		interface DegradedOut {
			header: string[];
			footerAscii: string[];
			footerNerd: string[];
			editorNormal: string[];
			editorBash: string[];
			userMsg: string[];
		}

		// Part A: Cold-start NO_COLOR="1" overrides even a truecolor Pi Theme
		const resNoColor = runNodeWithHost(buildDegradedScript(false), {
			timeoutMs: 30_000,
			env: { ...CLEAR_TERMINAL_ENV, NO_COLOR: "1", COLORTERM: "truecolor", TERM: "xterm-256color" },
		});
		assert.equal(resNoColor.timedOut, false);
		assert.equal(resNoColor.status, 0, `F8-5 NO_COLOR subprocess failed:\n${resNoColor.stderr}`);
		const outA = extractMarkerJson<DegradedOut>(resNoColor.stdout, "__F8_DEG__");
		assertZeroAnsi(outA.header, { label: "F8-5 NO_COLOR header" });
		assertZeroAnsi(outA.footerAscii, { label: "F8-5 NO_COLOR footerAscii" });
		assertZeroAnsi(outA.footerNerd, { label: "F8-5 NO_COLOR footerNerd" });
		assertDegradedEditorLines(outA.editorNormal, outA.editorBash, "hello", "F8-5 NO_COLOR editor");
		assertDegradedUserMsgChrome(outA.userMsg, "| ", "F8-5 NO_COLOR userMsg");
		assert.ok(outA.footerAscii[0]!.includes("[###-------] 30%/200k"));
		assert.ok(outA.footerNerd[0]!.includes("[███░░░░░░░] 30%/200k"));

		// Part B: Cold-start TERM="dumb" (env-only theme)
		const resDumb = runNodeWithHost(buildDegradedScript(true), {
			timeoutMs: 30_000,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "dumb" },
		});
		assert.equal(resDumb.timedOut, false);
		assert.equal(resDumb.status, 0, `F8-5 TERM=dumb subprocess failed:\n${resDumb.stderr}`);
		const outB = extractMarkerJson<DegradedOut>(resDumb.stdout, "__F8_DEG__");
		assertZeroAnsi(outB.header, { label: "F8-5 TERM=dumb header" });
		assertZeroAnsi(outB.footerAscii, { label: "F8-5 TERM=dumb footerAscii" });
		assertZeroAnsi(outB.footerNerd, { label: "F8-5 TERM=dumb footerNerd" });
		assertDegradedEditorLines(outB.editorNormal, outB.editorBash, "hello", "F8-5 TERM=dumb editor");
		assertDegradedUserMsgChrome(outB.userMsg, "| ", "F8-5 TERM=dumb userMsg");
		assert.ok(outB.footerAscii[0]!.includes("[###-------] 30%/200k"));
		assert.ok(outB.footerNerd[0]!.includes("[███░░░░░░░] 30%/200k"));

		// Part C: In-process theme: createNoColorTheme() overrides truecolor env
		let driverC: PiHostDriver | undefined;
		try {
			driverC = await createPiHost({
				extensions: ["header", "zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, COLORTERM: "truecolor", TERM: "xterm-256color" },
				theme: createNoColorTheme(),
				contextUsage: { tokens: 60_000, contextWindow: 200_000, percent: 30 },
			});
			writeZentuiConfig(driverC.agentDir, {
				footerFormat: "$context",
				contextStyle: "text+gauge",
				icons: { mode: "ascii" },
			});
			await driverC.startSession("startup");
			assertZeroAnsi(driverC.renderHeader(80), { label: "F8-5 theme-none header" });
			const fC = driverC.renderFooter(80);
			assertZeroAnsi(fC, { label: "F8-5 theme-none footer" });
			assert.ok(fC[0]!.includes("[###-------] 30%/200k"));
			assertDegradedEditorLines(
				driverC.createEditor({ text: "ok" }).render(60),
				driverC.createEditor({ text: "!ls" }).render(60),
				"ok",
				"F8-5 theme-none editor",
			);
			assertDegradedUserMsgChrome(
				driverC.createUserMessage("prompt").render(60),
				"| ",
				"F8-5 theme-none userMsg",
			);
		} finally {
			await driverC?.dispose();
		}

		// Part D: In-process 256color strict index bounds & 3 distinct gauge tiers (40% normal, 75% warning, 95% error)
		let driverD: PiHostDriver | undefined;
		try {
			driverD = await createPiHost({
				extensions: ["header", "zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
				theme: loadPackTheme("256color"),
				contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
			});
			writeZentuiConfig(driverD.agentDir, {
				footerFormat: "$context",
				contextStyle: "text+gauge",
				icons: { mode: "nerd" },
			});
			await driverD.startSession("startup");

			const h256 = driverD.renderHeader(80);
			const ed256 = driverD.createEditor({ text: "256color" }).render(60);
			assert256ColorOnly(h256, "F8-5 256 header");
			assert256ColorOnly(ed256, "F8-5 256 editor");

			const tierColorSets: string[] = [];
			for (const pct of [40, 75, 95]) {
				driverD.setContextUsage({ tokens: pct * 2_000, contextWindow: 200_000, percent: pct });
				await driverD.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
				driverD.footerComponent!.invalidate();
				const lines = driverD.renderFooter(80);
				assert256ColorOnly(lines, `F8-5 256 tier ${pct}%`);
				assertLinesWithinWidth(lines, 80, `F8-5 256 tier ${pct}%`);
				assertSgrBalancedOrReset(lines[0]!, `F8-5 256 tier ${pct}%`);

				// Extract ordered 256-color codes coloring filled gauge cells (█)
				const filledCodes = [...lines[0]!.matchAll(/\x1b\[38;5;(\d+)m(?=[^\x1b]*█)/g)].map((m) => m[1]!);
				assert.ok(filledCodes.length > 0, `Expected 256-color codes on filled gauge at ${pct}%`);
				tierColorSets.push(filledCodes.join(","));
			}
			assert.notEqual(tierColorSets[0], tierColorSets[1], "Normal (40%) and warning (75%) tiers must differ in 256color");
			assert.notEqual(tierColorSets[1], tierColorSets[2], "Warning (75%) and error (95%) tiers must differ in 256color");
			assert.notEqual(tierColorSets[0], tierColorSets[2], "Normal (40%) and error (95%) tiers must differ in 256color");
		} finally {
			await driverD?.dispose();
		}

		assertPrototypesStock("F8-5");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Non-Blocking Async Project Probes & Git Parser Edges", () => {
	test("bare git repository (standalone and inside .git dir) renders cleanly with zero spurious [git n/a]", async () => {
		const sb = createTempSandbox("sakura-e2e-f9-bare-");
		let driver: PiHostDriver | undefined;
		try {
			const normalRepo = createGitRepo(sb, {
				dir: "normal-repo",
				branch: "work-main",
				untracked: { "u.txt": "1\n" },
			});
			const bareRepo = createGitRepo(sb, {
				dir: "bare-repo.git",
				bare: true,
				branch: "bare-main",
				initialCommit: true,
			});
			writeFileSync(join(bareRepo.dir, "package.json"), '{"version":"4.2.1"}\n', "utf8");
			const dotGitDir = join(normalRepo.dir, ".git");
			writeFileSync(join(dotGitDir, "package.json"), '{"version":"4.2.2"}\n', "utf8");

			driver = await createPiHost({ extensions: ["zentui"], cwd: normalRepo.cwd, trusted: true });
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$git_branch|$git_status|$package",
				icons: { mode: "ascii" },
			});
			await driver.startSession("startup");

			// Phase 1: Normal repo baseline proves git probe is active
			await driver.waitForCondition(
				() => {
					const s = stripAnsi(driver!.renderFooter(160).join("\n"));
					return s.includes("work-main") && s.includes("[?]");
				},
				{ timeoutMs: 5_000, label: "normal repo git probe" },
			);

			// Phase 2: Standalone bare repo
			driver.setCwd(bareRepo.cwd);
			await driver.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: {}, isError: false });
			await driver.waitForCondition(
				() => stripAnsi(driver!.renderFooter(160).join("\n")).includes("4.2.1"),
				{ timeoutMs: 5_000, label: "standalone bare repo refresh" },
			);
			const bareLines = driver.renderFooter(160);
			const barePlain = stripAnsi(bareLines[0]!);
			assert.equal(barePlain.includes("[git n/a]"), false, `Standalone bare repo emitted spurious [git n/a]: ${barePlain}`);
			assert.equal(barePlain.includes("work-main"), false, `Stale branch leaked into bare repo: ${barePlain}`);

			// Phase 3: Running directly inside normalRepo/.git (hits "must be run in a work tree")
			driver.setCwd(dotGitDir);
			await driver.emit("tool_execution_end", { toolCallId: "t2", toolName: "bash", result: {}, isError: false });
			await driver.waitForCondition(
				() => stripAnsi(driver!.renderFooter(160).join("\n")).includes("4.2.2"),
				{ timeoutMs: 5_000, label: "dot-git dir refresh" },
			);
			const dotGitLines = driver.renderFooter(160);
			const dotGitPlain = stripAnsi(dotGitLines[0]!);
			assert.equal(dotGitPlain.includes("[git n/a]"), false, `.git dir emitted spurious [git n/a]: ${dotGitPlain}`);
			assert.equal(dotGitPlain.includes("work-main"), false, `Stale branch leaked into .git dir: ${dotGitPlain}`);
			assertLinesWithinWidth(dotGitLines, 160, "F9-1 dot-git");
			assertSgrBalancedOrReset(dotGitLines[0]!, "F9-1 dot-git");
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F9-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("all 5 git operation states (rebase-merge, rebase-apply, MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD, BISECT_LOG), priority order, and malformed step files", async () => {
		const sb = createTempSandbox("sakura-e2e-f9-ops-");
		let driver: PiHostDriver | undefined;
		try {
			const r1 = createGitRepo(sb, {
				dir: "op-rbm",
				branch: "op-rbm",
				operationState: "rebase-merge",
				rebaseStep: { current: 2, total: 5 },
			});
			const r2 = createGitRepo(sb, {
				dir: "op-rba",
				branch: "op-rba",
				operationState: "rebase-apply",
				rebaseStep: { current: 3, total: 7 },
			});
			const r3 = createGitRepo(sb, { dir: "op-mrg", branch: "op-mrg", operationState: "merge" });
			const r4 = createGitRepo(sb, { dir: "op-cp", branch: "op-cp", operationState: "cherry-pick" });
			const r5 = createGitRepo(sb, { dir: "op-rev", branch: "op-rev", operationState: "revert" });
			const r6 = createGitRepo(sb, { dir: "op-bis", branch: "op-bis", operationState: "bisect" });
			const r7 = createGitRepo(sb, { dir: "op-prio", branch: "op-prio", operationState: "merge" });
			mkdirSync(join(r7.dir, ".git", "rebase-merge"), { recursive: true });
			writeFileSync(join(r7.dir, ".git", "rebase-merge", "msgnum"), "abc\n", "utf8");
			writeFileSync(join(r7.dir, ".git", "rebase-merge", "end"), "\n", "utf8");

			const repos = [
				{ repo: r1, expect: "REBASING 2/5" },
				{ repo: r2, expect: "REBASING 3/7" },
				{ repo: r3, expect: "MERGING" },
				{ repo: r4, expect: "CHERRY-PICKING" },
				{ repo: r5, expect: "REVERTING" },
				{ repo: r6, expect: "BISECTING" },
				{ repo: r7, expect: "REBASING" },
			];

			driver = await createPiHost({ extensions: ["zentui"], cwd: r1.cwd, trusted: true });
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$git_branch $git_state $git_status",
				icons: { mode: "ascii" },
			});
			await driver.startSession("startup");

			for (let i = 0; i < repos.length; i += 1) {
				const item = repos[i]!;
				if (i > 0) {
					driver.setCwd(item.repo.cwd);
					await driver.emit("tool_execution_end", {
						toolCallId: `op-${i}`,
						toolName: "bash",
						result: {},
						isError: false,
					});
				}
				await driver.waitForCondition(
					() => stripAnsi(driver!.renderFooter(160).join("\n")).includes(item.repo.branch),
					{ timeoutMs: 5_000, label: `git op state ${item.repo.branch}` },
				);

				const lines = driver.renderFooter(160);
				assertLinesWithinWidth(lines, 160, `F9-2 ${item.repo.branch}`);
				assertNoNaNInAnsi(lines, `F9-2 ${item.repo.branch}`);
				assertSgrBalancedOrReset(lines[0]!, `F9-2 ${item.repo.branch}`);

				const plain = stripAnsi(lines[0]!);
				assert.ok(plain.includes(item.expect), `Expected ${JSON.stringify(item.expect)} in ${JSON.stringify(plain)}`);
				if (item.repo.branch === "op-prio") {
					assert.equal(plain.includes("MERGING"), false, `REBASING must take priority over MERGING: ${plain}`);
					assert.equal(/NaN|abc|REBASING \//.test(plain), false, `Malformed step files leaked into state: ${plain}`);
				}
			}
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F9-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("untrusted directory (isProjectTrusted() === false) spawns zero git/runtime subprocesses and skips manifests, then activates when trusted", async () => {
		const sb = createTempSandbox("sakura-e2e-f9-trust-");
		let driver: PiHostDriver | undefined;
		try {
			const repo = createGitRepo(sb, {
				branch: "secret-branch",
				modified: { "README.md": "dirty\n" },
				untracked: { "new.txt": "x\n" },
			});
			writeFileSync(join(repo.dir, "package.json"), '{"version":"7.8.9"}\n', "utf8");
			writeFileSync(join(repo.dir, ".nvmrc"), "22\n", "utf8");
			writeFileSync(join(repo.dir, "pyproject.toml"), '[project]\nversion = "0.1.0"\n', "utf8");
			const repoSubDir = join(repo.dir, "sub");
			mkdirSync(repoSubDir, { recursive: true });

			const spawnLog = sb.path("spawn.log");
			const shim = createToolShimBin(sb, {
				git: `printf 'git %s\\n' "$*" >> "${spawnLog}"\nexit 0`,
				node: `printf 'node\\n' >> "${spawnLog}"\nprintf 'v22.0.0\\n'`,
				python3: `printf 'python3\\n' >> "${spawnLog}"\nprintf 'Python 3.12.0\\n'`,
				python: `printf 'python\\n' >> "${spawnLog}"\nprintf 'Python 3.12.0\\n'`,
				bun: `printf 'bun\\n' >> "${spawnLog}"\nexit 0`,
				deno: `printf 'deno\\n' >> "${spawnLog}"\nexit 0`,
				go: `printf 'go\\n' >> "${spawnLog}"\nexit 0`,
				rustc: `printf 'rustc\\n' >> "${spawnLog}"\nexit 0`,
				ruby: `printf 'ruby\\n' >> "${spawnLog}"\nexit 0`,
				java: `printf 'java\\n' >> "${spawnLog}"\nexit 0`,
			});

			// Phase A: Untrusted directory
			driver = await createPiHost({
				extensions: ["zentui"],
				cwd: repo.cwd,
				trusted: false,
				env: shim.env(),
			});
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "",
				footerSegments: {
					os: false,
					cwd: true,
					gitBranch: true,
					gitStatus: true,
					gitCommit: true,
					gitMetrics: true,
					packageVersion: true,
					runtime: true,
					context: false,
					tokens: false,
					cost: false,
				},
				icons: { mode: "ascii" },
			});
			await driver.startSession("startup");
			const afterStartRenderCount = driver.tui.requestRenderCount;
			await driver.waitForCondition(
				() => driver!.tui.requestRenderCount > afterStartRenderCount,
				{ timeoutMs: 3_000, label: "untrusted startup refresh settled" },
			);

			await driver.emit("agent_end", { messages: [] });
			await driver.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });

			// Switch to repoSubDir before tool_execution_end to bypass the 5s refresh throttle so a broken
			// trust gate on tool_execution_end would genuinely invoke git probes before the 2nd render settles.
			driver.setCwd(repoSubDir);
			const beforeToolRenderCount = driver.tui.requestRenderCount;
			await driver.emit("tool_execution_end", { toolCallId: "t-untrust", toolName: "bash", result: {}, isError: false });
			await driver.waitForCondition(
				() => driver!.tui.requestRenderCount >= beforeToolRenderCount + 2,
				{ timeoutMs: 3_000, label: "untrusted tool_execution_end refresh settled" },
			);

			await driver.emit("session_compact");
			const beforeBranchRenderCount = driver.tui.requestRenderCount;
			driver.emitBranchChange(null);
			await driver.waitForCondition(
				() => driver!.tui.requestRenderCount > beforeBranchRenderCount,
				{ timeoutMs: 3_000, label: "untrusted branch change settled" },
			);

			const untrustedPlain = stripAnsi(driver.renderFooter(160)[0]!);
			assert.equal(existsSync(spawnLog), false, "Untrusted directory must spawn ZERO git/runtime subprocesses");
			assert.equal(untrustedPlain.includes("secret-branch"), false);
			assert.equal(untrustedPlain.includes("7.8.9"), false);
			assert.equal(untrustedPlain.includes("v22.0.0"), false);
			assert.equal(untrustedPlain.includes("[git n/a]"), false);

			// Phase B: Non-tautological sentinel proof — restore repo root, flip trusted: true, and force reload refresh
			driver.setCwd(repo.cwd);
			driver.setTrusted(true);
			await driver.startSession("reload");
			await driver.waitForCondition(
				() => existsSync(spawnLog) && stripAnsi(driver!.renderFooter(160).join("\n")).includes("7.8.9"),
				{ timeoutMs: 5_000, label: "trusted flip activates probes" },
			);
			const logContent = readFileSync(spawnLog, "utf8");
			assert.ok(logContent.includes("git"), `Expected git shim invocation after trusting dir:\n${logContent}`);
			assert.ok(logContent.includes("node"), `Expected node shim invocation after trusting dir:\n${logContent}`);
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F9-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("python3 -> python fallback shim (when python3 is absent from PATH) and clean non-git directory handling", async () => {
		const sb = createTempSandbox("sakura-e2e-f9-py-");
		let driver: PiHostDriver | undefined;
		try {
			const proj = createProjectDir(sb, {
				pyprojectToml: { name: "py-fallback-app", version: "0.7.2" },
				pinFiles: { ".python-version": "3.12.7\n" },
			});
			const shim = createToolShimBin(sb, {
				python: "#!/bin/sh\nprintf 'Python 3.12.7\\n'\n",
			});

			// Strictly restrict PATH to shim.binDir so host /usr/bin/python3 and /usr/bin/git are absent!
			driver = await createPiHost({
				extensions: ["zentui"],
				cwd: proj.dir,
				trusted: true,
				env: { PATH: shim.binDir },
			});
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$git_branch|$git_status|$package|$runtime",
				icons: { mode: "ascii" },
			});
			await driver.startSession("startup");

			await driver.waitForCondition(
				() => {
					const s = stripAnsi(driver!.renderFooter(160).join("\n"));
					return s.includes("0.7.2") && s.includes("3.12.7");
				},
				{ timeoutMs: 5_000, label: "python3->python fallback + pyproject version" },
			);

			const lines = driver.renderFooter(160);
			assertLinesWithinWidth(lines, 160, "F9-4");
			assertNoNaNInAnsi(lines, "F9-4");
			assertSgrBalancedOrReset(lines[0]!, "F9-4");
			const plain = stripAnsi(lines[0]!);
			assert.ok(plain.includes("py") && plain.includes("3.12.7"), `Expected python fallback in: ${plain}`);
			assert.ok(plain.includes("0.7.2"), `Expected pyproject version in: ${plain}`);
			assert.equal(plain.includes("[git n/a]"), false, `Non-git dir must not show [git n/a]: ${plain}`);
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F9-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("detached HEAD hash-folding & hashLength clamping, dangling .git pointer file, and failing git binary [git n/a] degradation", async () => {
		const sb = createTempSandbox("sakura-e2e-f9-giterr-");
		try {
			// Create ALL real git fixtures BEFORE starting any driver with a failing git shim
			const detachedRepo = createGitRepo(sb, {
				dir: "detached-repo",
				branch: "main",
				tag: "v2.0.0",
				detached: true,
			});
			assert.ok(detachedRepo.headOid && detachedRepo.headOid.length === 40);

			const brokenDir = sb.mkdir("broken-git");
			sb.writeFile("broken-git/.git", "gitdir: /tmp/sakura-e2e-nonexistent-gitdir\n");
			sb.writeFile("broken-git/package.json", '{"version":"5.5.1"}\n');

			const failRepo = createGitRepo(sb, { dir: "fail-repo", branch: "err-branch" });
			writeFileSync(join(failRepo.dir, "package.json"), '{"version":"5.5.2"}\n', "utf8");

			const failGitShim = createToolShimBin(sb, {
				git: "#!/bin/sh\nprintf 'fatal: simulated probe crash\\n' >&2\nexit 1\n",
			});

			// Driver 1: Phases A (detached HEAD clamping 1->4 and 99->40) & B (dangling .git pointer)
			let driver1: PiHostDriver | undefined;
			try {
				driver1 = await createPiHost({ extensions: ["zentui"], cwd: detachedRepo.cwd, trusted: true });
				const baseSegments = {
					os: false,
					cwd: false,
					gitBranch: true,
					gitCommit: true,
					gitStatus: true,
					packageVersion: true,
					runtime: false,
					context: false,
					tokens: false,
					cost: false,
				};
				writeZentuiConfig(driver1.agentDir, {
					footerFormat: "",
					footerSegments: baseSegments,
					gitCommit: { hashLength: 1, onlyDetached: true, showTag: true },
					icons: { mode: "ascii" },
				});
				await driver1.startSession("startup");

				const oid4 = detachedRepo.headOid.slice(0, 4);
				const oid5 = detachedRepo.headOid.slice(0, 5);
				await driver1.waitForCondition(
					() => {
						const s = stripAnsi(driver1!.renderFooter(160).join("\n"));
						return s.includes("HEAD") && s.includes("v2.0.0") && s.includes(oid4);
					},
					{ timeoutMs: 5_000, label: "detached HEAD hashLength 1->4" },
				);
				const plain4 = stripAnsi(driver1.renderFooter(160)[0]!);
				assert.equal(plain4.indexOf(oid4), plain4.lastIndexOf(oid4), `Detached hash should fold once without duplication: ${plain4}`);
				assert.equal(plain4.includes(oid5), false, `hashLength 1 must clamp to 4 chars, not >=5: ${plain4}`);

				// Clamp 99 -> 40
				writeZentuiConfig(driver1.agentDir, {
					footerFormat: "",
					footerSegments: baseSegments,
					gitCommit: { hashLength: 99, onlyDetached: true, showTag: true },
					icons: { mode: "ascii" },
				});
				await driver1.startSession("reload");
				await driver1.waitForCondition(
					() => stripAnsi(driver1!.renderFooter(160).join("\n")).includes(detachedRepo.headOid!),
					{ timeoutMs: 5_000, label: "detached HEAD hashLength 99->40" },
				);

				// Phase B: Dangling .git pointer clears stale detached HEAD state and renders 5.5.1
				driver1.setCwd(brokenDir);
				await driver1.emit("tool_execution_end", { toolCallId: "t-brk", toolName: "bash", result: {}, isError: false });
				await driver1.waitForCondition(
					() => stripAnsi(driver1!.renderFooter(160).join("\n")).includes("5.5.1"),
					{ timeoutMs: 5_000, label: "dangling .git pointer refresh" },
				);
				const brokenPlain = stripAnsi(driver1.renderFooter(160)[0]!);
				assert.equal(brokenPlain.includes("v2.0.0"), false);
				assert.equal(brokenPlain.includes(detachedRepo.headOid.slice(0, 7)), false);
			} finally {
				await driver1?.dispose();
			}

			// Driver 2: Phase C — failing git binary degrades cleanly to [git n/a]
			let driver2: PiHostDriver | undefined;
			try {
				driver2 = await createPiHost({
					extensions: ["zentui"],
					cwd: failRepo.cwd,
					gitBranch: "err-branch",
					trusted: true,
					env: { PATH: failGitShim.binDir },
				});
				writeZentuiConfig(driver2.agentDir, {
					footerFormat: "$git_branch|$git_status|$package",
					icons: { mode: "ascii" },
				});
				await driver2.startSession("startup");
				await driver2.waitForCondition(
					() => {
						const s = stripAnsi(driver2!.renderFooter(160).join("\n"));
						return s.includes("[git n/a]") && s.includes("5.5.2");
					},
					{ timeoutMs: 5_000, label: "failing git binary [git n/a]" },
				);
				const failLines = driver2.renderFooter(160);
				assertLinesWithinWidth(failLines, 160, "F9-5 failing git");
				assertSgrBalancedOrReset(failLines[0]!, "F9-5 failing git");
			} finally {
				await driver2?.dispose();
			}
		} finally {
			sb.cleanup();
		}
		assertPrototypesStock("F9-5");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("oversized (>1 MiB), directory-as-manifest, >64-char, and hostile-control/BiDi package manifests are rejected cleanly", async () => {
		const sb = createTempSandbox("sakura-e2e-f9-pkg-");
		let driver: PiHostDriver | undefined;
		try {
			const r1 = createGitRepo(sb, { dir: "r1", branch: "pkg-oversize" });
			writeFileSync(join(r1.dir, "package.json"), `${" ".repeat(1_199_980)}{"version":"9.9.9"}\n`, "utf8");

			const r2 = createGitRepo(sb, { dir: "r2", branch: "pkg-dir" });
			mkdirSync(join(r2.dir, "package.json"));

			const r3 = createGitRepo(sb, { dir: "r3", branch: "pkg-hostile" });
			writeFileSync(join(r3.dir, "package.json"), JSON.stringify({ version: "\u202e1.2.3\x1b]0;pwn\x07" }), "utf8");

			const r4 = createGitRepo(sb, { dir: "r4", branch: "pkg-long" });
			writeFileSync(join(r4.dir, "package.json"), JSON.stringify({ version: "1.".repeat(40) }), "utf8");

			const r5 = createGitRepo(sb, { dir: "r5", branch: "pkg-valid" });
			writeFileSync(join(r5.dir, "package.json"), JSON.stringify({ version: "v2.3.4" }), "utf8");

			const r6 = createGitRepo(sb, { dir: "r6", branch: "pkg-empty" });

			driver = await createPiHost({ extensions: ["zentui"], cwd: r1.cwd, trusted: true });
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$git_branch|$git_status|$package",
				icons: { mode: "ascii" },
			});
			await driver.startSession("startup");

			const visit = async (repo: { cwd: string; branch: string }, idx: number): Promise<readonly string[]> => {
				if (idx > 0) {
					driver!.setCwd(repo.cwd);
					await driver!.emit("tool_execution_end", {
						toolCallId: `pkg-${idx}`,
						toolName: "bash",
						result: {},
						isError: false,
					});
				}
				await driver!.waitForCondition(
					() => stripAnsi(driver!.renderFooter(160).join("\n")).includes(repo.branch),
					{ timeoutMs: 5_000, label: repo.branch },
				);
				const lines = driver!.renderFooter(160);
				assertLinesWithinWidth(lines, 160, `F9-6 ${repo.branch}`);
				assertNoNaNInAnsi(lines, `F9-6 ${repo.branch}`);
				assertSgrBalancedOrReset(lines[0]!, `F9-6 ${repo.branch}`);
				return lines;
			};

			// r1: oversized > 1 MiB rejected
			const l1 = await visit(r1, 0);
			const p1 = stripAnsi(l1[0]!);
			assert.equal(p1.includes("9.9.9"), false, `Oversized package.json must be rejected before read: ${p1}`);

			// r2: directory at package.json (EISDIR / !isFile) rejected cleanly
			const l2 = await visit(r2, 1);
			const p2 = stripAnsi(l2[0]!);
			assert.equal(p2.includes("pkg "), false, `Directory package.json must not produce a version: ${p2}`);

			// r3: hostile BiDi + OSC rejected cleanly
			const l3 = await visit(r3, 2);
			assertNoBidiOverrides(l3, "F9-6 pkg-hostile");
			assertNoHostileControls(l3, { label: "F9-6 pkg-hostile" });
			const p3 = stripAnsi(l3[0]!);
			assert.equal(p3.includes("1.2.3"), false, `Hostile version string must be rejected: ${p3}`);
			assert.equal(p3.includes("pwn"), false);

			// r4: > 64-char version string rejected
			const l4 = await visit(r4, 3);
			const p4 = stripAnsi(l4[0]!);
			assert.equal(p4.includes("1.1.1."), false, `>64-char version string must be rejected: ${p4}`);

			// r5: non-tautological positive valid manifest ("v2.3.4" -> strips leading "v" -> "2.3.4")
			await visit(r5, 4);
			await driver.waitForCondition(
				() => stripAnsi(driver!.renderFooter(160).join("\n")).includes("2.3.4"),
				{ timeoutMs: 5_000, label: "pkg-valid 2.3.4" },
			);
			const p5 = stripAnsi(driver.renderFooter(160)[0]!);
			assert.ok(p5.includes("2.3.4"), `Expected valid version 2.3.4 in: ${p5}`);
			assert.equal(p5.includes("v2.3.4"), false, `Leading "v" must be stripped: ${p5}`);

			// r6: manifest-less repo clears stale "2.3.4"
			const l6 = await visit(r6, 5);
			const p6 = stripAnsi(l6[0]!);
			assert.equal(p6.includes("2.3.4"), false, `Stale version 2.3.4 must clear in manifest-less repo: ${p6}`);
		} finally {
			await driver?.dispose();
			sb.cleanup();
		}
		assertPrototypesStock("F9-6");
		assert.equal(getActiveSandboxCount(), 0);
	});
});
