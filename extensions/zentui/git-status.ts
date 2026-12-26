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

function parsePorcelainHeader(line: string, status: GitStatusSummary, meta: PorcelainBranchMeta): void {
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
	// With git add -N, new files and renames appear in the worktree column.
	if (y === "M" || y === "A") status.modified += 1;
	else if (y === "R") status.renamed += 1;
	else if (y === "D") status.deleted += 1;
	else if (y === "T") status.typechanged += 1;
}

function parsePorcelainEntryAt(text: string, start: number, end: number, status: GitStatusSummary): void {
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
		const end = rawEnd > start && stdoutText.charCodeAt(rawEnd - 1) === 13 /* '\r' */ ? rawEnd - 1 : rawEnd;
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
		if (!/^\d+$/.test(a!) || !/^\d+$/.test(d!)) continue;
		const na = Number(a);
		const nd = Number(d);
		if (!Number.isSafeInteger(na) || !Number.isSafeInteger(nd)) continue;
		added += na;
		deleted += nd;
	}
	return { added, deleted };
}
