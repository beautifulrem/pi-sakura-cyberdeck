import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import sakuraChangelog, {
	ChangelogViewer,
	parseChangelog,
	renderChangelogLines,
} from "../extensions/changelog/index";

const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

const SAMPLE = `# Changelog

## [1.2.0] - 2026-09-30

### Highlights

- **Lighter**: removed the fixed editor.
- Faster idle footer.

### Fixed

- Bug one with a very long description that has to wrap across several lines in a narrow terminal window.
  - nested detail

## [1.1.6] - 2026-09-30

- Removed quota UI.

## 1.0.0

- Initial.
`;

test("parseChangelog reads versions, dates, sections and bullets", () => {
	const entries = parseChangelog(SAMPLE);
	assert.deepEqual(entries.map((e) => e.version), ["1.2.0", "1.1.6", "1.0.0"]);
	assert.equal(entries[0]!.date, "2026-09-30");
	assert.deepEqual(entries[0]!.sections.map((s) => s.title), ["Highlights", "Fixed"]);
	assert.equal(entries[1]!.sections[0]!.lines.length, 1);
});

test("full changelog wraps long bullets within width", () => {
	const lines = renderChangelogLines(parseChangelog(SAMPLE), 40, plain);
	assert.ok(lines.every((l) => visibleWidth(l) <= 40));
	assert.ok(lines.filter((l) => l.trim()).length > 8);
});

test("shipped CHANGELOG.md has an entry for the package version", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const entries = parseChangelog(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"));
	assert.equal(entries[0]?.version, pkg.version);
	assert.ok(entries[0]!.sections.some((s) => /highlight/i.test(s.title)));
});

test("parseChangelog and renderChangelogLines preserve fenced code blocks (backtick, tilde, LF/CRLF, pre-release)", () => {
	const md = [
		"# Intro",
		"```md",
		"## [0.0.1] - fake pre-release",
		"```",
		"",
		"## [2.0.0] - 2026-12-01",
		"",
		"### Added",
		"",
		"- Real bullet with ```inline``` span.",
		"```bash",
		"# comment heading",
		"## [0.0.2] - fake inside section",
		"### Fake Section",
		"- not a bullet with **raw** markdown",
		"",
		"echo ok",
		"```",
		"~~~~text",
		"```",
		"- still code inside tilde fence",
		"~~~~",
		"- Trailing real bullet.",
	].join("\r\n");

	const entries = parseChangelog(md);
	assert.deepEqual(
		entries.map((e) => e.version),
		["2.0.0"],
		"fenced headings never create fake releases",
	);
	assert.deepEqual(
		entries[0]!.sections.map((s) => s.title),
		["Added"],
		"fenced ### lines never create fake sections",
	);

	const rendered = renderChangelogLines(entries, 80, plain);
	const joined = rendered.join("\n");
	assert.ok(joined.includes("• Real bullet with inline span."), joined);
	assert.ok(joined.includes("- not a bullet with **raw** markdown"), joined);
	assert.equal(joined.includes("• not a bullet"), false, "code lines inside fence never become bullets");
	assert.ok(joined.includes("- still code inside tilde fence"), joined);
	assert.ok(joined.includes("• Trailing real bullet."), joined);
});

test("renderChangelogLines handles narrow, zero, negative, and non-finite widths without clipping text", () => {
	const entries = parseChangelog(SAMPLE);
	for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
		assert.deepEqual(renderChangelogLines(entries, bad, plain), []);
	}
	for (const width of [8, 10, 12, 15, 16, 17]) {
		const lines = renderChangelogLines(entries, width, plain);
		assert.ok(lines.length > 0);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `width=${width}: ${JSON.stringify(line)}`);
		}
		const flat = lines.join(" ");
		assert.ok(flat.includes("nested") && flat.includes("detail"), `width=${width} preserved nested bullet text`);
	}
});

test("ChangelogViewer shows 0/0 on empty cache, guards bad widths, closes on ctrl+c, and ignores unhandled keys", () => {
	let renders = 0;
	let closed = 0;
	const customKb = {
		matches: () => false,
	};
	const emptyViewer = new ChangelogViewer(
		[],
		plain,
		() => 24,
		() => {
			renders += 1;
		},
		() => {
			closed += 1;
		},
		customKb,
	);
	assert.deepEqual(emptyViewer.render(0), []);
	assert.deepEqual(emptyViewer.render(Number.NaN), []);
	const frame1 = emptyViewer.render(80);
	assert.equal(emptyViewer.render(80), frame1, "identity cache preserves reference on unchanged frame");
	assert.ok(frame1.at(-1)!.includes("  0/0 ·"), frame1.at(-1));
	assert.equal(frame1.at(-1)!.includes("1-0/0"), false);

	emptyViewer.handleInput("x");
	emptyViewer.handleInput("a");
	assert.equal(renders, 0, "unhandled keys do not call requestRender");
	assert.equal(closed, 0);

	emptyViewer.handleInput("\x03"); // ctrl+c closes unconditionally even when keybindings ignore it
	assert.equal(closed, 1);
});

test("/sakura-changelog never throws in headless mode without UI", async () => {
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	sakuraChangelog({
		registerCommand(_name: string, options: { handler: typeof handler }) {
			handler = options.handler;
		},
	} as never);
	assert.ok(handler);
	await handler("99.99.99", { hasUI: false, ui: undefined });
	await handler("", { hasUI: false, ui: undefined });
});

