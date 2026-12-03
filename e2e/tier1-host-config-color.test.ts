// Host, Readonly Render Contract, Config I/O & Color Modes
// Features covered: F1 (6), F2 (5), F4 (6), F5 (6) — Total: 23 tests.

import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	assert256ColorOnly,
	assertIdentityCachedRender,
	assertLinesWithinWidth,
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
	createSymlinkConfig,
	createTempSandbox,
	getActiveSandboxCount,
	readMatrixConfig,
	readZentuiConfig,
	runE2eRunner,
	runNodeWithHost,
	runNpmScript,
	writeMatrixConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	AssistantMessageComponent,
	Container,
	CustomEditor,
	DynamicBorder,
	Editor,
	KeybindingsManager,
	Markdown,
	ModelSelectorComponent,
	SettingsList,
	SettingsSelectorComponent,
	Theme,
	ToolExecutionComponent,
	UserMessageComponent,
	VERSION,
	assertPrototypesStock,
	createNoColorTheme,
	createPiHost,
	getAgentDir,
	getMarkdownTheme,
	getSelectListTheme,
	getSettingsListTheme,
	highlightCode,
	loadPackManifest,
	loadPackTheme,
	resolvePackExtensionPaths,
} from "./helpers/pi-harness.ts";
import type { PiHostDriver } from "./helpers/pi-harness.ts";

type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

const HARNESS_URL = pathToFileURL(resolve(REPO_ROOT, "e2e/helpers/pi-harness.ts")).href;

