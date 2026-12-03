// Editor/Transcript Chrome, Standalone Extensions & Pack Hygiene
// Features covered: F10 (6), F12 (7), F13 (5) — Total: 18 tests.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionUIContext, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	assert256ColorOnly,
	assertIdentityCachedRender,
	assertLinesWithinWidth,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertNonMutatingRender,
	assertSgrBalancedOrReset,
	assertTruecolorOnly,
	assertZeroAnsi,
	makeMouseEvent,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	REPO_ROOT,
	copyPackageForCheck,
	createTempSandbox,
	getActiveSandboxCount,
	readMatrixConfig,
	runNodeWithHost,
	runNpmScript,
} from "./helpers/fixtures.ts";
import {
	CustomEditor,
	assertPrototypesStock,
	createPiHost,
	loadPackManifest,
	loadPackTheme,
	useFakeClock,
} from "./helpers/pi-harness.ts";
import type { FakeClock, PiHostDriver } from "./helpers/pi-harness.ts";

type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

function stripPiFakeCursor(lines: readonly string[]): string[] {
	return lines.map((line) => line.replace(/\x1b_pi:\/?fc\x07/g, ""));
}

function collectTsFilesRecursive(dir: string): string[] {
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectTsFilesRecursive(full));
		} else if (entry.isFile() && entry.name.endsWith(".ts")) {
			results.push(full);
		}
	}
	results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return results;
}

type SourceToken = {
	kind: "id" | "str" | "tpl" | "tplHead" | "tplMid" | "tplEnd" | "num" | "regex" | "punct";
	value: string;
	isMember?: boolean;
};

const CTRL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const REGEX_PREFIX_KEYWORDS = new Set([
	"return",
	"throw",
	"case",
	"in",
	"instanceof",
	"typeof",
	"void",
	"delete",
	"new",
	"yield",
	"await",
	"else",
	"do",
	"extends",
	"export",
	"default",
]);
const EXPR_BRACE_PREFIX_KEYWORDS = new Set([
	"return",
	"throw",
	"yield",
	"await",
	"of",
	"in",
	"instanceof",
	"typeof",
	"void",
	"delete",
	"case",
	"default",
]);
const NON_EXPR_BRACE_PUNCTS = new Set([";", "{", "}", ")", "]", "=>", ".", "?.", "++", "--"]);
const MULTI_CHAR_OPS = [
	">>>=",
	"===",
	"!==",
	">>=",
	"<<=",
	"**=",
	"&&=",
	"||=",
	"??=",
	">>>",
	"=>",
	"==",
	"!=",
	"<=",
	">=",
	"&&",
	"||",
	"??",
	"<<",
	">>",
	"**",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&=",
	"|=",
	"^=",
] as const;
const ID_RE = /[\p{ID_Start}$_][\p{ID_Continue}$]*/yu;
const NUM_RE =
	/(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)n?/y;

function isExprBrace(
	tokens: readonly SourceToken[],
	braceStack: readonly ("block" | "expr" | "tpl")[],
	regexAllowed: boolean,
): boolean {
	const prev = tokens[tokens.length - 1];
	if (!prev) return false;
	if (prev.kind === "tplHead" || prev.kind === "tplMid") return true;
	if (prev.kind === "id") return !prev.isMember && EXPR_BRACE_PREFIX_KEYWORDS.has(prev.value);
	if (prev.kind !== "punct") return false;
	if (prev.value === "!") return regexAllowed;
	if (prev.value === ":") {
		if (braceStack[braceStack.length - 1] === "expr") return true;
		const prev2 = tokens[tokens.length - 2];
		if (!prev2) return false;
		if (prev2.kind === "id" && !prev2.isMember && prev2.value === "default") return false;
		const prev3 = tokens[tokens.length - 3];
		if (prev3?.kind === "id" && !prev3.isMember && prev3.value === "case") return false;
		if (
			prev2.kind === "id" &&
			(!prev3 || (prev3.kind === "punct" && (prev3.value === ";" || prev3.value === "{" || prev3.value === "}")))
		) {
			return false;
		}
		return true;
	}
	return !NON_EXPR_BRACE_PUNCTS.has(prev.value);
}

function decodeEscape(source: string, pos: number): { text: string; next: number } {
	const ch = source[pos];
	if (ch === "\r" && source[pos + 1] === "\n") return { text: "", next: pos + 2 };
	if (ch === "\n" || ch === "\r") return { text: "", next: pos + 1 };
	if (ch === "x" && /^[0-9a-fA-F]{2}/.test(source.slice(pos + 1, pos + 3))) {
		return { text: String.fromCharCode(Number.parseInt(source.slice(pos + 1, pos + 3), 16)), next: pos + 3 };
	}
	if (ch === "u") {
		if (source[pos + 1] === "{") {
			const end = source.indexOf("}", pos + 2);
			if (end !== -1 && /^[0-9a-fA-F]+$/.test(source.slice(pos + 2, end))) {
				const cp = Number.parseInt(source.slice(pos + 2, end), 16);
				if (cp <= 0x10ffff) return { text: String.fromCodePoint(cp), next: end + 1 };
			}
		} else if (/^[0-9a-fA-F]{4}/.test(source.slice(pos + 1, pos + 5))) {
			return { text: String.fromCharCode(Number.parseInt(source.slice(pos + 1, pos + 5), 16)), next: pos + 5 };
		}
	}
	return { text: ch ?? "", next: pos + 1 };
}

function tokenizeSource(source: string): SourceToken[] {
	const tokens: SourceToken[] = [];
	const braceStack: Array<"block" | "expr" | "tpl"> = [];
	const parenStack: Array<"ctrl" | "expr"> = [];
	const len = source.length;
	let i = 0;
	let regexAllowed = true;

	if (source.startsWith("#!")) {
		const nl = source.indexOf("\n");
		if (nl === -1) return tokens;
		i = nl + 1;
	}

	const scanTemplateChunk = (isStart: boolean): void => {
		let value = "";
		while (i < len) {
			const ch = source[i]!;
			if (ch === "\\") {
				if (i + 1 >= len) {
					i = len;
					break;
				}
				const esc = decodeEscape(source, i + 1);
				value += esc.text;
				i = esc.next;
				continue;
			}
			if (ch === "`") {
				i += 1;
				tokens.push({ kind: isStart ? "tpl" : "tplEnd", value });
				regexAllowed = false;
				return;
			}
			if (ch === "$" && source[i + 1] === "{") {
				i += 2;
				tokens.push({ kind: isStart ? "tplHead" : "tplMid", value });
				braceStack.push("tpl");
				regexAllowed = true;
				return;
			}
			value += ch;
			i += 1;
		}
	};

	while (i < len) {
		const ch = source[i]!;
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\ufeff") {
			i += 1;
			continue;
		}
		if (ch === "/" && source[i + 1] === "/") {
			i += 2;
			while (i < len && source[i] !== "\n" && source[i] !== "\r") i += 1;
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			const close = source.indexOf("*/", i + 2);
			i = close === -1 ? len : close + 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			const quote = ch;
			i += 1;
			let value = "";
			while (i < len) {
				const c = source[i]!;
				if (c === quote) {
					i += 1;
					break;
				}
				if (c === "\\") {
					if (i + 1 >= len) {
						i = len;
						break;
					}
					const esc = decodeEscape(source, i + 1);
					value += esc.text;
					i = esc.next;
					continue;
				}
				if (c === "\n" || c === "\r") break;
				value += c;
				i += 1;
			}
			tokens.push({ kind: "str", value });
			regexAllowed = false;
			continue;
		}
		if (ch === "`") {
			i += 1;
			scanTemplateChunk(true);
			continue;
		}
		if (ch === "/" && regexAllowed) {
			i += 1;
			let inCharClass = false;
			while (i < len) {
				const c = source[i]!;
				if (c === "\\" && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c === "\n" || c === "\r") break;
				if (inCharClass) {
					if (c === "]") inCharClass = false;
					i += 1;
					continue;
				}
				if (c === "[") {
					inCharClass = true;
					i += 1;
					continue;
				}
				if (c === "/") {
					i += 1;
					while (i < len && /[a-zA-Z]/.test(source[i]!)) i += 1;
					break;
				}
				i += 1;
			}
			tokens.push({ kind: "regex", value: "" });
			regexAllowed = false;
			continue;
		}
		if ((ch >= "0" && ch <= "9") || (ch === "." && source[i + 1] !== undefined && source[i + 1]! >= "0" && source[i + 1]! <= "9")) {
			NUM_RE.lastIndex = i;
			const match = NUM_RE.exec(source);
			if (match) {
				tokens.push({ kind: "num", value: match[0] });
				i = NUM_RE.lastIndex;
				regexAllowed = false;
				continue;
			}
		}
		if (ch === "#") {
			i += 1;
			ID_RE.lastIndex = i;
			const match = ID_RE.exec(source);
			const value = match ? `#${match[0]}` : "#";
			if (match) i = ID_RE.lastIndex;
			tokens.push({ kind: "id", value });
			regexAllowed = false;
			continue;
		}
		ID_RE.lastIndex = i;
		const idMatch = ID_RE.exec(source);
		if (idMatch) {
			const prev = tokens[tokens.length - 1];
			const isMemberName = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
			const value = idMatch[0];
			tokens.push({ kind: "id", value, isMember: isMemberName });
			i = ID_RE.lastIndex;
			regexAllowed = !isMemberName && REGEX_PREFIX_KEYWORDS.has(value);
			continue;
		}
		if (ch === "(") {
			const prev = tokens[tokens.length - 1];
			parenStack.push(
				prev?.kind === "id" && !prev.isMember && CTRL_PAREN_KEYWORDS.has(prev.value) ? "ctrl" : "expr",
			);
			tokens.push({ kind: "punct", value: "(" });
			i += 1;
			regexAllowed = true;
			continue;
		}
		if (ch === ")") {
			const kind = parenStack.pop();
			tokens.push({ kind: "punct", value: ")" });
			i += 1;
			regexAllowed = kind === "ctrl";
			continue;
		}
		if (ch === "{") {
			braceStack.push(isExprBrace(tokens, braceStack, regexAllowed) ? "expr" : "block");
			tokens.push({ kind: "punct", value: "{" });
			i += 1;
			regexAllowed = true;
			continue;
		}
		if (ch === "}") {
			const kind = braceStack.pop();
			i += 1;
			if (kind === "tpl") {
				scanTemplateChunk(false);
			} else {
				tokens.push({ kind: "punct", value: "}" });
				regexAllowed = kind !== "expr";
			}
			continue;
		}
		if (ch === "]") {
			tokens.push({ kind: "punct", value: "]" });
			i += 1;
			regexAllowed = false;
			continue;
		}
		if (ch === "!" && source[i + 1] !== "=") {
			tokens.push({ kind: "punct", value: "!" });
			i += 1;
			continue;
		}
		if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
			tokens.push({ kind: "punct", value: source.slice(i, i + 2) });
			i += 2;
			regexAllowed = false;
			continue;
		}
		if (ch === "?" && source[i + 1] === "." && !(source[i + 2] !== undefined && source[i + 2]! >= "0" && source[i + 2]! <= "9")) {
			tokens.push({ kind: "punct", value: "?." });
			i += 2;
			regexAllowed = false;
			continue;
		}
		if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
			tokens.push({ kind: "punct", value: "..." });
			i += 3;
			regexAllowed = true;
			continue;
		}
		if (ch === ".") {
			tokens.push({ kind: "punct", value: "." });
			i += 1;
			regexAllowed = false;
			continue;
		}
		let matchedOp: string | undefined;
		for (const op of MULTI_CHAR_OPS) {
			if (source.startsWith(op, i)) {
				matchedOp = op;
				break;
			}
		}
		if (matchedOp) {
			tokens.push({ kind: "punct", value: matchedOp });
			i += matchedOp.length;
			regexAllowed = true;
			continue;
		}
		tokens.push({ kind: "punct", value: ch });
		i += 1;
		regexAllowed = true;
	}
	return tokens;
}

