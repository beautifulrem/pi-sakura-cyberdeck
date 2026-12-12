import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as piTui from "@earendil-works/pi-tui";
import type { Keybinding, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import sakuraChangelog, { parseChangelog, renderChangelogLines } from "../extensions/changelog/index";

const shipped = () => parseChangelog(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"));

test("shipped CHANGELOG.md release dates never increase going down the file", () => {
	const dated = shipped().filter((entry) => entry.date);
	assert.ok(dated.length > 5);
	for (let i = 1; i < dated.length; i++) {
		const newer = dated[i - 1]!;
		const older = dated[i]!;
		assert.ok(older.date! <= newer.date!, `${older.version} (${older.date}) is dated after ${newer.version} (${newer.date})`);
	}
});

const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as never;

const WRAPPED = `## [2.0.0] - 2026-12-01

An intro paragraph that is
hard-wrapped in the source.

Second paragraph.

### Fixed

- **Wrapped bullet**: the first source line of a long bullet that
  continues on the next source line with \`code that
  spans\` two lines and **bold that
  spans** too.
  - nested detail that is
    also hard-wrapped
- Next bullet.
`;

test("hard-wrapped bullets and paragraphs reflow to the width with a hanging indent", () => {
	const wide = renderChangelogLines(parseChangelog(WRAPPED), 200, plain);
	assert.deepEqual(wide.slice(1), [
		"    An intro paragraph that is hard-wrapped in the source.",
		"    Second paragraph.",
		"  Fixed",
		"    • Wrapped bullet: the first source line of a long bullet that continues on the next source line with code that spans two lines and bold that spans too.",
		"      ◦ nested detail that is also hard-wrapped",
		"    • Next bullet.",
	]);
	const narrow = renderChangelogLines(parseChangelog(WRAPPED), 40, plain);
	const bullet = narrow.slice(narrow.findIndex((l) => l.includes("• Wrapped")), narrow.findIndex((l) => l.includes("◦")));
	assert.ok(bullet.length > 2);
	for (const row of bullet.slice(1)) assert.match(row, /^ {6}\S/, `continuation keeps the hanging indent: ${JSON.stringify(row)}`);
});

test("inline code needs a closing run of the same length; literal ``` survives", () => {
	const entry = shipped().find((e) => e.version === "1.3.0")!;
	const text = renderChangelogLines([entry], 300, plain).join("\n");
	assert.match(text, /the ``` fences use the accent pink \(mdCodeBlockBorder\) and body text the soft lilac \(mdCodeBlock\)\./);
});

type ViewerLike = {
	capturesViewportInput?: boolean;
	render(width: number): string[];
	handleInput(data: string): void;
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
};

function openViewerWith(
	rows: { value: number },
	keybindings: unknown = {},
): Promise<{ viewer: ViewerLike; renderRequests: () => number; doneCalled: () => number }> {
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	sakuraChangelog({ registerCommand: (_name: string, options: { handler: typeof handler }) => void (handler = options.handler) } as never);
	let viewer: ViewerLike | undefined;
	let renderRequests = 0;
	let doneCalled = 0;
	const tui = {
		terminal: { get rows() { return rows.value; } },
		requestRender: () => {
			renderRequests += 1;
		},
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			notify: () => {},
			custom: async (factory: (...args: unknown[]) => ViewerLike) => {
				viewer = factory(tui, plain, keybindings, () => {
					doneCalled += 1;
				});
			},
		},
	};
	return handler!("", ctx).then(() => ({
		viewer: viewer!,
		renderRequests: () => renderRequests,
		doneCalled: () => doneCalled,
	}));
}

function openViewer(rows: { value: number }) {
	return openViewerWith(rows, {}).then((res) => res.viewer);
}

function footerRange(lines: string[]) {
	const match = /^ {2}(\d+)-(\d+)\/(\d+) /.exec(lines.at(-1)!);
	assert.ok(match, lines.at(-1));
	return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]), body: lines.slice(0, -2) };
}

test("viewer re-clamps the scroll offset when a wider width shortens the text", async () => {
	const viewer = await openViewer({ value: 30 });
	viewer.render(40);
	viewer.handleInput("G");
	const narrow = footerRange(viewer.render(40));
	assert.equal(narrow.end, narrow.total);
	const wide = footerRange(viewer.render(200));
	assert.ok(wide.total < narrow.total, "wider text has fewer rows");
	assert.ok(wide.start <= wide.end && wide.end === wide.total, `footer ${wide.start}-${wide.end}/${wide.total}`);
	assert.equal(wide.body.length, 22, "a full page stays visible");
});

test("viewer fills a taller page after the terminal grows", async () => {
	const rows = { value: 30 };
	const viewer = await openViewer(rows);
	viewer.render(100);
	viewer.handleInput("G");
	rows.value = 200;
	const tall = footerRange(viewer.render(100));
	assert.equal(tall.end, tall.total);
	assert.equal(tall.body.length, 40, "page size grew to 40 rows, all of them filled");
});

test("viewer captures viewport input, honors custom Pi keybindings, and falls back when keybindings omit matches()", async () => {
	const customKb = {
		matches(data: string, binding: Keybinding): boolean {
			if (binding === "tui.select.down") return data === "N";
			if (binding === "tui.select.up") return data === "P";
			if (binding === "tui.select.pageDown") return data === "D";
			if (binding === "tui.select.pageUp") return data === "U";
			if (binding === "tui.select.cancel") return data === "X";
			return false;
		},
	};
	const { viewer, renderRequests, doneCalled } = await openViewerWith({ value: 20 }, customKb);
	assert.equal(viewer.capturesViewportInput, true);
	viewer.render(80);

	// Custom keybindings scroll line/page and emit render only when offset changes.
	viewer.handleInput("N");
	assert.equal(footerRange(viewer.render(80)).start, 2);
	viewer.handleInput("D");
	assert.equal(footerRange(viewer.render(80)).start, 14);
	viewer.handleInput("U");
	assert.equal(footerRange(viewer.render(80)).start, 2);
	viewer.handleInput("P");
	assert.equal(footerRange(viewer.render(80)).start, 1);

	// Vim / pager keys remain active alongside custom keybindings.
	viewer.handleInput("j");
	assert.equal(footerRange(viewer.render(80)).start, 2);
	viewer.handleInput("k");
	assert.equal(footerRange(viewer.render(80)).start, 1);
	viewer.handleInput(" ");
	assert.equal(footerRange(viewer.render(80)).start, 13);
	viewer.handleInput("g");
	assert.equal(footerRange(viewer.render(80)).start, 1);
	const beforeNoop = renderRequests();
	viewer.handleInput("P");
	assert.equal(renderRequests(), beforeNoop, "scrolling past top does not request redundant render");

	// Custom cancel key closes viewer.
	viewer.handleInput("X");
	assert.equal(doneCalled(), 1);

	// Empty keybindings fallback still supports standard keys and ctrl+c.
	const fallback = await openViewerWith({ value: 20 }, {});
	fallback.viewer.render(80);
	fallback.viewer.handleInput("\x1b[B"); // down arrow
	assert.equal(footerRange(fallback.viewer.render(80)).start, 2);
	fallback.viewer.handleInput("\x03"); // ctrl+c
	assert.equal(fallback.doneCalled(), 1);
});

test("viewer handles wheel scrolling with overscroll containment and leaves non-wheel events for text selection", async () => {
	const { viewer, renderRequests } = await openViewerWith({ value: 20 });
	viewer.render(80);
	const baseEvent: TuiMouseEvent = {
		type: "wheel",
		button: "none",
		x: 5,
		y: 5,
		screenX: 5,
		screenY: 5,
		width: 80,
		height: 15,
		shift: false,
		alt: false,
		ctrl: false,
	};

	// Overscroll at top contains wheel without requesting render.
	const atTop = viewer.handleMouse?.({ ...baseEvent, wheelDelta: -3 });
	assert.deepEqual(atTop, { handled: true, render: false });
	assert.equal(renderRequests(), 0);

	// Wheel down scrolls by 3 lines and requests render.
	const down = viewer.handleMouse?.({ ...baseEvent, wheelDelta: 3 });
	assert.deepEqual(down, { handled: true, render: true });
	assert.equal(renderRequests(), 1);
	assert.equal(footerRange(viewer.render(80)).start, 4);

	// Wheel up returns to top.
	const up = viewer.handleMouse?.({ ...baseEvent, wheelDelta: -3 });
	assert.deepEqual(up, { handled: true, render: true });
	assert.equal(renderRequests(), 2);
	assert.equal(footerRange(viewer.render(80)).start, 1);

	// Jump to bottom and verify overscroll containment.
	viewer.handleInput("G");
	const rendersAtBottom = renderRequests();
	const atBottom = viewer.handleMouse?.({ ...baseEvent, wheelDelta: 5 });
	assert.deepEqual(atBottom, { handled: true, render: false });
	assert.equal(renderRequests(), rendersAtBottom);

	// Non-finite or zero delta stays handled without render.
	assert.deepEqual(viewer.handleMouse?.({ ...baseEvent, wheelDelta: 0 }), { handled: true, render: false });
	assert.deepEqual(viewer.handleMouse?.({ ...baseEvent, wheelDelta: Number.NaN }), { handled: true, render: false });

	// Non-wheel pointer events return undefined so native text selection keeps working.
	assert.equal(viewer.handleMouse?.({ ...baseEvent, type: "press", button: "left" }), undefined);
	assert.equal(viewer.handleMouse?.({ ...baseEvent, type: "click", button: "left" }), undefined);
});

test("viewer decodes CSI-u and available xterm shortcuts without consuming Ctrl combinations", async () => {
	const { viewer, doneCalled } = await openViewerWith({ value: 20 });
	viewer.render(80);
	viewer.handleInput("\x1b[106u"); // j
	assert.equal(footerRange(viewer.render(80)).start, 2);
	viewer.handleInput("\x1b[103:71;2u"); // G
	const last = footerRange(viewer.render(80));
	assert.equal(last.end, last.total);
	if ("decodePrintableKey" in piTui) {
		viewer.handleInput("\x1b[27;1;103~"); // g
		assert.equal(footerRange(viewer.render(80)).start, 1);
		viewer.handleInput("\x1b[27;2;71~"); // G
		assert.equal(footerRange(viewer.render(80)).end, last.total);
	}
	viewer.handleInput("\x1b[113;5u"); // Ctrl+q
	assert.equal(doneCalled(), 0);
	viewer.handleInput("\x1b[113u");
	assert.equal(doneCalled(), 1);
});
