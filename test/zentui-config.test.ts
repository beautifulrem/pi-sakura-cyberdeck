import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_MAX_CONFIG_BYTES } from "../extensions/shared/config-file";
import {
	defaultConfig,
	getConfigPath,
	getExtensionStatusColorMode,
	getExtensionStatusPlacement,
	loadConfig,
	loadConfigWithDiagnostics,
	mergeConfig,
	removeLegacyFixedEditorConfig,
	saveAnimationsPatch,
	saveExtensionStatusColorMode,
	saveExtensionStatusPlacement,
	savePathDisplayPatch,
	saveSeparatorPatch,
	saveUiFeaturesPatch,
} from "../extensions/zentui/config";

function tempConfig(t: { after: (fn: () => void) => void }, content?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "zentui-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "zentui.json");
	if (content !== undefined) writeFileSync(path, content);
	return path;
}

test("defaults have a single source of truth", () => {
	assert.deepEqual(mergeConfig({}), defaultConfig);
	assert.deepEqual(mergeConfig(undefined), defaultConfig);
	assert.equal(defaultConfig.projectRefreshIntervalMs, 60_000);
	assert.equal(defaultConfig.footerFormat, "");
	assert.equal(defaultConfig.icons.mode, "auto");
	assert.equal(defaultConfig.icons.rail, "│");
	assert.equal(defaultConfig.icons.editorPrompt, "");
	assert.equal(defaultConfig.animations.footerPulse, false);
	assert.equal(defaultConfig.features.messageStyle, true);
	assert.equal(defaultConfig.colors.editorThinkingMax, "bold #FF8FA3");
	const ascii = mergeConfig({ icons: { mode: "ascii" } });
	assert.equal(ascii.icons.rail, "|");
	assert.equal(ascii.icons.editorPrompt, "");
});

test("old configs with fixedEditor still load; the key is ignored", (t) => {
	const path = tempConfig(t, JSON.stringify({ fixedEditor: { enabled: true, mouseScroll: false }, separator: "dot" }));
	const loaded = loadConfigWithDiagnostics(path);
	assert.equal(loaded.problem, undefined);
	assert.equal(loaded.legacyFixedEditorEnabled, true);
	assert.equal(loaded.config.separator, "dot");
	assert.equal("fixedEditor" in loaded.config, false);
	removeLegacyFixedEditorConfig(path);
	const after = JSON.parse(readFileSync(path, "utf8"));
	assert.deepEqual(after, { separator: "dot" });
	assert.equal(loadConfigWithDiagnostics(path).legacyFixedEditorEnabled, false);
});

test("corrupt config reports the file + error, uses defaults and refuses to save", (t) => {
	const path = tempConfig(t, "{ not json");
	const loaded = loadConfigWithDiagnostics(path);
	assert.ok(loaded.problem?.startsWith(path));
	assert.match(loaded.problem ?? "", /JSON/);
	assert.deepEqual(loaded.config, defaultConfig);
	assert.throws(() => saveUiFeaturesPatch({ editor: false }, path), /Refusing to save/);
	assert.equal(readFileSync(path, "utf8"), "{ not json");

	const arrayPath = tempConfig(t, "[]");
	assert.match(loadConfigWithDiagnostics(arrayPath).problem ?? "", /JSON object/);
});

test("missing config loads defaults without a problem; saves are atomic JSON", (t) => {
	const path = tempConfig(t);
	assert.deepEqual(loadConfigWithDiagnostics(path), {
		config: defaultConfig,
		legacyFixedEditorEnabled: false,
		hasLegacyFixedEditor: false,
	});
	const saved = saveAnimationsPatch({ footerPulse: true }, path);
	assert.equal(saved.animations.footerPulse, true);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { animations: { footerPulse: true } });
});

