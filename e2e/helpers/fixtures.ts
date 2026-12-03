// Black-box E2E fixture builders: tracked temp sandboxes, real local git repos,
// project manifests, PATH shims, public config helpers, and cold-start subprocess runners.

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HELPERS_DIR, "../..");

export const ZENTUI_CONFIG_NAME = "sakura-cyberdeck-zentui.json";
export const MATRIX_CONFIG_NAME = "sakura-cyberdeck-matrix.json";

export const CLEAR_TERMINAL_ENV: Readonly<Record<string, undefined>> = Object.freeze({
	NO_COLOR: undefined,
	FORCE_COLOR: undefined,
	PI_TRUE_COLOR: undefined,
	COLORTERM: undefined,
	TERM: undefined,
	TMUX: undefined,
	STY: undefined,
	TERM_PROGRAM: undefined,
	TERM_PROGRAM_VERSION: undefined,
	KITTY_WINDOW_ID: undefined,
	GHOSTTY_RESOURCES_DIR: undefined,
	WT_SESSION: undefined,
	ALACRITTY_WINDOW_ID: undefined,
	ALACRITTY_SOCKET: undefined,
	WEZTERM_PANE: undefined,
	WEZTERM_EXECUTABLE: undefined,
	ITERM_SESSION_ID: undefined,
	VTE_VERSION: undefined,
	KONSOLE_VERSION: undefined,
	DOMTERM: undefined,
	COLORFGBG: undefined,
	VSCODE_PID: undefined,
	ZED_TERM: undefined,
	WARP_SESSION_ID: undefined,
	WARP_TERMINAL_SESSION_UUID: undefined,
	ORCA_IMAGE_PROTOCOL: undefined,
	TERMINAL_EMULATOR: undefined,
});

const activeSandboxes = new Set<string>();
let exitSweepRegistered = false;

function restoreWritableRecursive(targetPath: string): void {
	let st;
	try {
		st = lstatSync(targetPath);
	} catch {
		return;
	}
	if (st.isSymbolicLink()) return;
	if (st.isDirectory()) {
		try {
			chmodSync(targetPath, 0o700);
		} catch {
			// Ignore best-effort permission reset during cleanup.
		}
		let entries: string[] = [];
		try {
			entries = readdirSync(targetPath);
		} catch {
			return;
		}
		for (const entry of entries) {
			restoreWritableRecursive(join(targetPath, entry));
		}
	} else {
		try {
			chmodSync(targetPath, 0o600);
		} catch {
			// Ignore best-effort permission reset during cleanup.
		}
	}
}

function removeSandboxDir(dir: string): void {
	if (!existsSync(dir)) return;
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		restoreWritableRecursive(dir);
		rmSync(dir, { recursive: true, force: true });
	}
}

function ensureExitSweep(): void {
	if (exitSweepRegistered) return;
	exitSweepRegistered = true;
	process.on("exit", () => {
		cleanupAllSandboxes();
	});
}

export interface TempSandbox {
	readonly dir: string;
	path(...parts: string[]): string;
	writeFile(relPath: string, content: string | Uint8Array, mode?: number): string;
	mkdir(relPath: string): string;
	readFile(relPath: string): string;
	exists(relPath: string): boolean;
	cleanup(): void;
}

export function createTempSandbox(prefix = "sakura-e2e-"): TempSandbox {
	ensureExitSweep();
	const dir = mkdtempSync(join(tmpdir(), prefix));
	activeSandboxes.add(dir);
	let cleaned = false;

	const resolveInside = (...parts: string[]): string => resolve(dir, ...parts);

	return {
		dir,
		path: resolveInside,
		writeFile(relPath: string, content: string | Uint8Array, mode?: number): string {
			const full = resolveInside(relPath);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
			if (mode !== undefined) {
				chmodSync(full, mode);
			}
			return full;
		},
		mkdir(relPath: string): string {
			const full = resolveInside(relPath);
			mkdirSync(full, { recursive: true });
			return full;
		},
		readFile(relPath: string): string {
			return readFileSync(resolveInside(relPath), "utf8");
		},
		exists(relPath: string): boolean {
			return existsSync(resolveInside(relPath));
		},
		cleanup(): void {
			if (cleaned) return;
			cleaned = true;
			try {
				removeSandboxDir(dir);
			} finally {
				activeSandboxes.delete(dir);
			}
		},
	};
}

