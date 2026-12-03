import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const VERSION_TIMEOUT_MS = 2_000;
/**
 * A failed or timed-out version read (cold mise/asdf/pyenv shim, missing binary)
 * is reused for this long, then retried. Longer than the 5 s refresh throttle so a
 * shim that always hangs cannot stall every agent-time refresh by VERSION_TIMEOUT_MS,
 * short enough that a shim which was merely cold shows the version within a minute.
 */
const VERSION_FAILURE_RETRY_MS = 30_000;

export type RuntimeInfo = {
	name: string;
	symbol: string;
	style: string;
	version?: string;
};

export type RuntimeReadResult =
	| { kind: "ok"; runtime?: RuntimeInfo }
	| { kind: "error" }
	| { kind: "aborted" };

export type ReadRuntimeOptions = {
	signal?: AbortSignal;
};

type RuntimeDef = Omit<RuntimeInfo, "version"> & {
	/** Any of these files in cwd selects the runtime (first matching runtime wins). */
	markers: readonly string[];
	/** One version command, run once with `cwd` set so version managers see local pins. */
	command: string;
	/** Fallback binaries tried only when the primary command fails with ENOENT. */
	fallbackCommands?: readonly string[];
	args: readonly string[];
	pattern: RegExp;
};

/**
 * Version-manager pin files. Their mtimes are part of the cache key so
 * `nvm use` / `pyenv local` / `mise use` / `rustup override` in the project
 * refreshes the displayed version on the next scan.
 */
const VERSION_PIN_FILES = [
	".nvmrc",
	".node-version",
	".python-version",
	".ruby-version",
	".java-version",
	".go-version",
	".tool-versions",
	".mise.toml",
	"mise.toml",
	"rust-toolchain",
	"rust-toolchain.toml",
] as const;

const PYTHON_COMMAND = process.platform === "win32" ? "python" : "python3";

// Order is priority: bun/deno projects also carry package.json.
const RUNTIMES: readonly RuntimeDef[] = [
	{
		name: "bun",
		symbol: "\u{e76f}",
		style: "bold red",
		markers: ["bun.lock", "bun.lockb", "bunfig.toml"],
		command: "bun",
		args: ["--version"],
		pattern: /\bv?(\d+\.\d+\.\d+[^\s]*)/i,
	},
	{
		name: "deno",
		symbol: "\u{e7c0}",
		style: "green bold",
		markers: ["deno.json", "deno.jsonc", "deno.lock"],
		command: "deno",
		args: ["--version"],
		pattern: /deno\s+v?(\d[^\s]*)/i,
	},
	{
		name: "nodejs",
		symbol: "\u{e718}",
		style: "bold green",
		markers: ["package.json", ".nvmrc", ".node-version"],
		command: "node",
		args: ["--version"],
		pattern: /\bv?(\d+\.\d+\.\d+[^\s]*)/i,
	},
	{
		name: "python",
		symbol: "\u{e235}",
		style: "yellow bold",
		markers: [
			"pyproject.toml",
			"requirements.txt",
			".python-version",
			"Pipfile",
			"setup.py",
			"setup.cfg",
		],
		command: PYTHON_COMMAND,
		fallbackCommands: process.platform === "win32" ? undefined : ["python"],
		args: ["--version"],
		pattern: /Python\s+v?(\d[^\s]*)/i,
	},
	{
		name: "golang",
		symbol: "\u{e627}",
		style: "bold cyan",
		markers: ["go.mod", "go.work"],
		command: "go",
		args: ["version"],
		pattern: /go version go(\d[^\s]*)/i,
	},
	{
		name: "rust",
		symbol: "\u{f1617}",
		style: "bold red",
		markers: ["Cargo.toml", "rust-toolchain", "rust-toolchain.toml"],
		command: "rustc",
		args: ["--version"],
		pattern: /rustc\s+v?(\d[^\s]*)/i,
	},
	{
		name: "ruby",
		symbol: "\u{e791}",
		style: "bold red",
		markers: ["Gemfile", ".ruby-version"],
		command: "ruby",
		args: ["--version"],
		pattern: /ruby\s+v?(\d[^\s]*)/i,
	},
	{
		name: "java",
		symbol: "\u{e738}",
		style: "red dimmed",
		markers: ["pom.xml", "build.gradle", "build.gradle.kts", ".java-version"],
		command: "java",
		args: ["-version"],
		pattern: /version\s+"?(\d[^\s"]*)/i,
	},
];

const RUNTIME_CACHE_MAX = 16;
const runtimeInfoCache = new Map<
	string,
	{ key: string; runtime: RuntimeInfo | undefined; retryAt?: number }
>();

function isAbortError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const err = error as { name?: unknown; code?: unknown };
	return err.name === "AbortError" || err.code === "ABORT_ERR";
}

async function fileMtime(cwd: string, name: string): Promise<number | undefined> {
	try {
		const fileStat = await stat(join(cwd, name));
		return fileStat.mtimeMs;
	} catch {
		return undefined;
	}
}

/** Pick the runtime whose marker file exists; `exists` is injectable for tests. */
export function detectRuntime(
	exists: (name: string) => boolean,
): Omit<RuntimeDef, "markers"> | undefined {
	return RUNTIMES.find((runtime) => runtime.markers.some(exists));
}

