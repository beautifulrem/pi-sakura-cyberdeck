import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, visibleWidth } from "@earendil-works/pi-tui";
import { getColorMode, setColorMode } from "../extensions/shared/color";
import { defaultConfig, mergeConfig } from "../extensions/zentui/config";
import { parseDirectCommand } from "../extensions/zentui/settings-command";
import {
	buildTaggedThinkingTrail,
	buildThinkingTrail,
	makeThinkingTrailTransformer,
	splitTaggedThinking,
	thinkingSteps,
} from "../extensions/zentui/thinking-trail";

const BODY_RAIL = /^(?:├─ ◇|╰─ ◇|│    |     )/;
initTheme("dark");

function plainTrail(source: string | undefined, width = 100): string {
	assert.ok(source);
	return new Markdown(source, 0, 0, getMarkdownTheme()).render(width)
		.map((line) => stripVTControlCharacters(line).trimEnd()).join("  \n");
}

// The colour mode is global; other test files may share this process (bun) rather than
// getting their own (node --test), so always restore it.
const ORIGINAL_COLOR_MODE = getColorMode();
afterEach(() => setColorMode(ORIGINAL_COLOR_MODE));

test("thinkingSteps splits paragraphs and keeps the first line of each", () => {
	assert.deepEqual(
		thinkingSteps("First step line\nmore detail\n\nSecond   step\ncontinued"),
		["First step line", "Second step"],
	);
	assert.deepEqual(thinkingSteps("\n\n   \n"), []);
});

test("buildThinkingTrail renders a labelled tree with hard line breaks", () => {
	setColorMode("none");
	const trail = buildThinkingTrail("Now update the test.\n\nThen run bun test.\n\nFinally update docs.");
	assert.equal(
		plainTrail(trail),
		"✦ Thought trail · 3 steps  \n" +
			"├─ ◇ Now update the test.  \n" +
			"├─ ◇ Then run bun test.  \n" +
			"╰─ ◇ Finally update docs.",
	);
});

test("wrapped step rows keep the rail so the tree never breaks at a soft wrap", () => {
	setColorMode("none");
	const trail = buildThinkingTrail(
		"Second step that is quite long and should wrap around a narrow terminal width nicely.",
		30,
	);
	assert.ok(trail);
	const lines = plainTrail(trail, 30).split("  \n");
	assert.ok(lines.length > 2, "the step wrapped");
	for (const line of lines.slice(1)) assert.match(line, BODY_RAIL, line);
	assert.equal(lines.at(-1), "     width nicely.");
	assert.equal(lines[1], "╰─ ◇ Second step that is quite");
});

test("buildThinkingTrail has no count for a single step and returns undefined for blank text", () => {
	setColorMode("none");
	assert.equal(plainTrail(buildThinkingTrail("Just one thought.")), "✦ Thought trail  \n╰─ ◇ Just one thought.");
	assert.equal(buildThinkingTrail("   \n\n  "), undefined);
});

test("buildThinkingTrail caps the body and reports what was hidden", () => {
	setColorMode("none");
	const trail = buildThinkingTrail(Array.from({ length: 20 }, (_, i) => `step ${i}`).join("\n\n"));
	assert.ok(trail);
	const lines = plainTrail(trail).split("  \n");
	assert.equal(lines.length, 1 + 16 + 1);
	assert.equal(lines.at(-1), "╰─ … +4 more");
	for (const line of lines.slice(1, -1)) assert.match(line, BODY_RAIL, line);
});

