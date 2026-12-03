import assert from "node:assert/strict";
import { test } from "node:test";
import { getColorMode, setColorMode } from "../extensions/shared/color";
import { mergeConfig } from "../extensions/zentui/config";
import {
	collectExtensionStatusSegments,
	sanitizeDisplayText,
	sanitizeExtensionStatusText,
} from "../extensions/zentui/extension-status";
import { SessionLifecycle } from "../extensions/zentui/session-lifecycle";

function collectOriginal(value: string): string | undefined {
	const config = mergeConfig({
		extensionStatuses: {
			placements: { ext: "right" },
			colorModes: { ext: "original" },
		},
	});
	const segments = collectExtensionStatusSegments(new Map([["ext", value]]), config);
	return segments.right[0]?.text;
}

test("extension status sanitizers strip BiDi override and isolate controls", () => {
	const bidi = "safe\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069text";
	assert.equal(sanitizeDisplayText(bidi), "safetext");
	assert.equal(sanitizeExtensionStatusText(bidi), "safetext");

	const prev = getColorMode();
	setColorMode("truecolor");
	try {
		assert.equal(collectOriginal(`\x1b[32m${bidi}\x1b[0m`), "\x1b[32msafetext\x1b[0m");
	} finally {
		setColorMode(prev);
	}
});

test("original status mode preserves literal __ZENTUI_SGR_N__ text without placeholder collisions", () => {
	const prev = getColorMode();
	setColorMode("truecolor");
	try {
		assert.equal(
			collectOriginal("__ZENTUI_SGR_0__ \x1b[32mOK\x1b[0m __ZENTUI_SGR_1__"),
			"__ZENTUI_SGR_0__ \x1b[32mOK\x1b[0m __ZENTUI_SGR_1__",
		);
		assert.equal(collectOriginal("__ZENTUI_SGR_0__"), "__ZENTUI_SGR_0__");
	} finally {
		setColorMode(prev);
	}
});

test("original status mode prevents SGR bleed across inter-word spaces and at end of status", () => {
	const prev = getColorMode();
	setColorMode("truecolor");
	try {
		assert.equal(
			collectOriginal("\x1b[41mhello \x1b[0m   \x1b[32mworld\x1b[0m"),
			"\x1b[41mhello\x1b[0m \x1b[32mworld\x1b[0m",
			"reset SGR emits immediately before inter-word space to prevent background bleed",
		);
		assert.equal(
			collectOriginal(" \x1b[32m a  \x1b[0m  \x1b[31m b \x1b[0m "),
			"\x1b[32ma\x1b[0m \x1b[31mb\x1b[0m",
		);
		assert.equal(collectOriginal("\x1b[31mERR"), "\x1b[31mERR\x1b[0m");
		assert.equal(collectOriginal("\x1b[1;32mOK\x1b[39m"), "\x1b[1;32mOK\x1b[39m\x1b[0m");
		assert.equal(collectOriginal("\x1b[32mOK\x1b[0m"), "\x1b[32mOK\x1b[0m");
		assert.equal(collectOriginal("\x1b[32mOK\x1b[m"), "\x1b[32mOK\x1b[m");
		assert.equal(collectOriginal("plain status"), "plain status");
		assert.equal(collectOriginal("\x1b[32m  \t\n \x1b[0m"), undefined);
		assert.equal(collectOriginal("\x1b[31m   \x1b[0m world"), "world");
	} finally {
		setColorMode(prev);
	}
});

test("original status mode strips unsafe CSI, OSC, DCS, APC, and unterminated escapes cleanly", () => {
	const prev = getColorMode();
	setColorMode("truecolor");
	try {
		const samples = [
			["\x1b[2J\x1b[H\x1b[?25lOK", "OK"],
			["\x1b[?31mOK", "OK"],
			["\x1b]0;evil\x07OK", "OK"],
			["\x1b]0;title\x1b[31m\x07OK", "OK"],
			["\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\", "link"],
			["\x1b_Ga=T;data\x1b\\OK", "OK"],
			["\x1bPqdata\x1b\\OK", "OK"],
			["OK\x1b[31", "OK"],
			["OK\x1b]0;unterminated", "OK"],
			["OK\x1b", "OK"],
		] as const;
		for (const [input, expected] of samples) {
			const actual = collectOriginal(input);
			assert.equal(actual, expected, `input=${JSON.stringify(input)}`);
			assert.equal(actual?.includes("\x1b"), false);
		}
	} finally {
		setColorMode(prev);
	}
});

test("original status mode strips SGR escapes when colorMode is none (NO_COLOR)", () => {
	const prev = getColorMode();
	setColorMode("none");
	try {
		assert.equal(collectOriginal("\x1b[32mOK\x1b[0m \x1b[31mERR"), "OK ERR");
	} finally {
		setColorMode(prev);
	}
});

test("SessionLifecycle.defer unrefs timers and guards non-finite delays", (t) => {
	const lifecycle = new SessionLifecycle();
	lifecycle.start();
	t.after(() => lifecycle.shutdown());

	const originalSetTimeout = globalThis.setTimeout;
	let unrefCalls = 0;
	const delays: number[] = [];
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		delays.push(delay ?? 0);
		const handle = originalSetTimeout(fn, delay, ...args);
		const origUnref = handle.unref?.bind(handle);
		handle.unref = () => {
			unrefCalls += 1;
			return origUnref ? origUnref() : handle;
		};
		return handle;
	}) as typeof setTimeout;
	t.after(() => {
		globalThis.setTimeout = originalSetTimeout;
	});

	const cancel1 = lifecycle.defer(() => {}, 60_000);
	const cancel2 = lifecycle.defer(() => {}, Number.POSITIVE_INFINITY);
	const cancel3 = lifecycle.defer(() => {}, -100);
	assert.equal(unrefCalls, 3);
	assert.deepEqual(delays, [60_000, 0, 0]);
	cancel1();
	cancel2();
	cancel3();
});