function extractModuleSpecifiers(source: string): string[] {
	const tokens = tokenizeSource(source);
	const specs: string[] = [];

	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok.kind !== "id" || tok.isMember) continue;

		if (tok.value === "import") {
			const next = tokens[i + 1];
			if (!next) continue;
			if (next.kind === "str") {
				specs.push(next.value);
				i += 1;
				continue;
			}
			if (next.kind === "punct" && next.value === ".") continue;
			if (next.kind === "punct" && next.value === "(") {
				let j = i + 2;
				let openParens = 0;
				while (tokens[j]?.kind === "punct" && tokens[j]!.value === "(") {
					openParens += 1;
					j += 1;
				}
				const arg = tokens[j];
				if (arg && (arg.kind === "str" || arg.kind === "tpl")) {
					j += 1;
					while (openParens > 0 && tokens[j]?.kind === "punct" && tokens[j]!.value === ")") {
						openParens -= 1;
						j += 1;
					}
					const closer = tokens[j];
					if (openParens === 0 && closer?.kind === "punct" && (closer.value === ")" || closer.value === ",")) {
						specs.push(arg.value);
						i = j;
					}
				}
				continue;
			}

			// Static ES/TS import clause (single-line or multi-line, value or type)
			let j = i + 1;
			let braceDepth = 0;
			while (j < tokens.length) {
				const cur = tokens[j]!;
				if (braceDepth === 0 && cur.kind === "punct" && (cur.value === ";" || cur.value === "=")) {
					break;
				}
				if (cur.kind === "punct" && cur.value === "{") {
					braceDepth += 1;
				} else if (cur.kind === "punct" && cur.value === "}" && braceDepth > 0) {
					braceDepth -= 1;
				} else if (
					braceDepth === 0 &&
					cur.kind === "id" &&
					!cur.isMember &&
					cur.value === "from" &&
					tokens[j + 1]?.kind === "str"
				) {
					specs.push(tokens[j + 1]!.value);
					i = j + 1;
					break;
				}
				j += 1;
			}
			continue;
		}

		if (tok.value === "export") {
			let j = i + 1;
			if (tokens[j]?.kind === "id" && !tokens[j]!.isMember && tokens[j]!.value === "type") {
				j += 1;
			}
			const clauseStart = tokens[j];
			if (!clauseStart || clauseStart.kind !== "punct") continue;
			if (clauseStart.value === "*") {
				j += 1;
				if (tokens[j]?.kind === "id" && !tokens[j]!.isMember && tokens[j]!.value === "as") {
					j += 2;
				}
				if (tokens[j]?.kind === "id" && !tokens[j]!.isMember && tokens[j]!.value === "from" && tokens[j + 1]?.kind === "str") {
					specs.push(tokens[j + 1]!.value);
					i = j + 1;
				}
				continue;
			}
			if (clauseStart.value === "{") {
				let braceDepth = 1;
				j += 1;
				while (j < tokens.length && braceDepth > 0) {
					const cur = tokens[j]!;
					if (cur.kind === "punct" && cur.value === "{") braceDepth += 1;
					else if (cur.kind === "punct" && cur.value === "}") braceDepth -= 1;
					j += 1;
				}
				if (
					braceDepth === 0 &&
					tokens[j]?.kind === "id" &&
					!tokens[j]!.isMember &&
					tokens[j]!.value === "from" &&
					tokens[j + 1]?.kind === "str"
				) {
					specs.push(tokens[j + 1]!.value);
					i = j + 1;
				}
			}
		}
	}

	return specs;
}

