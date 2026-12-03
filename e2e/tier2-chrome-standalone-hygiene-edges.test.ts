// Tier 2 E2E — Boundary, Edge & Negative Corner Cases
// Editor/Transcript Chrome & Live Context,
//         Standalone Extensions: claude-shimmer, matrix, header, changelog,
//         Test/Pack Hygiene, Non-Interference & Structural Invariants.
// Strict black-box: public Pi 1.7.0 APIs, package.json#pi, scripts, and ./helpers/* only.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	assert256ColorOnly,
	assertLinesWithinWidth,
	assertNoBidiOverrides,
	assertNoHostileControls,
	assertNoNaNInAnsi,
	assertSgrBalancedOrReset,
	assertTruecolorOnly,
	assertZeroAnsi,
	makeMouseEvent,
	stripAnsi,
} from "./helpers/assertions.ts";
import {
	CLEAR_TERMINAL_ENV,
	MATRIX_CONFIG_NAME,
	REPO_ROOT,
	copyPackageForCheck,
	createTempSandbox,
	getActiveSandboxCount,
	readMatrixConfig,
	runNodeWithHost,
	runNpmScript,
	writeMatrixConfig,
	writeOversizedConfig,
	writeRawConfig,
	writeZentuiConfig,
} from "./helpers/fixtures.ts";
import {
	CustomEditor,
	Markdown,
	Theme,
	ToolExecutionComponent,
	assertPrototypesStock,
	createNoColorTheme,
	createPiHost,
	getMarkdownTheme,
	loadPackManifest,
	loadPackTheme,
	useFakeClock,
	withCustomKeybindings,
} from "./helpers/pi-harness.ts";
import type { PiHostDriver } from "./helpers/pi-harness.ts";

const HELPERS_HARNESS_URL = new URL("./helpers/pi-harness.ts", import.meta.url).href;

interface MouseCapableComponent {
	render(width: number): readonly string[];
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}

async function loadChangelogFromCopy(pkgDir: string, driver: PiHostDriver): Promise<void> {
	const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
		pi?: { extensions?: string[] };
	};
	const relEntry = (pkg.pi?.extensions ?? []).find((p) => p.includes("changelog"));
	assert.ok(relEntry, `Could not find changelog entry in ${pkgDir}/package.json#pi.extensions`);
	const absEntry = resolve(pkgDir, relEntry);
	const mod = (await import(pathToFileURL(absEntry).href)) as { default: (api: ExtensionAPI) => void };
	mod.default(driver.api);
}

function listTsFilesRecursive(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...listTsFilesRecursive(full));
		} else if (entry.name.endsWith(".ts")) {
			out.push(full);
		}
	}
	return out;
}

interface LexicalToken {
	readonly kind: "id" | "str" | "tpl" | "tplHead" | "tplMid" | "tplEnd" | "num" | "regex" | "punct";
	readonly value: string;
	readonly isMember?: boolean;
}

