import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	blend as shimmerBlend,
	isInteractiveTui as shimmerIsInteractiveTui,
} from "../extensions/claude-shimmer/index";
import {
	isInteractiveTui,
	mixRgb,
	normalizeWidth,
	sameLines,
	sampleGradientStops,
} from "../extensions/shared/tui-context";
import { mix as zentuiMix } from "../extensions/zentui/gradient";

test("isInteractiveTui enforces the canonical (hasUI, mode) truth table and guards throwing getters", () => {
	assert.equal(isInteractiveTui({ hasUI: true, mode: "tui" }), true);
	assert.equal(isInteractiveTui({ hasUI: true, mode: undefined }), true);
	assert.equal(isInteractiveTui({ hasUI: true }), true);

	for (const ctx of [
		undefined,
		null,
		{ hasUI: true, mode: "rpc" },
		{ hasUI: true, mode: "print" },
		{ hasUI: true, mode: "json" },
		{ hasUI: true, mode: "" },
		{ hasUI: true, mode: null },
		{ hasUI: false, mode: "tui" },
		{ mode: "tui" },
		{ hasUI: false, mode: undefined },
		{ hasUI: false, mode: "print" },
	]) {
		assert.equal(isInteractiveTui(ctx), false, JSON.stringify(ctx));
	}

	assert.equal(
		isInteractiveTui({
			get hasUI() {
				throw new Error("ExtensionRunner inactive");
			},
		}),
		false,
	);
	assert.equal(
		isInteractiveTui({
			hasUI: true,
			get mode() {
				throw new Error("ExtensionRunner inactive");
			},
		}),
		false,
	);

	assert.equal(shimmerIsInteractiveTui, isInteractiveTui);
	assert.equal(shimmerBlend, mixRgb);
	assert.equal(zentuiMix, mixRgb);
});

test("normalizeWidth clamps non-positive, fractional, and non-finite widths to non-negative integers", () => {
	assert.equal(normalizeWidth(80), 80);
	assert.equal(normalizeWidth(80.9), 80);
	assert.equal(normalizeWidth(0.9), 0);
	assert.equal(normalizeWidth(0), 0);
	assert.equal(Object.is(normalizeWidth(-0), 0), true);
	assert.equal(normalizeWidth(-5), 0);
	assert.equal(normalizeWidth(Number.NaN), 0);
	assert.equal(normalizeWidth(Number.POSITIVE_INFINITY), 0);
	assert.equal(normalizeWidth(Number.NEGATIVE_INFINITY), 0);
});

test("sameLines uses O(1) identity fast path and compares elements accurately", () => {
	const arr = ["a", "b"];
	assert.equal(sameLines(arr, arr), true);
	assert.equal(sameLines(undefined, []), false);
	assert.equal(sameLines(["a"], ["a"]), true);
	assert.equal(sameLines(["a"], ["b"]), false);
	assert.equal(sameLines(["a"], ["a", "b"]), false);

	const proxy = new Proxy(["x", "y"], {
		get(_target, prop) {
			throw new Error(`Unexpected element/property access: ${String(prop)}`);
		},
	});
	assert.equal(sameLines(proxy, proxy), true);
});

test("mixRgb and sampleGradientStops clamp channels and non-finite inputs safely", () => {
	assert.deepEqual(mixRgb([0, 100, 200], [100, 200, 250], 0.5), [50, 150, 225]);
	assert.deepEqual(mixRgb([10, 20, 30], [200, 210, 220], -1), [10, 20, 30]);
	assert.deepEqual(mixRgb([10, 20, 30], [200, 210, 220], 2), [200, 210, 220]);
	assert.deepEqual(mixRgb([10, 20, 30], [200, 210, 220], Number.NaN), [10, 20, 30]);
	assert.deepEqual(mixRgb([10, 20, 30], [200, 210, 220], Number.POSITIVE_INFINITY), [10, 20, 30]);
	assert.deepEqual(mixRgb([10, 20, 30], [Number.POSITIVE_INFINITY, Number.NaN, 50], Number.NaN), [10, 20, 30]);
	assert.deepEqual(mixRgb([Number.NaN, -50, 400], [100, 100, 100], 0), [0, 0, 255]);

	assert.deepEqual(sampleGradientStops([], 0.5), [0, 0, 0]);

	const single: readonly [number, number, number] = [10, 20, 30];
	const sampledSingle = sampleGradientStops([single], 0.5);
	assert.deepEqual(sampledSingle, [10, 20, 30]);
	assert.notEqual(sampledSingle, single);

	const stops = [
		[0, 0, 0] as const,
		[100, 100, 100] as const,
		[200, 200, 200] as const,
	];
	assert.deepEqual(sampleGradientStops(stops, 0), [0, 0, 0]);
	assert.deepEqual(sampleGradientStops(stops, 1), [200, 200, 200]);
	assert.deepEqual(sampleGradientStops(stops, -1), [0, 0, 0]);
	assert.deepEqual(sampleGradientStops(stops, 2), [200, 200, 200]);
	assert.deepEqual(sampleGradientStops(stops, 0, 0.5), [100, 100, 100]);
	assert.deepEqual(sampleGradientStops(stops, 0, -0.5), [100, 100, 100]);
	assert.deepEqual(sampleGradientStops(stops, Number.NaN, Number.NaN), [0, 0, 0]);
	assert.deepEqual(sampleGradientStops(stops, 1, Number.POSITIVE_INFINITY), [200, 200, 200]);
	assert.deepEqual(sampleGradientStops(stops, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY), [0, 0, 0]);
});

function listTsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listTsFiles(full));
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

function resolveRelativeTarget(fromFile: string, specifier: string): string | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const base = resolve(dirname(fromFile), specifier);
	for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

test("extensions module graph has zero value or type-only import cycles", async () => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const extRoot = join(root, "extensions");
	const files = listTsFiles(extRoot);
	assert.ok(files.length >= 30);

	const tsPath = join(root, ".dev", "node_modules", "typescript", "lib", "typescript.js");
	const graph = new Map<string, string[]>();

	if (existsSync(tsPath)) {
		const tsMod = await import(pathToFileURL(tsPath).href);
		const ts = tsMod.default ?? tsMod;
		for (const file of files) {
			const source = readFileSync(file, "utf8");
			const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
			const deps: string[] = [];
			const addSpec = (spec: string) => {
				const target = resolveRelativeTarget(file, spec);
				if (target) deps.push(target);
			};
			const visit = (node: unknown) => {
				const n = node as {
					kind?: number;
					moduleSpecifier?: { text?: string };
					expression?: { kind?: number };
					arguments?: Array<{ text?: string }>;
				};
				if (
					(ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
					n.moduleSpecifier &&
					ts.isStringLiteral(n.moduleSpecifier) &&
					typeof n.moduleSpecifier.text === "string"
				) {
					addSpec(n.moduleSpecifier.text);
				} else if (
					ts.isCallExpression(n) &&
					n.expression?.kind === ts.SyntaxKind.ImportKeyword &&
					n.arguments?.[0] &&
					ts.isStringLiteral(n.arguments[0]) &&
					typeof n.arguments[0].text === "string"
				) {
					addSpec(n.arguments[0].text);
				}
				ts.forEachChild(n, visit);
			};
			visit(sf);
			graph.set(file, deps);
		}
	} else {
		for (const file of files) {
			const stripped = readFileSync(file, "utf8")
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\/\/[^\n]*/g, "");
			const deps: string[] = [];
			for (const match of stripped.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
				const target = resolveRelativeTarget(file, match[1]!);
				if (target) deps.push(target);
			}
			graph.set(file, deps);
		}
	}

	// Tarjan strongly connected components.
	let index = 0;
	const indices = new Map<string, number>();
	const lowlink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const cycles: string[][] = [];

	const strongConnect = (v: string) => {
		indices.set(v, index);
		lowlink.set(v, index);
		index += 1;
		stack.push(v);
		onStack.add(v);

		for (const w of graph.get(v) ?? []) {
			if (!indices.has(w)) {
				strongConnect(w);
				lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
			} else if (onStack.has(w)) {
				lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
			}
		}

		if (lowlink.get(v) === indices.get(v)) {
			const scc: string[] = [];
			let w: string;
			do {
				w = stack.pop()!;
				onStack.delete(w);
				scc.push(w);
			} while (w !== v);
			if (scc.length > 1 || (scc.length === 1 && (graph.get(v) ?? []).includes(v))) {
				cycles.push(scc.map((file) => relative(extRoot, file)));
			}
		}
	};

	for (const file of files) {
		if (!indices.has(file)) strongConnect(file);
	}

	assert.deepEqual(cycles, [], `Expected zero import cycles, found: ${JSON.stringify(cycles)}`);
});