function isExistingFile(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function resolveRelativeTsModule(fromFile: string, specifier: string): string | null {
	const base = resolve(dirname(fromFile), specifier);
	const candidates = [base, `${base}.ts`, join(base, "index.ts")];
	if (base.endsWith(".js")) {
		candidates.unshift(`${base.slice(0, -3)}.ts`);
	}
	for (const candidate of candidates) {
		if (isExistingFile(candidate)) return candidate;
	}
	return null;
}

function parseTarballContents(combinedOutput: string): string[] {
	const lines = combinedOutput.split(/\r?\n/);
	const files: string[] = [];
	let inContents = false;
	for (const line of lines) {
		if (line.includes("Tarball Contents")) {
			inContents = true;
			continue;
		}
		if (line.includes("Tarball Details")) {
			inContents = false;
			continue;
		}
		if (!inContents) continue;
		const m = /^npm notice\s+\S+\s+(.+)$/.exec(line);
		if (m) {
			files.push(m[1]!.trim());
		}
	}
	return files;
}

// ---------------------------------------------------------------------------
// Feature F10 — Editor Chrome, Transcript Chrome & Live Streaming Context (6 tests)
// ---------------------------------------------------------------------------

test("PolishedEditor frames Pi Editor with metadata, bash mode (!cmd), mouse hit-testing, and identity cache", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
			thinkingLevel: "high",
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const editor = driver.createEditor({ text: "hello world" });
		const normalLines = editor.render(80);
		const plain = normalLines.map(stripAnsi);

		assertLinesWithinWidth(normalLines, 80, "PolishedEditor normal");
		assertNoNaNInAnsi(normalLines, "PolishedEditor normal");
		assertNoHostileControls(stripPiFakeCursor(normalLines), { label: "PolishedEditor normal" });
		assertTruecolorOnly(normalLines, "PolishedEditor normal");

		assert.match(plain[0]!, /^─{80}$/, "top border is 80-col horizontal rule");
		assert.match(plain[plain.length - 1]!, /^─{80}$/, "bottom border is 80-col horizontal rule");

		const bodyRow = plain.findIndex((line) => line.includes("hello world"));
		const metaRow = plain.findIndex((line) => line.includes("claude-sonnet-4-6"));
		assert.ok(bodyRow >= 2, `bodyRow >= 2, got ${bodyRow}`);
		assert.ok(plain[bodyRow]!.startsWith("│ "), "body row has Sakura left rail");
		assert.ok(metaRow > bodyRow && metaRow < plain.length - 1, `metaRow between body and bottom rule: ${metaRow}`);
		assert.ok(plain[metaRow]!.startsWith("│ "), "metadata row has Sakura left rail");
		assert.ok(plain[metaRow]!.includes("claude-sonnet-4-6"));
		assert.ok(plain[metaRow]!.includes("Anthropic"));
		assert.ok(plain[metaRow]!.includes("high"));

		assertIdentityCachedRender(editor, 80, "PolishedEditor static");
		assertNonMutatingRender(editor, 80, 60, "PolishedEditor non-mutating");

		// Re-sync layout width to 80 before hit-testing mouse events
		editor.render(80);
		const textStartCol = plain[bodyRow]!.indexOf("hello world");
		assert.ok(textStartCol >= 2);

		const topClick = editor.handleMouse?.(
			makeMouseEvent({ type: "click", button: "left", x: 10, y: 0, width: 80, height: normalLines.length }),
		);
		const railClick = editor.handleMouse?.(
			makeMouseEvent({ type: "click", button: "left", x: 0, y: bodyRow, width: 80, height: normalLines.length }),
		);
		const metaClick = editor.handleMouse?.(
			makeMouseEvent({ type: "click", button: "left", x: 10, y: metaRow, width: 80, height: normalLines.length }),
		);
		assert.equal(topClick, undefined, "top border click ignored");
		assert.equal(railClick, undefined, "left rail click ignored");
		assert.equal(metaClick, undefined, "metadata row click ignored");

		const bodyClick = editor.handleMouse?.(
			makeMouseEvent({
				type: "click",
				button: "left",
				x: textStartCol + 4,
				y: bodyRow,
				width: 80,
				height: normalLines.length,
			}),
		);
		assert.equal(bodyClick?.handled, true, "body click is handled by editor");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 }, "body click positions cursor at col 4");

		editor.setText("!git status");
		const bashLines = editor.render(80);
		assertLinesWithinWidth(bashLines, 80, "PolishedEditor bash");
		assertNoNaNInAnsi(bashLines, "PolishedEditor bash");
		const bashFg = driver.ctx.ui.theme.getFgAnsi("bashMode");
		assert.ok(bashFg.length > 0, "bashMode foreground ANSI non-empty");
		assert.ok(bashLines[0]!.includes(bashFg), "bash mode recolors top border");
		assert.ok(bashLines[bashLines.length - 1]!.includes(bashFg), "bash mode recolors bottom border");
		assert.ok(bashLines[bodyRow]!.includes(bashFg), "bash mode recolors body rail");
		assert.notEqual(bashLines[0], normalLines[0]);

		editor.setText("back to prompt");
		const revertedLines = editor.render(80);
		assert.equal(revertedLines[0]!.includes(bashFg), false, "leaving bash mode removes bashMode color");
		assert.equal(revertedLines[0], normalLines[0], "leaving bash mode restores normal Sakura gradient border");

		// Pi 1.7.0 thinking_level_select (high -> xhigh -> max -> off) & model_select live editor metadata updates
		for (const level of ["xhigh", "max", "off"] as const) {
			driver.setThinkingLevel(level);
			await driver.emit("thinking_level_select", { thinkingLevel: level });
			const levelLines = editor.render(80);
			assertLinesWithinWidth(levelLines, 80, `PolishedEditor thinking ${level}`);
			assertNoNaNInAnsi(levelLines, `PolishedEditor thinking ${level}`);
			const levelMetaRaw = levelLines.at(-2) ?? "";
			const levelMetaPlain = stripAnsi(levelMetaRaw);
			if (level === "off") {
				assert.equal(
					/\b(?:high|xhigh|max|off)\b/.test(levelMetaPlain),
					false,
					`thinking level 'off' must be omitted from metadata row: ${levelMetaPlain}`,
				);
			} else {
				assert.ok(levelMetaPlain.includes(level), `metadata row shows ${level}: ${levelMetaPlain}`);
				assertTruecolorOnly(levelMetaRaw, `PolishedEditor thinking ${level} truecolor`);
			}
		}

		driver.setModel({ provider: "openai", id: "gpt-5", contextWindow: 128_000 });
		await driver.emit("model_select", { model: driver.ctx.model });
		const swappedModelLines = editor.render(80);
		assertLinesWithinWidth(swappedModelLines, 80, "PolishedEditor model_select");
		assertNoNaNInAnsi(swappedModelLines, "PolishedEditor model_select");
		const swappedMetaPlain = stripAnsi(swappedModelLines.at(-2) ?? "");
		assert.ok(
			swappedMetaPlain.includes("gpt-5") && swappedMetaPlain.includes("OpenAI"),
			`model_select updates editor metadata to OpenAI/gpt-5: ${swappedMetaPlain}`,
		);
		assert.equal(swappedMetaPlain.includes("claude-sonnet-4-6"), false, "stale model name cleared");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F10-1");
	assert.equal(getActiveSandboxCount(), 0, "F10-1 zero leaked sandboxes");
});

test("WrappedPolishedEditor composes foreign custom editor with Vim mode, autocomplete rows, mouse capture, and shutdown restore", async () => {
	class ForeignVimEditor extends CustomEditor {
		showPopup = true;
		readonly mouseLog: TuiMouseEvent[] = [];

		getMode(): string {
			return "NORMAL";
		}

		override render(width: number): string[] {
			const base = [...super.render(width)];
			if (this.showPopup) {
				base.push("  /zentui  Configure Zentui", "  /sakura-matrix  Matrix");
			}
			return base;
		}

		override handleMouse(ev: TuiMouseEvent): TuiMouseEventResult | undefined {
			this.mouseLog.push(ev);
			if (ev.type === "press" && ev.button === "left") {
				return { handled: true, capture: true };
			}
			if (ev.type === "drag" || ev.type === "release") {
				return { handled: true };
			}
			return super.handleMouse(ev);
		}
	}

	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			model: { provider: "openai", id: "gpt-5", contextWindow: 128_000 },
			thinkingLevel: "medium",
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});

		let lastForeign: ForeignVimEditor | undefined;
		const foreignFactory: EditorFactory = (tui, theme, kb) => {
			const inst = new ForeignVimEditor(tui, theme, kb);
			lastForeign = inst;
			return inst;
		};

		driver.ctx.ui.setEditorComponent(foreignFactory);
		await driver.startSession("startup");
		assert.notStrictEqual(driver.editorFactory, foreignFactory, "zentui wraps foreign editor factory");

		const wrapped = driver.createEditor({ text: "edit me" });
		assert.ok(lastForeign, "foreign editor instantiated");

		const lines = wrapped.render(80);
		const plain = lines.map(stripAnsi);
		assertLinesWithinWidth(lines, 80, "WrappedPolishedEditor");
		assertNoNaNInAnsi(lines, "WrappedPolishedEditor");
		assertNoHostileControls(stripPiFakeCursor(lines), { label: "WrappedPolishedEditor" });

		assert.match(plain[0]!, /^─{80}$/);
		const bodyRow = plain.findIndex((line) => line.includes("edit me"));
		assert.ok(bodyRow >= 2 && plain[bodyRow]!.startsWith("│ "));

		const metaRow = plain.findIndex((line) => line.includes("gpt-5"));
		assert.ok(metaRow > bodyRow);
		assert.ok(plain[metaRow]!.includes("OpenAI"));
		assert.ok(plain[metaRow]!.includes("medium"));
		assert.ok(plain[metaRow]!.includes("NORMAL"), "right-aligned Vim mode rendered in metadata row");

		const bottomRuleRow = plain.findIndex((line, idx) => idx > metaRow && /^─{80}$/.test(line));
		assert.ok(bottomRuleRow > metaRow, "bottom border exists after metadata row");

		const popupRows = plain.slice(bottomRuleRow + 1);
		assert.ok(popupRows.some((r) => r.includes("/zentui")), "trailing autocomplete row /zentui rendered below border");
		assert.ok(
			popupRows.some((r) => r.includes("/sakura-matrix")),
			"trailing autocomplete row /sakura-matrix rendered below border",
		);
		for (const popupRow of popupRows) {
			assert.equal(popupRow.startsWith("│ "), false, "autocomplete rows sit outside Sakura body rail");
		}

		assertIdentityCachedRender(wrapped, 80, "WrappedPolishedEditor static");
		assertNonMutatingRender(wrapped, 80, 60, "WrappedPolishedEditor non-mutating");

		wrapped.render(80);
		const pressRes = wrapped.handleMouse?.(
			makeMouseEvent({ type: "press", button: "left", x: 5, y: bodyRow, width: 80, height: lines.length }),
		);
		assert.equal(pressRes?.handled, true);
		assert.equal(pressRes?.capture, true);

		const dragRes = wrapped.handleMouse?.(
			makeMouseEvent({ type: "drag", button: "left", x: 0, y: 0, width: 80, height: lines.length }),
		);
		assert.equal(dragRes?.handled, true, "captured drag on top border forwards to inner editor");

		const releaseRes = wrapped.handleMouse?.(
			makeMouseEvent({ type: "release", button: "left", x: 0, y: 0, width: 80, height: lines.length }),
		);
		assert.equal(releaseRes?.handled, true, "captured release forwards to inner editor");
		assert.deepEqual(
			lastForeign.mouseLog.map((e) => e.type),
			["press", "drag", "release"],
		);

		const uncapturedClick = wrapped.handleMouse?.(
			makeMouseEvent({ type: "click", button: "left", x: 0, y: 0, width: 80, height: lines.length }),
		);
		assert.equal(uncapturedClick, undefined, "post-release border click is ignored");
		assert.equal(lastForeign.mouseLog.length, 3, "post-release click does not forward to foreign editor");

		await driver.shutdownSession("quit");
		assert.strictEqual(driver.editorFactory, foreignFactory, "shutdown restores foreign editor factory");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F10-2");
	assert.equal(getActiveSandboxCount(), 0, "F10-2 zero leaked sandboxes");
});

