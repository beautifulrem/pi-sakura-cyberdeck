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
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_MAX_CONFIG_BYTES } from "../extensions/shared/config-file";
import {
  createDrops,
  DEFAULT_CONFIG,
  describeConfig,
  getConfigPath,
  loadConfig,
  normalizeConfig,
  parseMatrixCommand,
  renderSakuraMatrix,
  saveConfig,
} from "../extensions/matrix/index";

test("matrix is opt-in by default", () => {
  assert.equal(DEFAULT_CONFIG.enabled, false);
  assert.equal(normalizeConfig({}).enabled, false);
  // Existing users keep their saved choice.
  assert.equal(normalizeConfig({ enabled: true }).enabled, true);
});

test("config values are clamped and invalid fields fall back to defaults", () => {
  assert.deepEqual(normalizeConfig({ enabled: "yes", fps: 99, density: 0.1, height: 42 }), {
    enabled: false,
    fps: 18,
    density: 0.45,
    height: 6,
  });
  assert.deepEqual(normalizeConfig({ fps: "abc", density: null, height: -1 }), { ...DEFAULT_CONFIG });
  assert.deepEqual(normalizeConfig("garbage"), { ...DEFAULT_CONFIG });
  assert.equal(normalizeConfig({ fps: 12.6 }).fps, 13);
});

test("subcommand parsing", () => {
  assert.deepEqual(parseMatrixCommand(""), { type: "status" });
  assert.deepEqual(parseMatrixCommand("  STATUS "), { type: "status" });
  assert.deepEqual(parseMatrixCommand("help"), { type: "help" });
  assert.deepEqual(parseMatrixCommand("on"), { type: "on" });
  assert.deepEqual(parseMatrixCommand("off"), { type: "off" });
  assert.deepEqual(parseMatrixCommand("preview"), { type: "preview" });
  assert.deepEqual(parseMatrixCommand("fps 12"), { type: "set", key: "fps", value: 12 });
  assert.deepEqual(parseMatrixCommand("density 0.777"), { type: "set", key: "density", value: 0.78 });
  assert.deepEqual(parseMatrixCommand("height 5"), { type: "set", key: "height", value: 5 });
  for (const bad of ["fps", "fps 2", "fps x", "density 1.5", "height 9", "wat"]) {
    assert.equal(parseMatrixCommand(bad).type, "invalid", bad);
  }
  const unknown = parseMatrixCommand("wat");
  assert.ok(unknown.type === "invalid" && unknown.message.includes("/sakura-matrix height N"));
});

