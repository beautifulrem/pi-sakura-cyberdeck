// Real-world Pi 1.7.0 host operations, coexistence, lifecycle, interactive tours, and release gates (W6-W10).
// Strictly black-box: imports only node:*, @earendil-works/pi-coding-agent, @earendil-works/pi-tui, and ./helpers/*.ts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	assertIdentityCachedRender,
	assertLinesWithinWidth,
	assertNoNaNInAnsi,
	assertNonMutatingRender,
	assertSgrBalancedOrReset,
	assertTruecolorOnly,
	makeMouseEvent,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	MATRIX_CONFIG_NAME,
	REPO_ROOT,
	ZENTUI_CONFIG_NAME,
	copyPackageForCheck,
	createSymlinkConfig,
	createTempSandbox,
	getActiveSandboxCount,
	readMatrixConfig,
	readZentuiConfig,
	runNodeWithHost,
	runNpmScript,
	writeMatrixConfig,
	writeRawConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	Container,
	ToolExecutionComponent,
	assertPrototypesStock,
	createPiHost,
	forceRestoreStockPrototypes,
	isPrototypesStock,
	loadPackManifest,
	loadPackTheme,
	useFakeClock,
	withCustomKeybindings,
} from "./helpers/pi-harness.ts";
import type { PiHostDriver } from "./helpers/pi-harness.ts";

interface ScanToken {
	readonly kind: "ident" | "string" | "punct";
	readonly value: string;
}

function tokenizeTsSource(source: string): ScanToken[] {
	const tokens: ScanToken[] = [];
	const len = source.length;
	let i = 0;

	const skipTemplate = (): void => {
		i += 1; // opening backtick
		while (i < len) {
			const ch = source[i]!;
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === "`") {
				i += 1;
				return;
			}
			if (ch === "$" && source[i + 1] === "{") {
				i += 2;
				let depth = 1;
				while (i < len && depth > 0) {
					const inner = source[i]!;
					if (inner === "'" || inner === '"') {
						const q = inner;
						i += 1;
						while (i < len) {
							if (source[i] === "\\") {
								i += 2;
							} else if (source[i] === q) {
								i += 1;
								break;
							} else {
								i += 1;
							}
						}
						continue;
					}
					if (inner === "`") {
						skipTemplate();
						continue;
					}
					if (inner === "/" && source[i + 1] === "/") {
						while (i < len && source[i] !== "\n") i += 1;
						continue;
					}
					if (inner === "/" && source[i + 1] === "*") {
						i += 2;
						while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
						i += 2;
						continue;
					}
					if (inner === "{") depth += 1;
					else if (inner === "}") depth -= 1;
					i += 1;
				}
				continue;
			}
			i += 1;
		}
	};

	while (i < len) {
		const ch = source[i]!;
		if (ch <= " ") {
			i += 1;
			continue;
		}
		if (ch === "/" && source[i + 1] === "/") {
			i += 2;
			while (i < len && source[i] !== "\n") i += 1;
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			i += 2;
			while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			const quote = ch;
			i += 1;
			let val = "";
			while (i < len) {
				const c = source[i]!;
				if (c === "\\") {
					if (i + 1 < len) val += source[i + 1]!;
					i += 2;
					continue;
				}
				if (c === quote) {
					i += 1;
					break;
				}
				val += c;
				i += 1;
			}
			tokens.push({ kind: "string", value: val });
			continue;
		}
		if (ch === "`") {
			skipTemplate();
			tokens.push({ kind: "punct", value: "`" });
			continue;
		}
		if (/[A-Za-z_$]/.test(ch)) {
			const start = i;
			i += 1;
			while (i < len && /[A-Za-z0-9_$]/.test(source[i]!)) i += 1;
			tokens.push({ kind: "ident", value: source.slice(start, i) });
			continue;
		}
		tokens.push({ kind: "punct", value: ch });
		i += 1;
	}
	return tokens;
}

function extractRelativeImportSpecifiers(source: string): string[] {
	const tokens = tokenizeTsSource(source);
	const specs: string[] = [];

	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok.kind !== "ident") continue;

		if (tok.value === "import") {
			const prev = tokens[i - 1];
			if (prev?.kind === "punct" && prev.value === ".") continue;
			const next = tokens[i + 1];
			if (!next) continue;

			// Dynamic import("...")
			if (next.kind === "punct" && next.value === "(") {
				const arg = tokens[i + 2];
				if (arg?.kind === "string" && (arg.value.startsWith("./") || arg.value.startsWith("../"))) {
					specs.push(arg.value);
				}
				continue;
			}
			// Side-effect import "..."
			if (next.kind === "string") {
				if (next.value.startsWith("./") || next.value.startsWith("../")) {
					specs.push(next.value);
				}
				continue;
			}
			// import ... from "..." (including import type)
			let braceDepth = 0;
			for (let j = i + 1; j < tokens.length; j += 1) {
				const cur = tokens[j]!;
				if (cur.kind === "punct" && cur.value === "{") braceDepth += 1;
				else if (cur.kind === "punct" && cur.value === "}") braceDepth = Math.max(0, braceDepth - 1);
				else if (braceDepth === 0 && cur.kind === "punct" && cur.value === ";") break;
				else if (braceDepth === 0 && cur.kind === "ident" && cur.value === "from") {
					const target = tokens[j + 1];
					if (target?.kind === "string" && (target.value.startsWith("./") || target.value.startsWith("../"))) {
						specs.push(target.value);
					}
					break;
				}
			}
		} else if (tok.value === "export") {
			const next = tokens[i + 1];
			if (!next) continue;
			const second = next.kind === "ident" && next.value === "type" ? tokens[i + 2] : next;
			if (!second) continue;
			if (second.kind === "punct" && (second.value === "*" || second.value === "{")) {
				let braceDepth = 0;
				for (let j = i + 1; j < tokens.length; j += 1) {
					const cur = tokens[j]!;
					if (cur.kind === "punct" && cur.value === "{") braceDepth += 1;
					else if (cur.kind === "punct" && cur.value === "}") braceDepth = Math.max(0, braceDepth - 1);
					else if (braceDepth === 0 && cur.kind === "punct" && cur.value === ";") break;
					else if (braceDepth === 0 && cur.kind === "ident" && cur.value === "from") {
						const target = tokens[j + 1];
						if (target?.kind === "string" && (target.value.startsWith("./") || target.value.startsWith("../"))) {
							specs.push(target.value);
						}
						break;
					}
				}
			}
		}
	}

	return specs;
}

function collectTsFilesRecursive(rootDir: string): string[] {
	const results: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && entry.name.endsWith(".ts")) {
				results.push(full);
			}
		}
	};
	walk(rootDir);
	results.sort();
	return results;
}

function hexToRgb(hex: string): readonly [number, number, number] {
	const raw = hex.startsWith("#") ? hex.slice(1) : hex;
	const full =
		raw.length === 3
			? raw
					.split("")
					.map((c) => c + c)
					.join("")
			: raw;
	assert.match(full, /^[0-9a-fA-F]{6}$/, `Expected hex color, got ${JSON.stringify(hex)}`);
	return [
		Number.parseInt(full.slice(0, 2), 16),
		Number.parseInt(full.slice(2, 4), 16),
		Number.parseInt(full.slice(4, 6), 16),
	] as const;
}