test("Shell-call ToolRenderer formats bash and powershell headers with syntax highlighting, timeout, expand toggle, and non-shell passthrough", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");
		assert.ok(driver.toolRendererCount >= 1, "registers shell tool renderer");

		const bashTool = driver.createToolExecution({
			toolName: "bash",
			useBashToolDefinition: true,
			args: {
				command: Array.from({ length: 7 }, (_, i) => `echo cmd_step_${i + 1}`).join("\n"),
				timeout: 15,
			},
			started: true,
			argsComplete: true,
			result: { content: [{ type: "text", text: "done_ok" }], isError: false },
			expanded: false,
		});

		const collapsed = bashTool.render(80);
		assertLinesWithinWidth(collapsed, 80, "F10-3 bash collapsed");
		assertNoNaNInAnsi(collapsed, "F10-3 bash collapsed");
		assertNoHostileControls(collapsed, { label: "F10-3 bash collapsed" });
		const collapsedPlain = stripAnsi(collapsed.join("\n"));
		assert.ok(collapsedPlain.includes("❯"), "collapsed bash shows ❯ prompt");
		assert.ok(collapsedPlain.includes("cmd_step_1"), "collapsed bash shows first command line");
		assert.match(collapsedPlain, /… \+\d+ lines?/, "collapsed 7-line bash command shows overflow indicator");
		assert.equal(collapsedPlain.includes("cmd_step_7"), false, "collapsed bash hides line 7");

		const cmdStep1Raw = collapsed.find((line) => stripAnsi(line).includes("cmd_step_1"));
		assert.ok(cmdStep1Raw, "collapsed bash contains cmd_step_1 row");
		const echoIdx = cmdStep1Raw.indexOf("echo");
		const argIdx = cmdStep1Raw.indexOf("cmd_step_1");
		assert.ok(echoIdx >= 0 && argIdx > echoIdx, "cmd_step_1 row contains echo followed by cmd_step_1");
		const betweenEchoAndArg = cmdStep1Raw.slice(echoIdx + "echo".length, argIdx);
		assert.ok(
			betweenEchoAndArg.includes("\x1b["),
			`command tokens must be syntax-highlighted between 'echo' and 'cmd_step_1', got slice ${JSON.stringify(betweenEchoAndArg)}`,
		);

		bashTool.setExpanded(true);
		const expanded = bashTool.render(80);
		assertLinesWithinWidth(expanded, 80, "F10-3 bash expanded");
		const expandedPlain = stripAnsi(expanded.join("\n"));
		assert.ok(expandedPlain.includes("cmd_step_7"), "expanded bash shows all 7 command lines");
		assert.ok(expandedPlain.includes("(timeout 15s)"), "expanded bash displays timeout annotation on final line");
		assert.equal(expandedPlain.includes("… +"), false, "expanded bash omits overflow indicator");

		const singleLineBash = driver.createToolExecution({
			toolName: "bash",
			useBashToolDefinition: true,
			args: { command: "echo quick_check", timeout: 15 },
			started: true,
			argsComplete: true,
			result: { content: [{ type: "text", text: "ok" }], isError: false },
			expanded: false,
		});
		const singlePlain = stripAnsi(singleLineBash.render(80).join("\n"));
		assert.ok(singlePlain.includes("echo quick_check (timeout 15s)"), "single-line bash displays timeout inline");

		const psTool = driver.createToolExecution({
			toolName: "powershell",
			toolDefinition: {
				renderCall: () => ({ render: () => ["native ps"], invalidate() {} }),
			},
			args: { command: "Get-ChildItem -Force" },
			started: true,
			argsComplete: true,
		});
		const psLines = psTool.render(80);
		assertLinesWithinWidth(psLines, 80, "F10-3 powershell");
		const psPlain = stripAnsi(psLines.join("\n"));
		assert.ok(psPlain.includes("PS>"), `PowerShell prompt PS> rendered: ${psPlain}`);
		assert.ok(psPlain.includes("Get-ChildItem -Force"));

		const baseReadDef: ToolRenderers = {
			renderCall: () => ({ render: () => ["read call"], invalidate() {} }),
		};
		const resolvedRead = driver.resolveToolRenderer("read", () => baseReadDef);
		assert.strictEqual(resolvedRead, baseReadDef, "non-shell tools pass through untouched");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F10-3");
	assert.equal(getActiveSandboxCount(), 0, "F10-3 zero leaked sandboxes");
});

test("Thinking-trail MarkdownTransformer and hidden thinking label style assistant thinking blocks, inline tags, and disable cleanly", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		assert.ok(driver.markdownTransformerCount >= 1, "thinking-trail transformer registered");
		assert.ok(driver.hiddenThinkingLabel !== undefined, "hiddenThinkingLabel set on startup");
		assert.equal(stripAnsi(driver.hiddenThinkingLabel!), "✦ Thought");
		assertTruecolorOnly(driver.hiddenThinkingLabel!, "F10-4 hiddenThinkingLabel");

		const hiddenMsg = driver.createAssistantMessage(
			{ thinking: "Secret reasoning step.", text: "Visible answer." },
			{ hideThinkingBlock: true },
		);
		const hiddenLines = hiddenMsg.render(80);
		assertLinesWithinWidth(hiddenLines, 80, "F10-4 hidden thinking");
		assertNoHostileControls(hiddenLines, { allowOsc133: true, label: "F10-4 hidden thinking" });
		const hiddenPlain = stripAnsi(hiddenLines.join("\n"));
		assert.ok(hiddenPlain.includes("✦ Thought"), "shows styled hidden thinking label");
		assert.ok(hiddenPlain.includes("Visible answer."), "shows visible assistant text");
		assert.equal(hiddenPlain.includes("Secret reasoning step."), false, "hides secret thinking content");

		const trailMd = driver.createThinkingMarkdown(
			"Inspect package manifest\nextra detail\n\nVerify Pi 1.7.0 contracts\n\nRun checks",
			{ messageType: "assistant-thinking" },
		);
		const trailLines = trailMd.render(80);
		assertLinesWithinWidth(trailLines, 80, "F10-4 assistant-thinking trail");
		assertNoNaNInAnsi(trailLines, "F10-4 assistant-thinking trail");
		const trailPlain = stripAnsi(trailLines.join("\n"));
		assert.ok(trailPlain.includes("✦ Thought trail · 3 steps"), `trail header: ${trailPlain}`);
		assert.ok(trailPlain.includes("├─ ◇ Inspect package manifest"));
		assert.ok(trailPlain.includes("├─ ◇ Verify Pi 1.7.0 contracts"));
		assert.ok(trailPlain.includes("╰─ ◇ Run checks"));

		const inlineReply = driver.createAssistantMessage({
			text: "<thinking>\nFirst check\n\nSecond check\n</thinking>\n\nFinal answer here.",
		});
		const replyLines = inlineReply.render(80);
		assertLinesWithinWidth(replyLines, 80, "F10-4 inline thinking");
		assertNoHostileControls(replyLines, { allowOsc133: true, label: "F10-4 inline thinking" });
		const replyPlain = stripAnsi(replyLines.join("\n"));
		assert.ok(replyPlain.includes("✦ Thought trail · 2 steps"), `inline trail header: ${replyPlain}`);
		assert.ok(replyPlain.includes("First check"));
		assert.ok(replyPlain.includes("Second check"));
		assert.ok(replyPlain.includes("Final answer here."));
		assert.equal(replyPlain.includes("<thinking>"), false, "strips opening <thinking> tag");
		assert.equal(replyPlain.includes("</thinking>"), false, "strips closing </thinking> tag");

		await driver.runCommand("zentui", "thinking-trail off");
		const passthrough = driver.applyMarkdownTransformers("Step one\n\nStep two", {
			messageType: "assistant-thinking",
			availableWidth: 80,
		});
		assert.equal(passthrough, "Step one\n\nStep two", "disabling thinking-trail passes markdown through unchanged");

		await driver.shutdownSession("quit");
		assert.equal(driver.hiddenThinkingLabel, undefined, "shutdown clears hiddenThinkingLabel");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F10-4");
	assert.equal(getActiveSandboxCount(), 0, "F10-4 zero leaked sandboxes");
});

