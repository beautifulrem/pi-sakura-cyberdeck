import assert from "node:assert/strict";
import { test } from "node:test";
import {
	bgAnsi,
	detectColorMode,
	fgAnsi,
	getColorMode,
	hexToRgb,
	paintFg,
	rgbTo256,
	setColorMode,
	syncColorMode,
} from "../extensions/shared/color";

test("detectColorMode honors NO_COLOR, COLORTERM and falls back to 256 colors", () => {
	assert.equal(detectColorMode({ NO_COLOR: "1", COLORTERM: "truecolor" }), "none");
	assert.equal(detectColorMode({ COLORTERM: "truecolor" }), "truecolor");
	assert.equal(detectColorMode({ TERM_PROGRAM: "Apple_Terminal", TERM: "xterm-256color" }), "256color");
	assert.equal(detectColorMode({ TERM: "xterm-direct" }), "truecolor");
});

test("detectColorMode handles TERM=dumb, empty NO_COLOR, PI_TRUE_COLOR, multiplexers, and modern terminals", () => {
	assert.equal(detectColorMode({ TERM: "dumb" }), "none");
	assert.equal(detectColorMode({ TERM: "DUMB", COLORTERM: "truecolor", PI_TRUE_COLOR: "1" }), "none");
	assert.equal(detectColorMode({ NO_COLOR: "", COLORTERM: "truecolor" }), "truecolor");
	assert.equal(detectColorMode({ NO_COLOR: "1", PI_TRUE_COLOR: "1" }), "none");
	assert.equal(detectColorMode({ PI_TRUE_COLOR: "1", TERM: "xterm-256color" }), "truecolor");
	assert.equal(detectColorMode({ PI_TRUE_COLOR: "0", COLORTERM: "truecolor", KITTY_WINDOW_ID: "1" }), "256color");

	// Multiplexer & nested pane precedence (Pi 1.8+)
	assert.equal(detectColorMode({ TMUX: "/tmp/tmux,1,0", KITTY_WINDOW_ID: "1", TERM: "tmux-256color" }), "256color");
	assert.equal(detectColorMode({ TMUX: "/tmp/tmux,1,0", COLORTERM: "truecolor", TERM: "tmux-256color" }), "truecolor");
	assert.equal(detectColorMode({ TMUX: "/tmp/tmux,1,0", TERM: "tmux-direct" }), "truecolor");
	assert.equal(detectColorMode({ TERM: "screen-256color", WEZTERM_PANE: "1" }), "256color");
	assert.equal(detectColorMode({ TERM: "screen-256color", COLORTERM: "24bit" }), "256color");
	assert.equal(detectColorMode({ TERM: "screen-direct" }), "truecolor");
	assert.equal(detectColorMode({ TERM: "screen-256color", PI_TRUE_COLOR: "1" }), "truecolor");
	assert.equal(detectColorMode({ TERM: "screen-256color", TMUX: "yes", COLORTERM: "24bit" }), "truecolor");
	assert.equal(detectColorMode({ TERM_PROGRAM: "herdr", KITTY_WINDOW_ID: "1" }), "256color");
	assert.equal(detectColorMode({ TERM_PROGRAM: "herdr", COLORTERM: "truecolor" }), "truecolor");

	// Modern truecolor terminals
	for (const env of [
		{ WEZTERM_PANE: "1" },
		{ ITERM_SESSION_ID: "w0t0p0:1" },
		{ WT_SESSION: "guid" },
		{ GHOSTTY_RESOURCES_DIR: "/usr/share/ghostty" },
		{ TERM: "xterm-ghostty" },
		{ TERM: "alacritty" },
		{ ALACRITTY_WINDOW_ID: "1" },
		{ WARP_SESSION_ID: "1" },
		{ WARP_TERMINAL_SESSION_UUID: "uuid" },
		{ TERM_PROGRAM: "zed" },
		{ ZED_TERM: "true" },
		{ TERM_PROGRAM: "rex" },
		{ TERM_PROGRAM: "orca", ORCA_IMAGE_PROTOCOL: "kitty" },
		{ TERMINAL_EMULATOR: "JetBrains-JediTerm" },
		{ TERM_PROGRAM: "iterm.app" },
	]) {
		assert.equal(detectColorMode(env), "truecolor", JSON.stringify(env));
	}
	assert.equal(detectColorMode({ ZED_TERM: "false" }), "256color");
	assert.equal(detectColorMode({ ZED_TERM: "0" }), "256color");
	assert.equal(detectColorMode({ TERM_PROGRAM: "orca" }), "256color");
});