const LEX_CTRL_PAREN_KW = new Set(["if", "while", "for", "with"]);
const LEX_REGEX_PREFIX_KW = new Set([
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
const LEX_EXPR_BRACE_PREFIX_KW = new Set([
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
const LEX_NON_EXPR_BRACE_PUNCTS = new Set([";", "{", "}", ")", "]", "=>", ".", "?.", "++", "--"]);
const LEX_MULTI_CHAR_OPS = [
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
const LEX_ID_RE = /[\p{ID_Start}$_][\p{ID_Continue}$]*/yu;
const LEX_NUM_RE =
	/(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)n?/y;

function lexIsExprBrace(
	tokens: readonly LexicalToken[],
	braceStack: readonly ("block" | "expr" | "tpl")[],
	regexAllowed: boolean,
): boolean {
	const prev = tokens[tokens.length - 1];
	if (!prev) return false;
	if (prev.kind === "tplHead" || prev.kind === "tplMid") return true;
	if (prev.kind === "id") return !prev.isMember && LEX_EXPR_BRACE_PREFIX_KW.has(prev.value);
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
	return !LEX_NON_EXPR_BRACE_PUNCTS.has(prev.value);
}

function lexDecodeEscape(source: string, pos: number): { text: string; next: number } {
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

function tokenizeTsLexically(source: string): LexicalToken[] {
	const tokens: LexicalToken[] = [];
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
				const esc = lexDecodeEscape(source, i + 1);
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
					const esc = lexDecodeEscape(source, i + 1);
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
			LEX_NUM_RE.lastIndex = i;
			const match = LEX_NUM_RE.exec(source);
			if (match) {
				tokens.push({ kind: "num", value: match[0] });
				i = LEX_NUM_RE.lastIndex;
				regexAllowed = false;
				continue;
			}
		}
		if (ch === "#") {
			i += 1;
			LEX_ID_RE.lastIndex = i;
			const match = LEX_ID_RE.exec(source);
			const value = match ? `#${match[0]}` : "#";
			if (match) i = LEX_ID_RE.lastIndex;
			tokens.push({ kind: "id", value });
			regexAllowed = false;
			continue;
		}
		LEX_ID_RE.lastIndex = i;
		const idMatch = LEX_ID_RE.exec(source);
		if (idMatch) {
			const prev = tokens[tokens.length - 1];
			const isMemberName = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
			const value = idMatch[0];
			tokens.push({ kind: "id", value, isMember: isMemberName });
			i = LEX_ID_RE.lastIndex;
			regexAllowed = !isMemberName && LEX_REGEX_PREFIX_KW.has(value);
			continue;
		}
		if (ch === "(") {
			const prev = tokens[tokens.length - 1];
			parenStack.push(
				prev?.kind === "id" && !prev.isMember && LEX_CTRL_PAREN_KW.has(prev.value) ? "ctrl" : "expr",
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
			braceStack.push(lexIsExprBrace(tokens, braceStack, regexAllowed) ? "expr" : "block");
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
		for (const op of LEX_MULTI_CHAR_OPS) {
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

function extractRelativeImportEdges(filePath: string, source: string): string[] {
	const tokens = tokenizeTsLexically(source);
	const specifiers: string[] = [];

	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok.kind !== "id" || tok.isMember) continue;

		if (tok.value === "import") {
			const next = tokens[i + 1];
			if (!next) continue;
			if (next.kind === "str") {
				specifiers.push(next.value);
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
						specifiers.push(arg.value);
						i = j;
					}
				}
				continue;
			}

			let j = i + 1;
			let braceDepth = 0;
			while (j < tokens.length) {
				const cur = tokens[j]!;
				if (braceDepth === 0 && cur.kind === "punct" && (cur.value === ";" || cur.value === "=")) break;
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
					specifiers.push(tokens[j + 1]!.value);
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
				if (
					tokens[j]?.kind === "id" &&
					!tokens[j]!.isMember &&
					tokens[j]!.value === "from" &&
					tokens[j + 1]?.kind === "str"
				) {
					specifiers.push(tokens[j + 1]!.value);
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
					specifiers.push(tokens[j + 1]!.value);
					i = j + 1;
				}
			}
		}
	}

	const dir = dirname(filePath);
	const resolved: string[] = [];
	for (const spec of specifiers) {
		if (!spec.startsWith(".")) continue;
		const base = resolve(dir, spec);
		const candidates = [
			base,
			`${base}.ts`,
			base.replace(/\.js$/, ".ts"),
			join(base, "index.ts"),
		];
		for (const cand of candidates) {
			if (existsSync(cand) && statSync(cand).isFile()) {
				resolved.push(cand);
				break;
			}
		}
	}
	return resolved;
}

describe("Editor Chrome, Transcript Chrome & Live Streaming Context Edges", () => {
	test("ToolExecutionComponent preserves Kitty/iTerm2 image rows, clips oversized self-rendered rows, and forwards mouseCapture drag-release", async () => {
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		try {
			await driver.startSession("startup");

			// Part A: Kitty APC & iTerm2 OSC 1337 image rows + oversized self-rendered row clipping
			const kittyRow = "\x1b_Ga=T,f=100,c=20,r=10;iVBORw0KGgoAAAANSUhEUg==\x1b\\";
			const itermRow = "\x1b]1337;File=inline=1;width=20;height=10:iVBORw0KGgo=\x07";
			const imageToolDef: ToolRenderers = {
				renderShell: "self",
				renderCall: () => ({
					render: () => ["read screenshot.png"],
					invalidate: () => {},
				}),
				renderResult: () => ({
					render: () => ["Preview header", kittyRow, itermRow, "W".repeat(120), "Preview footer"],
					invalidate: () => {},
				}),
			};
			const tool = driver.createToolExecution({
				toolName: "read",
				args: { path: "screenshot.png" },
				toolDefinition: imageToolDef,
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
			});

			const lines = tool.render(60);
			assert.equal(lines[0], "", "Tool card must start with leading spacer row");
			const stripped = lines.map(stripAnsi);
			assert.ok(stripped[1]!.startsWith("╭─") && stripped[1]!.endsWith("╮") && stripped[1]!.includes("COMPLETE"));
			assert.ok(stripped[stripped.length - 1]!.startsWith("╰") && stripped[stripped.length - 1]!.endsWith("╯"));

			const renderedKitty = lines.find((l) => l.includes(kittyRow));
			assert.ok(renderedKitty, "Kitty APC image sequence must be preserved verbatim");
			assert.ok(stripAnsi(renderedKitty).startsWith("┃ "), "Kitty row must carry left rail ┃ ");
			assert.equal(
				renderedKitty.slice(renderedKitty.indexOf(kittyRow) + kittyRow.length),
				"",
				"Kitty image row must have zero padding or right rail after terminator",
			);

			const renderedIterm = lines.find((l) => l.includes(itermRow));
			assert.ok(renderedIterm, "iTerm2 OSC 1337 image sequence must be preserved verbatim");
			assert.ok(stripAnsi(renderedIterm).startsWith("┃ "), "iTerm2 row must carry left rail ┃ ");
			assert.equal(
				renderedIterm.slice(renderedIterm.indexOf(itermRow) + itermRow.length),
				"",
				"iTerm2 image row must have zero padding or right rail after terminator",
			);

			assertLinesWithinWidth(lines, 60, { skipImages: true, label: "F10-1 tool-images" });
			assertNoNaNInAnsi(lines, "F10-1 tool-images");
			assertNoHostileControls(lines, { allowImages: true, label: "F10-1 tool-images" });

			const wideRow = lines.find((l) => stripAnsi(l).includes("WWWWWWWW"));
			assert.ok(wideRow, "Oversized self-rendered row must still render");
			assert.ok(visibleWidth(wideRow) <= 60, `Oversized row exceeded width 60: ${visibleWidth(wideRow)}`);
			assert.ok(stripAnsi(wideRow).endsWith("│"), `Clipped wide row must end with right rail │: ${stripAnsi(wideRow)}`);

			// Part B: mouseCapture drag-release forwarding outside card body
			const received: Array<{ type: string; x: number; y: number }> = [];
			const selfDef: ToolRenderers = {
				renderShell: "self",
				renderCall: () => ({
					render: () => ["viewer panel"],
					invalidate: () => {},
				}),
				renderResult: () => ({
					render: () => ["interactive body row 1", "interactive body row 2"],
					invalidate: () => {},
					handleMouse(ev: TuiMouseEvent): TuiMouseEventResult | undefined {
						received.push({ type: ev.type, x: ev.x, y: ev.y });
						if (ev.type === "press") return { handled: true, capture: true };
						if (ev.type === "drag" || ev.type === "release") return { handled: true };
						return undefined;
					},
				}),
			};
			const interactiveTool = driver.createToolExecution({
				toolName: "viewer",
				toolDefinition: selfDef,
				result: { content: [{ type: "text", text: "panel" }], isError: false },
				isPartial: false,
			}) as unknown as MouseCapableComponent;

			const interactiveRows = interactiveTool.render(60);
			const bodyRowY = interactiveRows.findIndex((r) => stripAnsi(r).includes("interactive body row 1"));
			assert.ok(bodyRowY >= 2, `Expected interactive body row >= 2, got ${bodyRowY}`);
			assert.equal(typeof interactiveTool.handleMouse, "function");

			// Chrome border & left/right chrome rails before capture -> ignored
			const borderRes = interactiveTool.handleMouse!(makeMouseEvent({ type: "click", x: 0, y: 1, width: 60 }));
			assert.equal(borderRes, undefined);
			assert.equal(
				interactiveTool.handleMouse!(makeMouseEvent({ type: "drag", x: 0, y: bodyRowY, width: 60 })),
				undefined,
				"Left chrome rail drag must be ignored before mouseCapture",
			);
			assert.equal(
				interactiveTool.handleMouse!(makeMouseEvent({ type: "drag", x: 59, y: bodyRowY, width: 60 })),
				undefined,
				"Right chrome rail drag must be ignored before mouseCapture",
			);
			assert.equal(received.length, 0);

			// Press inside renderResult body
			const pressRes = interactiveTool.handleMouse!(makeMouseEvent({ type: "press", x: 5, y: bodyRowY, width: 60 }));
			assert.equal(pressRes?.handled, true);
			assert.equal(pressRes?.capture, true);
			assert.equal(received.length, 1);
			assert.equal(received[0]!.type, "press");
			assert.equal(received[0]!.x, 3, "Body x must translate by left rail width 2");

			// Drag onto left & right chrome rails while captured -> MUST forward with translated x (-2 and 57)
			const leftDragRes = interactiveTool.handleMouse!(makeMouseEvent({ type: "drag", x: 0, y: bodyRowY, width: 60 }));
			const rightDragRes = interactiveTool.handleMouse!(makeMouseEvent({ type: "drag", x: 59, y: bodyRowY, width: 60 }));
			assert.equal(leftDragRes?.handled, true);
			assert.equal(rightDragRes?.handled, true);
			assert.equal(received.length, 3, "Both left/right chrome rail drag events must be forwarded during mouseCapture");
			assert.equal(received[1]!.type, "drag");
			assert.equal(received[1]!.x, -2, "Left rail drag x=0 must translate by -2 to -2");
			assert.equal(received[2]!.type, "drag");
			assert.equal(received[2]!.x, 57, "Right rail drag x=59 must translate by -2 to 57");

			// Release on right chrome rail -> MUST forward (x=57) and clear capture
			const releaseRes = interactiveTool.handleMouse!(makeMouseEvent({ type: "release", x: 59, y: bodyRowY, width: 60 }));
			assert.equal(releaseRes?.handled, true);
			assert.equal(received.length, 4, "Chrome rail release must be forwarded during mouseCapture");
			assert.equal(received[3]!.type, "release");
			assert.equal(received[3]!.x, 57, "Right rail release x=59 must translate by -2 to 57");

			// Drag on chrome rails AFTER release -> dropped
			const afterReleaseLeft = interactiveTool.handleMouse!(makeMouseEvent({ type: "drag", x: 0, y: bodyRowY, width: 60 }));
			const afterReleaseRight = interactiveTool.handleMouse!(makeMouseEvent({ type: "drag", x: 59, y: bodyRowY, width: 60 }));
			assert.equal(afterReleaseLeft, undefined, "Left rail drag after release must return undefined");
			assert.equal(afterReleaseRight, undefined, "Right rail drag after release must return undefined");
			assert.equal(received.length, 4, "Chrome rail drags after release must not be forwarded");
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F10-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("ToolExecutionComponent diffStats handles CRLF endings, empty context/change lines, single-sided diffs, and ignores body fake diff text", async () => {
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		try {
			await driver.startSession("startup");

			const renderTopFrame = (
				label: string,
				result: { content: Array<{ type: string; text: string }>; details?: unknown; isError: boolean },
			): string => {
				const tool = driver.createToolExecution({
					toolName: "edit",
					args: { path: "src/app.ts" },
					result,
					isPartial: false,
				});
				const lines = tool.render(80);
				assertLinesWithinWidth(lines, 80, label);
				assertNoNaNInAnsi(lines, label);
				for (const line of lines) assertSgrBalancedOrReset(line, label);
				return stripAnsi(lines[1] ?? "");
			};

			// Case A: CRLF + blank context lines (" 2 " and trimmed " 3")
			const crlfDiff =
				" 1 const a = 1;\r\n 2 \r\n 3\r\n-4 const b = 2;\r\n+4 const b = 3;\r\n+5 const c = 4;\r\n 6 export { a };\r\n";
			const topA = renderTopFrame("F10-2 Case A", {
				content: [{ type: "text", text: "Updated src/app.ts" }],
				details: { diff: crlfDiff },
				isError: false,
			});
			assert.ok(topA.includes("+2 −1"), `Case A expected "+2 −1" on CRLF diff, got: ${topA}`);
			assert.ok(topA.includes("EDIT") && topA.includes("COMPLETE"));

			// Case B: CRLF + empty added & removed lines
			const emptyChangeDiff = " 1 top\r\n-2 \r\n+2 \r\n+3 added\r\n";
			const topB = renderTopFrame("F10-2 Case B", {
				content: [{ type: "text", text: "Updated" }],
				details: { diff: emptyChangeDiff },
				isError: false,
			});
			assert.ok(topB.includes("+2 −1"), `Case B expected "+2 −1" on empty change lines, got: ${topB}`);

			// Case C: Pure additions & pure deletions with CRLF (zero side omitted)
			const topAdd = renderTopFrame("F10-2 Case C add", {
				content: [{ type: "text", text: "Added" }],
				details: { diff: " 1 a\r\n+2 b\r\n+3 c\r\n" },
				isError: false,
			});
			assert.ok(topAdd.includes("+2"), `Pure add expected +2, got: ${topAdd}`);
			assert.equal(topAdd.includes("−0") || topAdd.includes("-0"), false, `Pure add must omit 0 deletions: ${topAdd}`);

			const topDel = renderTopFrame("F10-2 Case C del", {
				content: [{ type: "text", text: "Deleted" }],
				details: { diff: " 1 a\r\n-2 b\r\n" },
				isError: false,
			});
			assert.ok(topDel.includes("−1"), `Pure del expected −1, got: ${topDel}`);
			assert.equal(topDel.includes("+0"), false, `Pure del must omit 0 additions: ${topDel}`);

			// Case D: Fake diff text in body without details.diff, and non-diff prose in details.diff
			const topFake1 = renderTopFrame("F10-2 Case D fake body", {
				content: [{ type: "text", text: "+99 added\n-88 removed\n+1 fake\n-2 fake" }],
				isError: false,
			});
			assert.equal(/\+99|−88|\+1|−2/.test(topFake1), false, `Body fake diff leaked to header: ${topFake1}`);

			const topFake2 = renderTopFrame("F10-2 Case D prose diff", {
				content: [{ type: "text", text: "ok" }],
				details: { diff: "Not a diff at all\r\njust prose\r\n" },
				isError: false,
			});
			assert.equal(/\+\d+|−\d+/.test(topFake2), false, `Prose details.diff produced bogus diff stats: ${topFake2}`);
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F10-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("PolishedEditor & WrappedPolishedEditor enforce mouseCapture drag-release outside body, NO_COLOR zero-reset hygiene, copyFriendly, and legacy bashMode fallback", async () => {
		// Part A1: NO_COLOR hygiene on PolishedEditor (default terminal config + theme-source zero-reset verification)
		let driverNoColor: PiHostDriver | undefined;
		try {
			const ANSI_COLOR_SGR_RE = /\x1b\[(?:[0-9;]*;)?(?:3[0-9]|4[0-9]|58|9[0-7]|10[0-7])(?:[;:]|m)/;
			const stripFakeCursor = (line: string): string => line.replace(/\x1b_pi:\/?fc\x07/g, "");
			const stripCursorAndMeta = (line: string): string => stripFakeCursor(line).replace(/\x1b\[28m/g, "");

			driverNoColor = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				theme: createNoColorTheme(),
				env: { ...CLEAR_TERMINAL_ENV, NO_COLOR: "1", TERM: "xterm-256color" },
			});
			await driverNoColor.startSession("startup");

			// Default terminal colorSource: zero ANSI color escapes, zero double resets, zero ANSI on borders & bash rails
			const normalLines = driverNoColor.createEditor({ text: "hello world" }).render(60);
			assertLinesWithinWidth(normalLines, 60, "F10-3 editor NO_COLOR normal");
			assertNoNaNInAnsi(normalLines, "F10-3 editor NO_COLOR normal");
			for (const cleaned of normalLines.map(stripCursorAndMeta)) {
				assert.equal(
					ANSI_COLOR_SGR_RE.test(cleaned),
					false,
					`Default NO_COLOR normal editor emitted ANSI color escape: ${JSON.stringify(cleaned)}`,
				);
				assert.equal(
					cleaned.includes("\x1b[0m\x1b[0m"),
					false,
					`Default NO_COLOR normal editor emitted redundant double reset: ${JSON.stringify(cleaned)}`,
				);
			}
			assertZeroAnsi([normalLines[0]!, normalLines[normalLines.length - 1]!], {
				label: "F10-3 editor NO_COLOR normal borders",
			});

			const bashLines = driverNoColor.createEditor({ text: "!git status" }).render(60);
			assertLinesWithinWidth(bashLines, 60, "F10-3 editor NO_COLOR bash");
			assertNoNaNInAnsi(bashLines, "F10-3 editor NO_COLOR bash");
			for (const cleaned of bashLines.map(stripCursorAndMeta)) {
				assert.equal(
					ANSI_COLOR_SGR_RE.test(cleaned),
					false,
					`Default NO_COLOR bash editor emitted ANSI color escape: ${JSON.stringify(cleaned)}`,
				);
				assert.equal(
					cleaned.includes("\x1b[0m\x1b[0m"),
					false,
					`Default NO_COLOR bash editor emitted redundant double reset: ${JSON.stringify(cleaned)}`,
				);
			}
			assertZeroAnsi([bashLines[0]!, bashLines[bashLines.length - 1]!], {
				label: "F10-3 editor NO_COLOR bash borders",
			});
			assertZeroAnsi(bashLines.slice(1, 4).map(stripFakeCursor), {
				label: "F10-3 editor NO_COLOR bash rail rows 1..3",
			});

			// Theme colorSource: strict zero ANSI (zero hardcoded \x1b[0m!) on borders & rail/prompt rows 1..3
			writeZentuiConfig(driverNoColor.agentDir, {
				colorSources: { editor: "theme" },
				colors: { editorAccent: "accent", editorPrompt: "accent" },
			});
			await driverNoColor.startSession("reload");

			const themeNormal = driverNoColor.createEditor({ text: "hello world" }).render(60);
			assertLinesWithinWidth(themeNormal, 60, "F10-3 editor NO_COLOR theme normal");
			assertZeroAnsi(
				[themeNormal[0]!, ...themeNormal.slice(1, 4).map(stripFakeCursor), themeNormal[themeNormal.length - 1]!],
				{ label: "F10-3 editor NO_COLOR theme normal borders & rows 1..3" },
			);
			for (const cleaned of themeNormal.map(stripCursorAndMeta)) {
				assert.equal(ANSI_COLOR_SGR_RE.test(cleaned), false);
				assert.equal(cleaned.includes("\x1b[0m\x1b[0m"), false);
			}

			const themeBash = driverNoColor.createEditor({ text: "!git status" }).render(60);
			assertLinesWithinWidth(themeBash, 60, "F10-3 editor NO_COLOR theme bash");
			assertZeroAnsi(
				[themeBash[0]!, ...themeBash.slice(1, 4).map(stripFakeCursor), themeBash[themeBash.length - 1]!],
				{ label: "F10-3 editor NO_COLOR theme bash borders & rows 1..3" },
			);
			for (const cleaned of themeBash.map(stripCursorAndMeta)) {
				assert.equal(ANSI_COLOR_SGR_RE.test(cleaned), false);
				assert.equal(cleaned.includes("\x1b[0m\x1b[0m"), false);
			}
		} finally {
			await driverNoColor?.dispose();
		}

		// Part A2: Legacy Theme throwing on fg("bashMode") + copyFriendly toggle
		let driverLegacy: PiHostDriver | undefined;
		try {
			const legacyTheme = loadPackTheme("truecolor");
			const origFg = legacyTheme.fg.bind(legacyTheme);
			Object.defineProperty(legacyTheme, "fg", {
				value: (color: Parameters<Theme["fg"]>[0], text: string): string => {
					if ((color as string) === "bashMode") {
						throw new Error("Unknown token: bashMode");
					}
					return origFg(color, text);
				},
				writable: true,
				configurable: true,
			});
			driverLegacy = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				theme: legacyTheme,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			});
			await driverLegacy.startSession("startup");
			const legacyBash = driverLegacy.createEditor({ text: "!ls" }).render(60);
			assertLinesWithinWidth(legacyBash, 60, "F10-3 legacy bashMode");
			assertNoNaNInAnsi(legacyBash, "F10-3 legacy bashMode");

			await driverLegacy.runCommand("zentui", "copy-friendly on");
			const copyLines = driverLegacy.createEditor({ text: "copy me" }).render(60);
			assertLinesWithinWidth(copyLines, 60, "F10-3 copyFriendly");
			assert.equal(
				copyLines.map(stripAnsi).some((l) => l.startsWith("│ ")),
				false,
				"copyFriendly mode must omit left rail │ on editor body lines",
			);
		} finally {
			await driverLegacy?.dispose();
		}

		// Part B: WrappedPolishedEditor mouseCapture drag-release outside body
		let driverWrapped: PiHostDriver | undefined;
		try {
			driverWrapped = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			});
			const wrappedEvents: Array<{ type: string; x: number; y: number }> = [];
			driverWrapped.ctx.ui.setEditorComponent((() => ({
				render: (w: number): string[] => ["─".repeat(Math.max(0, w)), "foreign body line", "─".repeat(Math.max(0, w))],
				handleInput: () => {},
				invalidate: () => {},
				getText: () => "foreign body line",
				setText: () => {},
				handleMouse(ev: TuiMouseEvent): TuiMouseEventResult | undefined {
					wrappedEvents.push({ type: ev.type, x: ev.x, y: ev.y });
					if (ev.type === "press") return { handled: true, capture: true };
					if (ev.type === "drag" || ev.type === "release") return { handled: true };
					return undefined;
				},
			})) as unknown as Parameters<typeof driverWrapped.ctx.ui.setEditorComponent>[0]);

			await driverWrapped.startSession("startup");
			const wrapped = driverWrapped.createEditor();
			wrapped.render(60);
			assert.equal(typeof wrapped.handleMouse, "function");

			assert.equal(wrapped.handleMouse!(makeMouseEvent({ type: "click", x: 5, y: 0, width: 60 })), undefined);
			assert.equal(wrappedEvents.length, 0);

			const press = wrapped.handleMouse!(makeMouseEvent({ type: "press", x: 6, y: 2, width: 60 }));
			assert.equal(press?.handled, true);
			assert.equal(press?.capture, true);
			assert.equal(wrappedEvents.length, 1);
			assert.equal(wrappedEvents[0]!.x, 4);

			wrapped.handleMouse!(makeMouseEvent({ type: "drag", x: 0, y: 0, width: 60 }));
			wrapped.handleMouse!(makeMouseEvent({ type: "drag", x: 59, y: 30, width: 60 }));
			assert.equal(wrappedEvents.length, 3, "WrappedPolishedEditor must forward out-of-body drag while captured");

			wrapped.handleMouse!(makeMouseEvent({ type: "release", x: 0, y: 35, width: 60 }));
			assert.equal(wrappedEvents.length, 4, "WrappedPolishedEditor must forward out-of-body release");

			assert.equal(wrapped.handleMouse!(makeMouseEvent({ type: "drag", x: 0, y: 0, width: 60 })), undefined);
			assert.equal(wrappedEvents.length, 4);
		} finally {
			await driverWrapped?.dispose();
		}

		// Part C: Standalone PolishedEditor mouseCapture drag-release outside body
		let driverStandalone: PiHostDriver | undefined;
		const origCustomEditorMouse = Object.getOwnPropertyDescriptor(CustomEditor.prototype, "handleMouse");
		try {
			driverStandalone = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			});
			await driverStandalone.startSession("startup");
			const standaloneEvents: Array<{ type: string; x: number; y: number }> = [];
			Object.defineProperty(CustomEditor.prototype, "handleMouse", {
				value(ev: TuiMouseEvent): TuiMouseEventResult | undefined {
					standaloneEvents.push({ type: ev.type, x: ev.x, y: ev.y });
					if (ev.type === "press") return { handled: true, capture: true };
					if (ev.type === "drag" || ev.type === "release") return { handled: true };
					return undefined;
				},
				writable: true,
				configurable: true,
			});

			const ed = driverStandalone.createEditor({ text: "standalone body" });
			ed.render(60);
			assert.equal(typeof ed.handleMouse, "function");

			const pRes = ed.handleMouse!(makeMouseEvent({ type: "press", x: 6, y: 2, width: 60 }));
			assert.equal(pRes?.handled, true);
			assert.equal(pRes?.capture, true);

			ed.handleMouse!(makeMouseEvent({ type: "drag", x: 0, y: 0, width: 60 }));
			ed.handleMouse!(makeMouseEvent({ type: "release", x: 0, y: 25, width: 60 }));
			assert.equal(
				standaloneEvents.map((e) => e.type).join(","),
				"press,drag,release",
				"Standalone PolishedEditor must forward out-of-body drag and release while captured",
			);

			assert.equal(ed.handleMouse!(makeMouseEvent({ type: "click", x: 5, y: 0, width: 60 })), undefined);
			assert.equal(standaloneEvents.length, 3);
		} finally {
			if (origCustomEditorMouse) {
				Object.defineProperty(CustomEditor.prototype, "handleMouse", origCustomEditorMouse);
			} else {
				Reflect.deleteProperty(CustomEditor.prototype, "handleMouse");
			}
			await driverStandalone?.dispose();
		}

		assertPrototypesStock("F10-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Degenerate widths (0, -1, 1, 2, 7, 11, NaN, Infinity, -Infinity, fractional) never crash or overflow across all chrome components", async () => {
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		try {
			await driver.startSession("startup");

			const editor = driver.createEditor({ text: "hello\n!bash check" });
			const bashTool = driver.createToolExecution({
				toolName: "bash",
				args: { command: "echo 'narrow test'", timeout: 5 },
				result: { content: [{ type: "text", text: "narrow test" }], isError: false },
				isPartial: false,
			});
			const userMsg = driver.createUserMessage("Hello world with CJK 桜テスト");
			const modelSel = driver.createSelector("model");
			const settingsSel = driver.createSelector("settings");
			const thinkingMd = driver.createThinkingMarkdown("Step one\n\nStep two", {
				messageType: "assistant-thinking",
			});

			const sakuraChrome = [
				["PolishedEditor", editor],
				["ToolExecutionComponent", bashTool],
				["UserMessageComponent", userMsg],
				["ModelSelectorComponent", modelSel],
				["SettingsSelectorComponent", settingsSel],
			] as const;

			// Non-finite & non-positive widths on all 5 Sakura chrome components: zero throws, array of strings, zero NaN, visibleWidth === 0 for finite <= 0
			for (const badW of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				for (const [label, comp] of sakuraChrome) {
					const lines = comp.render(badW);
					assert.ok(Array.isArray(lines), `${label}.render(${String(badW)}) must return an array`);
					assertNoNaNInAnsi(lines, `F10-4 ${label} w=${String(badW)}`);
					if (Number.isFinite(badW) && badW <= 0) {
						for (const line of lines) {
							assert.equal(
								visibleWidth(line),
								0,
								`${label}.render(${badW}) line must have visibleWidth 0, got ${JSON.stringify(line)}`,
							);
						}
					}
				}
			}

			// Positive sub-minimum & fractional widths across all chrome components + ThinkingMarkdown
			// (Note: below Sakura's MIN_WIDTH fallback, stock Pi Box/SettingsList enforces its own padding floor.)
			const boundedMinWidth = new Map<string, number>([
				["PolishedEditor", 1],
				["ModelSelectorComponent", 1],
				["ThinkingMarkdown", 1],
				["SettingsSelectorComponent", 3],
				["UserMessageComponent", 8],
				["ToolExecutionComponent", 12],
			]);
			for (const w of [1, 2, 6, 7, 8, 11, 12, 19.7, 24.9]) {
				const limit = Math.floor(w);
				for (const [label, comp] of [...sakuraChrome, ["ThinkingMarkdown", thinkingMd] as const]) {
					const lines = comp.render(w);
					assertNoNaNInAnsi(lines, `F10-4 ${label} w=${w}`);
					if (limit >= (boundedMinWidth.get(label) ?? 1)) {
						assertLinesWithinWidth(lines, limit, `F10-4 ${label} w=${w}`);
					}
				}
			}

			// thinking-trail markdown transformer: finite sub-minimum widths (<7) pass through untouched;
			// non-finite widths safely fall back without crashing or emitting NaN ANSI and render cleanly within 100 cols
			const trailInput = "Step one\n\nStep two";
			for (const w of [0, -1, 6]) {
				const out = driver.applyMarkdownTransformers(trailInput, {
					messageType: "assistant-thinking",
					availableWidth: w,
				});
				assert.equal(out, trailInput, `thinking-trail at finite width ${w} must pass through untouched`);
			}
			for (const badW of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				const out = driver.applyMarkdownTransformers(trailInput, {
					messageType: "assistant-thinking",
					availableWidth: badW,
				});
				assert.equal(typeof out, "string", `thinking-trail at width ${String(badW)} must return a string`);
				assert.ok(out.length > 0, `thinking-trail at width ${String(badW)} must return non-empty output`);
				assertNoNaNInAnsi(out, `F10-4 thinking-trail w=${String(badW)}`);
				const renderedMd = new Markdown(out, 0, 0, getMarkdownTheme()).render(100);
				assertLinesWithinWidth(renderedMd, 100, `F10-4 thinking-trail md w=${String(badW)}`);
				assertNoNaNInAnsi(renderedMd, `F10-4 thinking-trail md w=${String(badW)}`);
			}
			const transformed20 = driver.applyMarkdownTransformers(trailInput, {
				messageType: "assistant-thinking",
				availableWidth: 20,
			});
			const transformed20Plain = stripAnsi(transformed20);
			assert.ok(
				transformed20Plain.includes("✦ Thought trail"),
				`Expected thought trail at width 20:\n${transformed20Plain}`,
			);

			// Stock fallback boundaries
			assert.equal(stripAnsi(editor.render(2).join("\n")).includes("│ "), false);
			assert.notEqual(stripAnsi(userMsg.render(7)[0] ?? ""), "─".repeat(7));
			assert.equal(stripAnsi(userMsg.render(12)[0] ?? ""), "─".repeat(12));
			assert.equal(stripAnsi(bashTool.render(11).join("\n")).includes("╭─"), false);
			assert.ok(stripAnsi(bashTool.render(24).join("\n")).includes("╭─"));
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F10-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("thinking-trail handles CRLF code fences, inner fenced </thinking> tags, >16 step cap, streaming vs final unclosed tags, plain-text fast path, and extreme backtick runs", async () => {
		const driver = await createPiHost({
			extensions: ["zentui"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		try {
			await driver.startSession("startup");

			// Case A: CRLF outer code fence
			const crlfOuter =
				"```md\r\n<thinking>\r\ninside outer fence\r\n</thinking>\r\n```\r\n\r\n<thinking>\r\nReal step after CRLF fence\r\n</thinking>\r\n\r\nFinal answer.";
			const outA = driver.applyMarkdownTransformers(crlfOuter, {
				messageType: "assistant",
				availableWidth: 80,
				isStreaming: false,
			});
			const plainA = stripAnsi(outA);
			assert.ok(
				plainA.includes("<thinking>\r\ninside outer fence\r\n</thinking>"),
				`Outer CRLF fenced <thinking> must stay literal:\n${plainA}`,
			);
			assert.ok(plainA.includes("✦ Thought trail"), `Real <thinking> after CRLF closing fence must transform:\n${plainA}`);
			assert.ok(plainA.includes("Real step after CRLF fence"));
			assert.ok(plainA.includes("Final answer."));

			// Case B: Inner fenced </thinking>, </think>, </thought> (LF, CRLF, tilde ~~~) must NOT prematurely close block
			for (const variant of [
				{ tag: "thinking", fence: "```", eol: "\n" },
				{ tag: "think", fence: "```", eol: "\r\n" },
				{ tag: "thought", fence: "~~~", eol: "\r\n" },
			]) {
				const src = [
					`<${variant.tag}>`,
					"Step 1 before inner code block",
					"",
					`${variant.fence}xml`,
					`</${variant.tag}>`,
					variant.fence,
					"",
					"Step 2 AFTER inner fenced closing tag",
					`</${variant.tag}>`,
					"",
					"Visible reply text.",
				].join(variant.eol);
				const out = driver.applyMarkdownTransformers(src, {
					messageType: "assistant",
					availableWidth: 80,
					isStreaming: false,
				});
				const plain = stripAnsi(out);
				const trailMatches = plain.match(/✦ Thought trail/g) ?? [];
				assert.equal(trailMatches.length, 1, `${variant.tag}/${variant.fence} expected exactly 1 Thought trail:\n${plain}`);
				assert.ok(plain.includes("Step 1 before inner code block"), `${variant.tag}: missing Step 1:\n${plain}`);
				assert.ok(
					plain.includes("Step 2 AFTER inner fenced closing tag"),
					`${variant.tag}: inner fenced closing tag prematurely terminated block:\n${plain}`,
				);
				const replyPart = plain.slice(plain.indexOf("Visible reply text."));
				assert.equal(
					replyPart.includes(`</${variant.tag}>`),
					false,
					`${variant.tag}: stray closing tag leaked outside trail:\n${plain}`,
				);
			}

			// Case C: >16 body-line truncation cap (25 steps -> 16 visible + "╰─ … +9 more")
			const steps25 = Array.from({ length: 25 }, (_, i) => `Step ${i + 1}`).join("\n\n");
			const outC = stripAnsi(
				driver.applyMarkdownTransformers(steps25, {
					messageType: "assistant-thinking",
					availableWidth: 80,
				}),
			);
			assert.ok(outC.includes("✦ Thought trail · 25 steps"), `Expected 25-step header:\n${outC}`);
			assert.ok(outC.includes("╰─ … +9 more"), `Expected 16-line cap footer (+9 more):\n${outC}`);
			const renderedC = driver.createThinkingMarkdown(steps25, { messageType: "assistant-thinking" }).render(80);
			assertLinesWithinWidth(renderedC, 80, "F10-5 25-step trail");

			// Case D: Unclosed streaming vs final, mid-line literal, empty block, plain-text fast path
			const unclosed = "<thinking>\nStreaming thought";
			const streamOut = stripAnsi(
				driver.applyMarkdownTransformers(unclosed, {
					messageType: "assistant",
					availableWidth: 80,
					isStreaming: true,
				}),
			);
			assert.ok(streamOut.includes("✦ Thought trail"));

			const finalOut = stripAnsi(
				driver.applyMarkdownTransformers(unclosed, {
					messageType: "assistant",
					availableWidth: 80,
					isStreaming: false,
				}),
			);
			assert.ok(finalOut.includes("<thinking>"));
			assert.equal(finalOut.includes("✦ Thought trail"), false);

			const midLine = "Models emit <thinking> tags inline";
			assert.equal(
				driver.applyMarkdownTransformers(midLine, { messageType: "assistant", availableWidth: 80 }),
				midLine,
			);

			const emptyBlock = "<thinking>\n\n</thinking>\n\nActual reply.";
			const emptyOut = stripAnsi(
				driver.applyMarkdownTransformers(emptyBlock, {
					messageType: "assistant",
					availableWidth: 80,
				}),
			);
			assert.equal(emptyOut.includes("<thinking>"), false);
			assert.equal(emptyOut.includes("✦ Thought trail"), false);
			assert.ok(emptyOut.includes("Actual reply."));

			const plainText = "Regular markdown **bold** and `code`";
			assert.strictEqual(
				driver.applyMarkdownTransformers(plainText, { messageType: "assistant", availableWidth: 80 }),
				plainText,
			);

			// Case E: Extreme backtick runs (140,000 backticks -> zero Math.max(...runs) call-stack overflow!)
			const backtickStorm = `Step with ${"`x".repeat(140_000)}`;
			const stormOut = stripAnsi(
				driver.applyMarkdownTransformers(backtickStorm, {
					messageType: "assistant-thinking",
					availableWidth: 80,
				}),
			);
			assert.ok(stormOut.includes("✦ Thought trail"));
			const stormRendered = driver
				.createThinkingMarkdown("Step one `a` `b`", { messageType: "assistant-thinking" })
				.render(80);
			assertLinesWithinWidth(stormRendered, 80, "F10-5 backtick rendered");
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F10-5");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Chrome SGR/BiDi isolation, shell-call hostile args & highlight fallback, UserMessage multi-OSC-133, live-context token dedupe, and stock prototype restoration", async (t: TestContext) => {
		// Parts A & B: ToolExecutionComponent SGR/BiDi isolation + shell-call hostile args / collapse cap
		let driverAB: PiHostDriver | undefined;
		try {
			driverAB = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			});
			await driverAB.startSession("startup");

			// Part A: Unclosed SGR bleed before right rail + hostile ESC/CSI/OSC/BEL controls in tool name
			const hostileTool = driverAB.createToolExecution({
				toolName: "read\x1b[31m_file\x1b]0;pwn\x07",
				toolDefinition: {
					renderCall: () => ({ render: () => ["call"], invalidate: () => {} }),
					renderResult: () => ({
						render: () => ["\x1b[31;1munclosed bold red body line", "\x1b[48;2;255;0;0munclosed bg bleed"],
						invalidate: () => {},
					}),
				},
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
			});
			const toolLines = hostileTool.render(64);
			assertLinesWithinWidth(toolLines, 64, "F10-6 Part A");
			assertNoHostileControls(toolLines, { label: "F10-6 Part A" });
			assertNoNaNInAnsi(toolLines, "F10-6 Part A");
			for (const line of toolLines) {
				assertSgrBalancedOrReset(line, "F10-6 Part A");
			}
			const bleedLine = toolLines.find((l) => l.includes("unclosed bold red body line"));
			assert.ok(bleedLine, "Expected body line with unclosed SGR");
			const afterText = bleedLine.slice(bleedLine.indexOf("unclosed bold red body line") + "unclosed bold red body line".length);
			const rightRailIdx = afterText.lastIndexOf("│");
			assert.ok(rightRailIdx >= 0, `Expected right rail │ in: ${bleedLine}`);
			assert.match(
				afterText.slice(0, rightRailIdx),
				/\x1b\[0?m/,
				`Right rail must be preceded by SGR reset to prevent body bleed: ${JSON.stringify(bleedLine)}`,
			);

			// Part B: shell-call hostile controls/BiDi, negative/NaN timeout, 5-line collapse cap, non-string command
			const bashHostile = driverAB.createToolExecution({
				toolName: "bash",
				args: {
					command: "echo '\x1b[2J\x1b]0;title\x07\u202ehi'\nline2\nline3\nline4\nline5\nline6\nline7",
					timeout: -5,
				},
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
				expanded: false,
			});
			const bashLines = bashHostile.render(60);
			assertLinesWithinWidth(bashLines, 60, "F10-6 Part B hostile bash");
			assertNoHostileControls(bashLines, { label: "F10-6 Part B hostile bash" });
			assertNoBidiOverrides(bashLines, "F10-6 Part B hostile bash");
			assertNoNaNInAnsi(bashLines, "F10-6 Part B hostile bash");
			const bashPlain = stripAnsi(bashLines.join("\n"));
			assert.equal(bashPlain.includes("timeout -5s"), false, "Negative timeout must be omitted");
			assert.match(bashPlain, /… \+\d+ lines/, `Collapsed 7-line command must cap at 5 rows with overflow hint:\n${bashPlain}`);

			const nonStringCmd = driverAB.createToolExecution({
				toolName: "bash",
				args: { command: 12345 as unknown as string },
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
			});
			const nonStrLines = nonStringCmd.render(60);
			assertLinesWithinWidth(nonStrLines, 60, "F10-6 Part B non-string cmd");
			assertNoNaNInAnsi(nonStrLines, "F10-6 Part B non-string cmd");

			const nanTimeout = driverAB.createToolExecution({
				toolName: "bash",
				args: { command: "echo ok", timeout: Number.NaN },
				result: { content: [{ type: "text", text: "ok" }], isError: false },
				isPartial: false,
			});
			const nanTimeoutPlain = stripAnsi(nanTimeout.render(60).join("\n"));
			assert.equal(/NaN/i.test(nanTimeoutPlain), false, `NaN timeout leaked: ${nanTimeoutPlain}`);
		} finally {
			await driverAB?.dispose();
		}

		// Part C: UserMessageComponent OSC 133 prefix preservation + blank icons.rail ignored
		let driverC: PiHostDriver | undefined;
		try {
			driverC = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			});
			writeZentuiConfig(driverC.agentDir, { icons: { rail: "   " } });
			await driverC.startSession("startup");
			const um = driverC.createUserMessage("Prompt body\nsecond line");
			const umLines = um.render(60);
			assertLinesWithinWidth(umLines, 60, "F10-6 Part C userMsg");
			assertNoHostileControls(umLines, { allowOsc133: true, label: "F10-6 Part C userMsg" });
			assert.ok(
				umLines.map(stripAnsi).some((l) => l.startsWith("│ ")),
				"Blank rail override must fall back to default │",
			);
			const oscLines = umLines.filter((l) => l.includes("\x1b]133;"));
			assert.ok(
				oscLines.length >= 2,
				`Expected at least 2 OSC 133 zone marker lines in UserMessage output, got ${oscLines.length}: ${JSON.stringify(umLines)}`,
			);
			assert.ok(
				oscLines.some((l) => l.includes("\x1b]133;A")),
				`Expected OSC 133;A prompt-start zone marker in ${JSON.stringify(oscLines)}`,
			);
			assert.ok(
				oscLines.some((l) => l.includes("\x1b]133;B")),
				`Expected OSC 133;B command-start zone marker in ${JSON.stringify(oscLines)}`,
			);
			assert.ok(
				oscLines.some((l) => l.includes("\x1b]133;C")),
				`Expected OSC 133;C output-start zone marker in ${JSON.stringify(oscLines)}`,
			);
			for (const line of oscLines) {
				assert.ok(
					line.startsWith("\x1b]133;"),
					`OSC 133 zone marker must stay at column 0 BEFORE left rail: ${JSON.stringify(line)}`,
				);
				assert.ok(
					stripAnsi(line).startsWith("│ "),
					`OSC 133 line must preserve left rail │ immediately after zone marker: ${JSON.stringify(line)}`,
				);
			}
		} finally {
			await driverC?.dispose();
		}

		// Part D: live-context unchanged-token dedupe & abort/tool clear + stock prototype restoration
		const clock = useFakeClock(t);
		let driverD: PiHostDriver | undefined;
		try {
			driverD = await createPiHost({
				extensions: ["zentui"],
				trusted: false,
				env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
				model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
				contextUsage: undefined,
			});
			writeZentuiConfig(driverD.agentDir, {
				footerFormat: "$context",
				projectRefreshIntervalMs: 0,
				animations: { footerPulse: false },
			});
			await driverD.startSession("startup");
			clock.tick(10);
			await driverD.emit("agent_start");

			await driverD.emit("message_update", {
				message: { role: "assistant", usage: { totalTokens: 40_000 } },
				assistantMessageEvent: { type: "text_delta", delta: "a" },
			});
			clock.tick(300);
			assert.ok(
				stripAnsi(driverD.renderFooter(80)[0]!).includes("20%/200k"),
				`Expected streaming 20%/200k after debounce, got: ${stripAnsi(driverD.renderFooter(80)[0]!)}`,
			);

			const countAfterFirst = driverD.tui.requestRenderCount;
			for (let i = 0; i < 5; i += 1) {
				await driverD.emit("message_update", {
					message: { role: "assistant", usage: { totalTokens: 40_000 } },
					assistantMessageEvent: { type: "text_delta", delta: "b" },
				});
			}
			clock.step(1_000, 100);
			assert.equal(
				driverD.tui.requestRenderCount,
				countAfterFirst,
				"Identical totalTokens streaming updates must be deduplicated with 0 redundant renders",
			);

			// Aborted message_end clears live streaming context
			await driverD.emit("message_end", {
				message: { role: "assistant", stopReason: "aborted", usage: { totalTokens: 40_000 } },
			});
			assert.equal(stripAnsi(driverD.renderFooter(80)[0]!).includes("20%/200k"), false);

			// New streaming update -> tool_execution_start clears live context
			await driverD.emit("message_update", {
				message: { role: "assistant", usage: { totalTokens: 60_000 } },
				assistantMessageEvent: { type: "text_delta", delta: "c" },
			});
			clock.tick(300);
			assert.ok(stripAnsi(driverD.renderFooter(80)[0]!).includes("30%/200k"));

			await driverD.emit("tool_execution_start", { toolCallId: "t-live", toolName: "bash", args: {} });
			assert.equal(stripAnsi(driverD.renderFooter(80)[0]!).includes("30%/200k"), false);

			clock.restore();
			await driverD.shutdownSession("quit");
			assertPrototypesStock("F10-6 teardown");
		} finally {
			clock.restore();
			await driverD?.dispose();
		}
		assertPrototypesStock("F10-6 final");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Standalone Extensions (claude-shimmer, matrix, header, changelog) Edges", () => {
	test("claude-shimmer suppresses false completion notice on pre-message API error and aborted runs, and recovers cleanly on next run", async (t: TestContext) => {
		const clock = useFakeClock(t);
		const driver = await createPiHost({
			extensions: ["claude-shimmer"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
		});
		try {
			await driver.startSession("startup");
			const completionNotices = () => driver.notifications.filter((n) => /✻ .+ for /.test(stripAnsi(n.message)));

			// Scenario A1: Pre-message API error (stopReason: "error" in agent_end, NO message_end)
			await driver.emit("agent_start");
			clock.step(2_000, 90);
			assert.notEqual(driver.workingMessage, undefined, "Expected active shimmer workingMessage during run");
			await driver.emit("agent_end", {
				messages: [
					{
						role: "assistant",
						stopReason: "error",
						errorMessage: "429 Too Many Requests",
						content: [],
					},
				],
			});
			await driver.emit("agent_settled", { aborted: false });
			assert.equal(completionNotices().length, 0, "Pre-message API error must NOT emit false completion notice");
			assert.equal(driver.workingMessage, undefined);
			assert.equal(driver.workingIndicator, undefined);

			// Scenario A2: Pre-message API failure with user-only messages (zero assistant messages produced)
			await driver.emit("agent_start");
			clock.step(2_000, 90);
			await driver.emit("agent_end", {
				messages: [{ role: "user", content: "hello" }],
			});
			await driver.emit("agent_settled", { aborted: false });
			assert.equal(
				completionNotices().length,
				0,
				"Pre-message failure with zero assistant messages must NOT emit false completion notice",
			);

			// Scenario B1: Aborted via agent_settled.aborted === true
			await driver.emit("agent_start");
			clock.step(2_000, 90);
			const b1Message = {
				role: "assistant",
				stopReason: "stop",
				usage: { output: 12 },
				content: [{ type: "text", text: "partial" }],
			};
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial" },
			});
			await driver.emit("message_end", { message: b1Message });
			await driver.emit("agent_end", { messages: [b1Message] });
			await driver.emit("agent_settled", { aborted: true });
			assert.equal(completionNotices().length, 0, "Aborted agent_settled must emit 0 completion notices");

			// Scenario B2: Aborted via ctx.signal.aborted (must emit agent_end before agent_settled per Pi 1.7.0 lifecycle)
			await driver.emit("agent_start");
			clock.step(2_000, 90);
			const b2Message = {
				role: "assistant",
				stopReason: "stop",
				usage: { output: 12 },
				content: [{ type: "text", text: "done" }],
			};
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_end", { message: b2Message });
			driver.abort();
			await driver.emit("agent_end", { messages: [b2Message] });
			await driver.emit("agent_settled", { aborted: false });
			assert.equal(completionNotices().length, 0, "ctx.signal.aborted must suppress completion notice");
			driver.resetAbort();

			// Scenario C: Clean run recovers and emits exactly 1 completion notice
			await driver.emit("agent_start");
			clock.step(2_000, 90);
			const finalAssistantMessage = {
				role: "assistant",
				stopReason: "stop",
				usage: { output: 42 },
				content: [{ type: "text", text: "clean reply" }],
			};
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "clean reply" },
			});
			await driver.emit("message_end", { message: finalAssistantMessage });
			await driver.emit("agent_end", { messages: [finalAssistantMessage] });
			await driver.emit("agent_settled", { aborted: false });

			const notices = completionNotices();
			assert.equal(notices.length, 1, `Expected 1 completion notice after recovery, got ${JSON.stringify(notices)}`);
			assert.equal(notices[0]!.type, "info");
			assert.match(stripAnsi(notices[0]!.message), /^✻ .+ for \d+s$/);
			assert.equal(driver.workingMessage, undefined);
			assert.equal(driver.workingIndicator, undefined);

			// Scenario D: Streaming thinking_end, text_end, toolcall_start/delta/end progression
			// AND >52 KB authoritative-usage message_end fast path (must use exact usage.output without 52KB fallback scan)
			const parseEstTokens = (hud: string): number => {
				const m = /↓ ~(\d+) tokens/.exec(hud);
				assert.ok(m, `Expected estimated token reading (↓ ~N tokens) in HUD: ${JSON.stringify(hud)}`);
				return Number.parseInt(m[1]!, 10);
			};

			await driver.emit("agent_start");
			await driver.emit("turn_start", { turnIndex: 0, timestamp: clock.now() });
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });

			// Thinking stream: start -> delta -> end (redundant thinking_end must not double-count deltas)
			const thinkChunk = "t".repeat(120);
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
			});
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: thinkChunk },
			});
			clock.step(1_800, 90);
			const estAfterThinkDelta = parseEstTokens(stripAnsi(driver.workingMessage!));
			assert.ok(estAfterThinkDelta >= 25, `Expected settled >= 25 est tokens after thinking_delta, got ${estAfterThinkDelta}`);

			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: thinkChunk },
			});
			clock.step(900, 90);
			const estAfterThinkEnd = parseEstTokens(stripAnsi(driver.workingMessage!));
			assert.equal(
				estAfterThinkEnd,
				estAfterThinkDelta,
				`thinking_end must skip redundant scan when deltas already tracked (${estAfterThinkDelta} -> ${estAfterThinkEnd})`,
			);

			// Text stream: start -> delta -> end (redundant text_end must not double-count deltas)
			const textChunk = "w".repeat(160);
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_start", contentIndex: 1 },
			});
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: textChunk },
			});
			clock.step(1_800, 90);
			const estAfterTextDelta = parseEstTokens(stripAnsi(driver.workingMessage!));
			assert.ok(
				estAfterTextDelta > estAfterThinkEnd,
				`text_delta must advance token estimate (${estAfterThinkEnd} -> ${estAfterTextDelta})`,
			);

			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_end", contentIndex: 1, content: textChunk },
			});
			clock.step(900, 90);
			const estAfterTextEnd = parseEstTokens(stripAnsi(driver.workingMessage!));
			assert.equal(
				estAfterTextEnd,
				estAfterTextDelta,
				`text_end must skip redundant scan when deltas already tracked (${estAfterTextDelta} -> ${estAfterTextEnd})`,
			);

			// Toolcall stream: start -> delta -> end
			const toolDelta = `{"path":"src/app.ts","content":"${"c".repeat(240)}"}`;
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "toolcall_start", contentIndex: 2 },
			});
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: toolDelta },
			});
			clock.step(2_500, 90);
			const estAfterToolDelta = parseEstTokens(stripAnsi(driver.workingMessage!));
			assert.ok(
				estAfterToolDelta > estAfterTextEnd,
				`toolcall_delta must advance token estimate (${estAfterTextEnd} -> ${estAfterToolDelta})`,
			);
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 2,
					toolCall: { id: "tc-stream-1", name: "write", arguments: { path: "src/app.ts", content: "c".repeat(240) } },
				},
			});
			clock.step(1_200, 90);
			const estAfterToolEnd = parseEstTokens(stripAnsi(driver.workingMessage!));
			assert.ok(
				estAfterToolEnd >= estAfterToolDelta && estAfterToolEnd <= estAfterToolDelta + 5,
				`toolcall_end must not double-count tracked toolcall_delta payload (${estAfterToolDelta} -> ${estAfterToolEnd})`,
			);
			assertNoNaNInAnsi(driver.workingMessage!, "F12-1 Scenario D toolcall_end");
			assertSgrBalancedOrReset(driver.workingMessage!, "F12-1 Scenario D toolcall_end");

			// > 52 KB text payload WITH authoritative usage.output: 420 -> exact 420 tokens, no ~, no 52KB fallback (~15k)
			const largeAuthoritativeMsg = {
				role: "assistant",
				stopReason: "stop",
				usage: { input: 500, output: 420 },
				content: [{ type: "text", text: "x".repeat(60_000) }],
			};
			await driver.emit("message_end", { message: largeAuthoritativeMsg });
			clock.step(180, 90);
			const largeFinalHud = stripAnsi(driver.workingMessage!);
			assert.ok(
				largeFinalHud.includes("420 tokens"),
				`>52 KB message_end with authoritative usage.output must render exact 420 tokens: ${largeFinalHud}`,
			);
			assert.equal(largeFinalHud.includes("~"), false, `authoritative usage must omit tilde ~: ${largeFinalHud}`);
			assertNoNaNInAnsi(driver.workingMessage!, "F12-1 Scenario D large authoritative");
			assertSgrBalancedOrReset(driver.workingMessage!, "F12-1 Scenario D large authoritative");

			await driver.emit("agent_end", { messages: [largeAuthoritativeMsg] });
			await driver.emit("agent_settled", { aborted: false });
			assert.equal(completionNotices().length, 2, "Scenario D clean run emits completion notice");
			assert.equal(driver.workingMessage, undefined);
			assert.equal(driver.workingIndicator, undefined);
		} finally {
			clock.restore();
			await driver.dispose();
		}
		assertPrototypesStock("F12-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("claude-shimmer pauses clock & freezes stall timer on ui_prompt_start/end, survives malformed payloads, resets activeToolCount on turn_start, and restores UI on session_shutdown", async (t: TestContext) => {
		const clock = useFakeClock(t);
		const driver = await createPiHost({
			extensions: ["claude-shimmer"],
			trusted: false,
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			theme: loadPackTheme("truecolor"),
		});
		try {
			await driver.startSession("startup");
			await driver.emit("agent_start");
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streaming" },
			});
			clock.step(360, 90);
			const prePromptCallCount = driver.workingMessageCalls.length;
			assert.ok(prePromptCallCount > 0);

			// Part A: ui_prompt_start pauses clock & freezes stall timer across 6,000 ms (2x 3s coral stall threshold)
			await driver.emit("ui_prompt_start", { reason: "ui_prompt", kind: "custom" });
			clock.step(6_000, 90);
			assert.equal(
				driver.workingMessageCalls.length,
				prePromptCallCount,
				"claude-shimmer clock must pause completely during ui_prompt_start",
			);

			await driver.emit("ui_prompt_end", { reason: "ui_prompt", kind: "custom" });
			clock.step(180, 90);
			assert.ok(driver.workingMessageCalls.length > prePromptCallCount, "Shimmer must resume after ui_prompt_end");
			assert.notEqual(driver.workingMessage, undefined);
			assertNoNaNInAnsi(driver.workingMessage!, "F12-2 resume");
			assert.equal(
				driver.workingMessage!.includes("38;2;255;143;163"),
				false,
				`Stall timer must freeze during 6s modal instead of flashing coral (#FF8FA3): ${JSON.stringify(driver.workingMessage)}`,
			);

			// Part B: Malformed payloads + orphaned tool_execution_start reset on turn_start
			await driver.emit("message_start", {});
			await driver.emit("message_update", {
				message: null as unknown as Record<string, unknown>,
				assistantMessageEvent: undefined as unknown as Record<string, unknown>,
			});
			await driver.emit("message_end", {
				message: { role: "assistant", content: "not-an-array", usage: null },
			});
			await driver.emit("tool_execution_start", { toolCallId: "orphan-1", toolName: "bash", args: {} });
			clock.step(180, 90);

			// Next turn starts without tool_execution_end -> activeToolCount must reset to 0.
			// A leaked activeToolCount > 0 suppresses stall detection, so after 6,000 ms without further deltas
			// the coral stall tint (#FF8FA3 = 38;2;255;143;163) MUST appear iff activeToolCount was reset to 0.
			await driver.emit("turn_start", { turnIndex: 1, timestamp: clock.now() });
			await driver.emit("message_start", { message: { role: "assistant", content: [] } });
			await driver.emit("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "next turn" },
			});
			clock.step(6_000, 90);
			assert.notEqual(driver.workingMessage, undefined);
			assertNoNaNInAnsi(driver.workingMessage!, "F12-2 next turn stall");
			assert.equal(
				driver.workingMessage!.includes("38;2;255;143;163"),
				true,
				`turn_start must reset orphaned activeToolCount to 0 so coral stall tint (#FF8FA3) activates after 6s: ${JSON.stringify(driver.workingMessage)}`,
			);

			// Part C: session_shutdown restores UI & stops clock; session_start clears stale active run
			await driver.shutdownSession("quit");
			assert.equal(driver.workingMessage, undefined, "session_shutdown must restore workingMessage to undefined");
			assert.equal(driver.workingIndicator, undefined, "session_shutdown must restore workingIndicator to undefined");
			const callsAtShutdown = driver.workingMessageCalls.length;
			clock.step(1_000, 90);
			assert.equal(driver.workingMessageCalls.length, callsAtShutdown, "Zero timer ticks allowed after session_shutdown");

			await driver.startSession("new");
			clock.step(500, 90);
			assert.equal(driver.workingMessageCalls.length, callsAtShutdown, "session_start must clear stale active run");
		} finally {
			clock.restore();
			await driver.dispose();
		}
		assertPrototypesStock("F12-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("/sakura-matrix rejects extra trailing tokens & invalid ranges, tolerates missing ctx.isIdle, guards hasUI: false preview, and survives corrupt/oversized config", async () => {
		// Part A: Extra trailing tokens & out-of-range/invalid CLI args
		const driverA = await createPiHost({ extensions: ["matrix"], trusted: false });
		try {
			await driverA.startSession("startup");

			const badArgs = [
				"on foo",
				"off bar",
				"status extra",
				"help extra",
				"preview now",
				"fps 12 34",
				"density 0.70 extra",
				"height 4 extra",
				"fps 7",
				"fps 19",
				"fps abc",
				"fps NaN",
				"density 0.44",
				"density 0.96",
				"height 2",
				"height 7",
				"warp",
			];
			for (const arg of badArgs) {
				const prevLen = driverA.notifications.length;
				await driverA.runCommand("sakura-matrix", arg);
				assert.ok(driverA.notifications.length > prevLen, `Expected error notification for /sakura-matrix ${arg}`);
				const latest = driverA.notifications[driverA.notifications.length - 1]!;
				assert.equal(latest.type, "error", `Expected "error" for /sakura-matrix ${arg}, got ${JSON.stringify(latest)}`);
				assert.equal(driverA.getWidget("sakura-matrix-engine"), undefined);
			}
			assert.equal(existsSync(join(driverA.agentDir, MATRIX_CONFIG_NAME)), false);
		} finally {
			await driverA.dispose();
		}

		// Part B: omitIsIdle: true (host omitting ctx.isIdle)
		let driverB: PiHostDriver | undefined;
		try {
			driverB = await createPiHost({ extensions: ["matrix"], omitIsIdle: true, trusted: false });
			await driverB.startSession("startup");
			await driverB.runCommand("sakura-matrix", "on");
			assert.equal(readMatrixConfig(driverB.agentDir).enabled, true);
			assert.ok(driverB.notifications.some((n) => /Sakura Matrix enabled/i.test(n.message)));
		} finally {
			await driverB?.dispose();
		}

		// Part C: hasUI: false headless print mode
		let driverC: PiHostDriver | undefined;
		try {
			driverC = await createPiHost({ extensions: ["matrix"], hasUI: false, mode: "print", trusted: false });
			await driverC.startSession("startup");
			await driverC.runCommand("sakura-matrix", "preview");
			assert.equal(driverC.getWidget("sakura-matrix-engine"), undefined);
			await driverC.runCommand("sakura-matrix", "fps 12");
			assert.equal(readMatrixConfig(driverC.agentDir).fps, 12);
		} finally {
			await driverC?.dispose();
		}

		// Part D: Corrupt & oversized (>1 MiB) sakura-cyberdeck-matrix.json
		const sandbox = createTempSandbox("sakura-e2e-f12-matrix-cfg-");
		try {
			const dirCorrupt = sandbox.mkdir("corrupt");
			writeRawConfig(dirCorrupt, MATRIX_CONFIG_NAME, "{not-valid-json");
			let driverCorrupt: PiHostDriver | undefined;
			try {
				driverCorrupt = await createPiHost({ extensions: ["matrix"], agentDir: dirCorrupt, trusted: false });
				await driverCorrupt.startSession("startup");
				assert.ok(
					driverCorrupt.notifications.some((n) => n.type === "warning"),
					"Matrix startup must emit warning when config JSON is corrupt",
				);
				await driverCorrupt.runCommand("sakura-matrix", "status");
				assert.equal(readFileSync(join(dirCorrupt, MATRIX_CONFIG_NAME), "utf8"), "{not-valid-json");
				await driverCorrupt.runCommand("sakura-matrix", "on");
				assert.equal(readMatrixConfig(dirCorrupt).enabled, true);
			} finally {
				await driverCorrupt?.dispose();
			}

			const dirOver = sandbox.mkdir("oversized");
			const overPath = writeOversizedConfig(dirOver, MATRIX_CONFIG_NAME, 1_200_000);
			const origSize = statSync(overPath).size;
			let driverOver: PiHostDriver | undefined;
			try {
				driverOver = await createPiHost({ extensions: ["matrix"], agentDir: dirOver, trusted: false });
				await driverOver.startSession("startup");
				assert.ok(
					driverOver.notifications.some((n) => n.type === "warning" && /exceeds \d+ bytes/i.test(n.message)),
					"Matrix startup must warn when config exceeds stat size cap",
				);
				await driverOver.runCommand("sakura-matrix", "status");
				assert.equal(statSync(overPath).size, origSize);
				await driverOver.runCommand("sakura-matrix", "fps 15");
				assert.equal(readMatrixConfig(dirOver).fps, 15);
			} finally {
				await driverOver?.dispose();
			}
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F12-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("matrix pauses animation on ui_prompt_start/end, reloads config on session_start, invalidates cache on color-mode change, and survives degenerate widths", async (t: TestContext) => {
		const sandbox = createTempSandbox("sakura-e2e-matrix-edge-");
		try {
			let cachedWidget: { render(width: number): readonly string[] } | undefined;

			// Phase 1 (driver1): ui_prompt pause/resume, degenerate widths, session_start config reload & truecolor frame capture
			const clock = useFakeClock(t);
			let driver1: PiHostDriver | undefined;
			try {
				writeMatrixConfig(sandbox.dir, { enabled: true, fps: 10, density: 0.7, height: 4 });
				driver1 = await createPiHost({
					extensions: ["matrix"],
					agentDir: sandbox.dir,
					env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
					theme: loadPackTheme("truecolor"),
					trusted: false,
				});
				await driver1.startSession("startup");
				await driver1.emit("agent_start");
				assert.notEqual(driver1.getWidget("sakura-matrix-engine"), undefined);

				const beforeRun = driver1.tui.requestRenderCount;
				clock.step(300, 100);
				assert.ok(driver1.tui.requestRenderCount > beforeRun, "Matrix rain must tick while agent is running");

				// Part A: ui_prompt_start / ui_prompt_end pause & resume
				await driver1.emit("ui_prompt_start", { reason: "ui_prompt", kind: "custom" });
				const rendersWhilePaused = driver1.tui.requestRenderCount;
				clock.step(1_500, 100);
				assert.equal(
					driver1.tui.requestRenderCount,
					rendersWhilePaused,
					"Matrix animation must pause during ui_prompt_start",
				);

				await driver1.emit("ui_prompt_end", { reason: "ui_prompt", kind: "custom" });
				clock.step(300, 100);
				assert.ok(
					driver1.tui.requestRenderCount > rendersWhilePaused,
					"Matrix animation must resume after ui_prompt_end",
				);

				// Part B: Degenerate & fractional widths
				for (const badW of [0, -1, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
					const lines = driver1.renderWidget("sakura-matrix-engine", badW);
					assert.ok(Array.isArray(lines));
					assertNoNaNInAnsi(lines, `F12-4 badW=${String(badW)}`);
					if (Number.isFinite(badW) && badW <= 0) {
						for (const line of lines) assert.equal(visibleWidth(line), 0);
					}
				}
				for (const w of [1, 2, 12.9, 60]) {
					const lines = driver1.renderWidget("sakura-matrix-engine", w);
					assert.equal(lines.length, 4, `Expected 4 matrix lines at width ${w}`);
					assertLinesWithinWidth(lines, Math.floor(w), `F12-4 w=${w}`);
					assertNoNaNInAnsi(lines, `F12-4 w=${w}`);
				}

				// Part C: Overwrite config on disk & emit session_start("reload") -> stops stale run and reloads height: 6
				writeMatrixConfig(sandbox.dir, { enabled: true, fps: 12, density: 0.85, height: 6 });
				await driver1.startSession("reload");
				assert.equal(driver1.getWidget("sakura-matrix-engine"), undefined, "session_start must stop stale matrix run");
				const idleCount = driver1.tui.requestRenderCount;
				clock.step(500, 100);
				assert.equal(
					driver1.tui.requestRenderCount,
					idleCount,
					"Zero timer ticks allowed while idle after session_start reload",
				);

				await driver1.emit("agent_start");
				let tcLines: readonly string[] = driver1.renderWidget("sakura-matrix-engine", 60);
				for (let step = 0; step < 15 && !tcLines.some((l) => l.includes("\x1b[")); step += 1) {
					clock.step(100, 100);
					tcLines = driver1.renderWidget("sakura-matrix-engine", 60);
				}
				assert.equal(tcLines.length, 6, "session_start must reload modified height: 6 from disk");
				assertLinesWithinWidth(tcLines, 60, "F12-4 reloaded");
				assertTruecolorOnly(tcLines, "F12-4 truecolor widget");
				cachedWidget = driver1.getWidget("sakura-matrix-engine");
			} finally {
				clock.restore();
				await driver1?.dispose();
			}

			// Phase 2 (strictly sequential driver2, ZERO overlapping hosts):
			// Verify getColorMode() is part of matrix widget's render cache key WITHOUT calling cachedWidget.invalidate()
			assert.ok(cachedWidget, "Expected matrix widget reference from Phase 1");
			const tcCached = cachedWidget.render(60);
			assertTruecolorOnly(tcCached, "F12-4 cached widget truecolor baseline");
			assert.strictEqual(
				cachedWidget.render(60),
				tcCached,
				"Unchanged matrix widget must return identical cached array reference before color-mode switch",
			);

			let driver2: PiHostDriver | undefined;
			try {
				driver2 = await createPiHost({
					extensions: ["header"],
					env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
					theme: loadPackTheme("256color"),
					trusted: false,
				});
				await driver2.startSession("startup");

				// cachedWidget was NEVER invalidated — only shared color mode changed to "256color"
				const c256Lines = cachedWidget.render(60);
				assert.notStrictEqual(c256Lines, tcCached, "Matrix widget cache key must invalidate on truecolor -> 256color");
				assert.equal(c256Lines.length, 6);
				assert256ColorOnly(c256Lines, "F12-4 widget cache key 256color");
				assert.strictEqual(
					cachedWidget.render(60),
					c256Lines,
					"Matrix widget must re-cache by identity after 256color re-render",
				);

				// Switch shared color mode to "none" via driver2 (still never calling cachedWidget.invalidate())
				driver2.switchTheme(createNoColorTheme());
				await driver2.startSession("reload");
				const noneLines = cachedWidget.render(60);
				assert.notStrictEqual(noneLines, c256Lines, "Matrix widget cache key must invalidate on 256color -> none");
				assert.equal(noneLines.length, 6);
				assertZeroAnsi(noneLines, { label: "F12-4 widget cache key none" });
				assert.ok(
					noneLines.some((l) => l.trim().length > 0),
					"Matrix none-mode frame must still render visible rain glyphs",
				);

				// Restore shared module-level colorMode back to "truecolor" before teardown
				driver2.switchTheme(loadPackTheme("truecolor"));
				await driver2.startSession("reload");
				assertTruecolorOnly(cachedWidget.render(60), "F12-4 restored truecolor");
			} finally {
				await driver2?.dispose();
			}
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F12-4");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("header preserves foreign headers via ownership-tracked session_shutdown, clamps widths 1..10 & degenerate widths, and refreshes on color-mode switch", async () => {
		const driver = await createPiHost({
			extensions: ["header"],
			env: { ...CLEAR_TERMINAL_ENV, TERM: "xterm-256color" },
			theme: loadPackTheme("truecolor"),
			trusted: false,
		});
		try {
			await driver.startSession("startup");

			// Part A: Narrow widths 1..10 & degenerate widths
			for (let w = 1; w <= 10; w += 1) {
				const lines = driver.renderHeader(w);
				assert.equal(lines.length, 14, `Header must keep 14 lines at narrow width ${w}`);
				assertLinesWithinWidth(lines, w, `F12-5 header w=${w}`);
				assertNoNaNInAnsi(lines, `F12-5 header w=${w}`);
				for (const line of lines) {
					if (line.length > 0) assertSgrBalancedOrReset(line, `F12-5 header w=${w}`);
				}
				if (w === 10) {
					assert.ok(
						lines.map(stripAnsi).some((l) => l.includes("…")),
						"Header label at width 10 must include truncation ellipsis …",
					);
				}
			}

			for (const badW of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				assert.deepStrictEqual([...driver.renderHeader(badW)], []);
			}
			assertLinesWithinWidth(driver.renderHeader(9.8), 9, "F12-5 fractional 9.8");

			// Part B: getColorMode() in cache key (same header component instance without calling invalidate())
			const headerInstance = driver.headerComponent!;
			const tcLines = headerInstance.render(80);
			assertTruecolorOnly(tcLines, "F12-5 truecolor");

			driver.switchTheme(loadPackTheme("256color"));
			await driver.startSession("reload");
			assert256ColorOnly(headerInstance.render(80), "F12-5 headerInstance cache key 256color");

			driver.switchTheme(createNoColorTheme());
			await driver.startSession("reload");
			const noneLines = headerInstance.render(80);
			assertZeroAnsi(noneLines, { label: "F12-5 headerInstance cache key none" });
			assert.equal(noneLines.length, 14);
			assert.ok(noneLines.some((l) => l.includes("SAKURA CYBERDECK")));

			// Part C: Ownership-tracked session_shutdown preserves foreign headers & disposes own header
			driver.switchTheme(loadPackTheme("truecolor"));
			await driver.startSession("startup");
			assert.notEqual(driver.headerComponent, undefined);

			const foreignFactory = (() => ({
				render: () => ["FOREIGN HEADER"],
				invalidate: () => {},
			})) as unknown as Parameters<typeof driver.ctx.ui.setHeader>[0];
			driver.ctx.ui.setHeader(foreignFactory);

			await driver.shutdownSession("quit");
			assert.strictEqual(driver.headerFactory, foreignFactory, "session_shutdown must NOT clobber foreign header");
			assert.deepStrictEqual([...driver.renderHeader(40)], ["FOREIGN HEADER"]);

			// Contrast: own header IS cleanly disposed on session_shutdown
			await driver.startSession("new");
			assert.notStrictEqual(driver.headerFactory, foreignFactory);
			await driver.shutdownSession("quit");
			assert.equal(driver.headerFactory, undefined, "Own header must be cleared on session_shutdown");
		} finally {
			await driver.dispose();
		}
		assertPrototypesStock("F12-5");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("/sakura-changelog preserves words on narrow wrap 1..15, guards degenerate widths, tests Ctrl+C fallback & top/bottom no-render, and handles empty/missing/dir CHANGELOG.md", async () => {
		// Part A: Real repo CHANGELOG.md — narrow wrap 1..15, degenerate widths, top & bottom unchanged-offset no-render, remapped Ctrl+C & Esc
		let driverA: PiHostDriver | undefined;
		try {
			driverA = await createPiHost({
				extensions: ["changelog"],
				terminal: { columns: 80, rows: 24 },
				trusted: false,
			});
			const modal = await driverA.openCommandModal("sakura-changelog");
			try {
				for (let w = 1; w <= 15; w += 1) {
					const lines = modal.render(w);
					assertLinesWithinWidth(lines, w, `F12-6 changelog w=${w}`);
					assertNoNaNInAnsi(lines, `F12-6 changelog w=${w}`);
				}

				for (const badW of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
					const lines = modal.render(badW);
					assert.ok(Array.isArray(lines), `changelog.render(${String(badW)}) must return an array`);
					assertNoNaNInAnsi(lines, `F12-6 changelog badW=${String(badW)}`);
					assert.ok(
						lines.length <= 1 && lines.every((l) => visibleWidth(l) === 0),
						`changelog.render(${String(badW)}) must guard <=0/non-finite widths (got ${lines.length} lines, max width ${Math.max(0, ...lines.map(visibleWidth))})`,
					);
				}

				const fractionalLines = modal.render(14.9);
				assertLinesWithinWidth(fractionalLines, 14, "F12-6 changelog w=14.9");
				assertNoNaNInAnsi(fractionalLines, "F12-6 changelog w=14.9");

				// Top boundary (offset = 0): unchanged-offset actions must emit ZERO requestRender calls
				const topView = modal.render(80);
				const beforeTop = driverA.tui.requestRenderCount;
				modal.sendKey("\x1b[A"); // Up at top
				modal.sendKey("k"); // Vim up at top
				modal.sendKey("\x1b[5~"); // PageUp at top
				modal.sendKey("\x1b[H"); // Home at top
				modal.sendKey("g"); // Vim top at top
				modal.sendMouse({ type: "wheel", button: "none", x: 5, y: 5, wheelDelta: -1 });
				assert.equal(
					driverA.tui.requestRenderCount,
					beforeTop,
					"Scrolling up/PageUp/Home at top offset 0 must not trigger redundant TUI renders",
				);

				modal.sendKey("\x1b[B"); // Down moves offset 0 -> 1
				assert.ok(driverA.tui.requestRenderCount > beforeTop, "Moving offset down must request render");

				// Bottom boundary (maxOffset): jump via G, then downward actions must emit ZERO requestRender calls
				const beforeBottomJump = driverA.tui.requestRenderCount;
				modal.sendKey("G");
				assert.ok(driverA.tui.requestRenderCount > beforeBottomJump, "G must jump to bottom and request render");
				const bottomView = modal.render(80);
				assert.notDeepStrictEqual([...bottomView], [...topView], "Bottom view must differ from top view");

				const atBottom = driverA.tui.requestRenderCount;
				modal.sendKey("\x1b[B"); // Down at bottom
				modal.sendKey("j"); // Vim down at bottom
				modal.sendKey("\x1b[6~"); // PageDown at bottom
				modal.sendKey("\x1b[F"); // End at bottom
				modal.sendKey("G"); // Vim bottom at bottom
				modal.sendMouse({ type: "wheel", button: "none", x: 5, y: 5, wheelDelta: 1 });
				assert.equal(
					driverA.tui.requestRenderCount,
					atBottom,
					"Scrolling down/PageDown/End/G/wheel at bottom maxOffset must not trigger redundant TUI renders",
				);

				// Dismiss via Esc
				modal.sendKey("\x1b");
				assert.equal(modal.isClosed(), true, "Esc must close /sakura-changelog");
				await modal.settled;
				assert.ok(driverA.emittedEvents.some((e) => e.event === "ui_prompt_end"));
			} finally {
				if (!modal.isClosed()) {
					modal.close();
					await modal.settled;
				}
			}

			// Non-tautological Ctrl+C fallback when tui.select.cancel is remapped to ["escape"] only
			await withCustomKeybindings({ "tui.select.cancel": ["escape"] }, async (kb) => {
				assert.equal(
					kb.matches("\x03", "tui.select.cancel"),
					false,
					"Test precondition: ctrl+c must NOT be bound to tui.select.cancel",
				);
				const modalCtrlC = await driverA!.openCommandModal("sakura-changelog", "1.5.3");
				try {
					modalCtrlC.render(80);
					modalCtrlC.sendKey("\x03");
					assert.equal(
						modalCtrlC.isClosed(),
						true,
						"Explicit Ctrl+C fallback must close /sakura-changelog even when tui.select.cancel is remapped to escape",
					);
					await modalCtrlC.settled;
				} finally {
					if (!modalCtrlC.isClosed()) {
						modalCtrlC.close();
						await modalCtrlC.settled;
					}
				}
			});

			// Unmatched version filter
			const beforeUnmatched = driverA.notifications.length;
			await driverA.runCommand("sakura-changelog", "99.99.99");
			const unmatchedNotice = driverA.notifications.slice(beforeUnmatched).at(-1);
			assert.ok(unmatchedNotice && unmatchedNotice.type === "warning");
			assert.ok(unmatchedNotice.message.includes("No changelog entry for 99.99.99."));
			assert.equal(driverA.activeModal, undefined);
		} finally {
			await driverA?.dispose();
		}

		// Part B: Isolated copyPackageForCheck fixtures — narrow wrap word integrity at w=12, plus empty, prose-only, missing & dir CHANGELOG.md
		const sandbox = createTempSandbox("sakura-e2e-f12-cl-empty-");
		try {
			// Subcase 0: Narrow wrap word-integrity at w=12 (catches Math.max(10, width - hanging.length) truncation loss)
			const pkgWrap = copyPackageForCheck(sandbox, { dir: "pkg-narrow-wrap" });
			writeFileSync(
				join(pkgWrap, "CHANGELOG.md"),
				"# Changelog\n\n## [1.0.0] - 2026-12-01\n\n### Added\n\n- Alpha beta gamma delta\n",
				"utf8",
			);
			let dWrap: PiHostDriver | undefined;
			try {
				dWrap = await createPiHost({ extensions: [], terminal: { columns: 80, rows: 24 }, trusted: false });
				await loadChangelogFromCopy(pkgWrap, dWrap);
				const wrapModal = await dWrap.openCommandModal("sakura-changelog");
				try {
					const lines12 = wrapModal.render(12);
					assertLinesWithinWidth(lines12, 12, "F12-6 narrow-wrap w=12");
					assertNoNaNInAnsi(lines12, "F12-6 narrow-wrap w=12");
					const plain12 = stripAnsi(lines12.join("\n"));
					for (const word of ["Alpha", "beta", "gamma", "delta"]) {
						assert.ok(
							plain12.includes(word),
							`Narrow wrap at w=12 must preserve full word "${word}" without truncation loss:\n${plain12}`,
						);
					}
				} finally {
					if (!wrapModal.isClosed()) {
						wrapModal.close();
						await wrapModal.settled;
					}
				}
			} finally {
				await dWrap?.dispose();
			}

			// Subcase 1: 0-byte empty CHANGELOG.md
			const pkg1 = copyPackageForCheck(sandbox, { dir: "pkg-empty" });
			writeFileSync(join(pkg1, "CHANGELOG.md"), "", "utf8");
			let d1: PiHostDriver | undefined;
			try {
				d1 = await createPiHost({ extensions: [], trusted: false });
				await loadChangelogFromCopy(pkg1, d1);
				await d1.runCommand("sakura-changelog", "");
				assert.equal(d1.activeModal, undefined);
				assert.ok(
					d1.notifications.some((n) => n.type === "warning" && n.message.includes("Changelog not found")),
				);
			} finally {
				await d1?.dispose();
			}

			// Subcase 2: Prose-only CHANGELOG.md with zero ## headings
			const pkg2 = copyPackageForCheck(sandbox, { dir: "pkg-zero-rel" });
			writeFileSync(join(pkg2, "CHANGELOG.md"), "# Changelog\n\nNo releases published yet.\n", "utf8");
			let d2: PiHostDriver | undefined;
			try {
				d2 = await createPiHost({ extensions: [], trusted: false });
				await loadChangelogFromCopy(pkg2, d2);
				await d2.runCommand("sakura-changelog", "");
				assert.equal(d2.activeModal, undefined);
				assert.ok(
					d2.notifications.some((n) => n.type === "warning" && n.message.includes("Changelog not found")),
				);
			} finally {
				await d2?.dispose();
			}

			// Subcase 3: Missing CHANGELOG.md (ENOENT) and directory-as-CHANGELOG.md (EISDIR)
			const pkg3 = copyPackageForCheck(sandbox, { dir: "pkg-missing" });
			unlinkSync(join(pkg3, "CHANGELOG.md"));
			let d3: PiHostDriver | undefined;
			try {
				d3 = await createPiHost({ extensions: [], trusted: false });
				await loadChangelogFromCopy(pkg3, d3);
				await d3.runCommand("sakura-changelog", "");
				assert.equal(d3.activeModal, undefined);
				assert.ok(
					d3.notifications.some((n) => n.type === "warning" && n.message.includes("Changelog not found")),
				);

				mkdirSync(join(pkg3, "CHANGELOG.md"));
				const beforeDir = d3.notifications.length;
				await d3.runCommand("sakura-changelog", "");
				assert.equal(d3.activeModal, undefined);
				assert.ok(
					d3.notifications.slice(beforeDir).some((n) => n.type === "warning" && n.message.includes("Changelog not found")),
				);
			} finally {
				await d3?.dispose();
			}
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F12-6");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("/sakura-changelog ignores fenced ## 1.0.0 release headings inside markdown code blocks and degrades silently when hasUI: false", async () => {
		const sandbox = createTempSandbox("sakura-e2e-f12-cl-fence-");
		try {
			// Part A1: Fenced ## [1.0.0] inside 2.0.0 release must NOT be parsed as a release heading
			const pkgFence = copyPackageForCheck(sandbox, { dir: "pkg-fence" });
			writeFileSync(
				join(pkgFence, "CHANGELOG.md"),
				[
					"# Changelog",
					"",
					"## [2.0.0] - 2026-12-01",
					"",
					"### Fixed",
					"",
					"- Handles embedded changelog examples safely:",
					"",
					"```markdown",
					"## [1.0.0] - 2020-01-01",
					"### Fake Section",
					"- Fake bullet inside fence",
					"```",
					"",
					"- Real trailing bullet after fence.",
					"",
				].join("\n"),
				"utf8",
			);

			let dFence: PiHostDriver | undefined;
			try {
				dFence = await createPiHost({ extensions: [], terminal: { columns: 80, rows: 30 }, trusted: false });
				await loadChangelogFromCopy(pkgFence, dFence);

				// Negative match: 1.0.0 does NOT exist as a real release (race against async modal open so older never hangs!)
				const runFencePromise = dFence.runCommand("sakura-changelog", "1.0.0");
				const fenceOutcome = await Promise.race([
					runFencePromise.then(() => "done" as const),
					dFence
						.waitForCondition(() => dFence!.activeModal !== undefined, { timeoutMs: 2_000, label: "fence-modal-guard" })
						.then(() => "modal" as const)
						.catch(() => "timeout" as const),
				]);
				if (fenceOutcome === "modal" && dFence.activeModal) {
					dFence.activeModal.close();
					await runFencePromise;
					assert.fail("Fenced ## [1.0.0] inside markdown code block must NOT be parsed as a release or open a modal");
				}
				assert.equal(fenceOutcome, "done", "Expected /sakura-changelog 1.0.0 to return warning immediately");
				assert.equal(dFence.activeModal, undefined, "Fenced ## [1.0.0] must NOT open a release modal");
				assert.ok(
					dFence.notifications.some((n) => n.type === "warning" && n.message.includes("No changelog entry for 1.0.0.")),
					`Expected warning for fenced 1.0.0, got: ${JSON.stringify(dFence.notifications)}`,
				);

				// Positive match: 2.0.0 includes trailing bullet after fence AND fenced example
				const modal = await dFence.openCommandModal("sakura-changelog", "2.0.0");
				try {
					const rendered = stripAnsi(modal.render(80).join("\n"));
					assert.ok(rendered.includes("2.0.0"), `Missing 2.0.0 header:\n${rendered}`);
					assert.ok(
						rendered.includes("Real trailing bullet after fence."),
						`Fenced ## [1.0.0] prematurely truncated release 2.0.0:\n${rendered}`,
					);
					assert.ok(rendered.includes("Fake bullet inside fence"));
				} finally {
					modal.sendKey("\x03");
					await modal.settled;
				}
			} finally {
				await dFence?.dispose();
			}

			// Part A2: Fence-only CHANGELOG.md has 0 real releases (race against async modal open so older never hangs!)
			const pkgFenceOnly = copyPackageForCheck(sandbox, { dir: "pkg-fence-only" });
			writeFileSync(
				join(pkgFenceOnly, "CHANGELOG.md"),
				"# Changelog\n\n```md\n## [1.0.0] - 2020-01-01\n- Fake only\n```\n",
				"utf8",
			);
			let dFenceOnly: PiHostDriver | undefined;
			try {
				dFenceOnly = await createPiHost({ extensions: [], trusted: false });
				await loadChangelogFromCopy(pkgFenceOnly, dFenceOnly);
				const runFenceOnlyPromise = dFenceOnly.runCommand("sakura-changelog", "");
				const fenceOnlyOutcome = await Promise.race([
					runFenceOnlyPromise.then(() => "done" as const),
					dFenceOnly
						.waitForCondition(() => dFenceOnly!.activeModal !== undefined, {
							timeoutMs: 2_000,
							label: "fence-only-modal-guard",
						})
						.then(() => "modal" as const)
						.catch(() => "timeout" as const),
				]);
				if (fenceOnlyOutcome === "modal" && dFenceOnly.activeModal) {
					dFenceOnly.activeModal.close();
					await runFenceOnlyPromise;
					assert.fail("Fence-only CHANGELOG.md must report 0 real releases without opening a modal");
				}
				assert.equal(fenceOnlyOutcome, "done");
				assert.equal(dFenceOnly.activeModal, undefined);
				assert.ok(
					dFenceOnly.notifications.some((n) => n.type === "warning" && n.message.includes("Changelog not found")),
					"Fence-only CHANGELOG.md must report 0 real releases",
				);
			} finally {
				await dFenceOnly?.dispose();
			}
		} finally {
			sandbox.cleanup();
		}

		// Part B: hasUI: false headless degradation with uiThrows: { notify: true, custom: true }
		let dHeadless: PiHostDriver | undefined;
		try {
			dHeadless = await createPiHost({
				extensions: ["changelog"],
				hasUI: false,
				mode: "print",
				uiThrows: { notify: true, custom: true },
				trusted: false,
			});
			await dHeadless.runCommand("sakura-changelog", "");
			await dHeadless.runCommand("sakura-changelog", "1.5.3");
			await dHeadless.runCommand("sakura-changelog", "99.99.99");
			assert.equal(dHeadless.activeModal, undefined);
			assert.equal(dHeadless.notifications.length, 0);
		} finally {
			await dHeadless?.dispose();
		}

		// Contrast: RPC mode (hasUI: true, uiThrows.custom: true) emits <=40-line plain-text info notice
		let dRpc: PiHostDriver | undefined;
		try {
			dRpc = await createPiHost({
				extensions: ["changelog"],
				hasUI: true,
				mode: "rpc",
				uiThrows: { custom: true },
				trusted: false,
			});
			await dRpc.runCommand("sakura-changelog", "1.5.3");
			assert.equal(dRpc.activeModal, undefined);
			assert.equal(dRpc.notifications.length, 1);
			assert.equal(dRpc.notifications[0]!.type, "info");
			assert.ok(dRpc.notifications[0]!.message.includes("1.5.3"));
			assert.ok(dRpc.notifications[0]!.message.split("\n").length <= 40);
		} finally {
			await dRpc?.dispose();
		}

		assertPrototypesStock("F12-7");
		assert.equal(getActiveSandboxCount(), 0);
	});
});

describe("Test/Pack Hygiene, Non-Interference & Structural Invariants Edges", () => {
	test("scripts/check.mjs hardened import tokenizer avoids comment/string/template/regex/member-call false positives while catching real static, dynamic, re-export, and enum violations", () => {
		const sandbox = createTempSandbox("sakura-e2e-f13-check-tok-");
		try {
			const pkgCopy = copyPackageForCheck(sandbox, { dir: "pkg-tok" });
			const probePath = join(pkgCopy, "extensions/header/_e2e-tok-probe.ts");
			const runCheck = () =>
				spawnSync(process.execPath, ["scripts/check.mjs"], {
					cwd: pkgCopy,
					encoding: "utf8",
					timeout: 30_000,
				});

			// Phase A: Pure false-positive traps MUST PASS
			writeFileSync(
				probePath,
				[
					'// import x from "fake-line-comment-pkg";',
					'/* import("fake-block-comment-pkg"); export * from "fake-block-reexport"; */',
					`export const s1 = 'from "fake-single-str-pkg"';`,
					`export const s2 = "import('fake-double-str-pkg')";`,
					"export const t1 = `import(\"fake-tpl-pkg\")`;",
					'export const r1 = /import\\s+"fake-regex-pkg"/;',
					'export function callMember(obj: { import: (x: string) => void }): void { obj.import("fake-member-pkg"); }',
					"",
				].join("\n"),
				"utf8",
			);
			const resA = runCheck();
			assert.equal(resA.status, 0, `Comment/string/regex/member traps false-positived:\n${resA.stderr}`);
			assert.ok(resA.stdout.includes("package check passed"));

			// Phase B: Real undeclared static import MUST FAIL
			writeFileSync(probePath, 'import "undeclared-static-pkg";\n', "utf8");
			const resB = runCheck();
			assert.notEqual(resB.status, 0, "Real undeclared static import must fail check.mjs");
			assert.match(resB.stderr, /undeclared package undeclared-static-pkg/);

			// Phase C: Real undeclared dynamic import() MUST FAIL
			writeFileSync(probePath, 'export const load = () => import("undeclared-dynamic-pkg");\n', "utf8");
			const resC = runCheck();
			assert.notEqual(resC.status, 0, "Real undeclared dynamic import() must fail check.mjs");
			assert.match(resC.stderr, /undeclared package undeclared-dynamic-pkg/);

			// Phase D: Real undeclared re-export MUST FAIL
			writeFileSync(probePath, 'export { foo } from "undeclared-reexport-pkg";\n', "utf8");
			const resD = runCheck();
			assert.notEqual(resD.status, 0, "Real undeclared re-export must fail check.mjs");
			assert.match(resD.stderr, /undeclared package undeclared-reexport-pkg/);

			// Phase E: Non-erasable TypeScript enum MUST FAIL
			writeFileSync(probePath, "export enum ForbiddenRuntimeEnum { Alpha = 1 }\n", "utf8");
			const resE = runCheck();
			assert.notEqual(resE.status, 0, "Non-erasable TS enum must fail check.mjs");
			assert.match(resE.stderr, /unsupported Node type-stripping syntax/i);
		} finally {
			sandbox.cleanup();
		}
		assertPrototypesStock("F13-1");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("All shipped themes/*.json match package.json#pi.themes 1:1 and omit appearance for Pi 0.87.1 backward compatibility while validating Pi 1.7.0 schema", () => {
		const manifest = loadPackManifest();
		const declaredThemes = (manifest.pi?.themes ?? []).map((p) => p.replace(/^\.\//, "")).sort();
		const diskThemes = readdirSync(join(REPO_ROOT, "themes"))
			.filter((f) => f.endsWith(".json"))
			.map((f) => `themes/${f}`)
			.sort();

		assert.ok(declaredThemes.length >= 1, "Expected at least 1 declared theme in package.json#pi.themes");
		assert.deepStrictEqual(diskThemes, declaredThemes, "Shipped themes/*.json must match package.json#pi.themes 1:1");

		const schemaPath = join(getPackageDir(), "schemas", "theme.schema.json");
		assert.ok(existsSync(schemaPath), `Missing Pi 1.7.0 theme schema at ${schemaPath}`);
		const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
			properties: {
				colors: { required: string[]; properties: Record<string, unknown> };
				export?: { properties: Record<string, unknown> };
				[key: string]: unknown;
			};
		};
		const allowedTop = new Set(Object.keys(schema.properties));
		const allowedExport = new Set(Object.keys(schema.properties.export?.properties ?? {}));

		for (const relTheme of declaredThemes) {
			const raw = JSON.parse(readFileSync(join(REPO_ROOT, relTheme), "utf8")) as Record<string, unknown>;
			// Mandatory Pi 0.87.1 backward-compat invariant (Pi 0.87.1 rejects unknown top-level keys)
			assert.equal(
				Object.hasOwn(raw, "appearance"),
				false,
				`${relTheme} must omit top-level "appearance" for Pi 0.87.1 compatibility`,
			);
			assert.match(String(raw.name ?? ""), /^[^/]+$/);
			for (const k of Object.keys(raw)) {
				assert.ok(allowedTop.has(k), `${relTheme} contains unknown top-level key ${k}`);
			}
			if (raw.export && typeof raw.export === "object") {
				for (const k of Object.keys(raw.export as Record<string, unknown>)) {
					assert.ok(allowedExport.has(k), `${relTheme} contains unknown export key ${k}`);
				}
			}
		}

		// Real Theme instantiation check
		const tc = loadPackTheme("truecolor");
		assert.ok(tc instanceof Theme);
		assertNoNaNInAnsi(tc.fg("accent", "compat-check"), "F13-2");
		assertPrototypesStock("F13-2");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("npm run pack:check tarball manifest excludes all dev/E2E/agent files, enforces zero deps, leaves zero .tgz, and extensions/**/*.ts has zero AST value/type import cycles", () => {
		const tgzBefore = readdirSync(REPO_ROOT).filter((f) => f.endsWith(".tgz"));

		// Part A: npm run pack:check tarball hygiene
		const packRes = runNpmScript("pack:check");
		assert.equal(packRes.timedOut, false);
		assert.equal(packRes.status, 0, `npm run pack:check failed:\n${packRes.stderr}\n${packRes.stdout}`);

		const combined = `${packRes.stdout}\n${packRes.stderr}`;
		const tarballPaths: string[] = [];
		for (const line of combined.split(/\r?\n/)) {
			const match = /^npm notice\s+[0-9.]+[a-zA-Z]*\s+(.+)$/.exec(line.trim());
			if (match?.[1]) {
				const file = match[1].trim();
				if (file && !file.startsWith("Tarball") && !file.includes(":")) {
					tarballPaths.push(file);
				}
			}
		}
		assert.ok(tarballPaths.length >= 30, `Expected >= 30 packaged files in tarball, got ${tarballPaths.length}`);

		const forbiddenRe =
			/^(?:e2e\/|\.dev\/|test\/|scripts\/|node_modules\/|\.git\/|tsconfig\.json$)/;
		for (const file of tarballPaths) {
			assert.equal(forbiddenRe.test(file), false, `Forbidden dev/test file leaked into tarball: ${file}`);
		}

		const manifest = loadPackManifest();
		for (const rel of [...(manifest.pi?.extensions ?? []), ...(manifest.pi?.themes ?? [])]) {
			const normalized = rel.replace(/^\.\//, "");
			assert.ok(tarballPaths.includes(normalized), `Declared resource missing from tarball: ${normalized}`);
		}
		assert.deepStrictEqual(Object.keys(manifest.dependencies ?? {}), []);
		assert.equal(manifest.devDependencies, undefined);

		const tgzAfter = readdirSync(REPO_ROOT).filter((f) => f.endsWith(".tgz"));
		assert.deepStrictEqual(tgzAfter, tgzBefore, "npm run pack:check must not leave .tgz artifacts in REPO_ROOT");

		// Part B: Zero value AND type-only import cycles across extensions/**/*.ts (3-color DFS)
		const extDir = join(REPO_ROOT, "extensions");
		const files = listTsFilesRecursive(extDir).sort();
		assert.ok(files.length >= 20, `Expected >= 20 extension TS files, found ${files.length}`);

		const graph = new Map<string, string[]>();
		let totalEdges = 0;
		for (const file of files) {
			const src = readFileSync(file, "utf8");
			assert.doesNotThrow(
				() => stripTypeScriptTypes(src, { mode: "strip" }),
				`Non-erasable syntax in ${relative(REPO_ROOT, file)}`,
			);
			const edges = extractRelativeImportEdges(file, src);
			totalEdges += edges.length;
			graph.set(file, edges);
		}
		assert.ok(totalEdges >= 100, `non-vacuous graph sanity: expected >= 100 relative edges, found ${totalEdges}`);

		const WHITE = 0;
		const GRAY = 1;
		const BLACK = 2;
		const color = new Map<string, number>();
		const stack: string[] = [];
		const cycles: string[] = [];

		const dfs = (node: string): void => {
			color.set(node, GRAY);
			stack.push(node);
			for (const dep of graph.get(node) ?? []) {
				const st = color.get(dep) ?? WHITE;
				if (st === GRAY) {
					const start = stack.indexOf(dep);
					const cyclePath = [...stack.slice(start), dep].map((p) => relative(REPO_ROOT, p)).join(" -> ");
					cycles.push(cyclePath);
				} else if (st === WHITE) {
					dfs(dep);
				}
			}
			stack.pop();
			color.set(node, BLACK);
		};

		for (const file of files) {
			if ((color.get(file) ?? WHITE) === WHITE) dfs(file);
		}
		assert.deepStrictEqual(cycles, [], `Detected import cycle(s) in extensions/**/*.ts:\n${cycles.join("\n")}`);

		assertPrototypesStock("F13-3");
		assert.equal(getActiveSandboxCount(), 0);
	});

	test("Full load/unload lifecycle preserves foreign prototype wrappers, survives double session_shutdown and UI-throwing hosts, and leaks zero prototypes or sandboxes", async () => {
		const baseSandboxes = getActiveSandboxCount();
		assertPrototypesStock("F13-4 pre-test");

		// Part A: Foreign prototype wrapper preservation + idempotent double session_shutdown
		const origDesc = Object.getOwnPropertyDescriptor(ToolExecutionComponent.prototype, "render");
		assert.ok(origDesc && typeof origDesc.value === "function");
		const origFn = origDesc.value as (this: ToolExecutionComponent, width: number) => readonly string[];
		let foreignCalls = 0;
		const foreignWrapper = function (this: ToolExecutionComponent, width: number): readonly string[] {
			foreignCalls += 1;
			return origFn.call(this, width);
		};

		try {
			Object.defineProperty(ToolExecutionComponent.prototype, "render", {
				...origDesc,
				value: foreignWrapper,
			});

			const driverA = await createPiHost({ extensions: "all", trusted: false });
			try {
				await driverA.startSession("startup");
				const tool = driverA.createToolExecution({
					toolName: "read",
					args: { path: "demo.ts" },
					result: { content: [{ type: "text", text: "ok" }], isError: false },
					isPartial: false,
				});
				tool.render(60);
				assert.ok(foreignCalls > 0, "Zentui must chain onto pre-existing foreign prototype wrapper");

				// Idempotent double session_shutdown
				await driverA.shutdownSession("quit");
				await driverA.shutdownSession("quit");
				assert.strictEqual(
					ToolExecutionComponent.prototype.render,
					foreignWrapper,
					"Zentui shutdown must restore pre-existing foreign prototype wrapper rather than clobbering it",
				);
			} finally {
				await driverA.dispose();
			}
		} finally {
			Object.defineProperty(ToolExecutionComponent.prototype, "render", origDesc);
		}
		assertPrototypesStock("F13-4 after Part A");

		// Part B1: Interactive host fail-soft on contractually caught UI methods (non-tautological attempt proof)
		let driverB1: PiHostDriver | undefined;
		try {
			driverB1 = await createPiHost({
				extensions: "all",
				trusted: false,
				uiThrows: {
					setWidget: true,
					setWorkingMessage: true,
					setWorkingIndicator: true,
					setHiddenThinkingLabel: true,
				},
			});
			writeMatrixConfig(driverB1.agentDir, { enabled: true });

			const attemptCounts = {
				setWidget: 0,
				setWorkingMessage: 0,
				setWorkingIndicator: 0,
				setHiddenThinkingLabel: 0,
			};
			const ui = driverB1.ctx.ui;
			const uiRecord = ui as unknown as Record<string, (...args: unknown[]) => unknown>;
			for (const method of [
				"setWidget",
				"setWorkingMessage",
				"setWorkingIndicator",
				"setHiddenThinkingLabel",
			] as const) {
				const orig = uiRecord[method]!;
				uiRecord[method] = (...args: unknown[]): unknown => {
					attemptCounts[method] += 1;
					return orig.apply(ui, args);
				};
			}

			await driverB1.startSession("startup");
			await driverB1.emit("agent_start");
			const noticeCountBeforePreview = driverB1.notifications.length;
			await driverB1.runCommand("sakura-matrix", "preview");
			const previewNotices = driverB1.notifications.slice(noticeCountBeforePreview);
			assert.ok(
				previewNotices.some((n) => n.type === "warning"),
				`Expected /sakura-matrix preview to emit a warning when setWidget throws, got: ${JSON.stringify(previewNotices)}`,
			);
			await driverB1.emit("agent_settled", { aborted: false });
			await driverB1.shutdownSession("quit");

			assert.ok(
				attemptCounts.setWidget >= 1,
				`Non-tautological check: setWidget must be attempted >= 1 time, got ${attemptCounts.setWidget}`,
			);
			assert.ok(
				attemptCounts.setWorkingIndicator >= 1,
				`Non-tautological check: setWorkingIndicator must be attempted >= 1 time, got ${attemptCounts.setWorkingIndicator}`,
			);
			assert.ok(
				attemptCounts.setWorkingMessage >= 1,
				`Non-tautological check: setWorkingMessage must be attempted >= 1 time, got ${attemptCounts.setWorkingMessage}`,
			);
			assert.ok(
				attemptCounts.setHiddenThinkingLabel >= 1,
				`Non-tautological check: setHiddenThinkingLabel must be attempted >= 1 time, got ${attemptCounts.setHiddenThinkingLabel}`,
			);
		} finally {
			await driverB1?.dispose();
		}
		assertPrototypesStock("F13-4 after Part B1");

		// Part B2: Headless / non-TUI hosts with ALL UI registration methods throwing must make zero UI registration calls
		const allUiRegistrationThrows = {
			setHeader: true,
			setFooter: true,
			setEditorComponent: true,
			setWidget: true,
			setWorkingMessage: true,
			setWorkingIndicator: true,
			setHiddenThinkingLabel: true,
		};
		for (const nonTui of [
			{ label: "hasUI:false/print", hasUI: false, mode: "print" as const },
			{ label: "hasUI:true/rpc", hasUI: true, mode: "rpc" as const },
		]) {
			let driverB2: PiHostDriver | undefined;
			try {
				driverB2 = await createPiHost({
					extensions: "all",
					trusted: false,
					hasUI: nonTui.hasUI,
					mode: nonTui.mode,
					uiThrows: allUiRegistrationThrows,
				});
				await driverB2.startSession("startup");
				await driverB2.emit("agent_start");
				await driverB2.emit("agent_settled", { aborted: false });
				await driverB2.shutdownSession("quit");
				assert.equal(driverB2.headerCalls, 0, `${nonTui.label}: expected 0 setHeader calls`);
				assert.equal(driverB2.footerCalls, 0, `${nonTui.label}: expected 0 setFooter calls`);
				assert.equal(driverB2.editorCalls, 0, `${nonTui.label}: expected 0 setEditorComponent calls`);
				assert.equal(driverB2.widgetCalls.length, 0, `${nonTui.label}: expected 0 setWidget calls`);
				assert.equal(driverB2.workingMessageCalls.length, 0, `${nonTui.label}: expected 0 setWorkingMessage calls`);
				assert.equal(driverB2.workingIndicatorCalls.length, 0, `${nonTui.label}: expected 0 setWorkingIndicator calls`);
				assert.equal(driverB2.hiddenThinkingLabelCalls.length, 0, `${nonTui.label}: expected 0 setHiddenThinkingLabel calls`);
			} finally {
				await driverB2?.dispose();
			}
			assertPrototypesStock(`F13-4 after Part B2 (${nonTui.label})`);
		}

		// Part B3: Disposed-UI session_shutdown teardown when setHeader throws specifically on shutdown
		let driverB3: PiHostDriver | undefined;
		try {
			driverB3 = await createPiHost({ extensions: "all", trusted: false });
			await driverB3.startSession("startup");
			assert.notEqual(driverB3.headerComponent, undefined, "Header must mount cleanly during startup");
			let shutdownSetHeaderAttempts = 0;
			driverB3.ctx.ui.setHeader = () => {
				shutdownSetHeaderAttempts += 1;
				throw new Error("Simulated disposed UI setHeader failure on shutdown");
			};
			await driverB3.shutdownSession("quit");
			assert.ok(
				shutdownSetHeaderAttempts >= 1,
				"header session_shutdown must attempt setHeader(undefined) and catch disposed-UI errors",
			);
		} finally {
			await driverB3?.dispose();
		}
		assertPrototypesStock("F13-4 after Part B3");

		// Part C: 3 sequential full-pack load/start/shutdown/dispose cycles leaking 0 prototypes & 0 sandboxes
		for (let i = 0; i < 3; i += 1) {
			const driverC = await createPiHost({ extensions: "all", trusted: false });
			try {
				await driverC.startSession("startup");
				driverC.createEditor({ text: `cycle ${i}` }).render(60);
				driverC.createUserMessage(`msg ${i}`).render(60);
				driverC
					.createToolExecution({
						toolName: "read",
						args: { path: `f${i}.ts` },
						result: { content: [{ type: "text", text: "ok" }], isError: false },
						isPartial: false,
					})
					.render(60);
				driverC.createSelector("model").render(60);
				await driverC.shutdownSession("quit");
				assertPrototypesStock(`F13-4 cycle ${i} shutdown`);
			} finally {
				await driverC.dispose();
			}
		}

		assertPrototypesStock("F13-4 final");
		assert.equal(getActiveSandboxCount(), baseSandboxes);
	});

	test("Cold-start subprocess drains event loop cleanly without process.exit() (zero hanging timers) and live repo npm run check stays green with Tier 2 files present", () => {
		const baseSandboxes = getActiveSandboxCount();

		// Part A: Cold-start full 5-extension session start -> agent run -> shutdown -> dispose WITHOUT process.exit()
		const drainScript = `
			const harness = await import(${JSON.stringify(HELPERS_HARNESS_URL)});
			const driver = await harness.createPiHost({ extensions: "all", trusted: false });
			try {
				await driver.startSession("startup");
				await driver.emit("agent_start");
				await driver.emit("message_start", { message: { role: "assistant", content: [] } });
				await driver.emit("message_update", {
					message: { role: "assistant", content: [] },
					assistantMessageEvent: { type: "text_delta", delta: "drain test" },
				});
				await driver.emit("message_end", {
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "drain test" }] },
				});
				await driver.emit("agent_end", { messages: [] });
				await driver.emit("agent_settled", { aborted: false });
				await driver.shutdownSession("quit");
			} finally {
				await driver.dispose();
			}
			process.stdout.write("CLEAN_EXIT_READY\\n");
		`;

		const drainRes = runNodeWithHost(drainScript, { timeoutMs: 30_000 });
		assert.equal(drainRes.timedOut, false, "Subprocess hung instead of draining event loop cleanly (un-unref'd timer?)");
		assert.equal(drainRes.status, 0, `Natural event-loop exit failed:\n${drainRes.stderr}`);
		assert.ok(drainRes.stdout.includes("CLEAN_EXIT_READY"));
		assert.equal(/UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION/i.test(drainRes.stderr), false);

		// Part B: Live repo npm run check passes cleanly with Tier 2 E2E test files present on disk
		const liveCheck = runNpmScript("check");
		assert.equal(liveCheck.timedOut, false);
		assert.equal(liveCheck.status, 0, `Live npm run check failed with Tier 2 present:\n${liveCheck.stderr}`);
		assert.ok(liveCheck.stdout.includes("package check passed"));

		assertPrototypesStock("F13-5 final");
		assert.equal(getActiveSandboxCount(), baseSandboxes);
	});
});
