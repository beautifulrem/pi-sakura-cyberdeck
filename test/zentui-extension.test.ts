import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_CONFIG_BYTES } from "../extensions/shared/config-file";

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = mkdtempSync(join(tmpdir(), "zentui-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const configFile = join(agentDir, "sakura-cyberdeck-zentui.json");
after(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => unknown;

async function setup(getSettings?: () => unknown) {
	const { default: zentui } = await import("../extensions/zentui/index");
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand() {},
		getThinkingLevel: () => "off",
		...(getSettings ? { getSettings } : {}),
	};
	zentui(pi as never);
	const emit = async (event: string, payload: unknown, ctx: unknown) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return { emit };
}

function makeCtx(t: { after: (fn: () => void) => void }) {
	const cwd = mkdtempSync(join(tmpdir(), "zentui-cwd-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const notices: string[] = [];
	let footerFactory: ((...args: unknown[]) => { render(width: number): string[]; dispose?(): void }) | undefined;
	let footer: { render(width: number): string[]; dispose?(): void } | undefined;
	let editorFactory: EditorFactory | undefined;
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, getColorMode: () => "256color" };
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd,
		model: { provider: "openai", id: "gpt-5", contextWindow: 1000 },
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
		sessionManager: {
			getEntries: () => [],
			getLeafId: () => "leaf",
			getSessionId: () => "s",
		},
		ui: {
			theme,
			notify: (message: string) => notices.push(message),
			setFooter(factory: typeof footerFactory) {
				footer?.dispose?.();
				footerFactory = factory;
				footer = factory?.(
					{ requestRender() {} },
					theme,
					{
						getGitBranch: () => "main\x1b]0;x\x07",
						getExtensionStatuses: () => new Map([["constructor", "status!"]]),
						onBranchChange: () => () => {},
					},
				);
			},
			setEditorComponent(factory: EditorFactory | undefined) {
				editorFactory = factory;
			},
			getEditorComponent: () => editorFactory,
		},
	};
	return { ctx, notices, footer: () => footer, footerFactory: () => footerFactory, editor: () => editorFactory };
}

test("session lifecycle: config diagnostics, footer render, idempotent shutdown", async (t) => {
	writeFileSync(configFile, "{ broken");
	const { emit } = await setup();
	const first = makeCtx(t);
	await emit("session_start", {}, first.ctx);
	assert.equal(first.notices.length, 1);
	assert.match(first.notices[0] ?? "", /config is invalid/);
	assert.ok(first.notices[0]?.includes(configFile));
	const line = first.footer()?.render(120)[0] ?? "";
	assert.match(line, /main/);
	assert.doesNotMatch(line, /\x07|\]0;/, "branch from Pi is sanitized");
	assert.match(line, /status!/, "status key `constructor` renders instead of crashing");
	assert.ok(first.editor(), "editor installed");

	await emit("session_shutdown", {}, first.ctx);
	assert.equal(first.footerFactory(), undefined);
	await emit("session_shutdown", {}, first.ctx);

	// Legacy fixed-editor config: one notice, then the dead key is migrated away.
	writeFileSync(configFile, JSON.stringify({ fixedEditor: { enabled: true }, separator: "dot" }));
	const second = makeCtx(t);
	await emit("session_start", {}, second.ctx);
	assert.equal(second.notices.length, 1);
	assert.match(second.notices[0] ?? "", /tuiMode/);
	assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { separator: "dot" });
	await emit("session_shutdown", {}, second.ctx);

	const third = makeCtx(t);
	await emit("session_start", {}, third.ctx);
	assert.deepEqual(third.notices, []);
	await emit("session_shutdown", {}, third.ctx);
});