test("extension status placements are own-property lookups (no prototype keys)", (t) => {
	const config = mergeConfig(
		JSON.parse(
			'{"extensionStatuses":{"placements":{"__proto__":"left","constructor":"middle","real":"off"}}}',
		),
	);
	assert.equal(getExtensionStatusPlacement(config, "constructor"), "middle");
	assert.equal(getExtensionStatusPlacement(config, "__proto__"), "left");
	assert.equal(getExtensionStatusPlacement(config, "toString"), "right");
	assert.equal(getExtensionStatusPlacement(config, "hasOwnProperty"), "right");
	assert.equal(getExtensionStatusColorMode(config, "constructor"), "zentui");
	assert.equal(getExtensionStatusColorMode(defaultConfig, "__proto__"), "zentui");
	assert.equal(getExtensionStatusPlacement(defaultConfig, "valueOf"), "right");

	const path = tempConfig(t, "{}");
	const saved = saveExtensionStatusPlacement("__proto__", "off", path);
	assert.equal(getExtensionStatusPlacement(saved, "__proto__"), "off");
	assert.equal(getExtensionStatusPlacement(saved, "other"), "right");
});

test("save creates fresh nested parent directories, preserves symlinks/modes, and refuses unreadable targets", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "zentui-config-fs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const nested = join(dir, "new", "nested", "zentui.json");
	const savedNested = saveAnimationsPatch({ footerPulse: true }, nested);
	assert.equal(savedNested.animations.footerPulse, true);
	assert.equal(loadConfig(nested).animations.footerPulse, true);

	const realFile = join(dir, "real.json");
	writeFileSync(realFile, "{}\n", "utf8");
	if (process.platform !== "win32") chmodSync(realFile, 0o600);
	const link = join(dir, "link.json");
	symlinkSync(realFile, link);
	saveSeparatorPatch("dot", link);
	assert.equal(lstatSync(link).isSymbolicLink(), true);
	assert.equal(loadConfig(link).separator, "dot");
	if (process.platform !== "win32") assert.equal(statSync(realFile).mode & 0o777, 0o600);

	const dangling = join(dir, "dangling.json");
	symlinkSync(join(dir, "missing.json"), dangling);
	assert.ok(loadConfigWithDiagnostics(dangling).problem);
	assert.throws(() => saveSeparatorPatch("pipe", dangling), /Refusing to save/);

	const subDir = join(dir, "config-dir");
	mkdirSync(subDir);
	assert.ok(loadConfigWithDiagnostics(subDir).problem);
	assert.throws(() => saveSeparatorPatch("pipe", subDir), /Refusing to save/);

	const huge = join(dir, "huge.json");
	writeFileSync(huge, `{"pad":"${"x".repeat(DEFAULT_MAX_CONFIG_BYTES + 32)}"}`, "utf8");
	assert.ok(loadConfigWithDiagnostics(huge).problem);
	assert.throws(() => saveSeparatorPatch("pipe", huge), /Refusing to save/);
});

