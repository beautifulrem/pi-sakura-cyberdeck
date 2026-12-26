import { randomUUID } from "node:crypto";
import {
	closeSync,
	fchmodSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	type Stats,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export type JsonObject = Record<string, unknown>;

/** Default upper bound for JSON config files (256 KiB; checked via stat BEFORE reading). */
export const DEFAULT_MAX_CONFIG_BYTES = 256 * 1024;

const MAX_SYMLINK_DEPTH = 40;

export type ReadJsonConfigOptions = {
	/** Maximum allowed file size in bytes (defaults to DEFAULT_MAX_CONFIG_BYTES). */
	maxBytes?: number;
};

export type ReadJsonConfigResult =
	| { kind: "missing"; writePath: string }
	| { kind: "valid"; record: JsonObject; writePath: string; mode: number }
	| { kind: "corrupt"; error: unknown }
	| { kind: "too-large"; size: number; maxBytes: number; error: Error }
	| { kind: "unreadable"; error: unknown };

export type AtomicWriteFs = {
	openSync: typeof openSync;
	fchmodSync: typeof fchmodSync;
	writeSync: typeof writeSync;
	fsyncSync: typeof fsyncSync;
	closeSync: typeof closeSync;
	renameSync: typeof renameSync;
	unlinkSync: typeof unlinkSync;
};

export type WriteJsonConfigOptions = {
	/** Explicit POSIX permission bits (masked to 0o777). When omitted, preserves an existing target's mode, or defaults to 0o666 (umask-filtered). */
	mode?: number;
	/** Optional filesystem overrides for deterministic failure-injection unit tests. */
	fs?: Partial<AtomicWriteFs>;
};

export function isJsonObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function describeConfigError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function getErrorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String(error.code)
		: undefined;
}

function createEloopError(path: string): NodeJS.ErrnoException {
	const error = new Error(`Too many levels of symbolic links: ${path}`) as NodeJS.ErrnoException;
	error.code = "ELOOP";
	return error;
}

function readLimit(bytes?: number): number {
	return typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 1
		? Math.floor(bytes)
		: DEFAULT_MAX_CONFIG_BYTES;
}

function oversizedConfig(size: number, maxBytes: number) {
	return {
		kind: "too-large" as const,
		size,
		maxBytes,
		error: new Error(`config file exceeds ${maxBytes} bytes (${size} bytes)`),
	};
}

export function readJsonConfigFile(
	path: string,
	options?: ReadJsonConfigOptions,
): ReadJsonConfigResult {
	const maxBytes = readLimit(options?.maxBytes);

	if (typeof path !== "string" || path.trim().length === 0) {
		return {
			kind: "unreadable",
			error: new Error("config path must be a non-empty string"),
		};
	}

	// 1. Inspect the lexical path first so truly missing files are cleanly separated
	//    from dangling symlinks (lstat succeeds on the link, realpath/stat fails ENOENT)
	//    and ENOTDIR / EACCES failures.
	let pathStat: Stats;
	try {
		pathStat = lstatSync(path);
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") {
			return { kind: "missing", writePath: path };
		}
		return { kind: "unreadable", error };
	}

	// 2. Resolve symlinks and inspect target stat BEFORE opening/reading (avoids blocking on FIFOs).
	let writePath = path;
	let targetStat = pathStat;
	if (pathStat.isSymbolicLink()) {
		try {
			writePath = realpathSync(path);
			targetStat = statSync(writePath);
		} catch (error) {
			return { kind: "unreadable", error };
		}
	}

	// 3. Reject directories, FIFOs, sockets, block/char devices BEFORE reading.
	if (!targetStat.isFile()) {
		return {
			kind: "unreadable",
			error: new Error("config path is not a regular file"),
		};
	}

	// 4. Reject oversized files BEFORE reading into memory.
	if (targetStat.size > maxBytes) return oversizedConfig(targetStat.size, maxBytes);

	// 5. Read file contents and re-verify byte length in case of concurrent growth.
	let raw: string;
	try {
		raw = readFileSync(writePath, "utf8");
	} catch (error) {
		return { kind: "unreadable", error };
	}

	const actualBytes = Buffer.byteLength(raw, "utf8");
	if (actualBytes > maxBytes) return oversizedConfig(actualBytes, maxBytes);

	// 6. Parse JSON and require a top-level JSON object.
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { kind: "corrupt", error };
	}

	if (!isJsonObject(parsed)) {
		return {
			kind: "corrupt",
			error: new Error("top-level value must be a JSON object"),
		};
	}

	return {
		kind: "valid",
		record: parsed,
		writePath,
		mode: targetStat.mode & 0o777,
	};
}

type ResolvedWriteTarget = {
	targetPath: string;
	existingMode?: number;
};

