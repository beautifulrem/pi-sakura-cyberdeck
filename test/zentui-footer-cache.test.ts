import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getColorMode, setColorMode } from "../extensions/shared/color";
import { mergeConfig, type PolishedTuiConfig } from "../extensions/zentui/config";
import { composeFooterContent, footerWantsPulse, installFooter } from "../extensions/zentui/footer";
import { invalidateSessionCaches } from "../extensions/zentui/format";
import { emptyGitStatus } from "../extensions/zentui/git";
import type { LiveContextOverride } from "../extensions/zentui/live-context";
import { createInitialState } from "../extensions/zentui/state";

type MountedFooter = {
	render(width: number): string[];
	invalidate(): void;
	dispose(): void;
};

function createFooterHarness(initialConfig: PolishedTuiConfig, t: { after: (fn: () => void) => void }) {
	invalidateSessionCaches();
	const cwd = mkdtempSync(join(tmpdir(), "zentui-footer-cache-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));

	let config = initialConfig;
	const state = createInitialState(emptyGitStatus());
	state.branch = "main";
	let liveBranch: string | null | undefined = "main";
	let liveContext: LiveContextOverride | undefined;
	let agentWorking = false;
	let leafId = "leaf-1";
	let contextUsageCalls = 0;
	let contextPercent = 25;
	let themeAccentTag = "accentA";
	const extensionStatuses = new Map<string, string>();
	let syncAnimation: (() => void) | undefined;
	let footer!: MountedFooter;

	const theme = {
		fg(color: string, text: string) {
			return color === "accent" ? `<${themeAccentTag}>${text}</${themeAccentTag}>` : `<${color}>${text}</${color}>`;
		},
		bold: (text: string) => text,
	};

	const ctx = {
		cwd,
		model: { provider: "openai", id: "gpt-5", contextWindow: 200_000 },
		getContextUsage() {
			contextUsageCalls += 1;
			return { tokens: (contextPercent / 100) * 200_000, contextWindow: 200_000, percent: contextPercent };
		},
		sessionManager: {
			getEntries: () => [],
			getLeafId: () => leafId,
			getSessionId: () => "sess-1",
		},
		ui: {
			setFooter(factory: (...args: unknown[]) => MountedFooter) {
				footer = factory(
					{ requestRender() {} },
					theme,
					{
						getGitBranch: () => liveBranch,
						getExtensionStatuses: () => extensionStatuses,
						onBranchChange: () => () => {},
					},
				);
			},
		},
	};

	installFooter(ctx as never, state, () => config, {
		setRequestRender() {},
		scheduleProjectRefresh() {},
		getLiveContext: () => liveContext,
		isAgentWorking: () => agentWorking,
		setAnimationSync(fn) {
			syncAnimation = fn;
		},
	});
	t.after(() => footer.dispose());

	return {
		footer,
		state,
		extensionStatuses,
		setConfig: (next: PolishedTuiConfig) => {
			config = next;
		},
		getConfig: () => config,
		setLiveBranch: (next: string | null | undefined) => {
			liveBranch = next;
		},
		setLiveContext: (next: LiveContextOverride | undefined) => {
			liveContext = next;
		},
		setAgentWorking: (next: boolean) => {
			agentWorking = next;
			syncAnimation?.();
		},
		setLeafId: (next: string) => {
			leafId = next;
		},
		setContextPercent: (next: number) => {
			contextPercent = next;
		},
		setThemeAccentTag: (next: string) => {
			themeAccentTag = next;
		},
		getContextUsageCalls: () => contextUsageCalls,
		setCwd: (next: string) => {
			ctx.cwd = next;
		},
	};
}

test("footer static frame cache preserves exact array reference identity and invalidates on every input mutation", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const h = createFooterHarness(
		mergeConfig({
			colorSources: { starship: "theme" },
			colors: { tokens: "accent" },
			contextStyle: "text",
		}),
		t,
	);

	// 1. Identity hit on unchanged state
	const first = h.footer.render(100);
	assert.equal(h.footer.render(100), first, "unchanged render returns identical array reference");

	// 2. invalidate() busts cache
	h.footer.invalidate();
	const afterInvalidate = h.footer.render(100);
	assert.notEqual(afterInvalidate, first, "invalidate() must bust cached array");
	assert.equal(h.footer.render(100), afterInvalidate);

	// 3. Width change busts cache
	const wider = h.footer.render(120);
	assert.notEqual(wider, afterInvalidate);
	assert.equal(h.footer.render(120), wider);

	// 4. Color mode change busts cache
	setColorMode("256color");
	const mode256 = h.footer.render(120);
	assert.notEqual(mode256, wider);
	setColorMode("truecolor");
	const backTrue = h.footer.render(120);

	// 5. Theme output change busts cache even without invalidate() (Pi Proxy / mutable mock)
	h.setThemeAccentTag("accentB");
	const themeChanged = h.footer.render(120);
	assert.notEqual(themeChanged, backTrue);
	assert.ok(themeChanged[0]!.includes("<accentB>"), themeChanged[0]);

	// 6. In-place FooterState mutation busts cache
	h.state.modified = 2;
	const modified = h.footer.render(120);
	assert.notEqual(modified, themeChanged);
	assert.equal(h.footer.render(120), modified);

	// 7. Live branch change busts cache
	h.setLiveBranch("feat/cache");
	const branched = h.footer.render(120);
	assert.notEqual(branched, modified);
	assert.ok(stripVTControlCharacters(branched[0]!).includes("feat/cache"));

	// 8. Live context streaming update busts cache
	h.setLiveContext({ tokens: 100_000 });
	const live = h.footer.render(120);
	assert.notEqual(live, branched);
	assert.ok(stripVTControlCharacters(live[0]!).includes("50%/200k"));

	// 9. Session leaf change busts cache
	h.setLiveContext(undefined);
	h.setContextPercent(40);
	h.setLeafId("leaf-2");
	const newLeaf = h.footer.render(120);
	assert.notEqual(newLeaf, live);
	assert.ok(stripVTControlCharacters(newLeaf[0]!).includes("40%/200k"));

	// 10. In-place extensionStatuses Map mutation busts cache
	h.extensionStatuses.set("ext-a", "READY");
	const withExt = h.footer.render(120);
	assert.notEqual(withExt, newLeaf);
	assert.ok(stripVTControlCharacters(withExt[0]!).includes("READY"));
	assert.equal(h.footer.render(120), withExt, "unchanged extension status map hits cache");

	h.extensionStatuses.delete("ext-a");
	const withoutExt = h.footer.render(120);
	assert.notEqual(withoutExt, withExt);
	assert.ok(!stripVTControlCharacters(withoutExt[0]!).includes("READY"));

	// 11. Config change (both new config and in-place mutation) busts cache
	const nextCfg = mergeConfig({ contextStyle: "text", separator: "pipe" });
	h.setConfig(nextCfg);
	const pipeCfg = h.footer.render(120);
	assert.notEqual(pipeCfg, withoutExt);
	nextCfg.separator = "dot";
	const dotCfg = h.footer.render(120);
	assert.notEqual(dotCfg, pipeCfg);
});

test("footer static cache bypasses while pulse timer is active and resumes caching when settled", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const h = createFooterHarness(
		mergeConfig({ animations: { footerPulse: true }, footerFormat: "$cwd $tokens" }),
		t,
	);
	const idle1 = h.footer.render(80);
	assert.equal(h.footer.render(80), idle1);

	h.setAgentWorking(true);
	const pulsing1 = h.footer.render(80);
	const pulsing2 = h.footer.render(80);
	assert.notEqual(pulsing1, idle1);
	assert.notEqual(pulsing2, pulsing1, "pulsing frames never reuse static cache");

	h.setAgentWorking(false);
	const settled1 = h.footer.render(80);
	const settled2 = h.footer.render(80);
	assert.equal(settled2, settled1, "settled static frame caches again with === identity");
});