function relativeLuminance(hex: string): number {
	const [r, g, b] = hexToRgb(hex).map((c) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(hex1: string, hex2: string): number {
	const l1 = relativeLuminance(hex1);
	const l2 = relativeLuminance(hex2);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("cold-load post-import PI_CODING_AGENT_DIR switching across symlinked 0o600 Profile A, nonexistent nested Profile B, corrupt Profile C, and non-regular dir Profile D", async () => {
	const sandbox = createTempSandbox("sakura-w6-");
	try {
		const initialDir = sandbox.mkdir("profile-0-initial");
		const workDir = sandbox.mkdir("work");

		// Profile A: symlinked 0o600 dotfiles
		const profileADir = sandbox.mkdir("profile-a");
		const dotfilesDir = sandbox.mkdir("dotfiles");
		const zentuiSym = createSymlinkConfig(
			profileADir,
			ZENTUI_CONFIG_NAME,
			dotfilesDir,
			{ separator: "dot", contextStyle: "text" },
			0o600,
		);
		const matrixSym = createSymlinkConfig(
			profileADir,
			MATRIX_CONFIG_NAME,
			dotfilesDir,
			{ enabled: true, fps: 12, density: 0.7, height: 5 },
			0o600,
		);

		// Profile B: nonexistent nested dir auto-created lazily
		const profileBDir = sandbox.path("nested", "deep", "profile-b");

		// Profile C: corrupt regular JSON configs
		const profileCDir = sandbox.mkdir("profile-c");
		const corruptZentuiRaw = "{corrupt zentui json!!!\n";
		const corruptMatrixRaw = "{corrupt matrix json!!!\n";
		writeRawConfig(profileCDir, ZENTUI_CONFIG_NAME, corruptZentuiRaw);
		writeRawConfig(profileCDir, MATRIX_CONFIG_NAME, corruptMatrixRaw);

		// Profile D: non-regular directory at sakura-cyberdeck-matrix.json (save refusal guard)
		const profileDDir = sandbox.mkdir("profile-d");
		sandbox.mkdir(`profile-d/${MATRIX_CONFIG_NAME}`);

		const harnessUrl = pathToFileURL(join(REPO_ROOT, "e2e/helpers/pi-harness.ts")).href;
		const assertionsUrl = pathToFileURL(join(REPO_ROOT, "e2e/helpers/assertions.ts")).href;

		const childScript = `
import assert from "node:assert/strict";
import { createPiHost, assertPrototypesStock } from ${JSON.stringify(harnessUrl)};
import { stripAnsi } from ${JSON.stringify(assertionsUrl)};

const initialDir = ${JSON.stringify(initialDir)};
const workDir = ${JSON.stringify(workDir)};
const profileADir = ${JSON.stringify(profileADir)};
const profileBDir = ${JSON.stringify(profileBDir)};
const profileCDir = ${JSON.stringify(profileCDir)};
const profileDDir = ${JSON.stringify(profileDDir)};

const driver = await createPiHost({
  extensions: ["zentui", "matrix"],
  agentDir: initialDir,
  cwd: workDir,
  trusted: false,
  contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
});

try {
  // Profile A (switched AFTER cold module import!)
  process.env.PI_CODING_AGENT_DIR = profileADir;
  await driver.startSession("startup");
  const footA = stripAnsi(driver.renderFooter(120)[0] ?? "");
  assert.ok(footA.includes(" · "), "Profile A expected dot separator: " + footA);
  assert.equal(footA.includes("█"), false, "Profile A expected text-only context: " + footA);
  await driver.runCommand("sakura-matrix", "status");
  assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: on · 12 FPS · 5 lines · density 0.7");
  await driver.runCommand("zentui", "pulse enable");
  await driver.runCommand("sakura-matrix", "fps 15");

  // Profile B (nonexistent nested dir)
  await driver.shutdownSession("new");
  process.env.PI_CODING_AGENT_DIR = profileBDir;
  await driver.startSession("new");
  await driver.runCommand("sakura-matrix", "status");
  assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");
  await driver.runCommand("zentui", "copy-friendly enable");
  await driver.runCommand("sakura-matrix", "height 6");

  // Profile C (corrupt regular JSON files)
  await driver.shutdownSession("new");
  process.env.PI_CODING_AGENT_DIR = profileCDir;
  const notifsBeforeC = driver.notifications.length;
  await driver.startSession("new");
  const warnsC = driver.notifications.slice(notifsBeforeC).filter((n) => n.type === "warning");
  assert.ok(
    warnsC.some((n) => n.message.includes("Zentui config is invalid")),
    "expected Zentui corrupt warning, got: " + JSON.stringify(warnsC),
  );
  assert.ok(
    warnsC.some((n) => n.message.includes("could not read")),
    "expected Matrix corrupt warning, got: " + JSON.stringify(warnsC),
  );

  // Zentui refuses save over corrupt regular JSON
  await driver.runCommand("zentui", "copy-friendly enable");
  assert.equal(driver.notifications.at(-1)?.type, "error");
  assert.ok(driver.notifications.at(-1)?.message.includes("Could not update Zentui settings"));

  // Matrix preserves corrupt regular JSON across status, agent_start, and rejected commands
  await driver.runCommand("sakura-matrix", "status");
  assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");
  await driver.emit("agent_start");
  assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
  await driver.emit("agent_end", { messages: [] });
  await driver.runCommand("sakura-matrix", "fps 99");
  assert.equal(driver.notifications.at(-1)?.type, "error");

  // Profile D (non-regular directory at sakura-cyberdeck-matrix.json: refuses overwrite on /sakura-matrix on)
  await driver.shutdownSession("new");
  process.env.PI_CODING_AGENT_DIR = profileDDir;
  const notifsBeforeD = driver.notifications.length;
  await driver.startSession("new");
  assert.ok(
    driver.notifications.slice(notifsBeforeD).some((n) => n.type === "warning"),
    "expected Matrix load warning for directory config",
  );
  const beforeOnD = driver.notifications.length;
  await driver.runCommand("sakura-matrix", "on");
  assert.ok(
    driver.notifications.slice(beforeOnD).some((n) => n.type === "warning" && n.message.includes("not saved")),
    "expected Matrix save refusal warning 'not saved' for directory config",
  );

  await driver.shutdownSession("quit");
  assertPrototypesStock("W6 child");
  console.log("W6_OK");
} finally {
  await driver.dispose();
}
`;

		const res = runNodeWithHost(childScript, {
			env: { ...CLEAR_TERMINAL_ENV, PI_CODING_AGENT_DIR: initialDir },
			timeoutMs: 35_000,
		});
		assert.equal(res.timedOut, false, `W6 subprocess timed out:\n${res.stderr}`);
		assert.equal(res.status, 0, `W6 subprocess failed (exit ${res.status}):\n${res.stderr}\n${res.stdout}`);
		assert.ok(res.stdout.includes("W6_OK"));

		// initialDir completely untouched (zero import-time path caching!)
		assert.deepStrictEqual(readdirSync(initialDir), []);

		// Profile A symlinks & 0o600 mode preserved, mutations applied
		assert.equal(lstatSync(zentuiSym.linkPath).isSymbolicLink(), true);
		assert.equal(lstatSync(matrixSym.linkPath).isSymbolicLink(), true);
		assert.equal(statSync(zentuiSym.targetPath).mode & 0o777, 0o600);
		assert.equal(statSync(matrixSym.targetPath).mode & 0o777, 0o600);
		assert.equal((readZentuiConfig(profileADir).animations as Record<string, boolean>).footerPulse, true);
		assert.equal(readMatrixConfig(profileADir).fps, 15);
		assert.equal(readMatrixConfig(profileADir).height, 5);
		assert.deepStrictEqual(
			readdirSync(profileADir).filter((f) => f.endsWith(".tmp")),
			[],
		);
		assert.deepStrictEqual(
			readdirSync(dotfilesDir).filter((f) => f.endsWith(".tmp")),
			[],
		);

		// Profile B lazily created nested dir, Profile A untouched
		assert.equal(existsSync(profileBDir), true);
		assert.equal((readZentuiConfig(profileBDir).features as Record<string, boolean>).copyFriendly, true);
		assert.equal(readMatrixConfig(profileBDir).height, 6);
		assert.deepStrictEqual(
			readdirSync(profileBDir).filter((f) => f.endsWith(".tmp")),
			[],
		);

		// Profile C corrupt regular JSON files preserved byte-for-byte
		assert.equal(readFileSync(join(profileCDir, ZENTUI_CONFIG_NAME), "utf8"), corruptZentuiRaw);
		assert.equal(readFileSync(join(profileCDir, MATRIX_CONFIG_NAME), "utf8"), corruptMatrixRaw);
		assert.deepStrictEqual(
			readdirSync(profileCDir).filter((f) => f.endsWith(".tmp")),
			[],
		);

		// Profile D non-regular directory at matrix config path preserved intact
		assert.equal(lstatSync(join(profileDDir, MATRIX_CONFIG_NAME)).isDirectory(), true);
	} finally {
		sandbox.cleanup();
	}
	assertPrototypesStock("W6 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W6 must not leak temp sandboxes");
});

test("third-party editor/footer/prototype-wrapper coexistence, Pi Container identity-preserving static render caching, and full restoration on session_shutdown", async () => {
	const sandbox = createTempSandbox("sakura-w7-");
	let driver: PiHostDriver | undefined;
	try {
		// Install pre-existing third-party prototype wrapper BEFORE createPiHost
		const stockToolRenderDesc = Object.getOwnPropertyDescriptor(ToolExecutionComponent.prototype, "render")!;
		const stockToolRender = stockToolRenderDesc.value as (width: number) => readonly string[];
		let foreignProtoCalls = 0;
		const foreignProtoWrapper = function (this: ToolExecutionComponent, width: number): readonly string[] {
			foreignProtoCalls += 1;
			return Reflect.apply(stockToolRender, this, [width]) as readonly string[];
		};
		Object.defineProperty(ToolExecutionComponent.prototype, "render", {
			...stockToolRenderDesc,
			value: foreignProtoWrapper,
		});

		const agentDir = sandbox.mkdir("agent");
		const workDir = sandbox.mkdir("work");
		writeZentuiConfig(agentDir, { projectRefreshIntervalMs: 0, animations: { footerPulse: false } });

		driver = await createPiHost({
			extensions: ["header", "zentui"],
			agentDir,
			cwd: workDir,
			trusted: false,
			contextUsage: { tokens: 16_000, contextWindow: 200_000, percent: 8 },
			env: { ...CLEAR_TERMINAL_ENV },
		});

		const foreignMouseLog: Array<{ type: string; x: number; y: number }> = [];
		const foreignEditorFactory = (_tui: TUI, _theme: EditorTheme, _kb: unknown) => {
			let text = "foreign line 1";
			const inner = {
				borderColor: (s: string): string => s,
				getText: (): string => text,
				setText: (next: string): void => {
					text = next;
				},
				getMode: (): string => "normal",
				isShowingAutocomplete: (): boolean => true,
				handleInput: (_data: string): void => {},
				invalidate: (): void => {},
				handleMouse: (ev: TuiMouseEvent): TuiMouseEventResult | undefined => {
					foreignMouseLog.push({ type: ev.type, x: ev.x, y: ev.y });
					return { handled: true, capture: ev.type === "press" };
				},
				render: (width: number): readonly string[] =>
					Object.freeze([
						inner.borderColor("─".repeat(Math.max(1, width))),
						text,
						inner.borderColor("─".repeat(Math.max(1, width))),
						"  /help   autocomplete item",
					]),
			};
			return inner;
		};

		type EditorFactoryArg = Parameters<typeof driver.ctx.ui.setEditorComponent>[0];
		driver.ctx.ui.setEditorComponent(foreignEditorFactory as unknown as EditorFactoryArg);

		// Stage 1: WrappedPolishedEditor composition & frozen readonly string[] safety
		await driver.startSession("startup");
		await driver.emit("resources_discover", { cwd: driver.cwd, reason: "startup" });
		await driver.waitForCondition(() => driver!.footerComponent !== undefined, {
			timeoutMs: 2_000,
			label: "W7 footer mounted",
		});

		const editor = driver.createEditor();
		const edLines = editor.render(80);
		const edPlain = edLines.map(stripAnsi);
		assert.match(edPlain[0] ?? "", /^─+$/);
		assert.ok(edPlain.some((l) => l.startsWith("│ ") && l.includes("foreign line 1")));
		assert.ok(edPlain.some((l) => l.includes("NORMAL")));
		assert.ok(edPlain.some((l) => l.includes("/help")));
		assertLinesWithinWidth(edLines, 80, "W7 WrappedPolishedEditor");
		assertNonMutatingRender(editor, 80, 60, "W7 WrappedPolishedEditor");
		assertIdentityCachedRender(editor, 80, "W7 WrappedPolishedEditor cache");

		// mouseCapture drag/release forwarding
		const pressRes = editor.handleMouse?.(
			makeMouseEvent({ type: "press", button: "left", x: 4, y: 2, width: 80, height: edLines.length }),
		);
		assert.equal(pressRes?.handled, true);
		assert.equal(pressRes?.capture, true);
		editor.handleMouse?.(
			makeMouseEvent({ type: "drag", button: "left", x: 0, y: 0, width: 80, height: edLines.length }),
		);
		assert.equal(foreignMouseLog.length, 2);
		editor.handleMouse?.(
			makeMouseEvent({ type: "release", button: "left", x: 0, y: 0, width: 80, height: edLines.length }),
		);
		assert.equal(foreignMouseLog.length, 3);
		const afterReleaseMove = editor.handleMouse?.(
			makeMouseEvent({ type: "move", button: "none", x: 0, y: 0, width: 80, height: edLines.length }),
		);
		assert.equal(afterReleaseMove, undefined);

		// Stage 2: Pi Container render budget & identity-preserving static caching across all 7 children
		const userMsg = driver.createUserMessage("Verify Container identity caching");
		const toolCard = driver.createToolExecution({
			toolName: "bash",
			args: { command: "echo cached" },
			started: true,
			argsComplete: true,
			isPartial: false,
			result: { isError: false, content: [{ type: "text", text: "cached" }] },
		});
		const modelSel = driver.createSelector("model");
		const settingsSel = driver.createSelector("settings");

		for (const [label, comp] of [
			["header", driver.headerComponent!],
			["userMsg", userMsg],
			["toolCard", toolCard],
			["modelSel", modelSel],
			["settingsSel", settingsSel],
			["editor", editor],
			["footer", driver.footerComponent!],
		] as const) {
			assertIdentityCachedRender(comp, 90, `W7 ${label} cache`);
			assertNonMutatingRender(comp, 90, 70, `W7 ${label} non-mutate`);
		}
		assert.ok(foreignProtoCalls > 0, "pre-existing third-party ToolExecutionComponent.prototype.render must be chained");

		const container = new Container();
		container.addChild(driver.headerComponent!);
		container.addChild(userMsg);
		container.addChild(toolCard);
		container.addChild(modelSel);
		container.addChild(settingsSel);
		container.addChild(editor);
		container.addChild(driver.footerComponent!);

		const frame1 = container.render(90);
		const frame1Snapshot = [...frame1];
		if (!Object.isFrozen(frame1)) Object.freeze(frame1);
		const frame2 = container.render(90);
		assert.strictEqual(frame2, frame1, "Pi Container must return exact identical array reference on unchanged static render");

		// Mutate a child and invalidate Container: must allocate fresh array, leave frozen frame1 untouched, and re-cache
		editor.setText("foreign line 2");
		container.invalidate();
		const frame3 = container.render(90);
		assert.notStrictEqual(frame3, frame1, "mutating child + invalidate() must bust Container cache");
		assert.deepStrictEqual([...frame1], frame1Snapshot, "frozen previous Container frame must never be mutated");
		assert.ok(stripAnsi(frame3.join("\n")).includes("foreign line 2"));
		assert.strictEqual(container.render(90), frame3);

		// Stage 3: Foreign footer takeover & full restoration on session_shutdown
		let foreignFooterDisposed = false;
		const foreignFooterFactory = () => ({
			render: (): string[] => ["FOREIGN FOOTER"],
			invalidate: (): void => {},
			dispose: (): void => {
				foreignFooterDisposed = true;
			},
		});
		type FooterFactoryArg = Parameters<typeof driver.ctx.ui.setFooter>[0];
		driver.ctx.ui.setFooter(foreignFooterFactory as unknown as FooterFactoryArg);

		await driver.runCommand("zentui", "statusline disable");
		assert.strictEqual(driver.footerFactory, foreignFooterFactory);
		assert.equal(foreignFooterDisposed, false);

		await driver.shutdownSession("quit");
		assert.strictEqual(driver.editorFactory, foreignEditorFactory, "foreign editor factory must be restored");
		assert.strictEqual(driver.footerFactory, foreignFooterFactory, "foreign footer must remain untouched");
		assert.equal(foreignFooterDisposed, false);
		assert.strictEqual(
			ToolExecutionComponent.prototype.render,
			foreignProtoWrapper,
			"pre-existing third-party ToolExecutionComponent.prototype.render wrapper must be restored intact",
		);
	} finally {
		await driver?.dispose();
		forceRestoreStockPrototypes();
		sandbox.cleanup();
	}
	assertPrototypesStock("W7 final stock restoration");
	assert.equal(getActiveSandboxCount(), 0, "W7 must not leak temp sandboxes");
});

test("full session lifecycle matrix (startup/new/resume/fork/reload/quit), feature disable uninstalls & timer cleanup, plus headless rpc/print/hasUI:false modes", async (t: TestContext) => {
	const sandbox = createTempSandbox("sakura-w8-");
	try {
		// Stage 1: Full interactive lifecycle matrix (Fake Clock for real timer-cleanup verification; trusted:false + projectRefreshIntervalMs:0 -> zero subprocesses)
		{
			const clock = useFakeClock(t);
			const agentDir = sandbox.mkdir("agent");
			const workDir = sandbox.mkdir("work");
			writeZentuiConfig(agentDir, {
				projectRefreshIntervalMs: 0,
				animations: { footerPulse: true },
				footerSegments: { time: true, sessionDuration: true, gitBranch: false, gitStatus: false, runtime: false },
			});
			writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });

			let driver: PiHostDriver | undefined;
			try {
				driver = await createPiHost({
					extensions: "all",
					agentDir,
					cwd: workDir,
					trusted: false,
					env: { ...CLEAR_TERMINAL_ENV },
				});

				const assertZeroTimerActivity = (label: string): void => {
					const rendersBefore = driver!.tui.requestRenderCount;
					const workingBefore = driver!.workingMessageCalls.length;
					const widgetsBefore = driver!.widgetCalls.length;
					clock.step(2_000, 100);
					assert.equal(driver!.tui.requestRenderCount, rendersBefore, `${label}: leaked render/clock/pulse timer`);
					assert.equal(driver!.workingMessageCalls.length, workingBefore, `${label}: leaked shimmer timer`);
					assert.equal(driver!.widgetCalls.length, widgetsBefore, `${label}: leaked matrix widget timer`);
				};

				// startup
				await driver.startSession("startup");
				await driver.emit("agent_start");
				const activeRendersBefore = driver.tui.requestRenderCount;
				const activeWorkingBefore = driver.workingMessageCalls.length;
				clock.step(500, 100);
				assert.ok(driver.tui.requestRenderCount > activeRendersBefore, "W8 active timers must tick before shutdown");
				assert.ok(driver.workingMessageCalls.length > activeWorkingBefore, "W8 active shimmer must tick before shutdown");
				assert.ok(driver.headerComponent !== undefined);
				assert.ok(driver.footerComponent !== undefined);
				assert.ok(driver.editorFactory !== undefined);
				assert.ok(driver.hiddenThinkingLabel !== undefined);
				assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);
				assert.ok(driver.workingMessage !== undefined);
				assert.equal(isPrototypesStock().ok, false);

				// startup -> new (disabling features across shutdown/restart)
				await driver.shutdownSession("new");
				assertPrototypesStock("W8 after shutdown(new)");
				assert.equal(driver.footerComponent, undefined);
				assert.equal(driver.editorFactory, undefined);
				assert.equal(driver.headerComponent, undefined);
				assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
				assert.equal(driver.workingMessage, undefined, "shimmer must restoreUi() on shutdown(new)");
				assert.equal(driver.workingIndicator, undefined, "shimmer must clear workingIndicator on shutdown(new)");
				assert.equal(driver.hiddenThinkingLabel, undefined);
				assertZeroTimerActivity("W8 after shutdown(new)");

				writeZentuiConfig(agentDir, {
					projectRefreshIntervalMs: 0,
					features: { editor: false, statusLine: false, messageStyle: false, thinkingTrail: false },
					animations: { footerPulse: false },
					footerSegments: { time: false, sessionDuration: false, gitBranch: false, gitStatus: false, runtime: false },
				});
				writeMatrixConfig(agentDir, { enabled: false, fps: 10, density: 0.65, height: 4 });

				await driver.startSession("new");
				assert.equal(driver.footerComponent, undefined);
				assert.equal(driver.editorFactory, undefined);
				assertPrototypesStock("W8 new disabled");
				assert.equal(driver.hiddenThinkingLabel, undefined);
				await driver.emit("agent_start");
				assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
				await driver.emit("agent_end", { messages: [] });
				await driver.emit("agent_settled", { aborted: false });

				// new -> resume (re-enabling all features)
				writeZentuiConfig(agentDir, {
					projectRefreshIntervalMs: 0,
					features: { editor: true, statusLine: true, messageStyle: true, thinkingTrail: true },
					animations: { footerPulse: true },
					footerSegments: { time: true, sessionDuration: true, gitBranch: false, gitStatus: false, runtime: false },
				});
				writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
				await driver.shutdownSession("resume");
				await driver.startSession("resume");
				assert.ok(driver.headerComponent !== undefined);
				assert.ok(driver.footerComponent !== undefined);
				assert.ok(driver.editorFactory !== undefined);
				assert.ok(driver.hiddenThinkingLabel !== undefined);

				// resume -> fork
				await driver.shutdownSession("fork");
				assertPrototypesStock("W8 after shutdown(fork)");
				await driver.startSession("fork");
				assert.ok(driver.headerComponent !== undefined);
				assert.ok(driver.footerComponent !== undefined);
				assert.ok(driver.editorFactory !== undefined);
				clock.step(500, 100);

				// Direct reload disabling features WITHOUT prior shutdown
				writeZentuiConfig(agentDir, {
					projectRefreshIntervalMs: 0,
					features: { editor: false, statusLine: false, messageStyle: false },
					animations: { footerPulse: false },
					footerSegments: { time: false, sessionDuration: false, gitBranch: false, gitStatus: false, runtime: false },
				});
				await driver.startSession("reload");
				assert.equal(driver.footerComponent, undefined, "reload with statusLine:false must uninstall prior footer");
				assert.equal(driver.editorFactory, undefined, "reload with editor:false must uninstall prior editor");
				assertPrototypesStock("W8 reload disabled patches");
				assert.equal(driver.hiddenThinkingLabel, undefined);
				assertZeroTimerActivity("W8 after direct reload disabling statusLine/time/sessionDuration/footerPulse");

				// Header ownership-tracked shutdown & idempotent double quit
				writeZentuiConfig(agentDir, {
					projectRefreshIntervalMs: 0,
					features: { editor: true, statusLine: true, messageStyle: true },
				});
				await driver.shutdownSession("reload");
				await driver.startSession("reload");
				const foreignHeader = () => ({
					render: (): string[] => ["FOREIGN HEADER"],
					invalidate: (): void => {},
				});
				type HeaderFactoryArg = Parameters<typeof driver.ctx.ui.setHeader>[0];
				driver.ctx.ui.setHeader(foreignHeader as unknown as HeaderFactoryArg);

				await driver.shutdownSession("quit");
				assert.strictEqual(
					driver.headerFactory,
					foreignHeader,
					"header ownership-tracked dispose must NOT clobber foreign header",
				);
				await driver.shutdownSession("quit");
				assertPrototypesStock("W8 double quit");
				assertZeroTimerActivity("W8 after double shutdown(quit)");
			} finally {
				clock.restore();
				await driver?.dispose();
			}
			assertPrototypesStock("W8 Stage 1 dispose");
		}

		// Stage 2: Headless modes matrix (rpc, print, tui+hasUI:false)
		const headlessModes = [
			{ label: "rpc", mode: "rpc" as const, hasUI: true },
			{ label: "print", mode: "print" as const, hasUI: false },
			{ label: "tui-no-ui", mode: "tui" as const, hasUI: false },
		];

		for (const entry of headlessModes) {
			const hAgentDir = sandbox.mkdir(`headless-${entry.label}-agent`);
			const hWorkDir = sandbox.mkdir(`headless-${entry.label}-work`);
			writeMatrixConfig(hAgentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });
			let headless: PiHostDriver | undefined;
			try {
				headless = await createPiHost({
					extensions: "all",
					agentDir: hAgentDir,
					cwd: hWorkDir,
					mode: entry.mode,
					hasUI: entry.hasUI,
					trusted: false,
					...(entry.hasUI ? {} : { uiThrows: { notify: true } }),
					env: { ...CLEAR_TERMINAL_ENV },
				});

				await headless.startSession("startup");
				await headless.emit("agent_start");
				await headless.emit("message_update", {
					message: { role: "assistant" },
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" },
				});
				await headless.emit("tool_execution_start", { toolCallId: "h1", toolName: "bash", args: {} });
				await headless.emit("tool_execution_end", { toolCallId: "h1", toolName: "bash", result: {}, isError: false });
				await headless.emit("agent_end", { messages: [] });
				await headless.emit("agent_settled", { aborted: false });

				assert.equal(headless.headerCalls, 0);
				assert.equal(headless.footerCalls, 0);
				assert.equal(headless.editorCalls, 0);
				assert.equal(headless.widgetCalls.length, 0);
				assert.equal(headless.workingMessageCalls.length, 0);
				assert.equal(headless.workingIndicatorCalls.length, 0);
				assert.equal(headless.hiddenThinkingLabelCalls.length, 0);
				assertPrototypesStock(`W8 headless ${entry.label}`);

				await headless.runCommand("zentui", "copy-friendly enable");
				assert.equal((readZentuiConfig(hAgentDir).features as Record<string, boolean>).copyFriendly, true);
				if (entry.hasUI) {
					assert.ok(headless.notifications.some((n) => n.message === "Copy-friendly mode: enabled"));
				} else {
					assert.equal(headless.notifications.length, 0);
				}

				await headless.runCommand("sakura-matrix", "preview");
				assert.equal(headless.getWidgetKeys().length, 0);

				await headless.runCommand("sakura-changelog", "1.5.3");
				if (entry.hasUI) {
					const note = headless.notifications.at(-1);
					assert.equal(note?.type, "info");
					assert.ok(note?.message.includes("1.5.3"));
					assert.ok(note!.message.split("\n").length <= 40);
				} else {
					assert.equal(headless.notifications.length, 0);
				}

				await headless.shutdownSession("quit");
				assertPrototypesStock(`W8 headless ${entry.label} post-shutdown`);
			} finally {
				await headless?.dispose();
			}
		}
	} finally {
		sandbox.cleanup();
	}
	assertPrototypesStock("W8 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W8 must not leak temp sandboxes");
});