test("load/save report errors instead of throwing or silently resetting", () => {
  const dir = mkdtempSync(join(tmpdir(), "sakura-matrix-"));
  try {
    const path = join(dir, "matrix.json");
    assert.deepEqual(loadConfig(path), { config: { ...DEFAULT_CONFIG } });

    writeFileSync(path, "{ not json", "utf8");
    const broken = loadConfig(path);
    assert.deepEqual(broken.config, { ...DEFAULT_CONFIG });
    assert.ok(broken.error);
    assert.equal(readFileSync(path, "utf8"), "{ not json", "loading never rewrites the user's file");

    const config = { enabled: true, fps: 12, density: 0.5, height: 5 };
    assert.equal(saveConfig(config, path), undefined);
    assert.deepEqual(loadConfig(path).config, config);

    // Writing into a path whose parent is a file fails → error string, no throw.
    assert.equal(typeof saveConfig(config, join(path, "nested.json")), "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rendered rows fit the width and match the configured height", () => {
  for (const width of [1, 7, 40, 213]) {
    const drops = createDrops(width, 0.65, 4);
    const lines = renderSakuraMatrix(width, 4, 1.3, "working", drops);
    assert.equal(lines.length, 4);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `width ${width}`);
  }
});

test("describeConfig summarizes state", () => {
  assert.equal(describeConfig({ ...DEFAULT_CONFIG }), "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");
});

test("extension never touches Pi's working message/indicator and only animates in TUI", async () => {
  const { default: matrix } = await import("../extensions/matrix/index");
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  const calls: string[] = [];
  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => void handlers.set(name, fn),
    registerCommand: (_name: string, options: typeof command) => void (command = options),
  };
  const ui = {
    theme: { getColorMode: () => "truecolor" },
    setWorkingMessage: () => calls.push("setWorkingMessage"),
    setWorkingIndicator: () => calls.push("setWorkingIndicator"),
    setWorkingVisible: () => calls.push("setWorkingVisible"),
    setWidget: (_key: string, content: unknown) => calls.push(content ? "widget:on" : "widget:off"),
    notify: (message: string) => calls.push(`notify:${message}`),
  };
  matrix(pi as never);
  const rpc = { mode: "rpc", hasUI: true, ui, isIdle: () => true };
  const tui = { mode: "tui", hasUI: true, ui, isIdle: () => true };

  await command!.handler("preview", rpc);
  assert.ok(calls.some((c) => c.startsWith("notify:") && c.includes("needs the interactive")));
  assert.ok(!calls.includes("widget:on"));

  await command!.handler("preview", tui);
  assert.ok(calls.includes("widget:on"));
  await handlers.get("agent_end")!({ type: "agent_end", messages: [] }, tui);
  assert.equal(calls.at(-1), "widget:off");

  await command!.handler("status", tui);
  await command!.handler("fps 99", tui);
  assert.ok(calls.at(-1)!.includes("Usage: /sakura-matrix fps <8-18>"));
  assert.ok(!calls.some((c) => c.startsWith("setWorking")));
});

test("matrix getConfigPath and extension reload react to PI_CODING_AGENT_DIR changes after import", async (t) => {
  const { default: matrix } = await import("../extensions/matrix/index");
  const root = mkdtempSync(join(tmpdir(), "sakura-matrix-agent-dir-"));
  const savedEnv = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (savedEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedEnv;
    rmSync(root, { recursive: true, force: true });
  });

  const dirA = join(root, "profile-a");
  const dirB = join(root, "nested", "profile-b");
  mkdirSync(dirA, { recursive: true });
  const fileA = join(dirA, "sakura-cyberdeck-matrix.json");
  writeFileSync(fileA, JSON.stringify({ enabled: true, fps: 14, density: 0.7, height: 5 }), "utf8");

  process.env.PI_CODING_AGENT_DIR = dirA;
  assert.equal(getConfigPath(), fileA);

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  const notices: string[] = [];
  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => void handlers.set(name, fn),
    registerCommand: (_name: string, options: typeof command) => void (command = options),
  };
  const tui = {
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: {
      theme: { getColorMode: () => "truecolor" },
      setWidget: () => {},
      notify: (message: string) => notices.push(message),
    },
  };

  matrix(pi as never);

  // Switch agent dir AFTER both module import and extension factory init.
  process.env.PI_CODING_AGENT_DIR = dirB;
  const fileB = join(dirB, "sakura-cyberdeck-matrix.json");
  assert.equal(getConfigPath(), fileB);

  await handlers.get("session_start")!({ type: "session_start" }, tui);
  await command!.handler("status", tui);
  assert.equal(notices.at(-1), "Sakura Matrix: off · 10 FPS · 4 lines · density 0.65");

  await command!.handler("on", tui);
  assert.equal(existsSync(fileB), true);
  assert.equal(loadConfig(fileB).config.enabled, true);
  assert.equal(loadConfig(fileA).config.fps, 14, "profile A config stays untouched");
});

test("matrix loadConfig/saveConfig guard directories, oversized files, arrays, and preserve symlinks/modes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sakura-matrix-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const subDir = join(dir, "dir");
  mkdirSync(subDir);
  assert.ok(loadConfig(subDir).error);
  assert.equal(typeof saveConfig({ ...DEFAULT_CONFIG }, subDir), "string");

  const arrayFile = join(dir, "array.json");
  writeFileSync(arrayFile, "[]", "utf8");
  assert.ok(loadConfig(arrayFile).error);

  const hugeFile = join(dir, "huge.json");
  writeFileSync(hugeFile, `{"pad":"${"z".repeat(DEFAULT_MAX_CONFIG_BYTES + 16)}"}`, "utf8");
  assert.ok(loadConfig(hugeFile).error);

  const target = join(dir, "real-matrix.json");
  writeFileSync(target, JSON.stringify({ ...DEFAULT_CONFIG }), "utf8");
  if (process.platform !== "win32") chmodSync(target, 0o600);
  const link = join(dir, "link-matrix.json");
  symlinkSync(target, link);

  const err = saveConfig({ enabled: true, fps: 15, density: 0.7, height: 5 }, link);
  assert.equal(err, undefined);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(loadConfig(target).config.fps, 15);
  if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600);
});

test("parseMatrixCommand strictly rejects unexpected trailing tokens on all subcommands", () => {
  for (const bad of [
    "on off",
    "off now",
    "status extra",
    "help extra",
    "? extra",
    "preview 5",
    "fps 12 extra",
    "density 0.6 foo",
    "height 4 bar",
  ]) {
    assert.equal(parseMatrixCommand(bad).type, "invalid", bad);
  }
});

