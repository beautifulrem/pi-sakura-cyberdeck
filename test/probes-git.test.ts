import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { readGitStatus } from "../extensions/zentui/git";

function realGit(): string | undefined {
	if (process.platform === "win32") return undefined;
	try {
		return execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim() || undefined;
	} catch {
		return undefined;
	}
}

const ALL_PROBES = { readStatus: true, readState: true, readExactTag: true, readMetrics: true };

/** Put a logging `git` shim first on PATH; returns the git subcommands spawned since the last call. */
function shimGit(t: { after: (fn: () => void) => void }, git: string): () => string[] {
	const root = mkdtempSync(join(tmpdir(), "zentui-gitshim-"));
	const bin = join(root, "bin");
	const log = join(root, "calls");
	mkdirSync(bin);
	writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${git}" "$@"\n`);
	chmodSync(join(bin, "git"), 0o755);
	const originalPath = process.env.PATH;
	process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
	t.after(() => {
		process.env.PATH = originalPath;
		rmSync(root, { recursive: true, force: true });
	});
	let seen = 0;
	return () => {
		const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
		const fresh = lines.slice(seen);
		seen = lines.length;
		// `git --version` (show-stash support) is memoised per process: not a per-refresh cost.
		return fresh
			.map((line) => line.replace(/^-c core\.fsmonitor=false /, ""))
			.filter((line) => line !== "--version");
	};
}

const git = realGit();