function compareSemver(a: string, b: string): number {
	const parse = (v: string): number[] =>
		v
			.split("-")[0]!
			.split(".")
			.map((n) => Number.parseInt(n, 10) || 0);
	const pa = parse(a);
	const pb = parse(b);
	for (let i = 0; i < 3; i += 1) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

function parseHexRgb(hex: string): [number, number, number] {
	const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
	assert.ok(m, `Expected #RRGGBB hex color, got ${JSON.stringify(hex)}`);
	return [Number.parseInt(m[1]!, 16), Number.parseInt(m[2]!, 16), Number.parseInt(m[3]!, 16)];
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
	const toLinear = (channel: number): number => {
		const s = channel / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

function contrastRatio(hexA: string, hexB: string): number {
	const l1 = relativeLuminance(parseHexRgb(hexA));
	const l2 = relativeLuminance(parseHexRgb(hexB));
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

function parsePackedTarballFiles(output: string): string[] {
	const files: string[] = [];
	for (const match of output.matchAll(/^npm notice\s+[0-9.]+[kMG]?B\s+(.+)$/gm)) {
		files.push(match[1]!.trim());
	}
	return files;
}

// ---------------------------------------------------------------------------
// Feature F1 — Pi 1.7.0 Dev Host, Packaging, Manifest & Theme (6 tests)
// ---------------------------------------------------------------------------

test("Pi 1.7.0 host exports, dev-setup default, README compatibility, and e2e runner discovery", () => {
	assert.match(VERSION, /^\d+\.\d+\.\d+$/, `Expected semver VERSION, got ${JSON.stringify(VERSION)}`);
	assert.ok(compareSemver(VERSION, "1.7.0") >= 0, `Expected Pi host >= 1.7.0, got ${VERSION}`);

	const exportedApis: Record<string, unknown> = {
		Theme,
		Container,
		Editor,
		CustomEditor,
		SettingsList,
		Markdown,
		DynamicBorder,
		KeybindingsManager,
		UserMessageComponent,
		AssistantMessageComponent,
		ToolExecutionComponent,
		ModelSelectorComponent,
		SettingsSelectorComponent,
		getAgentDir,
		getPackageDir,
		highlightCode,
		getMarkdownTheme,
		getSelectListTheme,
		getSettingsListTheme,
	};
	for (const [name, fn] of Object.entries(exportedApis)) {
		assert.equal(typeof fn, "function", `Expected Pi host export ${name} to be a function`);
	}

	const devSetup = readFileSync(resolve(REPO_ROOT, "scripts/dev-setup.mjs"), "utf8");
	assert.match(devSetup, /PI_VERSION\s*\?\?\s*["']1\.7\.0["']/, "dev-setup.mjs default PI_VERSION must be 1.7.0");

	const readmeEn = readFileSync(resolve(REPO_ROOT, "README.md"), "utf8");
	const readmeZh = readFileSync(resolve(REPO_ROOT, "README.zh-CN.md"), "utf8");
	assert.ok(readmeEn.includes("1.7.0"), "README.md must mention Pi 1.7.0 compatibility");
	assert.ok(readmeZh.includes("1.7.0"), "README.zh-CN.md must mention Pi 1.7.0 compatibility");

	const listRes = runE2eRunner(["--list"]);
	assert.equal(listRes.timedOut, false, "e2e/run.mjs --list must not time out");
	assert.equal(listRes.status, 0, `e2e/run.mjs --list failed:\n${listRes.stdout}\n${listRes.stderr}`);
	assert.ok(listRes.stdout.includes("Pi host:"), "list output includes Pi host header");
	assert.ok(listRes.stdout.includes("v1.7.0"), "list output reports Pi coding-agent v1.7.0");
	assert.ok(listRes.stdout.includes("pi-tui v1.7.0"), "list output reports pi-tui v1.7.0");
	assert.ok(
		listRes.stdout.includes("e2e/tier1-host-config-color.test.ts"),
		"list output discovers e2e/tier1-host-config-color.test.ts",
	);

	assertPrototypesStock("F1-T1");
	assert.equal(getActiveSandboxCount(), 0, "F1-T1 zero leaked sandboxes");
});

test("package.json#pi dynamically loads all 5 extensions and cleanly runs startup and shutdown", async () => {
	let driver: PiHostDriver | undefined;
	try {
		const manifest = loadPackManifest();
		assert.equal(manifest.name, "pi-sakura-cyberdeck");
		assert.equal(manifest.type, "module");
		assert.ok(
			Array.isArray(manifest.keywords) && manifest.keywords.includes("pi-package"),
			"package.json keywords must include pi-package",
		);
		assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0, "zero runtime dependencies");
		assert.equal(manifest.devDependencies, undefined, "zero devDependencies");
		assert.deepEqual(manifest.peerDependencies, {
			"@earendil-works/pi-coding-agent": "*",
			"@earendil-works/pi-tui": "*",
		});
		assert.deepEqual(manifest.pi?.extensions, [
			"./extensions/header/index.ts",
			"./extensions/matrix/index.ts",
			"./extensions/zentui/index.ts",
			"./extensions/claude-shimmer/index.ts",
			"./extensions/changelog/index.ts",
		]);
		assert.deepEqual(manifest.pi?.themes, ["./themes/sakura-macaron.json"]);

		const resolvedPaths = resolvePackExtensionPaths("all");
		assert.equal(resolvedPaths.length, 5);
		for (const extPath of resolvedPaths) {
			assert.equal(existsSync(extPath), true, `declared extension path must exist: ${extPath}`);
		}

		driver = await createPiHost({ extensions: "all", trusted: false, env: { ...CLEAR_TERMINAL_ENV } });
		assert.deepEqual(driver.loadedExtensions, ["header", "matrix", "zentui", "claude-shimmer", "changelog"]);

		const commands = driver.getRegisteredCommands();
		assert.ok(commands.includes("zentui"), "registers /zentui");
		assert.ok(commands.includes("sakura-matrix"), "registers /sakura-matrix");
		assert.ok(commands.includes("sakura-changelog"), "registers /sakura-changelog");
		assert.ok(driver.toolRendererCount >= 1, "registers shell tool renderer");
		assert.ok(driver.markdownTransformerCount >= 1, "registers thinking-trail markdown transformer");

		await driver.startSession("startup");
		assert.notEqual(driver.headerComponent, undefined, "header mounted on startup");
		assert.notEqual(driver.footerComponent, undefined, "footer mounted on startup");
		assert.notEqual(driver.editorFactory, undefined, "editor factory installed on startup");
		assert.notEqual(driver.hiddenThinkingLabel, undefined, "hidden thinking label installed on startup");

		await driver.shutdownSession("quit");
		assertPrototypesStock("after full-pack shutdown");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F1-T2");
	assert.equal(getActiveSandboxCount(), 0, "F1-T2 zero leaked sandboxes");
});

test("themes/sakura-macaron.json validates against Pi 1.7.0 theme.schema.json and constructs Pi Theme", () => {
	interface ThemeSchema {
		required: string[];
		properties: {
			name: { pattern: string };
			colors: { required: string[]; properties: Record<string, unknown> };
			export: { properties: Record<string, unknown> };
			[key: string]: unknown;
		};
	}

	const themePath = resolve(REPO_ROOT, "themes/sakura-macaron.json");
	const schemaPath = join(getPackageDir(), "schemas", "theme.schema.json");
	const themeJson = JSON.parse(readFileSync(themePath, "utf8")) as Record<string, unknown>;
	const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as ThemeSchema;

	for (const topKey of Object.keys(themeJson)) {
		assert.ok(
			Object.hasOwn(schema.properties, topKey),
			`Unexpected top-level theme property not in Pi 1.7.0 schema: ${topKey}`,
		);
	}
	for (const reqKey of schema.required) {
		assert.ok(Object.hasOwn(themeJson, reqKey), `Missing required top-level theme property: ${reqKey}`);
	}

	assert.equal(themeJson.name, "sakura-macaron");
	assert.match(String(themeJson.name), new RegExp(schema.properties.name.pattern));
	assert.equal(
		Object.hasOwn(themeJson, "appearance"),
		false,
		"appearance omitted intentionally for Pi 0.87.1-1.7.0 compatibility",
	);

	const colors = themeJson.colors as Record<string, unknown>;
	const vars = (themeJson.vars ?? {}) as Record<string, unknown>;
	const exportColors = (themeJson.export ?? {}) as Record<string, unknown>;

	for (const reqColor of schema.properties.colors.required) {
		assert.ok(Object.hasOwn(colors, reqColor), `Missing required Pi 1.7.0 color token: ${reqColor}`);
	}
	for (const colorKey of Object.keys(colors)) {
		assert.ok(
			Object.hasOwn(schema.properties.colors.properties, colorKey),
			`Unknown color token not in Pi 1.7.0 schema: ${colorKey}`,
		);
	}
	assert.equal(
		Object.keys(colors).length,
		Object.keys(schema.properties.colors.properties).length,
		"sakura-macaron defines every Pi 1.7.0 theme schema color token",
	);
	assert.equal(Object.keys(colors).length, 56, "sakura-macaron defines all 56 Pi 1.7.0 color tokens");
	for (const token of ["thinkingMax", "scrollbarTrack", "scrollbarThumb", "searchMatchBg", "searchMatchText"]) {
		assert.ok(Object.hasOwn(colors, token), `includes Pi 1.7.0 color token ${token}`);
	}

	for (const bgToken of ["userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg"]) {
		assert.equal(colors[bgToken], "", `transparent background token ${bgToken} must be ""`);
	}

	for (const expKey of Object.keys(exportColors)) {
		assert.ok(
			Object.hasOwn(schema.properties.export.properties, expKey),
			`Unknown export token not in Pi 1.7.0 schema: ${expKey}`,
		);
	}
	assert.deepEqual(Object.keys(exportColors).sort(), ["cardBg", "infoBg", "pageBg"]);

	const isValidColorValue = (val: unknown): boolean => {
		if (typeof val === "number") return Number.isInteger(val) && val >= 0 && val <= 255;
		if (typeof val !== "string") return false;
		if (val === "") return true;
		if (/^#[0-9a-fA-F]{6}$/.test(val)) return true;
		return Object.hasOwn(vars, val);
	};

	for (const [k, v] of Object.entries(vars)) {
		assert.ok(isValidColorValue(v), `Invalid vars.${k} color value: ${JSON.stringify(v)}`);
	}
	for (const [k, v] of Object.entries(colors)) {
		assert.ok(isValidColorValue(v), `Invalid colors.${k} color value: ${JSON.stringify(v)}`);
	}
	for (const [k, v] of Object.entries(exportColors)) {
		assert.ok(isValidColorValue(v), `Invalid export.${k} color value: ${JSON.stringify(v)}`);
	}

	const tcTheme = loadPackTheme("truecolor");
	assert.ok(tcTheme instanceof Theme);
	assert.equal(tcTheme.name, "sakura-macaron");
	assert.equal(tcTheme.getColorMode(), "truecolor");
	const tcStyled = tcTheme.fg("accent", "sakura");
	assertTruecolorOnly(tcStyled, "sakura-macaron truecolor accent");
	assert.ok(tcStyled.includes("\x1b[38;2;242;167;198m"), "accent resolves to #F2A7C6");

	const c256Theme = loadPackTheme("256color");
	assert.ok(c256Theme instanceof Theme);
	assert.equal(c256Theme.getColorMode(), "256color");
	assert256ColorOnly(c256Theme.fg("accent", "sakura"), "sakura-macaron 256color accent");

	assertPrototypesStock("F1-T3");
	assert.equal(getActiveSandboxCount(), 0, "F1-T3 zero leaked sandboxes");
});

test("themes/sakura-macaron.json meets WCAG AA contrast with zero unused vars and zero dangling refs", () => {
	const themeJson = JSON.parse(readFileSync(resolve(REPO_ROOT, "themes/sakura-macaron.json"), "utf8")) as {
		vars: Record<string, string>;
		colors: Record<string, string>;
		export: Record<string, string>;
	};
	const vars = themeJson.vars;
	const referencedVars = new Set<string>();

	const resolveColor = (value: string, trail: Set<string> = new Set()): string => {
		if (value === "") return "";
		if (/^#[0-9a-fA-F]{6}$/.test(value)) return value;
		assert.ok(Object.hasOwn(vars, value), `Dangling var reference: ${JSON.stringify(value)}`);
		assert.equal(trail.has(value), false, `Circular var reference detected at ${JSON.stringify(value)}`);
		referencedVars.add(value);
		const nextTrail = new Set(trail);
		nextTrail.add(value);
		return resolveColor(vars[value]!, nextTrail);
	};

	for (const [name, raw] of Object.entries(vars)) {
		const resolved = resolveColor(raw, new Set([name]));
		assert.match(resolved, /^#[0-9a-fA-F]{6}$/, `vars.${name} must resolve to #RRGGBB`);
	}

	const resolvedColors: Record<string, string> = {};
	for (const [token, raw] of Object.entries(themeJson.colors)) {
		resolvedColors[token] = resolveColor(raw);
	}
	for (const [, raw] of Object.entries(themeJson.export)) {
		resolveColor(raw);
	}

	const unusedVars = Object.keys(vars).filter((k) => !referencedVars.has(k));
	assert.deepEqual(unusedVars, [], `Unused theme vars found: ${unusedVars.join(", ")}`);

	const bg = resolveColor(vars.bg!);
	assert.equal(bg.toUpperCase(), "#14111A");

	for (const token of ["text", "muted", "dim", "thinkingText", "toolOutput"] as const) {
		const ratio = contrastRatio(resolvedColors[token]!, bg);
		assert.ok(ratio >= 4.5, `Expected WCAG AA >= 4.5 for ${token} (${resolvedColors[token]}) vs bg, got ${ratio.toFixed(2)}`);
	}
	for (const token of ["border", "borderMuted"] as const) {
		const ratio = contrastRatio(resolvedColors[token]!, bg);
		assert.ok(ratio >= 2.0, `Expected contrast >= 2.0 for ${token} (${resolvedColors[token]}) vs bg, got ${ratio.toFixed(2)}`);
	}
	const searchRatio = contrastRatio(resolvedColors.searchMatchText!, resolvedColors.searchMatchBg!);
	assert.ok(
		searchRatio >= 4.5,
		`Expected WCAG AA >= 4.5 for searchMatchText vs searchMatchBg, got ${searchRatio.toFixed(2)}`,
	);

	assertPrototypesStock("F1-T4");
	assert.equal(getActiveSandboxCount(), 0, "F1-T4 zero leaked sandboxes");
});

test("npm run check passes and verifies manifest, erasable TypeScript, theme, and version sync", () => {
	const manifest = loadPackManifest();
	const changelog = readFileSync(resolve(REPO_ROOT, "CHANGELOG.md"), "utf8");
	const readme = readFileSync(resolve(REPO_ROOT, "README.md"), "utf8");

	const res = runNpmScript("check");
	assert.equal(res.timedOut, false, "npm run check must not time out");
	assert.equal(res.status, 0, `npm run check failed:\n${res.stdout}\n${res.stderr}`);
	assert.ok(
		res.stdout.includes(`pi-sakura-cyberdeck ${manifest.version} package check passed`),
		`Expected success banner for ${manifest.version}, got:\n${res.stdout}`,
	);

	const changelogHeading = /^##\s+\[?v?(\d+\.\d+\.\d+)\]?/m.exec(changelog);
	assert.ok(changelogHeading, "CHANGELOG.md must start with a versioned release heading");
	assert.equal(changelogHeading[1], manifest.version, "CHANGELOG.md top version must match package.json version");
	assert.ok(readme.includes(`**v${manifest.version}**`), `README.md must include **v${manifest.version}**`);
	assert.ok(readme.includes(`### ${manifest.version}`), `README.md must include ### ${manifest.version}`);

	assertPrototypesStock("F1-T5");
	assert.equal(getActiveSandboxCount(), 0, "F1-T5 zero leaked sandboxes");
});

test("npm run pack:check ships declared runtime assets with zero runtime or dev dependencies", () => {
	const manifest = loadPackManifest();
	assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0, "zero runtime dependencies");
	assert.equal(manifest.devDependencies, undefined, "zero devDependencies");

	const res = runNpmScript("pack:check");
	assert.equal(res.timedOut, false, "npm run pack:check must not time out");
	assert.equal(res.status, 0, `npm run pack:check failed:\n${res.stdout}\n${res.stderr}`);

	const shipped = parsePackedTarballFiles(`${res.stdout}\n${res.stderr}`);
	assert.ok(shipped.length >= 30, `Expected >= 30 shipped entries from pack:check, got ${shipped.length}`);

	const shippedSet = new Set(shipped);
	const expectedDeclared = [
		...(manifest.pi?.extensions ?? []).map((p) => p.replace(/^\.\//, "")),
		...(manifest.pi?.themes ?? []).map((p) => p.replace(/^\.\//, "")),
		"package.json",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		"NOTICE",
	];
	for (const reqFile of expectedDeclared) {
		assert.ok(shippedSet.has(reqFile), `Expected tarball to include declared asset ${reqFile}`);
	}

	assertPrototypesStock("F1-T6");
	assert.equal(getActiveSandboxCount(), 0, "F1-T6 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F2 — Pi 1.6.0+ readonly string[] Render Contract & Identity Caching (5 tests)
// ---------------------------------------------------------------------------

test("Header and static footer honor readonly string[] non-mutation and Pi Container identity caching", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["header", "zentui"],
			trusted: false,
			contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const header = driver.headerComponent;
		const footer = driver.footerComponent;
		assert.ok(header, "header component mounted");
		assert.ok(footer, "footer component mounted");

		assertNonMutatingRender(header, 80, 60, "F2-T7 header");
		const headerCached = assertIdentityCachedRender(header, 80, "F2-T7 header");
		assert.equal(headerCached.length, 14, "header renders fixed 14 lines");
		assertLinesWithinWidth(headerCached, 80, "F2-T7 header");
		header.invalidate();
		const headerAfterInv = header.render(80);
		assert.notStrictEqual(headerAfterInv, headerCached, "header invalidate clears cached array ref");
		assert.deepStrictEqual([...headerAfterInv], [...headerCached], "header content stable after invalidate");

		assertNonMutatingRender(footer, 80, 60, "F2-T7 footer");
		const footerCached = assertIdentityCachedRender(footer, 80, "F2-T7 footer");
		assert.equal(footerCached.length, 1, "footer renders 1 line");
		assertLinesWithinWidth(footerCached, 80, "F2-T7 footer");
		assert.ok(stripAnsi(footerCached[0]!).includes("10%/200k"), "footer renders context usage 10%/200k");
		footer.invalidate();
		const footerAfterInv = footer.render(80);
		assert.notStrictEqual(footerAfterInv, footerCached, "footer invalidate clears cached array ref");
		assert.deepStrictEqual([...footerAfterInv], [...footerCached], "footer content stable after invalidate");

		const container = new Container();
		container.addChild(header);
		container.addChild(footer);
		const c1 = container.render(80);
		const c2 = container.render(80);
		assert.strictEqual(c2, c1, "Pi Container returns identical cached array reference");
		assertLinesWithinWidth(c1, 80, "F2-T7 Container");

		await driver.shutdownSession("quit");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F2-T7");
	assert.equal(getActiveSandboxCount(), 0, "F2-T7 zero leaked sandboxes");
});

test("PolishedEditor honors readonly string[] non-mutation, identity caching, and invalidation", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({ extensions: ["zentui"], trusted: false, env: { ...CLEAR_TERMINAL_ENV } });
		await driver.startSession("startup");

		const editor = driver.createEditor({ text: "hello sakura" });
		assertNonMutatingRender(editor, 80, 50, "PolishedEditor");
		const cached = assertIdentityCachedRender(editor, 80, "PolishedEditor");
		assertLinesWithinWidth(cached, 80, "PolishedEditor");
		const plain = stripAnsi(cached.join("\n"));
		assert.ok(plain.includes("hello sakura"), "editor renders body text");
		assert.ok(plain.includes("Anthropic"), "editor renders provider metadata");

		editor.invalidate();
		const afterInv = editor.render(80);
		assert.notStrictEqual(afterInv, cached, "editor invalidate yields fresh array reference");
		assert.deepStrictEqual([...afterInv], [...cached], "editor content identical after invalidate");

		editor.setText("!git status");
		const bashLines = editor.render(80);
		assert.notStrictEqual(bashLines, afterInv, "text change invalidates editor frame");
		assert.ok(stripAnsi(bashLines.join("\n")).includes("!git status"), "editor repaints bash mode text");

		const container = new Container();
		container.addChild(editor);
		const c1 = container.render(80);
		const c2 = container.render(80);
		assert.strictEqual(c2, c1, "Pi Container identity-caches PolishedEditor");

		await driver.shutdownSession("quit");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F2-T8");
	assert.equal(getActiveSandboxCount(), 0, "F2-T8 zero leaked sandboxes");
});

test("ToolExecutionComponent and UserMessageComponent honor readonly string[] non-mutation and settled identity caching", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({ extensions: ["zentui"], trusted: false, env: { ...CLEAR_TERMINAL_ENV } });
		await driver.startSession("startup");

		const userMsg = driver.createUserMessage("Hello Pi 1.7.0");
		assertNonMutatingRender(userMsg, 80, 60, "UserMessageComponent");
		const userCached = assertIdentityCachedRender(userMsg, 80, "UserMessageComponent");
		assertLinesWithinWidth(userCached, 80, "UserMessageComponent");
		assertNoNaNInAnsi(userCached, "UserMessageComponent");
		assert.ok(userCached.length >= 3, "UserMessageComponent renders top border, body, and bottom border");
		const userTopBorder = userCached[0]!;
		const userBottomBorder = userCached[userCached.length - 1]!;
		assert.match(stripAnsi(userTopBorder), /^─+$/, "UserMessageComponent top border is horizontal rule");
		assert.match(stripAnsi(userBottomBorder), /^─+$/, "UserMessageComponent bottom border is horizontal rule");
		assert.ok(
			new Set(userTopBorder.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []).size >= 2,
			"UserMessageComponent top border emits multi-stop Sakura truecolor gradient",
		);
		assert.ok(
			new Set(userBottomBorder.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []).size >= 2,
			"UserMessageComponent bottom border emits multi-stop Sakura truecolor gradient",
		);
		const userBodyPlain = stripAnsi(userCached.slice(1, -1).join("\n"));
		assert.ok(userBodyPlain.includes("Hello Pi 1.7.0"), "UserMessageComponent renders message body");
		assert.ok(
			userBodyPlain.includes("│ ") || userBodyPlain.includes("▐ "),
			`UserMessageComponent frames body with Zentui rail: ${JSON.stringify(userBodyPlain)}`,
		);

		const bashTool = driver.createToolExecution({
			toolName: "bash",
			args: { command: "echo sakura" },
			started: true,
			argsComplete: true,
			result: { content: [{ type: "text", text: "sakura\n" }], isError: false },
		});
		assertNonMutatingRender(bashTool, 80, 60, "ToolExecutionComponent bash");
		const bashCached = assertIdentityCachedRender(bashTool, 80, "ToolExecutionComponent bash");
		assertLinesWithinWidth(bashCached, 80, "ToolExecutionComponent bash");
		assertNoNaNInAnsi(bashCached, "ToolExecutionComponent bash");
		const bashPlain = stripAnsi(bashCached.join("\n"));
		assert.ok(bashPlain.includes("BASH"), "bash card shows BASH title");
		assert.ok(bashPlain.includes("COMPLETE"), "bash card shows COMPLETE status");
		assert.ok(bashPlain.includes("❯"), "bash card shows shell prompt glyph");

		const frozenCall = Object.freeze(["frozen-call-row"]);
		const frozenRes = Object.freeze(["frozen-result-row"]);
		const customTool = driver.createToolExecution({
			toolName: "custom_probe",
			toolDefinition: {
				renderCall: () => ({ render: () => frozenCall, invalidate() {} }),
				renderResult: () => ({ render: () => frozenRes, invalidate() {} }),
			},
			started: true,
			argsComplete: true,
			result: { content: [{ type: "text", text: "ok" }], isError: false },
		});
		const custom80 = customTool.render(80);
		assertLinesWithinWidth(custom80, 80, "customTool 80");
		assertNoNaNInAnsi(custom80, "customTool 80");
		const custom50 = customTool.render(50);
		assertLinesWithinWidth(custom50, 50, "customTool 50");
		const customCached = assertIdentityCachedRender(customTool, 80, "customTool identity");
		const customPlain = stripAnsi(customCached.join("\n"));
		assert.ok(customPlain.includes("frozen-call-row"), "custom tool renders frozen call row");
		assert.ok(customPlain.includes("frozen-result-row"), "custom tool renders frozen result row");
		assert.deepStrictEqual([...frozenCall], ["frozen-call-row"], "frozenCall untouched");
		assert.deepStrictEqual([...frozenRes], ["frozen-result-row"], "frozenRes untouched");

		const container = new Container();
		container.addChild(userMsg);
		container.addChild(bashTool);
		assert.strictEqual(container.render(80), container.render(80), "Container identity-caches transcript components");

		await driver.shutdownSession("quit");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F2-T9");
	assert.equal(getActiveSandboxCount(), 0, "F2-T9 zero leaked sandboxes");
});

test("ModelSelectorComponent and SettingsSelectorComponent honor readonly string[] non-mutation and cached border identity", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({ extensions: ["zentui"], trusted: false, env: { ...CLEAR_TERMINAL_ENV } });
		await driver.startSession("startup");

		const modelSelector = driver.createSelector("model");
		const settingsSelector = driver.createSelector("settings");

		for (const [label, sel] of [
			["ModelSelectorComponent", modelSelector],
			["SettingsSelectorComponent", settingsSelector],
		] as const) {
			assertNonMutatingRender(sel, 80, 60, label);
			const cached = assertIdentityCachedRender(sel, 80, label);
			assert.ok(cached.length >= 3, `${label} renders top border, content, and bottom border`);
			assertLinesWithinWidth(cached, 80, label);
			assert.match(stripAnsi(cached[0]!), /^─+$/, `${label} top line is horizontal rule`);
			assert.match(stripAnsi(cached[cached.length - 1]!), /^─+$/, `${label} bottom line is horizontal rule`);
			assertTruecolorOnly([cached[0]!, cached[cached.length - 1]!], `${label} borders truecolor`);
			assert.ok(
				new Set(cached[0]!.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []).size >= 2,
				`${label} top border emits multi-stop Sakura truecolor gradient`,
			);
			assert.ok(
				new Set(cached[cached.length - 1]!.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []).size >= 2,
				`${label} bottom border emits multi-stop Sakura truecolor gradient`,
			);

			sel.invalidate();
			const afterInv = sel.render(80);
			assert.deepStrictEqual([...afterInv], [...cached], `${label} content stable after invalidate`);

			const narrow = sel.render(60);
			assert.notStrictEqual(narrow, cached, `${label} width change invalidates cached array reference`);
			assertLinesWithinWidth(narrow, 60, `${label} width 60`);
		}

		const modelBeforeInput = modelSelector.render(80);
		modelSelector.handleInput("z");
		const modelAfterInput = modelSelector.render(80);
		assert.notStrictEqual(modelAfterInput, modelBeforeInput, "ModelSelectorComponent input change invalidates cached frame");
		assertLinesWithinWidth(modelAfterInput, 80, "ModelSelectorComponent filtered");

		await driver.shutdownSession("quit");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F2-T10");
	assert.equal(getActiveSandboxCount(), 0, "F2-T10 zero leaked sandboxes");
});

test("WrappedPolishedEditor handles Object.freeze readonly string[] from foreign editors without mutation", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({ extensions: ["zentui"], trusted: false, env: { ...CLEAR_TERMINAL_ENV } });

		const foreignFactory: EditorFactory = () => ({
			render(width: number): readonly string[] {
				return Object.freeze(["─".repeat(width), "foreign frozen prompt", "─".repeat(width)]);
			},
			getText(): string {
				return "foreign frozen prompt";
			},
			setText(): void {},
			invalidate(): void {},
			handleInput(): void {},
		});

		driver.ctx.ui.setEditorComponent(foreignFactory);
		await driver.startSession("startup");
		assert.notStrictEqual(driver.editorFactory, foreignFactory, "Zentui wraps pre-existing foreign editor");

		const wrapped = driver.createEditor();
		assertNonMutatingRender(wrapped, 80, 50, "WrappedPolishedEditor");
		const cached = assertIdentityCachedRender(wrapped, 80, "WrappedPolishedEditor");
		assertLinesWithinWidth(cached, 80, "WrappedPolishedEditor");
		const plain = stripAnsi(cached.join("\n"));
		assert.ok(plain.includes("foreign frozen prompt"), "wrapped editor preserves foreign frozen content");
		assert.ok(plain.includes("Anthropic"), "wrapped editor adds Sakura metadata line");

		await driver.shutdownSession("quit");
		assert.strictEqual(driver.editorFactory, foreignFactory, "shutdown cleanly restores foreign editor factory");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F2-T11");
	assert.equal(getActiveSandboxCount(), 0, "F2-T11 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F4 — Pi 1.7.0 --agent-dir Lazy Config & Atomic File I/O (6 tests)
// ---------------------------------------------------------------------------

test("Zentui loads config from isolated PI_CODING_AGENT_DIR and atomically persists /zentui updates", async () => {
	const sandbox = createTempSandbox("sakura-e2e-f4-zentui-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		writeZentuiConfig(agentDir, {
			separator: "dot",
			icons: { mode: "ascii" },
			features: { copyFriendly: true },
		});

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir,
			trusted: false,
			contextUsage: { tokens: 10_000, contextWindow: 100_000, percent: 10 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		assert.equal(getAgentDir(), agentDir);

		const footerPlain = stripAnsi(driver.renderFooter(120).join("\n"));
		assert.ok(footerPlain.includes(" · "), `Expected dot separator in footer, got ${JSON.stringify(footerPlain)}`);
		assert.equal(footerPlain.includes(" › "), false, "chevron separator replaced by dot");
		assert.match(footerPlain, /\[#+-+\]/, "ASCII gauge rendered when icons.mode is ascii");

		const editorLines = driver.createEditor({ text: "hello" }).render(80);
		const helloRow = editorLines.map(stripAnsi).find((line) => line.includes("hello"));
		assert.ok(helloRow, "editor renders hello row");
		assert.equal(helloRow.startsWith("│ "), false, "copyFriendly disables left │ rail");
		assert.equal(helloRow.startsWith("| "), false, "copyFriendly disables left | rail");

		await driver.runCommand("zentui", "pulse enable");
		assert.deepEqual(driver.notifications[driver.notifications.length - 1], {
			message: "Footer pulse animation: enabled",
			type: "info",
		});

		const saved = readZentuiConfig(agentDir) as {
			separator?: string;
			features?: { copyFriendly?: boolean };
			icons?: { mode?: string };
			animations?: { footerPulse?: boolean };
		};
		assert.equal(saved.separator, "dot");
		assert.equal(saved.features?.copyFriendly, true);
		assert.equal(saved.icons?.mode, "ascii");
		assert.equal(saved.animations?.footerPulse, true);

		const tmpEntries = readdirSync(agentDir).filter((name) => name.endsWith(".tmp"));
		assert.deepEqual(tmpEntries, [], "zero .tmp files left in agentDir");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F4-T12");
	assert.equal(getActiveSandboxCount(), 0, "F4-T12 zero leaked sandboxes");
});

test("Matrix loads config from isolated PI_CODING_AGENT_DIR and atomically persists /sakura-matrix updates", async () => {
	const sandbox = createTempSandbox("sakura-e2e-f4-matrix-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		writeMatrixConfig(agentDir, { enabled: false, fps: 14, density: 0.75, height: 5 });

		driver = await createPiHost({ extensions: ["matrix"], agentDir, env: { ...CLEAR_TERMINAL_ENV } });
		await driver.startSession("startup");

		await driver.runCommand("sakura-matrix", "status");
		const statusMsg = driver.notifications[0]?.message ?? "";
		assert.ok(statusMsg.includes("off"), `status reports off: ${statusMsg}`);
		assert.ok(statusMsg.includes("14 FPS"), `status reports 14 FPS: ${statusMsg}`);
		assert.ok(statusMsg.includes("5 lines"), `status reports 5 lines: ${statusMsg}`);
		assert.ok(statusMsg.includes("density 0.75"), `status reports density 0.75: ${statusMsg}`);

		await driver.runCommand("sakura-matrix", "on");
		await driver.runCommand("sakura-matrix", "fps 12");
		await driver.runCommand("sakura-matrix", "height 6");

		assert.deepEqual(readMatrixConfig(agentDir), {
			enabled: true,
			fps: 12,
			density: 0.75,
			height: 6,
		});
		const tmpEntries = readdirSync(agentDir).filter((name) => name.endsWith(".tmp"));
		assert.deepEqual(tmpEntries, [], "zero .tmp files left in agentDir");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F4-T13");
	assert.equal(getActiveSandboxCount(), 0, "F4-T13 zero leaked sandboxes");
});

test("Zentui resolves PI_CODING_AGENT_DIR lazily after module import (Pi 1.7.0 --agent-dir)", () => {
	const sandbox = createTempSandbox("sakura-e2e-f4-lazy-z-");
	try {
		const agentA = sandbox.mkdir("profile-a");
		const agentB = sandbox.mkdir("profile-b");
		const cwdA = sandbox.mkdir("cwd-a");
		const cwdB = sandbox.mkdir("cwd-b");
		writeZentuiConfig(agentA, { separator: "pipe" });
		writeZentuiConfig(agentB, { separator: "dot" });

		const script = `
import assert from "node:assert/strict";
import { createPiHost, getAgentDir } from ${JSON.stringify(HARNESS_URL)};
import { stripAnsi } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, "e2e/helpers/assertions.ts")).href)};

const agentA = ${JSON.stringify(agentA)};
const agentB = ${JSON.stringify(agentB)};
const cwdA = ${JSON.stringify(cwdA)};
const cwdB = ${JSON.stringify(cwdB)};

assert.equal(getAgentDir(), agentA);

// Load zentui module into ESM cache strictly via createPiHost while PI_CODING_AGENT_DIR === agentA
const warmup = await createPiHost({ extensions: ["zentui"], agentDir: agentA, cwd: cwdA, trusted: false });
await warmup.dispose();

// Switch PI_CODING_AGENT_DIR post-import (simulating Pi 1.7.0 --agent-dir override)
process.env.PI_CODING_AGENT_DIR = agentB;
assert.equal(getAgentDir(), agentB);

const driver2 = await createPiHost({
	extensions: ["zentui"],
	agentDir: agentB,
	cwd: cwdB,
	trusted: false,
	contextUsage: { tokens: 10_000, contextWindow: 100_000, percent: 10 },
});
try {
	await driver2.startSession("startup");
	const footerText = stripAnsi(driver2.renderFooter(120).join("\\n"));
	await driver2.runCommand("zentui", "pulse enable");
	process.stdout.write(JSON.stringify({ footerText }));
} finally {
	await driver2.dispose();
}
`;

		const res = runNodeWithHost(script, {
			env: { ...CLEAR_TERMINAL_ENV, PI_CODING_AGENT_DIR: agentA },
			timeoutMs: 45_000,
		});
		assert.equal(res.timedOut, false, "lazy zentui subprocess must not time out");
		assert.equal(res.status, 0, `lazy zentui subprocess failed:\n${res.stdout}\n${res.stderr}`);

		const parsed = JSON.parse(res.stdout) as { footerText: string };
		assert.ok(parsed.footerText.includes(" · "), `Expected dot separator from agentB, got ${JSON.stringify(parsed.footerText)}`);
		assert.equal(parsed.footerText.includes(" | "), false, "must not read stale pipe separator from agentA");

		const configB = readZentuiConfig(agentB) as { separator?: string; animations?: { footerPulse?: boolean } };
		assert.equal(configB.separator, "dot");
		assert.equal(configB.animations?.footerPulse, true);

		const configA = readZentuiConfig(agentA) as { separator?: string; animations?: unknown };
		assert.equal(configA.separator, "pipe");
		assert.equal(configA.animations, undefined, "agentA config must remain completely untouched");
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F4-T14");
	assert.equal(getActiveSandboxCount(), 0, "F4-T14 zero leaked sandboxes");
});

test("Matrix resolves PI_CODING_AGENT_DIR lazily after module import (Pi 1.7.0 --agent-dir)", () => {
	const sandbox = createTempSandbox("sakura-e2e-f4-lazy-m-");
	try {
		const agentA = sandbox.mkdir("profile-a");
		const agentB = sandbox.mkdir("profile-b");
		const cwdA = sandbox.mkdir("cwd-a");
		const cwdB = sandbox.mkdir("cwd-b");
		writeMatrixConfig(agentA, { enabled: false, fps: 9, density: 0.55, height: 3 });
		writeMatrixConfig(agentB, { enabled: true, fps: 16, density: 0.85, height: 5 });

		const script = `
import assert from "node:assert/strict";
import { createPiHost, getAgentDir } from ${JSON.stringify(HARNESS_URL)};

const agentA = ${JSON.stringify(agentA)};
const agentB = ${JSON.stringify(agentB)};
const cwdA = ${JSON.stringify(cwdA)};
const cwdB = ${JSON.stringify(cwdB)};

assert.equal(getAgentDir(), agentA);

// Load matrix module into ESM cache strictly via createPiHost while PI_CODING_AGENT_DIR === agentA
const warmup = await createPiHost({ extensions: ["matrix"], agentDir: agentA, cwd: cwdA });
await warmup.dispose();

// Switch PI_CODING_AGENT_DIR post-import
process.env.PI_CODING_AGENT_DIR = agentB;
assert.equal(getAgentDir(), agentB);

const driver2 = await createPiHost({ extensions: ["matrix"], agentDir: agentB, cwd: cwdB });
try {
	await driver2.startSession("startup");
	await driver2.runCommand("sakura-matrix", "status");
	await driver2.runCommand("sakura-matrix", "fps 11");
	process.stdout.write(JSON.stringify({ statusMsg: driver2.notifications[0]?.message ?? "" }));
} finally {
	await driver2.dispose();
}
`;

		const res = runNodeWithHost(script, {
			env: { ...CLEAR_TERMINAL_ENV, PI_CODING_AGENT_DIR: agentA },
			timeoutMs: 45_000,
		});
		assert.equal(res.timedOut, false, "lazy matrix subprocess must not time out");
		assert.equal(res.status, 0, `lazy matrix subprocess failed:\n${res.stdout}\n${res.stderr}`);

		const parsed = JSON.parse(res.stdout) as { statusMsg: string };
		assert.ok(parsed.statusMsg.includes("on"), `statusMsg from agentB includes on: ${parsed.statusMsg}`);
		assert.ok(parsed.statusMsg.includes("16 FPS"), `statusMsg from agentB includes 16 FPS: ${parsed.statusMsg}`);
		assert.ok(parsed.statusMsg.includes("5 lines"), `statusMsg from agentB includes 5 lines: ${parsed.statusMsg}`);
		assert.ok(parsed.statusMsg.includes("density 0.85"), `statusMsg from agentB includes density 0.85: ${parsed.statusMsg}`);

		const configB = readMatrixConfig(agentB) as { enabled?: boolean; fps?: number; height?: number };
		assert.equal(configB.enabled, true);
		assert.equal(configB.fps, 11);
		assert.equal(configB.height, 5);

		const configA = readMatrixConfig(agentA) as { enabled?: boolean; fps?: number; height?: number };
		assert.equal(configA.enabled, false);
		assert.equal(configA.fps, 9);
		assert.equal(configA.height, 3);
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F4-T15");
	assert.equal(getActiveSandboxCount(), 0, "F4-T15 zero leaked sandboxes");
});

test("Atomic config save auto-creates missing nested parent directories with zero .tmp leftovers", async () => {
	const sandbox = createTempSandbox("sakura-e2e-f4-mkdir-");
	let driver: PiHostDriver | undefined;
	try {
		const nestedZentuiDir = sandbox.path("missing-z", "nested", "agent");
		const nestedMatrixDir = sandbox.path("missing-m", "nested", "agent");
		assert.equal(existsSync(nestedZentuiDir), false);
		assert.equal(existsSync(nestedMatrixDir), false);

		driver = await createPiHost({
			extensions: ["zentui"],
			agentDir: nestedZentuiDir,
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");
		assert.equal(existsSync(nestedZentuiDir), false, "startup must not spuriously create missing agentDir");
		await driver.runCommand("zentui", "pulse enable");
		await driver.dispose();
		driver = undefined;

		assert.equal(existsSync(join(nestedZentuiDir, ZENTUI_CONFIG_NAME)), true);
		assert.equal(
			(readZentuiConfig(nestedZentuiDir).animations as { footerPulse?: boolean } | undefined)?.footerPulse,
			true,
		);
		assert.deepEqual(readdirSync(nestedZentuiDir), [ZENTUI_CONFIG_NAME], "zero .tmp files in nested zentui dir");

		driver = await createPiHost({
			extensions: ["matrix"],
			agentDir: nestedMatrixDir,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");
		assert.equal(existsSync(nestedMatrixDir), false, "matrix startup must not spuriously create missing agentDir");
		await driver.runCommand("sakura-matrix", "on");
		await driver.dispose();
		driver = undefined;

		assert.equal(existsSync(join(nestedMatrixDir, MATRIX_CONFIG_NAME)), true);
		assert.equal(readMatrixConfig(nestedMatrixDir).enabled, true);
		assert.deepEqual(readdirSync(nestedMatrixDir), [MATRIX_CONFIG_NAME], "zero .tmp files in nested matrix dir");
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F4-T16");
	assert.equal(getActiveSandboxCount(), 0, "F4-T16 zero leaked sandboxes");
});

test("Atomic config save preserves symlink target and 0o600 permissions for Zentui and Matrix", async () => {
	const sandbox = createTempSandbox("sakura-e2e-f4-symlink-");
	let driver: PiHostDriver | undefined;
	try {
		const agentDir = sandbox.mkdir("agent");
		const dotfilesDir = sandbox.mkdir("dotfiles");
		const zSym = createSymlinkConfig(agentDir, ZENTUI_CONFIG_NAME, dotfilesDir, { separator: "chevron" }, 0o600);
		const mSym = createSymlinkConfig(
			agentDir,
			MATRIX_CONFIG_NAME,
			dotfilesDir,
			{ enabled: false, fps: 10, density: 0.65, height: 4 },
			0o600,
		);

		driver = await createPiHost({
			extensions: ["zentui", "matrix"],
			agentDir,
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");
		await driver.runCommand("zentui", "copy-friendly enable");
		await driver.runCommand("sakura-matrix", "fps 15");
		await driver.dispose();
		driver = undefined;

		assert.equal(lstatSync(zSym.linkPath).isSymbolicLink(), true, "zentui config remains a symlink");
		assert.equal(realpathSync(zSym.linkPath), realpathSync(zSym.targetPath), "zentui symlink points to target");
		assert.equal(statSync(zSym.targetPath).mode & 0o777, 0o600, "zentui target preserves 0o600 mode");
		const zTargetData = JSON.parse(readFileSync(zSym.targetPath, "utf8")) as {
			features?: { copyFriendly?: boolean };
		};
		assert.equal(zTargetData.features?.copyFriendly, true);

		assert.equal(lstatSync(mSym.linkPath).isSymbolicLink(), true, "matrix config remains a symlink");
		assert.equal(realpathSync(mSym.linkPath), realpathSync(mSym.targetPath), "matrix symlink points to target");
		assert.equal(statSync(mSym.targetPath).mode & 0o777, 0o600, "matrix target preserves 0o600 mode");
		const mTargetData = JSON.parse(readFileSync(mSym.targetPath, "utf8")) as { fps?: number };
		assert.equal(mTargetData.fps, 15);

		assert.deepEqual(
			readdirSync(agentDir).filter((name) => name.endsWith(".tmp")),
			[],
			"zero .tmp files in agentDir",
		);
		assert.deepEqual(
			readdirSync(dotfilesDir).filter((name) => name.endsWith(".tmp")),
			[],
			"zero .tmp files in dotfilesDir",
		);
	} finally {
		await driver?.dispose();
		sandbox.cleanup();
	}

	assertPrototypesStock("F4-T17");
	assert.equal(getActiveSandboxCount(), 0, "F4-T17 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F5 — Color Modes & Unified Interactive TUI Gating (6 tests)
// ---------------------------------------------------------------------------

test("Cold-start COLORTERM=truecolor emits 24-bit truecolor ANSI across header and matrix", () => {
	const sandbox = createTempSandbox("sakura-e2e-f5-tc-");
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");
		writeMatrixConfig(agentDir, { enabled: false, fps: 10, density: 0.9, height: 4 });

		const script = `
import { createPiHost, loadPackTheme } from ${JSON.stringify(HARNESS_URL)};
const envOnlyTheme = loadPackTheme("truecolor");
Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
const driver = await createPiHost({
	extensions: ["header", "matrix"],
	agentDir: ${JSON.stringify(agentDir)},
	cwd: ${JSON.stringify(cwd)},
	theme: envOnlyTheme,
});
try {
	await driver.startSession("startup");
	const headerLines = [...driver.renderHeader(80)];
	await driver.runCommand("sakura-matrix", "preview");
	const matrixLines = [...driver.renderWidget("sakura-matrix-engine", 80)];
	process.stdout.write(JSON.stringify({ headerLines, matrixLines }));
} finally {
	await driver.dispose();
}
`;

		const res = runNodeWithHost(script, {
			env: {
				...CLEAR_TERMINAL_ENV,
				COLORTERM: "truecolor",
				TERM: "xterm-256color",
				PI_CODING_AGENT_DIR: agentDir,
			},
			timeoutMs: 45_000,
		});
		assert.equal(res.timedOut, false, "F5 truecolor subprocess must not time out");
		assert.equal(res.status, 0, `F5 truecolor subprocess failed:\n${res.stdout}\n${res.stderr}`);

		const { headerLines, matrixLines } = JSON.parse(res.stdout) as {
			headerLines: string[];
			matrixLines: string[];
		};
		assert.equal(headerLines.length, 14);
		assertLinesWithinWidth(headerLines, 80, "F5-T18 header");
		assertTruecolorOnly(headerLines, "F5-T18 header truecolor");
		assertNoNaNInAnsi(headerLines, "F5-T18 header");
		for (const line of headerLines) {
			assertSgrBalancedOrReset(line, "F5-T18 header SGR");
		}

		assert.equal(matrixLines.length, 4);
		assertLinesWithinWidth(matrixLines, 80, "F5-T18 matrix");
		assertTruecolorOnly(matrixLines, "F5-T18 matrix truecolor");
		assertNoNaNInAnsi(matrixLines, "F5-T18 matrix");
		for (const line of matrixLines) {
			assertSgrBalancedOrReset(line, "F5-T18 matrix SGR");
		}
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F5-T18");
	assert.equal(getActiveSandboxCount(), 0, "F5-T18 zero leaked sandboxes");
});

test("Cold-start TERM=xterm-256color without truecolor hints emits 256-color ANSI only", () => {
	const sandbox = createTempSandbox("sakura-e2e-f5-256-");
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");
		writeMatrixConfig(agentDir, { enabled: false, fps: 10, density: 0.9, height: 4 });

		const script = `
import { createPiHost, loadPackTheme } from ${JSON.stringify(HARNESS_URL)};
const envOnlyTheme = loadPackTheme("truecolor");
Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
const driver = await createPiHost({
	extensions: ["header", "matrix"],
	agentDir: ${JSON.stringify(agentDir)},
	cwd: ${JSON.stringify(cwd)},
	theme: envOnlyTheme,
});
try {
	await driver.startSession("startup");
	const headerLines = [...driver.renderHeader(80)];
	await driver.runCommand("sakura-matrix", "preview");
	const matrixLines = [...driver.renderWidget("sakura-matrix-engine", 80)];
	process.stdout.write(JSON.stringify({ headerLines, matrixLines }));
} finally {
	await driver.dispose();
}
`;

		const res = runNodeWithHost(script, {
			env: {
				...CLEAR_TERMINAL_ENV,
				TERM: "xterm-256color",
				PI_CODING_AGENT_DIR: agentDir,
			},
			timeoutMs: 45_000,
		});
		assert.equal(res.timedOut, false, "F5 256color subprocess must not time out");
		assert.equal(res.status, 0, `F5 256color subprocess failed:\n${res.stdout}\n${res.stderr}`);

		const { headerLines, matrixLines } = JSON.parse(res.stdout) as {
			headerLines: string[];
			matrixLines: string[];
		};
		assert256ColorOnly(headerLines, "F5-T19 header 256color");
		assertLinesWithinWidth(headerLines, 80, "F5-T19 header");
		for (const line of headerLines) {
			assertSgrBalancedOrReset(line, "F5-T19 header SGR");
		}

		assert256ColorOnly(matrixLines, "F5-T19 matrix 256color");
		assertLinesWithinWidth(matrixLines, 80, "F5-T19 matrix");
		for (const line of matrixLines) {
			assertSgrBalancedOrReset(line, "F5-T19 matrix SGR");
		}
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F5-T19");
	assert.equal(getActiveSandboxCount(), 0, "F5-T19 zero leaked sandboxes");
});

test("Cold-start NO_COLOR=1 overrides truecolor theme and emits zero ANSI across header, matrix, and thinking label", () => {
	const sandbox = createTempSandbox("sakura-e2e-f5-nocolor-");
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");
		writeMatrixConfig(agentDir, { enabled: false, fps: 10, density: 0.9, height: 4 });

		const script = `
import { createPiHost } from ${JSON.stringify(HARNESS_URL)};
// Deliberately keep default loadPackTheme("truecolor") so NO_COLOR=1 must override truecolor theme
const driver = await createPiHost({
	extensions: ["header", "matrix", "zentui"],
	agentDir: ${JSON.stringify(agentDir)},
	cwd: ${JSON.stringify(cwd)},
	trusted: false,
});
try {
	await driver.startSession("startup");
	const headerLines = [...driver.renderHeader(80)];
	await driver.runCommand("sakura-matrix", "preview");
	const matrixLines = [...driver.renderWidget("sakura-matrix-engine", 80)];
	const hiddenLabel = driver.hiddenThinkingLabel;
	process.stdout.write(JSON.stringify({ headerLines, matrixLines, hiddenLabel }));
} finally {
	await driver.dispose();
}
`;

		const res = runNodeWithHost(script, {
			env: {
				...CLEAR_TERMINAL_ENV,
				COLORTERM: "truecolor",
				NO_COLOR: "1",
				PI_CODING_AGENT_DIR: agentDir,
			},
			timeoutMs: 45_000,
		});
		assert.equal(res.timedOut, false, "F5 NO_COLOR subprocess must not time out");
		assert.equal(res.status, 0, `F5 NO_COLOR subprocess failed:\n${res.stdout}\n${res.stderr}`);

		const { headerLines, matrixLines, hiddenLabel } = JSON.parse(res.stdout) as {
			headerLines: string[];
			matrixLines: string[];
			hiddenLabel?: string;
		};
		assertZeroAnsi(headerLines, { label: "F5-T20 header NO_COLOR" });
		assert.ok(headerLines.join("\n").includes("SAKURA CYBERDECK"));
		assertZeroAnsi(matrixLines, { label: "F5-T20 matrix NO_COLOR" });
		assert.equal(matrixLines.length, 4);
		assert.equal(hiddenLabel, "✦ Thought");
		assertZeroAnsi(hiddenLabel!, { label: "F5-T20 label NO_COLOR" });
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F5-T20");
	assert.equal(getActiveSandboxCount(), 0, "F5-T20 zero leaked sandboxes");
});

test("Cold-start TERM=dumb disables pack colors and emits zero ANSI across header, matrix, and thinking label", () => {
	const sandbox = createTempSandbox("sakura-e2e-f5-dumb-");
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("cwd");
		writeMatrixConfig(agentDir, { enabled: false, fps: 10, density: 0.9, height: 4 });

		const script = `
import { createPiHost, loadPackTheme } from ${JSON.stringify(HARNESS_URL)};
const envOnlyTheme = loadPackTheme("truecolor");
Object.defineProperty(envOnlyTheme, "getColorMode", { value: undefined, configurable: true });
const driver = await createPiHost({
	extensions: ["header", "matrix", "zentui"],
	agentDir: ${JSON.stringify(agentDir)},
	cwd: ${JSON.stringify(cwd)},
	theme: envOnlyTheme,
	trusted: false,
});
try {
	await driver.startSession("startup");
	const headerLines = [...driver.renderHeader(80)];
	await driver.runCommand("sakura-matrix", "preview");
	const matrixLines = [...driver.renderWidget("sakura-matrix-engine", 80)];
	const hiddenLabel = driver.hiddenThinkingLabel;
	process.stdout.write(JSON.stringify({ headerLines, matrixLines, hiddenLabel }));
} finally {
	await driver.dispose();
}
`;

		const res = runNodeWithHost(script, {
			env: {
				...CLEAR_TERMINAL_ENV,
				TERM: "dumb",
				PI_CODING_AGENT_DIR: agentDir,
			},
			timeoutMs: 45_000,
		});
		assert.equal(res.timedOut, false, "F5 TERM=dumb subprocess must not time out");
		assert.equal(res.status, 0, `F5 TERM=dumb subprocess failed:\n${res.stdout}\n${res.stderr}`);

		const { headerLines, matrixLines, hiddenLabel } = JSON.parse(res.stdout) as {
			headerLines: string[];
			matrixLines: string[];
			hiddenLabel?: string;
		};
		assertZeroAnsi(headerLines, { label: "F5-T21 header TERM=dumb" });
		assert.ok(headerLines.join("\n").includes("SAKURA CYBERDECK"));
		assertZeroAnsi(matrixLines, { label: "F5-T21 matrix TERM=dumb" });
		assert.equal(matrixLines.length, 4);
		assert.equal(hiddenLabel, "✦ Thought");
		assertZeroAnsi(hiddenLabel!, { label: "F5-T21 label TERM=dumb" });
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F5-T21");
	assert.equal(getActiveSandboxCount(), 0, "F5-T21 zero leaked sandboxes");
});

test("Theme-synchronized color mode adopts none, 256color, and truecolor from Pi Theme", async () => {
	// Execute sequentially ending in truecolor so shared module colorMode finishes restored.
	const passes: ReadonlyArray<{
		label: string;
		theme: Theme;
		mode: "none" | "256color" | "truecolor";
	}> = [
		{ label: "theme none", theme: createNoColorTheme(), mode: "none" },
		{ label: "theme 256color", theme: loadPackTheme("256color"), mode: "256color" },
		{ label: "theme truecolor", theme: loadPackTheme("truecolor"), mode: "truecolor" },
	];

	for (const pass of passes) {
		let driver: PiHostDriver | undefined;
		try {
			driver = await createPiHost({
				extensions: ["header", "zentui"],
				trusted: false,
				theme: pass.theme,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			});
			await driver.startSession("startup");
			const headerLines = driver.renderHeader(80);
			const hiddenLabel = driver.hiddenThinkingLabel;
			assert.ok(hiddenLabel !== undefined, `${pass.label}: hiddenThinkingLabel set`);

			if (pass.mode === "none") {
				assertZeroAnsi(headerLines, { label: `${pass.label} header` });
				assertZeroAnsi(hiddenLabel, { label: `${pass.label} label` });
				assert.equal(hiddenLabel, "✦ Thought");
			} else if (pass.mode === "256color") {
				assert256ColorOnly(headerLines, `${pass.label} header`);
				assert256ColorOnly(hiddenLabel, `${pass.label} label`);
			} else {
				assertTruecolorOnly(headerLines, `${pass.label} header`);
				assertTruecolorOnly(hiddenLabel, `${pass.label} label`);
			}

			await driver.shutdownSession("quit");
		} finally {
			await driver?.dispose();
		}
	}

	assertPrototypesStock("F5-T22");
	assert.equal(getActiveSandboxCount(), 0, "F5-T22 zero leaked sandboxes");
});

test('Unified interactive TUI gating installs UI in mode:"tui" and skips all UI surfaces in rpc, print, json, and hasUI:false', async () => {
	let interactiveDriver: PiHostDriver | undefined;
	try {
		interactiveDriver = await createPiHost({
			extensions: "all",
			trusted: false,
			mode: "tui",
			hasUI: true,
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await interactiveDriver.startSession("startup");
		assert.notEqual(interactiveDriver.headerComponent, undefined, "interactive header installed");
		assert.notEqual(interactiveDriver.footerComponent, undefined, "interactive footer installed");
		assert.notEqual(interactiveDriver.editorFactory, undefined, "interactive editor installed");
		assert.notEqual(interactiveDriver.hiddenThinkingLabel, undefined, "interactive thinking label installed");
		await interactiveDriver.shutdownSession("quit");
		assertPrototypesStock("F5-T23 after interactive shutdown");
	} finally {
		await interactiveDriver?.dispose();
	}

	const nonInteractiveCases: ReadonlyArray<{
		label: string;
		mode: "rpc" | "print" | "json" | "tui";
		hasUI: boolean;
	}> = [
		{ label: "rpc+hasUI", mode: "rpc", hasUI: true },
		{ label: "print+noUI", mode: "print", hasUI: false },
		{ label: "json+noUI", mode: "json", hasUI: false },
		{ label: "tui+hasUI:false", mode: "tui", hasUI: false },
	];

	for (const tc of nonInteractiveCases) {
		let driver: PiHostDriver | undefined;
		try {
			driver = await createPiHost({
				extensions: "all",
				trusted: false,
				mode: tc.mode,
				hasUI: tc.hasUI,
				env: { ...CLEAR_TERMINAL_ENV },
			});
			await driver.startSession("startup");
			await driver.emit("agent_start");
			await driver.emit("turn_start", { turnIndex: 0, timestamp: Date.now() });
			await driver.emit("agent_end", { messages: [] });
			await driver.emit("agent_settled", { aborted: false });
			await driver.runCommand("zentui", "");

			assert.equal(driver.headerComponent, undefined, `${tc.label}: no header component`);
			assert.equal(driver.headerCalls, 0, `${tc.label}: zero setHeader calls`);
			assert.equal(driver.footerComponent, undefined, `${tc.label}: no footer component`);
			assert.equal(driver.footerCalls, 0, `${tc.label}: zero setFooter calls`);
			assert.equal(driver.editorFactory, undefined, `${tc.label}: no editor factory`);
			assert.equal(driver.editorCalls, 0, `${tc.label}: zero setEditorComponent calls`);
			assert.equal(driver.hiddenThinkingLabel, undefined, `${tc.label}: no hiddenThinkingLabel`);
			assert.equal(driver.hiddenThinkingLabelCalls.length, 0, `${tc.label}: zero setHiddenThinkingLabel calls`);
			assert.equal(driver.workingMessageCalls.length, 0, `${tc.label}: zero setWorkingMessage calls`);
			assert.equal(driver.workingIndicatorCalls.length, 0, `${tc.label}: zero setWorkingIndicator calls`);
			assert.equal(driver.getWidgetKeys().length, 0, `${tc.label}: zero widgets`);
			assert.equal(driver.activeModal, undefined, `${tc.label}: /zentui must not open modal`);
			assertPrototypesStock(`${tc.label}: zero prototype patches during session`);

			await driver.shutdownSession("quit");
			assertPrototypesStock(`${tc.label}: zero prototype patches after shutdown`);
		} finally {
			await driver?.dispose();
		}
	}

	assertPrototypesStock("F5-T23");
	assert.equal(getActiveSandboxCount(), 0, "F5-T23 zero leaked sandboxes");
});