test("UserMessageComponent preserves OSC 133 markers with rail, and ToolExecutionComponent frames running/complete/failed cards with diff stats and click-to-expand", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const userMsg = driver.createUserMessage("Refactor footer caching cleanly");
		const userLines = userMsg.render(80);
		assertLinesWithinWidth(userLines, 80, "F10-5 userMsg");
		assertNoNaNInAnsi(userLines, "F10-5 userMsg");
		assertNoHostileControls(userLines, { allowOsc133: true, label: "F10-5 userMsg" });
		assertIdentityCachedRender(userMsg, 80, "F10-5 userMsg identity");

		assert.ok(
			userLines.some((line) => line.startsWith("\x1b]133;A\x07")),
			"preserves leading OSC 133;A prompt-start marker",
		);
		assert.ok(
			userLines.some((line) => line.startsWith("\x1b]133;B\x07\x1b]133;C\x07")),
			"preserves leading OSC 133;B/C markers",
		);
		for (const line of userLines) {
			const oscIdx = line.indexOf("\x1b]133;");
			if (oscIdx !== -1) {
				assert.equal(line.slice(0, oscIdx).includes("│"), false, "no rail character placed before OSC 133 marker");
			}
		}
		const userPlain = userLines.map(stripAnsi);
		assert.ok(
			userPlain.includes("─".repeat(79)),
			"user message hairline reserves 1 col for default fullscreen auto scrollbar",
		);
		assert.ok(
			userPlain.some((line) => line.startsWith("│ ") && line.includes("Refactor footer caching cleanly")),
			"user message body row starts with │ rail",
		);

		const tool = driver.createToolExecution({
			toolName: "edit_file",
			toolDefinition: {
				renderResult(res, { expanded }) {
					const rawText = res.content
						.filter((block): block is { type: "text"; text: string } => block.type === "text")
						.map((block) => block.text)
						.join("\n");
					const allLines = rawText.split("\n");
					const visible = expanded ? allLines : [...allLines.slice(0, 3), `… +${Math.max(0, allLines.length - 3)} lines`];
					return {
						render: () => visible,
						invalidate() {},
					};
				},
			},
			args: { path: "app.ts" },
			started: true,
			argsComplete: true,
		});
		const runningLines = tool.render(80);
		assertLinesWithinWidth(runningLines, 80, "F10-5 running tool");
		const runningTop = stripAnsi(runningLines.find((line) => stripAnsi(line).startsWith("╭─")) ?? "");
		assert.ok(runningTop.includes("◆ EDIT FILE") && runningTop.includes("RUNNING"), `running header: ${runningTop}`);

		tool.updateResult(
			{
				content: [
					{
						type: "text",
						text: Array.from({ length: 12 }, (_, i) => `out-line-${i + 1}`).join("\n"),
					},
				],
				details: {
					diff: "--- a/app.ts\n+++ b/app.ts\n@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n",
				},
				isError: false,
			},
			false,
		);
		const completeLines = tool.render(80);
		assertLinesWithinWidth(completeLines, 80, "F10-5 complete tool");
		assertNoNaNInAnsi(completeLines, "F10-5 complete tool");
		assertNoHostileControls(completeLines, { label: "F10-5 complete tool" });
		for (const line of completeLines) {
			assertSgrBalancedOrReset(line, "F10-5 tool complete SGR");
		}
		assertIdentityCachedRender(tool, 80, "F10-5 tool complete identity");

		assert.equal(completeLines[0], "", "line 0 is leading blank spacing row");
		const completePlain = completeLines.map(stripAnsi);
		const topFrame = completePlain[1]!;
		assert.equal(topFrame.length, 79, "tool card reserves 1 col for default fullscreen auto scrollbar");
		assert.ok(topFrame.startsWith("╭─") && topFrame.endsWith("╮"), `top frame: ${topFrame}`);
		assert.ok(topFrame.includes("✓ EDIT FILE"), `complete title: ${topFrame}`);
		assert.ok(topFrame.includes("+2") && topFrame.includes("−1"), `diff stats +2 −1: ${topFrame}`);
		assert.ok(topFrame.includes("COMPLETE"), `complete badge: ${topFrame}`);
		assert.match(completePlain[completePlain.length - 1]!, /^╰─{77}╯$/, "bottom rounded frame aligned to 79 cols");

		const bodyRows = completePlain.slice(2, -1);
		assert.ok(bodyRows.length > 0);
		for (const row of bodyRows) {
			assert.ok(row.startsWith("┃ ") && row.endsWith("│"), `framed body row: ${JSON.stringify(row)}`);
		}
		assert.equal(completePlain.join("\n").includes("out-line-12"), false, "collapsed tool card hides out-line-12");

		const borderClick = tool.handleMouse?.(
			makeMouseEvent({ type: "click", button: "left", x: 10, y: 1, width: 80, height: completeLines.length }),
		);
		assert.equal(borderClick, undefined, "click on top border is ignored");

		const bodyY = completePlain.findIndex((line) => line.includes("out-line-1"));
		assert.ok(bodyY >= 3, `expected result body row >= 3, got ${bodyY}`);
		const bodyClick = tool.handleMouse?.(
			makeMouseEvent({ type: "click", button: "left", x: 6, y: bodyY, width: 80, height: completeLines.length }),
		);
		assert.equal(bodyClick?.handled, true, "click on body row toggles expansion");
		const expandedPlain = tool.render(80).map(stripAnsi).join("\n");
		assert.ok(expandedPlain.includes("out-line-12"), "expanded tool card reveals out-line-12");

		tool.updateResult({ content: [{ type: "text", text: "ENOENT" }], isError: true }, false);
		const failedLines = tool.render(80);
		const failedTop = stripAnsi(failedLines.find((line) => stripAnsi(line).startsWith("╭─")) ?? "");
		assert.ok(failedTop.includes("× EDIT FILE") && failedTop.includes("FAILED"), `failed header: ${failedTop}`);
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F10-5");
	assert.equal(getActiveSandboxCount(), 0, "F10-5 zero leaked sandboxes");
});

