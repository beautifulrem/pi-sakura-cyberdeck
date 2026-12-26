import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	DEFAULT_MAX_CONFIG_BYTES,
	describeConfigError,
	readJsonConfigFile,
	writeJsonConfigAtomically,
} from "../extensions/shared/config-file";

function withTempDir(t: { after: (fn: () => void) => void }, prefix = "sakura-cfg-file-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("readJsonConfigFile handles missing files without creating parent dirs or files", (t) => {
	const dir = withTempDir(t);
	const nested = join(dir, "does-not-exist", "config.json");
	const res = readJsonConfigFile(nested);
	assert.deepEqual(res, { kind: "missing", writePath: nested });
	assert.equal(existsSync(join(dir, "does-not-exist")), false);
});

test("readJsonConfigFile reads valid JSON objects and captures POSIX mode", (t) => {
	const dir = withTempDir(t);
	const file = join(dir, "config.json");
	writeFileSync(file, '{"ok":true}\n', "utf8");
	if (process.platform !== "win32") chmodSync(file, 0o600);
	const res = readJsonConfigFile(file);
	assert.equal(res.kind, "valid");
	if (res.kind === "valid") {
		assert.deepEqual(res.record, { ok: true });
		assert.equal(res.writePath, file);
		if (process.platform !== "win32") assert.equal(res.mode, 0o600);
	}
});

test("readJsonConfigFile rejects corrupt JSON and non-object JSON roots", (t) => {
	const dir = withTempDir(t);
	const broken = join(dir, "broken.json");
	writeFileSync(broken, "{ broken", "utf8");
	const brokenRes = readJsonConfigFile(broken);
	assert.equal(brokenRes.kind, "corrupt");
	if (brokenRes.kind === "corrupt") {
		assert.match(describeConfigError(brokenRes.error), /JSON/);
	}

	for (const [name, content] of [
		["array.json", "[]"],
		["null.json", "null"],
		["num.json", "42"],
		["str.json", '"str"'],
	] as const) {
		const path = join(dir, name);
		writeFileSync(path, content, "utf8");
		const res = readJsonConfigFile(path);
		assert.equal(res.kind, "corrupt", name);
		if (res.kind === "corrupt") {
			assert.match(describeConfigError(res.error), /JSON object/, name);
		}
	}

	const empty = join(dir, "empty.json");
	writeFileSync(empty, "", "utf8");
	assert.equal(readJsonConfigFile(empty).kind, "corrupt");
});

test("readJsonConfigFile rejects directories, FIFOs, and ENOTDIR paths before reading", (t) => {
	const dir = withTempDir(t);
	const subDir = join(dir, "subdir");
	mkdirSync(subDir);
	const dirRes = readJsonConfigFile(subDir);
	assert.equal(dirRes.kind, "unreadable");
	if (dirRes.kind === "unreadable") {
		assert.match(describeConfigError(dirRes.error), /not a regular file/);
	}

	const regular = join(dir, "regular.json");
	writeFileSync(regular, "{}", "utf8");
	const enotdirRes = readJsonConfigFile(join(regular, "child.json"));
	assert.equal(enotdirRes.kind, "unreadable");

	if (process.platform !== "win32") {
		const fifo = join(dir, "pipe.json");
		const mk = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
		if (mk.status === 0) {
			const fifoRes = readJsonConfigFile(fifo);
			assert.equal(fifoRes.kind, "unreadable");
			if (fifoRes.kind === "unreadable") {
				assert.match(describeConfigError(fifoRes.error), /not a regular file/);
			}
		}
	}
});

test("readJsonConfigFile rejects oversized files before reading", (t) => {
	const dir = withTempDir(t);
	const customBig = join(dir, "small-limit.json");
	writeFileSync(customBig, `{"pad":"${"a".repeat(128)}"}\n`, "utf8");
	const customRes = readJsonConfigFile(customBig, { maxBytes: 64 });
	assert.equal(customRes.kind, "too-large");
	if (customRes.kind === "too-large") {
		assert.ok(customRes.size > 64);
		assert.equal(customRes.maxBytes, 64);
	}

	const defaultBig = join(dir, "default-limit.json");
	writeFileSync(defaultBig, `{"pad":"${"b".repeat(DEFAULT_MAX_CONFIG_BYTES + 16)}"}`, "utf8");
	const defaultRes = readJsonConfigFile(defaultBig);
	assert.equal(defaultRes.kind, "too-large");
	if (defaultRes.kind === "too-large") {
		assert.ok(defaultRes.size > DEFAULT_MAX_CONFIG_BYTES);
		assert.equal(defaultRes.maxBytes, DEFAULT_MAX_CONFIG_BYTES);
	}
});

