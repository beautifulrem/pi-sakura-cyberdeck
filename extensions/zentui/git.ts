import { execFile } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

const GIT_COMMAND_TIMEOUT_MS = 3_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_STATE_FILE_BYTES = 4_096;
const MAX_WORKTREE_WALK_DEPTH = 64;
/** Never let the footer take git's index lock or run a repo-configured fsmonitor hook. */
const GIT_BASE_ARGS = ["-c", "core.fsmonitor=false"] as const;

/**
 * Starship `git_commit`-style info derived from the porcelain probe.
 *
 * `oid` is the full `branch.oid` from `git status --porcelain=2 --branch`.
 * `detached` mirrors `branch.head === "(detached)"`. `tag` is populated only
 * when the caller opts into the exact-tag probe; `null` means no exact-match
 * tag or the probe was skipped.
 */
export type GitCommitInfo = {
	oid: string | null;
	detached: boolean;
	tag: string | null;
};

/**
 * Starship `git_metrics`-style aggregate line-change counts.
 * See https://starship.rs/config/#git-metrics
 */
export type GitMetricsInfo = {
	added: number;
	deleted: number;
};

export type GitStatusSummary = {
	branch?: string;
	ahead: number;
	behind: number;
	conflicted: number;
	untracked: number;
	stashed: number;
	modified: number;
	staged: number;
	renamed: number;
	deleted: number;
	typechanged: number;
	gitStateLabel?: string;
	commit?: GitCommitInfo;
	metrics?: GitMetricsInfo | null;
	/** The last status probe failed (timeout, lock, crash): counts are unknown, not zero. */
	gitUnavailable?: boolean;
};

export type GitReadResult =
	| { kind: "ok"; status: GitStatusSummary }
	| { kind: "not_a_repo" }
	| { kind: "error" }
	| { kind: "aborted" };

export type GitStatePaths = {
	rebaseMerge?: boolean;
	rebaseApply?: boolean;
	mergeHead?: boolean;
	cherryPickHead?: boolean;
	revertHead?: boolean;
	bisectLog?: boolean;
	rebaseMsgnum?: string;
	rebaseEnd?: string;
};

export function emptyGitStatus(): GitStatusSummary {
	return {
		branch: undefined,
		ahead: 0,
		behind: 0,
		conflicted: 0,
		untracked: 0,
		stashed: 0,
		modified: 0,
		staged: 0,
		renamed: 0,
		deleted: 0,
		typechanged: 0,
		gitStateLabel: undefined,
		commit: undefined,
		metrics: undefined,
		gitUnavailable: undefined,
	};
}

type PorcelainBranchMeta = {
	oid: string | null;
	sawBranchHead: boolean;
	detached: boolean;
};

function parsePorcelainHeader(
	line: string,
	status: GitStatusSummary,
	meta: PorcelainBranchMeta,
): void {
	if (line.startsWith("# branch.oid ")) {
		const value = line.slice("# branch.oid ".length).trim();
		if (value && value !== "(initial)") meta.oid = value;
		return;
	}
	if (line.startsWith("# branch.head ")) {
		meta.sawBranchHead = true;
		const branch = line.slice("# branch.head ".length).trim();
		if (branch === "(detached)") {
			meta.detached = true;
			status.branch = undefined;
		} else if (branch) {
			status.branch = branch;
		}
		return;
	}
	if (line.startsWith("# branch.ab ")) {
		const match = line.match(/\+(\d+)\s+-(\d+)/);
		if (match) {
			status.ahead = Number(match[1]);
			status.behind = Number(match[2]);
		}
		return;
	}
	if (line.startsWith("# stash ")) {
		const count = Number(line.slice("# stash ".length).trim());
		if (Number.isInteger(count) && count >= 0) status.stashed = count;
	}
}