function isDirectoryLikePath(target: string): boolean {
	return (
		target.endsWith("/") ||
		target.endsWith("\\") ||
		target === "." ||
		target === ".." ||
		target.endsWith("/.") ||
		target.endsWith("/..") ||
		target.endsWith("\\.") ||
		target.endsWith("\\..")
	);
}

function nextLinkPath(current: string): string {
	const linkTarget = readlinkSync(current);
	if (isDirectoryLikePath(linkTarget)) {
		throw new Error(`Refusing to overwrite non-regular file: ${current}`);
	}
	if (isAbsolute(linkTarget)) return linkTarget;
	let baseDir = dirname(current);
	try {
		baseDir = realpathSync(baseDir);
	} catch {
		// A chained link may point into a directory that is not created yet.
	}
	return resolve(baseDir, linkTarget);
}

function resolveWriteTarget(path: string): ResolvedWriteTarget {
	if (typeof path !== "string" || path.trim().length === 0) {
		throw new Error("Refusing to write config file: path must be a non-empty string");
	}
	let current = path;
	for (let depth = 0; depth <= MAX_SYMLINK_DEPTH; depth++) {
		if (isDirectoryLikePath(current)) {
			throw new Error(`Refusing to overwrite non-regular file: ${current}`);
		}
		let stat: Stats;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if (getErrorCode(error) === "ENOENT") {
				return { targetPath: current };
			}
			throw error;
		}

		if (!stat.isSymbolicLink()) {
			if (!stat.isFile()) {
				throw new Error(`Refusing to overwrite non-regular file: ${current}`);
			}
			return { targetPath: current, existingMode: stat.mode & 0o777 };
		}

		// Existing symlink: try realpathSync first (handles existing targets and symlinked dirs).
		try {
			const resolved = realpathSync(current);
			const targetStat = statSync(resolved);
			if (!targetStat.isFile()) {
				throw new Error(`Refusing to overwrite non-regular file: ${resolved}`);
			}
			return { targetPath: resolved, existingMode: targetStat.mode & 0o777 };
		} catch (error) {
			if (getErrorCode(error) !== "ENOENT") {
				throw error;
			}
			// Dangling symlink: follow one hop so we create the target file and preserve the symlink.
			if (depth === MAX_SYMLINK_DEPTH) {
				throw createEloopError(path);
			}
			current = nextLinkPath(current);
		}
	}
	throw createEloopError(path);
}

function writeMode(mode: number | undefined, existing: number | undefined) {
	if (mode === undefined || !Number.isInteger(mode) || mode < 0 || mode > 0o177777) return existing;
	return (mode & 0o777) || existing;
}

export function writeJsonConfigAtomically(
	path: string,
	content: string,
	options?: WriteJsonConfigOptions,
): void {
	const buffer = Buffer.from(content, "utf8");
	if (buffer.length > DEFAULT_MAX_CONFIG_BYTES) {
		throw oversizedConfig(buffer.length, DEFAULT_MAX_CONFIG_BYTES).error;
	}
	const { targetPath, existingMode } = resolveWriteTarget(path);
	const targetDir = dirname(targetPath);
	mkdirSync(targetDir, { recursive: true });

	const effectiveMode = writeMode(options?.mode, existingMode);
	const {
		openSync: doOpen = openSync, fchmodSync: doFchmod = fchmodSync,
		writeSync: doWrite = writeSync, fsyncSync: doFsync = fsyncSync,
		closeSync: doClose = closeSync, renameSync: doRename = renameSync, unlinkSync: doUnlink = unlinkSync,
	} = options?.fs ?? {};

	const tempPath = join(
		targetDir,
		`.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`,
	);
	let fd: number | undefined;
	let createdTemp = false;
	try {
		fd = doOpen(tempPath, "wx", effectiveMode ?? 0o666);
		createdTemp = true;
		if (effectiveMode !== undefined) {
			doFchmod(fd, effectiveMode);
		}
		let offset = 0;
		while (offset < buffer.length) {
			const written = doWrite(fd, buffer, offset, buffer.length - offset);
			if (!(written > 0)) {
				throw new Error(`Short write while saving config file: ${targetPath}`);
			}
			offset += written;
		}
		doFsync(fd);
		const closingFd = fd;
		fd = undefined;
		doClose(closingFd);
		doRename(tempPath, targetPath);
		createdTemp = false;
	} catch (error) {
		if (fd !== undefined) {
			try {
				doClose(fd);
			} catch {
				// Best-effort close; preserve original write error.
			}
		}
		if (createdTemp) {
			try {
				doUnlink(tempPath);
			} catch {
				// Best-effort temp cleanup. Preserve the original write error.
			}
		}
		throw error;
	}
}