test("footer handles non-finite, zero, and negative widths safely without throwing", (t) => {
	const h = createFooterHarness(mergeConfig({}), t);
	const zero = h.footer.render(0);
	assert.deepEqual(zero, [""]);
	assert.equal(h.footer.render(0), zero);
	for (const width of [-5, -0, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
		assert.deepEqual(h.footer.render(width), [""], `width=${String(width)}`);
	}
});

test("footerWantsPulse excludes text-only $context and malformed variables, and handles deep nesting", () => {
	assert.equal(
		footerWantsPulse(
			mergeConfig({
				animations: { footerPulse: true },
				contextStyle: "text",
				footerFormat: "$context",
			}),
		),
		false,
	);
	assert.equal(
		footerWantsPulse(
			mergeConfig({
				animations: { footerPulse: true },
				contextStyle: "gauge",
				footerFormat: "$context",
			}),
		),
		true,
	);
	assert.equal(
		footerWantsPulse(
			mergeConfig({
				animations: { footerPulse: true },
				contextStyle: "text+gauge",
				footerFormat: "$context",
			}),
		),
		true,
	);
	assert.equal(
		footerWantsPulse(
			mergeConfig({
				animations: { footerPulse: true },
				footerFormat: "${cwd $toString $constructor",
			}),
		),
		false,
	);
	assert.equal(
		footerWantsPulse(
			mergeConfig({
				animations: { footerPulse: true },
				footerFormat: `${"(".repeat(15_000)}$cwd`,
			}),
		),
		true,
	);
});

test("footer skips unused context usage lookup when footerFormat only shows $tokens", (t) => {
	const h = createFooterHarness(mergeConfig({ footerFormat: "$tokens" }), t);
	const line = stripVTControlCharacters(h.footer.render(80)[0]!).trim();
	assert.equal(line, "↑0 ↓0");
	assert.equal(h.getContextUsageCalls(), 0, "getContextUsage must not be called when $context is hidden");
});

test("footer synthetic theme fallback invalidates on success, syntaxKeyword, syntaxFunction, dim, italic, and underline mutations", (t) => {
	const savedMode = getColorMode();
	t.after(() => setColorMode(savedMode));
	setColorMode("truecolor");

	const cwd = mkdtempSync(join(tmpdir(), "zentui-footer-syn-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));

	const fgTags: Record<string, string> = {
		success: "suc1",
		syntaxKeyword: "kw1",
		syntaxFunction: "fn1",
		dim: "dim1",
	};
	let italicTag = "it1";
	let underlineTag = "ul1";
	const mockTheme = {
		fg: (color: string, text: string) => `<${fgTags[color] ?? color}>${text}</>`,
		bold: (text: string) => text,
		italic: (text: string) => `<${italicTag}>${text}</>`,
		underline: (text: string) => `<${underlineTag}>${text}</>`,
	};
	const state = createInitialState(emptyGitStatus());
	state.branch = "main";
	state.metrics = { added: 3, deleted: 0 };
	let config = mergeConfig({
		colorSources: { starship: "theme" },
		footerFormat: "$tokens",
		colors: { tokens: "italic underline success" },
	});
	let footer!: MountedFooter;
	const ctx = {
		cwd,
		model: { provider: "openai", id: "gpt-5", contextWindow: 200_000 },
		getContextUsage: () => undefined,
		sessionManager: { getEntries: () => [], getLeafId: () => "l1", getSessionId: () => "s1" },
		ui: {
			setFooter(factory: (...args: unknown[]) => MountedFooter) {
				footer = factory(
					{ requestRender() {} },
					mockTheme,
					{
						getGitBranch: () => "main",
						getExtensionStatuses: () => new Map<string, string>(),
						onBranchChange: () => () => {},
					},
				);
			},
		},
	};
	installFooter(ctx as never, state, () => config, {
		setRequestRender() {},
		scheduleProjectRefresh() {},
		isAgentWorking: () => false,
		setAnimationSync() {},
	});
	t.after(() => footer.dispose());

	const r1 = footer.render(80);
	assert.equal(footer.render(80), r1);
	assert.ok(r1[0]!.includes("<suc1>") && r1[0]!.includes("<it1>") && r1[0]!.includes("<ul1>"));

	fgTags.success = "suc2";
	const r2 = footer.render(80);
	assert.notEqual(r2, r1);
	assert.ok(r2[0]!.includes("<suc2>"));

	italicTag = "it2";
	const r3 = footer.render(80);
	assert.notEqual(r3, r2);
	assert.ok(r3[0]!.includes("<it2>"));

	underlineTag = "ul2";
	const r4 = footer.render(80);
	assert.notEqual(r4, r3);
	assert.ok(r4[0]!.includes("<ul2>"));

	for (const [token, nextTag] of [
		["syntaxKeyword", "kw2"],
		["syntaxFunction", "fn2"],
		["dim", "dim2"],
	] as const) {
		config = mergeConfig({
			colorSources: { starship: "theme" },
			footerFormat: "$tokens",
			colors: { tokens: token },
		});
		const before = footer.render(80);
		assert.equal(footer.render(80), before);
		fgTags[token] = nextTag;
		const after = footer.render(80);
		assert.notEqual(after, before, `${token} mutation must invalidate footer cache`);
		assert.ok(after[0]!.includes(`<${nextTag}>`), after[0]);
	}
});

test("composeFooterContent returns empty string cleanly on non-finite, zero, and negative innerWidth", () => {
	for (const width of [
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		Number.NaN,
		0,
		-0,
		-10,
		0.5,
	]) {
		assert.equal(
			composeFooterContent("left", "right", ["extL"], ["extM"], ["extR"], " | ", width),
			"",
			`innerWidth=${String(width)}`,
		);
	}
	assert.equal(
		composeFooterContent("left", "right", [], [], [], " | ", 12.9),
		"left   right",
	);
});

test("footer extStatusCache invalidates immediately when colorMode switches between truecolor and none", (t) => {
	const prevMode = getColorMode();
	setColorMode("truecolor");
	t.after(() => setColorMode(prevMode));

	const cwd = mkdtempSync(join(tmpdir(), "zentui-footer-ext-color-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const statuses = new Map<string, string>([["ext", "\x1b[32mLIVE\x1b[0m"]]);
	const config = mergeConfig({
		footerFormat: "$cwd",
		extensionStatuses: {
			placements: { ext: "right" },
			colorModes: { ext: "original" },
		},
	});
	const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
	let footer!: MountedFooter;
	const ctx = {
		cwd,
		model: { provider: "openai", id: "gpt-5", contextWindow: 200_000 },
		getContextUsage: () => undefined,
		sessionManager: { getEntries: () => [], getLeafId: () => "l1", getSessionId: () => "s1" },
		ui: {
			theme,
			setFooter(factory: (...args: unknown[]) => MountedFooter) {
				footer = factory(
					{ requestRender() {} },
					theme,
					{
						getGitBranch: () => undefined,
						getExtensionStatuses: () => statuses,
						onBranchChange: () => () => {},
					},
				);
			},
		},
	};
	installFooter(ctx as never, createInitialState(emptyGitStatus()), () => config, {
		setRequestRender() {},
		scheduleProjectRefresh() {},
		isAgentWorking: () => false,
		setAnimationSync() {},
	});
	t.after(() => footer.dispose());

	const colored = footer.render(80);
	assert.ok(colored[0]!.includes("\x1b[32mLIVE\x1b[0m"), colored[0]);

	setColorMode("none");
	const plain = footer.render(80);
	assert.notEqual(plain, colored);
	assert.equal(plain[0]!.includes("\x1b["), false, `NO_COLOR must strip SGR: ${JSON.stringify(plain[0])}`);
	assert.ok(plain[0]!.includes("LIVE"));

	setColorMode("truecolor");
	const restored = footer.render(80);
	assert.ok(restored[0]!.includes("\x1b[32mLIVE\x1b[0m"), restored[0]);
});


test("a disposed footer ignores late branch and animation callbacks even if unsubscribe throws", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let onChange!: () => void;
	let sync!: () => void;
	let footer!: MountedFooter;
	let disposed = 0;
	let renders = 0;
	const ctx = {
		ui: {
			setFooter(factory: (...args: unknown[]) => MountedFooter) {
				footer = factory({ requestRender: () => renders++ }, {}, {
					onBranchChange(fn: () => void) {
						onChange = fn;
						return () => { throw new Error("host disposed"); };
					},
				});
			},
		},
	};
	const config = mergeConfig({ footerFormat: "$cwd", animations: { footerPulse: true } });
	installFooter(ctx as never, createInitialState(emptyGitStatus()), () => config, {
		setRequestRender() {},
		scheduleProjectRefresh() { assert.fail("late probe"); },
		isAgentWorking: () => true,
		setAnimationSync(fn) { if (fn) sync = fn; },
		onDisposed() { disposed++; },
	});
	footer.dispose();
	footer.dispose();
	onChange();
	sync();
	t.mock.timers.tick(1000);
	assert.equal(disposed, 1);
	assert.equal(renders, 0);
});