test("renderSakuraMatrix and createDrops guard invalid widths/heights, skip blank-row ANSI, and handle synthetic drops", async (t) => {
  const { getColorMode, setColorMode } = await import("../extensions/shared/color");
  const prevMode = getColorMode();
  t.after(() => setColorMode(prevMode));

  for (const badWidth of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.4]) {
    assert.deepEqual(createDrops(badWidth, 0.65, 4), []);
    assert.deepEqual(renderSakuraMatrix(badWidth, 4, 1, "working", []), []);
  }

  // Blank rows emit plain spaces with zero stray ANSI resets.
  setColorMode("truecolor");
  const blankLines = renderSakuraMatrix(20.9, Number.NaN, Number.NaN, "working", []);
  assert.equal(blankLines.length, DEFAULT_CONFIG.height);
  assert.ok(blankLines.every((line) => line === " ".repeat(20) && !line.includes("\x1b[")));

  // Synthetic drop without colorIndex falls back cleanly in 256color and none modes.
  const synthetic = [{ x: 2, offset: 3, speed: 6, length: 4, gap: 2, seed: 1, color: [242, 167, 198] as const }];
  setColorMode("256color");
  const lines256 = renderSakuraMatrix(20, 4, 0, "working", synthetic);
  assert.ok(lines256.some((line) => line.includes("\x1b[38;5;")));

  // Non-integer colorIndex must fall back to colorize instead of indexing ansiTable[undefined].
  const fractionalIndexDrop = [
    { x: 2, offset: 3, speed: 6, length: 4, gap: 2, seed: 1, color: [242, 167, 198] as const, colorIndex: 1.5 },
  ];
  setColorMode("truecolor");
  const linesFracTc = renderSakuraMatrix(20, 4, 0, "working", fractionalIndexDrop);
  assert.ok(linesFracTc.some((line) => line.includes("\x1b[38;2;")), "non-integer colorIndex retains truecolor ANSI");
  setColorMode("256color");
  const linesFrac256 = renderSakuraMatrix(20, 4, 0, "working", fractionalIndexDrop);
  assert.ok(linesFrac256.some((line) => line.includes("\x1b[38;5;")), "non-integer colorIndex retains 256color ANSI");

  // Extreme elapsedSeconds (1e308 -> head = NaN) and NaN drop fields must never throw or corrupt output.
  setColorMode("truecolor");
  const drops = createDrops(20, 0.65, 4);
  const baseline = renderSakuraMatrix(20, 4, 1.5, "working", drops);
  const extremeLines = renderSakuraMatrix(20, 4, 1e308, "working", drops);
  assert.equal(extremeLines.length, 4);
  assert.ok(extremeLines.every((line) => line === " ".repeat(20)));
  const nanDrops = [
    { x: 1, offset: Number.NaN, speed: 6, length: 3, gap: 2, seed: 1, color: [242, 167, 198] as const, colorIndex: 0 },
    { x: 2, offset: 1, speed: Number.NaN, length: 3, gap: 2, seed: 2, color: [242, 167, 198] as const, colorIndex: 1 },
  ];
  const nanLines = renderSakuraMatrix(20, 4, 1, "working", nanDrops);
  assert.equal(nanLines.length, 4);
  assert.ok(nanLines.every((line) => line === " ".repeat(20)));
  assert.deepEqual(renderSakuraMatrix(20, 4, 1.5, "working", drops), baseline);

  setColorMode("none");
  const linesNone = renderSakuraMatrix(20, 4, 0, "working", createDrops(20, 0.65, 4));
  assert.ok(linesNone.every((line) => !line.includes("\x1b[")));
});