test("later editors keep their behavior inside Zentui after startup and surface events", async (t) => {
	writeFileSync(configFile, "{}");
	const { emit } = await setup();
	const session = makeCtx(t);
	t.after(() => emit("session_shutdown", {}, session.ctx));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await emit("session_start", {}, session.ctx);
	assert.ok(session.editor(), "Zentui installs first");
	t.mock.timers.tick(0); // The old single-tick check has already run.
	t.mock.timers.tick(2000); // Startup may take longer than any fixed settle window.
	let text = "foreign editor body";
	const base = {
		borderColor: (value: string) => value,
		render(width: number) {
			const rule = this.borderColor("─".repeat(width));
			return [rule, text, rule, "@README completion"];
		},
		isShowingAutocomplete: () => true,
		invalidate() {},
		handleInput(data: string) { text += data; },
		getText: () => text,
		setText(value: string) { text = value; },
	};
	const foreign: EditorFactory = () => base;
	session.ctx.ui.setEditorComponent(foreign);
	await emit("resources_discover", { reason: "startup" }, session.ctx);
	const wrapped = session.editor();
	assert.ok(wrapped);
	assert.notEqual(wrapped, foreign, "wrap the later extension after all session_start handlers");
	const editor = wrapped({} as never, {} as never, {} as never);
	const lines = editor.render(60).map(stripVTControlCharacters);
	assert.ok(lines.some((line) => line.includes("│") && line.includes("foreign editor body")));
	assert.equal(lines.filter((line) => /gpt-5\s+OpenAI/.test(line)).length, 1, "model line restored once");
	assert.equal(lines.at(-1), "@README completion", "autocomplete stays below the frame");
	editor.handleInput?.("!");
	assert.equal(editor.getText(), "foreign editor body!", "input still reaches the foreign editor");
	await emit("model_select", {}, session.ctx);
	assert.equal(session.editor(), wrapped, "no wrapper nesting on repeated checks");

	session.ctx.ui.setEditorComponent(foreign);
	await emit("thinking_level_select", {}, session.ctx);
	assert.notEqual(session.editor(), foreign, "mid-session overrides heal on surface events");
	session.ctx.ui.setEditorComponent(undefined);
	await emit("model_select", {}, session.ctx);
	assert.ok(session.editor(), "a reset to the stock editor heals too");

	// Session replacement cancels old deferred checks and wraps the new base.
	await emit("session_shutdown", {}, session.ctx);
	session.ctx.ui.setEditorComponent(foreign);
	await emit("model_select", {}, session.ctx);
	await emit("resources_discover", {}, session.ctx);
	t.mock.timers.tick(2000);
	assert.equal(session.editor(), foreign, "shutdown cannot reclaim the editor");
	await emit("session_start", {}, session.ctx);
	await emit("resources_discover", { reason: "reload" }, session.ctx);
	assert.notEqual(session.editor(), foreign);
	await emit("session_shutdown", {}, session.ctx);
	assert.equal(session.editor(), foreign, "shutdown restores the foreign factory");
});

test("editor reconciliation respects the disabled feature", async (t) => {
	writeFileSync(configFile, JSON.stringify({ features: { editor: false } }));
	const { emit } = await setup();
	const session = makeCtx(t);
	t.after(() => {
		writeFileSync(configFile, "{}");
		return emit("session_shutdown", {}, session.ctx);
	});
	await emit("session_start", {}, session.ctx);
	const foreign: EditorFactory = () => ({}) as never;
	session.ctx.ui.setEditorComponent(foreign);
	await emit("resources_discover", {}, session.ctx);
	await emit("model_select", {}, session.ctx);
	assert.equal(session.editor(), foreign);
});

test("legacy editor notice recognizes Pi's omitted fullscreen default", async (t) => {
	writeFileSync(configFile, JSON.stringify({ fixedEditor: { enabled: true } }));
	const { emit } = await setup(() => ({}));
	const session = makeCtx(t);
	try {
		await emit("session_start", {}, session.ctx);
		assert.equal(session.notices.length, 1);
		assert.match(session.notices[0]!, /already|already using|now controls/i);
		assert.doesNotMatch(session.notices[0]!, /set .*tuiMode|enable .*fullscreen/i);
	} finally {
		await emit("session_shutdown", {}, session.ctx);
		writeFileSync(configFile, "{}");
	}
});

test("Zentui warns once when removing fixedEditor would exceed the config size limit", async (t) => {
	const original = JSON.stringify({
		fixedEditor: { enabled: false },
		features: { editor: false },
		future: Array(DEFAULT_MAX_CONFIG_BYTES / 4).fill(0),
	});
	writeFileSync(configFile, original);
	const { emit } = await setup();
	const session = makeCtx(t);
	t.after(() => {
		writeFileSync(configFile, "{}");
		return emit("session_shutdown", {}, session.ctx);
	});

	await emit("session_start", {}, session.ctx);
	assert.equal(session.editor(), undefined, "the saved settings still apply");
	assert.equal(readFileSync(configFile, "utf8"), original);
	assert.ok(session.notices[0]?.includes(configFile));
	assert.match(session.notices[0]!, /exceeds.*fixedEditor.*manually/);
	await emit("session_start", {}, session.ctx);
	assert.equal(session.notices.length, 1);
});

test("non-TUI modes install nothing", async (t) => {
	const { emit } = await setup();
	const rpc = makeCtx(t);
	(rpc.ctx as { mode: string }).mode = "rpc";
	await emit("session_start", {}, rpc.ctx);
	assert.equal(rpc.footerFactory(), undefined);
	assert.equal(rpc.editor(), undefined);
	await emit("session_shutdown", {}, rpc.ctx);
});