type VersionCommandResult =
	| { kind: "ok"; version: string | undefined }
	| { kind: "enoent" }
	| { kind: "failed" }
	| { kind: "aborted" };

function execVersionCommand(
	command: string,
	args: readonly string[],
	cwd: string,
	pattern: RegExp,
	signal?: AbortSignal,
): Promise<VersionCommandResult> {
	if (signal?.aborted) return Promise.resolve({ kind: "aborted" });
	return new Promise((resolvePromise) => {
		execFile(
			command,
			[...args],
			{ cwd, timeout: VERSION_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, signal },
			(error, stdout, stderr) => {
				if (error) {
					if (signal?.aborted || isAbortError(error)) {
						resolvePromise({ kind: "aborted" });
						return;
					}
					const code = (error as NodeJS.ErrnoException).code;
					resolvePromise(code === "ENOENT" ? { kind: "enoent" } : { kind: "failed" });
					return;
				}
				// Prefer stdout so a stderr deprecation/shim warning mentioning another semver
				// cannot shadow the real version, while still supporting stderr-only tools (`java`).
				const match = String(stdout).match(pattern) ?? String(stderr).match(pattern);
				resolvePromise({ kind: "ok", version: match?.[1] ? `v${match[1]}` : undefined });
			},
		);
	});
}

async function runVersion(
	def: Omit<RuntimeDef, "markers">,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ kind: "ok"; version: string | undefined } | { kind: "aborted" }> {
	const commands = def.fallbackCommands ? [def.command, ...def.fallbackCommands] : [def.command];
	for (const command of commands) {
		if (signal?.aborted) return { kind: "aborted" };
		const result = await execVersionCommand(command, def.args, cwd, def.pattern, signal);
		if (result.kind === "aborted") return { kind: "aborted" };
		if (result.kind === "ok") return result;
		// Only fall back when the primary executable does not exist (e.g. POSIX missing python3);
		// a failing shim (exit 1 / timeout / EACCES) must not silently invoke another binary.
		if (result.kind !== "enoent") return { kind: "ok", version: undefined };
	}
	return { kind: "ok", version: undefined };
}

function setRuntimeCache(
	cwd: string,
	entry: { key: string; runtime: RuntimeInfo | undefined; retryAt?: number },
): void {
	runtimeInfoCache.delete(cwd);
	runtimeInfoCache.set(cwd, entry);
	while (runtimeInfoCache.size > RUNTIME_CACHE_MAX) {
		const oldest = runtimeInfoCache.keys().next().value;
		if (oldest === undefined) break;
		runtimeInfoCache.delete(oldest);
	}
}

/**
 * Detect the project runtime in `cwd` and read its version. Cached per cwd; the
 * cache key covers which marker files exist plus version-pin mtimes, so the
 * subprocess runs once per project state instead of on every refresh.
 */
export async function readRuntimeInfo(
	cwd: string,
	options: ReadRuntimeOptions = {},
): Promise<RuntimeReadResult> {
	const signal = options.signal;
	if (signal?.aborted) return { kind: "aborted" };

	let names: string[];
	try {
		names = await readdir(cwd);
	} catch (error) {
		if (signal?.aborted || isAbortError(error)) return { kind: "aborted" };
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			runtimeInfoCache.delete(cwd);
			return { kind: "ok", runtime: undefined };
		}
		return { kind: "error" };
	}
	if (signal?.aborted) return { kind: "aborted" };

	const caseInsensitive = process.platform === "win32";
	const entrySet = new Set(caseInsensitive ? names.map((name) => name.toLowerCase()) : names);
	const hasEntry = (name: string) => entrySet.has(caseInsensitive ? name.toLowerCase() : name);

	const def = detectRuntime(hasEntry);
	const presentPins = VERSION_PIN_FILES.filter(hasEntry);
	const pinEntries =
		presentPins.length > 0
			? await Promise.all(
					presentPins.map(async (name) => `${name}:${(await fileMtime(cwd, name)) ?? "-"}`),
				)
			: [];
	if (signal?.aborted) return { kind: "aborted" };

	const key = `${def?.name ?? "-"}|${pinEntries.join("|")}`;
	const cached = runtimeInfoCache.get(cwd);
	if (cached?.key === key && (cached.retryAt === undefined || Date.now() < cached.retryAt)) {
		runtimeInfoCache.delete(cwd);
		runtimeInfoCache.set(cwd, cached);
		return { kind: "ok", runtime: cached.runtime };
	}

	let runtime: RuntimeInfo | undefined;
	if (def) {
		const versionResult = await runVersion(def, cwd, signal);
		if (versionResult.kind === "aborted" || signal?.aborted) return { kind: "aborted" };
		runtime = {
			name: def.name,
			symbol: def.symbol,
			style: def.style,
			version: versionResult.version,
		};
	}

	// Only a successful read is kept until the project state changes.
	const retryAt =
		runtime && runtime.version === undefined ? Date.now() + VERSION_FAILURE_RETRY_MS : undefined;
	setRuntimeCache(cwd, { key, runtime, retryAt });
	return { kind: "ok", runtime };
}