test(
	"outside a repository a refresh spawns only the rev-parse check",
	{ skip: git ? false : "needs git and a POSIX shell" },
	async (t) => {
		const spawned = shimGit(t, git ?? "git");
		const dir = mkdtempSync(join(tmpdir(), "zentui-norepo-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		assert.deepEqual(await readGitStatus(dir, ALL_PROBES), { kind: "not_a_repo" });
		assert.deepEqual(spawned(), ["rev-parse --is-inside-work-tree --git-dir"]);
	},
);

test(
	"inside a repository every requested probe still runs",
	{ skip: git ? false : "needs git and a POSIX shell" },
	async (t) => {
		const spawned = shimGit(t, git ?? "git");
		const dir = mkdtempSync(join(tmpdir(), "zentui-repo-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const run = (...args: string[]) =>
			execFileSync(git ?? "git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
				cwd: dir,
			});
		run("init", "-q", "-b", "main");
		writeFileSync(join(dir, "a.txt"), "one\n");
		run("add", "a.txt");
		run("commit", "-q", "-m", "init");
		run("tag", "v1.0.0");
		writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
		writeFileSync(join(dir, "new.txt"), "x");
		mkdirSync(join(dir, "sub"));
		spawned();

		// From a subdirectory too: the repo is found by walking up.
		const result = await readGitStatus(join(dir, "sub"), ALL_PROBES);
		assert.equal(result.kind, "ok");
		if (result.kind !== "ok") return;
		assert.equal(result.status.branch, "main");
		assert.equal(result.status.modified, 1);
		assert.equal(result.status.untracked, 1);
		assert.equal(result.status.commit?.tag, "v1.0.0");
		assert.deepEqual(result.status.metrics, { added: 1, deleted: 0 });
		assert.equal(result.status.gitStateLabel, undefined);
		const calls = spawned().map((line) => line.split(" ")[0]);
		for (const sub of ["rev-parse", "status", "describe", "diff"]) assert.ok(calls.includes(sub), sub);

		// A symlinked path has no .git on its lexical ancestors: the probes wait for
		// rev-parse instead of starting with it, and the result is the same.
		const linkRoot = mkdtempSync(join(tmpdir(), "zentui-link-"));
		t.after(() => rmSync(linkRoot, { recursive: true, force: true }));
		const link = join(linkRoot, "sub");
		symlinkSync(join(dir, "sub"), link);
		const viaLink = await readGitStatus(link, ALL_PROBES);
		assert.deepEqual(viaLink, result);
		assert.equal(spawned()[0], "rev-parse --is-inside-work-tree --git-dir");
	},
);

test("bare repositories and .git subdirectories return not_a_repo across all probe combinations", async (t) => {
	if (!git) return;
	const root = mkdtempSync(join(tmpdir(), "zentui-bare-"));
	const bareDir = join(root, "bare");
	const repoDir = join(root, "repo");
	mkdirSync(bareDir);
	mkdirSync(repoDir);
	t.after(() => rmSync(root, { recursive: true, force: true }));

	execFileSync(git, ["init", "--bare", "-q"], { cwd: bareDir });
	assert.deepEqual(await readGitStatus(bareDir, ALL_PROBES), { kind: "not_a_repo" });
	assert.deepEqual(await readGitStatus(bareDir, { readState: true, readStatus: false }), {
		kind: "not_a_repo",
	});
	assert.deepEqual(await readGitStatus(bareDir, { readMetrics: true, readStatus: false }), {
		kind: "not_a_repo",
	});

	execFileSync(git, ["init", "-q", "-b", "main"], { cwd: repoDir });
	const dotGit = join(repoDir, ".git");
	writeFileSync(join(dotGit, "MERGE_HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
	assert.deepEqual(await readGitStatus(dotGit, { readState: true, readStatus: false }), {
		kind: "not_a_repo",
	});
	assert.deepEqual(await readGitStatus(dotGit, { readMetrics: true, readStatus: false }), {
		kind: "not_a_repo",
	});
	assert.deepEqual(await readGitStatus(dotGit, ALL_PROBES), { kind: "not_a_repo" });
});

test("readGitStatus detects all 6 git operation states in Starship priority order", async (t) => {
	if (!git) return;
	const repo = mkdtempSync(join(tmpdir(), "zentui-opstate-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	execFileSync(git, ["init", "-q", "-b", "main"], { cwd: repo });
	const gitDir = join(repo, ".git");

	const check = async (expected: string | undefined) => {
		const res = await readGitStatus(repo, { readState: true });
		assert.equal(res.kind, "ok");
		if (res.kind === "ok") assert.equal(res.status.gitStateLabel, expected);
	};

	await check(undefined);
	writeFileSync(join(gitDir, "BISECT_LOG"), "x");
	await check("BISECTING");
	writeFileSync(join(gitDir, "REVERT_HEAD"), "abc");
	await check("REVERTING");
	writeFileSync(join(gitDir, "CHERRY_PICK_HEAD"), "abc");
	await check("CHERRY-PICKING");
	writeFileSync(join(gitDir, "MERGE_HEAD"), "abc");
	await check("MERGING");

	mkdirSync(join(gitDir, "rebase-apply"));
	writeFileSync(join(gitDir, "rebase-apply", "next"), "1\n");
	writeFileSync(join(gitDir, "rebase-apply", "last"), "4\n");
	await check("REBASING 1/4");

	mkdirSync(join(gitDir, "rebase-merge"));
	await check("REBASING");
	writeFileSync(join(gitDir, "rebase-merge", "msgnum"), "3\n");
	writeFileSync(join(gitDir, "rebase-merge", "end"), "7\n");
	await check("REBASING 3/7");
});

test("readGitStatus honors pre-aborted and in-flight AbortSignal cleanly with zero unhandled rejections", async (t) => {
	if (!git) return;
	const root = mkdtempSync(join(tmpdir(), "zentui-git-abort-"));
	const bin = join(root, "bin");
	const repo = join(root, "repo");
	mkdirSync(bin);
	mkdirSync(repo);
	const savedPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = savedPath;
		rmSync(root, { recursive: true, force: true });
	});

	execFileSync(git, ["init", "-q", "-b", "main"], { cwd: repo });
	const preAborted = new AbortController();
	preAborted.abort();
	assert.deepEqual(await readGitStatus(repo, { ...ALL_PROBES, signal: preAborted.signal }), {
		kind: "aborted",
	});

	writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 5\n");
	chmodSync(join(bin, "git"), 0o755);
	process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;

	const controller = new AbortController();
	const startedAt = performance.now();
	const timer = setTimeout(() => controller.abort(), 40);
	const res = await readGitStatus(repo, { ...ALL_PROBES, signal: controller.signal });
	clearTimeout(timer);
	assert.deepEqual(res, { kind: "aborted" });
	assert.ok(performance.now() - startedAt < 1_000, "git abort must kill child processes promptly");
});