test("matrix component invalidates on colorMode switch, pauses on ui_prompt, stops on session_start, and guards isIdle", async (t) => {
  const { default: matrix } = await import("../extensions/matrix/index");
  const { getColorMode, setColorMode } = await import("../extensions/shared/color");
  const prevMode = getColorMode();
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "sakura-matrix-cfg-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    setColorMode(prevMode);
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  let widget: { render(width: number): string[]; invalidate(): void } | undefined;
  let widgetClears = 0;
  let renderRequests = 0;
  const notices: string[] = [];

  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => void handlers.set(name, fn),
    registerCommand: (_name: string, options: typeof command) => void (command = options),
  };
  const ctx = {
    mode: "tui",
    hasUI: true,
    isIdle: () => {
      throw new Error("host disposed");
    },
    ui: {
      theme: { getColorMode: () => "truecolor" },
      setWidget: (_key: string, factory: ((tui: { requestRender(): void }) => typeof widget) | undefined) => {
        if (!factory) {
          widget = undefined;
          widgetClears += 1;
          return;
        }
        widget = factory({
          requestRender: () => {
            renderRequests += 1;
          },
        });
      },
      notify: (message: string) => notices.push(message),
    },
  };

  matrix(pi as never);
  // Missing/throwing ctx.isIdle must NOT throw on `/sakura-matrix on`.
  await command!.handler("on", ctx);
  assert.ok(notices.some((n) => n.includes("Sakura Matrix enabled")));

  await handlers.get("agent_start")!({}, ctx);
  assert.ok(widget);

  // Cache key includes colorMode & normalizeWidth.
  setColorMode("truecolor");
  assert.deepEqual(widget!.render(Number.NaN), []);
  const tc1 = widget!.render(40);
  assert.equal(widget!.render(40), tc1, "identity cache hits on unchanged frame");
  assert.ok(tc1.some((line) => line.includes("\x1b[38;2;")));

  setColorMode("none");
  const noneLines = widget!.render(40);
  assert.notEqual(noneLines, tc1, "colorMode change invalidates component cache");
  assert.ok(noneLines.every((line) => !line.includes("\x1b[")));

  // ui_prompt_start pauses timer ticks; ui_prompt_end resumes while active.
  await handlers.get("ui_prompt_start")!({}, ctx);
  const rendersWhilePaused = renderRequests;
  t.mock.timers.tick(1_000);
  assert.equal(renderRequests, rendersWhilePaused, "zero animation ticks while ui_prompt is open");

  await handlers.get("ui_prompt_end")!({}, ctx);
  t.mock.timers.tick(500);
  assert.ok(renderRequests > rendersWhilePaused, "timer resumes on ui_prompt_end when still active");

  // Without a timer tick, only a phase change should replace this cached frame.
  const working = widget.render(40);
  await handlers.get("tool_execution_start")!({ toolCallId: "slow" }, ctx);
  const tool = widget.render(40);
  assert.notEqual(tool, working);
  await handlers.get("tool_execution_start")!({ toolCallId: "fast" }, ctx);
  await handlers.get("tool_execution_end")!({ toolCallId: "fast" }, ctx);
  assert.equal(widget.render(40), tool, "the slow tool is still running");
  await handlers.get("message_update")!({ assistantMessageEvent: { type: "text_delta" } }, ctx);
  assert.equal(widget.render(40), tool, "streaming cannot interrupt tool execution");
  await handlers.get("tool_execution_end")!({ toolCallId: "slow" }, ctx);
  assert.notEqual(widget.render(40), tool, "the last tool returns the rain to working");

  await handlers.get("tool_execution_start")!({ toolCallId: "orphan" }, ctx);
  const orphan = widget.render(40);
  await handlers.get("turn_start")!({}, ctx);
  assert.notEqual(widget.render(40), orphan, "a missing end event does not carry over to the next turn");

  // If agent_end fires while paused, ui_prompt_end must NOT restart animation.
  await handlers.get("ui_prompt_start")!({}, ctx);
  await handlers.get("agent_end")!({}, ctx);
  const afterEnd = renderRequests;
  await handlers.get("ui_prompt_end")!({}, ctx);
  t.mock.timers.tick(1_000);
  assert.equal(renderRequests, afterEnd, "stays stopped if agent_end fired while paused");

  // session_start stops any active preview/run timer + widget.
  await command!.handler("preview", ctx);
  assert.ok(widget);
  const clearsBefore = widgetClears;
  await handlers.get("session_start")!({}, ctx);
  assert.equal(widget, undefined);
  assert.ok(widgetClears > clearsBefore);
});


test("malformed numeric fields fall back and saves preserve settings from future Matrix versions", (t) => {
  assert.deepEqual(normalizeConfig({ fps: true, height: [6], density: { toString: null } }), DEFAULT_CONFIG);
  const dir = mkdtempSync(join(tmpdir(), "matrix-future-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  writeFileSync(path, JSON.stringify({ future: { option: 42 }, enabled: false }));
  assert.equal(saveConfig({ ...DEFAULT_CONFIG, enabled: true }, path), undefined);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { future: { option: 42 }, ...DEFAULT_CONFIG, enabled: true });
});