test("ModelSelectorComponent and SettingsSelectorComponent recolor DynamicBorder hairlines with cached identity, and live-context updates footer during streaming", async (t: TestContext) => {
	let clock: FakeClock | undefined;
	let driver: PiHostDriver | undefined;
	try {
		clock = useFakeClock(t);
		driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");
		clock.tick(1);

		const modelSelector = driver.createSelector("model", { bordered: true });
		const settingsSelector = driver.createSelector("settings", { bordered: true });

		for (const [label, sel] of [
			["ModelSelectorComponent", modelSelector],
			["SettingsSelectorComponent", settingsSelector],
		] as const) {
			const rendered = sel.render(80);
			assertLinesWithinWidth(rendered, 80, `F10-6 ${label}`);
			assertNoNaNInAnsi(rendered, `F10-6 ${label}`);
			const topBorder = rendered[0]!;
			const bottomBorder = rendered[rendered.length - 1]!;
			assert.match(stripAnsi(topBorder), /^─{80}$/, `${label} top border is 80-col rule`);
			assert.match(stripAnsi(bottomBorder), /^─{80}$/, `${label} bottom border is 80-col rule`);
			const topDistinct = new Set(topBorder.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []);
			const bottomDistinct = new Set(bottomBorder.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []);
			assert.ok(topDistinct.size >= 5, `${label} top border uses multi-stop Sakura gradient`);
			assert.ok(bottomDistinct.size >= 5, `${label} bottom border uses multi-stop Sakura gradient`);
			assertIdentityCachedRender(sel, 80, `F10-6 ${label}`);
			assertNonMutatingRender(sel, 80, 60, `F10-6 ${label}`);
		}

		const baselineFooter = stripAnsi(driver.renderFooter(100).join(" "));
		assert.ok(baselineFooter.includes("?/200k"), `baseline footer shows ?/200k: ${baselineFooter}`);

		await driver.emit("agent_start");
		await driver.emit("message_update", {
			message: {
				role: "assistant",
				usage: { input: 45_000, output: 5_000, cacheRead: 0, cacheWrite: 0, totalTokens: 50_000 },
			},
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "chunk1" },
		});
		clock.tick(260);
		assert.ok(
			stripAnsi(driver.renderFooter(100).join(" ")).includes("25%/200k"),
			"first streaming update reflects 25%/200k after 250ms debounce",
		);

		await driver.emit("message_update", {
			message: {
				role: "assistant",
				usage: { input: 90_000, output: 10_000, cacheRead: 0, cacheWrite: 0, totalTokens: 100_000 },
			},
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "chunk2" },
		});
		clock.tick(260);
		assert.ok(
			stripAnsi(driver.renderFooter(100).join(" ")).includes("50%/200k"),
			"second streaming update reflects 50%/200k after 250ms debounce",
		);

		await driver.emit("agent_end", { messages: [] });
		assert.ok(
			stripAnsi(driver.renderFooter(100).join(" ")).includes("?/200k"),
			"agent_end clears live streaming context override",
		);

		// model_select during streaming clears liveContext and adopts the new model's contextWindow
		await driver.emit("agent_start");
		await driver.emit("message_update", {
			message: { role: "assistant", usage: { totalTokens: 60_000 } },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "chunk3" },
		});
		clock.tick(260);
		assert.ok(
			stripAnsi(driver.renderFooter(100).join(" ")).includes("30%/200k"),
			"streaming liveContext active at 30%/200k before model_select",
		);
		driver.setModel({ provider: "openai", id: "gpt-5", contextWindow: 100_000 });
		await driver.emit("model_select", { model: driver.ctx.model });
		const postModelFooter = stripAnsi(driver.renderFooter(100).join(" "));
		assert.equal(postModelFooter.includes("30%/200k"), false, "model_select clears streaming liveContext");
		assert.ok(postModelFooter.includes("?/100k"), `model_select adopts new 100k contextWindow: ${postModelFooter}`);
		await driver.emit("agent_end", { messages: [] });
	} finally {
		await driver?.dispose();
		clock?.restore();
	}

	assertPrototypesStock("F10-6");
	assert.equal(getActiveSandboxCount(), 0, "F10-6 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F12 — Standalone Extensions (claude-shimmer, matrix, header, changelog) (7 tests)
// ---------------------------------------------------------------------------

test("claude-shimmer drives working indicator, sweeping verb HUD, effort tag, completion notice at agent_settled, and shutdown UI restore", async (t: TestContext) => {
	let clock: FakeClock | undefined;
	let driver: PiHostDriver | undefined;
	try {
		clock = useFakeClock(t);
		driver = await createPiHost({
			extensions: ["claude-shimmer"],
			thinkingLevel: "high",
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		await driver.emit("agent_start");
		assert.deepEqual(driver.workingIndicator, { frames: [], intervalMs: 90 });
		assert.ok(driver.workingMessage, "workingMessage set immediately on agent_start");

		clock.step(2_200, 90);
		assert.ok(driver.workingMessageCalls.length >= 10, "shimmer animation updates workingMessage repeatedly");
		assertNoNaNInAnsi(driver.workingMessage!, "F12-1 shimmer");
		assertNoHostileControls(driver.workingMessage!, { label: "F12-1 shimmer" });
		assertTruecolorOnly(driver.workingMessage!, "F12-1 shimmer truecolor");

		const requestingPlain = stripAnsi(driver.workingMessage!);
		assert.match(
			requestingPlain,
			/^[·✢✳✶✻✽] [\p{L}' -]+\.{1,3}\s+\( HIGH · ↑ .*token.* · 00:02 \)$/u,
			`requesting HUD format mismatch: ${JSON.stringify(requestingPlain)}`,
		);

		await driver.emit("turn_start", { turnIndex: 0, timestamp: clock.now() });
		await driver.emit("message_start", { message: { role: "assistant" } });
		await driver.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello from Sakura Cyberdeck!" },
		});
		clock.step(450, 90);
		const streamingPlain = stripAnsi(driver.workingMessage!);
		assert.ok(streamingPlain.includes("↓"), `streaming HUD switches arrow to ↓: ${streamingPlain}`);

		const finalAssistantMsg = {
			role: "assistant",
			stopReason: "stop",
			usage: { output: 42 },
			content: [{ type: "text", text: "Hello from Sakura Cyberdeck!" }],
		};
		await driver.emit("message_end", { message: finalAssistantMsg });
		await driver.emit("agent_end", { messages: [finalAssistantMsg] });
		assert.equal(driver.notifications.length, 0, "completion notice waits until agent_settled");

		await driver.emit("agent_settled", { aborted: false });
		assert.equal(driver.notifications.length, 1);
		assert.equal(driver.notifications[0]!.type, "info");
		assertTruecolorOnly(driver.notifications[0]!.message, "F12-1 completion notice truecolor");
		assert.match(stripAnsi(driver.notifications[0]!.message), /^✻ [A-Z][a-z]+ for (?:\d+m )?\d+s$/);
		assert.equal(driver.workingMessage, undefined);
		assert.equal(driver.workingIndicator, undefined);

		// Start a second run and emit session_shutdown mid-run WITHOUT agent_end/agent_settled
		await driver.emit("agent_start");
		assert.ok(driver.workingMessage, "second run activates workingMessage");
		await driver.shutdownSession("quit");
		assert.equal(driver.workingMessage, undefined, "mid-run session_shutdown restores workingMessage");
		assert.equal(driver.workingIndicator, undefined, "mid-run session_shutdown restores workingIndicator");
	} finally {
		await driver?.dispose();
		clock?.restore();
	}

	assertPrototypesStock("F12-1");
	assert.equal(getActiveSandboxCount(), 0, "F12-1 zero leaked sandboxes");
});

test("claude-shimmer estimates live tokens past Anthropic stub output: 1 and accumulates authoritative usage across multi-turn tool runs", async (t: TestContext) => {
	let clock: FakeClock | undefined;
	let driver: PiHostDriver | undefined;
	try {
		clock = useFakeClock(t);
		driver = await createPiHost({
			extensions: ["claude-shimmer"],
			thinkingLevel: "medium",
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		await driver.emit("agent_start");
		await driver.emit("turn_start", { turnIndex: 0, timestamp: clock.now() });
		await driver.emit("message_start", { message: { role: "assistant" } });
		await driver.emit("message_update", {
			message: {
				role: "assistant",
				usage: { input: 100, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 101 },
			},
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a".repeat(120) },
		});
		clock.step(900, 90);
		const streamingHud = stripAnsi(driver.workingMessage!);
		assert.ok(streamingHud.includes("MEDIUM"), `effort tag MEDIUM: ${streamingHud}`);
		assert.match(
			streamingHud,
			/↓ ~(?:[2-9]\d|\d{3,}) tokens/,
			`live token estimate overrides Anthropic stub output: 1: ${streamingHud}`,
		);

		await driver.emit("message_end", {
			message: { role: "assistant", stopReason: "toolUse", usage: { output: 120 } },
		});
		await driver.emit("tool_execution_start", {
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "ls" },
		});
		clock.step(270, 90);
		const toolHud = stripAnsi(driver.workingMessage!);
		assert.ok(toolHud.includes("120 tokens"), `authoritative turn 1 usage locked in: ${toolHud}`);
		assert.equal(toolHud.includes("~120 tokens"), false, "authoritative usage omits tilde estimate marker");

		await driver.emit("tool_execution_end", {
			toolCallId: "t1",
			toolName: "bash",
			result: {},
			isError: false,
		});
		await driver.emit("turn_start", { turnIndex: 1, timestamp: clock.now() });
		await driver.emit("message_start", { message: { role: "assistant" } });
		await driver.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "b".repeat(80) },
		});
		const finalAssistantMsg = { role: "assistant", stopReason: "stop", usage: { output: 80 } };
		await driver.emit("message_end", { message: finalAssistantMsg });
		clock.step(180, 90);
		const turn2Hud = stripAnsi(driver.workingMessage!);
		assert.ok(turn2Hud.includes("200 tokens"), `accumulated multi-turn usage (120 + 80 = 200): ${turn2Hud}`);
		assert.equal(turn2Hud.includes("~200 tokens"), false);

		await driver.emit("agent_end", { messages: [finalAssistantMsg] });
		await driver.emit("agent_settled", { aborted: false });
		assert.equal(driver.notifications.length, 1);
		assert.equal(driver.notifications[0]!.type, "info");
		assert.equal(driver.workingMessage, undefined);
	} finally {
		await driver?.dispose();
		clock?.restore();
	}

	assertPrototypesStock("F12-2");
	assert.equal(getActiveSandboxCount(), 0, "F12-2 zero leaked sandboxes");
});