test("readJsonConfigFile resolves valid symlinks and distinguishes dangling symlinks and loops", (t) => {
	const dir = withTempDir(t);
	const target = join(dir, "target.json");
	writeFileSync(target, '{"linked":true}\n', "utf8");
	if (process.platform !== "win32") chmodSync(target, 0o640);
	const link = join(dir, "link.json");
	symlinkSync(target, link);

	const valid = readJsonConfigFile(link);
	assert.equal(valid.kind, "valid");
	if (valid.kind === "valid") {
		assert.deepEqual(valid.record, { linked: true });
		assert.equal(valid.writePath, realpathSync(target));
		if (process.platform !== "win32") assert.equal(valid.mode, 0o640);
	}

	const dangling = join(dir, "dangling.json");
	symlinkSync(join(dir, "missing.json"), dangling);
	assert.equal(readJsonConfigFile(dangling).kind, "unreadable");

	const loopA = join(dir, "loop-a.json");
	const loopB = join(dir, "loop-b.json");
	symlinkSync(loopB, loopA);
	symlinkSync(loopA, loopB);
	assert.equal(readJsonConfigFile(loopA).kind, "unreadable");
});

test("atomic saves preserve the last readable config when UTF-8 output exceeds the limit", (t) => {
	const dir = withTempDir(t);
	const path = join(dir, "config.json");
	const exact = '{"pad":"x"}'.padEnd(DEFAULT_MAX_CONFIG_BYTES);
	writeJsonConfigAtomically(path, exact);
	assert.equal(readJsonConfigFile(path).kind, "valid");

	const larger = exact.replace("x", "桜");
	assert.throws(() => writeJsonConfigAtomically(path, larger), /exceeds/);
	assert.equal(readFileSync(path, "utf8"), exact);
	assert.deepEqual(readdirSync(dir), ["config.json"]);
});

test("writeJsonConfigAtomically creates nested parent directories and leaves no temp files", (t) => {
	const dir = withTempDir(t);
	const nested = join(dir, "a", "b", "c", "config.json");
	writeJsonConfigAtomically(nested, '{"created":true}\n');
	assert.equal(readFileSync(nested, "utf8"), '{"created":true}\n');
	assert.deepEqual(readdirSync(join(dir, "a", "b", "c")), ["config.json"]);
});

test("writeJsonConfigAtomically preserves existing symlinks and file modes", (t) => {
	const dir = withTempDir(t);
	const targetDir = join(dir, "real");
	const linkDir = join(dir, "links");
	mkdirSync(targetDir);
	mkdirSync(linkDir);
	const target = join(targetDir, "target.json");
	writeFileSync(target, '{"v":1}\n', "utf8");
	if (process.platform !== "win32") chmodSync(target, 0o600);
	const link = join(linkDir, "config.json");
	symlinkSync(target, link);

	writeJsonConfigAtomically(link, '{"v":2}\n');
	assert.equal(lstatSync(link).isSymbolicLink(), true);
	assert.equal(readFileSync(target, "utf8"), '{"v":2}\n');
	if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(targetDir), ["target.json"]);
	assert.deepEqual(readdirSync(linkDir), ["config.json"]);
});

test("writeJsonConfigAtomically follows dangling symlinks, creates target dirs, and keeps symlink intact", (t) => {
	const dir = withTempDir(t);
	const link = join(dir, "dangling-link.json");
	symlinkSync(join("nested", "real.json"), link);

	writeJsonConfigAtomically(link, '{"recovered":true}\n');
	assert.equal(lstatSync(link).isSymbolicLink(), true);
	const realTarget = join(dir, "nested", "real.json");
	assert.equal(readFileSync(realTarget, "utf8"), '{"recovered":true}\n');
	const readBack = readJsonConfigFile(link);
	assert.equal(readBack.kind, "valid");
	if (readBack.kind === "valid") assert.deepEqual(readBack.record, { recovered: true });
	assert.deepEqual(readdirSync(join(dir, "nested")), ["real.json"]);
});