test("interactive /sakura-changelog tour (full, version-filtered, narrow, wheel, tui.select.* keys, Ctrl+C, non-TUI fallback) + /sakura-matrix tour (help, status, 5s preview, tuning, extra-token rejection, on/off)", async (t: TestContext) => {
	const sandbox = createTempSandbox("sakura-w9-");
	try {
		const agentDir = sandbox.mkdir("agent");
		let driver: PiHostDriver | undefined;
		try {
			driver = await createPiHost({
				extensions: ["changelog", "matrix"],
				agentDir,
				cwd: sandbox.mkdir("work"),
				terminal: { rows: 20, columns: 80 },
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			});
			await driver.startSession("startup");

			// Stage 1: Interactive /sakura-changelog tour (Real Clock)
			const modal = await driver.openCommandModal("sakura-changelog");
			const page0 = modal.render(80);
			assertLinesWithinWidth(page0, 80, "W9 changelog page0");
			assertNoNaNInAnsi(page0, "W9 changelog page0");
			assert.ok(stripAnsi(page0.join("\n")).includes(`✿ ${loadPackManifest().version}`));
			assert.match(stripAnsi(page0.at(-1) ?? ""), /1-\d+\/\d+ · ↑↓ j\/k scroll/);

			const down = modal.sendMouse({
				type: "wheel",
				button: "none",
				wheelDelta: 3,
				x: 10,
				y: 5,
				width: 80,
				height: page0.length,
			});
			assert.equal(down?.handled, true);
			assert.equal(down?.render, true);
			assert.match(stripAnsi(modal.render(80).at(-1) ?? ""), /^\s*4-/);

			modal.sendMouse({
				type: "wheel",
				button: "none",
				wheelDelta: -3,
				x: 10,
				y: 5,
				width: 80,
				height: page0.length,
			});
			assert.match(stripAnsi(modal.render(80).at(-1) ?? ""), /^\s*1-/);

			// Scroll up AT top (offset === 0): render-only-on-change
			const rendersAtTop = driver.tui.requestRenderCount;
			const noop = modal.sendMouse({
				type: "wheel",
				button: "none",
				wheelDelta: -2,
				x: 10,
				y: 5,
				width: 80,
				height: page0.length,
			});
			assert.equal(noop?.handled, true);
			assert.equal(noop?.render, false, "wheel up at top must return render: false");
			assert.equal(driver.tui.requestRenderCount, rendersAtTop);

			// Close via Ctrl+C
			modal.sendKey("\x03");
			await modal.settled;
			assert.equal(modal.isClosed(), true);

			// Custom tui.select.* keybindings
			await withCustomKeybindings(
				{
					"tui.select.down": "n",
					"tui.select.up": "p",
					"tui.select.pageDown": "d",
					"tui.select.pageUp": "u",
					"tui.select.cancel": "x",
				},
				async () => {
					const kbModal = await driver!.openCommandModal("sakura-changelog");
					kbModal.render(80);
					kbModal.sendKey("n");
					assert.match(stripAnsi(kbModal.render(80).at(-1) ?? ""), /^\s*2-/);
					kbModal.sendKey("p");
					assert.match(stripAnsi(kbModal.render(80).at(-1) ?? ""), /^\s*1-/);
					kbModal.sendKey("d");
					assert.match(stripAnsi(kbModal.render(80).at(-1) ?? ""), /^\s*13-/);
					kbModal.sendKey("u");
					assert.match(stripAnsi(kbModal.render(80).at(-1) ?? ""), /^\s*1-/);
					kbModal.sendKey("x");
					await kbModal.settled;
					assert.equal(kbModal.isClosed(), true);
				},
			);

			// Version-filtered + narrow wrap + unknown version
			const vModal = await driver.openCommandModal("sakura-changelog", "v1.5.3");
			const vPlain = stripAnsi(vModal.render(80).join("\n"));
			assert.ok(vPlain.includes("✿ 1.5.3"));
			assert.equal(vPlain.includes("✿ 1.5.2"), false);

			for (const w of [12, 8, 5, 1]) {
				const narrow = vModal.render(w);
				assertLinesWithinWidth(narrow, w, `W9 changelog w=${w}`);
				assertNoNaNInAnsi(narrow, `W9 changelog w=${w}`);
				if (w === 12) {
					assert.ok(narrow.length > 0, "W9 changelog w=12 must render non-empty wrapped lines");
					const narrowPlain = narrow.map(stripAnsi).join("\n");
					assert.ok(
						narrowPlain.trim().length > 0 &&
							narrowPlain.includes("1.5.3") &&
							narrowPlain.includes("Highlights") &&
							narrowPlain.includes("Tagged") &&
							narrowPlain.includes("trails"),
						`W9 changelog w=12 must preserve changelog text without collapsing to empty, got:\n${narrowPlain}`,
					);
				}
			}
			let zeroLines: readonly string[] = [];
			assert.doesNotThrow(() => {
				zeroLines = vModal.render(0);
			});
			assert.equal(Array.isArray(zeroLines), true, "W9 changelog w=0 must return an array");
			assertLinesWithinWidth(zeroLines, 0, "W9 changelog w=0");
			vModal.sendKey("\x03");
			await vModal.settled;

			await driver.runCommand("sakura-changelog", "99.99.99");
			assert.equal(driver.notifications.at(-1)?.type, "warning");
			assert.equal(driver.notifications.at(-1)?.message, "No changelog entry for 99.99.99.");

			// Stage 2: /sakura-matrix full user tour (Fake Clock)
			const clock = useFakeClock(t);
			try {
				await driver.runCommand("sakura-matrix", "help");
				const helpMsg = driver.notifications.at(-1)?.message ?? "";
				assert.ok(helpMsg.includes("/sakura-matrix status") && helpMsg.includes("/sakura-matrix preview"));

				await driver.runCommand("sakura-matrix", "status");
				assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");

				// preview 5s auto-stop
				await driver.runCommand("sakura-matrix", "preview");
				assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix preview: 5 seconds");
				for (const w of [80, 220]) {
					const mLines = driver.renderWidget("sakura-matrix-engine", w);
					assert.equal(mLines.length, 4);
					assertLinesWithinWidth(mLines, w, `W9 matrix preview w=${w}`);
					assertTruecolorOnly(mLines, `W9 matrix preview w=${w}`);
					assertNoNaNInAnsi(mLines, `W9 matrix preview w=${w}`);
					for (const l of mLines) assertSgrBalancedOrReset(l, `W9 matrix preview w=${w}`);
				}
				clock.step(4_900, 100);
				assert.ok(driver.getWidget("sakura-matrix-engine") !== undefined);
				clock.step(200, 100);
				assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);

				// Tuning fps, density, height
				await driver.runCommand("sakura-matrix", "fps 16");
				assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 16 FPS · 4 lines · density 0.65");
				await driver.runCommand("sakura-matrix", "density 0.85");
				assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 16 FPS · 4 lines · density 0.85");
				await driver.runCommand("sakura-matrix", "height 6");
				assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix: off · 16 FPS · 6 lines · density 0.85");
				const tuned = { enabled: false, fps: 16, density: 0.85, height: 6 };
				assert.deepStrictEqual(readMatrixConfig(agentDir), tuned);

				// Invalid ranges & strict extra-token rejections
				for (const bad of [
					"fps 99",
					"density 0.1",
					"height 2",
					"on extra",
					"off now",
					"status foo",
					"help bar",
					"preview 10",
					"fps 12 34",
					"density 0.7 extra",
					"height 4 extra",
				]) {
					const prevCount = driver.notifications.length;
					await driver.runCommand("sakura-matrix", bad);
					assert.ok(driver.notifications.length > prevCount, `expected notification for '${bad}'`);
					assert.equal(driver.notifications.at(-1)?.type, "error", `expected error for '${bad}'`);
					assert.deepStrictEqual(readMatrixConfig(agentDir), tuned, `config must stay unchanged for '${bad}'`);
					assert.equal(driver.getWidget("sakura-matrix-engine"), undefined, `no widget for '${bad}'`);
				}

				// on / active agent run / off
				await driver.runCommand("sakura-matrix", "on");
				assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix enabled");
				assert.equal(readMatrixConfig(agentDir).enabled, true);

				await driver.emit("agent_start");
				assert.equal(driver.renderWidget("sakura-matrix-engine", 80).length, 6);
				await driver.emit("message_update", {
					message: { role: "assistant" },
					assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "think" },
				});
				await driver.emit("tool_execution_start", { toolCallId: "m1", toolName: "bash", args: {} });
				clock.step(300, 100);
				assert.equal(driver.renderWidget("sakura-matrix-engine", 80).length, 6);

				await driver.runCommand("sakura-matrix", "off");
				assert.equal(driver.notifications.at(-1)?.message, "Sakura Matrix disabled");
				assert.equal(driver.getWidget("sakura-matrix-engine"), undefined);
				assert.equal(readMatrixConfig(agentDir).enabled, false);
			} finally {
				clock.restore();
			}

			await driver.shutdownSession("quit");
		} finally {
			await driver?.dispose();
		}

		// Stage 3: /sakura-changelog non-TUI fallback (sequential second driver)
		let rpcDriver: PiHostDriver | undefined;
		try {
			rpcDriver = await createPiHost({
				extensions: ["changelog"],
				agentDir: sandbox.mkdir("rpc-agent"),
				cwd: sandbox.mkdir("rpc-work"),
				mode: "rpc",
				hasUI: true,
				env: { ...CLEAR_TERMINAL_ENV },
			});
			await rpcDriver.startSession("startup");
			await rpcDriver.runCommand("sakura-changelog", "1.5.3");
			const note = rpcDriver.notifications.at(-1);
			assert.equal(note?.type, "info");
			assert.ok(note?.message.includes("1.5.3"));
			assert.ok(note!.message.split("\n").length <= 40);
			assert.equal(rpcDriver.activeModal, undefined);
			await rpcDriver.shutdownSession("quit");
		} finally {
			await rpcDriver?.dispose();
		}
	} finally {
		sandbox.cleanup();
	}
	assertPrototypesStock("W9 teardown");
	assert.equal(getActiveSandboxCount(), 0, "W9 must not leak temp sandboxes");
});