export function getActiveSandboxCount(): number {
	return activeSandboxes.size;
}

export function cleanupAllSandboxes(): void {
	for (const dir of [...activeSandboxes]) {
		try {
			removeSandboxDir(dir);
		} finally {
			activeSandboxes.delete(dir);
		}
	}
}

export type GitOperationState =
	| "merge"
	| "rebase-merge"
	| "rebase-apply"
	| "cherry-pick"
	| "revert"
	| "bisect";

export interface GitRepoOptions {
	dir?: string;
	branch?: string;
	bare?: boolean;
	initialCommit?: boolean;
	initialFiles?: Record<string, string>;
	tag?: string;
	detached?: boolean;
	modified?: Record<string, string>;
	staged?: Record<string, string>;
	untracked?: Record<string, string>;
	deleted?: readonly string[];
	renamed?: ReadonlyArray<readonly [string, string]>;
	stash?: boolean;
	conflict?: boolean;
	ahead?: number;
	behind?: number;
	operationState?: GitOperationState;
	rebaseStep?: { current: number; total: number };
	subdir?: string;
	symlinkName?: string;
}

export interface GitRepoResult {
	dir: string;
	cwd: string;
	branch: string;
	headOid?: string;
	remoteDir?: string;
	symlinkPath?: string;
}