test("pack-scoped editor factory symbols never collide with upstream pi-zentui symbols", async (t) => {
	writeFileSync(configFile, "{}");
	const { emit } = await setup();
	const session = makeCtx(t);
	t.after(() => emit("session_shutdown", {}, session.ctx));

	const upstreamKey = Symbol.for("pi-zentui.editor-factory");
	const sakuraKey = Symbol.for("pi-sakura-cyberdeck.zentui.editor-factory");
	const sakuraBaseKey = Symbol.for("pi-sakura-cyberdeck.zentui.editor-base-factory");

	const upstreamFactory = (() => ({
		borderColor: (s: string) => s,
		render: (w: number) => ["─".repeat(w), "upstream", "─".repeat(w)],
		invalidate() {},
		handleInput() {},
		getText: () => "upstream",
		setText() {},
	})) as unknown as EditorFactory & Record<symbol, unknown>;
	upstreamFactory[upstreamKey] = true;
	session.ctx.ui.setEditorComponent(upstreamFactory);

	await emit("session_start", {}, session.ctx);
	const installed = session.editor() as (EditorFactory & Record<symbol, unknown>) | undefined;
	assert.ok(installed);
	assert.equal(installed[sakuraKey], true);
	assert.equal(installed[upstreamKey], undefined);
	assert.equal(installed[sakuraBaseKey], upstreamFactory, "upstream factory is wrapped rather than treated as ours");
});

test("installPrototypePatches is fail-soft and transactional with zero partial leaks on missing prototype methods", async (t) => {
	const {
		ModelSelectorComponent,
		SettingsSelectorComponent,
		ToolExecutionComponent,
		UserMessageComponent,
	} = await import("@earendil-works/pi-coding-agent");

	const origUserRender = UserMessageComponent.prototype.render;
	const origToolRender = ToolExecutionComponent.prototype.render;
	const origToolMouse = ToolExecutionComponent.prototype.handleMouse;
	const origModelRender = ModelSelectorComponent.prototype.render;
	const origSettingsRender = SettingsSelectorComponent.prototype.render;

	const restoreAll = () => {
		UserMessageComponent.prototype.render = origUserRender;
		ToolExecutionComponent.prototype.render = origToolRender;
		ToolExecutionComponent.prototype.handleMouse = origToolMouse;
		ModelSelectorComponent.prototype.render = origModelRender;
		SettingsSelectorComponent.prototype.render = origSettingsRender;
	};
	t.after(restoreAll);

	writeFileSync(configFile, "{}");
	const { emit } = await setup();
	const session = makeCtx(t);
	let thinkingLabel: string | undefined = "initial";
	(session.ctx.ui as unknown as { setHiddenThinkingLabel?: (label?: string) => void }).setHiddenThinkingLabel = (
		label?: string,
	) => {
		thinkingLabel = label;
	};
	t.after(() => emit("session_shutdown", {}, session.ctx));

	// Break 2nd patch in ToolExecutionComponent (handleMouse) and 2nd selector (SettingsSelectorComponent.render)
	// while keeping UserMessageComponent.prototype.render healthy.
	(ToolExecutionComponent.prototype as unknown as { handleMouse?: unknown }).handleMouse = undefined;
	(SettingsSelectorComponent.prototype as unknown as { render?: unknown }).render = undefined;

	await emit("session_start", {}, session.ctx);
	assert.ok(session.footerFactory(), "footer still installs when prototype patches fail");
	assert.ok(session.editor(), "editor still installs when prototype patches fail");
	assert.equal(
		ToolExecutionComponent.prototype.render,
		origToolRender,
		"ToolExecutionComponent.render rolls back cleanly when handleMouse patch fails",
	);
	assert.equal(
		ModelSelectorComponent.prototype.render,
		origModelRender,
		"ModelSelectorComponent.render rolls back cleanly when SettingsSelectorComponent patch fails",
	);
	assert.notEqual(
		UserMessageComponent.prototype.render,
		origUserRender,
		"healthy UserMessageComponent patch still installs",
	);
	assert.ok(typeof thinkingLabel === "string" && thinkingLabel.length > 0);

	await emit("session_shutdown", {}, session.ctx);
	assert.equal(UserMessageComponent.prototype.render, origUserRender, "shutdown restores surviving patch");
	assert.equal(thinkingLabel, undefined, "shutdown restores hidden thinking label");

	// Restore prototypes and verify clean re-enable on next session_start.
	restoreAll();
	await emit("session_start", {}, session.ctx);
	assert.notEqual(ToolExecutionComponent.prototype.render, origToolRender);
	assert.notEqual(ModelSelectorComponent.prototype.render, origModelRender);
	assert.notEqual(UserMessageComponent.prototype.render, origUserRender);
	await emit("session_shutdown", {}, session.ctx);
	assert.equal(ToolExecutionComponent.prototype.render, origToolRender);
	assert.equal(ModelSelectorComponent.prototype.render, origModelRender);
	assert.equal(UserMessageComponent.prototype.render, origUserRender);
});