test("writeJsonConfigAtomically rejects non-regular targets and symlink loops without creating temp files", (t) => {
	const dir = withTempDir(t);
	const subDir = join(dir, "dir-target");
	mkdirSync(subDir);
	assert.throws(() => writeJsonConfigAtomically(subDir, "{}\n"), /non-regular file/);

	const linkToDir = join(dir, "link-to-dir");
	symlinkSync(subDir, linkToDir);
	assert.throws(() => writeJsonConfigAtomically(linkToDir, "{}\n"), /non-regular file/);

	const loopA = join(dir, "wloop-a");
	const loopB = join(dir, "wloop-b");
	symlinkSync(loopB, loopA);
	symlinkSync(loopA, loopB);
	assert.throws(() => writeJsonConfigAtomically(loopA, "{}\n"));

	const leftovers = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
	assert.deepEqual(leftovers, []);
});

test("writeJsonConfigAtomically cleans up temp files on rename/write failure and loops short writes", (t) => {
	const dir = withTempDir(t);
	const target = join(dir, "config.json");
	writeFileSync(target, '{"keep":true}\n', "utf8");

	assert.throws(
		() =>
			writeJsonConfigAtomically(target, '{"next":true}\n', {
				fs: {
					renameSync: () => {
						throw new Error("simulated rename failure");
					},
				},
			}),
		/simulated rename failure/,
	);
	assert.equal(readFileSync(target, "utf8"), '{"keep":true}\n');
	assert.deepEqual(readdirSync(dir), ["config.json"]);

	let closeCalled = 0;
	assert.throws(
		() =>
			writeJsonConfigAtomically(target, '{"failWrite":true}\n', {
				fs: {
					writeSync: () => {
						throw new Error("simulated write failure");
					},
					closeSync: (fd) => {
						closeCalled += 1;
						closeSync(fd);
					},
				},
			}),
		/simulated write failure/,
	);
	assert.equal(closeCalled, 1);
	assert.deepEqual(readdirSync(dir), ["config.json"]);

	let chunks = 0;
	const utf8Payload = '{"emoji":"🌸✦","ok":true}\n';
	writeJsonConfigAtomically(target, utf8Payload, {
		fs: {
			writeSync: ((fd: number, buf: Uint8Array, offset?: number | null, length?: number | null) => {
				chunks += 1;
				const start = offset ?? 0;
				const count = length ?? buf.length - start;
				return writeSync(fd, buf, start, Math.min(4, count));
			}) as typeof writeSync,
		},
	});
	assert.ok(chunks > 1, "expected multi-chunk short-write loop");
	assert.equal(readFileSync(target, "utf8"), utf8Payload);
	assert.deepEqual(readdirSync(dir), ["config.json"]);
});

test("readJsonConfigFile falls back to default maxBytes for fractional sub-1 limits", (t) => {
	const dir = withTempDir(t);
	const file = join(dir, "tiny.json");
	writeFileSync(file, "{}\n", "utf8");
	const res = readJsonConfigFile(file, { maxBytes: 0.5 });
	assert.equal(res.kind, "valid");
	if (res.kind === "valid") assert.deepEqual(res.record, {});
});