function runGit(
	cwd: string,
	args: readonly string[],
	opts?: { allowFailure?: boolean },
): { status: number; stdout: string; stderr: string } {
	const fullArgs = [
		"-c",
		"user.name=Sakura E2E",
		"-c",
		"user.email=e2e@sakura.test",
		"-c",
		"commit.gpgsign=false",
		...args,
	];
	const res = spawnSync("git", fullArgs, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			LC_ALL: "C",
		},
	});
	if (res.error) {
		throw res.error;
	}
	const status = res.status ?? 1;
	if (status !== 0 && !opts?.allowFailure) {
		throw new Error(`git ${args.join(" ")} failed (exit ${status}) in ${cwd}:\n${res.stderr || res.stdout}`);
	}
	return { status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function pickUniqueSubdir(sandbox: TempSandbox, preferred: string): string {
	if (!sandbox.exists(preferred)) return preferred;
	for (let i = 2; i < 1000; i += 1) {
		const candidate = `${preferred}-${i}`;
		if (!sandbox.exists(candidate)) return candidate;
	}
	throw new Error(`Unable to allocate unique directory under ${sandbox.dir}`);
}

export function createGitRepo(sandbox: TempSandbox, options: GitRepoOptions = {}): GitRepoResult {
	const branch = options.branch ?? "main";
	const rawRelDir = options.dir ?? pickUniqueSubdir(sandbox, options.bare ? "bare-repo.git" : "repo");
	const relDir = rawRelDir.replace(/[\\/]+$/, "") || rawRelDir;
	const repoDir = sandbox.mkdir(relDir);

	if (options.bare) {
		runGit(repoDir, ["init", "--bare", "-b", branch]);
		let headOid: string | undefined;
		if (options.initialCommit === true) {
			const seedRel = pickUniqueSubdir(sandbox, `${relDir}-seed`);
			const seedDir = sandbox.mkdir(seedRel);
			try {
				runGit(seedDir, ["init", "-b", branch]);
				writeFileSync(join(seedDir, "README.md"), "# bare seed\n");
				runGit(seedDir, ["add", "README.md"]);
				runGit(seedDir, ["commit", "-m", "initial commit"]);
				headOid = runGit(seedDir, ["rev-parse", "HEAD"]).stdout.trim();
				runGit(seedDir, ["remote", "add", "origin", repoDir]);
				runGit(seedDir, ["push", "origin", branch]);
			} finally {
				rmSync(seedDir, { recursive: true, force: true });
			}
		}
		let symlinkPath: string | undefined;
		if (options.symlinkName) {
			symlinkPath = sandbox.path(options.symlinkName);
			mkdirSync(dirname(symlinkPath), { recursive: true });
			symlinkSync(repoDir, symlinkPath);
		}
		return { dir: repoDir, cwd: repoDir, branch, headOid, symlinkPath };
	}

	runGit(repoDir, ["init", "-b", branch]);

	const wantsInitialCommit =
		options.initialCommit !== false ||
		Boolean(
			options.tag ||
				options.detached ||
				options.modified ||
				options.deleted?.length ||
				options.renamed?.length ||
				options.stash ||
				options.conflict ||
				options.ahead ||
				options.behind ||
				options.operationState,
		);

	let headOid: string | undefined;
	if (wantsInitialCommit) {
		const seedFiles: Record<string, string> = {
			"README.md": "# fixture repo\nline 2\nline 3\n",
			...(options.initialFiles ?? {}),
		};
		for (const file of Object.keys(options.modified ?? {})) {
			if (!(file in seedFiles)) {
				seedFiles[file] = `original content of ${file}\nline 2\n`;
			}
		}
		for (const file of options.deleted ?? []) {
			if (!(file in seedFiles)) {
				seedFiles[file] = `to be deleted: ${file}\n`;
			}
		}
		for (const [from] of options.renamed ?? []) {
			if (!(from in seedFiles)) {
				seedFiles[from] = `to be renamed: ${from}\n`;
			}
		}
		if (options.conflict && !("conflict.txt" in seedFiles)) {
			seedFiles["conflict.txt"] = "base line\n";
		}

		for (const [rel, content] of Object.entries(seedFiles)) {
			const full = join(repoDir, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
		runGit(repoDir, ["add", "-A"]);
		runGit(repoDir, ["commit", "-m", "initial commit"]);
		headOid = runGit(repoDir, ["rev-parse", "HEAD"]).stdout.trim();
	}

	const conflictBranch = "e2e-conflict-side";
	if (options.conflict && headOid) {
		// Create diverging conflict commits BEFORE setting up remote/ahead/behind/tag/detached
		// so exact ahead/behind counts and exact HEAD tag matching are preserved.
		runGit(repoDir, ["checkout", "-b", conflictBranch]);
		writeFileSync(join(repoDir, "conflict.txt"), "side branch line\n");
		runGit(repoDir, ["add", "conflict.txt"]);
		runGit(repoDir, ["commit", "-m", "side branch change"]);

		runGit(repoDir, ["checkout", branch]);
		writeFileSync(join(repoDir, "conflict.txt"), "main branch line\n");
		runGit(repoDir, ["add", "conflict.txt"]);
		runGit(repoDir, ["commit", "-m", "main branch change"]);
		headOid = runGit(repoDir, ["rev-parse", "HEAD"]).stdout.trim();
	}

	let remoteDir: string | undefined;
	const ahead = options.ahead ?? 0;
	const behind = options.behind ?? 0;
	if (ahead > 0 || behind > 0) {
		const remoteRel = pickUniqueSubdir(sandbox, `${relDir}-remote.git`);
		remoteDir = sandbox.mkdir(remoteRel);
		runGit(remoteDir, ["init", "--bare", "-b", branch]);
		runGit(repoDir, ["remote", "add", "origin", remoteDir]);
		runGit(repoDir, ["push", "-u", "origin", branch]);

		if (behind > 0) {
			const peerRel = pickUniqueSubdir(sandbox, `${relDir}-peer`);
			const peerDir = sandbox.path(peerRel);
			runGit(sandbox.dir, ["clone", remoteDir, peerDir]);
			runGit(peerDir, ["checkout", branch]);
			for (let i = 1; i <= behind; i += 1) {
				writeFileSync(join(peerDir, `remote-${i}.txt`), `remote commit ${i}\n`);
				runGit(peerDir, ["add", `remote-${i}.txt`]);
				runGit(peerDir, ["commit", "-m", `remote commit ${i}`]);
			}
			runGit(peerDir, ["push", "origin", branch]);
			rmSync(peerDir, { recursive: true, force: true });
			runGit(repoDir, ["fetch", "origin"]);
		}

		if (ahead > 0) {
			for (let i = 1; i <= ahead; i += 1) {
				writeFileSync(join(repoDir, `local-${i}.txt`), `local commit ${i}\n`);
				runGit(repoDir, ["add", `local-${i}.txt`]);
				runGit(repoDir, ["commit", "-m", `local commit ${i}`]);
			}
			headOid = runGit(repoDir, ["rev-parse", "HEAD"]).stdout.trim();
		}
	}

	if (options.tag && headOid) {
		runGit(repoDir, ["tag", options.tag]);
	}

	if (options.detached && headOid) {
		runGit(repoDir, ["checkout", "--detach", "HEAD"]);
	}

	if (options.stash && headOid) {
		const stashFile = join(repoDir, "README.md");
		const prev = readFileSync(stashFile, "utf8");
		writeFileSync(stashFile, `${prev}stashed change\n`);
		runGit(repoDir, ["stash", "push", "-m", "e2e-stash"]);
	}

	if (options.conflict && headOid) {
		const mergeRes = runGit(repoDir, ["merge", conflictBranch], { allowFailure: true });
		if (mergeRes.status === 0) {
			throw new Error("Expected merge conflict fixture to exit non-zero");
		}
	}

	for (const [rel, content] of Object.entries(options.modified ?? {})) {
		const full = join(repoDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}

	for (const [rel, content] of Object.entries(options.staged ?? {})) {
		const full = join(repoDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
		runGit(repoDir, ["add", rel]);
	}

	for (const [rel, content] of Object.entries(options.untracked ?? {})) {
		const full = join(repoDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}

	for (const rel of options.deleted ?? []) {
		const full = join(repoDir, rel);
		if (existsSync(full)) {
			unlinkSync(full);
		}
	}

	for (const [from, to] of options.renamed ?? []) {
		const targetFull = join(repoDir, to);
		mkdirSync(dirname(targetFull), { recursive: true });
		runGit(repoDir, ["mv", from, to]);
	}

	if (options.operationState) {
		const gitDir = join(repoDir, ".git");
		const oid = headOid ?? "1234567890abcdef1234567890abcdef12345678";
		const stepCur = options.rebaseStep?.current ?? 2;
		const stepTotal = options.rebaseStep?.total ?? 5;
		switch (options.operationState) {
			case "merge":
				writeFileSync(join(gitDir, "MERGE_HEAD"), `${oid}\n`);
				break;
			case "rebase-merge": {
				const dir = join(gitDir, "rebase-merge");
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "msgnum"), `${stepCur}\n`);
				writeFileSync(join(dir, "end"), `${stepTotal}\n`);
				break;
			}
			case "rebase-apply": {
				const dir = join(gitDir, "rebase-apply");
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "next"), `${stepCur}\n`);
				writeFileSync(join(dir, "last"), `${stepTotal}\n`);
				break;
			}
			case "cherry-pick":
				writeFileSync(join(gitDir, "CHERRY_PICK_HEAD"), `${oid}\n`);
				break;
			case "revert":
				writeFileSync(join(gitDir, "REVERT_HEAD"), `${oid}\n`);
				break;
			case "bisect":
				writeFileSync(join(gitDir, "BISECT_LOG"), `# bad: [${oid}]\n`);
				break;
		}
	}

	let cwd = repoDir;
	if (options.subdir) {
		cwd = join(repoDir, options.subdir);
		mkdirSync(cwd, { recursive: true });
	}

	let symlinkPath: string | undefined;
	if (options.symlinkName) {
		symlinkPath = sandbox.path(options.symlinkName);
		mkdirSync(dirname(symlinkPath), { recursive: true });
		symlinkSync(cwd, symlinkPath);
	}

	return {
		dir: repoDir,
		cwd,
		branch,
		headOid,
		remoteDir,
		symlinkPath,
	};
}

export interface ProjectDirSpec {
	dir?: string;
	files?: Record<string, string>;
	packageJson?: Record<string, unknown> | string;
	cargoToml?: string | { name?: string; version?: string; workspaceVersion?: string };
	pyprojectToml?: string | { name?: string; version?: string; poetry?: boolean };
	composerJson?: Record<string, unknown> | string;
	goMod?: string;
	denoJson?: Record<string, unknown> | string;
	bunLock?: boolean;
	pinFiles?: Record<string, string>;
	oversizedFile?: { name: string; sizeBytes?: number };
}

export interface ProjectDirResult {
	readonly dir: string;
	path(...parts: string[]): string;
}

export function createProjectDir(sandbox: TempSandbox, spec: ProjectDirSpec = {}): ProjectDirResult {
	const relDir = spec.dir ?? pickUniqueSubdir(sandbox, "project");
	const dir = sandbox.mkdir(relDir);

	const writeRel = (rel: string, content: string): void => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	};

	if (spec.packageJson !== undefined) {
		const body =
			typeof spec.packageJson === "string"
				? spec.packageJson
				: `${JSON.stringify(spec.packageJson, null, 2)}\n`;
		writeRel("package.json", body);
	}

	if (spec.cargoToml !== undefined) {
		if (typeof spec.cargoToml === "string") {
			writeRel("Cargo.toml", spec.cargoToml);
		} else if (spec.cargoToml.workspaceVersion) {
			const name = spec.cargoToml.name ?? "sample-crate";
			writeRel(
				"Cargo.toml",
				[
					"[workspace]",
					'members = ["."]',
					"",
					"[workspace.package]",
					`version = "${spec.cargoToml.workspaceVersion}"`,
					"",
					"[package]",
					`name = "${name}"`,
					"version.workspace = true",
					"",
				].join("\n"),
			);
		} else {
			const name = spec.cargoToml.name ?? "sample-crate";
			const version = spec.cargoToml.version ?? "0.1.0";
			writeRel("Cargo.toml", `[package]\nname = "${name}"\nversion = "${version}"\n`);
		}
	}

	if (spec.pyprojectToml !== undefined) {
		if (typeof spec.pyprojectToml === "string") {
			writeRel("pyproject.toml", spec.pyprojectToml);
		} else {
			const name = spec.pyprojectToml.name ?? "sample-py";
			const version = spec.pyprojectToml.version ?? "0.1.0";
			const body = spec.pyprojectToml.poetry
				? `[tool.poetry]\nname = "${name}"\nversion = "${version}"\n`
				: `[project]\nname = "${name}"\nversion = "${version}"\n`;
			writeRel("pyproject.toml", body);
		}
	}

	if (spec.composerJson !== undefined) {
		const body =
			typeof spec.composerJson === "string"
				? spec.composerJson
				: `${JSON.stringify(spec.composerJson, null, 2)}\n`;
		writeRel("composer.json", body);
	}

	if (spec.goMod !== undefined) {
		writeRel("go.mod", spec.goMod);
	}

	if (spec.denoJson !== undefined) {
		const body =
			typeof spec.denoJson === "string" ? spec.denoJson : `${JSON.stringify(spec.denoJson, null, 2)}\n`;
		writeRel("deno.json", body);
	}

	if (spec.bunLock) {
		writeRel("bun.lock", "{\n  \"lockfileVersion\": 0\n}\n");
	}

	for (const [name, content] of Object.entries(spec.pinFiles ?? {})) {
		writeRel(name, content);
	}

	for (const [name, content] of Object.entries(spec.files ?? {})) {
		writeRel(name, content);
	}

	if (spec.oversizedFile) {
		const sizeBytes = spec.oversizedFile.sizeBytes ?? 1_200_000;
		const payload = `${" ".repeat(Math.max(0, sizeBytes - 20))}{"version":"9.9.9"}\n`;
		writeRel(spec.oversizedFile.name, payload);
	}

	return {
		dir,
		path: (...parts: string[]) => resolve(dir, ...parts),
	};
}

export interface ToolShimBin {
	readonly binDir: string;
	pathWith(basePath?: string): string;
	env(extra?: Record<string, string | undefined>): Record<string, string | undefined>;
}

export function createToolShimBin(
	sandbox: TempSandbox,
	scripts: Record<string, string>,
	opts?: { dir?: string },
): ToolShimBin {
	const relDir = opts?.dir ?? pickUniqueSubdir(sandbox, "bin");
	const binDir = sandbox.mkdir(relDir);

	for (const [name, rawScript] of Object.entries(scripts)) {
		const body = rawScript.startsWith("#!") ? rawScript : `#!/bin/sh\n${rawScript}\n`;
		const scriptPath = join(binDir, name);
		writeFileSync(scriptPath, body, { mode: 0o755 });
		chmodSync(scriptPath, 0o755);
	}

	const pathWith = (basePath?: string): string => {
		const suffix = basePath ?? process.env.PATH ?? "";
		return suffix ? `${binDir}:${suffix}` : binDir;
	};

	return {
		binDir,
		pathWith,
		env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
			return {
				...extra,
				PATH: pathWith(typeof extra.PATH === "string" ? extra.PATH : undefined),
			};
		},
	};
}

