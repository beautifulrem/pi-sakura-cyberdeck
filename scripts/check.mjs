// Package-level sanity checks (manifest, shipped files, theme, changelog).
// Behavior is covered by the unit tests in test/ (`npm test`).
import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFile(resolve(root, path), "utf8");
const exists = (path) => access(resolve(root, path)).then(() => true, () => false);
const manifest = JSON.parse(await read("package.json"));

assert.equal(manifest.name, "pi-sakura-cyberdeck");
assert.ok(manifest.keywords.includes("pi-package"));
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

// Host packages are provided by Pi: peer "*" only, never bundled.
const HOST = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "typebox"];
for (const name of Object.keys(manifest.dependencies ?? {})) {
	assert.ok(!HOST.includes(name), `host package ${name} must not be a dependency`);
}
assert.deepEqual(Object.keys(manifest.dependencies ?? {}), [], "the pack ships without runtime dependencies");
assert.equal(manifest.devDependencies, undefined, "dev tooling lives in .dev/ (npm run dev:setup)");

// The suite must run on Node with type stripping only (Node 26 removed
// --experimental-transform-types), so no TS runtime-only syntax is allowed.
assert.ok(
	!manifest.scripts.test.includes("experimental-transform-types"),
	"test script must not rely on the removed --experimental-transform-types flag",
);
function assertErasableTypes(file, source) {
	// Node parses without executing: catches parameter properties anywhere, enums and namespaces too.
	assert.doesNotThrow(() => stripTypeScriptTypes(source, { mode: "strip" }), `${file}: unsupported Node type-stripping syntax`);
}

// Every declared resource exists; removed components stay removed.
for (const path of [...manifest.pi.extensions, ...manifest.pi.themes]) assert.ok(await exists(path), `missing ${path}`);
assert.equal(manifest.pi.extensions.some((path) => path.includes("dual-quota")), false);
assert.equal(await exists("extensions/dual-quota"), false);
assert.equal(await exists("extensions/zentui/fixed-editor"), false, "fixed editor was removed in 1.2.0");

// Every imported host package is declared as a peer.
async function listTs(dir) {
	const out = [];
	for (const entry of await readdir(resolve(root, dir), { withFileTypes: true })) {
		const rel = `${dir}/${entry.name}`;
		if (entry.isDirectory()) out.push(...(await listTs(rel)));
		else if (entry.name.endsWith(".ts")) out.push(rel);
	}
	return out;
}
const CTRL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const REGEX_PREFIX_KEYWORDS = new Set([
	"return", "throw", "case", "in", "instanceof", "typeof", "void", "delete",
	"new", "yield", "await", "else", "do", "extends", "export", "default",
]);
const EXPR_BRACE_PREFIX_KEYWORDS = new Set([
	"return", "throw", "yield", "await", "of", "in", "instanceof", "typeof",
	"void", "delete", "case", "default",
]);
const NON_EXPR_BRACE_PUNCTS = new Set([";", "{", "}", ")", "]", "=>", ".", "?.", "++", "--"]);

function isExprBrace(tokens, braceStack, regexAllowed) {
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
const MULTI_CHAR_OPS = [
	">>>=", "===", "!==", ">>=", "<<=", "**=", "&&=", "||=", "??=",
	">>>", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "<<", ">>",
	"**", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
];
const ID_RE = /[\p{ID_Start}$_][\p{ID_Continue}$]*/yu;
const NUM_RE = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)n?/y;

