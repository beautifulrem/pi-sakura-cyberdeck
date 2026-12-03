import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import sakuraCyberdeckHeader, { renderHeader, TOP_PADDING } from "../extensions/header/index";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("every header line fits the terminal width, including very narrow ones", () => {
  for (const width of [1, 2, 5, 10, 21, 22, 40, 64, 65, 66, 80, 200]) {
    const lines = renderHeader(width);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `width ${width}: ${visibleWidth(line)}`);
  }
  assert.deepEqual(renderHeader(0), []);
  assert.deepEqual(renderHeader(-3), []);
});

test("header height is fixed (does not grow with terminal height)", () => {
  const heights = new Set([20, 40, 65, 120].map((w) => renderHeader(w).length));
  assert.equal(heights.size, 1);
  const lines = renderHeader(120);
  assert.equal(lines.slice(0, TOP_PADDING).every((l) => l === ""), true);
  assert.ok(TOP_PADDING <= 1);
  assert.ok(lines.length <= 14);
});

test("label truncates with an ellipsis at narrow widths", () => {
  const narrow = renderHeader(10).map(strip);
  assert.ok(narrow.some((l) => l.includes("…")));
  const wide = renderHeader(80).map(strip);
  assert.ok(wide.some((l) => l.includes("SAKURA CYBERDECK")));
});

test("header only installs in TUI mode", async () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  sakuraCyberdeckHeader({ on: (name: string, fn: never) => void handlers.set(name, fn) } as never);
  let installs = 0;
  const ui = { theme: { getColorMode: () => "truecolor" }, setHeader: (f: unknown) => void (f && installs++) };
  await handlers.get("session_start")!({}, { mode: "rpc", hasUI: true, ui });
  await handlers.get("session_start")!({}, { mode: "print", hasUI: false, ui });
  assert.equal(installs, 0);
  await handlers.get("session_start")!({}, { mode: "tui", hasUI: true, ui });
  assert.equal(installs, 1);
});

test("header skips ANSI wrapping on blank Braille cells, coalesces 256color, and honors NO_COLOR", async (t) => {
  const { getColorMode, setColorMode } = await import("../extensions/shared/color");
  const prev = getColorMode();
  t.after(() => setColorMode(prev));

  setColorMode("truecolor");
  const tcLines = renderHeader(80);
  const artLines = tcLines.slice(TOP_PADDING, TOP_PADDING + 9);
  for (const line of artLines) {
    assert.doesNotMatch(line, /\x1b\[(?:38|1);?[0-9;]*m\u2800/, "blank Braille U+2800 must not be wrapped in ANSI color");
  }

  setColorMode("256color");
  const lines256 = renderHeader(80);
  const rail256 = lines256[TOP_PADDING + 10]!;
  const sgrs = [...rail256.matchAll(/\x1b\[38;5;\d+m/g)].length;
  assert.ok(sgrs > 0 && sgrs < strip(rail256).trim().length, "256color gradient coalesces consecutive runs");

  setColorMode("none");
  const noneLines = renderHeader(80);
  assert.ok(noneLines.every((line) => !line.includes("\x1b[")));
});

test("header component caches by normalized width and colorMode, and tracks ownership via dispose()", async (t) => {
  const { getColorMode, setColorMode } = await import("../extensions/shared/color");
  const prev = getColorMode();
  t.after(() => setColorMode(prev));

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  sakuraCyberdeckHeader({ on: (name: string, fn: never) => void handlers.set(name, fn) } as never);

  type HeaderComp = { render(w: number): string[]; invalidate(): void; dispose?(): void };
  let activeHeader: HeaderComp | undefined;
  let clearCalls = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      theme: { getColorMode: () => "truecolor" },
      setHeader(factory: (() => HeaderComp) | undefined) {
        activeHeader?.dispose?.();
        if (!factory) {
          activeHeader = undefined;
          clearCalls += 1;
          return;
        }
        activeHeader = factory();
      },
    },
  };

  // Normal session_start -> render caching + colorMode invalidation -> session_shutdown clears once.
  await handlers.get("session_start")!({}, ctx);
  assert.ok(activeHeader);
  assert.deepEqual(activeHeader.render(Number.NaN), []);
  const r1 = activeHeader.render(80);
  assert.equal(activeHeader.render(80.8), r1, "normalized width hits identity cache");
  setColorMode("none");
  const r2 = activeHeader.render(80);
  assert.notEqual(r2, r1, "colorMode change invalidates cache");
  assert.ok(r2.every((line) => !line.includes("\x1b[")));
  await handlers.get("session_shutdown")!({}, ctx);
  assert.equal(clearCalls, 1);

  // Foreign extension replaces our header (invoking our dispose()): session_shutdown must NOT clobber it.
  await handlers.get("session_start")!({}, ctx);
  const foreign: HeaderComp = { render: () => ["foreign"], invalidate() {} };
  ctx.ui.setHeader(() => foreign);
  await handlers.get("session_shutdown")!({}, ctx);
  assert.equal(clearCalls, 1, "shutdown does not clobber foreign header");
  assert.equal(activeHeader, foreign);

  // Second session_start disposes instance #1 while keeping instance #2 owned.
  await handlers.get("session_start")!({}, ctx);
  await handlers.get("session_start")!({}, ctx);
  await handlers.get("session_shutdown")!({}, ctx);
  assert.equal(clearCalls, 2, "second session instance remains owned until shutdown");
});

test("header emits zero ANSI escapes across widths 1..30 and 80 in NO_COLOR mode with clean label ellipsis", async (t) => {
  const { getColorMode, setColorMode } = await import("../extensions/shared/color");
  const prev = getColorMode();
  t.after(() => setColorMode(prev));

  setColorMode("none");
  const labelIndex = TOP_PADDING + 11; // TOP_PADDING + 9 art + "" + rail => line 12
  const widths = [...Array.from({ length: 30 }, (_, i) => i + 1), 80];
  for (const w of widths) {
    const lines = renderHeader(w);
    for (const [idx, line] of lines.entries()) {
      assert.equal(line.includes("\x1b"), false, `width ${w} line ${idx} must emit zero ANSI escapes in none mode`);
      assert.ok(visibleWidth(line) <= w, `width ${w} line ${idx} fits within ${w} cols`);
    }
    const labelLine = lines[labelIndex]!;
    if (w <= 21) {
      assert.equal(visibleWidth(labelLine), w, `width ${w} truncated label fills exact width`);
      assert.ok(labelLine.endsWith("…"), `width ${w} label ends with clean ellipsis: ${JSON.stringify(labelLine)}`);
    } else {
      assert.ok(labelLine.includes("◈  SAKURA CYBERDECK  ◈"), `width ${w} renders full label`);
      assert.equal(labelLine.includes("…"), false, `width ${w} does not truncate label`);
    }
  }

  // Colored narrow widths also preserve exact label width without stray reset-ellipsis bloat.
  for (const mode of ["truecolor", "256color"] as const) {
    setColorMode(mode);
    for (const w of [1, 2, 10, 21, 22, 40]) {
      const lines = renderHeader(w);
      const labelLine = lines[labelIndex]!;
      assert.ok(visibleWidth(labelLine) <= w, `${mode} width ${w}`);
      const plain = strip(labelLine).trim();
      if (w <= 21) {
        assert.equal(visibleWidth(labelLine), w, `${mode} width ${w} exact width`);
        assert.ok(plain.endsWith("…"), `${mode} width ${w} ellipsis`);
      } else {
        assert.equal(plain, "◈  SAKURA CYBERDECK  ◈");
      }
    }
  }
});