function applyPorcelainXY(status: GitStatusSummary, x: string, y: string): void {
	switch (x) {
		case "R":
			status.renamed += 1;
			break;
		case "D":
			status.deleted += 1;
			break;
		case "T":
			status.typechanged += 1;
			break;
		case ".":
		case " ":
			break;
		default:
			status.staged += 1;
			break;
	}
	if (y === "M") status.modified += 1;
	else if (y === "D") status.deleted += 1;
	else if (y === "T") status.typechanged += 1;
}

function parsePorcelainEntryAt(
	text: string,
	start: number,
	end: number,
	status: GitStatusSummary,
): void {
	if (end - start < 2 || text.charCodeAt(start + 1) !== 32 /* ' ' */) return;
	const tag = text.charCodeAt(start);
	if (tag === 63 /* '?' */) {
		status.untracked += 1;
		return;
	}
	if (tag === 117 /* 'u' */) {
		status.conflicted += 1;
		return;
	}
	if (tag === 49 /* '1' */ || tag === 50 /* '2' */) {
		const x = start + 2 < end ? text[start + 2]! : ".";
		const y = start + 3 < end ? text[start + 3]! : ".";
		applyPorcelainXY(status, x, y);
	}
}

/**
 * Parse `git status --porcelain=2 --branch [--show-stash]` output. The
 * `# stash <n>` header (git ≥ 2.35) sets `stashed`; `stashCount` is used when
 * the header is absent (older git, counted separately).
 */
export function parseGitStatusPorcelain(stdoutText: string, stashCount = 0): GitStatusSummary {
	const status = emptyGitStatus();
	status.stashed = stashCount;
	const meta: PorcelainBranchMeta = { oid: null, sawBranchHead: false, detached: false };

	const len = stdoutText.length;
	let start = 0;
	while (start < len) {
		const nl = stdoutText.indexOf("\n", start);
		const rawEnd = nl === -1 ? len : nl;
		const end =
			rawEnd > start && stdoutText.charCodeAt(rawEnd - 1) === 13 /* '\r' */ ? rawEnd - 1 : rawEnd;
		if (end > start) {
			if (stdoutText.charCodeAt(start) === 35 /* '#' */) {
				parsePorcelainHeader(stdoutText.slice(start, end), status, meta);
			} else {
				parsePorcelainEntryAt(stdoutText, start, end, status);
			}
		}
		if (nl === -1) break;
		start = nl + 1;
	}

	// Only populate commit info when we actually saw branch headers.
	if (meta.sawBranchHead) {
		status.commit = { oid: meta.oid, detached: meta.detached, tag: null };
	}

	return status;
}

/**
 * Parse `git diff --numstat` output into aggregate added/deleted counts.
 * Binary rows (`-`) and malformed lines are skipped.
 */
export function parseGitNumstat(stdoutText: string): GitMetricsInfo {
	let added = 0;
	let deleted = 0;
	for (const line of stdoutText.split(/\r?\n/)) {
		if (!line) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const a = parts[0];
		const d = parts[1];
		if (a === "-" || d === "-") continue;
		const na = Number(a);
		const nd = Number(d);
		if (!Number.isFinite(na) || !Number.isFinite(nd) || na < 0 || nd < 0) continue;
		added += na;
		deleted += nd;
	}
	return { added, deleted };
}

function isAbortError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const err = error as { name?: unknown; code?: unknown };
	return err.name === "AbortError" || err.code === "ABORT_ERR";
}

function createAbortError(signal?: AbortSignal): Error {
	if (signal?.reason instanceof Error) return signal.reason;
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	(error as Error & { code?: string }).code = "ABORT_ERR";
	return error;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

async function readOptionalText(
	path: string | undefined,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!path || signal?.aborted) return undefined;
	try {
		const fileStat = await stat(path);
		if (!fileStat.isFile() || fileStat.size > MAX_STATE_FILE_BYTES) return undefined;
		return (await readFile(path, { encoding: "utf8", signal })).trim();
	} catch {
		return undefined;
	}
}