test("live mid-session theme and colorMode swaps immediately repaint editor, footer, tool card, and user message", async (t) => {
	const { getColorMode, setColorMode } = await import("../extensions/shared/color");
	const { CustomMessageComponent, ToolExecutionComponent, UserMessageComponent } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const prevMode = getColorMode();
	t.after(() => setColorMode(prevMode));

	writeFileSync(
		configFile,
		JSON.stringify({
			colorSources: { editor: "theme", starship: "theme", userMessages: "theme" },
			footerFormat: "$tokens",
			colors: {
				tokens: "success",
				editorModel: "accent",
			},
		}),
	);
	const { emit } = await setup();
	const session = makeCtx(t);
	t.after(() => {
		writeFileSync(configFile, "{}");
		return emit("session_shutdown", {}, session.ctx);
	});

	const makeTheme = (tag: string, mode: "truecolor" | "256color" | "none") => ({
		fg: (role: string, text: string) => `<${tag}:${role}>${text}</>`,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		fgAnsi: new Map([[tag, tag]]),
		getColorMode: () => mode,
	});

	const themeA = makeTheme("A", "truecolor");
	const themeB = makeTheme("B", "256color");
	const themeNone = makeTheme("C", "none");
	(session.ctx.ui as { theme: unknown }).theme = themeA;

	// Use a wrapped editor so we don't need full Editor keybindings.
	const baseEditor = {
		borderColor: (s: string) => s,
		render: (w: number) => ["─".repeat(w), "hello", "─".repeat(w)],
		invalidate() {},
		handleInput() {},
		getText: () => "hello",
		setText() {},
	};
	session.ctx.ui.setEditorComponent((() => baseEditor) as never);

	await emit("session_start", {}, session.ctx);
	const editorInstance = session.editor()!({} as never, {} as never, {} as never);
	const footer = session.footer()!;

	const userMsg = Object.create(UserMessageComponent.prototype) as { render(w: number): string[] };
	const toolComp = Object.create(ToolExecutionComponent.prototype) as {
		toolName: string;
		isPartial: boolean;
		result: { isError?: boolean };
		render(w: number): string[];
	};
	toolComp.toolName = "bash";
	toolComp.isPartial = false;
	toolComp.result = { isError: false };

	const footerA = footer.render(80)[0]!;
	const editorA = editorInstance.render(60).join("\n");
	assert.ok(footerA.includes("<A:success>"), footerA);
	assert.ok(editorA.includes("<A:accent>"), editorA);
	assert.equal(getColorMode(), "truecolor");

	// Swap ctx.ui.theme mid-session WITHOUT calling session_start!
	(session.ctx.ui as { theme: unknown }).theme = themeB;
	const footerB = footer.render(80)[0]!;
	const editorB = editorInstance.render(60).join("\n");
	assert.ok(footerB.includes("<B:success>"), footerB);
	assert.ok(editorB.includes("<B:accent>"), editorB);
	assert.equal(getColorMode(), "256color", "syncColorMode tracks mid-session colorMode change");

	// Also verify UserMessageComponent & ToolExecutionComponent pick up themeB immediately.
	const userLines = UserMessageComponent.prototype.render.call(
		Object.assign(userMsg, { children: [{ render: () => ["hi"] }] }),
		40,
	);
	assert.ok(userLines.join("\n").includes("<B:accent>"), userLines.join("\n"));
	const toolLines = ToolExecutionComponent.prototype.render.call(
		Object.assign(toolComp, { children: [{ render: () => ["ok"] }] }),
		40,
	);
	assert.ok(toolLines.join("\n").includes("<B:success>"), toolLines.join("\n"));
	const customMsg = Object.create(CustomMessageComponent.prototype) as {
		message: { customType: string };
		children: Array<{ render: () => string[] }>;
	};
	customMsg.message = { customType: "lsp-diagnostics" };
	customMsg.children = [{ render: () => [""] }, { render: () => ["diag"] }];
	const customLines = CustomMessageComponent.prototype.render.call(customMsg, 40);
	const customJoined = customLines.join("\n");
	assert.ok(customJoined.replace(/\x1b\[[0-9;]*m/g, "").includes("◇ LSP DIAGNOSTICS"), customJoined);
	assert.ok(customJoined.includes("\x1b[38;5;153m┃ \x1b[39m"), customJoined);

	// Switching to a monochrome theme immediately switches colorMode to "none" and drops theme styling.
	(session.ctx.ui as { theme: unknown }).theme = themeNone;
	const footerNone = footer.render(80)[0]!;
	assert.equal(getColorMode(), "none");
	assert.equal(footerNone.includes("<C:"), false, footerNone);
});

test("installUi cleanly tears down footer, editor, prototypes, thinking label, and clock timer on restart with disabled features", async (t) => {
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const origUserRender = UserMessageComponent.prototype.render;

	writeFileSync(
		configFile,
		JSON.stringify({
			features: { statusLine: true, editor: true, messageStyle: true },
			footerSegments: { time: true },
		}),
	);
	const { emit } = await setup();
	const session = makeCtx(t);
	let thinkingLabel: string | undefined;
	let footerDisposed = 0;
	let footerRenders = 0;
	let setFooterUndefinedCalls = 0;
	const foreignEditor: EditorFactory = () =>
		({
			borderColor: (s: string) => s,
			render: (w: number) => ["─".repeat(w), "foreign", "─".repeat(w)],
			invalidate() {},
			handleInput() {},
			getText: () => "foreign",
			setText() {},
		}) as never;
	session.ctx.ui.setEditorComponent(foreignEditor);

	const origSetFooter = session.ctx.ui.setFooter.bind(session.ctx.ui);
	session.ctx.ui.setFooter = (factory) => {
		if (factory === undefined) {
			setFooterUndefinedCalls += 1;
			origSetFooter(undefined);
			return;
		}
		origSetFooter((tui, theme, data) => {
			const comp = factory(
				{ ...(tui as object), requestRender: () => { footerRenders += 1; } },
				theme,
				data,
			);
			const origDispose = comp.dispose?.bind(comp);
			comp.dispose = () => {
				footerDisposed += 1;
				origDispose?.();
			};
			return comp;
		});
	};
	(session.ctx.ui as unknown as { setHiddenThinkingLabel?: (label?: string) => void }).setHiddenThinkingLabel = (
		label?: string,
	) => {
		thinkingLabel = label;
	};

	t.after(() => {
		writeFileSync(configFile, "{}");
		return emit("session_shutdown", {}, session.ctx);
	});
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });

	await emit("session_start", {}, session.ctx);
	t.mock.timers.tick(0); // runs deferred startClockTimer()
	assert.notEqual(session.editor(), foreignEditor, "foreign editor wrapped");
	assert.notEqual(UserMessageComponent.prototype.render, origUserRender);
	assert.ok(thinkingLabel);

	// Rewrite config turning all 3 features OFF and start a second session WITHOUT prior session_shutdown.
	writeFileSync(
		configFile,
		JSON.stringify({
			features: { statusLine: false, editor: false, messageStyle: false },
		}),
	);
	await emit("session_start", {}, session.ctx);

	assert.equal(setFooterUndefinedCalls, 1, "prior footer explicitly uninstalled");
	assert.equal(footerDisposed, 1, "prior footer disposed");
	assert.equal(session.editor(), foreignEditor, "wrapped foreign editor restored");
	assert.equal(UserMessageComponent.prototype.render, origUserRender, "prototype patches restored");
	assert.equal(thinkingLabel, undefined, "hidden thinking label restored");

	const rendersAfterDisable = footerRenders;
	t.mock.timers.tick(180_000);
	assert.equal(footerRenders, rendersAfterDisable, "clock timer stopped after feature disable");

	// Re-enable in TUI, then transition directly to an RPC session without session_shutdown: prior TUI must tear down.
	writeFileSync(
		configFile,
		JSON.stringify({ features: { statusLine: true, editor: true, messageStyle: true } }),
	);
	await emit("session_start", {}, session.ctx);
	assert.notEqual(UserMessageComponent.prototype.render, origUserRender);
	const rpcSession = makeCtx(t);
	(rpcSession.ctx as { mode: string }).mode = "rpc";
	await emit("session_start", {}, rpcSession.ctx);
	assert.equal(UserMessageComponent.prototype.render, origUserRender, "TUI -> RPC tears down prototypes");
	assert.equal(session.editor(), foreignEditor, "TUI -> RPC restores wrapped foreign editor");
	assert.equal(thinkingLabel, undefined, "TUI -> RPC restores hidden thinking label");
	assert.equal(setFooterUndefinedCalls, 2, "TUI -> RPC uninstalls prior footer");
});

