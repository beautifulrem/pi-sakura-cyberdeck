import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { readRuntimeInfo } from "../extensions/zentui/runtime";

test(
	"a failed runtime version probe is retried later instead of cached for the process",
	{ skip: process.platform === "win32" ? "uses a POSIX shell shim on PATH" : false },
	async (t) => {
		const root = mkdtempSync(join(tmpdir(), "zentui-runtime-"));
		const bin = join(root, "bin");
		const project = join(root, "project");
		const flag = join(root, "warm");
		const calls = join(root, "calls");
		for (const dir of [bin, project]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(project, "go.mod"), "module example.com/x\n");
		// A cold version-manager shim: fails until it has been "warmed up".
		writeFileSync(
			join(bin, "go"),
			`#!/bin/sh\necho x >> "${calls}"\n[ -f "${flag}" ] || exit 1\necho "go version go1.99.0 test/arch"\n`,
		);
		chmodSync(join(bin, "go"), 0o755);
		const originalPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
		t.after(() => {
			process.env.PATH = originalPath;
			rmSync(root, { recursive: true, force: true });
		});
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const spawns = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").length - 1 : 0);
		const version = async () => {
			const result = await readRuntimeInfo(project);
			assert.equal(result.kind, "ok");
			return result.kind === "ok" ? result.runtime?.version : undefined;
		};

		assert.equal(await version(), undefined);
		assert.equal(spawns(), 1);
		// Within the retry window the failure is reused: no spawn per refresh.
		writeFileSync(flag, "");
		assert.equal(await version(), undefined);
		assert.equal(spawns(), 1);

		t.mock.timers.tick(60_000);
		assert.equal(await version(), "v1.99.0");
		assert.equal(spawns(), 2);

		// A successful read stays cached until the project state changes.
		t.mock.timers.tick(60 * 60_000);
		assert.equal(await version(), "v1.99.0");
		assert.equal(spawns(), 2);
	},
);

function writeExecutable(path: string, body: string): void {
	writeFileSync(path, body);
	chmodSync(path, 0o755);
}

test("readRuntimeInfo parses versions after wrapper warnings and prefers stdout over stderr", async (t) => {
	if (process.platform === "win32") return;
	const root = mkdtempSync(join(tmpdir(), "zentui-rt-warn-"));
	const bin = join(root, "bin");
	mkdirSync(bin);
	const savedPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = savedPath;
		rmSync(root, { recursive: true, force: true });
	});

	writeExecutable(
		join(bin, "node"),
		"#!/bin/sh\necho '(node:12345) DeprecationWarning in v1.0.0' >&2\necho 'mise WARN 2026'\necho 'v22.23.5'\n",
	);
	writeExecutable(join(bin, "bun"), "#!/bin/sh\necho 'mise WARN 2026'\necho '1.2.14'\n");
	writeExecutable(
		join(bin, "go"),
		"#!/bin/sh\necho 'WARN shim'\necho 'go version go1.24.3 linux/amd64'\n",
	);
	writeExecutable(
		join(bin, "java"),
		"#!/bin/sh\necho 'Picked up JAVA_TOOL_OPTIONS: -Xmx1g' >&2\necho 'openjdk version \"21.0.13.0.3\" 2026-10-24' >&2\n",
	);

	process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;

	const nodeDir = join(root, "proj-node");
	mkdirSync(nodeDir);
	writeFileSync(join(nodeDir, "package.json"), "{}");
	const nodeRes = await readRuntimeInfo(nodeDir);
	assert.equal(nodeRes.kind, "ok");
	if (nodeRes.kind === "ok") assert.equal(nodeRes.runtime?.version, "v22.23.5");

	const bunDir = join(root, "proj-bun");
	mkdirSync(bunDir);
	writeFileSync(join(bunDir, "bun.lock"), "");
	const bunRes = await readRuntimeInfo(bunDir);
	assert.equal(bunRes.kind, "ok");
	if (bunRes.kind === "ok") assert.equal(bunRes.runtime?.version, "v1.2.14");

	const goDir = join(root, "proj-go");
	mkdirSync(goDir);
	writeFileSync(join(goDir, "go.mod"), "module x\n");
	const goRes = await readRuntimeInfo(goDir);
	assert.equal(goRes.kind, "ok");
	if (goRes.kind === "ok") assert.equal(goRes.runtime?.version, "v1.24.3");

	const javaDir = join(root, "proj-java");
	mkdirSync(javaDir);
	writeFileSync(join(javaDir, "pom.xml"), "<project/>");
	const javaRes = await readRuntimeInfo(javaDir);
	assert.equal(javaRes.kind, "ok");
	if (javaRes.kind === "ok") assert.equal(javaRes.runtime?.version, "v21.0.13.0.3");
});

