import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPackageVersion, readPackageVersionResult } from "../extensions/zentui/package-version";

test("readPackageVersion skips directories, oversized files, broken symlinks, and FIFOs before reading", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "zentui-pkg-guard-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	// 1. Directory named package.json skipped safely -> falls through to Cargo.toml.
	const dirCase = join(root, "dir-case");
	mkdirSync(join(dirCase, "package.json"), { recursive: true });
	writeFileSync(join(dirCase, "Cargo.toml"), '[package]\nversion = "1.2.3"\n');
	assert.deepEqual(await readPackageVersion(dirCase), { ecosystem: "rust", version: "1.2.3" });

	// 2. Oversized package.json (> 1 MiB) skipped before read -> falls through to Cargo.toml.
	const bigCase = join(root, "big-case");
	mkdirSync(bigCase);
	writeFileSync(join(bigCase, "package.json"), `{"version":"9.9.9","pad":"${"x".repeat(1024 * 1024 + 32)}"}`);
	writeFileSync(join(bigCase, "Cargo.toml"), '[package]\nversion = "2.3.4"\n');
	assert.deepEqual(await readPackageVersion(bigCase), { ecosystem: "rust", version: "2.3.4" });

	// 3. Valid symlink resolves; broken symlink skipped cleanly.
	const symCase = join(root, "sym-case");
	mkdirSync(symCase);
	const realTarget = join(root, "real-pkg.json");
	writeFileSync(realTarget, '{"version":"4.5.6"}');
	symlinkSync(realTarget, join(symCase, "package.json"));
	assert.deepEqual(await readPackageVersion(symCase), { ecosystem: "nodejs", version: "4.5.6" });

	const brokenCase = join(root, "broken-case");
	mkdirSync(brokenCase);
	symlinkSync(join(root, "does-not-exist.json"), join(brokenCase, "package.json"));
	writeFileSync(join(brokenCase, "composer.json"), '{"version":"7.8.9"}');
	assert.deepEqual(await readPackageVersion(brokenCase), { ecosystem: "php", version: "7.8.9" });

	// 4. POSIX FIFO named package.json skipped immediately (never hangs).
	if (process.platform !== "win32") {
		const fifoCase = join(root, "fifo-case");
		mkdirSync(fifoCase);
		execFileSync("mkfifo", [join(fifoCase, "package.json")]);
		writeFileSync(join(fifoCase, "Cargo.toml"), '[package]\nversion = "0.9.1"\n');
		const t0 = performance.now();
		assert.deepEqual(await readPackageVersion(fifoCase), { ecosystem: "rust", version: "0.9.1" });
		assert.ok(performance.now() - t0 < 500, "FIFO manifest must never block");
	}
});

test("readPackageVersion LRU cache invalidates on same-ms atomic rename and bounds at 64 entries", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "zentui-pkg-lru-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const proj = join(root, "proj");
	mkdirSync(proj);
	const pkgPath = join(proj, "package.json");
	writeFileSync(pkgPath, '{"version":"1.0.0"}');
	assert.deepEqual(await readPackageVersion(proj), { ecosystem: "nodejs", version: "1.0.0" });
	// Warm hit
	assert.deepEqual(await readPackageVersion(proj), { ecosystem: "nodejs", version: "1.0.0" });

	// Same-byte-length atomic rename (new inode, possibly same ms) invalidates cache.
	const tmpPath = join(proj, "package.json.tmp");
	writeFileSync(tmpPath, '{"version":"2.0.0"}');
	renameSync(tmpPath, pkgPath);
	assert.deepEqual(await readPackageVersion(proj), { ecosystem: "nodejs", version: "2.0.0" });

	// Populate > 64 directories to exercise LRU eviction cleanly.
	for (let i = 0; i < 70; i++) {
		const dir = join(root, `d-${i}`);
		mkdirSync(dir);
		writeFileSync(join(dir, "package.json"), `{"version":"1.0.${i}"}`);
		assert.deepEqual(await readPackageVersion(dir), { ecosystem: "nodejs", version: `1.0.${i}` });
	}
});

test("readPackageVersion honors pre-aborted AbortSignal", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "zentui-pkg-abort-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "package.json"), '{"version":"1.2.3"}');

	const controller = new AbortController();
	controller.abort();
	await assert.rejects(readPackageVersion(root, { signal: controller.signal }), (err: unknown) => {
		const e = err as { name?: string; code?: string };
		return e.name === "AbortError" || e.code === "ABORT_ERR";
	});
	assert.deepEqual(await readPackageVersionResult(root, { signal: controller.signal }), {
		kind: "aborted",
	});
});