test("writeJsonConfigAtomically ignores invalid and zero-permission mode options instead of creating 0o000 files", (t) => {
	const dir = withTempDir(t);
	for (const [name, badMode] of [
		["nan.json", Number.NaN],
		["neg.json", -1],
		["frac.json", 0.5],
		["frac644.json", 420.5],
		["overflow.json", 0x1_0000_0000],
		["zero.json", 0],
		["reg-zero.json", 0o100000],
		["suid-zero.json", 0o4000],
	] as const) {
		const fresh = join(dir, name);
		writeJsonConfigAtomically(fresh, '{"fresh":true}\n', { mode: badMode });
		assert.equal(readFileSync(fresh, "utf8"), '{"fresh":true}\n');
		if (process.platform !== "win32") {
			assert.notEqual(statSync(fresh).mode & 0o777, 0, `${name} must not become 0o000`);
		}
	}

	const existing = join(dir, "existing.json");
	writeFileSync(existing, '{"v":1}\n', "utf8");
	if (process.platform !== "win32") chmodSync(existing, 0o600);
	for (const badMode of [Number.POSITIVE_INFINITY, -1, 0.5, 420.5, 0x1_0000_0000, 0, 0o100000, 0o4000]) {
		writeJsonConfigAtomically(existing, '{"v":2}\n', { mode: badMode });
		assert.equal(readFileSync(existing, "utf8"), '{"v":2}\n');
		if (process.platform !== "win32") {
			assert.equal(statSync(existing).mode & 0o777, 0o600);
		}
	}

	// Valid explicit permission modes continue to apply cleanly.
	for (const [name, explicitMode, expectedPerms] of [
		["explicit-600.json", 0o600, 0o600],
		["explicit-644.json", 0o644, 0o644],
		["explicit-reg-644.json", 0o100644, 0o644],
	] as const) {
		const target = join(dir, name);
		writeJsonConfigAtomically(target, '{"ok":true}\n', { mode: explicitMode });
		assert.equal(readFileSync(target, "utf8"), '{"ok":true}\n');
		if (process.platform !== "win32") {
			assert.equal(statSync(target).mode & 0o777, expectedPerms, name);
		}
	}
});

test("readJsonConfigFile and writeJsonConfigAtomically reject empty or whitespace paths cleanly", () => {
	for (const badPath of ["", "   ", "\t\n"]) {
		const res = readJsonConfigFile(badPath);
		assert.equal(res.kind, "unreadable");
		if (res.kind === "unreadable") {
			assert.match(String(res.error), /non-empty/);
		}
		assert.throws(
			() =>
				writeJsonConfigAtomically(badPath, "{}\n", {
					fs: {
						openSync: () => {
							throw new Error("must not open temp file");
						},
					},
				}),
			/non-empty/,
		);
	}
});

test("writeJsonConfigAtomically rejects dangling trailing-slash symlinks and directory-like paths", (t) => {
	const dir = withTempDir(t);
	const trailLink = join(dir, "trail-link");
	symlinkSync("ghost_dir/", trailLink);
	assert.throws(() => writeJsonConfigAtomically(trailLink, '{"t":1}\n'), /non-regular file/);
	assert.equal(existsSync(join(dir, "ghost_dir")), false);

	const directDirPath = `${join(dir, "missing_dir")}/`;
	assert.throws(() => writeJsonConfigAtomically(directDirPath, '{"t":1}\n'), /non-regular file/);
	assert.equal(existsSync(join(dir, "missing_dir")), false);
	assert.deepEqual(
		readdirSync(dir).filter((name) => name.endsWith(".tmp")),
		[],
	);
});

test("writeJsonConfigAtomically closes fd once when closeSync throws and rejects NaN writeSync", (t) => {
	const dir = withTempDir(t);
	const target = join(dir, "config.json");
	writeFileSync(target, '{"orig":true}\n', "utf8");

	let closeCalls = 0;
	assert.throws(
		() =>
			writeJsonConfigAtomically(target, '{"next":1}\n', {
				fs: {
					closeSync: (fd) => {
						closeCalls += 1;
						closeSync(fd);
						throw new Error("simulated close failure");
					},
				},
			}),
		/simulated close failure/,
	);
	assert.equal(closeCalls, 1, "throwing closeSync must not be invoked a second time in catch");
	assert.equal(readFileSync(target, "utf8"), '{"orig":true}\n');
	assert.deepEqual(readdirSync(dir), ["config.json"]);

	let nanCloseCalls = 0;
	assert.throws(
		() =>
			writeJsonConfigAtomically(target, '{"next":2}\n', {
				fs: {
					writeSync: (() => Number.NaN) as typeof writeSync,
					closeSync: (fd) => {
						nanCloseCalls += 1;
						closeSync(fd);
					},
				},
			}),
		/Short write/,
	);
	assert.equal(nanCloseCalls, 1);
	assert.equal(readFileSync(target, "utf8"), '{"orig":true}\n');
	assert.deepEqual(readdirSync(dir), ["config.json"]);
});