test("startClockTimer guards non-finite delay and stale session generations; agent_settled resets stuck pulse", async (t) => {
	writeFileSync(
		configFile,
		JSON.stringify({
			animations: { footerPulse: true },
			footerSegments: { sessionDuration: true, time: false },
		}),
	);
	const { emit } = await setup();
	const session = makeCtx(t);
	let renderCalls = 0;
	const origSetFooter = session.ctx.ui.setFooter.bind(session.ctx.ui);
	session.ctx.ui.setFooter = (factory) => {
		if (!factory) {
			origSetFooter(undefined);
			return;
		}
		origSetFooter((tui, theme, data) =>
			factory(
				{ ...(tui as object), requestRender: () => { renderCalls += 1; } },
				theme,
				data,
			),
		);
	};
	t.after(() => {
		writeFileSync(configFile, "{}");
		return emit("session_shutdown", {}, session.ctx);
	});
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_700_000_000_000 });

	await emit("session_start", {}, session.ctx);
	t.mock.timers.tick(0);

	// Start pulsing via agent_start, then open a prompt, then settle WITHOUT agent_end or ui_prompt_end.
	await emit("agent_start", {}, session.ctx);
	const beforePulse = renderCalls;
	t.mock.timers.tick(500);
	assert.ok(renderCalls > beforePulse, "pulse timer ticks while working");

	await emit("ui_prompt_start", {}, session.ctx);
	await emit("agent_settled", {}, session.ctx);
	// Clock timer ticks once per second for sessionDuration; verify pulse (4Hz) is stopped and
	// a subsequent agent_start immediately resumes pulsing (proving uiPromptActive was cleared).
	await emit("agent_start", {}, session.ctx);
	const beforeResume = renderCalls;
	t.mock.timers.tick(500);
	assert.ok(renderCalls - beforeResume >= 2, "agent_settled cleared uiPromptActive so next agent_start pulses");

	// Shut down and confirm stale clock/pulse timers do not call requestRender anymore.
	await emit("session_shutdown", {}, session.ctx);
	const afterShutdown = renderCalls;
	t.mock.timers.tick(10_000);
	assert.equal(renderCalls, afterShutdown, "no stale timer callbacks fire after shutdown");
});