export function writeZentuiConfig(agentDir: string, data: Record<string, unknown>): string {
	const target = join(agentDir, ZENTUI_CONFIG_NAME);
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	return target;
}

export function readZentuiConfig(agentDir: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(agentDir, ZENTUI_CONFIG_NAME), "utf8")) as Record<string, unknown>;
}

export function writeMatrixConfig(agentDir: string, data: Record<string, unknown>): string {
	const target = join(agentDir, MATRIX_CONFIG_NAME);
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	return target;
}

export function readMatrixConfig(agentDir: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(agentDir, MATRIX_CONFIG_NAME), "utf8")) as Record<string, unknown>;
}

export function writeRawConfig(agentDir: string, name: string, rawText: string): string {
	const target = join(agentDir, name);
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(target, rawText, "utf8");
	return target;
}

export function writeOversizedConfig(agentDir: string, name: string, sizeBytes = 1_200_000): string {
	const target = join(agentDir, name);
	mkdirSync(agentDir, { recursive: true });
	const prefix = '{"pad":"';
	const suffix = '"}\n';
	const fillerLen = Math.max(0, sizeBytes - prefix.length - suffix.length);
	const body = `${prefix}${"a".repeat(fillerLen)}${suffix}`;
	writeFileSync(target, body, "utf8");
	return target;
}