async function readRebaseLabel(
	gitDir: string,
	isMerge: boolean,
	signal?: AbortSignal,
): Promise<string> {
	const rebaseDir = join(gitDir, isMerge ? "rebase-merge" : "rebase-apply");
	const [msgnum, end] = await Promise.all([
		readOptionalText(join(rebaseDir, isMerge ? "msgnum" : "next"), signal),
		readOptionalText(join(rebaseDir, isMerge ? "end" : "last"), signal),
	]);
	return msgnum && end && /^\d+$/.test(msgnum) && /^\d+$/.test(end)
		? `REBASING ${msgnum}/${end}`
		: "REBASING";
}

/** Operation state from the (per-worktree) git dir using non-blocking `fs/promises` checks. */
async function readGitOperationState(
	gitDir: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (signal?.aborted) return undefined;
	const [rebaseMerge, rebaseApply, mergeHead, cherryPickHead, revertHead, bisectLog] =
		await Promise.all([
			pathExists(join(gitDir, "rebase-merge")),
			pathExists(join(gitDir, "rebase-apply")),
			pathExists(join(gitDir, "MERGE_HEAD")),
			pathExists(join(gitDir, "CHERRY_PICK_HEAD")),
			pathExists(join(gitDir, "REVERT_HEAD")),
			pathExists(join(gitDir, "BISECT_LOG")),
		]);
	if (signal?.aborted) return undefined;
	if (rebaseMerge || rebaseApply) return readRebaseLabel(gitDir, rebaseMerge, signal);
	if (mergeHead) return "MERGING";
	if (cherryPickHead) return "CHERRY-PICKING";
	if (revertHead) return "REVERTING";
	if (bisectLog) return "BISECTING";
	return undefined;
}

type GitRunError = Error & { code?: unknown; stderr?: unknown };

function runGit(
	cwd: string | undefined,
	args: readonly string[],
	signal?: AbortSignal,
): Promise<string> {
	if (signal?.aborted) return Promise.reject(createAbortError(signal));
	return new Promise((resolvePromise, reject) => {
		execFile(
			"git",
			[...GIT_BASE_ARGS, ...args],
			{
				...(cwd !== undefined ? { cwd } : {}),
				timeout: GIT_COMMAND_TIMEOUT_MS,
				maxBuffer: GIT_MAX_BUFFER,
				windowsHide: true,
				signal,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
			},
			(error, stdout, stderr) => {
				if (error) {
					(error as GitRunError).stderr = stderr;
					reject(error);
					return;
				}
				resolvePromise(String(stdout));
			},
		);
	});
}

function isNotARepoError(error: unknown): boolean {
	const err = error as GitRunError | undefined;
	// Missing git binary: nothing to show, same as outside a repository.
	if (err?.code === "ENOENT") return true;
	const message = `${err?.message ?? String(error)}\n${String(err?.stderr ?? "")}`;
	return /not a git repository|outside repository|not a git repo|must be run in a work tree/i.test(
		message,
	);
}

/**
 * Cheap lexical hint for whether `cwd` is inside a git work tree: a `.git`
 * entry in it or an ancestor, or `GIT_DIR` set. Never resolves symlinks and
 * never decides the result, only whether probes may start alongside `rev-parse`.
 */
