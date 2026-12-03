// Tier 2 E2E — Boundary, Edge & Negative Corner Cases
// SettingsList Hint & Modal Edges, Dialog Mouse & Keybindings,
//         Zentui Core Lifecycle, Extension Status & /zentui CLI.
// Strict black-box: public Pi 1.7.0 APIs and ./helpers/* only.

import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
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
	ZENTUI_CONFIG_NAME,
	createTempSandbox,
	getActiveSandboxCount,
	readZentuiConfig,
	runNodeWithHost,
	writeRawConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	assertPrototypesStock,
	createNoColorTheme,
	createPiHost,
	isPrototypesStock,
	loadPackTheme,
	useFakeClock,
	withCustomKeybindings,
} from "./helpers/pi-harness.ts";
import type { ModalHandle, PiHostDriver } from "./helpers/pi-harness.ts";

const HELPERS_HARNESS_URL = new URL("./helpers/pi-harness.ts", import.meta.url).href;

function parseChangelogRange(lines: readonly string[]): { start: number; end: number; total: number } {
	const footer = stripAnsi(lines[lines.length - 1] ?? "");
	const match = /(\d+)-(\d+)\/(\d+)/.exec(footer);
	assert.ok(match, `Expected line range N-M/T in changelog footer, got: ${JSON.stringify(footer)}`);
	return {
		start: Number.parseInt(match[1]!, 10),
		end: Number.parseInt(match[2]!, 10),
		total: Number.parseInt(match[3]!, 10),
	};
}

function extractMarkerJson<T>(stdout: string, marker: string): T {
	const idx = stdout.lastIndexOf(marker);
	assert.ok(idx !== -1, `Expected marker ${marker} in stdout:\n${stdout}`);
	return JSON.parse(stdout.slice(idx + marker.length).trim()) as T;
}

