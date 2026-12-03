import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { readGitStatus } from "../extensions/zentui/git";

function realGit(): string | undefined {
	if (process.platform === "win32") return undefined;
	try {
		return execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim() || undefined;
	} catch {
		return undefined;
	}
}

test("supportsShowStash retries after a transient git --version failure and caches once succeeded", async (t) => {
	const git = realGit();
	if (!git) return;

	const root = mkdtempSync(join(tmpdir(), "zentui-stash-retry-"));
	const bin = join(root, "bin");
	const repo = join(root, "repo");
	const log = join(root, "calls.log");
	const failFlag = join(root, "fail-version-once");
	mkdirSync(bin);
	mkdirSync(repo);
	const savedPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = savedPath;
		rmSync(root, { recursive: true, force: true });
	});

	execFileSync(git, ["init", "-q", "-b", "main"], { cwd: repo });
	writeFileSync(join(repo, "a.txt"), "hello\n");
	writeFileSync(failFlag, "1");

	// Fail `git --version` on the first invocation only, then delegate to real git.
	writeFileSync(
		join(bin, "git"),
		[
			"#!/bin/sh",
			`echo "$*" >> "${log}"`,
			'for arg in "$@"; do',
			'  if [ "$arg" = "--version" ] && [ -f "' + failFlag + '" ]; then',
			`    rm -f "${failFlag}"`,
			"    exit 1",
			"  fi",
			"done",
			`exec "${git}" "$@"`,
		].join("\n") + "\n",
	);
	chmodSync(join(bin, "git"), 0o755);
	process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;

	const readLog = () =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => line.replace(/^-c core\.fsmonitor=false /, ""))
			: [];

	// Refresh 1: `--version` fails transiently -> falls back to `git stash list`.
	const r1 = await readGitStatus(repo, { readStatus: true });
	assert.equal(r1.kind, "ok");
	const calls1 = readLog();
	assert.ok(calls1.includes("--version"), `expected --version attempt: ${calls1.join(", ")}`);
	assert.ok(calls1.includes("stash list"), `expected fallback stash list: ${calls1.join(", ")}`);

	// Refresh 2: retries `--version`, succeeds, switches to `--show-stash`.
	const countBefore2 = calls1.length;
	const r2 = await readGitStatus(repo, { readStatus: true });
	assert.equal(r2.kind, "ok");
	const calls2 = readLog().slice(countBefore2);
	assert.ok(calls2.includes("--version"), `expected --version retry: ${calls2.join(", ")}`);
	assert.ok(
		calls2.some((c) => c.includes("--show-stash")),
		`expected --show-stash after retry: ${calls2.join(", ")}`,
	);

	// Refresh 3: cached, no further `--version` call.
	const countBefore3 = readLog().length;
	const r3 = await readGitStatus(repo, { readStatus: true });
	assert.equal(r3.kind, "ok");
	const calls3 = readLog().slice(countBefore3);
	assert.ok(!calls3.includes("--version"), `expected cached --version on 3rd call: ${calls3.join(", ")}`);
	assert.ok(calls3.some((c) => c.includes("--show-stash")));
});