test("inner prototype disposers isolate cleanup throws so tool-execution and selector-border never leak patches", async (t) => {
	const {
		ModelSelectorComponent,
		SettingsSelectorComponent,
		ToolExecutionComponent,
		UserMessageComponent,
	} = await import("@earendil-works/pi-coding-agent");
	const { ZENTUI_PROTOTYPE_PATCH_REGISTRY } = await import("../extensions/zentui/prototype-patch-registry");
	const { installToolExecutionStyle } = await import("../extensions/zentui/tool-execution");
	const { installSelectorBorderStyle } = await import("../extensions/zentui/selector-border");

	const origToolRender = ToolExecutionComponent.prototype.render;
	const origToolMouse = ToolExecutionComponent.prototype.handleMouse;
	const origModelRender = ModelSelectorComponent.prototype.render;
	const origSettingsRender = SettingsSelectorComponent.prototype.render;
	const origUserRender = UserMessageComponent.prototype.render;

	const restorePrototypes = () => {
		ToolExecutionComponent.prototype.render = origToolRender;
		ToolExecutionComponent.prototype.handleMouse = origToolMouse;
		ModelSelectorComponent.prototype.render = origModelRender;
		SettingsSelectorComponent.prototype.render = origSettingsRender;
		UserMessageComponent.prototype.render = origUserRender;
		for (const proto of [
			ToolExecutionComponent.prototype,
			ModelSelectorComponent.prototype,
			SettingsSelectorComponent.prototype,
			UserMessageComponent.prototype,
		]) {
			delete (proto as unknown as Record<symbol, unknown>)[ZENTUI_PROTOTYPE_PATCH_REGISTRY];
		}
	};
	t.after(restorePrototypes);

	// 1. Direct fault injection: throwing in tool-execution mouse cleanup must still run render cleanup.
	const toolCleanup = installToolExecutionStyle();
	assert.notEqual(ToolExecutionComponent.prototype.render, origToolRender);
	assert.notEqual(ToolExecutionComponent.prototype.handleMouse, origToolMouse);
	const toolRegistry = (
		ToolExecutionComponent.prototype as unknown as Record<symbol, Map<string, unknown>>
	)[ZENTUI_PROTOTYPE_PATCH_REGISTRY]!;
	const origToolDelete = toolRegistry.delete.bind(toolRegistry);
	toolRegistry.delete = (key: string) => {
		if (key === "tool-execution-mouse") throw new Error("simulated mouse cleanup failure");
		return origToolDelete(key);
	};
	assert.throws(() => toolCleanup(), /simulated mouse cleanup failure/);
	assert.equal(
		ToolExecutionComponent.prototype.render,
		origToolRender,
		"ToolExecutionComponent.prototype.render restored despite mouse cleanup throw",
	);
	assert.equal(
		ToolExecutionComponent.prototype.handleMouse,
		origToolMouse,
		"ToolExecutionComponent.prototype.handleMouse restored prior to registry failure",
	);
	restorePrototypes();

	// 2. Direct fault injection: throwing in SettingsSelector cleanup must still restore ModelSelector.
	const selectorCleanup = installSelectorBorderStyle();
	assert.notEqual(ModelSelectorComponent.prototype.render, origModelRender);
	assert.notEqual(SettingsSelectorComponent.prototype.render, origSettingsRender);
	const settingsRegistry = (
		SettingsSelectorComponent.prototype as unknown as Record<symbol, Map<string, unknown>>
	)[ZENTUI_PROTOTYPE_PATCH_REGISTRY]!;
	settingsRegistry.delete = () => {
		throw new Error("simulated settings selector cleanup failure");
	};
	assert.throws(() => selectorCleanup(), /simulated settings selector cleanup failure/);
	assert.equal(
		ModelSelectorComponent.prototype.render,
		origModelRender,
		"ModelSelectorComponent.prototype.render restored despite SettingsSelector cleanup throw",
	);
	assert.equal(
		Object.prototype.hasOwnProperty.call(ModelSelectorComponent.prototype, ZENTUI_PROTOTYPE_PATCH_REGISTRY),
		false,
		"ModelSelectorComponent registry symbol cleanly removed",
	);
	restorePrototypes();

	// 3. End-to-end zentui session_shutdown survives inner cleanup throws and restores all prototypes.
	writeFileSync(configFile, "{}");
	const { emit } = await setup();
	const session = makeCtx(t);
	await emit("session_start", {}, session.ctx);
	const liveToolRegistry = (
		ToolExecutionComponent.prototype as unknown as Record<symbol, Map<string, unknown>>
	)[ZENTUI_PROTOTYPE_PATCH_REGISTRY]!;
	const liveToolDelete = liveToolRegistry.delete.bind(liveToolRegistry);
	liveToolRegistry.delete = (key: string) => {
		if (key === "tool-execution-mouse") throw new Error("shutdown mouse cleanup boom");
		return liveToolDelete(key);
	};
	const liveSettingsRegistry = (
		SettingsSelectorComponent.prototype as unknown as Record<symbol, Map<string, unknown>>
	)[ZENTUI_PROTOTYPE_PATCH_REGISTRY]!;
	liveSettingsRegistry.delete = () => {
		throw new Error("shutdown settings selector boom");
	};

	await assert.doesNotReject(async () => emit("session_shutdown", {}, session.ctx));
	assert.equal(ToolExecutionComponent.prototype.render, origToolRender);
	assert.equal(ModelSelectorComponent.prototype.render, origModelRender);
	assert.equal(UserMessageComponent.prototype.render, origUserRender);
});