test("rails are sakura-gradient colored and body lines are well-formed SGR spans", () => {
	setColorMode("truecolor");
	const trail = buildThinkingTrail("Only one step here.");
	assert.ok(trail);
	const [header, body] = trail!.split("  \n");
	// Header: full gradient, terminated by a reset.
	assert.match(header!, /^\x1b\[38;2;\d+;\d+;\d+m✦/);
	assert.ok(header!.endsWith("\x1b[0m"));
	// Body: gradient rail, then the soft thinking tint, then a terminating reset.
	assert.match(body!, /^` \x1b\[38;2;\d+;\d+;\d+m[├╰]/);
	assert.ok(body!.includes("\x1b[38;2;216;202;220m"));
	assert.ok(body!.endsWith("\x1b[0m `"));
	setColorMode("none");
});

test("the transformer only rewrites visible assistant thinking, yields the width, and honours the toggle", () => {
	setColorMode("none");
	const enabled = makeThinkingTrailTransformer(() => true);
	const disabled = makeThinkingTrailTransformer(() => false);
	const context = {
		messageType: "assistant-thinking",
		isStreaming: false,
		availableWidth: 24,
	} as const;

	assert.equal(plainTrail(enabled("A short thought.", context), 24), "✦ Thought trail  \n╰─ ◇ A short thought.");
	assert.equal(disabled("Hello.", context), "Hello.");
	assert.equal(
		enabled("Hello.", { ...context, messageType: "assistant" }),
		"Hello.",
		"assistant text is left untouched",
	);
});

test("real Markdown rendering never reparses rails, code, links, math or controls", () => {
	const samples = [
		"Review `" + "dispatcher: options.dispatcher must use shared configuration. ".repeat(12) + "` before editing.",
		"[link](https://example.com/a_very_long_path) <!-- visible digest --> **strong** $x$ \\(math\\) \\[math\\]",
		"Use ``backticks ` inside`` then ``` and 中文组合e\u0301 👨‍👩‍👧‍👦 ".repeat(8),
		"streaming with unmatched `" + "long text ".repeat(25),
		"safe\x1b[2Jtitle\x1b]0;evil\x07 \b\x7f\x9b\u202e text",
	];
	for (const mode of ["none", "256color", "truecolor"] as const) {
		setColorMode(mode);
		for (const width of [7, 30, 120, 140, 160]) {
			for (const sample of samples) {
				const source = buildThinkingTrail(`${sample}\n\nNext step.`, width)!;
				const expected = source.split("  \n").map((line) =>
					stripVTControlCharacters(line.replace(/^(`+) (.*) \1$/, "$2")).trimEnd());
				const actual = plainTrail(source, width).split("  \n");
				assert.deepEqual(actual, expected, `${mode}/${width}: ${sample}`);
				for (const line of actual) assert.ok(visibleWidth(line) <= width, line);
				assert.doesNotMatch(source, /\x1b\[2J|\x1b\]0;|[\b\x7f\x9b\u202e]/);
			}
		}
	}
	for (const width of [0, 1, 5, 6]) assert.equal(buildThinkingTrail("中文", width), undefined);
});

test("thinkingTrail is on by default and toggleable", () => {
	assert.equal(defaultConfig.features.thinkingTrail, true);
	assert.equal(mergeConfig({}).features.thinkingTrail, true);
	assert.equal(mergeConfig({ features: { thinkingTrail: false } }).features.thinkingTrail, false);
	assert.deepEqual(parseDirectCommand("thinking-trail off", defaultConfig), {
		kind: "feature",
		feature: "thinkingTrail",
		enabled: false,
	});
	assert.deepEqual(parseDirectCommand("trail toggle", defaultConfig), {
		kind: "feature",
		feature: "thinkingTrail",
		enabled: false,
	});
});

// Gemini (and other models behind OpenAI-compatible endpoints) sometimes write their reasoning
// into the answer text as `<thinking>…</thinking>` instead of a structured thinking block.
const GEMINI_TEXT =
	"<thinking>\n The user wants the branch limited strictly to Anima 3.8B changes, so I need to pull the non-3.8B upstream fixes out. First I'll inspect the commits from origin/main (`7f5c336`)\n to HEAD and classify each hunk into 3.8B-specific work versus unrelated upstream fixes.\n\n </thinking>\n\nI'll start by listing the commits.";
const assistant = { messageType: "assistant", isStreaming: false, availableWidth: 100 } as const;

test("splitTaggedThinking finds line-start tags outside fenced code only", () => {
	assert.equal(splitTaggedThinking("Plain answer."), undefined);
	assert.equal(splitTaggedThinking("Models emit <thinking> tags inline."), undefined, "mid-line mention");
	assert.equal(splitTaggedThinking("```xml\n<thinking>\nexample\n</thinking>\n```"), undefined, "fenced example");
	assert.deepEqual(splitTaggedThinking("Intro\n<THINK>a</THINK>tail"), [
		{ kind: "text", text: "Intro\n" },
		{ kind: "thinking", body: "a", raw: "<THINK>a</THINK>", closed: true },
		{ kind: "text", text: "tail" },
	]);
	assert.deepEqual(splitTaggedThinking("<thought>\npartial"), [
		{ kind: "thinking", body: "\npartial", raw: "<thought>\npartial", closed: false },
	]);
	// A fence after the block is still respected.
	const segments = splitTaggedThinking("<thinking>x</thinking>\n```\n<thinking>\n```");
	assert.equal(segments?.filter((s) => s.kind === "thinking").length, 1);
});

test("tagged thinking in assistant text becomes a thought trail followed by the answer", () => {
	setColorMode("none");
	const transformer = makeThinkingTrailTransformer(() => true);
	const rendered = plainTrail(transformer(GEMINI_TEXT, assistant), 100).split("  \n");
	assert.equal(rendered[0], "✦ Thought trail");
	assert.match(rendered[1]!, /^╰─ ◇ The user wants the branch limited strictly to Anima 3\.8B changes/);
	assert.ok(!rendered.join("\n").includes("thinking>"), "no literal tags remain");
	assert.equal(rendered.at(-1), "I'll start by listing the commits.");

	assert.equal(
		makeThinkingTrailTransformer(() => false)(GEMINI_TEXT, assistant),
		GEMINI_TEXT,
		"trail off keeps Pi's stock rendering",
	);
	assert.equal(transformer("<thinking>\n\n</thinking>\nAnswer.", assistant), "Answer.", "empty block disappears");
	assert.equal(transformer(GEMINI_TEXT, { ...assistant, availableWidth: 5 }), GEMINI_TEXT, "too narrow: untouched");
});

test("an unclosed thinking tag is a trail while streaming and literal once final", () => {
	setColorMode("none");
	const transformer = makeThinkingTrailTransformer(() => true);
	const partial = "<thinking>\nStill reasoning about it";
	assert.equal(
		plainTrail(transformer(partial, { ...assistant, isStreaming: true })),
		"✦ Thought trail  \n╰─ ◇ Still reasoning about it",
	);
	assert.equal(transformer(partial, assistant), partial);
	assert.equal(buildTaggedThinkingTrail("No tags here."), undefined);
});

test("Pi's real assistant message renders tagged thinking as a trail", async (t) => {
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	setColorMode("none");
	const message = {
		role: "assistant",
		content: [{ type: "text", text: GEMINI_TEXT }],
		stopReason: "stop",
	};
	const transformer = makeThinkingTrailTransformer(() => true);
	const Component = AssistantMessageComponent as unknown as new (...args: unknown[]) => {
		render(width: number): string[];
	};
	const component = new Component(message, false, getMarkdownTheme(), "Thinking...", 1, [transformer]);
	const text = component.render(100).map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");
	if (!text.includes("Thought trail") && text.includes("<thinking>")) {
		t.skip("host does not pass markdown transformers to assistant messages");
		return;
	}
	assert.match(text, /✦ Thought trail\n ╰─ ◇ The user wants/);
	assert.doesNotMatch(text, /<\/?thinking>/);
	assert.match(text, /I'll start by listing the commits\./);
});

test("splitTaggedThinking handles CRLF fences, inner fenced code blocks, inline spans, and unclosed inner fences", () => {
	// 1. CRLF fenced code outside <thinking> must not leak fence state onto following real tag.
	const crlf = "```xml\r\n<thinking>\r\nfake\r\n</thinking>\r\n```\r\n<thinking>real</thinking>";
	const crlfSegs = splitTaggedThinking(crlf);
	assert.equal(crlfSegs?.filter((s) => s.kind === "thinking").length, 1);
	const crlfThink = crlfSegs?.find((s) => s.kind === "thinking");
	assert.equal(crlfThink?.kind === "thinking" ? crlfThink.body : undefined, "real");

	// 2. Backtick and tilde fences INSIDE <thinking> protect literal </thinking> examples.
	const innerBt = "<thinking>\ncheck:\n```xml\n</thinking>\n```\nstill thinking\n</thinking>\nAnswer";
	const btSegs = splitTaggedThinking(innerBt);
	assert.equal(btSegs?.length, 2);
	assert.equal(btSegs?.[0]?.kind, "thinking");
	if (btSegs?.[0]?.kind === "thinking") {
		assert.equal(btSegs[0].closed, true);
		assert.ok(btSegs[0].body.includes("still thinking"));
	}

	const innerTilde = "<thinking>\r\n~~~\r\n</thinking>\r\n~~~\r\nafter\r\n</thinking>";
	const tildeSegs = splitTaggedThinking(innerTilde);
	assert.equal(tildeSegs?.length, 1);
	if (tildeSegs?.[0]?.kind === "thinking") {
		assert.equal(tildeSegs[0].closed, true);
		assert.ok(tildeSegs[0].body.includes("after"));
	}

	// 3. 4-backtick fence containing a 3-backtick line stays open until 4 backticks close it.
	const fourBt = "<thinking>\n````\n```\n</thinking>\n````\ndone\n</thinking>";
	const fourSegs = splitTaggedThinking(fourBt);
	assert.equal(fourSegs?.length, 1);
	if (fourSegs?.[0]?.kind === "thinking") {
		assert.equal(fourSegs[0].closed, true);
		assert.ok(fourSegs[0].body.includes("done"));
	}

	// 4. Inline ```code``` on one line inside <thinking> does NOT open a fenced block (CommonMark §4.5).
	const inlineSpan = "<thinking>\nsee ```code``` here\n</thinking>\ntail";
	const inlineSegs = splitTaggedThinking(inlineSpan);
	assert.equal(inlineSegs?.length, 2);
	assert.equal(inlineSegs?.[0]?.kind === "thinking" && inlineSegs[0].closed, true);

	// 5. Unclosed inner fence swallows </thinking> so the thinking block stays unclosed.
	const unclosedFence = "<thinking>\n```\n</thinking>\nmore";
	const unclosedSegs = splitTaggedThinking(unclosedFence);
	assert.equal(unclosedSegs?.length, 1);
	assert.equal(unclosedSegs?.[0]?.kind === "thinking" && unclosedSegs[0].closed, false);

	// 6. Multiple thinking blocks in one message.
	const multi = "<thinking>one</thinking>\nmid\n<think>two</think>\nend";
	const multiSegs = splitTaggedThinking(multi);
	assert.equal(multiSegs?.filter((s) => s.kind === "thinking").length, 2);
});

test("buildThinkingTrail handles 150k backtick runs without stack overflow and keeps empty-tag narrow parity", () => {
	setColorMode("none");
	const huge = "a`".repeat(150_000);
	const trail = buildThinkingTrail(huge, 100);
	assert.ok(trail && trail.includes("✦ Thought trail"));
	assert.equal(buildTaggedThinkingTrail("<thinking></thinking>\nHi", 5), "Hi");
	assert.equal(buildTaggedThinkingTrail("<thinking>step</thinking>\nHi", 5), undefined);
});

test("splitTaggedThinking stays linear on large thinking blocks with late tilde or backtick fences", () => {
	const prefix = "a\n".repeat(40_000);
	for (const fence of ["~~~", "```"] as const) {
		const input = `<thinking>\n${prefix}${fence}\n</thinking>\n${fence}\n</thinking>\nAnswer`;
		const t0 = performance.now();
		const segments = splitTaggedThinking(input);
		const elapsedMs = performance.now() - t0;
		assert.equal(segments?.length, 2, `fence=${fence}`);
		assert.equal(segments?.[0]?.kind, "thinking");
		if (segments?.[0]?.kind === "thinking") {
			assert.equal(segments[0].closed, true);
			assert.ok(segments[0].body.includes(`${fence}\n</thinking>\n${fence}`));
		}
		assert.deepEqual(segments?.[1], { kind: "text", text: "\nAnswer" });
		assert.ok(
			elapsedMs < 1_000,
			`late ${fence} fence scan on 40k lines took ${elapsedMs.toFixed(1)}ms (expected linear time)`,
		);
	}
});

test("adjacent thinking tags share the line scan, including the final unterminated line", () => {
	const count = 120_000;
	const input = "<think>a</think><think>b</think>\n" + "<think>x</think>".repeat(count) + "tail";
	const start = performance.now();
	const segments = splitTaggedThinking(input);
	const elapsed = performance.now() - start;
	assert.equal(segments?.length, count + 4);
	assert.deepEqual(segments?.at(-1), { kind: "text", text: "tail" });
	assert.ok(elapsed < 1_000, `adjacent tag scan took ${elapsed.toFixed(1)}ms`);
});

test("large runs of tagged assistant blocks keep separate closings and ignored fenced examples", () => {
	const blocks = "<think>\ntext\n</think>\n".repeat(10_000);
	const segments = splitTaggedThinking(blocks + "<think>\n~~~\n</think>\n~~~\nend\n</think>");
	assert.equal(segments?.filter((part) => part.kind === "thinking").length, 10_001);
	const last = segments?.at(-1);
	assert.ok(last?.kind === "thinking" && last.closed);
	assert.equal(last.body, "\n~~~\n</think>\n~~~\nend\n");
});