test("/sakura-matrix CLI toggles enabled state, tunes fps/density/height, persists config, and renders widget rain without touching workingMessage", async (t: TestContext) => {
	let clock: FakeClock | undefined;
	let driver: PiHostDriver | undefined;
	try {
		clock = useFakeClock(t);
		driver = await createPiHost({
			extensions: ["matrix"],
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		await driver.runCommand("sakura-matrix", "status");
		assert.equal(driver.notifications[0]?.type, "info");
		assert.match(
			driver.notifications[0]!.message,
			/Sakura Matrix: off · 10 FPS · 4 lines · density 0\.65/,
		);

		await driver.runCommand("sakura-matrix", "help");
		const helpMsg = driver.notifications[1]?.message ?? "";
		assert.equal(driver.notifications[1]?.type, "info");
		for (const kw of ["on", "off", "preview", "fps", "density", "height"] as const) {
			assert.ok(helpMsg.includes(kw), `help text includes ${kw}`);
		}

		await driver.runCommand("sakura-matrix", "fps 14");
		await driver.runCommand("sakura-matrix", "density 0.8");
		await driver.runCommand("sakura-matrix", "height 5");
		await driver.runCommand("sakura-matrix", "on");

		assert.ok(
			driver.notifications.some((n) => n.type === "info" && n.message === "Sakura Matrix enabled"),
			"notifies Sakura Matrix enabled",
		);
		assert.deepEqual(readMatrixConfig(driver.agentDir), {
			enabled: true,
			fps: 14,
			density: 0.8,
			height: 5,
		});

		await driver.emit("agent_start");
		assert.notEqual(driver.getWidget("sakura-matrix-engine"), undefined, "matrix widget mounted during agent run");
		assert.equal(driver.workingMessageCalls.length, 0, "matrix never touches workingMessage");
		assert.equal(driver.workingIndicatorCalls.length, 0, "matrix never touches workingIndicator");

		const frameA = [...driver.renderWidget("sakura-matrix-engine", 80)];
		assert.equal(frameA.length, 5);
		assertLinesWithinWidth(frameA, 80, "F12-3 frameA");
		assertNoNaNInAnsi(frameA, "F12-3 frameA");
		assertNoHostileControls(frameA, { label: "F12-3 frameA" });
		assertTruecolorOnly(frameA, "F12-3 frameA truecolor");

		clock.step(500, 50);
		const frameB = [...driver.renderWidget("sakura-matrix-engine", 80)];
		assert.equal(frameB.length, 5);
		assert.notDeepEqual(frameB, frameA, "matrix rain advances across ticks");

		await driver.emit("agent_end", { messages: [] });
		await driver.emit("agent_settled", { aborted: false });
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined, "widget unmounted on agent_settled");

		await driver.runCommand("sakura-matrix", "off");
		assert.equal(readMatrixConfig(driver.agentDir).enabled, false);
	} finally {
		await driver?.dispose();
		clock?.restore();
	}

	assertPrototypesStock("F12-3");
	assert.equal(getActiveSandboxCount(), 0, "F12-3 zero leaked sandboxes");
});

test("/sakura-matrix preview mounts rain widget for 5 seconds, auto-stops, and is adopted by /sakura-matrix on while busy", async (t: TestContext) => {
	let clock: FakeClock | undefined;
	let driver: PiHostDriver | undefined;
	try {
		clock = useFakeClock(t);
		driver = await createPiHost({
			extensions: ["matrix"],
			idle: true,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		await driver.runCommand("sakura-matrix", "preview");
		assert.deepEqual(driver.notifications[0], {
			message: "Sakura Matrix preview: 5 seconds",
			type: "info",
		});

		const previewLines = driver.renderWidget("sakura-matrix-engine", 80);
		assert.equal(previewLines.length, 4, "default matrix preview height is 4 lines");
		assertLinesWithinWidth(previewLines, 80, "F12-4 preview");
		assertNoNaNInAnsi(previewLines, "F12-4 preview");

		clock.step(4_000, 100);
		assert.notEqual(driver.getWidget("sakura-matrix-engine"), undefined, "preview still active at 4,000 ms");

		clock.step(1_100, 100);
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined, "preview auto-stops after 5s");

		await driver.runCommand("sakura-matrix", "preview");
		assert.notEqual(driver.getWidget("sakura-matrix-engine"), undefined);
		driver.setIdle(false);
		await driver.runCommand("sakura-matrix", "on");

		clock.step(5_500, 100);
		assert.notEqual(
			driver.getWidget("sakura-matrix-engine"),
			undefined,
			"/sakura-matrix on while busy adopts preview widget past 5s timeout",
		);

		await driver.emit("agent_settled", { aborted: false });
		assert.equal(driver.getWidget("sakura-matrix-engine"), undefined, "agent_settled clears adopted widget");
	} finally {
		await driver?.dispose();
		clock?.restore();
	}

	assertPrototypesStock("F12-4");
	assert.equal(getActiveSandboxCount(), 0, "F12-4 zero leaked sandboxes");
});

test("header extension mounts fixed 14-line Sakura Cyberdeck banner, adapts to width and color mode, caches identity, and clears on shutdown", async () => {
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["header"],
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		await driver.startSession("startup");

		const lines80 = driver.renderHeader(80);
		assert.equal(lines80.length, 14);
		assertLinesWithinWidth(lines80, 80, "F12-5 width 80");
		assertNoNaNInAnsi(lines80, "F12-5 width 80");
		assertNoHostileControls(lines80, { label: "F12-5 width 80" });
		assertTruecolorOnly(lines80, "F12-5 truecolor");

		const plain80 = lines80.map(stripAnsi);
		assert.equal(plain80[0], "");
		assert.equal(plain80[13], "");
		assert.ok(plain80.join("\n").includes("SAKURA CYBERDECK"));
		assert.ok(plain80.some((line) => line.includes("━")), "banner contains horizontal ━ rail");

		driver.setTerminalSize(120, 12);
		const lines120 = driver.renderHeader(120);
		const lines40 = driver.renderHeader(40);
		assert.equal(lines120.length, 14, "banner height fixed at 14 even on 12-row terminal");
		assert.equal(lines40.length, 14, "banner height fixed at 14 at width 40");
		assertLinesWithinWidth(lines120, 120, "F12-5 width 120");
		assertLinesWithinWidth(lines40, 40, "F12-5 width 40");

		assertIdentityCachedRender(driver.headerComponent!, 80, "F12-5 identity");
		assertNonMutatingRender(driver.headerComponent!, 80, 60, "F12-5 non-mutating");

		driver.switchTheme(loadPackTheme("256color"));
		await driver.startSession("reload");
		const lines256 = driver.renderHeader(80);
		assert.equal(lines256.length, 14);
		assert256ColorOnly(lines256, "F12-5 header 256color");

		// Restore module-level colorMode back to "truecolor" before shutdown/teardown
		driver.switchTheme(loadPackTheme("truecolor"));
		await driver.startSession("reload");
		assertTruecolorOnly(driver.renderHeader(80), "F12-5 header restored truecolor");

		await driver.shutdownSession("quit");
		assert.equal(driver.headerComponent, undefined, "shutdown clears headerComponent");
	} finally {
		if (driver && driver.ctx.ui.theme.getColorMode() !== "truecolor") {
			driver.switchTheme(loadPackTheme("truecolor"));
			try {
				await driver.startSession("reload");
				driver.renderHeader(80);
			} catch {
				// Best-effort colorMode restoration on failure teardown.
			}
		}
		await driver?.dispose();
	}

	assertPrototypesStock("F12-5");
	assert.equal(getActiveSandboxCount(), 0, "F12-5 zero leaked sandboxes");
});

test("/sakura-changelog opens interactive viewer with scrolling, version filter (v<ver>), q close, and Ctrl+C close", async () => {
	const manifest = loadPackManifest();
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["changelog"],
			terminal: { columns: 90, rows: 24 },
			env: { ...CLEAR_TERMINAL_ENV },
		});
		await driver.startSession("startup");

		const modal = await driver.openCommandModal("sakura-changelog");
		const page1 = modal.render(90);
		assertLinesWithinWidth(page1, 90, "F12-6 page1");
		assertNoNaNInAnsi(page1, "F12-6 page1");
		assertNoHostileControls(page1, { label: "F12-6 page1" });
		const plainPage1 = page1.map(stripAnsi);
		assert.ok(plainPage1.join("\n").includes(manifest.version), `page1 displays version ${manifest.version}`);
		assert.match(plainPage1[plainPage1.length - 1]!, /\d+-\d+\/\d+.*scroll.*close/);

		modal.sendKey(" ");
		const page2 = modal.render(90);
		assert.notDeepEqual(page2.map(stripAnsi), plainPage1, "Space scrolls changelog viewport");

		modal.sendKey("q");
		assert.equal(modal.isClosed(), true, "q closes changelog viewer");
		await modal.settled;

		const filtered = await driver.openCommandModal("sakura-changelog", `v${manifest.version}`);
		const filteredLines = filtered.render(90);
		assertLinesWithinWidth(filteredLines, 90, "F12-6 filtered");
		const filteredPlain = filteredLines.map(stripAnsi).join("\n");
		assert.ok(filteredPlain.includes(manifest.version), `filtered view includes ${manifest.version}`);
		assert.equal(filteredPlain.includes("1.5.0"), false, "filtered view excludes older 1.5.0 heading");

		// Fail-fast check BEFORE awaiting settled so older code fails cleanly without hanging
		filtered.sendKey("\x03");
		assert.equal(filtered.isClosed(), true, "Ctrl+C must close changelog viewer");
		await filtered.settled;
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F12-6");
	assert.equal(getActiveSandboxCount(), 0, "F12-6 zero leaked sandboxes");
});

test("/sakura-changelog renders plain-text notify fallback in non-TUI mode and warns on unknown version", async () => {
	const manifest = loadPackManifest();
	let driver: PiHostDriver | undefined;
	try {
		driver = await createPiHost({
			extensions: ["changelog"],
			mode: "rpc",
			hasUI: true,
			env: { ...CLEAR_TERMINAL_ENV },
		});

		await driver.runCommand("sakura-changelog", manifest.version);
		await driver.runCommand("sakura-changelog", "99.99.99");

		assert.equal(driver.activeModal, undefined, "no interactive modal in RPC mode");
		assert.equal(driver.notifications.length, 2);

		const infoNotice = driver.notifications[0]!;
		assert.equal(infoNotice.type, "info");
		assertZeroAnsi(infoNotice.message, { label: "F12-7 RPC fallback plain text" });
		assert.ok(infoNotice.message.includes(manifest.version), `fallback includes ${manifest.version}`);
		assert.ok(infoNotice.message.split("\n").length <= 40, "RPC fallback caps output to <= 40 lines");

		const warnNotice = driver.notifications[1]!;
		assert.equal(warnNotice.type, "warning");
		assert.equal(warnNotice.message, "No changelog entry for 99.99.99.");
	} finally {
		await driver?.dispose();
	}

	assertPrototypesStock("F12-7");
	assert.equal(getActiveSandboxCount(), 0, "F12-7 zero leaked sandboxes");
});

// ---------------------------------------------------------------------------
// Feature F13 — Test/Pack Hygiene, Non-Interference & Structural Invariants (5 tests)
// ---------------------------------------------------------------------------