test("fg/bg sequences follow the color mode and guard non-finite / out-of-range channels", () => {
	assert.equal(fgAnsi([242, 167, 198], "truecolor"), "\x1b[38;2;242;167;198m");
	assert.match(fgAnsi([242, 167, 198], "256color"), /^\x1b\[38;5;\d+m$/);
	assert.equal(bgAnsi([0, 0, 0], "none"), "");
	assert.equal(paintFg([1, 2, 3], "x", "none"), "x");

	assert.equal(fgAnsi([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], "truecolor"), "\x1b[38;2;0;0;0m");
	assert.equal(bgAnsi([Number.NaN, 300, -5], "truecolor"), "\x1b[48;2;0;255;0m");
	assert.equal(fgAnsi([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], "256color"), "\x1b[38;5;16m");
	assert.equal(paintFg([Number.NaN, 100, 200], "hi", "truecolor").includes("NaN"), false);
	assert.equal(rgbTo256([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]), 16);
	assert.equal(rgbTo256([-10, 999, 128]), rgbTo256([0, 255, 128]));
});

test("rgbTo256 maps primaries, cube midpoints, and grays accurately", () => {
	assert.equal(rgbTo256([255, 0, 0]), 196);
	assert.equal(rgbTo256([0, 0, 0]), 16);
	assert.equal(rgbTo256([8, 8, 8]), 232);
	assert.equal(rgbTo256([128, 128, 128]), 244);
	assert.equal(rgbTo256([238, 238, 238]), 255);
	assert.equal(rgbTo256([255, 255, 255]), 231);
	// Low-chroma dark red [47, 0, 0] is genuinely closer to gray [18, 18, 18] (idx 233, d²=1489) than cube [0, 0, 0] (idx 16, d²=2209).
	assert.equal(rgbTo256([47, 0, 0]), 233);

	// High-chroma cube midpoints (far from gray ramp) verify exact 6×6×6 boundary rounding.
	assert.equal(rgbTo256([47, 0, 255]), 21);
	assert.equal(rgbTo256([48, 0, 255]), 57);
	assert.equal(rgbTo256([115, 0, 255]), 57);
	assert.equal(rgbTo256([116, 0, 255]), 93);
	assert.equal(rgbTo256([155, 0, 255]), 93);
	assert.equal(rgbTo256([156, 0, 255]), 129);
	assert.equal(rgbTo256([195, 0, 255]), 129);
	assert.equal(rgbTo256([196, 0, 255]), 165);
	assert.equal(rgbTo256([235, 0, 255]), 165);
	assert.equal(rgbTo256([236, 0, 255]), 201);
});

test("syncColorMode adopts Pi's theme mode including none while NO_COLOR and TERM=dumb win", (t) => {
	const savedNoColor = process.env.NO_COLOR;
	const savedTerm = process.env.TERM;
	const savedMode = getColorMode();
	t.after(() => {
		if (savedNoColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = savedNoColor;
		if (savedTerm === undefined) delete process.env.TERM;
		else process.env.TERM = savedTerm;
		setColorMode(savedMode);
	});

	delete process.env.NO_COLOR;
	process.env.TERM = "xterm-256color";
	assert.equal(syncColorMode({ getColorMode: () => "256color" }), "256color");
	assert.equal(syncColorMode({ getColorMode: () => "truecolor" }), "truecolor");
	assert.equal(syncColorMode({ getColorMode: () => "none" }), "none");
	const expectedFallback = detectColorMode();
	assert.equal(
		syncColorMode({
			getColorMode() {
				throw new Error("disposed theme");
			},
		}),
		expectedFallback,
	);
	assert.equal(
		syncColorMode({
			get getColorMode(): () => string {
				throw new Error("disposed getter");
			},
		}),
		expectedFallback,
	);

	process.env.NO_COLOR = "1";
	assert.equal(syncColorMode({ getColorMode: () => "truecolor" }), "none");

	delete process.env.NO_COLOR;
	process.env.TERM = "dumb";
	assert.equal(syncColorMode({ getColorMode: () => "truecolor" }), "none");
});

test("hexToRgb parses short, long, and invalid forms safely", () => {
	assert.deepEqual(hexToRgb("#f2a7c6"), [242, 167, 198]);
	assert.deepEqual(hexToRgb("fff"), [255, 255, 255]);
	assert.deepEqual(hexToRgb("not-a-hex"), [255, 255, 255]);
});