export function createSymlinkConfig(
	agentDir: string,
	name: string,
	targetDir: string,
	data: Record<string, unknown>,
	mode = 0o600,
): { linkPath: string; targetPath: string } {
	if (resolve(agentDir) === resolve(targetDir)) {
		throw new Error(
			`createSymlinkConfig: agentDir and targetDir must be distinct directories (got ${resolve(agentDir)})`,
		);
	}
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(targetDir, { recursive: true });
	const targetPath = join(targetDir, name);
	writeFileSync(targetPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	chmodSync(targetPath, mode);
	const linkPath = join(agentDir, name);
	rmSync(linkPath, { force: true });
	symlinkSync(targetPath, linkPath);
	return { linkPath, targetPath };
}

export interface SubprocessResult {
	status: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	error?: Error;
}

function buildSubprocessEnv(overrides?: Record<string, string | undefined>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (!overrides) return env;
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) {
			delete env[key];
		} else {
			env[key] = value;
		}
	}
	return env;
}

export function runNodeWithHost(
	code: string,
	opts?: {
		env?: Record<string, string | undefined>;
		cwd?: string;
		timeoutMs?: number;
		input?: string;
	},
): SubprocessResult {
	const registerPath = resolve(REPO_ROOT, "test/register.mjs");
	const res = spawnSync(
		process.execPath,
		["--no-warnings", "--import", registerPath, "--input-type=module", "-e", code],
		{
			cwd: opts?.cwd ?? REPO_ROOT,
			env: buildSubprocessEnv(opts?.env),
			encoding: "utf8",
			timeout: opts?.timeoutMs ?? 15_000,
			input: opts?.input,
		},
	);
	const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
	return {
		status: res.status,
		signal: res.signal,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		timedOut,
		error: res.error,
	};
}