function decodeEscape(source, pos) {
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

function tokenizeJs(source) {
	const tokens = [];
	const braceStack = [];
	const parenStack = [];
	const len = source.length;
	let i = 0;
	let regexAllowed = true;

	if (source.startsWith("#!")) {
		const nl = source.indexOf("\n");
		if (nl === -1) return tokens;
		i = nl + 1;
	}

	const scanTemplateChunk = (isStart) => {
		let value = "";
		while (i < len) {
			const ch = source[i];
			if (ch === "\\") {
				if (i + 1 >= len) { i = len; break; }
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
		const ch = source[i];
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
				const c = source[i];
				if (c === quote) { i += 1; break; }
				if (c === "\\") {
					if (i + 1 >= len) { i = len; break; }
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
				const c = source[i];
				if (c === "\\" && i + 1 < len) { i += 2; continue; }
				if (c === "\n" || c === "\r") break;
				if (inCharClass) {
					if (c === "]") inCharClass = false;
					i += 1;
					continue;
				}
				if (c === "[") { inCharClass = true; i += 1; continue; }
				if (c === "/") {
					i += 1;
					while (i < len && /[a-zA-Z]/.test(source[i])) i += 1;
					break;
				}
				i += 1;
			}
			tokens.push({ kind: "regex", value: "" });
			regexAllowed = false;
			continue;
		}
		if ((ch >= "0" && ch <= "9") || (ch === "." && source[i + 1] >= "0" && source[i + 1] <= "9")) {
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
			// Preserve regexAllowed so `!/re/` parses regex while TS postfix `a! / b!` parses division.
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
		if (ch === "?" && source[i + 1] === "." && !(source[i + 2] >= "0" && source[i + 2] <= "9")) {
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
		let matchedOp;
		for (const op of MULTI_CHAR_OPS) {
			if (source.startsWith(op, i)) { matchedOp = op; break; }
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

function scanPackageImports(source) {
	const tokens = tokenizeJs(source);
	const specs = [];
	const addSpec = (spec) => {
		if (!spec || spec.startsWith(".") || spec.startsWith("node:")) return;
		specs.push(spec);
	};
	const isMember = (idx) =>
		idx > 0 && tokens[idx - 1]?.kind === "punct" && (tokens[idx - 1].value === "." || tokens[idx - 1].value === "?.");

	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i];
		if (tok.kind !== "id" || isMember(i)) continue;

		if (tok.value === "import") {
			const next = tokens[i + 1];
			if (!next) continue;
			if (next.kind === "str") {
				addSpec(next.value);
				i += 1;
				continue;
			}
			if (next.kind === "punct" && next.value === "(") {
				let j = i + 2;
				let openParens = 0;
				while (tokens[j]?.kind === "punct" && tokens[j].value === "(") {
					openParens += 1;
					j += 1;
				}
				const arg = tokens[j];
				if (arg?.kind === "str" || arg?.kind === "tpl") {
					const specIdx = j;
					j += 1;
					let parenDepth = openParens;
					let matched = false;
					while (j < tokens.length) {
						const cur = tokens[j];
						if (cur.kind === "punct" && cur.value === ")") {
							if (parenDepth === 0) {
								matched = true;
								break;
							}
							parenDepth -= 1;
							j += 1;
							continue;
						}
						if (cur.kind === "punct" && cur.value === ",") {
							if (parenDepth === 0) matched = true;
							break;
						}
						if (cur.kind === "punct" && cur.value === "!") {
							j += 1;
							continue;
						}
						if (cur.kind === "id" && !cur.isMember && (cur.value === "as" || cur.value === "satisfies")) {
							j += 1;
							let tParen = 0;
							let tBracket = 0;
							let tBrace = 0;
							let tAngle = 0;
							let consumed = 0;
							let sawExtends = false;
							let invalidTypeOp = false;
							while (j < tokens.length) {
								const t = tokens[j];
								if (tParen === 0 && tBracket === 0 && tBrace === 0 && tAngle === 0) {
									if (t.kind === "punct" && (t.value === ")" || t.value === "," || t.value === ";" || t.value === "!")) break;
									if (t.kind === "id" && !t.isMember && (t.value === "as" || t.value === "satisfies")) break;
									if (t.kind === "id" && !t.isMember && t.value === "extends") {
										sawExtends = true;
									} else if (
										t.kind === "punct" &&
										t.value !== "(" &&
										t.value !== "[" &&
										t.value !== "{" &&
										t.value !== "<" &&
										t.value !== "|" &&
										t.value !== "&" &&
										t.value !== "." &&
										t.value !== "=>" &&
										t.value !== "..." &&
										t.value !== "-" &&
										!(sawExtends && (t.value === "?" || t.value === ":"))
									) {
										invalidTypeOp = true;
										break;
									}
								}
								if (t.kind === "punct") {
									if (t.value === "(") tParen += 1;
									else if (t.value === ")" && tParen > 0) tParen -= 1;
									else if (t.value === "[") tBracket += 1;
									else if (t.value === "]" && tBracket > 0) tBracket -= 1;
									else if (t.value === "{") tBrace += 1;
									else if (t.value === "}" && tBrace > 0) tBrace -= 1;
									else if (t.value === "<") tAngle += 1;
									else if (t.value === ">" && tAngle > 0) tAngle -= 1;
									else if (t.value === ">>" && tAngle > 0) tAngle = Math.max(0, tAngle - 2);
									else if (t.value === ">>>" && tAngle > 0) tAngle = Math.max(0, tAngle - 3);
								}
								consumed += 1;
								j += 1;
							}
							if (invalidTypeOp || consumed === 0) break;
							continue;
						}
						break;
					}
					if (matched) {
						addSpec(arg.value);
						i = specIdx;
					}
				}
				continue;
			}
			if (next.kind === "punct" && next.value === ".") continue;

			let depth = 0;
			for (let j = i + 1; j < tokens.length; j += 1) {
				const cur = tokens[j];
				if (cur.kind === "punct" && cur.value === "{") {
					depth += 1;
					continue;
				}
				if (cur.kind === "punct" && cur.value === "}") {
					depth -= 1;
					if (depth < 0) break;
					continue;
				}
				if (depth > 0) continue;
				if (cur.kind === "id" && cur.value === "from") {
					if (tokens[j + 1]?.kind === "str") {
						addSpec(tokens[j + 1].value);
						i = j + 1;
					}
					break;
				}
				const allowedInClause =
					(cur.kind === "id" && cur.value !== "import" && cur.value !== "export") ||
					(cur.kind === "punct" && (cur.value === "*" || cur.value === ","));
				if (!allowedInClause) break;
			}
			continue;
		}

		if (tok.value === "export") {
			let j = i + 1;
			if (tokens[j]?.kind === "id" && tokens[j].value === "type") j += 1;
			if (tokens[j]?.kind === "punct" && tokens[j].value === "*") {
				j += 1;
				if (tokens[j]?.kind === "id" && tokens[j].value === "as") j += 2;
				if (tokens[j]?.kind === "id" && tokens[j].value === "from" && tokens[j + 1]?.kind === "str") {
					addSpec(tokens[j + 1].value);
					i = j + 1;
				}
			} else if (tokens[j]?.kind === "punct" && tokens[j].value === "{") {
				let depth = 1;
				j += 1;
				while (j < tokens.length && depth > 0) {
					if (tokens[j].kind === "punct" && tokens[j].value === "{") depth += 1;
					else if (tokens[j].kind === "punct" && tokens[j].value === "}") depth -= 1;
					j += 1;
				}
				if (depth === 0 && tokens[j]?.kind === "id" && tokens[j].value === "from" && tokens[j + 1]?.kind === "str") {
					addSpec(tokens[j + 1].value);
					i = j + 1;
				}
			}
		}
	}
	return specs;
}

for (const file of await listTs("extensions")) {
	const source = await read(file);
	assertErasableTypes(file, source);
	for (const spec of scanPackageImports(source)) {
		assert.ok(spec in (manifest.peerDependencies ?? {}), `${file} imports undeclared package ${spec}`);
	}
}
for (const file of await listTs("test")) {
	assertErasableTypes(file, await read(file));
}
if (await exists("e2e")) {
	for (const file of await listTs("e2e")) {
		assertErasableTypes(file, await read(file));
	}
}

// Shipped files: runtime resources + docs only.
for (const entry of ["extensions", "themes", "licenses", "README.md", "CHANGELOG.md", "LICENSE", "NOTICE"]) {
	assert.ok(manifest.files.includes(entry), `files must include ${entry}`);
}
for (const devOnly of ["scripts", "test", "e2e", ".dev", "tsconfig.json"]) {
	assert.ok(!manifest.files.includes(devOnly), `files must not ship ${devOnly}`);
}

// Theme: every required Pi color is present.
const theme = JSON.parse(await read("themes/sakura-macaron.json"));
const requiredColors = [
	"accent", "border", "borderAccent", "borderMuted", "success", "error", "warning",
	"muted", "dim", "text", "thinkingText", "selectedBg", "userMessageBg",
	"userMessageText", "customMessageBg", "customMessageText", "customMessageLabel",
	"toolPendingBg", "toolSuccessBg", "toolErrorBg", "toolTitle", "toolOutput", "mdHeading",
	"mdLink", "mdLinkUrl", "mdCode", "mdCodeBlock", "mdCodeBlockBorder", "mdQuote",
	"mdQuoteBorder", "mdHr", "mdListBullet", "toolDiffAdded", "toolDiffRemoved",
	"toolDiffContext", "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable",
	"syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation",
	"thinkingOff", "thinkingMinimal", "thinkingLow", "thinkingMedium", "thinkingHigh",
	"thinkingXhigh", "thinkingMax", "bashMode",
];
assert.equal(theme.name, "sakura-macaron");
for (const color of requiredColors) assert.ok(color in theme.colors, `missing theme color: ${color}`);

// Changelog and README document the current version (the update notice reads CHANGELOG.md).
const changelog = await read("CHANGELOG.md");
const firstEntry = changelog.match(/^##\s+\[?v?(\d+\.\d+\.\d+)\]?/m)?.[1];
assert.equal(firstEntry, manifest.version, "CHANGELOG.md must start with the package version");
const readme = await read("README.md");
assert.ok(readme.includes(`**v${manifest.version}**`), "README headline must mention the version");
assert.ok(readme.includes(`### ${manifest.version}`), "README changelog must list the version");

console.log(`pi-sakura-cyberdeck ${manifest.version} package check passed`);