test("getConfigPath resolves lazily when PI_CODING_AGENT_DIR changes after import", (t) => {
	const root = mkdtempSync(join(tmpdir(), "zentui-agent-dir-"));
	const savedEnv = process.env.PI_CODING_AGENT_DIR;
	t.after(() => {
		if (savedEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedEnv;
		rmSync(root, { recursive: true, force: true });
	});

	const dirA = join(root, "profile-a");
	const dirB = join(root, "nested", "profile-b");
	mkdirSync(dirA, { recursive: true });

	process.env.PI_CODING_AGENT_DIR = dirA;
	assert.equal(getConfigPath(), join(dirA, "sakura-cyberdeck-zentui.json"));
	saveAnimationsPatch({ footerPulse: true });
	assert.equal(loadConfig().animations.footerPulse, true);
	assert.equal(existsSync(join(dirA, "sakura-cyberdeck-zentui.json")), true);

	process.env.PI_CODING_AGENT_DIR = dirB;
	assert.equal(getConfigPath(), join(dirB, "sakura-cyberdeck-zentui.json"));
	assert.deepEqual(loadConfig(), defaultConfig);
	saveSeparatorPatch("dot");
	assert.equal(loadConfig().separator, "dot");
	assert.equal(existsSync(join(dirB, "sakura-cyberdeck-zentui.json")), true);

	process.env.PI_CODING_AGENT_DIR = dirA;
	assert.equal(loadConfig().animations.footerPulse, true);
	assert.equal(loadConfig().separator, defaultConfig.separator);
});

test("savePathDisplayPatch validates mode, clamps depth, and ignores invalid values", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "zentui-path-display-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "zentui.json");

	const valid = savePathDisplayPatch({ mode: "full", depth: 3 }, path);
	assert.deepEqual(valid.pathDisplay, { mode: "full", depth: 3 });
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { pathDisplay: { mode: "full", depth: 3 } });

	assert.equal(savePathDisplayPatch({ depth: 99 }, path).pathDisplay.depth, 5);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).pathDisplay.depth, 5);
	assert.equal(savePathDisplayPatch({ depth: -4 }, path).pathDisplay.depth, 0);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).pathDisplay.depth, 0);
	assert.equal(savePathDisplayPatch({ depth: 2.9 }, path).pathDisplay.depth, 2);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).pathDisplay.depth, 2);

	const ignored = savePathDisplayPatch(
		{ mode: "relative" as never, depth: Number.NaN },
		path,
	);
	assert.deepEqual(ignored.pathDisplay, { mode: "full", depth: 2 });
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { pathDisplay: { mode: "full", depth: 2 } });

	const ignoredInf = savePathDisplayPatch(
		{ depth: Number.POSITIVE_INFINITY },
		path,
	);
	assert.equal(ignoredInf.pathDisplay.depth, 2);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).pathDisplay.depth, 2);

	const ignoredStr = savePathDisplayPatch({ depth: "3" as never }, path);
	assert.equal(ignoredStr.pathDisplay.depth, 2);

	const mixed = savePathDisplayPatch({ mode: "basename", depth: Number.NaN }, path);
	assert.deepEqual(mixed.pathDisplay, { mode: "basename", depth: 2 });
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { pathDisplay: { mode: "basename", depth: 2 } });

	const freshPath = join(dir, "fresh.json");
	savePathDisplayPatch({ mode: "bogus" as never, depth: Number.NaN }, freshPath);
	assert.equal(existsSync(freshPath), false);

	const corruptPath = join(dir, "corrupt.json");
	writeFileSync(corruptPath, "{ broken", "utf8");
	assert.throws(
		() => savePathDisplayPatch({ mode: "bogus" as never, depth: Number.NaN }, corruptPath),
		/Refusing to save/,
	);
});

test("saveExtensionStatusPlacement and saveExtensionStatusColorMode reject invalid keys and values", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "zentui-ext-status-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "zentui.json");

	saveExtensionStatusPlacement("my-ext", "left", path);
	saveExtensionStatusColorMode("my-ext", "original", path);

	for (const badKey of ["", "   ", "\t\n"]) {
		saveExtensionStatusPlacement(badKey, "middle", path);
		saveExtensionStatusColorMode(badKey, "zentui", path);
	}
	saveExtensionStatusPlacement("other-ext", "top" as never, path);
	saveExtensionStatusColorMode("other-ext", "rainbow" as never, path);

	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		extensionStatuses: {
			placements: { "my-ext": "left" },
			colorModes: { "my-ext": "original" },
		},
	});

	const corruptPath = join(dir, "corrupt.json");
	writeFileSync(corruptPath, "{ broken", "utf8");
	assert.throws(() => saveExtensionStatusPlacement("", "top" as never, corruptPath), /Refusing to save/);
	assert.throws(() => saveExtensionStatusColorMode("   ", "rainbow" as never, corruptPath), /Refusing to save/);
});

test("oversized refresh intervals do not overflow Node timers and malformed hash lengths fall back", () => {
	const config = mergeConfig({
		projectRefreshIntervalMs: Number.MAX_SAFE_INTEGER,
		gitCommit: { hashLength: { toString: "invalid" } },
	});
	assert.equal(config.projectRefreshIntervalMs, 2_147_483_647);
	assert.equal(config.gitCommit.hashLength, defaultConfig.gitCommit.hashLength);
	assert.equal(mergeConfig({ projectRefreshIntervalMs: 0 }).projectRefreshIntervalMs, 0);
});