export function runNpmScript(
	script: string,
	opts?: {
		cwd?: string;
		env?: Record<string, string | undefined>;
		timeoutMs?: number;
	},
): SubprocessResult {
	const res = spawnSync("npm", ["run", script], {
		cwd: opts?.cwd ?? REPO_ROOT,
		env: buildSubprocessEnv(opts?.env),
		encoding: "utf8",
		timeout: opts?.timeoutMs ?? 30_000,
	});
	const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
	return {
		status: res.status,
		signal: res.signal,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		timedOut,
		error: res.error,
	};
}

export function runE2eRunner(
	args: readonly string[],
	opts?: {
		cwd?: string;
		env?: Record<string, string | undefined>;
		timeoutMs?: number;
	},
): SubprocessResult {
	const runnerPath = resolve(REPO_ROOT, "e2e/run.mjs");
	const res = spawnSync(process.execPath, [runnerPath, ...args], {
		cwd: opts?.cwd ?? REPO_ROOT,
		env: buildSubprocessEnv(opts?.env),
		encoding: "utf8",
		timeout: opts?.timeoutMs ?? 30_000,
	});
	const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
	return {
		status: res.status,
		signal: res.signal,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		timedOut,
		error: res.error,
	};
}

const COPY_EXCLUDE_NAMES = new Set([
	".dev",
	".git",
	"node_modules",
	"e2e",
]);

export function copyPackageForCheck(sandbox: TempSandbox, opts?: { dir?: string }): string {
	const relDir = opts?.dir ?? pickUniqueSubdir(sandbox, "pkg-copy");
	const destDir = sandbox.mkdir(relDir);
	for (const entry of readdirSync(REPO_ROOT)) {
		if (COPY_EXCLUDE_NAMES.has(entry)) continue;
		cpSync(join(REPO_ROOT, entry), join(destDir, entry), { recursive: true });
	}
	return destDir;
}
