import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// scripts/check.mjs runs on import, so check a throwaway copy of the package that gains
// one extension file importing a package that is not a declared peer.
test("package check catches every form of undeclared package import", () => {
	const dir = mkdtempSync(join(tmpdir(), "sakura-check-"));
	try {
		cpSync(root, dir, {
			recursive: true,
			filter: (src) => !/[/\\](\.dev|\.git|node_modules)$/.test(src),
		});
		for (const source of [
			`import "left-pad";\n`,
			`import 'left-pad';\n`,
			`import pad from 'left-pad';\nexport default pad;\n`,
			`export const load = () => import("left-pad");\n`,
			`export * from "left-pad";\n`,
			`import type { X } from "left-pad";\nexport type Y = X;\n`,
			`export type { X } from "left-pad";\n`,
			`export * as lp from "left-pad";\n`,
			`import /* c */ "left-pad";\n`,
			`import { a } /* c */ from "left-pad";\nexport const x = a;\n`,
			`export const load = () => import(/* c */ "left-pad", { with: { type: "json" } });\n`,
			"export const load = () => import(`left-pad`);\n",
			"export const s = `hi ${import(\"left-pad\")}`;\n",
			`const a = 4, b = 2, c = 6, d = 3; export const r = a / b; export const q = c / d; import "left-pad";\n`,
			`export const re = /[/\\\\]/; import "left-pad";\n`,
			// Contextual identifier keywords (of / as / satisfies) divide rather than opening regex
			`const of = 10; export const a = of / 2; import "left-pad";\n`,
			`const as = 10; export const a = as / 2; import "left-pad";\n`,
			`const satisfies = 10; export const a = satisfies / 2; import "left-pad";\n`,
			// Member calls on ctrl keywords (obj.if / obj.for) divide rather than opening regex
			`const obj = { if: (n: number) => n }; export const a = obj.if(4) / 2; import "left-pad";\n`,
			`const obj = { for: (n: number) => n }; export const a = obj.for(4) / 2; import "left-pad";\n`,
			// Expression object literal `}` ends an expression (division follows, not regex)
			`const b = {} / 2; export const x = b; import "left-pad";\n`,
			`export function f() { return {} / 2; } import "left-pad";\n`,
			`export const c = true ? {} / 2 : {} / 2; import "left-pad";\n`,
			// Dynamic import() wrapped in parens or TS assertions
			`export const load = () => import(("left-pad"));\n`,
			`export const load = () => import((("left-pad")));\n`,
			`export const load = () => import("left-pad" as string);\n`,
			`export const load = () => import(("left-pad" as string));\n`,
			`export const load = () => import("left-pad" satisfies string);\n`,
			`export const load = () => import("left-pad" as string, { with: { type: "json" } });\n`,
			`export const load = () => import(("left-pad" as Record<string, Array<number>>["x"])!);\n`,
		]) {
			writeFileSync(join(dir, "extensions", "extras-probe.ts"), source);
			const run = spawnSync(process.execPath, ["--no-warnings", "scripts/check.mjs"], { cwd: dir, encoding: "utf8" });
			assert.notEqual(run.status, 0, `not caught: ${source}`);
			assert.match(run.stderr, /imports undeclared package left-pad/, source);
		}
		rmSync(join(dir, "extensions", "extras-probe.ts"));
		const clean = spawnSync(process.execPath, ["--no-warnings", "scripts/check.mjs"], { cwd: dir, encoding: "utf8" });
		assert.equal(clean.status, 0, clean.stderr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("package check ignores comments, strings, templates, regexes, and member calls", () => {
	const dir = mkdtempSync(join(tmpdir(), "sakura-check-fp-"));
	try {
		cpSync(root, dir, {
			recursive: true,
			filter: (src) => !/[/\\](\.dev|\.git|node_modules)$/.test(src),
		});
		const safeSource = [
			`// import "left-pad"`,
			`/* export * from "left-pad" import("left-pad") */`,
			`const s1 = 'from "left-pad"';`,
			`const s2 = "import('left-pad')";`,
			`const s3 = "escaped \\" from 'left-pad'";`,
			"const s4 = `from \"left-pad\" and import(\"left-pad\")`;",
			`const r1 = /from "left-pad"/;`,
			`const r2 = /[/\\\\]import\\("left-pad"\\)/;`,
			`const ok = true;`,
			`if (ok) /from "left-pad"/.test(s1);`,
			`if (ok) { void ok; } /import "left-pad"/.test(s1);`,
			`function blockFn() { return 1; } /import "left-pad"/.test(s1);`,
			`const of = 10; const as = 10; const satisfies = 10;`,
			`const divOf = of / 2; const sOf = '/; import "left-pad"';`,
			`const divAs = as / 2; const sAs = '/; import "left-pad"';`,
			`const divSat = satisfies / 2; const sSat = '/; import "left-pad"';`,
			`const kwObj = { if: (n: number) => n, for: (n: number) => n };`,
			`const divIf = kwObj.if(4) / 2; const sIf = '/; import "left-pad"';`,
			`const divFor = kwObj.for(4) / 2; const sFor = '/; import "left-pad"';`,
			`const exprDiv = {} / 2; const sExpr = '/; import "left-pad"';`,
			`export const dyn1 = (x: string) => import("left-pad" + x);`,
			`export const dyn2 = (x: string) => import(("left-pad" + x) as string);`,
			`export const dyn3 = (x: string) => import(("left-pad", x));`,
			`export const dyn4 = (x: string) => import(("left-pad" as string) || x);`,
			`export const dyn5 = (x: string) => import("left-pad" as string ? x : "./local");`,
			`const from = (x: string) => x;`,
			`const obj: { import: (x: string) => string } = { import: (x) => x };`,
			`const a = 4;`,
			`const b = 2;`,
			`const div = a! / b!;`,
			`const neg = !/import "left-pad"/.test(s2);`,
			`const local = [s1, s2, s3, s4, r1, r2, div, neg, divOf, sOf, divAs, sAs, divSat, sSat, divIf, sIf, divFor, sFor, exprDiv, sExpr, blockFn(), obj.import("left-pad"), obj?.import("left-pad"), from("left-pad")];`,
			`export { local }`,
			`export const afterExport = from("left-pad");`,
		].join("\n") + "\n";
		writeFileSync(join(dir, "extensions", "extras-probe.ts"), safeSource);
		const run = spawnSync(process.execPath, ["--no-warnings", "scripts/check.mjs"], { cwd: dir, encoding: "utf8" });
		assert.equal(run.status, 0, `false positive on safe source:\n${run.stderr}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
