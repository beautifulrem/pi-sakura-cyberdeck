// Tier 2 E2E — Boundary, Edge & Negative Corner Cases
// Host/Packaging/Manifest/Theme, Readonly Render Contract,
//         Lazy --agent-dir & Atomic Config I/O, Color Modes & TUI Gating.
// Strict black-box: public Pi 1.7.0 APIs, package.json#pi, scripts, and ./helpers/* only.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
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
	MATRIX_CONFIG_NAME,
	REPO_ROOT,
	ZENTUI_CONFIG_NAME,
	copyPackageForCheck,
	createSymlinkConfig,
	createTempSandbox,
	getActiveSandboxCount,
	readMatrixConfig,
	readZentuiConfig,
	runE2eRunner,
	runNodeWithHost,
	writeOversizedConfig,
	writeRawConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	Container,
	Theme,
	VERSION,
	assertPrototypesStock,
	createNoColorTheme,
	createPiHost,
	loadPackManifest,
	loadPackTheme,
	resolvePackExtensionPaths,
} from "./helpers/pi-harness.ts";
import type { PiHostDriver } from "./helpers/pi-harness.ts";

const HELPERS_HARNESS_URL = new URL("./helpers/pi-harness.ts", import.meta.url).href;

function compareSemver(a: string, b: string): number {
	const parse = (v: string): number[] =>
		v
			.split("-")[0]!
			.split(".")
			.map((part) => Number.parseInt(part, 10) || 0);
	const pa = parse(a);
	const pb = parse(b);
	for (let i = 0; i < 3; i += 1) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

function runCheckIn(dir: string) {
	return spawnSync(process.execPath, ["scripts/check.mjs"], {
		cwd: dir,
		encoding: "utf8",
		timeout: 30_000,
	});
}

function extractMarkerJson<T>(stdout: string, marker: string): T {
	const idx = stdout.lastIndexOf(marker);
	assert.ok(idx !== -1, `Expected marker ${marker} in stdout:\n${stdout}`);
	const raw = stdout.slice(idx + marker.length).trim();
	return JSON.parse(raw) as T;
}

describe("Pi 1.7.0 Dev Host, Packaging, Manifest & Theme Edges", () => {
	test("dev-setup defaults to Pi 1.7.0, docs/manifest stay in sync, and Pi 1.7.0 strict exports reject deep internal subpaths", () => {
		const devSetupSrc = readFileSync(join(REPO_ROOT, "scripts/dev-setup.mjs"), "utf8");
		const readmeEn = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
		const readmeZh = readFileSync(join(REPO_ROOT, "README.zh-CN.md"), "utf8");
		const manifest = loadPackManifest();

		assert.match(devSetupSrc, /PI_VERSION\s*\?\?\s*["']1\.7\.0["']/);
		assert.equal(/PI_VERSION\s*\?\?\s*["']1\.5\.2["']/.test(devSetupSrc), false);
		assert.ok(compareSemver(VERSION, "1.7.0") >= 0, `Expected Pi host VERSION >= 1.7.0, got ${VERSION}`);
		assert.ok(readmeEn.includes("1.7.0"), "README.md must document Pi 1.7.0");
		assert.ok(readmeZh.includes("1.7.0"), "README.zh-CN.md must document Pi 1.7.0");

		assert.deepStrictEqual(Object.keys(manifest.dependencies ?? {}), []);
		assert.equal(manifest.devDependencies, undefined);
		assert.equal(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
		assert.equal(manifest.peerDependencies?.["@earendil-works/pi-tui"], "*");

		const hostWorkspace = resolve(getPackageDir(), "../../..");
		const piPkgJson = JSON.parse(readFileSync(join(getPackageDir(), "package.json"), "utf8")) as {
			exports?: Record<string, unknown>;
		};
		assert.equal(
			Object.hasOwn(piPkgJson.exports ?? {}, "./dist/config.js"),
			false,
			"Pi 1.7.0 exports must not expose ./dist/config.js",
		);

		const deepImportRes = runNodeWithHost('await import("@earendil-works/pi-coding-agent/dist/config.js");', {
			cwd: hostWorkspace,
		});
		assert.equal(deepImportRes.timedOut, false);
		assert.notEqual(deepImportRes.status, 0, "Deep internal subpath import must fail under Pi 1.7.0 exports");
		assert.match(
			deepImportRes.stderr,
			/ERR_PACKAGE_PATH_NOT_EXPORTED|Package subpath/i,
			`Unexpected stderr for deep subpath rejection: ${deepImportRes.stderr}`,
		);

		const undeclaredAgentCoreRes = runNodeWithHost('await import("@earendil-works/pi-agent-core");');
		assert.equal(undeclaredAgentCoreRes.timedOut, false);
		assert.notEqual(
			undeclaredAgentCoreRes.status,
			0,
			"Undeclared @earendil-works/pi-agent-core must not be importable via pack resolver",
		);

		assertPrototypesStock("F1-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("scripts/check.mjs rejects missing declared resources, version mismatch, bundled dependencies, devDependencies, and resurrected fixed-editor", () => {
		const sandbox = createTempSandbox("sakura-e2e-f1-check-neg-");
		try {
			// Copy 1: missing declared extension file
			const copy1 = copyPackageForCheck(sandbox, { dir: "c1-missing-ext" });
			unlinkSync(join(copy1, "extensions/header/index.ts"));
			const res1 = runCheckIn(copy1);
			assert.notEqual(res1.status, 0, "Missing extension file must fail check.mjs");
			assert.match(res1.stderr, /missing .*extensions\/header\/index\.ts/i);

			// Copy 2: missing declared theme file
			const copy2 = copyPackageForCheck(sandbox, { dir: "c2-missing-theme" });
			unlinkSync(join(copy2, "themes/sakura-macaron.json"));
			const res2 = runCheckIn(copy2);
			assert.notEqual(res2.status, 0, "Missing theme file must fail check.mjs");
			assert.match(res2.stderr, /missing .*themes\/sakura-macaron\.json/i);

			// Copy 3: package.json vs CHANGELOG.md version mismatch
			const copy3 = copyPackageForCheck(sandbox, { dir: "c3-ver-mismatch" });
			const pkg3 = JSON.parse(readFileSync(join(copy3, "package.json"), "utf8")) as Record<string, unknown>;
			pkg3.version = "9.9.9";
			writeFileSync(join(copy3, "package.json"), `${JSON.stringify(pkg3, null, 2)}\n`, "utf8");
			const res3 = runCheckIn(copy3);
			assert.notEqual(res3.status, 0, "Version mismatch with CHANGELOG.md must fail check.mjs");
			assert.match(res3.stderr, /CHANGELOG\.md must start with the package version/i);

			// Copy 4: bundled host dependency
			const copy4 = copyPackageForCheck(sandbox, { dir: "c4-host-dep" });
			const pkg4 = JSON.parse(readFileSync(join(copy4, "package.json"), "utf8")) as Record<string, unknown>;
			pkg4.dependencies = { "@earendil-works/pi-tui": "1.7.0" };
			writeFileSync(join(copy4, "package.json"), `${JSON.stringify(pkg4, null, 2)}\n`, "utf8");
			const res4 = runCheckIn(copy4);
			assert.notEqual(res4.status, 0, "Bundled @earendil-works/pi-tui dependency must fail check.mjs");
			assert.match(res4.stderr, /must not be a dependency/i);

			// Copy 5: devDependencies present
			const copy5 = copyPackageForCheck(sandbox, { dir: "c5-devdeps" });
			const pkg5 = JSON.parse(readFileSync(join(copy5, "package.json"), "utf8")) as Record<string, unknown>;
			pkg5.devDependencies = { typescript: "5.8.0" };
			writeFileSync(join(copy5, "package.json"), `${JSON.stringify(pkg5, null, 2)}\n`, "utf8");
			const res5 = runCheckIn(copy5);
			assert.notEqual(res5.status, 0, "devDependencies must fail check.mjs");
			assert.match(res5.stderr, /dev tooling lives in \.dev\//i);

			// Copy 6: resurrected removed fixed-editor directory
			const copy6 = copyPackageForCheck(sandbox, { dir: "c6-fixed-editor" });
			sandbox.writeFile("c6-fixed-editor/extensions/zentui/fixed-editor/index.ts", "export default function () {}\n");
			const res6 = runCheckIn(copy6);
			assert.notEqual(res6.status, 0, "Resurrected fixed-editor must fail check.mjs");
			assert.match(res6.stderr, /fixed editor was removed/i);
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F1-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("themes/sakura-macaron.json satisfies Pi 1.7.0 theme schema, var hygiene, transparent bg tokens, and truecolor/256color Theme construction", () => {
		const themePath = join(REPO_ROOT, "themes/sakura-macaron.json");
		const themeJson = JSON.parse(readFileSync(themePath, "utf8")) as {
			$schema?: string;
			name: string;
			vars?: Record<string, string | number>;
			colors: Record<string, string | number>;
			export?: Record<string, string | number>;
			[key: string]: unknown;
		};

		const schemaPath = join(getPackageDir(), "schemas", "theme.schema.json");
		assert.ok(existsSync(schemaPath), `Pi 1.7.0 theme schema missing at ${schemaPath}`);
		const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
			additionalProperties?: boolean;
			properties: {
				colors: {
					additionalProperties?: boolean;
					required: string[];
					properties: Record<string, unknown>;
				};
				export?: {
					additionalProperties?: boolean;
					properties: Record<string, unknown>;
				};
				[key: string]: unknown;
			};
		};

		// Top-level strict allowlist
		const allowedTopKeys = new Set(Object.keys(schema.properties));
		for (const key of Object.keys(themeJson)) {
			assert.ok(allowedTopKeys.has(key), `Unknown top-level theme key: ${key}`);
		}

		// Colors strict allowlist + all 51 required tokens + thinkingMax
		const allowedColorKeys = new Set(Object.keys(schema.properties.colors.properties));
		for (const key of Object.keys(themeJson.colors)) {
			assert.ok(allowedColorKeys.has(key), `Unknown theme color token: ${key}`);
		}
		assert.ok(schema.properties.colors.required.length >= 51, "Expected >= 51 required theme tokens in Pi 1.7.0 schema");
		for (const reqKey of schema.properties.colors.required) {
			assert.ok(Object.hasOwn(themeJson.colors, reqKey), `Missing required theme color token: ${reqKey}`);
		}
		assert.ok(Object.hasOwn(themeJson.colors, "thinkingMax"), "Missing optional thinkingMax token");

		// Export keys strict allowlist
		if (themeJson.export && schema.properties.export) {
			const allowedExportKeys = new Set(Object.keys(schema.properties.export.properties));
			for (const key of Object.keys(themeJson.export)) {
				assert.ok(allowedExportKeys.has(key), `Unknown theme export key: ${key}`);
			}
		}

		// Var hygiene: zero unused vars, zero undefined non-hex/non-empty string references, zero circular refs
		const vars = themeJson.vars ?? {};
		const usedVars = new Set<string>();
		const resolveVar = (val: string | number, seen: Set<string>): void => {
			if (typeof val === "number") {
				assert.ok(Number.isInteger(val) && val >= 0 && val <= 255, `Invalid 256-color index in theme: ${val}`);
				return;
			}
			if (val === "" || /^#[0-9a-fA-F]{6}$/.test(val)) return;
			assert.ok(Object.hasOwn(vars, val), `Undefined theme var reference: ${val}`);
			assert.equal(seen.has(val), false, `Circular theme var reference: ${val}`);
			usedVars.add(val);
			seen.add(val);
			resolveVar(vars[val]!, seen);
		};
		for (const val of Object.values(themeJson.colors)) {
			resolveVar(val, new Set<string>());
		}
		for (const val of Object.values(themeJson.export ?? {})) {
			resolveVar(val, new Set<string>());
		}
		for (const varName of Object.keys(vars)) {
			assert.ok(usedVars.has(varName), `Unused theme var: ${varName}`);
		}

		// All 5 transparent background tokens must be ""
		for (const bgToken of ["userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg"]) {
			assert.equal(themeJson.colors[bgToken], "", `Expected transparent "" for ${bgToken}`);
		}

		// Real Pi 1.7.0 Theme instantiation in truecolor & 256color
		const tcTheme = loadPackTheme("truecolor");
		const c256Theme = loadPackTheme("256color");
		assert.ok(tcTheme instanceof Theme);
		assert.ok(c256Theme instanceof Theme);
		assert.equal(tcTheme.getColorMode(), "truecolor");
		assert.equal(c256Theme.getColorMode(), "256color");
		assertTruecolorOnly(tcTheme.fg("accent", "sakura"), "F1-3 truecolor");
		assert256ColorOnly(c256Theme.fg("accent", "sakura"), "F1-3 256color");

		assertPrototypesStock("F1-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("e2e/run.mjs CLI rejects invalid --tier, missing values, unknown flags, nonexistent/incomplete --host-root, and normalizes workspace --host-root", () => {
		const sandbox = createTempSandbox("sakura-e2e-f1-runner-");
		try {
			const incompleteHost = sandbox.mkdir("incomplete-pi");
			sandbox.writeFile(
				"incomplete-pi/package.json",
				JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.7.0" }),
			);

			const badTier = runE2eRunner(["--tier=9"], { env: { PI_HOST_ROOT: undefined } });
			assert.equal(badTier.timedOut, false);
			assert.equal(badTier.status, 2);
			assert.match(badTier.stderr, /Invalid --tier/i);
			assert.match(badTier.stderr, /Usage:/);

			const missingTierVal = runE2eRunner(["--tier="], { env: { PI_HOST_ROOT: undefined } });
			assert.equal(missingTierVal.timedOut, false);
			assert.equal(missingTierVal.status, 2);
			assert.match(missingTierVal.stderr, /Missing value/i);

			const missingHostVal = runE2eRunner(["--host-root"], { env: { PI_HOST_ROOT: undefined } });
			assert.equal(missingHostVal.timedOut, false);
			assert.equal(missingHostVal.status, 2);
			assert.match(missingHostVal.stderr, /Missing value/i);

			const unknownFlag = runE2eRunner(["--not-a-real-flag"], { env: { PI_HOST_ROOT: undefined } });
			assert.equal(unknownFlag.timedOut, false);
			assert.equal(unknownFlag.status, 2);
			assert.match(unknownFlag.stderr, /Unknown option/i);

			const nonexistentHost = runE2eRunner(["--host-root", sandbox.path("does-not-exist"), "--list"], {
				env: { PI_HOST_ROOT: undefined },
			});
			assert.equal(nonexistentHost.timedOut, false);
			assert.equal(nonexistentHost.status, 1);
			assert.match(nonexistentHost.stderr, /Unable to locate @earendil-works\/pi-coding-agent/i);
			assert.match(nonexistentHost.stderr, /dev:setup/);

			const incompleteRes = runE2eRunner(["--host-root", incompleteHost, "--list"], {
				env: { PI_HOST_ROOT: undefined },
			});
			assert.equal(incompleteRes.timedOut, false);
			assert.equal(incompleteRes.status, 1);
			assert.match(incompleteRes.stderr, /@earendil-works\/pi-tui could not be resolved/i);

			// Positive normalization: workspace directory containing node_modules/@earendil-works/pi-coding-agent
			const devDir = join(REPO_ROOT, ".dev");
			const workspaceHost = existsSync(join(devDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"))
				? devDir
				: resolve(getPackageDir(), "../../..");
			const workspaceList = runE2eRunner(["--host-root", workspaceHost, "--tier=2", "--list"], {
				env: { PI_HOST_ROOT: undefined },
			});
			assert.equal(workspaceList.timedOut, false);
			assert.equal(workspaceList.status, 0, `Workspace --host-root normalization failed:\n${workspaceList.stderr}`);
			assert.match(workspaceList.stdout, /Pi host:/);
			assert.match(workspaceList.stdout, /tier2-host-config-color-edges\.test\.ts/);
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F1-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Multi-extension manifest loads all 5 extensions cleanly without command collision, passes erasable TS stripping, and empty extension host stays inert", async () => {
		const paths = resolvePackExtensionPaths("all");
		assert.equal(paths.length, 5, "Expected exact 5 declared extensions in package.json#pi.extensions");
		for (const extPath of paths) {
			assert.ok(existsSync(extPath), `Missing declared extension file: ${extPath}`);
			const src = readFileSync(extPath, "utf8");
			assert.doesNotThrow(
				() => stripTypeScriptTypes(src, { mode: "strip" }),
				`Declared extension must use erasable TypeScript: ${extPath}`,
			);
		}

		// Load all 5 extensions simultaneously
		let driver: PiHostDriver | undefined;
		try {
			driver = await createPiHost({ extensions: "all", trusted: false });
			assert.equal(driver.loadedExtensions.length, 5);
			const commands = [...driver.getRegisteredCommands()].sort();
			assert.deepStrictEqual(commands, ["sakura-changelog", "sakura-matrix", "zentui"]);
			await driver.startSession("startup");
			assert.notEqual(driver.headerComponent, undefined);
			assert.notEqual(driver.footerComponent, undefined);
			assert.notEqual(driver.editorFactory, undefined);
			await driver.shutdownSession("quit");
			assertPrototypesStock("F1-5 full pack shutdown");
		} finally {
			await driver?.dispose();
		}

		// Empty extension host starts cleanly with zero pack hooks
		let emptyDriver: PiHostDriver | undefined;
		try {
			emptyDriver = await createPiHost({ extensions: [] });
			assert.equal(emptyDriver.loadedExtensions.length, 0);
			assert.deepStrictEqual(emptyDriver.getRegisteredCommands(), []);
			await emptyDriver.startSession("startup");
			assert.equal(emptyDriver.headerComponent, undefined);
			assert.equal(emptyDriver.footerComponent, undefined);
			assert.equal(emptyDriver.editorFactory, undefined);
			assert.equal(emptyDriver.toolRendererCount, 0);
			assert.equal(emptyDriver.markdownTransformerCount, 0);
			assertPrototypesStock("F1-5 empty host");
		} finally {
			await emptyDriver?.dispose();
		}

		assertPrototypesStock("F1-5 final");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Pi 1.6.0+ readonly string[] Render Contract Edges", () => {
	test("Frozen Object.freeze readonly string[] arrays from foreign editor, custom ToolRenderers, and SettingsModal never throw or mutate", async () => {
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			driver.ctx.ui.setEditorComponent((() => ({
				render: (w: number): readonly string[] => {
					const width = Math.max(0, Math.floor(w));
					return Object.freeze(["─".repeat(width), "frozen-body-line", "─".repeat(width)]);
				},
				handleInput: () => {},
				invalidate: () => {},
				getText: () => "frozen-body-line",
				setText: () => {},
			})) as unknown as Parameters<typeof driver.ctx.ui.setEditorComponent>[0]);

			await driver.startSession("startup");

			// Part A: WrappedPolishedEditor wrapping a frozen-array foreign editor
			const editor = driver.createEditor();
			const editorFrame = assertNonMutatingRender(editor, 80, 40, "WrappedPolishedEditor");
			assertLinesWithinWidth(editorFrame, 80, "WrappedPolishedEditor-80");
			assertNoNaNInAnsi(editorFrame, "WrappedPolishedEditor-80");
			assert.ok(stripAnsi(editorFrame.join("\n")).includes("frozen-body-line"));
			for (const w of [10, 2, 1]) {
				const lines = editor.render(w);
				assertLinesWithinWidth(lines, w, `WrappedPolishedEditor-${w}`);
				assertNoNaNInAnsi(lines, `WrappedPolishedEditor-${w}`);
			}

			// Part B: ToolExecutionComponent + shell-call with frozen renderCall & renderResult arrays
			let nativeResultRendered = 0;
			const tool = driver.createToolExecution({
				toolName: "bash",
				args: { command: "echo frozen\nprintf done" },
				toolDefinition: {
					renderCall: () => ({
						render: (w: number): readonly string[] =>
							Object.freeze(["native-call-1".slice(0, Math.max(0, w)), "native-call-2".slice(0, Math.max(0, w))]),
						invalidate: () => {},
					}),
					renderResult: () => ({
						render: (w: number): readonly string[] => {
							nativeResultRendered += 1;
							return Object.freeze([
								"native-result-1".slice(0, Math.max(0, w)),
								"native-result-2".slice(0, Math.max(0, w)),
							]);
						},
						invalidate: () => {},
					}),
				},
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
			});
			const toolFrame = assertNonMutatingRender(tool, 80, 30, "ToolExecutionComponent");
			assertLinesWithinWidth(toolFrame, 80, "ToolExecutionComponent-80");
			assertNoNaNInAnsi(toolFrame, "ToolExecutionComponent-80");
			assert.ok(nativeResultRendered > 0, "Expected frozen renderResult component to be invoked");
			const toolPlain = stripAnsi(toolFrame.join("\n"));
			assert.ok(toolPlain.includes("echo frozen"), `Expected bash command in tool frame:\n${toolPlain}`);
			assert.ok(toolPlain.includes("native-result-1"), `Expected frozen result in tool frame:\n${toolPlain}`);
			for (const w of [12, 11]) {
				const lines = tool.render(w);
				assertLinesWithinWidth(lines, w, `ToolExecutionComponent-${w}`);
				assertNoNaNInAnsi(lines, `ToolExecutionComponent-${w}`);
			}

			// Part B2: Omitted/non-string args.command delegates through shell-call to frozen native renderCall
			let nativeCallRendered = 0;
			const fallbackTool = driver.createToolExecution({
				toolName: "bash",
				args: {},
				toolDefinition: {
					renderCall: () => ({
						render: (w: number): readonly string[] => {
							nativeCallRendered += 1;
							return Object.freeze([
								"native-call-1".slice(0, Math.max(0, w)),
								"native-call-2".slice(0, Math.max(0, w)),
							]);
						},
						invalidate: () => {},
					}),
					renderResult: () => ({
						render: (w: number): readonly string[] =>
							Object.freeze(["native-result-1".slice(0, Math.max(0, w))]),
						invalidate: () => {},
					}),
				},
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
			});
			const fallbackFrame = assertNonMutatingRender(fallbackTool, 80, 30, "ToolExecutionComponent-nativeCall");
			assertLinesWithinWidth(fallbackFrame, 80, "ToolExecutionComponent-nativeCall-80");
			assertNoNaNInAnsi(fallbackFrame, "ToolExecutionComponent-nativeCall-80");
			assert.ok(nativeCallRendered > 0, "Expected frozen native renderCall to be invoked on non-string bash args");
			const fallbackPlain = stripAnsi(fallbackFrame.join("\n"));
			assert.ok(
				fallbackPlain.includes("native-call-1"),
				`Expected delegated frozen native renderCall output in tool frame:\n${fallbackPlain}`,
			);
			assert.ok(
				fallbackPlain.includes("native-result-1"),
				`Expected frozen renderResult output in delegated tool frame:\n${fallbackPlain}`,
			);
			for (const w of [12, 11]) {
				const lines = fallbackTool.render(w);
				assertLinesWithinWidth(lines, w, `ToolExecutionComponent-nativeCall-${w}`);
				assertNoNaNInAnsi(lines, `ToolExecutionComponent-nativeCall-${w}`);
			}

			// Part C: SettingsModal wrapping Pi 1.7.0 SettingsList
			const modal = await driver.openCommandModal("zentui");
			try {
				const modalFrame = assertNonMutatingRender(modal.component, 80, 45, "SettingsModal");
				assertLinesWithinWidth(modalFrame, 80, "SettingsModal-80");
				assertNoNaNInAnsi(modalFrame, "SettingsModal-80");
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F2-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Boundary widths (header 0/-1/-50/NaN/Infinity/fractional, footer 0/-1/fractional) and rapid shrink/grow renders never throw or mutate prior frames", async () => {
		const driver = await createPiHost({ extensions: ["header", "zentui"], trusted: false });
		try {
			await driver.startSession("startup");

			const editor = driver.createEditor({ text: "hello width edge" });
			const userMsg = driver.createUserMessage("hello user width edge");
			const tool = driver.createToolExecution({
				toolName: "bash",
				args: { command: "echo ok" },
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
			});
			const modelSel = driver.createSelector("model");
			const settingsSel = driver.createSelector("settings");

			// Header degenerate & fractional widths
			for (const badW of [0, -1, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				const hLines = driver.renderHeader(badW);
				assert.ok(Array.isArray(hLines));
				assert.equal(hLines.length, 0, `Expected header(${String(badW)}) to return []`);
			}

			// Footer non-positive widths
			for (const zeroW of [0, -1]) {
				const fLines = driver.renderFooter(zeroW);
				assert.ok(Array.isArray(fLines));
				assert.ok(fLines.length <= 1);
				for (const line of fLines) {
					assert.equal(visibleWidth(line), 0, `Expected 0 visibleWidth for footer(${zeroW})`);
				}
			}

			// Fractional & rapid shrink/grow widths without mutating prior frozen frames
			for (const fracW of [12.7, 40.9]) {
				const floor = Math.floor(fracW);
				const hLines = driver.renderHeader(fracW);
				assert.equal(hLines.length, 14);
				assertLinesWithinWidth(hLines, floor, `header-${fracW}`);
				assertNoNaNInAnsi(hLines, `header-${fracW}`);

				const fLines = driver.renderFooter(fracW);
				assert.equal(fLines.length, 1);
				assertLinesWithinWidth(fLines, floor, `footer-${fracW}`);
				assertNoNaNInAnsi(fLines, `footer-${fracW}`);

				for (const [label, comp] of [
					["PolishedEditor", editor],
					["UserMessageComponent", userMsg],
					["ToolExecutionComponent", tool],
					["ModelSelectorComponent", modelSel],
					["SettingsSelectorComponent", settingsSel],
				] as const) {
					const first = assertNonMutatingRender(comp, fracW, 80, `${label}-${fracW}`);
					assertLinesWithinWidth(first, floor, `${label}-${fracW}`);
					assertNoNaNInAnsi(first, `${label}-${fracW}`);
				}
			}

			// SettingsModal rapid shrink/grow non-mutation
			const modal = await driver.openCommandModal("zentui");
			try {
				const f1 = assertNonMutatingRender(modal.component, 90, 40, "SettingsModal-shrink");
				assertLinesWithinWidth(f1, 90, "SettingsModal-90");
				const f2 = assertNonMutatingRender(modal.component, 40, 100, "SettingsModal-grow");
				assertLinesWithinWidth(f2, 40, "SettingsModal-40");
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F2-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Exact MIN_WIDTH stock fallbacks across UserMessageComponent (7 vs 8), ToolExecutionComponent (11 vs 12), and PolishedEditor (2 vs 3)", async () => {
		const driver = await createPiHost({ extensions: ["zentui"], trusted: false });
		try {
			await driver.startSession("startup");
			const userMsg = driver.createUserMessage("prompt text");
			const tool = driver.createToolExecution({
				toolName: "read",
				args: { path: "a.ts" },
				result: { content: [{ type: "text", text: "line1" }], isError: false },
				isPartial: false,
			});
			const editor = driver.createEditor({ text: "abc" });

			// UserMessageComponent: 7 (stock unframed) vs 8 (Sakura framed)
			const u7 = assertNonMutatingRender(userMsg, 7, 8, "UserMessage-7-8");
			assertLinesWithinWidth(u7, 7, "UserMessage-7");
			assertNoNaNInAnsi(u7, "UserMessage-7");
			const u7Stripped = u7.map(stripAnsi);
			assert.notEqual(u7Stripped[0], "─".repeat(7), "Width 7 must fall back to unframed stock UserMessage");
			assert.notEqual(u7Stripped[u7Stripped.length - 1], "─".repeat(7));

			const u8 = userMsg.render(8);
			assertLinesWithinWidth(u8, 8, "UserMessage-8");
			assertNoNaNInAnsi(u8, "UserMessage-8");
			const u8Stripped = u8.map(stripAnsi);
			assert.equal(u8Stripped[0], "─".repeat(8), "Width 8 must render top Sakura hairline");
			assert.equal(u8Stripped[u8Stripped.length - 1], "─".repeat(8), "Width 8 must render bottom Sakura hairline");

			// ToolExecutionComponent: 11 (stock unframed) vs 12 (Sakura framed)
			const t11 = assertNonMutatingRender(tool, 11, 12, "ToolExec-11-12");
			assertLinesWithinWidth(t11, 11, "ToolExec-11");
			assertNoNaNInAnsi(t11, "ToolExec-11");
			const t11Plain = stripAnsi(t11.join("\n"));
			assert.equal(t11Plain.includes("╭"), false, "Width 11 must fall back to stock without ╭ frame");
			assert.equal(t11Plain.includes("╰"), false, "Width 11 must fall back to stock without ╰ frame");

			const t12 = tool.render(12);
			assertLinesWithinWidth(t12, 12, "ToolExec-12");
			assertNoNaNInAnsi(t12, "ToolExec-12");
			const t12Stripped = t12.map(stripAnsi);
			assert.ok(t12Stripped.some((l) => l.startsWith("╭") && l.endsWith("╮")), "Width 12 must render top ╭..╮ frame");
			assert.ok(t12Stripped.some((l) => l.startsWith("╰") && l.endsWith("╯")), "Width 12 must render bottom ╰..╯ frame");

			// PolishedEditor: exact 2 (stock unframed) vs 3 (Sakura framed with left rail), plus 10 sanity check
			const e2 = assertNonMutatingRender(editor, 2, 3, "PolishedEditor-2-3");
			assertLinesWithinWidth(e2, 2, "PolishedEditor-2");
			assertNoNaNInAnsi(e2, "PolishedEditor-2");
			const e2Plain = stripAnsi(e2.join("\n"));
			assert.equal(e2Plain.includes("│ "), false, "Width 2 must fall back to stock without Sakura rail");

			const e3 = editor.render(3);
			assertLinesWithinWidth(e3, 3, "PolishedEditor-3");
			assertNoNaNInAnsi(e3, "PolishedEditor-3");
			const e3Stripped = e3.map(stripAnsi);
			const e3Rules = e3Stripped.filter((l) => l === "─".repeat(3));
			assert.ok(
				e3Rules.length >= 2,
				`Width 3 PolishedEditor must render top & bottom 3-col rules, got:\n${e3Stripped.join("\n")}`,
			);
			assert.ok(e3Stripped.some((l) => l.startsWith("│ ")), "Width 3 PolishedEditor must render left rail │ ");

			const e10 = editor.render(10);
			assertLinesWithinWidth(e10, 10, "PolishedEditor-10");
			assertNoNaNInAnsi(e10, "PolishedEditor-10");
			const e10Stripped = e10.map(stripAnsi);
			const ruleLines = e10Stripped.filter((l) => l === "─".repeat(10));
			assert.ok(ruleLines.length >= 2, `Width 10 PolishedEditor must render top & bottom 10-col rules, got:\n${e10Stripped.join("\n")}`);
			assert.ok(e10Stripped.some((l) => l.startsWith("│ ")), "Width 10 PolishedEditor must render left rail │ ");
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F2-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Non-DynamicBorder selector passthrough (ModelSelectorComponent and SettingsSelectorComponent bordered:false) leaves rows untouched without mutation", async () => {
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		try {
			assertPrototypesStock("F2-4 pre-session");
			const unborderedModel = driver.createSelector("model", { bordered: false });
			const unborderedSettings = driver.createSelector("settings", { bordered: false });
			const stockModelLines = [...unborderedModel.render(80)];
			const stockSettingsLines = [...unborderedSettings.render(80)];

			await driver.startSession("startup");

			unborderedModel.invalidate();
			unborderedSettings.invalidate();
			const patchedModelLines = assertNonMutatingRender(unborderedModel, 80, 60, "unborderedModel");
			const patchedSettingsLines = assertNonMutatingRender(unborderedSettings, 80, 60, "unborderedSettings");

			assert.deepStrictEqual(
				[...patchedModelLines],
				stockModelLines,
				"Unbordered ModelSelectorComponent must pass through verbatim without gradient injection",
			);
			assert.deepStrictEqual(
				[...patchedSettingsLines],
				stockSettingsLines,
				"Unbordered SettingsSelectorComponent must pass through verbatim without gradient injection",
			);

			// Control check: bordered: true selectors DO recolor outer DynamicBorder hairlines
			const borderedModel = driver.createSelector("model", { bordered: true });
			const borderedSettings = driver.createSelector("settings", { bordered: true });
			for (const [label, sel] of [
				["borderedModel", borderedModel],
				["borderedSettings", borderedSettings],
			] as const) {
				const lines = sel.render(80);
				assertLinesWithinWidth(lines, 80, label);
				assertNoNaNInAnsi(lines, label);
				const first = lines[0]!;
				const last = lines[lines.length - 1]!;
				assert.equal(stripAnsi(first), "─".repeat(80), `${label} top DynamicBorder must span 80 cols`);
				assert.equal(stripAnsi(last), "─".repeat(80), `${label} bottom DynamicBorder must span 80 cols`);
				assertTruecolorOnly([first, last], `${label} borders`);
			}
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F2-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Pi Container identity-preserving readonly cache invalidates cleanly on invalidate() and width changes without mutating prior frames", async () => {
		const driver = await createPiHost({ extensions: ["header", "zentui"], trusted: false });
		try {
			await driver.startSession("startup");
			assert.notEqual(driver.headerComponent, undefined);
			assert.notEqual(driver.footerComponent, undefined);

			assertIdentityCachedRender(driver.headerComponent!, 80, "standalone header");

			const container = new Container();
			container.addChild(driver.headerComponent!);
			container.addChild(driver.createUserMessage("container identity cache test"));
			container.addChild(
				driver.createToolExecution({
					toolName: "read",
					args: { path: "x.ts" },
					result: { content: [{ type: "text", text: "hi" }], isError: false },
					isPartial: false,
				}),
			);
			container.addChild(driver.footerComponent!);

			const r1 = container.render(80);
			const snapshot1 = [...r1];
			Object.freeze(r1);
			assertLinesWithinWidth(r1, 80, "Container-80");
			assertNoNaNInAnsi(r1, "Container-80");

			const r2 = container.render(80);
			assert.strictEqual(r2, r1, "Pi Container must preserve === readonly array identity on static re-render");

			// Static invalidate with unchanged children preserves frozen r1 without mutation
			container.invalidate();
			const rSame = container.render(80);
			assert.deepStrictEqual([...r1], snapshot1, "Frozen prior frame r1 must remain unmutated after invalidate()");
			assert.deepStrictEqual([...rSame], snapshot1);

			// Mutating child state + invalidate() produces a fresh frame without mutating frozen r1
			driver.setExtensionStatus("cache-probe", "updated-state");
			container.invalidate();
			const r3 = container.render(80);
			assert.notStrictEqual(r3, r1, "State change + invalidate() must produce a fresh frame array reference");
			assert.deepStrictEqual([...r1], snapshot1, "Frozen prior frame r1 must remain unmutated after state change");
			assert.ok(stripAnsi(r3.join("\n")).includes("updated-state"));

			const r4 = container.render(80);
			assert.strictEqual(r4, r3, "Container must re-cache identity after state change");

			const r5 = container.render(60);
			assert.notStrictEqual(r5, r3, "Width change must break cached reference");
			assertLinesWithinWidth(r5, 60, "Container-60");
			assertNoNaNInAnsi(r5, "Container-60");

			const r6 = container.render(60);
			assert.strictEqual(r6, r5, "Container must re-cache identity at new width 60");
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F2-5");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Pi 1.7.0 --agent-dir Lazy Config & Atomic File I/O Edges", () => {
	test("Corrupt/truncated JSON and non-object JSON roots warn, fall back to defaults, preserve disk bytes, and refuse overwrite", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f4-corrupt-");
		try {
			// Sub-case A: Truncated Zentui JSON
			const agentDirA = sandbox.mkdir("agent-a");
			const rawCorrupt = '{"separator": "pipe", ';
			writeRawConfig(agentDirA, ZENTUI_CONFIG_NAME, rawCorrupt);

			let driverA: PiHostDriver | undefined;
			try {
				driverA = await createPiHost({ extensions: ["zentui"], agentDir: agentDirA, trusted: false });
				await driverA.startSession("startup");
				assert.notEqual(driverA.footerComponent, undefined);
				assert.notEqual(driverA.editorFactory, undefined);
				assert.ok(
					driverA.notifications.some((n) => n.type === "warning"),
					"Expected warning notification when loading corrupt Zentui config",
				);

				const notifCountBeforeSave = driverA.notifications.length;
				await driverA.runCommand("zentui", "pulse on");
				await driverA.runCommand("zentui", 'format "$cwd"');
				const saveErrors = driverA.notifications.slice(notifCountBeforeSave).filter((n) => n.type === "error");
				assert.equal(saveErrors.length, 2, "Both /zentui save attempts must refuse overwriting corrupt JSON");
				assert.equal(readFileSync(join(agentDirA, ZENTUI_CONFIG_NAME), "utf8"), rawCorrupt);
				assert.deepStrictEqual(
					readdirSync(agentDirA).filter((f) => f.includes(".tmp")),
					[],
				);
			} finally {
				await driverA?.dispose();
			}

			// Sub-case B: Non-object JSON roots ([1, 2, 3] for Zentui, null for Matrix)
			const agentDirB = sandbox.mkdir("agent-b");
			const rawArray = "[1, 2, 3]\n";
			const rawNull = "null\n";
			writeRawConfig(agentDirB, ZENTUI_CONFIG_NAME, rawArray);
			writeRawConfig(agentDirB, MATRIX_CONFIG_NAME, rawNull);

			let driverB: PiHostDriver | undefined;
			try {
				driverB = await createPiHost({ extensions: ["zentui", "matrix"], agentDir: agentDirB, trusted: false });
				await driverB.startSession("startup");
				assert.notEqual(driverB.footerComponent, undefined);

				const beforeZ = driverB.notifications.length;
				await driverB.runCommand("zentui", "editor off");
				assert.ok(
					driverB.notifications.slice(beforeZ).some((n) => n.type === "error"),
					"/zentui must refuse overwriting non-object JSON array config",
				);
				assert.equal(readFileSync(join(agentDirB, ZENTUI_CONFIG_NAME), "utf8"), rawArray);

				// Matrix warns explicitly on startup about non-object JSON, preserves file during read-only status,
				// and repairs cleanly when user explicitly updates a setting.
				assert.ok(
					driverB.notifications.some(
						(n) => n.type === "warning" && /top-level value must be a JSON object/i.test(n.message),
					),
					"Matrix startup must warn about non-object JSON config",
				);
				await driverB.runCommand("sakura-matrix", "status");
				assert.equal(readFileSync(join(agentDirB, MATRIX_CONFIG_NAME), "utf8"), rawNull);

				await driverB.runCommand("sakura-matrix", "on");
				assert.equal(readMatrixConfig(agentDirB).enabled, true);
				assert.deepStrictEqual(
					readdirSync(agentDirB).filter((f) => f.includes(".tmp")),
					[],
				);
			} finally {
				await driverB?.dispose();
			}
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F4-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Oversized (> 1 MiB) config files for Zentui and Matrix are rejected via stat size guard before read and protected from overwrite", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f4-oversized-");
		let driver: PiHostDriver | undefined;
		try {
			const agentDir = sandbox.mkdir("agent");
			const zentuiPath = writeOversizedConfig(agentDir, ZENTUI_CONFIG_NAME, 1_200_000);
			const matrixPath = writeOversizedConfig(agentDir, MATRIX_CONFIG_NAME, 1_200_000);
			const origZentuiSize = statSync(zentuiPath).size;
			const origMatrixSize = statSync(matrixPath).size;
			assert.ok(origZentuiSize >= 1_200_000);
			assert.ok(origMatrixSize >= 1_200_000);

			driver = await createPiHost({ extensions: ["zentui", "matrix"], agentDir, trusted: false });
			await driver.startSession("startup");
			assert.notEqual(driver.footerComponent, undefined);

			// Both Zentui and Matrix startup must emit distinct size-limit warnings naming their config files before read
			assert.ok(
				driver.notifications.some(
					(n) =>
						n.type === "warning" &&
						n.message.includes(ZENTUI_CONFIG_NAME) &&
						/exceeds \d+ bytes/i.test(n.message),
				),
				`Zentui startup must emit warning naming ${ZENTUI_CONFIG_NAME} when config exceeds stat size cap:\n${JSON.stringify(driver.notifications)}`,
			);
			assert.ok(
				driver.notifications.some(
					(n) =>
						n.type === "warning" &&
						n.message.includes(MATRIX_CONFIG_NAME) &&
						/exceeds \d+ bytes/i.test(n.message),
				),
				`Matrix startup must emit warning naming ${MATRIX_CONFIG_NAME} when config exceeds stat size cap:\n${JSON.stringify(driver.notifications)}`,
			);
			await driver.runCommand("sakura-matrix", "status");
			const statusNotice = driver.notifications[driver.notifications.length - 1];
			assert.ok(statusNotice, "Expected /sakura-matrix status notice");
			assert.match(statusNotice.message, /off · 10 FPS · 4 lines · density 0\.65/);
			assert.equal(statSync(matrixPath).size, origMatrixSize, "Read-only status must not alter oversized Matrix file");

			// Zentui strictly refuses overwriting oversized config
			const beforeZ = driver.notifications.length;
			await driver.runCommand("zentui", "pulse on");
			assert.ok(driver.notifications.slice(beforeZ).some((n) => n.type === "error"));
			assert.equal(statSync(zentuiPath).size, origZentuiSize);

			// Explicit Matrix setting change repairs atomically with zero .tmp residue
			await driver.runCommand("sakura-matrix", "fps 15");
			assert.equal(readMatrixConfig(agentDir).fps, 15);

			assert.deepStrictEqual(
				readdirSync(agentDir).filter((f) => f.includes(".tmp")),
				[],
			);
		} finally {
			await driver?.dispose();
			sandbox.cleanup();
		}
		assertPrototypesStock("F4-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Directory at config file path (non-regular file / EISDIR) fails soft on load and save without crash or .tmp leftovers", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f4-eisdir-");
		let driver: PiHostDriver | undefined;
		try {
			const agentDir = sandbox.mkdir("agent");
			const zentuiDirPath = sandbox.mkdir(join("agent", ZENTUI_CONFIG_NAME));
			const matrixDirPath = sandbox.mkdir(join("agent", MATRIX_CONFIG_NAME));

			driver = await createPiHost({ extensions: ["zentui", "matrix"], agentDir, trusted: false });
			await driver.startSession("startup");
			assert.notEqual(driver.footerComponent, undefined);

			const beforeZ = driver.notifications.length;
			await driver.runCommand("zentui", "statusline off");
			assert.ok(
				driver.notifications.slice(beforeZ).some((n) => n.type === "error" && /Could not update Zentui settings/i.test(n.message)),
			);

			const beforeM = driver.notifications.length;
			await driver.runCommand("sakura-matrix", "on");
			assert.ok(driver.notifications.slice(beforeM).some((n) => n.type === "warning" || n.type === "error"));

			assert.equal(lstatSync(zentuiDirPath).isDirectory(), true);
			assert.equal(lstatSync(matrixDirPath).isDirectory(), true);
			assert.deepStrictEqual(
				readdirSync(agentDir).filter((f) => f.includes(".tmp")),
				[],
			);
		} finally {
			await driver?.dispose();
			sandbox.cleanup();
		}
		assertPrototypesStock("F4-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Unwritable dir (0o500) rolls back with zero .tmp files, post-import --agent-dir switch creates nested dirs, and symlink+0o600 mode is preserved", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f4-ro-dir-");
		const roDir = sandbox.mkdir("ro-agent");
		let driver: PiHostDriver | undefined;
		try {
			chmodSync(roDir, 0o500);
			driver = await createPiHost({ extensions: ["zentui", "matrix"], agentDir: roDir, trusted: false });
			await driver.startSession("startup");

			// Part A: Unwritable parent dir (EACCES) leaves zero .tmp files
			const beforeZ = driver.notifications.length;
			await driver.runCommand("zentui", "pulse on");
			assert.ok(
				driver.notifications
					.slice(beforeZ)
					.some((n) => n.type === "error" && /EACCES|permission denied/i.test(n.message)),
				`Expected Zentui EACCES error notification in 0o500 dir, got: ${JSON.stringify(driver.notifications.slice(beforeZ))}`,
			);

			const beforeM = driver.notifications.length;
			await driver.runCommand("sakura-matrix", "on");
			assert.ok(
				driver.notifications
					.slice(beforeM)
					.some((n) => n.type === "warning" && /EACCES|permission denied/i.test(n.message)),
				`Expected Matrix EACCES warning notification in 0o500 dir, got: ${JSON.stringify(driver.notifications.slice(beforeM))}`,
			);
			assert.deepStrictEqual(readdirSync(roDir), [], "Read-only dir must contain zero .tmp or partial files");

			// Part B: Post-import PI_CODING_AGENT_DIR switch to nonexistent deeply nested path
			const nestedAgentDir = sandbox.path("profiles", "deep", "nested", "agent-b");
			assert.equal(existsSync(nestedAgentDir), false);
			process.env.PI_CODING_AGENT_DIR = nestedAgentDir;

			await driver.runCommand("zentui", "pulse on");
			await driver.runCommand("sakura-matrix", "fps 14");

			assert.equal(existsSync(join(nestedAgentDir, ZENTUI_CONFIG_NAME)), true);
			assert.equal(
				(readZentuiConfig(nestedAgentDir).animations as Record<string, unknown>).footerPulse,
				true,
			);
			assert.equal(existsSync(join(nestedAgentDir, MATRIX_CONFIG_NAME)), true);
			assert.equal(readMatrixConfig(nestedAgentDir).fps, 14);
			assert.deepStrictEqual(
				readdirSync(nestedAgentDir).filter((f) => f.includes(".tmp")),
				[],
			);
			assert.deepStrictEqual(readdirSync(roDir), []);

			// Part C: Symlink config target & 0o600 POSIX mode preserved across atomic writes
			const symlinkAgentDir = sandbox.mkdir("symlink-agent");
			const realTargetDir = sandbox.mkdir("real-config-store");
			const zLink = createSymlinkConfig(symlinkAgentDir, ZENTUI_CONFIG_NAME, realTargetDir, { separator: "pipe" }, 0o600);
			const mLink = createSymlinkConfig(symlinkAgentDir, MATRIX_CONFIG_NAME, realTargetDir, { enabled: false, fps: 10 }, 0o600);
			process.env.PI_CODING_AGENT_DIR = symlinkAgentDir;

			await driver.runCommand("zentui", "pulse off");
			await driver.runCommand("sakura-matrix", "fps 16");

			assert.equal(lstatSync(zLink.linkPath).isSymbolicLink(), true, "Zentui symlink must remain a symlink");
			assert.equal(statSync(zLink.targetPath).mode & 0o777, 0o600, "Zentui target mode 0o600 must be preserved");
			assert.equal(
				(JSON.parse(readFileSync(zLink.targetPath, "utf8")) as { animations: { footerPulse: boolean } }).animations.footerPulse,
				false,
			);

			assert.equal(lstatSync(mLink.linkPath).isSymbolicLink(), true, "Matrix symlink must remain a symlink");
			assert.equal(statSync(mLink.targetPath).mode & 0o777, 0o600, "Matrix target mode 0o600 must be preserved");
			assert.equal((JSON.parse(readFileSync(mLink.targetPath, "utf8")) as { fps: number }).fps, 16);
			assert.deepStrictEqual(
				readdirSync(realTargetDir).filter((f) => f.includes(".tmp")),
				[],
			);
		} finally {
			try {
				chmodSync(roDir, 0o700);
			} catch {
				// Best-effort permission restoration before cleanup.
			}
			await driver?.dispose();
			sandbox.cleanup();
		}
		assertPrototypesStock("F4-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Prototype-polluting JSON keys (__proto__, constructor, prototype) and out-of-range/wrong-type config values are sanitized and clamped without polluting Object.prototype", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f4-proto-");
		let driver: PiHostDriver | undefined;
		try {
			const agentDir = sandbox.mkdir("agent");
			writeRawConfig(
				agentDir,
				ZENTUI_CONFIG_NAME,
				`{
					"__proto__": { "polluted": true },
					"constructor": { "prototype": { "polluted2": true } },
					"unknownFutureField": 42,
					"separator": "bogus",
					"contextStyle": 123,
					"projectRefreshIntervalMs": 100,
					"contextThresholds": { "warning": 150, "error": -20 },
					"pathDisplay": { "mode": "invalid", "depth": 99 },
					"gitBranch": { "maxLength": -5 },
					"gitCommit": { "hashLength": 2, "onlyDetached": "bad" },
					"icons": { "mode": "bogus", "rail": "   " },
					"extensionStatuses": {
						"placements": { "__proto__": "left", "constructor": "middle", "ext-a": "bogus" },
						"colorModes": { "__proto__": "original", "prototype": "original" }
					}
				}\n`,
			);
			writeRawConfig(
				agentDir,
				MATRIX_CONFIG_NAME,
				`{
					"__proto__": { "matrixPolluted": true },
					"enabled": "yes",
					"fps": 999,
					"density": -10,
					"height": 99,
					"extraUnknown": true
				}\n`,
			);

			driver = await createPiHost({
				extensions: ["zentui", "matrix"],
				agentDir,
				trusted: false,
				extensionStatuses: { constructor: "ctor-ok", "ext-a": "a-ok" },
			});
			await driver.startSession("startup");

			const probe = {} as Record<string, unknown>;
			assert.equal(probe.polluted, undefined);
			assert.equal(probe.polluted2, undefined);
			assert.equal(probe.matrixPolluted, undefined);

			const footerLines = driver.renderFooter(120);
			assertLinesWithinWidth(footerLines, 120, "F4-5 footer");
			assertNoNaNInAnsi(footerLines, "F4-5 footer");
			const footerPlain = stripAnsi(footerLines[0]!);
			assert.ok(footerPlain.includes("›"), `Expected fallback chevron separator › in footer: ${footerPlain}`);
			assert.ok(footerPlain.includes("ctor-ok"), `Expected ctor-ok status in footer: ${footerPlain}`);
			assert.ok(footerPlain.includes("a-ok"), `Expected a-ok status in footer: ${footerPlain}`);

			const editorLines = driver.createEditor({ text: "hello" }).render(80);
			assertLinesWithinWidth(editorLines, 80, "F4-5 editor");
			assertNoNaNInAnsi(editorLines, "F4-5 editor");
			assert.ok(
				editorLines.map(stripAnsi).some((l) => l.startsWith("│ ")),
				"Blank icons.rail override must be ignored in favor of default │ rail",
			);

			await driver.runCommand("sakura-matrix", "status");
			const matrixStatus = driver.notifications[driver.notifications.length - 1];
			assert.ok(matrixStatus, "Expected /sakura-matrix status notice");
			assert.match(matrixStatus.message, /off · 18 FPS · 6 lines · density 0\.65/);

			const modal = await driver.openCommandModal("zentui");
			try {
				modal.sendKey("\t");
				modal.sendKey("\t");
				const layoutView = stripAnsi(modal.render(90).join("\n"));
				assert.match(layoutView, /Path depth[\s\S]*5/);
				assert.match(layoutView, /Separator[\s\S]*chevron/);
			} finally {
				modal.sendKey("\x1b");
				await modal.settled;
			}
		} finally {
			await driver?.dispose();
			sandbox.cleanup();
		}
		assertPrototypesStock("F4-5");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Legacy fixedEditor migration removes obsolete key once, respects tuiMode setting (regular vs fullscreen vs omitted getSettings), and stays silent when disabled", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f4-legacy-");
		try {
			// Case A: enabled: true with tuiMode: "regular" -> 1 notice on startup, 0 on reload
			const dirA = sandbox.mkdir("a");
			writeZentuiConfig(dirA, { fixedEditor: { enabled: true }, separator: "dot" });
			let driverA: PiHostDriver | undefined;
			try {
				driverA = await createPiHost({
					extensions: ["zentui"],
					agentDir: dirA,
					settings: { tuiMode: "regular" },
					trusted: false,
				});
				await driverA.startSession("startup");
				const noticesA1 = driverA.notifications.filter(
					(n) => n.type === "info" && /fixed-editor|fullscreen/i.test(n.message),
				);
				assert.equal(noticesA1.length, 1, "Expected 1 migration info notice when fixedEditor.enabled was true");
				assert.ok(
					noticesA1[0]!.message.includes('set "tuiMode": "fullscreen"'),
					`Expected regular-mode migration notice to recommend setting tuiMode fullscreen, got: ${noticesA1[0]!.message}`,
				);
				assert.equal(
					noticesA1[0]!.message.includes("already active"),
					false,
					`Regular-mode migration notice must not claim fullscreen is already active: ${noticesA1[0]!.message}`,
				);

				await driverA.shutdownSession("reload");
				await driverA.startSession("reload");
				const noticesA2 = driverA.notifications.filter(
					(n) => n.type === "info" && /fixed-editor|fullscreen/i.test(n.message),
				);
				assert.equal(noticesA2.length, 1, "Migration notice must be idempotent across reload");

				const cfgA = readZentuiConfig(dirA);
				assert.equal("fixedEditor" in cfgA, false);
				assert.equal(cfgA.separator, "dot");
				assert.deepStrictEqual(
					readdirSync(dirA).filter((f) => f.includes(".tmp")),
					[],
				);
			} finally {
				await driverA?.dispose();
			}

			// Case B: enabled: true with omitGetSettings: true -> does not throw, still migrates & notifies
			const dirB = sandbox.mkdir("b");
			writeZentuiConfig(dirB, { fixedEditor: { enabled: true } });
			let driverB: PiHostDriver | undefined;
			try {
				driverB = await createPiHost({
					extensions: ["zentui"],
					agentDir: dirB,
					omitGetSettings: true,
					trusted: false,
				});
				await driverB.startSession("startup");
				const noticesB = driverB.notifications.filter(
					(n) => n.type === "info" && /fixed-editor|fullscreen/i.test(n.message),
				);
				assert.equal(noticesB.length, 1, "Expected 1 migration info notice when getSettings is omitted");
				assert.ok(
					noticesB[0]!.message.includes('set "tuiMode": "fullscreen"'),
					`Expected omitted-getSettings migration notice to recommend setting tuiMode fullscreen, got: ${noticesB[0]!.message}`,
				);
				assert.equal(
					noticesB[0]!.message.includes("already active"),
					false,
					`Omitted-getSettings migration notice must not claim fullscreen is already active: ${noticesB[0]!.message}`,
				);
				assert.equal("fixedEditor" in readZentuiConfig(dirB), false);
			} finally {
				await driverB?.dispose();
			}

			// Case C: enabled: true when tuiMode is already "fullscreen" -> removes key & emits "already active" notice
			const dirC = sandbox.mkdir("c");
			writeZentuiConfig(dirC, { fixedEditor: { enabled: true }, separator: "chevron" });
			let driverC: PiHostDriver | undefined;
			try {
				driverC = await createPiHost({
					extensions: ["zentui"],
					agentDir: dirC,
					settings: { tuiMode: "fullscreen" },
					trusted: false,
				});
				await driverC.startSession("startup");
				const noticesC = driverC.notifications.filter(
					(n) => n.type === "info" && /fixed-editor|fullscreen/i.test(n.message),
				);
				assert.equal(
					noticesC.length,
					1,
					`Expected 1 fullscreen migration info notice, got: ${JSON.stringify(driverC.notifications)}`,
				);
				assert.ok(
					noticesC[0]!.message.includes("already active"),
					`Expected fullscreen-mode migration notice to include "already active", got: ${noticesC[0]!.message}`,
				);
				assert.equal(
					noticesC[0]!.message.includes('set "tuiMode": "fullscreen"'),
					false,
					`Fullscreen-mode migration notice must not instruct setting tuiMode fullscreen: ${noticesC[0]!.message}`,
				);
				assert.equal("fixedEditor" in readZentuiConfig(dirC), false);
				assert.equal(readZentuiConfig(dirC).separator, "chevron");
			} finally {
				await driverC?.dispose();
			}

			// Case D: enabled: false -> silent removal, zero notices, preserves sibling keys
			const dirD = sandbox.mkdir("d");
			writeZentuiConfig(dirD, { fixedEditor: { enabled: false }, separator: "pipe" });
			let driverD: PiHostDriver | undefined;
			try {
				driverD = await createPiHost({ extensions: ["zentui"], agentDir: dirD, trusted: false });
				await driverD.startSession("startup");
				assert.equal(driverD.notifications.length, 0, "Disabled fixedEditor migration must stay silent");
				const cfgD = readZentuiConfig(dirD);
				assert.equal("fixedEditor" in cfgD, false);
				assert.equal(cfgD.separator, "pipe");
			} finally {
				await driverD?.dispose();
			}
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F4-6");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Color Modes, TUI Gating & Acyclic Extension Graph Edges", () => {
	test('Cold-start NO_COLOR="" keeps truecolor active, while NO_COLOR="1" overrides even a truecolor Pi Theme', () => {
		const envOnlyProbeScript = `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const envOnlyTheme = harness.loadPackTheme("truecolor");
			Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
			const driver = await harness.createPiHost({
				extensions: ["header", "zentui"],
				trusted: false,
				theme: envOnlyTheme,
			});
			try {
				await driver.startSession("startup");
				const header = driver.renderHeader(80);
				const footer = driver.renderFooter(80);
				process.stdout.write("__F5_JSON__" + JSON.stringify({ header, footer }) + "\\n");
			} finally {
				await driver.dispose();
			}
		`;
		const truecolorThemeProbeScript = `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const driver = await harness.createPiHost({
				extensions: ["header", "zentui"],
				trusted: false,
				theme: harness.loadPackTheme("truecolor"),
			});
			try {
				await driver.startSession("startup");
				const header = driver.renderHeader(80);
				const footer = driver.renderFooter(80);
				process.stdout.write("__F5_JSON__" + JSON.stringify({ header, footer }) + "\\n");
			} finally {
				await driver.dispose();
			}
		`;

		const resEmpty = runNodeWithHost(envOnlyProbeScript, {
			timeoutMs: 45_000,
			env: {
				...CLEAR_TERMINAL_ENV,
				NO_COLOR: "",
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
			},
		});
		assert.equal(resEmpty.timedOut, false);
		assert.equal(resEmpty.status, 0, `NO_COLOR="" subprocess failed:\n${resEmpty.stderr}`);
		const outEmpty = extractMarkerJson<{ header: string[]; footer: string[] }>(resEmpty.stdout, "__F5_JSON__");
		assertTruecolorOnly(outEmpty.header, 'NO_COLOR="" header');
		assertTruecolorOnly(outEmpty.footer, 'NO_COLOR="" footer');
		assertNoNaNInAnsi(outEmpty.header, 'NO_COLOR="" header');
		assertNoNaNInAnsi(outEmpty.footer, 'NO_COLOR="" footer');

		const resOne = runNodeWithHost(truecolorThemeProbeScript, {
			timeoutMs: 45_000,
			env: {
				...CLEAR_TERMINAL_ENV,
				NO_COLOR: "1",
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
			},
		});
		assert.equal(resOne.timedOut, false);
		assert.equal(resOne.status, 0, `NO_COLOR="1" subprocess failed:\n${resOne.stderr}`);
		const outOne = extractMarkerJson<{ header: string[]; footer: string[] }>(resOne.stdout, "__F5_JSON__");
		assertZeroAnsi(outOne.header, { label: 'NO_COLOR="1" header' });
		assert.ok(
			outOne.header.some((l) => l.includes("SAKURA CYBERDECK")),
			'NO_COLOR="1" header must preserve plain readable text',
		);
		assertZeroAnsi(outOne.footer, { label: 'NO_COLOR="1" footer' });
		assert.ok(stripAnsi(outOne.footer[0] ?? "").trim().length > 0, 'NO_COLOR="1" footer must preserve plain text');

		assertPrototypesStock("F5-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Cold-start TERM=dumb (including mixed-case TERM=DUMB) forces zero-ANSI even when COLORTERM=truecolor and KITTY_WINDOW_ID are set", () => {
		const probeScript = `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const envOnlyTheme = harness.loadPackTheme("truecolor");
			Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
			const driver = await harness.createPiHost({
				extensions: ["header", "zentui"],
				trusted: false,
				theme: envOnlyTheme,
			});
			try {
				await driver.startSession("startup");
				const header = driver.renderHeader(80);
				const footer = driver.renderFooter(80);
				process.stdout.write("__F5_JSON__" + JSON.stringify({ header, footer }) + "\\n");
			} finally {
				await driver.dispose();
			}
		`;

		for (const termValue of ["dumb", "DUMB"]) {
			const res = runNodeWithHost(probeScript, {
				timeoutMs: 45_000,
				env: {
					...CLEAR_TERMINAL_ENV,
					TERM: termValue,
					COLORTERM: "truecolor",
					KITTY_WINDOW_ID: "42",
					GHOSTTY_RESOURCES_DIR: "/opt/ghostty",
					TERM_PROGRAM: "WezTerm",
				},
			});
			assert.equal(res.timedOut, false);
			assert.equal(res.status, 0, `TERM=${termValue} subprocess failed:\n${res.stderr}`);
			const out = extractMarkerJson<{ header: string[]; footer: string[] }>(res.stdout, "__F5_JSON__");
			assertZeroAnsi(out.header, { label: `TERM=${termValue} header` });
			assert.ok(
				out.header.some((l) => l.includes("SAKURA CYBERDECK")),
				`TERM=${termValue} header must preserve plain text`,
			);
			assertZeroAnsi(out.footer, { label: `TERM=${termValue} footer` });
			assert.ok(stripAnsi(out.footer[0] ?? "").trim().length > 0);
		}

		assertPrototypesStock("F5-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Cold-start TMUX/screen precedence ignores outer terminal vars (KITTY_WINDOW_ID/GHOSTTY_RESOURCES_DIR), while COLORTERM casing & invalid values degrade cleanly", () => {
		const probeScript = `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const envOnlyTheme = harness.loadPackTheme("truecolor");
			Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
			const driver = await harness.createPiHost({
				extensions: ["header"],
				trusted: false,
				theme: envOnlyTheme,
			});
			try {
				await driver.startSession("startup");
				const header = driver.renderHeader(80);
				process.stdout.write("__F5_JSON__" + JSON.stringify({ header }) + "\\n");
			} finally {
				await driver.dispose();
			}
		`;

		// Case A1: TMUX alone (with TERM=xterm-256color) blocks outer terminal vars when COLORTERM unset
		const resA1 = runNodeWithHost(probeScript, {
			timeoutMs: 45_000,
			env: {
				...CLEAR_TERMINAL_ENV,
				TMUX: "/tmp/tmux-1000/default,123,0",
				TERM: "xterm-256color",
				KITTY_WINDOW_ID: "1",
				GHOSTTY_RESOURCES_DIR: "/opt/ghostty",
				TERM_PROGRAM: "WezTerm",
			},
		});
		assert.equal(resA1.timedOut, false);
		assert.equal(resA1.status, 0, `TMUX precedence subprocess failed:\n${resA1.stderr}`);
		const outA1 = extractMarkerJson<{ header: string[] }>(resA1.stdout, "__F5_JSON__");
		assert256ColorOnly(outA1.header, "F5-3 TMUX blocks outer vars");
		assertNoNaNInAnsi(outA1.header, "F5-3 TMUX");

		// Case A2: TERM=screen-256color alone (with TMUX unset) also blocks outer terminal vars when COLORTERM unset
		const resA2 = runNodeWithHost(probeScript, {
			timeoutMs: 45_000,
			env: {
				...CLEAR_TERMINAL_ENV,
				TMUX: undefined,
				TERM: "screen-256color",
				KITTY_WINDOW_ID: "1",
				GHOSTTY_RESOURCES_DIR: "/opt/ghostty",
				TERM_PROGRAM: "WezTerm",
			},
		});
		assert.equal(resA2.timedOut, false);
		assert.equal(resA2.status, 0, `screen-256color precedence subprocess failed:\n${resA2.stderr}`);
		const outA2 = extractMarkerJson<{ header: string[] }>(resA2.stdout, "__F5_JSON__");
		assert256ColorOnly(outA2.header, "F5-3 screen-256color blocks outer vars");
		assertNoNaNInAnsi(outA2.header, "F5-3 screen-256color");

		// Case B: TMUX + explicit mixed-case COLORTERM="24Bit" promotes to truecolor
		const resB = runNodeWithHost(probeScript, {
			timeoutMs: 45_000,
			env: {
				...CLEAR_TERMINAL_ENV,
				TMUX: "/tmp/tmux-1000/default,123,0",
				TERM: "screen-256color",
				COLORTERM: "24Bit",
				KITTY_WINDOW_ID: "1",
			},
		});
		assert.equal(resB.timedOut, false);
		assert.equal(resB.status, 0, `TMUX+24Bit subprocess failed:\n${resB.stderr}`);
		const outB = extractMarkerJson<{ header: string[] }>(resB.stdout, "__F5_JSON__");
		assertTruecolorOnly(outB.header, "F5-3 TMUX + COLORTERM=24Bit");

		// Case C: Invalid COLORTERM="not-a-mode" with plain xterm-256color degrades cleanly to 256color
		const resC = runNodeWithHost(probeScript, {
			timeoutMs: 45_000,
			env: {
				...CLEAR_TERMINAL_ENV,
				TERM: "xterm-256color",
				COLORTERM: "not-a-mode",
			},
		});
		assert.equal(resC.timedOut, false);
		assert.equal(resC.status, 0, `Invalid COLORTERM subprocess failed:\n${resC.stderr}`);
		const outC = extractMarkerJson<{ header: string[] }>(resC.stdout, "__F5_JSON__");
		assert256ColorOnly(outC.header, "F5-3 invalid COLORTERM");

		assertPrototypesStock("F5-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test('Cold-start modern terminal env vars (TERM_PROGRAM=zed, WEZTERM_PANE, TERM=xterm-direct) detect truecolor without COLORTERM, and syncColorMode honors theme colorMode="none"', () => {
		const singleProbeScript = `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const envOnlyTheme = harness.loadPackTheme("truecolor");
			Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
			const driver = await harness.createPiHost({
				extensions: ["header"],
				trusted: false,
				theme: envOnlyTheme,
			});
			try {
				await driver.startSession("startup");
				process.stdout.write("__F5_JSON__" + JSON.stringify({ header: driver.renderHeader(80) }) + "\\n");
			} finally {
				await driver.dispose();
			}
		`;

		const resZed = runNodeWithHost(singleProbeScript, {
			timeoutMs: 45_000,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", TERM_PROGRAM: "zed" },
		});
		assert.equal(resZed.timedOut, false);
		assert.equal(resZed.status, 0, `TERM_PROGRAM=zed subprocess failed:\n${resZed.stderr}`);
		assertTruecolorOnly(extractMarkerJson<{ header: string[] }>(resZed.stdout, "__F5_JSON__").header, "F5-4 zed");

		const resWez = runNodeWithHost(singleProbeScript, {
			timeoutMs: 45_000,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color", WEZTERM_PANE: "1" },
		});
		assert.equal(resWez.timedOut, false);
		assert.equal(resWez.status, 0, `WEZTERM_PANE subprocess failed:\n${resWez.stderr}`);
		assertTruecolorOnly(extractMarkerJson<{ header: string[] }>(resWez.stdout, "__F5_JSON__").header, "F5-4 wezterm");

		// xterm-direct -> truecolor, then syncColorMode with theme.getColorMode() === "none" -> zero ANSI
		const directThenNoneScript = `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const envOnlyTheme = harness.loadPackTheme("truecolor");
			Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
			let h1;
			const d1 = await harness.createPiHost({ extensions: ["header"], trusted: false, theme: envOnlyTheme });
			try {
				await d1.startSession("startup");
				h1 = d1.renderHeader(80);
			} finally {
				await d1.dispose();
			}
			let h2;
			const d2 = await harness.createPiHost({ extensions: ["header"], trusted: false, theme: harness.createNoColorTheme() });
			try {
				await d2.startSession("startup");
				h2 = d2.renderHeader(80);
			} finally {
				await d2.dispose();
			}
			process.stdout.write("__F5_JSON__" + JSON.stringify({ h1, h2 }) + "\\n");
		`;
		const resDirect = runNodeWithHost(directThenNoneScript, {
			timeoutMs: 45_000,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-direct" },
		});
		assert.equal(resDirect.timedOut, false);
		assert.equal(resDirect.status, 0, `xterm-direct subprocess failed:\n${resDirect.stderr}`);
		const outDirect = extractMarkerJson<{ h1: string[]; h2: string[] }>(resDirect.stdout, "__F5_JSON__");
		assertTruecolorOnly(outDirect.h1, "F5-4 xterm-direct");
		assertZeroAnsi(outDirect.h2, { label: "F5-4 syncColorMode none" });

		assertPrototypesStock("F5-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test('Unified isInteractiveTui gating corner matrix ({ hasUI:false, mode:"tui" }, { hasUI:false, mode:undefined }, mode:"json"|"rpc"|"print", { hasUI:true, mode:undefined }) across all 5 extensions', async () => {
		const nonTuiCases: Array<{ label: string; hasUI: boolean; mode: "tui" | "rpc" | "print" | "json" | undefined }> = [
			{ label: "hasUI:false + mode:tui", hasUI: false, mode: "tui" },
			{ label: "hasUI:false + mode:undefined", hasUI: false, mode: undefined },
			{ label: "hasUI:true + mode:json", hasUI: true, mode: "json" },
			{ label: "hasUI:true + mode:rpc", hasUI: true, mode: "rpc" },
			{ label: "hasUI:true + mode:print", hasUI: true, mode: "print" },
		];

		for (const c of nonTuiCases) {
			const driver = await createPiHost({
				extensions: "all",
				hasUI: c.hasUI,
				mode: c.mode,
				trusted: false,
			});
			try {
				await driver.startSession("startup");
				await driver.emit("agent_start");
				await driver.emit("turn_start", { turnIndex: 0, timestamp: Date.now() });
				await driver.emit("message_start", { message: { role: "assistant", content: [] } });
				await driver.emit("message_update", {
					message: { role: "assistant", content: [] },
					assistantMessageEvent: { type: "text_delta", delta: "hi" },
				});
				await driver.emit("message_end", {
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hi" }] },
				});
				await driver.emit("agent_end", { messages: [] });
				await driver.emit("agent_settled", { aborted: false });
				await driver.runCommand("zentui", "");
				await driver.runCommand("sakura-matrix", "preview");

				assert.equal(driver.headerComponent, undefined, `${c.label}: header must not mount`);
				assert.equal(driver.headerCalls, 0, `${c.label}: setHeader must not be called`);
				assert.equal(driver.footerComponent, undefined, `${c.label}: footer must not mount`);
				assert.equal(driver.footerCalls, 0, `${c.label}: setFooter must not be called`);
				assert.equal(driver.editorFactory, undefined, `${c.label}: editor must not mount`);
				assert.equal(driver.editorCalls, 0, `${c.label}: setEditorComponent must not be called`);
				assert.deepStrictEqual(driver.getWidgetKeys(), [], `${c.label}: zero widgets allowed`);
				assert.equal(driver.hiddenThinkingLabel, undefined, `${c.label}: hiddenThinkingLabel must stay unset`);
				assert.equal(driver.workingMessageCalls.length, 0, `${c.label}: shimmer workingMessage must stay idle`);
				assert.equal(driver.workingIndicatorCalls.length, 0, `${c.label}: shimmer workingIndicator must stay idle`);
				assert.equal(driver.activeModal, undefined, `${c.label}: zero modals allowed`);
				assertPrototypesStock(`F5-5 ${c.label}`);
			} finally {
				await driver.dispose();
			}
		}

		// Positive legacy-compat corner: { hasUI: true, mode: undefined } MUST activate interactive TUI
		const legacyDriver = await createPiHost({
			extensions: "all",
			hasUI: true,
			mode: undefined,
			trusted: false,
		});
		try {
			await legacyDriver.startSession("startup");
			assert.notEqual(legacyDriver.headerComponent, undefined, "Legacy mode:undefined + hasUI:true must mount header");
			assert.notEqual(legacyDriver.footerComponent, undefined, "Legacy mode:undefined + hasUI:true must mount footer");
			assert.notEqual(legacyDriver.editorFactory, undefined, "Legacy mode:undefined + hasUI:true must mount editor");
		} finally {
			await legacyDriver.dispose();
		}

		assertPrototypesStock("F5-5 final");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Dynamic color-mode transitions (truecolor -> 256color -> none -> truecolor) maintain balanced SGR, zero NaN, and exact escape families", async () => {
		const driver = await createPiHost({
			extensions: ["header", "zentui"],
			theme: loadPackTheme("truecolor"),
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		try {
			// Phase 1: truecolor
			await driver.startSession("startup");
			const h1 = driver.renderHeader(80);
			const f1 = driver.renderFooter(80);
			assertTruecolorOnly(h1, "F5-6 phase1 header");
			assertTruecolorOnly(f1, "F5-6 phase1 footer");
			for (const line of [...h1, ...f1]) {
				assertSgrBalancedOrReset(line, "F5-6 phase1");
				assertNoNaNInAnsi(line, "F5-6 phase1");
			}

			// Phase 2: 256color
			driver.switchTheme(loadPackTheme("256color"));
			await driver.shutdownSession("reload");
			await driver.startSession("reload");
			const h2 = driver.renderHeader(80);
			const f2 = driver.renderFooter(80);
			assert256ColorOnly(h2, "F5-6 phase2 header");
			assert256ColorOnly(f2, "F5-6 phase2 footer");
			for (const line of [...h2, ...f2]) {
				assertSgrBalancedOrReset(line, "F5-6 phase2");
				assertNoNaNInAnsi(line, "F5-6 phase2");
			}

			// Phase 3: none
			driver.switchTheme(createNoColorTheme());
			await driver.shutdownSession("reload");
			await driver.startSession("reload");
			const h3 = driver.renderHeader(80);
			const f3 = driver.renderFooter(80);
			assertZeroAnsi(h3, { label: "F5-6 phase3 header" });
			assertZeroAnsi(f3, { label: "F5-6 phase3 footer" });
			assert.ok(h3.some((l) => l.includes("SAKURA CYBERDECK")));
			assert.ok(stripAnsi(f3[0] ?? "").trim().length > 0);
			assertNoHostileControls([...h3, ...f3], { label: "F5-6 phase3" });

			// Phase 4: restore truecolor
			driver.switchTheme(loadPackTheme("truecolor"));
			await driver.shutdownSession("reload");
			await driver.startSession("reload");
			const h4 = driver.renderHeader(80);
			const f4 = driver.renderFooter(80);
			assertTruecolorOnly(h4, "F5-6 phase4 header");
			assertTruecolorOnly(f4, "F5-6 phase4 footer");
			for (const line of [...h4, ...f4]) {
				assertSgrBalancedOrReset(line, "F5-6 phase4");
				assertNoNaNInAnsi(line, "F5-6 phase4");
			}
		} finally {
			await driver.dispose();
		}

		assertPrototypesStock("F5-6");
		assert.equal(getActiveSandboxCount(), 0);
	});
});