test("readRuntimeInfo falls back from python3 to python on ENOENT only, never on failing python3 shim", async (t) => {
	if (process.platform === "win32") return;
	const root = mkdtempSync(join(tmpdir(), "zentui-rt-py-"));
	const binOnlyPython = join(root, "bin-only-python");
	const binFailingPy3 = join(root, "bin-failing-py3");
	mkdirSync(binOnlyPython);
	mkdirSync(binFailingPy3);
	const savedPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = savedPath;
		rmSync(root, { recursive: true, force: true });
	});

	writeExecutable(join(binOnlyPython, "python"), "#!/bin/sh\necho 'Python 3.11.9'\n");
	writeExecutable(join(binFailingPy3, "python3"), "#!/bin/sh\nexit 1\n");
	writeExecutable(join(binFailingPy3, "python"), "#!/bin/sh\necho 'Python 3.9.0'\n");

	const projA = join(root, "proj-a");
	mkdirSync(projA);
	writeFileSync(join(projA, "pyproject.toml"), "");

	process.env.PATH = binOnlyPython;
	const fallbackRes = await readRuntimeInfo(projA);
	assert.equal(fallbackRes.kind, "ok");
	if (fallbackRes.kind === "ok") {
		assert.equal(fallbackRes.runtime?.name, "python");
		assert.equal(fallbackRes.runtime?.version, "v3.11.9");
	}

	const projB = join(root, "proj-b");
	mkdirSync(projB);
	writeFileSync(join(projB, "pyproject.toml"), "");

	process.env.PATH = binFailingPy3;
	const shimFailRes = await readRuntimeInfo(projB);
	assert.equal(shimFailRes.kind, "ok");
	if (shimFailRes.kind === "ok") {
		assert.equal(shimFailRes.runtime?.name, "python");
		assert.equal(shimFailRes.runtime?.version, undefined, "exit-1 python3 shim must not fall back");
	}
});

test("readRuntimeInfo handles missing cwd, file-as-cwd, unreadable cwd, and .nvmrc pin invalidation", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "zentui-rt-fs-"));
	const savedPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = savedPath;
		rmSync(root, { recursive: true, force: true });
	});

	assert.deepEqual(await readRuntimeInfo(join(root, "missing")), { kind: "ok", runtime: undefined });
	const regularFile = join(root, "not-a-dir");
	writeFileSync(regularFile, "x");
	assert.deepEqual(await readRuntimeInfo(regularFile), { kind: "ok", runtime: undefined });

	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const locked = join(root, "locked");
		mkdirSync(locked);
		chmodSync(locked, 0o000);
		try {
			assert.deepEqual(await readRuntimeInfo(locked), { kind: "error" });
		} finally {
			chmodSync(locked, 0o700);
		}
	}

	if (process.platform !== "win32") {
		const bin = join(root, "bin");
		mkdirSync(bin);
		const versionFile = join(root, "node-ver");
		writeFileSync(versionFile, "v20.1.0");
		writeExecutable(join(bin, "node"), `#!/bin/sh\ncat "${versionFile}"\n`);
		process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;

		const proj = join(root, "proj");
		mkdirSync(proj);
		writeFileSync(join(proj, "package.json"), "{}");
		const nvmrc = join(proj, ".nvmrc");
		writeFileSync(nvmrc, "20\n");

		const r1 = await readRuntimeInfo(proj);
		assert.equal(r1.kind, "ok");
		if (r1.kind === "ok") assert.equal(r1.runtime?.version, "v20.1.0");

		// Change version + bump .nvmrc mtime -> cache invalidates immediately.
		writeFileSync(versionFile, "v22.5.0");
		const later = new Date(Date.now() + 5_000);
		utimesSync(nvmrc, later, later);
		const r2 = await readRuntimeInfo(proj);
		assert.equal(r2.kind, "ok");
		if (r2.kind === "ok") assert.equal(r2.runtime?.version, "v22.5.0");

		// Changing PATH selects another version even with identical pin files.
		const otherBin = join(root, "other-bin");
		mkdirSync(otherBin);
		writeExecutable(join(otherBin, "node"), "#!/bin/sh\necho v24.1.0\n");
		process.env.PATH = `${otherBin}${delimiter}${savedPath ?? ""}`;
		const r3 = await readRuntimeInfo(proj);
		assert.equal(r3.kind, "ok");
		if (r3.kind === "ok") assert.equal(r3.runtime?.version, "v24.1.0");
	}
});

test("readRuntimeInfo aborts cleanly without poisoning the 30s failure backoff cache", async (t) => {
	if (process.platform === "win32") return;
	const root = mkdtempSync(join(tmpdir(), "zentui-rt-abort-"));
	const slowBin = join(root, "slow-bin");
	const fastBin = join(root, "fast-bin");
	const proj = join(root, "proj");
	mkdirSync(slowBin);
	mkdirSync(fastBin);
	mkdirSync(proj);
	writeFileSync(join(proj, "package.json"), "{}");
	const savedPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = savedPath;
		rmSync(root, { recursive: true, force: true });
	});

	// Pre-aborted signal returns immediately with zero spawns.
	const preAborted = new AbortController();
	preAborted.abort();
	assert.deepEqual(await readRuntimeInfo(proj, { signal: preAborted.signal }), { kind: "aborted" });

	writeExecutable(join(slowBin, "node"), "#!/bin/sh\nsleep 5\necho v20.0.0\n");
	writeExecutable(join(fastBin, "node"), "#!/bin/sh\necho v22.9.9\n");

	process.env.PATH = `${slowBin}${delimiter}${savedPath ?? ""}`;
	const controller = new AbortController();
	const startedAt = performance.now();
	const timer = setTimeout(() => controller.abort(), 40);
	const abortedRes = await readRuntimeInfo(proj, { signal: controller.signal });
	clearTimeout(timer);
	assert.deepEqual(abortedRes, { kind: "aborted" });
	assert.ok(performance.now() - startedAt < 1_000, "abort must kill slow shim promptly");

	// Immediate follow-up against working shim must succeed (proving no 30s backoff cache entry).
	process.env.PATH = `${fastBin}${delimiter}${savedPath ?? ""}`;
	const okRes = await readRuntimeInfo(proj);
	assert.equal(okRes.kind, "ok");
	if (okRes.kind === "ok") assert.equal(okRes.runtime?.version, "v22.9.9");
});