describe("Pi 1.7.0 SettingsList Hint Adaptation & /zentui Modal Edges", () => {
	test("Custom Pi KeybindingsManager bindings preserve custom confirm/cancel labels alongside Tab/Shift+Tab hint across wrapped tab cycles", async () => {
		const stockCancelKeys = [...getKeybindings().getKeys("tui.select.cancel")];

		await withCustomKeybindings(
			{
				"tui.select.confirm": ["ctrl+y"],
				"tui.select.cancel": ["ctrl+q"],
			},
			async () => {
				const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
				try {
					await driver.startSession("startup");
					const modal = await driver.openCommandModal("zentui");
					try {
						const snapshots: string[] = [];
						snapshots.push(stripAnsi(modal.render(100).join("\n")));

						// 5 Tab presses: Tabs 2, 3, 4, 5, and wrap 5 -> 1
						for (let i = 0; i < 5; i += 1) {
							modal.sendKey("\t");
							snapshots.push(stripAnsi(modal.render(100).join("\n")));
						}
						assert.ok(
							snapshots[5]!.includes("Starship/footer colors"),
							`Expected wrap back to Tab 1 (Coloring) after 5 Tabs:\n${snapshots[5]}`,
						);

						// 2 Shift+Tab presses: wrap 1 -> 5 (Extension segments), then 5 -> 4 (Built-in segments)
						modal.sendKey("\x1b[Z");
						const tab5View = stripAnsi(modal.render(100).join("\n"));
						snapshots.push(tab5View);
						assert.ok(
							tab5View.includes("No active statuses"),
							`Expected wrap 1->5 to Extension segments body:\n${tab5View}`,
						);
						assert.equal(
							tab5View.includes("Starship/footer colors"),
							false,
							`Expected Tab 5 (Extension segments) not to show Tab 1 body:\n${tab5View}`,
						);

						modal.sendKey("\x1b[Z");
						const tab4View = stripAnsi(modal.render(100).join("\n"));
						snapshots.push(tab4View);
						assert.ok(
							tab4View.includes("Current directory") &&
								tab4View.includes("(1/15)") &&
								tab4View.includes("OS icon"),
							`Expected Shift+Tab 5->4 to Built-in segments body:\n${tab4View}`,
						);
						assert.equal(
							tab4View.includes("No active statuses"),
							false,
							`Expected Tab 4 (Built-in segments) not to show Tab 5 body:\n${tab4View}`,
						);

						assert.equal(snapshots.length, 8);
						for (let i = 0; i < snapshots.length; i += 1) {
							const text = snapshots[i]!;
							assert.ok(text.includes("ctrl+y/space to change"), `Snapshot ${i} missing custom confirm hint:\n${text}`);
							assert.ok(text.includes("ctrl+q to close"), `Snapshot ${i} missing custom cancel hint:\n${text}`);
							assert.ok(
								text.includes("Tab/Shift+Tab to switch sections"),
								`Snapshot ${i} missing section hint:\n${text}`,
							);
						}

						// Custom cancel key (ctrl+q = 0x11) closes modal cleanly
						modal.sendKey("\x11");
						assert.equal(modal.isClosed(), true, "Custom cancel key ctrl+q must close SettingsModal");
						await modal.settled;
					} finally {
						if (!modal.isClosed()) {
							modal.close();
							await modal.settled;
						}
					}
				} finally {
					await driver.dispose();
				}
			},
		);

		assert.deepStrictEqual([...getKeybindings().getKeys("tui.select.cancel")], stockCancelKeys);
		assertPrototypesStock("F3-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Narrow (1..40), degenerate (0/-1/NaN/Infinity), and fractional (12.7) viewport widths keep SettingsModal borders, tab bar, items, and hint strictly within width", async () => {
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			await driver.startSession("startup");
			const modal = await driver.openCommandModal("zentui");
			try {
				for (const w of [40, 25, 15, 10, 5, 1]) {
					const lines = modal.render(w);
					assert.ok(lines.length >= 4, `Tab 1 width ${w} expected >= 4 lines, got ${lines.length}`);
					assertLinesWithinWidth(lines, w, `SettingsModal Tab1 w=${w}`);
					assertNoNaNInAnsi(lines, `SettingsModal Tab1 w=${w}`);
					assertNoHostileControls(lines, { label: `SettingsModal Tab1 w=${w}` });
				}

				// Degenerate (<= 0 / non-finite) and fractional widths must never throw, leak NaN, or overflow
				// Note: accepts empty or zero-width lines via normalizeWidth(w) === 0.
				for (const badW of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
					const lines = modal.render(badW);
					assert.ok(Array.isArray(lines), `SettingsModal(${String(badW)}) must return an array`);
					assertLinesWithinWidth(lines, 0, `SettingsModal Tab1 w=${String(badW)}`);
					assertNoNaNInAnsi(lines, `SettingsModal Tab1 w=${String(badW)}`);
					assertNoHostileControls(lines, { label: `SettingsModal Tab1 w=${String(badW)}` });
				}
				const fracLines = modal.render(12.7);
				assert.ok(fracLines.length >= 4, `Tab 1 width 12.7 expected >= 4 lines, got ${fracLines.length}`);
				assertLinesWithinWidth(fracLines, 12, "SettingsModal Tab1 w=12.7");
				assertNoNaNInAnsi(fracLines, "SettingsModal Tab1 w=12.7");
				assertNoHostileControls(fracLines, { label: "SettingsModal Tab1 w=12.7" });

				// Tab 4: Built-in segments
				modal.sendKey("\t");
				modal.sendKey("\t");
				modal.sendKey("\t");
				for (const w of [20, 10, 1]) {
					const lines = modal.render(w);
					assert.ok(lines.length >= 4);
					assertLinesWithinWidth(lines, w, `SettingsModal Tab4 w=${w}`);
					assertNoNaNInAnsi(lines, `SettingsModal Tab4 w=${w}`);
					assertNoHostileControls(lines, { label: `SettingsModal Tab4 w=${w}` });
				}

				// Tab 5: Extension segments
				modal.sendKey("\t");
				for (const w of [20, 10, 1]) {
					const lines = modal.render(w);
					assert.ok(lines.length >= 4);
					assertLinesWithinWidth(lines, w, `SettingsModal Tab5 w=${w}`);
					assertNoNaNInAnsi(lines, `SettingsModal Tab5 w=${w}`);
					assertNoHostileControls(lines, { label: `SettingsModal Tab5 w=${w}` });
				}
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F3-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test('Empty Extension segments tab renders inert placeholder ("No active statuses" / "—"), while Coloring "mixed" and non-preset Layout branchLength preserve values', async () => {
		const sandbox = createTempSandbox("sakura-e2e-f3-empty-tab-");
		let driver: PiHostDriver | undefined;
		try {
			const agentDir = sandbox.mkdir("agent");
			writeZentuiConfig(agentDir, {
				colorSources: { starship: "terminal", editor: "terminal", userMessages: "theme" },
				gitBranch: { maxLength: 17 },
			});
			driver = await createPiHost({
				extensions: ["zentui"],
				agentDir,
				extensionStatuses: {},
				trusted: false,
			});
			await driver.startSession("startup");

			const modal = await driver.openCommandModal("zentui");
			try {
				const tab1 = stripAnsi(modal.render(90).join("\n"));
				assert.match(tab1, /Editor \+ previous messages[\s\S]*mixed/);

				modal.sendKey("\t");
				modal.sendKey("\t");
				const tab3 = stripAnsi(modal.render(90).join("\n"));
				assert.match(tab3, /Branch length[\s\S]*17/);

				modal.sendKey("\t");
				modal.sendKey("\t");
				const tab5Before = stripAnsi(modal.render(90).join("\n"));
				assert.ok(tab5Before.includes("No active statuses"), `Expected empty tab placeholder:\n${tab5Before}`);
				assert.ok(tab5Before.includes("—"), `Expected em-dash inert value:\n${tab5Before}`);
				assert.ok(tab5Before.includes("Tab/Shift+Tab to switch sections"));

				modal.sendKey("\r");
				modal.sendKey(" ");
				assert.equal(modal.isClosed(), false, "Pressing Enter/Space on inert placeholder must keep modal open");
				assert.equal(
					driver.notifications.some((n) => n.type === "error"),
					false,
					"Inert placeholder activation must emit zero error notifications",
				);

				const cfg = readZentuiConfig(agentDir);
				const serialized = JSON.stringify(cfg);
				assert.equal(serialized.includes("__empty__"), false);
				assert.equal(serialized.includes("No active statuses"), false);
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver?.dispose();
			sandbox.cleanup();
		}
		assertPrototypesStock("F3-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Deferred Editor toggle inside SettingsModal closes modal first without deadlock, and Thought trail toggle invalidates TUI even when editor & statusLine are off", async () => {
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			await driver.startSession("startup");
			assert.notEqual(driver.editorFactory, undefined);

			// Part A: Deferred Editor toggle inside SettingsModal closes modal cleanly before swapping editor
			const modal1 = await driver.openCommandModal("zentui");
			modal1.sendKey("\t"); // Features tab; row 0 is Editor
			modal1.sendKey("\r");
			assert.equal(modal1.isClosed(), true, "Editor toggle inside modal must close modal immediately before swap");
			await modal1.settled;
			await driver.waitForCondition(() => driver.editorFactory === undefined, {
				timeoutMs: 2_000,
				label: "deferred editor uninstall",
			});
			assert.equal(
				(readZentuiConfig(driver.agentDir).features as Record<string, unknown>).editor,
				false,
			);

			// Part B: Thought trail toggle invalidates & re-renders TUI even when editor & statusLine are both off
			await driver.runCommand("zentui", "statusline off");
			assert.equal(driver.footerComponent, undefined);
			assert.equal(driver.editorFactory, undefined);

			const modal2 = await driver.openCommandModal("zentui");
			try {
				modal2.sendKey("\t"); // Features tab
				// Editor -> Status line -> Message & tool styling -> Thought trail
				modal2.sendKey("\x1b[B");
				modal2.sendKey("\x1b[B");
				modal2.sendKey("\x1b[B");

				const prevInv = driver.tui.invalidateCount;
				const prevRen = driver.tui.requestRenderCount;
				modal2.sendKey("\r");

				assert.equal(
					(readZentuiConfig(driver.agentDir).features as Record<string, unknown>).thinkingTrail,
					false,
				);
				assert.ok(driver.tui.invalidateCount > prevInv, "Thought trail toggle must invalidate TUI");
				assert.ok(driver.tui.requestRenderCount > prevRen, "Thought trail toggle must request TUI render");
			} finally {
				modal2.sendKey("\x1b");
				await modal2.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F3-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("SettingsModal catches save failures (corrupt config and 0o500 read-only dir) without crashing, and /zentui refuses modal launch in non-TUI / hasUI:false hosts", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f3-save-err-");
		const dirB = sandbox.mkdir("ro");
		try {
			// Part A: Corrupt file save refusal inside modal
			const dirA = sandbox.mkdir("corrupt");
			const rawCorrupt = "{not valid json";
			writeRawConfig(dirA, ZENTUI_CONFIG_NAME, rawCorrupt);
			let driverA: PiHostDriver | undefined;
			try {
				driverA = await createPiHost({ extensions: ["zentui"], agentDir: dirA, trusted: false });
				await driverA.startSession("startup");
				const modalA = await driverA.openCommandModal("zentui");
				try {
					modalA.sendKey("\r");
				} finally {
					modalA.sendKey("\x1b");
					await modalA.settled;
				}
				assert.ok(
					driverA.notifications.some((n) => n.type === "error" && /Could not update Zentui settings/i.test(n.message)),
					"Modal save over corrupt JSON must emit error notification without throwing",
				);
				assert.equal(readFileSync(join(dirA, ZENTUI_CONFIG_NAME), "utf8"), rawCorrupt);
			} finally {
				await driverA?.dispose();
			}

			// Part B: 0o500 read-only directory save failure inside modal
			chmodSync(dirB, 0o500);
			let driverB: PiHostDriver | undefined;
			try {
				driverB = await createPiHost({ extensions: ["zentui"], agentDir: dirB, trusted: false });
				await driverB.startSession("startup");
				const modalB = await driverB.openCommandModal("zentui");
				try {
					modalB.sendKey("\r");
				} finally {
					modalB.sendKey("\x1b");
					await modalB.settled;
				}
				assert.ok(
					driverB.notifications.some(
						(n) => n.type === "error" && /EACCES|permission denied/i.test(n.message),
					),
					`Modal save in 0o500 dir must emit EACCES error notification without throwing, got: ${JSON.stringify(driverB.notifications)}`,
				);
				assert.deepStrictEqual(readdirSync(dirB), [], "0o500 save rollback must leave zero .tmp files");
			} finally {
				try {
					chmodSync(dirB, 0o700);
				} catch {
					// Best-effort restore.
				}
				await driverB?.dispose();
			}

			// Part C: Headless / RPC non-TUI rejection of bare /zentui
			for (const opts of [
				{ mode: "rpc" as const, hasUI: true },
				{ mode: "tui" as const, hasUI: false },
			]) {
				let driverN: PiHostDriver | undefined;
				try {
					driverN = await createPiHost({ extensions: ["zentui"], ...opts, trusted: false });
					await driverN.startSession("startup");
					await driverN.runCommand("zentui", "");
					assert.equal(driverN.activeModal, undefined);
					assert.equal(
						driverN.emittedEvents.some((e) => e.event === "ui_prompt_start"),
						false,
					);
				} finally {
					await driverN?.dispose();
				}
			}
		} finally {
			try {
				chmodSync(dirB, 0o700);
			} catch {
				// Best-effort restore.
			}
			sandbox.cleanup();
		}
		assertPrototypesStock("F3-5");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Pi 1.7.0 Dialog Mouse & Keybinding Support Edges", () => {
	test("SettingsModal ignores out-of-bounds, negative, border-row, and non-left-button mouse events without switching tabs or mutating config", async () => {
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			await driver.startSession("startup");
			const modal = await driver.openCommandModal("zentui");
			try {
				const initial = modal.render(80);
				const tabRow = stripAnsi(initial[1] ?? "");
				const featuresX = tabRow.indexOf("Features");
				assert.ok(featuresX > 0, `Could not locate "Features" tab in row 1: ${JSON.stringify(tabRow)}`);

				const ignoredEvents: Array<Partial<TuiMouseEvent>> = [
					{ type: "click", button: "left", x: -5, y: -1 },
					{ type: "click", button: "left", x: 10, y: 0 },
					{ type: "click", button: "left", x: 10, y: 2 },
					{ type: "click", button: "left", x: 10, y: 999 },
					{ type: "click", button: "left", x: 999, y: 1 },
					{ type: "click", button: "left", x: 0, y: 1 },
					{ type: "click", button: "right", x: featuresX + 1, y: 1 },
					{ type: "click", button: "middle", x: featuresX + 1, y: 1 },
					{ type: "click", button: "right", x: 5, y: 3 },
				];
				for (const ev of ignoredEvents) {
					modal.sendMouse(ev);
				}

				const afterNoise = stripAnsi(modal.render(80).join("\n"));
				assert.ok(afterNoise.includes("Starship/footer colors"), "Ignored clicks must keep Tab 1 active");
				assert.equal(afterNoise.includes("Copy-friendly mode"), false);
				assert.equal(existsSync(join(driver.agentDir, ZENTUI_CONFIG_NAME)), false);
				assert.equal(driver.notifications.length, 0);

				// Control check: valid left-click on Features tab DOES switch tabs
				modal.sendMouse({ type: "click", button: "left", x: featuresX + 1, y: 1 });
				const afterValid = stripAnsi(modal.render(80).join("\n"));
				assert.ok(
					afterValid.includes("Copy-friendly mode") || afterValid.includes("Footer pulse animation"),
					`Valid left-click on Features tab must switch to Tab 2:\n${afterValid}`,
				);
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F6-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("SettingsModal mouse wheel clamps cleanly at top and bottom boundaries of scrollable 15-item Built-in segments list", async () => {
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			await driver.startSession("startup");
			const modal = await driver.openCommandModal("zentui");
			try {
				modal.sendKey("\t");
				modal.sendKey("\t");
				modal.sendKey("\t"); // Tab 4: Built-in segments (15 items)

				const topLines = modal.render(80);
				const topView = stripAnsi(topLines.join("\n"));

				// Wheel up at top boundary (clamp at index 0)
				for (let i = 0; i < 5; i += 1) {
					modal.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: -3 });
				}
				const afterUpAtTop = modal.render(80);
				assertLinesWithinWidth(afterUpAtTop, 80, "SettingsModal wheel-up-top");
				assertNoNaNInAnsi(afterUpAtTop, "SettingsModal wheel-up-top");
				assert.ok(stripAnsi(afterUpAtTop.join("\n")).includes("Tab/Shift+Tab to switch sections"));

				// Wheel far past bottom boundary
				for (let i = 0; i < 25; i += 1) {
					modal.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: 3 });
				}
				const bottomLines = modal.render(80);
				const bottomView = stripAnsi(bottomLines.join("\n"));
				assertLinesWithinWidth(bottomLines, 80, "SettingsModal wheel-bottom");
				assertNoNaNInAnsi(bottomLines, "SettingsModal wheel-bottom");
				assert.notEqual(bottomView, topView, "Wheel scrolling down must advance through the 15-item list");
				assert.ok(
					bottomView.includes("(15/15)") &&
						(bottomView.includes("Git line metrics") || bottomView.includes("Session cost")),
					`Expected bottom-half built-in segments at (15/15) after wheel-down:\n${bottomView}`,
				);

				// Wheel back past top boundary -> exact return to top clamp
				for (let i = 0; i < 25; i += 1) {
					modal.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: -3 });
				}
				const backToTopLines = modal.render(80);
				assertLinesWithinWidth(backToTopLines, 80, "SettingsModal wheel-back-top");
				assert.equal(stripAnsi(backToTopLines.join("\n")), topView);

				// Wheel on chrome rows (y = 0, y = 1) must not throw
				modal.sendMouse({ type: "wheel", button: "none", x: 10, y: 0, wheelDelta: 3 });
				modal.sendMouse({ type: "wheel", button: "none", x: 10, y: 1, wheelDelta: 3 });
				assertLinesWithinWidth(modal.render(80), 80, "SettingsModal wheel-chrome");
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F6-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("/sakura-changelog wheel clamps at top and bottom, re-clamps on terminal widen, and no-ops on non-scrollable single-version view", async () => {
		const driver = await createPiHost({
			extensions: ["changelog"],
			terminal: { columns: 80, rows: 20 },
			trusted: false,
		});
		try {
			// Part A: Multi-page full changelog
			const modal1 = await driver.openCommandModal("sakura-changelog");
			try {
				const r0 = modal1.render(80);
				const range0 = parseChangelogRange(r0);
				assert.equal(range0.start, 1);
				assert.ok(range0.end < range0.total, `Expected multi-page changelog, got ${JSON.stringify(range0)}`);

				for (let i = 0; i < 5; i += 1) {
					modal1.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: -3 });
				}
				assert.equal(parseChangelogRange(modal1.render(80)).start, 1, "Wheel up at top must clamp at line 1");

				modal1.sendKey("G");
				const rEnd = modal1.render(80);
				assert.equal(parseChangelogRange(rEnd).end, range0.total, "G must jump to bottom");

				for (let i = 0; i < 5; i += 1) {
					modal1.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: 3 });
				}
				const rPastEnd = modal1.render(80);
				assert.equal(parseChangelogRange(rPastEnd).end, range0.total, "Wheel down at bottom must clamp at total");

				// Widen & heighten terminal -> re-clamp cleanly with non-blank body
				driver.setTerminalSize(140, 48);
				const rWider = modal1.render(140);
				const rangeWider = parseChangelogRange(rWider);
				assert.equal(rangeWider.end, rangeWider.total);
				assert.ok(
					rWider.slice(0, -2).some((l) => stripAnsi(l).trim().length > 0),
					"Widening terminal at bottom must not leave a blank viewport",
				);
				assertLinesWithinWidth(rWider, 140, "changelog-widened");
				assertNoNaNInAnsi(rWider, "changelog-widened");
			} finally {
				modal1.sendKey("q");
				await modal1.settled;
			}

			// Part B: Non-scrollable single-version view at rows: 48
			const modal2 = await driver.openCommandModal("sakura-changelog", "1.5.3");
			try {
				const s0 = modal2.render(100);
				const sRange0 = parseChangelogRange(s0);
				assert.equal(sRange0.start, 1);
				assert.equal(sRange0.end, sRange0.total, `Expected single-page 1.5.3 view, got ${JSON.stringify(sRange0)}`);

				for (let i = 0; i < 5; i += 1) {
					modal2.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: 3 });
				}
				for (let i = 0; i < 5; i += 1) {
					modal2.sendMouse({ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: -3 });
				}
				const s1 = modal2.render(100);
				assert.deepStrictEqual([...s1], [...s0], "Wheel on single-page view must be a no-op");
			} finally {
				modal2.sendKey("\x1b");
				await modal2.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F6-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Custom tui.select.* keybinding remapping on /sakura-changelog, Esc/Ctrl+C cancellation, and rapid 3-cycle reopen/close hygiene on both dialogs", async () => {
		const stockCancel = [...getKeybindings().getKeys("tui.select.cancel")];

		// Part A: Custom tui.select.* remapping on /sakura-changelog
		await withCustomKeybindings(
			{
				"tui.select.up": ["ctrl+p"],
				"tui.select.down": ["ctrl+n"],
				"tui.select.pageUp": ["ctrl+b"],
				"tui.select.pageDown": ["ctrl+f"],
				"tui.select.cancel": ["ctrl+x"],
			},
			async () => {
				const driverA = await createPiHost({
					extensions: ["changelog"],
					terminal: { columns: 80, rows: 18 },
					trusted: false,
				});
				try {
					const modal = await driverA.openCommandModal("sakura-changelog");
					try {
						const r0 = parseChangelogRange(modal.render(80));
						assert.equal(r0.start, 1);

						modal.sendKey("\x0e"); // ctrl+n -> down 1
						assert.equal(parseChangelogRange(modal.render(80)).start, 2);

						modal.sendKey("\x10"); // ctrl+p -> up 1
						assert.equal(parseChangelogRange(modal.render(80)).start, 1);

						modal.sendKey("\x06"); // ctrl+f -> pageDown
						assert.ok(parseChangelogRange(modal.render(80)).start > 2);

						modal.sendKey("\x02"); // ctrl+b -> pageUp
						assert.equal(parseChangelogRange(modal.render(80)).start, 1);

						modal.sendKey("\x18"); // ctrl+x -> custom cancel
						assert.equal(modal.isClosed(), true, "Custom tui.select.cancel (ctrl+x) must close changelog");
						await modal.settled;
					} finally {
						if (!modal.isClosed()) {
							modal.close();
							await modal.settled;
						}
					}
				} finally {
					await driverA.dispose();
				}
			},
		);
		assert.deepStrictEqual([...getKeybindings().getKeys("tui.select.cancel")], stockCancel);

		// Part B: 3 rapid reopen/close cycles on BOTH /zentui and /sakura-changelog
		const driverB = await createPiHost({
			extensions: ["zentui", "changelog"],
			terminal: { columns: 80, rows: 20 },
			trusted: false,
		});
		try {
			await driverB.startSession("startup");

			for (const closeKeys of [["\x1b"], ["\x03"], ["\t", "\x1b"]]) {
				const m = await driverB.openCommandModal("zentui");
				m.render(80);
				for (const k of closeKeys) m.sendKey(k);
				assert.equal(m.isClosed(), true);
				await m.settled;
			}

			for (const closeKey of ["\x1b", "q", "\r"]) {
				const m = await driverB.openCommandModal("sakura-changelog");
				m.render(80);
				m.sendKey(closeKey);
				assert.equal(m.isClosed(), true);
				await m.settled;
			}

			assert.equal(driverB.activeModal, undefined);
			const starts = driverB.emittedEvents.filter((e) => e.event === "ui_prompt_start").length;
			const ends = driverB.emittedEvents.filter((e) => e.event === "ui_prompt_end").length;
			assert.equal(starts, 6);
			assert.equal(ends, 6);
		} finally {
			await driverB.dispose();
		}
		assertPrototypesStock("F6-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Adversarial keyboard sequences and degenerate mouse events (NaN coords, wheelDelta 0/NaN, move/drag/release) never crash SettingsModal or /sakura-changelog", async () => {
		const driver = await createPiHost({
			extensions: ["zentui", "changelog"],
			terminal: { columns: 80, rows: 20 },
			trusted: false,
		});
		try {
			await driver.startSession("startup");
			const badKeys = ["", "\x00", "\x07", "\x1b[999~", "\x1bO?", "\x1b[1;9Z", "🌸日本語"];
			const badMouse: Array<Partial<TuiMouseEvent>> = [
				{ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: 0 },
				{ type: "wheel", button: "none", x: 10, y: 5, wheelDelta: Number.NaN },
				{ type: "click", button: "left", x: Number.NaN, y: Number.NaN },
				{ type: "click", button: "left", x: Number.POSITIVE_INFINITY, y: Number.NEGATIVE_INFINITY },
				{ type: "move", button: "none", x: 5, y: 5 },
				{ type: "drag", button: "left", x: 5, y: 5 },
				{ type: "release", button: "left", x: 5, y: 5 },
			];

			const fuzzModal = async (modal: ModalHandle, label: string): Promise<void> => {
				try {
					modal.render(80);
					for (const k of badKeys) modal.sendKey(k);
					for (const ev of badMouse) modal.sendMouse(ev);

					assert.equal(modal.isClosed(), false, `${label}: fuzz input must not spuriously close modal`);
					const lines = modal.render(80);
					assert.ok(lines.length > 0);
					assertLinesWithinWidth(lines, 80, label);
					assertNoNaNInAnsi(lines, label);
					assertNoHostileControls(lines, { label });
				} finally {
					modal.sendKey("\x1b");
					assert.equal(modal.isClosed(), true, `${label}: Esc must close modal after fuzz inputs`);
					await modal.settled;
				}
			};

			await fuzzModal(await driver.openCommandModal("zentui"), "SettingsModal fuzz");
			await fuzzModal(await driver.openCommandModal("sakura-changelog"), "Changelog fuzz");
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F6-5");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Zentui Core Lifecycle, Extension Status & /zentui CLI Edges", () => {
	test("extension status strips BiDi, OSC, and non-SGR CSI controls while preserving literal __ZENTUI_SGR_0__", async () => {
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			theme: loadPackTheme("truecolor"),
		});
		try {
			writeZentuiConfig(driver.agentDir, {
				footerFormat: "$cwd",
				extensionStatuses: {
					defaultPlacement: "right",
					placements: { "s-orig": "left", "s-zen": "right" },
					colorModes: { "s-orig": "original", "s-zen": "zentui" },
				},
			});
			await driver.startSession("startup");

			driver.setExtensionStatus(
				"s-orig",
				"\u202e\x1b]0;evil-title\x07\x1b[2J\x1b[38;2;100;200;250m__ZENTUI_SGR_0__ ok\x1b[0m\u2066\x07",
			);
			driver.setExtensionStatus("s-zen", "\u202d\x1b]52;c;ZGF0YQ==\x07\x1b[31m__ZENTUI_SGR_1__\t\nzen\u200f");

			const lines = driver.renderFooter(160);
			assert.equal(lines.length, 1);
			assertLinesWithinWidth(lines, 160, "F11-1");
			assertNoBidiOverrides(lines, "F11-1");
			assertNoHostileControls(lines, { label: "F11-1" });
			assertNoNaNInAnsi(lines, "F11-1");
			assertSgrBalancedOrReset(lines[0]!, "F11-1");

			const plain = stripAnsi(lines[0]!);
			assert.ok(plain.includes("__ZENTUI_SGR_0__ ok"), `Literal __ZENTUI_SGR_0__ corrupted in footer: ${plain}`);
			assert.ok(plain.includes("__ZENTUI_SGR_1__ zen"), `Literal __ZENTUI_SGR_1__ corrupted in footer: ${plain}`);
			assert.equal(plain.includes("evil-title"), false);
			assert.equal(plain.includes("ZGF0YQ=="), false);
			assert.ok(lines[0]!.includes("\x1b[38;2;100;200;250m"), "Valid SGR must be preserved in original mode");
			assert.equal(lines[0]!.includes("\x1b[31m"), false, "Raw SGR must be stripped in zentui mode");

			await driver.shutdownSession("quit");
			assertPrototypesStock("F11-1 shutdown");
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F11-1 final");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("extension status terminates unclosed original SGR to prevent bleed and strips all SGR when colorMode is none", async () => {
		const statusConfig = {
			footerFormat: "$cwd$fill$cost",
			extensionStatuses: {
				placements: { bleed: "left" },
				colorModes: { bleed: "original" },
			},
		};
		const unclosedStatus = "\x1b[1;31;44mUNCLOSED";

		// Phase A: Truecolor bleed guard
		let driverA: PiHostDriver | undefined;
		try {
			driverA = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
				theme: loadPackTheme("truecolor"),
			});
			writeZentuiConfig(driverA.agentDir, statusConfig);
			await driverA.startSession("startup");
			driverA.setExtensionStatus("bleed", unclosedStatus);

			const linesA = driverA.renderFooter(120);
			const lineA = linesA[0]!;
			assertLinesWithinWidth(linesA, 120, "F11-2 truecolor");
			assertSgrBalancedOrReset(lineA, "F11-2 truecolor");

			const idxUnclosed = lineA.indexOf("UNCLOSED");
			const idxCost = lineA.indexOf("$0.000");
			assert.ok(idxUnclosed >= 0 && idxCost > idxUnclosed, `Expected UNCLOSED before $0.000 in: ${lineA}`);
			const between = lineA.slice(idxUnclosed + "UNCLOSED".length, idxCost);
			assert.match(between, /\x1b\[0?m/, "Unclosed original SGR must be reset before following footer segments");
		} finally {
			await driverA?.dispose();
		}

		// Phase B: NO_COLOR="1" SGR strip
		let driverB: PiHostDriver | undefined;
		try {
			driverB = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, NO_COLOR: "1", TERM: "xterm-256color" },
				theme: loadPackTheme("truecolor"),
			});
			writeZentuiConfig(driverB.agentDir, statusConfig);
			await driverB.startSession("startup");
			driverB.setExtensionStatus("bleed", unclosedStatus);

			const linesB = driverB.renderFooter(120);
			assertZeroAnsi(linesB, { label: "F11-2 NO_COLOR" });
			const plainB = stripAnsi(linesB[0]!);
			assert.ok(plainB.includes("UNCLOSED"));
			assert.ok(plainB.includes("$0.000"));
		} finally {
			await driverB?.dispose();
		}

		// Phase C: theme.getColorMode() === "none" SGR strip
		let driverC: PiHostDriver | undefined;
		try {
			driverC = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
				theme: createNoColorTheme(),
			});
			writeZentuiConfig(driverC.agentDir, statusConfig);
			await driverC.startSession("startup");
			driverC.setExtensionStatus("bleed", unclosedStatus);

			const linesC = driverC.renderFooter(120);
			assertZeroAnsi(linesC, { label: "F11-2 theme none" });
			assert.ok(stripAnsi(linesC[0]!).includes("UNCLOSED"));
		} finally {
			await driverC?.dispose();
		}

		assertPrototypesStock("F11-2 final");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("prototype-polluting extension status keys (constructor, __proto__, toString) and invalid status maps never crash or pollute", async () => {
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			writeRawConfig(
				driver.agentDir,
				ZENTUI_CONFIG_NAME,
				`{
					"footerFormat": "$cwd$fill$cost",
					"extensionStatuses": {
						"defaultPlacement": "right",
						"placements": {
							"__proto__": "left",
							"constructor": "middle",
							"toString": "right",
							"hasOwnProperty": "bogus-placement",
							"bad-num": 123
						},
						"colorModes": {
							"__proto__": "original",
							"constructor": "zentui",
							"toString": "invalid-mode",
							"bad-null": null
						}
					}
				}\n`,
			);

			await driver.startSession("startup");
			driver.setExtensionStatus("__proto__", "proto-ok");
			driver.setExtensionStatus("constructor", "ctor-ok");
			driver.setExtensionStatus("toString", "str-ok");
			driver.setExtensionStatus("hasOwnProperty", "hop-ok");
			driver.setExtensionStatus("whitespace-only", "   \t\n  ");

			assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
			assert.equal(typeof ({} as Record<string, unknown>).toString, "function");
			assert.equal(({} as Record<string, unknown>).constructor, Object);

			const lines = driver.renderFooter(160);
			assertLinesWithinWidth(lines, 160, "F11-3");
			assertSgrBalancedOrReset(lines[0]!, "F11-3");
			const plain = stripAnsi(lines[0]!);
			assert.ok(plain.includes("proto-ok"), `Missing proto-ok in footer: ${plain}`);
			assert.ok(plain.includes("ctor-ok"), `Missing ctor-ok in footer: ${plain}`);
			assert.ok(plain.includes("str-ok"), `Missing str-ok in footer: ${plain}`);
			assert.ok(plain.includes("hop-ok"), `Missing hop-ok in footer: ${plain}`);
			assert.ok(plain.indexOf("proto-ok") < plain.indexOf("ctor-ok"), "left must precede middle");
			assert.ok(plain.indexOf("ctor-ok") < plain.indexOf("str-ok"), "middle must precede right");

			// Edit prototype keys inside SettingsModal Extension segments tab
			const modal = await driver.openCommandModal("zentui");
			try {
				for (let i = 0; i < 4; i += 1) modal.sendKey("\t");
				const tabView = stripAnsi(modal.render(100).join("\n"));
				assert.equal(tabView.includes("No active statuses"), false);
				assert.ok(
					tabView.includes("__proto__") && tabView.includes("constructor") && tabView.includes("toString"),
					`Expected all 3 prototype-named status keys (__proto__, constructor, toString) in Extension segments tab:\n${tabView}`,
				);

				const notifBefore = driver.notifications.length;
				modal.sendKey("\r");
				const saveNotifs = driver.notifications.slice(notifBefore);
				assert.equal(
					saveNotifs.some((n) => n.type === "error"),
					false,
					`Cycling extension status with prototype-key names must persist cleanly without error: ${JSON.stringify(saveNotifs)}`,
				);
				assert.ok(
					saveNotifs.some((n) => n.type === "info" && n.message.includes("__proto__ placement: middle")),
					`Expected info notification confirming "__proto__ placement: middle", got: ${JSON.stringify(saveNotifs)}`,
				);

				const rawSaved = readFileSync(join(driver.agentDir, ZENTUI_CONFIG_NAME), "utf8");
				assert.match(
					rawSaved,
					/"__proto__"\s*:\s*"middle"/,
					`Expected raw disk config to persist "__proto__": "middle":\n${rawSaved}`,
				);
				assert.match(
					rawSaved,
					/"constructor"\s*:\s*"middle"/,
					`Expected raw disk config to preserve "constructor": "middle":\n${rawSaved}`,
				);
				assert.match(
					rawSaved,
					/"toString"\s*:\s*"right"/,
					`Expected raw disk config to preserve "toString": "right":\n${rawSaved}`,
				);

				// Re-verify Object.prototype cleanliness AFTER saving prototype-named keys
				assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
				assert.equal(Object.hasOwn(Object.prototype, "middle"), false);
				assert.equal(typeof ({} as Record<string, unknown>).toString, "function");
				assert.equal(({} as Record<string, unknown>).constructor, Object);
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F11-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("disabling features across session_start switches cleanly uninstalls UI/patches/clock timers and agent_settled stops stuck pulse", async (t: TestContext) => {
		const clock = useFakeClock(t);
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			// Phase A: agent_settled safety reset when agent_end was skipped
			writeZentuiConfig(driver.agentDir, {
				features: { editor: true, statusLine: true, messageStyle: true, thinkingTrail: true },
				animations: { footerPulse: true },
				footerFormat: "$context",
				contextStyle: "text+gauge",
				icons: { mode: "nerd" },
			});
			await driver.startSession("startup");
			clock.tick(10);

			assert.notEqual(driver.footerComponent, undefined);
			assert.notEqual(driver.editorFactory, undefined);
			assert.notEqual(driver.hiddenThinkingLabel, undefined);
			assert.equal(isPrototypesStock().ok, false, "Prototype patches must be active when messageStyle is enabled");

			await driver.emit("agent_start");
			const beforePulse = driver.tui.requestRenderCount;
			clock.step(1_000, 250);
			assert.ok(
				driver.tui.requestRenderCount - beforePulse >= 3,
				`Expected >= 3 pulse renders during agent_start, got ${driver.tui.requestRenderCount - beforePulse}`,
			);

			// Emit agent_settled WITHOUT agent_end
			await driver.emit("agent_settled", { aborted: true });
			const afterSettled = driver.tui.requestRenderCount;
			clock.step(1_500, 250);
			assert.equal(
				driver.tui.requestRenderCount,
				afterSettled,
				"agent_settled must reset agentWorking and stop footerPulse even when agent_end was skipped",
			);

			// Phase B: Active clock timer + features disabled directly across session_start("reload") (NO session_shutdown)
			writeZentuiConfig(driver.agentDir, {
				features: { editor: true, statusLine: true, messageStyle: true, thinkingTrail: true },
				animations: { footerPulse: false },
				footerFormat: "",
				footerSegments: {
					os: false,
					cwd: true,
					gitBranch: false,
					gitStatus: false,
					runtime: false,
					context: false,
					tokens: false,
					cost: false,
					time: true,
					sessionDuration: true,
				},
			});
			await driver.startSession("reload");
			clock.tick(10);
			const beforeClock = driver.tui.requestRenderCount;
			clock.step(65_000, 5_000);
			assert.ok(driver.tui.requestRenderCount > beforeClock, "Clock timer must actively tick before disable");

			writeZentuiConfig(driver.agentDir, {
				features: { editor: false, statusLine: false, messageStyle: false, thinkingTrail: false },
				animations: { footerPulse: false },
			});
			await driver.startSession("reload");
			clock.tick(10);

			assert.equal(driver.footerComponent, undefined, "Footer must uninstall on reload with statusLine: false");
			assert.equal(driver.editorFactory, undefined, "Editor must uninstall on reload with editor: false");
			assert.equal(
				driver.hiddenThinkingLabel,
				undefined,
				"Hidden thinking label must clear when messageStyle & thinkingTrail are disabled on reload",
			);
			assertPrototypesStock("F11-4 prototypes must uninstall when messageStyle disabled on reload");

			const afterDisable = driver.tui.requestRenderCount;
			clock.step(125_000, 5_000);
			assert.equal(
				driver.tui.requestRenderCount,
				afterDisable,
				"Zero zombie clock/pulse intervals allowed after disabling statusLine on reload",
			);
		} finally {
			await driver.dispose();
			clock.restore();
		}
		assertPrototypesStock("F11-4 final");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("foreign footer/editor takeover non-clobbering, explicit reclaim, and transactional fail-soft prototype-patch rollback", async () => {
		// Part A: In-process foreign footer & editor takeover + explicit reclaim
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			await driver.startSession("startup");

			const foreignFooterFactory = (() => ({
				render: () => ["FOREIGN-FOOTER"],
				invalidate: () => {},
				dispose: () => {},
			})) as unknown as Parameters<typeof driver.ctx.ui.setFooter>[0];
			const foreignEditorFactory = (() => ({
				render: () => ["FOREIGN-EDITOR"],
				handleInput: () => {},
				invalidate: () => {},
				getText: () => "",
				setText: () => {},
			})) as unknown as Parameters<typeof driver.ctx.ui.setEditorComponent>[0];

			driver.ctx.ui.setFooter(foreignFooterFactory);
			await driver.runCommand("zentui", "statusline off");
			assert.strictEqual(driver.footerFactory, foreignFooterFactory, "statusline off must not clobber foreign footer");

			await driver.shutdownSession("quit");
			assert.strictEqual(driver.footerFactory, foreignFooterFactory, "shutdown must not clobber foreign footer");

			await driver.startSession("startup");
			assert.strictEqual(driver.footerFactory, foreignFooterFactory, "startup with statusLine:false must preserve foreign footer");

			await driver.runCommand("zentui", "statusline on");
			assert.notStrictEqual(driver.footerFactory, foreignFooterFactory, "explicit statusline on must reclaim footer");
			assert.equal(stripAnsi(driver.renderFooter(80).join("\n")).includes("FOREIGN-FOOTER"), false);

			driver.ctx.ui.setEditorComponent(foreignEditorFactory);
			await driver.runCommand("zentui", "editor off");
			assert.strictEqual(driver.editorFactory, foreignEditorFactory, "editor off must preserve foreign editor");
			assert.equal((readZentuiConfig(driver.agentDir).features as Record<string, unknown>).editor, false);
			const lastNotice = driver.notifications[driver.notifications.length - 1];
			assert.ok(lastNotice, "Expected warning when editor managed by another extension");
			assert.match(lastNotice.message, /another extension is currently managing the editor/i);

			await driver.shutdownSession("quit");
			assert.strictEqual(driver.editorFactory, foreignEditorFactory, "shutdown must preserve foreign editor");
			assertPrototypesStock("F11-5 Part A");
		} finally {
			await driver.dispose();
		}

		// Part B1: Cold-start subprocess — lock SettingsSelectorComponent.prototype.render non-writable/non-configurable
		// Verifies per-surface fail-soft isolation, intra-surface transactional rollback of ModelSelectorComponent,
		// healthy rendering of surviving surfaces, and full restoration of all 4 unlocked methods on session_shutdown.
		const selectorRollbackScript = `
			import {
				ModelSelectorComponent,
				SettingsSelectorComponent,
				ToolExecutionComponent,
				UserMessageComponent,
			} from "@earendil-works/pi-coding-agent";
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});

			const snap = (target, key) => Object.getOwnPropertyDescriptor(target, key);
			const origToolRender = snap(ToolExecutionComponent.prototype, "render");
			const origToolMouse = snap(ToolExecutionComponent.prototype, "handleMouse");
			const origUserRender = snap(UserMessageComponent.prototype, "render");
			const origModelRender = snap(ModelSelectorComponent.prototype, "render");
			const origModelSymCount = Object.getOwnPropertySymbols(ModelSelectorComponent.prototype).length;
			const origSettingsRenderFn = SettingsSelectorComponent.prototype.render;

			// Lock SettingsSelectorComponent.prototype.render non-writable & non-configurable
			Object.defineProperty(SettingsSelectorComponent.prototype, "render", {
				value: origSettingsRenderFn,
				writable: false,
				enumerable: false,
				configurable: false,
			});

			const descEq = (a, b) =>
				(a === undefined && b === undefined) ||
				(a !== undefined &&
					b !== undefined &&
					a.value === b.value &&
					a.get === b.get &&
					a.set === b.set &&
					a.writable === b.writable &&
					a.enumerable === b.enumerable &&
					a.configurable === b.configurable);

			let sessionStartThrew = false;
			let footerMounted = false;
			let editorMounted = false;
			let modelSelectorStockDuringSession = false;
			let survivingSurfacesRenderOk = false;
			let allUnlockedStockAfterShutdown = false;
			const driver = await harness.createPiHost({ extensions: ["zentui"], trusted: false });
			try {
				try {
					await driver.startSession("startup");
				} catch {
					sessionStartThrew = true;
				}
				footerMounted = driver.footerComponent !== undefined;
				editorMounted = driver.editorFactory !== undefined;
				modelSelectorStockDuringSession =
					descEq(snap(ModelSelectorComponent.prototype, "render"), origModelRender) &&
					Object.getOwnPropertySymbols(ModelSelectorComponent.prototype).length === origModelSymCount;
				try {
					const userLines = driver.createUserMessage("ok").render(60);
					const toolLines = driver
						.createToolExecution({
							toolName: "read",
							args: { path: "a.ts" },
							result: { content: [{ type: "text", text: "ok" }], isError: false },
							isPartial: false,
						})
						.render(60);
					survivingSurfacesRenderOk =
						Array.isArray(userLines) &&
						userLines.length > 0 &&
						Array.isArray(toolLines) &&
						toolLines.length > 0;
				} catch {
					survivingSurfacesRenderOk = false;
				}

				await driver.shutdownSession("quit");
				allUnlockedStockAfterShutdown =
					descEq(snap(ToolExecutionComponent.prototype, "render"), origToolRender) &&
					descEq(snap(ToolExecutionComponent.prototype, "handleMouse"), origToolMouse) &&
					descEq(snap(UserMessageComponent.prototype, "render"), origUserRender) &&
					descEq(snap(ModelSelectorComponent.prototype, "render"), origModelRender);
			} finally {
				await driver.dispose();
			}
			process.stdout.write(
				"__F11_ROLLBACK_SELECTOR__" +
					JSON.stringify({
						sessionStartThrew,
						footerMounted,
						editorMounted,
						modelSelectorStockDuringSession,
						survivingSurfacesRenderOk,
						allUnlockedStockAfterShutdown,
					}) +
					"\\n",
			);
		`;

		const resSelector = runNodeWithHost(selectorRollbackScript, { timeoutMs: 45_000 });
		assert.equal(resSelector.timedOut, false);
		assert.equal(resSelector.status, 0, `Selector transactional rollback subprocess failed:\n${resSelector.stderr}`);
		const selectorReport = extractMarkerJson<{
			sessionStartThrew: boolean;
			footerMounted: boolean;
			editorMounted: boolean;
			modelSelectorStockDuringSession: boolean;
			survivingSurfacesRenderOk: boolean;
			allUnlockedStockAfterShutdown: boolean;
		}>(resSelector.stdout, "__F11_ROLLBACK_SELECTOR__");

		assert.equal(selectorReport.sessionStartThrew, false, "installPrototypePatches must catch locked SettingsSelector prototype fail-soft");
		assert.equal(selectorReport.footerMounted, true, "Footer must remain mounted despite selector prototype patch failure");
		assert.equal(selectorReport.editorMounted, true, "Editor must remain mounted despite selector prototype patch failure");
		assert.equal(
			selectorReport.modelSelectorStockDuringSession,
			true,
			"Failed SettingsSelectorComponent.render patch must transactionally roll back paired ModelSelectorComponent.render and symbols during active session",
		);
		assert.equal(
			selectorReport.survivingSurfacesRenderOk,
			true,
			"Surviving user-message and tool-execution surfaces must render cleanly when selector border patch fails",
		);
		assert.equal(
			selectorReport.allUnlockedStockAfterShutdown,
			true,
			"session_shutdown must restore all 4 unlocked prototype methods to stock before dispose()",
		);

		// Part B2: Cold-start companion subprocess — lock ToolExecutionComponent.prototype.handleMouse non-writable/non-configurable
		// Verifies intra-surface transactional rollback of ToolExecutionComponent.prototype.render and full restoration on session_shutdown.
		const toolRollbackScript = `
			import {
				ModelSelectorComponent,
				SettingsSelectorComponent,
				ToolExecutionComponent,
				UserMessageComponent,
			} from "@earendil-works/pi-coding-agent";
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});

			const snap = (target, key) => Object.getOwnPropertyDescriptor(target, key);
			const origToolRender = snap(ToolExecutionComponent.prototype, "render");
			const origUserRender = snap(UserMessageComponent.prototype, "render");
			const origModelRender = snap(ModelSelectorComponent.prototype, "render");
			const origSettingsRender = snap(SettingsSelectorComponent.prototype, "render");
			const origToolMouseFn = ToolExecutionComponent.prototype.handleMouse;

			// Lock ToolExecutionComponent.prototype.handleMouse non-writable & non-configurable
			Object.defineProperty(ToolExecutionComponent.prototype, "handleMouse", {
				value: origToolMouseFn,
				writable: false,
				enumerable: false,
				configurable: false,
			});

			const descEq = (a, b) =>
				(a === undefined && b === undefined) ||
				(a !== undefined &&
					b !== undefined &&
					a.value === b.value &&
					a.get === b.get &&
					a.set === b.set &&
					a.writable === b.writable &&
					a.enumerable === b.enumerable &&
					a.configurable === b.configurable);

			let sessionStartThrew = false;
			let footerMounted = false;
			let editorMounted = false;
			let toolRenderStockDuringSession = false;
			let allUnlockedStockAfterShutdown = false;
			const driver = await harness.createPiHost({ extensions: ["zentui"], trusted: false });
			try {
				try {
					await driver.startSession("startup");
				} catch {
					sessionStartThrew = true;
				}
				footerMounted = driver.footerComponent !== undefined;
				editorMounted = driver.editorFactory !== undefined;
				toolRenderStockDuringSession = descEq(snap(ToolExecutionComponent.prototype, "render"), origToolRender);

				await driver.shutdownSession("quit");
				allUnlockedStockAfterShutdown =
					descEq(snap(ToolExecutionComponent.prototype, "render"), origToolRender) &&
					descEq(snap(UserMessageComponent.prototype, "render"), origUserRender) &&
					descEq(snap(ModelSelectorComponent.prototype, "render"), origModelRender) &&
					descEq(snap(SettingsSelectorComponent.prototype, "render"), origSettingsRender);
			} finally {
				await driver.dispose();
			}
			process.stdout.write(
				"__F11_ROLLBACK_TOOL__" +
					JSON.stringify({
						sessionStartThrew,
						footerMounted,
						editorMounted,
						toolRenderStockDuringSession,
						allUnlockedStockAfterShutdown,
					}) +
					"\\n",
			);
		`;

		const resTool = runNodeWithHost(toolRollbackScript, { timeoutMs: 45_000 });
		assert.equal(resTool.timedOut, false);
		assert.equal(resTool.status, 0, `ToolExecution transactional rollback subprocess failed:\n${resTool.stderr}`);
		const toolReport = extractMarkerJson<{
			sessionStartThrew: boolean;
			footerMounted: boolean;
			editorMounted: boolean;
			toolRenderStockDuringSession: boolean;
			allUnlockedStockAfterShutdown: boolean;
		}>(resTool.stdout, "__F11_ROLLBACK_TOOL__");

		assert.equal(toolReport.sessionStartThrew, false, "installPrototypePatches must catch locked ToolExecution.handleMouse fail-soft");
		assert.equal(toolReport.footerMounted, true, "Footer must remain mounted despite tool-execution prototype patch failure");
		assert.equal(toolReport.editorMounted, true, "Editor must remain mounted despite tool-execution prototype patch failure");
		assert.equal(
			toolReport.toolRenderStockDuringSession,
			true,
			"Failed ToolExecutionComponent.handleMouse patch must transactionally roll back ToolExecutionComponent.render during active session",
		);
		assert.equal(
			toolReport.allUnlockedStockAfterShutdown,
			true,
			"session_shutdown must restore all 4 unlocked prototype methods to stock before dispose()",
		);

		assertPrototypesStock("F11-5 final");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("malformed /zentui CLI args, prototype-key targets, removed fixed-editor guard, thinking-trail usageText, and hasUI:false persistence", async () => {
		// Phase A: Interactive TUI negative CLI matrix
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			writeZentuiConfig(driver.agentDir, {
				features: { editor: true, statusLine: true },
				footerFormat: "$cwd",
			});
			const initialRaw = readFileSync(join(driver.agentDir, ZENTUI_CONFIG_NAME), "utf8");
			await driver.startSession("startup");

			const invalidInvocations = [
				"editor",
				"editor on extra",
				"disable editor",
				"formatting $cwd",
				"constructor on",
				"__proto__ off",
				"toString toggle",
				"unknown-feature enable",
				"editor maybe",
			];
			for (const args of invalidInvocations) {
				const prevLen = driver.notifications.length;
				await driver.runCommand("zentui", args);
				assert.equal(
					driver.notifications.length,
					prevLen + 1,
					`Expected exactly 1 warning notification for invalid /zentui ${JSON.stringify(args)}`,
				);
				const notice = driver.notifications[driver.notifications.length - 1]!;
				assert.equal(notice.type, "warning");
				assert.match(notice.message, /Usage: \/zentui/);
				assert.ok(
					notice.message.includes("thinking-trail"),
					`usageText() must document thinking-trail (got: ${notice.message})`,
				);
			}

			for (const removedArgs of ["fixed-editor on", "fixed_editor off", "fixededitor status extra"]) {
				const prevLen = driver.notifications.length;
				await driver.runCommand("zentui", removedArgs);
				assert.equal(driver.notifications.length, prevLen + 1);
				const notice = driver.notifications[driver.notifications.length - 1]!;
				assert.equal(notice.type, "warning");
				assert.ok(notice.message.includes("removed"), `Expected removed notice for ${removedArgs}: ${notice.message}`);
				assert.ok(notice.message.includes('"tuiMode": "fullscreen"'));
			}

			// Config unchanged & Object.prototype unpolluted
			assert.equal(readFileSync(join(driver.agentDir, ZENTUI_CONFIG_NAME), "utf8"), initialRaw);
			assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);

			// Argument completions include thinking-trail commands & return null on non-match
			const thinkingCompletions = await driver.getCompletions("zentui", "thinking");
			assert.ok(Array.isArray(thinkingCompletions) && thinkingCompletions.length >= 3);
			const completionValues = thinkingCompletions.map((c) => c.value);
			assert.ok(completionValues.includes("thinking-trail enable"));
			assert.ok(completionValues.includes("thinking-trail disable"));
			assert.ok(completionValues.includes("thinking-trail toggle"));

			const noMatchCompletions = await driver.getCompletions("zentui", "zzzz-no-match");
			assert.equal(noMatchCompletions, null);
		} finally {
			await driver.dispose();
		}

		// Phase B: Headless print mode (hasUI: false + uiThrows: { notify, custom }) persists silently
		let headless: PiHostDriver | undefined;
		try {
			headless = await createPiHost({
				extensions: ["zentui"],
				mode: "print",
				hasUI: false,
				trusted: false,
				uiThrows: { notify: true, custom: true },
			});
			await headless.startSession("startup");
			await headless.runCommand("zentui", "");
			await headless.runCommand("zentui", "thinking-trail disable");
			await headless.runCommand("zentui", 'format "$cwd $cost"');

			assert.equal(headless.activeModal, undefined);
			const cfg = readZentuiConfig(headless.agentDir);
			assert.equal((cfg.features as Record<string, unknown>).thinkingTrail, false);
			assert.equal(cfg.footerFormat, "$cwd $cost");
			assertPrototypesStock("F11-6 Phase B headless");
		} finally {
			await headless?.dispose();
		}

		assertPrototypesStock("F11-6 final");
		assert.equal(getActiveSandboxCount(), 0);
	});
});