test("fullscreen auto scrollbar reserves 1 column for transcript cards and tracks live mode/setting switches", async (t) => {
	const { initTheme, ToolExecutionComponent, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { Text } = await import("@earendil-works/pi-tui");
	initTheme("dark");

	let currentSettings: Record<string, unknown> = {};
	let throwSettings = false;
	let settingsReads = 0;
	const { emit } = await setup(() => {
		settingsReads++;
		if (throwSettings) throw new Error("settings unavailable");
		return currentSettings;
	});

	writeFileSync(configFile, "{}");
	const session = makeCtx(t);
	const mockTui: { mode?: string; requestRender(): void; invalidate(): void } = {
		mode: "fullscreen",
		requestRender() {},
		invalidate() {},
	};
	const theme = session.ctx.ui.theme;
	session.ctx.ui.setFooter = (factory) => {
		factory?.(mockTui, theme, {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			onBranchChange: () => () => {},
		});
	};
	t.after(() => emit("session_shutdown", {}, session.ctx));

	await emit("session_start", {}, session.ctx);

	const tool = new ToolExecutionComponent(
		"read_file",
		"call-sb",
		{ path: "a.ts" },
		{},
		{
			renderCall: () => new Text("read a.ts", 0, 0),
			renderResult: () => new Text("result body", 0, 0),
		},
		{ requestRender() {} } as never,
		"/tmp",
	);
	tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false } as never, false);
	const user = new UserMessageComponent("hello scrollbar");

	const topWidth = (lines: readonly string[], idx: number) => stripVTControlCharacters(lines[idx] ?? "").length;

	// 1. Pi 1.7 default: fullscreen + omitted fullscreenScrollbar (defaults to "auto") -> inset 1 (59 cols)
	settingsReads = 0;
	assert.equal(topWidth(tool.render(60), 1), 59, "tool card reserves 1 col in fullscreen auto default");
	assert.equal(topWidth(user.render(60), 0), 59, "user message hairline aligns at 59 cols");
	assert.equal(settingsReads, 1, "cards in one synchronous render share the settings read");

	// 2. fullscreenScrollbar: "always" -> Pi's ScrollView already subtracts 1, so inset 0 (60 cols)
	await Promise.resolve();
	currentSettings = { fullscreenScrollbar: "always" };
	assert.equal(topWidth(tool.render(60), 1), 60, "tool card does not double-inset under always");
	assert.equal(topWidth(user.render(60), 0), 60, "user message does not double-inset under always");

	// 3. fullscreenScrollbar: "hidden" -> no scrollbar, inset 0 (60 cols)
	await Promise.resolve();
	currentSettings = { fullscreenScrollbar: "hidden" };
	assert.equal(topWidth(tool.render(60), 1), 60, "tool card uses full width when scrollbar hidden");
	assert.equal(topWidth(user.render(60), 0), 60, "user message uses full width when scrollbar hidden");

	// 4. Back to explicit "auto" -> inset 1 (59 cols)
	await Promise.resolve();
	currentSettings = { fullscreenScrollbar: "auto" };
	assert.equal(topWidth(tool.render(60), 1), 59);
	assert.equal(topWidth(user.render(60), 0), 59);

	// 5. Live switch to regular mode (or --tui-mode regular) overrides omitted/auto settings -> inset 0
	mockTui.mode = "regular";
	assert.equal(topWidth(tool.render(60), 1), 60, "regular mode uses full width");
	assert.equal(topWidth(user.render(60), 0), 60, "regular mode user message uses full width");

	// 6. Without activeTui (editor + statusLine disabled), falls back to pi.getSettings()
	await emit("session_shutdown", {}, session.ctx);
	writeFileSync(configFile, JSON.stringify({ features: { editor: false, statusLine: false, messageStyle: true } }));
	t.after(() => writeFileSync(configFile, "{}"));
	currentSettings = {};
	await emit("session_start", {}, session.ctx);
	assert.equal(topWidth(tool.render(60), 1), 59, "omitted settings without activeTui defaults to fullscreen auto");
	currentSettings = { tuiMode: "regular" };
	assert.equal(topWidth(tool.render(60), 1), 60, "tuiMode regular without activeTui uses full width");
	throwSettings = true;
	assert.equal(topWidth(tool.render(60), 1), 60, "throwing getSettings without activeTui fails safe to 0 inset");
});