test("end-to-end release & packaging verification gate (manifest, Pi 1.7.0/0.87.1 theme schema + WCAG AA, zero deps, erasable TS, zero AST import cycles, npm run check, pack:check tarball hygiene, cold subprocess clean exit)", async () => {
	const sandbox = createTempSandbox("sakura-w10-");
	try {
		// Gate 1: package.json#pi manifest, zero dependencies & docs sync
		const manifest = loadPackManifest();
		assert.equal(manifest.name, "pi-sakura-cyberdeck");
		assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
		assert.equal(manifest.type, "module");
		assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.includes("pi-package"));
		assert.deepStrictEqual(Object.keys(manifest.dependencies ?? {}), []);
		assert.equal(manifest.devDependencies, undefined);
		assert.equal(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
		assert.equal(manifest.peerDependencies?.["@earendil-works/pi-tui"], "*");

		const expectedExtensions = [
			"./extensions/header/index.ts",
			"./extensions/matrix/index.ts",
			"./extensions/zentui/index.ts",
			"./extensions/claude-shimmer/index.ts",
			"./extensions/changelog/index.ts",
		];
		assert.deepStrictEqual(manifest.pi?.extensions, expectedExtensions);
		for (const extPath of expectedExtensions) {
			assert.equal(existsSync(join(REPO_ROOT, extPath)), true, `missing extension ${extPath}`);
		}
		assert.deepStrictEqual(manifest.pi?.themes, ["./themes/sakura-macaron.json"]);
		assert.equal(existsSync(join(REPO_ROOT, "themes/sakura-macaron.json")), true);
		assert.equal(existsSync(join(REPO_ROOT, "extensions/dual-quota")), false);
		assert.equal(existsSync(join(REPO_ROOT, "extensions/zentui/fixed-editor")), false);

		assert.ok(readFileSync(join(REPO_ROOT, "scripts/dev-setup.mjs"), "utf8").includes('"1.7.0"'));
		assert.ok(readFileSync(join(REPO_ROOT, "README.md"), "utf8").includes("1.7.0"));
		assert.ok(readFileSync(join(REPO_ROOT, "README.zh-CN.md"), "utf8").includes("1.7.0"));
		const changelogHeading = /^##\s+\[?(\d+\.\d+\.\d+)\]?/m.exec(
			readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8"),
		);
		assert.equal(changelogHeading?.[1], manifest.version);

		// Gate 2: themes/sakura-macaron.json Pi 1.7.0 schema, Pi 0.87.1 compat & WCAG AA contrast
		const themeJson = JSON.parse(readFileSync(join(REPO_ROOT, "themes/sakura-macaron.json"), "utf8")) as {
			$schema?: string;
			name?: string;
			vars?: Record<string, string | number>;
			colors: Record<string, string | number>;
			export?: Record<string, string | number>;
			[key: string]: unknown;
		};
		assert.equal("appearance" in themeJson, false, "appearance must be omitted for Pi 0.87.1 schema compatibility");
		assert.equal(themeJson.$schema, "https://pi.dev/schemas/theme.schema.json");

		const piPkgDir = getPackageDir();
		const schemaPath = ["schemas/theme.schema.json", "dist/modes/interactive/theme/theme-schema.json"]
			.map((rel) => join(piPkgDir, rel))
			.find((p) => existsSync(p));
		assert.ok(schemaPath, `Installed Pi host at ${piPkgDir} must supply theme.schema.json`);

		const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
			properties: Record<string, { properties?: Record<string, unknown>; required?: string[] }>;
			required?: string[];
		};
		const allowedTop = new Set(Object.keys(schema.properties));
		for (const req of schema.required ?? []) {
			assert.ok(req in themeJson, `theme missing required top-level key '${req}'`);
		}
		for (const key of Object.keys(themeJson)) {
			assert.ok(allowedTop.has(key), `theme has unknown top-level key '${key}'`);
		}

		const colorSchema = schema.properties.colors!;
		const allowedColors = new Set(Object.keys(colorSchema.properties ?? {}));
		for (const req of colorSchema.required ?? []) {
			assert.ok(req in themeJson.colors, `theme.colors missing required key '${req}'`);
		}
		for (const key of Object.keys(themeJson.colors)) {
			assert.ok(allowedColors.has(key), `theme.colors has unknown key '${key}'`);
		}
		for (const fullscreenKey of ["scrollbarTrack", "scrollbarThumb", "searchMatchBg", "searchMatchText"]) {
			assert.ok(fullscreenKey in themeJson.colors, `expected fullscreen theme key '${fullscreenKey}'`);
		}
		if (themeJson.export && schema.properties.export?.properties) {
			const allowedExport = new Set(Object.keys(schema.properties.export.properties));
			for (const key of Object.keys(themeJson.export)) {
				assert.ok(allowedExport.has(key), `theme.export has unknown key '${key}'`);
			}
		}

		const vars = themeJson.vars ?? {};
		const usedVars = new Set<string>();
		const resolveColorVal = (val: string | number, seen = new Set<string>()): string | number => {
			if (typeof val === "number") {
				assert.ok(Number.isInteger(val) && val >= 0 && val <= 255, `invalid 256-color index: ${val}`);
				return val;
			}
			if (val === "" || /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(val)) return val;
			assert.ok(val in vars, `unresolved theme var '${val}'`);
			assert.equal(seen.has(val), false, `circular theme var '${val}'`);
			seen.add(val);
			usedVars.add(val);
			return resolveColorVal(vars[val]!, seen);
		};
		for (const val of Object.values(themeJson.colors)) resolveColorVal(val);
		for (const val of Object.values(themeJson.export ?? {})) resolveColorVal(val);
		for (const varName of Object.keys(vars)) {
			assert.ok(usedVars.has(varName), `unused theme var '${varName}'`);
		}

		// Construct real Pi Theme instances in both color modes
		assert.equal(loadPackTheme("truecolor").getColorMode(), "truecolor");
		assert.equal(loadPackTheme("256color").getColorMode(), "256color");

		// WCAG AA contrast checks
		const packBg = String(resolveColorVal(vars.bg ?? "#14111A"));
		const resolveTokenHex = (token: string): string => {
			const v = resolveColorVal(themeJson.colors[token]!);
			assert.equal(typeof v, "string");
			return v as string;
		};
		for (const token of [
			"text",
			"muted",
			"dim",
			"thinkingText",
			"toolOutput",
			"accent",
			"success",
			"error",
			"warning",
			"toolTitle",
			"mdHeading",
			"mdLink",
			"mdCode",
			"customMessageLabel",
			"bashMode",
		]) {
			const ratio = contrastRatio(resolveTokenHex(token), packBg);
			assert.ok(ratio >= 4.5, `WCAG AA contrast for '${token}' (${ratio.toFixed(2)}:1) must be >= 4.5:1`);
		}
		assert.ok(contrastRatio(resolveTokenHex("searchMatchText"), resolveTokenHex("searchMatchBg")) >= 4.5);
		assert.ok(contrastRatio(resolveTokenHex("text"), resolveTokenHex("selectedBg")) >= 4.5);
		for (const borderToken of ["border", "borderMuted"]) {
			const ratio = contrastRatio(resolveTokenHex(borderToken), packBg);
			assert.ok(ratio >= 2.0, `border contrast for '${borderToken}' (${ratio.toFixed(2)}:1) must be >= 2.0:1`);
		}

		// Gate 3: Native Node erasable TypeScript across all extensions/**/*.ts
		const extFiles = collectTsFilesRecursive(join(REPO_ROOT, "extensions"));
		assert.ok(extFiles.length >= 25, `expected >= 25 extension TS files, found ${extFiles.length}`);
		for (const file of extFiles) {
			assert.doesNotThrow(
				() => stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" }),
				`${relative(REPO_ROOT, file)} must use erasable TypeScript syntax`,
			);
		}

		// Gate 4: Zero AST / static import cycles across extensions/**/*.ts (value + type-only)
		const adj = new Map<string, string[]>();
		let edgeCount = 0;
		for (const file of extFiles) {
			const relSpecs = extractRelativeImportSpecifiers(readFileSync(file, "utf8"));
			const neighbors: string[] = [];
			for (const spec of relSpecs) {
				const base = resolve(dirname(file), spec);
				const resolved = [base, `${base}.ts`, join(base, "index.ts")].find(
					(cand) => existsSync(cand) && statSync(cand).isFile(),
				);
				if (resolved) {
					neighbors.push(resolved);
					edgeCount += 1;
				}
			}
			adj.set(file, neighbors);
		}
		assert.ok(edgeCount > 0, "expected > 0 resolved internal import edges across extensions/**/*.ts");

		const color = new Map<string, 0 | 1 | 2>();
		const stack: string[] = [];
		const cycles: string[][] = [];
		const dfs = (node: string): void => {
			color.set(node, 1);
			stack.push(node);
			for (const next of adj.get(node) ?? []) {
				const state = color.get(next) ?? 0;
				if (state === 1) {
					const startIdx = stack.indexOf(next);
					cycles.push([...stack.slice(startIdx), next].map((p) => relative(REPO_ROOT, p)));
				} else if (state === 0) {
					dfs(next);
				}
			}
			stack.pop();
			color.set(node, 2);
		};
		for (const file of extFiles) {
			if ((color.get(file) ?? 0) === 0) dfs(file);
		}
		assert.deepStrictEqual(
			cycles,
			[],
			`Unexpected import cycle(s) in extensions/: ${cycles.map((c) => c.join(" -> ")).join("; ")}`,
		);

		// Gate 5: npm run check (repo + isolated package copy)
		const checkRes = runNpmScript("check", { timeoutMs: 30_000 });
		assert.equal(checkRes.timedOut, false);
		assert.equal(checkRes.status, 0, `npm run check failed:\n${checkRes.stderr}\n${checkRes.stdout}`);
		assert.ok(checkRes.stdout.includes("package check passed"));

		const pkgCopy = copyPackageForCheck(sandbox);
		const copyCheckRes = runNpmScript("check", { cwd: pkgCopy, timeoutMs: 30_000 });
		assert.equal(copyCheckRes.timedOut, false);
		assert.equal(copyCheckRes.status, 0, `isolated copy npm run check failed:\n${copyCheckRes.stderr}\n${copyCheckRes.stdout}`);

		// Gate 6: npm run pack:check & tarball file hygiene
		const packCheckRes = runNpmScript("pack:check", { timeoutMs: 30_000 });
		assert.equal(packCheckRes.timedOut, false);
		assert.equal(packCheckRes.status, 0, `npm run pack:check failed:\n${packCheckRes.stderr}\n${packCheckRes.stdout}`);

		const packJsonRes = spawnSync("npm", ["pack", "--dry-run", "--json"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(packJsonRes.status, 0, `npm pack --dry-run --json failed:\n${packJsonRes.stderr}`);
		const parsedPack = JSON.parse(packJsonRes.stdout) as unknown;
		const pkgEntry = Array.isArray(parsedPack)
			? (parsedPack[0] as { files: Array<{ path: string }> })
			: Object.values(parsedPack as Record<string, { files: Array<{ path: string }> }>)[0]!;
		const packedPaths = pkgEntry.files.map((f) => f.path);

		for (const mustInclude of [
			"package.json",
			"README.md",
			"CHANGELOG.md",
			"LICENSE",
			"NOTICE",
			"themes/sakura-macaron.json",
			...expectedExtensions.map((p) => p.replace(/^\.\//, "")),
		]) {
			assert.ok(packedPaths.includes(mustInclude), `tarball missing required file '${mustInclude}'`);
		}
		for (const forbiddenRe of [
			/^e2e\//,
			/^test\//,
			/^scripts\//,
			/^\.dev\//,
			/^tsconfig\.json$/,
		]) {
			const leaks = packedPaths.filter((p) => forbiddenRe.test(p));
			assert.deepStrictEqual(leaks, [], `tarball leaked forbidden files matching ${forbiddenRe}: ${JSON.stringify(leaks)}`);
		}

		// Gate 7: Cold subprocess clean exit (7A graceful lifecycle + 7B active unref'd timers)
		const harnessUrl = pathToFileURL(join(REPO_ROOT, "e2e/helpers/pi-harness.ts")).href;
		const fixturesUrl = pathToFileURL(join(REPO_ROOT, "e2e/helpers/fixtures.ts")).href;

		const sub7aAgent = sandbox.mkdir("sub7a-agent");
		const sub7aWork = sandbox.mkdir("sub7a-work");
		const gracefulExitCode = `
import assert from "node:assert/strict";
import { createPiHost, assertPrototypesStock } from ${JSON.stringify(harnessUrl)};
import { getActiveSandboxCount, writeMatrixConfig, writeZentuiConfig } from ${JSON.stringify(fixturesUrl)};

const agentDir = ${JSON.stringify(sub7aAgent)};
const cwd = ${JSON.stringify(sub7aWork)};
writeZentuiConfig(agentDir, { animations: { footerPulse: true }, footerSegments: { time: true, sessionDuration: true } });
writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });

const driver = await createPiHost({ extensions: "all", agentDir, cwd, trusted: false });
await driver.startSession("startup");
await driver.emit("agent_start");
await driver.emit("message_update", {
  message: { role: "assistant", usage: { totalTokens: 50_000 } },
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" },
});
await driver.emit("tool_execution_start", { toolCallId: "g1", toolName: "bash", args: {} });
await driver.emit("tool_execution_end", { toolCallId: "g1", toolName: "bash", result: {}, isError: false });
await driver.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
await driver.emit("agent_settled", { aborted: false });
const modal = await driver.openCommandModal("zentui");
modal.render(90);
modal.sendKey("\\x1b");
await modal.settled;
await driver.shutdownSession("quit");
await driver.dispose();
assertPrototypesStock("W10 7A");
assert.equal(getActiveSandboxCount(), 0);
console.log("W10_GRACEFUL_EXIT_OK");
`;

		const res7a = runNodeWithHost(gracefulExitCode, {
			env: { ...CLEAR_TERMINAL_ENV },
			timeoutMs: 35_000,
		});
		assert.equal(res7a.timedOut, false, "W10 7A graceful exit subprocess hung on leaked timer");
		assert.equal(res7a.status, 0, `W10 7A failed:\n${res7a.stderr}\n${res7a.stdout}`);
		assert.ok(res7a.stdout.includes("W10_GRACEFUL_EXIT_OK"));

		const sub7bAgent = sandbox.mkdir("sub7b-agent");
		const sub7bWork = sandbox.mkdir("sub7b-work");
		const unrefExitCode = `
import assert from "node:assert/strict";
import { createPiHost } from ${JSON.stringify(harnessUrl)};
import { writeMatrixConfig, writeZentuiConfig } from ${JSON.stringify(fixturesUrl)};

const agentDir = ${JSON.stringify(sub7bAgent)};
const cwd = ${JSON.stringify(sub7bWork)};
writeZentuiConfig(agentDir, { animations: { footerPulse: true }, footerSegments: { time: true, sessionDuration: true } });
writeMatrixConfig(agentDir, { enabled: true, fps: 10, density: 0.65, height: 4 });

const driver = await createPiHost({ extensions: "all", agentDir, cwd, trusted: false });
await driver.startSession("startup");
await driver.emit("agent_start");
await driver.emit("message_update", {
  message: { role: "assistant", usage: { totalTokens: 60_000 } },
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "active" },
});
const refTimers = process.getActiveResourcesInfo().filter((r) => r === "Timeout");
assert.deepStrictEqual(refTimers, [], "all active extension timers/defers must call .unref()");
console.log("W10_UNREF_EXIT_OK");
`;

		const res7b = runNodeWithHost(unrefExitCode, {
			env: { ...CLEAR_TERMINAL_ENV },
			timeoutMs: 35_000,
		});
		assert.equal(res7b.timedOut, false, "W10 7B active unref'd timers subprocess hung (an interval/timer is missing .unref())");
		assert.equal(res7b.status, 0, `W10 7B failed:\n${res7b.stderr}\n${res7b.stdout}`);
		assert.ok(res7b.stdout.includes("W10_UNREF_EXIT_OK"));
	} finally {
		sandbox.cleanup();
	}
	assertPrototypesStock("W10 final");
	assert.equal(getActiveSandboxCount(), 0, "W10 must not leak temp sandboxes");
});