test("npm run check rejects undeclared bare package imports and non-erasable TypeScript syntax in an isolated package copy", () => {
	const sandbox = createTempSandbox("sakura-e2e-f13-check-");
	try {
		const pkgUndeclared = copyPackageForCheck(sandbox, { dir: "pkg-undeclared" });
		writeFileSync(
			join(pkgUndeclared, "extensions/header/e2e-undeclared-probe.ts"),
			'import "definitely-undeclared-e2e-pkg";\nexport const probe = 1;\n',
			"utf8",
		);
		const badImportRes = runNpmScript("check", { cwd: pkgUndeclared });
		assert.equal(badImportRes.timedOut, false, "undeclared-import check must not time out");
		assert.notEqual(badImportRes.status, 0, "npm run check MUST reject undeclared bare package import");
		assert.ok(
			`${badImportRes.stdout}\n${badImportRes.stderr}`.includes("definitely-undeclared-e2e-pkg"),
			`Expected diagnostic mentioning definitely-undeclared-e2e-pkg, got:\n${badImportRes.stdout}\n${badImportRes.stderr}`,
		);

		const pkgNonErasable = copyPackageForCheck(sandbox, { dir: "pkg-non-erasable" });
		writeFileSync(
			join(pkgNonErasable, "extensions/header/e2e-enum-probe.ts"),
			"export enum NonErasableProbe {\n\tAlpha = 1,\n}\n",
			"utf8",
		);
		const badSyntaxRes = runNpmScript("check", { cwd: pkgNonErasable });
		assert.equal(badSyntaxRes.timedOut, false, "non-erasable-syntax check must not time out");
		assert.notEqual(badSyntaxRes.status, 0, "npm run check MUST reject non-erasable TypeScript enum syntax");
		const syntaxOut = `${badSyntaxRes.stdout}\n${badSyntaxRes.stderr}`;
		assert.ok(
			syntaxOut.includes("e2e-enum-probe.ts") || /enum|strip|erasable/i.test(syntaxOut),
			`Expected erasable TS diagnostic for enum probe, got:\n${syntaxOut}`,
		);
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F13-1");
	assert.equal(getActiveSandboxCount(), 0, "F13-1 zero leaked sandboxes");
});

test("npm run pack:check enforces strict tarball root allowlist and excludes e2e, test, scripts, .dev, and legacy paths", () => {
	const manifest = loadPackManifest();
	const res = runNpmScript("pack:check");
	assert.equal(res.timedOut, false, "npm run pack:check must not time out");
	assert.equal(res.status, 0, `npm run pack:check failed:\n${res.stdout}\n${res.stderr}`);
	const stdoutLines = res.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	assert.equal(stdoutLines.at(-1), `${manifest.name}-${manifest.version}.tgz`);

	const packedFiles = parseTarballContents(`${res.stdout}\n${res.stderr}`);
	assert.ok(packedFiles.length > 0, "parsed non-empty Tarball Contents list");

	const allowedRootFiles = new Set([
		"package.json",
		"README.md",
		"README.zh-CN.md",
		"CHANGELOG.md",
		"LICENSE",
		"NOTICE",
	]);
	const forbiddenPrefixes = ["e2e/", "test/", "scripts/", ".dev/", ".git/"];
	const forbiddenExact = new Set(["tsconfig.json"]);

	for (const file of packedFiles) {
		for (const prefix of forbiddenPrefixes) {
			assert.equal(file.startsWith(prefix), false, `forbidden dev/test path shipped in tarball: ${file}`);
		}
		assert.equal(forbiddenExact.has(file), false, `forbidden root file shipped in tarball: ${file}`);
		assert.equal(file.includes("dual-quota"), false, `legacy dual-quota file shipped: ${file}`);
		assert.equal(file.includes("fixed-editor"), false, `legacy fixed-editor file shipped: ${file}`);

		const allowed =
			file.startsWith("extensions/") ||
			file.startsWith("themes/") ||
			file.startsWith("licenses/") ||
			allowedRootFiles.has(file);
		assert.ok(allowed, `unexpected path outside strict tarball allowlist: ${file}`);
	}

	assertPrototypesStock("F13-2");
	assert.equal(getActiveSandboxCount(), 0, "F13-2 zero leaked sandboxes");
});

test("All packaged extensions/**/*.ts files pass native Node stripTypeScriptTypes (mode: strip) with peer-only external imports", () => {
	const extensionsRoot = resolve(REPO_ROOT, "extensions");
	const extFiles = collectTsFilesRecursive(extensionsRoot);
	const manifest = loadPackManifest();
	const allowedPeers = new Set(Object.keys(manifest.peerDependencies ?? {}));

	assert.ok(extFiles.length >= 5, `expected >= 5 extension .ts files, got ${extFiles.length}`);
	const extFileSet = new Set(extFiles);
	for (const declared of manifest.pi?.extensions ?? []) {
		const absDeclared = resolve(REPO_ROOT, declared);
		assert.ok(extFileSet.has(absDeclared), `declared extension entry exists in extensions/: ${declared}`);
	}

	for (const file of extFiles) {
		const rel = relative(REPO_ROOT, file);
		const source = readFileSync(file, "utf8");
		const stripped = stripTypeScriptTypes(source, { mode: "strip" });
		assert.ok(stripped.trim().length > 0, `stripped JS for ${rel} must be non-empty`);

		const specs = extractModuleSpecifiers(source);
		for (const spec of specs) {
			if (spec.startsWith(".") || spec.startsWith("node:")) continue;
			const allowed =
				allowedPeers.has(spec) ||
				[...allowedPeers].some((peer) => spec.startsWith(`${peer}/`));
			assert.ok(
				allowed,
				`Undeclared external package import ${JSON.stringify(spec)} in ${rel} (allowed peers: ${[...allowedPeers].join(", ")})`,
			);
		}
	}

	assertPrototypesStock("F13-3");
	assert.equal(getActiveSandboxCount(), 0, "F13-3 zero leaked sandboxes");
});

test("Static import graph across extensions/**/*.ts has zero value or type import cycles", () => {
	const extensionsRoot = resolve(REPO_ROOT, "extensions");
	const extFiles = collectTsFilesRecursive(extensionsRoot);
	const graph = new Map<string, string[]>();
	let totalEdges = 0;

	for (const file of extFiles) {
		const source = readFileSync(file, "utf8");
		const specs = extractModuleSpecifiers(source);
		const targets: string[] = [];
		for (const spec of specs) {
			if (!spec.startsWith(".")) continue;
			const target = resolveRelativeTsModule(file, spec);
			assert.ok(target !== null, `Unresolved relative import ${JSON.stringify(spec)} in ${relative(REPO_ROOT, file)}`);
			targets.push(target);
			totalEdges += 1;
		}
		graph.set(file, targets);
	}

	assert.ok(totalEdges >= 100, `non-vacuous graph sanity: expected >= 100 relative edges, found ${totalEdges}`);

	// 3-color DFS (0 = unvisited, 1 = visiting, 2 = visited)
	const color = new Map<string, 0 | 1 | 2>();
	const stack: string[] = [];
	const cycles: string[] = [];

	const dfs = (node: string): void => {
		color.set(node, 1);
		stack.push(node);
		for (const next of graph.get(node) ?? []) {
			const state = color.get(next) ?? 0;
			if (state === 1) {
				const startIdx = stack.indexOf(next);
				const cycleChain = [...stack.slice(startIdx), next].map((p) => relative(REPO_ROOT, p));
				cycles.push(cycleChain.join(" -> "));
			} else if (state === 0) {
				dfs(next);
			}
		}
		stack.pop();
		color.set(node, 2);
	};

	for (const file of extFiles) {
		if ((color.get(file) ?? 0) === 0) {
			dfs(file);
		}
	}

	assert.deepEqual(cycles, [], `Import cycle(s) detected in extensions/:\n${cycles.join("\n")}`);

	assertPrototypesStock("F13-4");
	assert.equal(getActiveSandboxCount(), 0, "F13-4 zero leaked sandboxes");
});

test("Cold Node subprocess loading all 5 extensions exits naturally with zero hanging timers and zero leaked sandboxes", () => {
	const sandbox = createTempSandbox("sakura-e2e-f13-cold-");
	try {
		const agentDir = sandbox.mkdir("agent");
		const cwd = sandbox.mkdir("work");
		const harnessUrl = pathToFileURL(resolve(REPO_ROOT, "e2e/helpers/pi-harness.ts")).href;

		const code = `
import { assertPrototypesStock, createPiHost } from ${JSON.stringify(harnessUrl)};

const driver = await createPiHost({
	extensions: "all",
	agentDir: ${JSON.stringify(agentDir)},
	cwd: ${JSON.stringify(cwd)},
	trusted: false,
});
try {
	await driver.startSession("startup");
	driver.renderHeader(80);
	driver.renderFooter(80);
	await driver.emit("agent_start");
	await driver.emit("agent_end", { messages: [] });
	await driver.emit("agent_settled", { aborted: false });
	await driver.shutdownSession("quit");
} finally {
	await driver.dispose();
}
assertPrototypesStock("cold subprocess");
process.stdout.write("COLD_EXIT_OK\\n");
`;

		const res = runNodeWithHost(code, {
			env: { ...CLEAR_TERMINAL_ENV, PI_CODING_AGENT_DIR: agentDir },
			cwd,
			timeoutMs: 45_000,
		});
		assert.equal(res.timedOut, false, "subprocess hung on an un-unref'd timer or open handle");
		assert.equal(res.status, 0, `cold subprocess failed:\n${res.stdout}\n${res.stderr}`);
		assert.ok(res.stdout.includes("COLD_EXIT_OK"), `expected COLD_EXIT_OK in stdout, got: ${res.stdout}`);

		const tmpFiles = readdirSync(agentDir).filter((name) => name.endsWith(".tmp"));
		assert.deepEqual(tmpFiles, [], "zero .tmp leftovers in subprocess agentDir");
	} finally {
		sandbox.cleanup();
	}

	assertPrototypesStock("F13-5");
	assert.equal(getActiveSandboxCount(), 0, "F13-5 zero leaked sandboxes");
});