test("footer applies Pi compaction.modelOverrides reserveTokens live and invalidates cache on settings or model change", async (t) => {
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	initTheme("dark");
	let currentSettings: Record<string, unknown> = {
		compaction: {
			enabled: true,
			reserveTokens: 32_768,
			modelOverrides: {
				"google/gemini-2.5-pro": { reserveTokens: 648_576, keepRecentTokens: 40_000 },
				"google/gemma-4-31b-it": { reserveTokens: 82_144, keepRecentTokens: 24_000 },
			},
		},
	};
	let throwSettings = false;
	const { emit } = await setup(() => {
		if (throwSettings) throw new Error("settings unavailable");
		return currentSettings;
	});

	writeFileSync(
		configFile,
		JSON.stringify({
			contextStyle: "text+gauge",
			footerFormat: "$context",
			icons: { mode: "ascii" },
		}),
	);
	t.after(() => writeFileSync(configFile, "{}"));

	const session = makeCtx(t);
	let activeModel = { provider: "google", id: "gemini-2.5-pro", contextWindow: 1_048_576 };
	let activeUsage = {
		tokens: 380_000,
		contextWindow: 1_048_576,
		percent: (380_000 / 1_048_576) * 100,
	};
	Object.defineProperty(session.ctx, "model", {
		get: () => activeModel,
		configurable: true,
	});
	session.ctx.getContextUsage = () => activeUsage;

	let footerComponent: { render(width: number): string[]; dispose?(): void } | undefined;
	const theme = session.ctx.ui.theme;
	session.ctx.ui.setFooter = (factory) => {
		footerComponent = factory?.(
			{ mode: "fullscreen", requestRender() {}, invalidate() {} } as never,
			theme,
			{
				getGitBranch: () => null,
				getExtensionStatuses: () => new Map(),
				onBranchChange: () => () => {},
			},
		);
	};
	t.after(() => emit("session_shutdown", {}, session.ctx));

	await emit("session_start", {}, session.ctx);
	assert.ok(footerComponent, "footer installed");

	// 1. 1M model capped to 400k via compaction.modelOverrides: 380k/400k = 95%/400k, cached across renders.
	const frame1 = footerComponent.render(80);
	assert.equal(stripVTControlCharacters(frame1[0] ?? "").trim(), "[##########] 95%/400k");
	assert.equal(footerComponent.render(80), frame1, "identical render hits static frame cache");

	// 2. Disabling auto-compaction mid-session invalidates cache and restores raw 1.0M window.
	currentSettings = {
		compaction: {
			enabled: false,
			reserveTokens: 32_768,
			modelOverrides: {
				"google/gemini-2.5-pro": { reserveTokens: 648_576 },
			},
		},
	};
	const frame2 = footerComponent.render(80);
	assert.notEqual(frame2, frame1, "compaction.enabled toggle invalidates footer cache");
	assert.equal(stripVTControlCharacters(frame2[0] ?? "").trim(), "[####------] 36%/1.0M");

	// 3. Re-enabling and switching models picks up the new model's override (262,144 - 82,144 = 180k).
	currentSettings = {
		compaction: {
			enabled: true,
			reserveTokens: 32_768,
			modelOverrides: {
				"google/gemini-2.5-pro": { reserveTokens: 648_576 },
				"google/gemma-4-31b-it": { reserveTokens: 82_144 },
			},
		},
	};
	activeModel = { provider: "google", id: "gemma-4-31b-it", contextWindow: 262_144 };
	activeUsage = { tokens: 90_000, contextWindow: 262_144, percent: (90_000 / 262_144) * 100 };
	await emit("model_select", {}, session.ctx);
	const frame3 = footerComponent.render(80);
	assert.equal(stripVTControlCharacters(frame3[0] ?? "").trim(), "[#####-----] 50%/180k");

	// 4. Throwing getSettings() fails safe to the raw model context window.
	throwSettings = true;
	const frame4 = footerComponent.render(80);
	assert.equal(stripVTControlCharacters(frame4[0] ?? "").trim(), "[###-------] 34%/262k");
});