async function looksLikeGitWorkTree(cwd: string, signal?: AbortSignal): Promise<boolean> {
	if (process.env.GIT_DIR) return true;
	let dir = resolve(cwd);
	for (let depth = 0; depth < MAX_WORKTREE_WALK_DEPTH; depth++) {
		if (signal?.aborted) return false;
		if (await pathExists(join(dir, ".git"))) return true;
		const parent = dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
	return false;
}

let cachedShowStashSupport: boolean | undefined;
let showStashInFlight: Promise<boolean> | undefined;

/**
 * `--show-stash` emits `# stash N` in porcelain v2 from git 2.35 on.
 * Caches only successful version parses so transient failures retry on the next refresh.
 */
async function supportsShowStash(signal?: AbortSignal): Promise<boolean> {
	if (cachedShowStashSupport !== undefined) return cachedShowStashSupport;
	if (signal?.aborted) throw createAbortError(signal);
	if (showStashInFlight) {
		try {
			return await showStashInFlight;
		} catch (error) {
			// If an earlier caller's probe was aborted while ours is still active, retry below.
			if (signal?.aborted || !isAbortError(error)) throw error;
		}
	}

	const probe = runGit(undefined, ["--version"], signal)
		.then((out) => {
			const match = out.match(/(\d+)\.(\d+)/);
			if (!match) return false;
			const major = Number(match[1]);
			const minor = Number(match[2]);
			const supported = major > 2 || (major === 2 && minor >= 35);
			cachedShowStashSupport = supported;
			return supported;
		})
		.catch((error) => {
			if (signal?.aborted || isAbortError(error)) throw error;
			// Transient failure/timeout: fall back to `git stash list` this refresh, retry next time.
			return false;
		})
		.finally(() => {
			if (showStashInFlight === probe) showStashInFlight = undefined;
		});

	showStashInFlight = probe;
	return probe;
}

/**
 * Probes Zentui may run. All default to `false`, so callers spawn only what a
 * visible segment needs.
 */
export type ReadGitStatusOptions = {
	/** `git status --porcelain=2 --branch` (counts, ahead/behind, oid). */
	readStatus?: boolean;
	/** REBASING/MERGING/… label via one `rev-parse --is-inside-work-tree --git-dir` + file checks. */
	readState?: boolean;
	/** `git describe --tags --exact-match HEAD` for the git_commit segment. */
	readExactTag?: boolean;
	/** `git diff HEAD --numstat` for the git_metrics segment (staged + unstaged). */
	readMetrics?: boolean;
	/** Add `--ignore-submodules=all` to the metrics diff. */
	ignoreSubmodules?: boolean;
	/** Optional cancellation signal for superseding/teardown refreshes. */
	signal?: AbortSignal;
};

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

type StartedGitProbes = {
	status: Promise<Settled<GitStatusSummary>> | undefined;
	tag: Promise<string | null>;
	metrics: Promise<GitMetricsInfo | null | undefined>;
};

async function runStatusProbe(cwd: string, signal?: AbortSignal): Promise<GitStatusSummary> {
	const showStash = await supportsShowStash(signal);
	const args = ["status", "--porcelain=2", "--branch"];
	if (showStash) args.push("--show-stash");
	const [statusOut, stashOut] = await Promise.all([
		runGit(cwd, args, signal),
		showStash
			? Promise.resolve("")
			: runGit(cwd, ["stash", "list"], signal).catch((error) => {
					if (signal?.aborted || isAbortError(error)) throw error;
					return "";
				}),
	]);
	const stashCount = stashOut.split(/\r?\n/).filter((line) => line.trim()).length;
	return parseGitStatusPorcelain(statusOut, stashCount);
}

function startGitProbes(
	cwd: string,
	options: ReadGitStatusOptions,
	signal?: AbortSignal,
): StartedGitProbes {
	const numstatArgs = options.ignoreSubmodules
		? ["diff", "HEAD", "--numstat", "--ignore-submodules=all"]
		: ["diff", "HEAD", "--numstat"];
	return {
		// Settle eagerly so a failure that lands while we await rev-parse is never "unhandled".
		status: options.readStatus
			? runStatusProbe(cwd, signal).then(
					(value): Settled<GitStatusSummary> => ({ ok: true, value }),
					(error: unknown): Settled<GitStatusSummary> => ({ ok: false, error }),
				)
			: undefined,
		tag: options.readExactTag
			? runGit(cwd, ["describe", "--tags", "--exact-match", "HEAD"], signal).then(
					(out) => out.trim() || null,
					() => null,
				)
			: Promise.resolve(null),
		metrics: options.readMetrics
			? runGit(cwd, numstatArgs, signal).then(parseGitNumstat, () => null)
			: Promise.resolve(undefined),
	};
}

function classifyGitFailure(error: unknown, signal?: AbortSignal): GitReadResult {
	if (signal?.aborted || isAbortError(error)) return { kind: "aborted" };
	return isNotARepoError(error) ? { kind: "not_a_repo" } : { kind: "error" };
}

function parseRevParseOutput(
	raw: string,
): { kind: "work_tree"; gitDir: string } | { kind: "not_a_repo" } | { kind: "error" } {
	const lines = raw.split(/\r?\n/);
	const inside = lines[0]?.trim();
	if (inside === "false") return { kind: "not_a_repo" };
	const gitDir = lines[1]?.trim();
	if (inside !== "true" || !gitDir) return { kind: "error" };
	return { kind: "work_tree", gitDir };
}

function resolveGitDirFromSettled(
	cwd: string,
	settled: Settled<string>,
	signal?: AbortSignal,
): { ok: true; gitDir: string } | { ok: false; failure: GitReadResult } {
	if (!settled.ok) return { ok: false, failure: classifyGitFailure(settled.error, signal) };
	const parsed = parseRevParseOutput(settled.value);
	if (parsed.kind !== "work_tree") return { ok: false, failure: { kind: parsed.kind } };
	return { ok: true, gitDir: isAbsolute(parsed.gitDir) ? parsed.gitDir : resolve(cwd, parsed.gitDir) };
}

async function finalizeGitStatus(
	status: GitStatusSummary,
	gitDir: string,
	tagPromise: Promise<string | null>,
	metricsPromise: Promise<GitMetricsInfo | null | undefined>,
	options: ReadGitStatusOptions,
	signal?: AbortSignal,
): Promise<GitReadResult> {
	const [tag, metrics] = await Promise.all([tagPromise, metricsPromise]);
	if (signal?.aborted) return { kind: "aborted" };
	if (status.commit) status.commit = { ...status.commit, tag };
	if (options.readMetrics) status.metrics = metrics ?? null;
	if (options.readState) {
		status.gitStateLabel = await readGitOperationState(gitDir, signal);
		if (signal?.aborted) return { kind: "aborted" };
	}
	return { kind: "ok", status };
}

export async function readGitStatus(
	cwd: string,
	options: ReadGitStatusOptions = {},
): Promise<GitReadResult> {
	const signal = options.signal;
	if (signal?.aborted) return { kind: "aborted" };

	// rev-parse is the "is this a repo" check. Attach settlement eagerly BEFORE awaiting
	// async `looksLikeGitWorkTree` so an early rejection can never become unhandled.
	const gitDirPromise: Promise<Settled<string>> = runGit(
		cwd,
		["rev-parse", "--is-inside-work-tree", "--git-dir"],
		signal,
	).then(
		(value): Settled<string> => ({ ok: true, value }),
		(error: unknown): Settled<string> => ({ ok: false, error }),
	);
	const likelyWorkTree = await looksLikeGitWorkTree(cwd, signal);
	if (signal?.aborted) {
		await gitDirPromise;
		return { kind: "aborted" };
	}
	let probes = likelyWorkTree ? startGitProbes(cwd, options, signal) : undefined;

	const gitDirResolved = resolveGitDirFromSettled(cwd, await gitDirPromise, signal);
	if (!gitDirResolved.ok) {
		if (probes) await Promise.allSettled([probes.status, probes.tag, probes.metrics]);
		return gitDirResolved.failure;
	}
	probes ??= startGitProbes(cwd, options, signal);
	const { status: statusPromise, tag: tagPromise, metrics: metricsPromise } = probes;

	let status = emptyGitStatus();
	if (statusPromise) {
		const settled = await statusPromise;
		if (!settled.ok) {
			await Promise.allSettled([tagPromise, metricsPromise]);
			return classifyGitFailure(settled.error, signal);
		}
		status = settled.value;
	}

	return finalizeGitStatus(
		status,
		gitDirResolved.gitDir,
		tagPromise,
		metricsPromise,
		options,
		signal,
	);
}
