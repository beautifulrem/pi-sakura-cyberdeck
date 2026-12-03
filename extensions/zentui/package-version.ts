/**
 * Project package version (Starship `package` module, common manifests only).
 *
 * Pure file parsing — no shell-outs, no parent-directory traversal, no
 * render-time reads. Supported manifests, in lookup order:
 *   package.json   → nodejs
 *   Cargo.toml     → rust   ([package].version, incl. workspace inheritance)
 *   pyproject.toml → python ([project].version or [tool.poetry].version)
 *   composer.json  → php
 */

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export type PackageVersionResult = {
	/** Runtime-style ecosystem key (`nodejs`, `rust`, `python`, `php`). */
	ecosystem: string;
	/** Cleaned version string as authored in the manifest. */
	version: string;
};

export type ReadPackageVersionOptions = {
	signal?: AbortSignal;
};

export type PackageVersionReadResult =
	| { kind: "ok"; result: PackageVersionResult | null }
	| { kind: "error" }
	| { kind: "aborted" };

const MAX_VERSION_LENGTH = 64;
const MAX_MANIFEST_BYTES = 1024 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/**
 * Strip surrounding quotes / leading `v` and reject anything that is not a
 * plausible single-token version. Manifests come from arbitrary repositories,
 * so control characters (ESC/BEL → terminal escape injection), bidi controls,
 * whitespace and markup are all rejected.
 */
export function cleanVersion(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	let text = value.trim();
	if (text.length >= 2) {
		const first = text[0];
		const last = text[text.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
			text = text.slice(1, -1).trim();
		}
	}
	// `v3.2.1` → `3.2.1`, but a bare word like `via` is left alone.
	if (/^[vV]\d/.test(text)) text = text.slice(1);
	if (!text || text.length > MAX_VERSION_LENGTH) return undefined;
	if (CONTROL_CHARS.test(text) || BIDI_CONTROLS.test(text)) return undefined;
	if (/\s/.test(text) || /[{}\\<>"'`]/.test(text)) return undefined;
	return text;
}

function readJsonVersion(raw: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const version = (parsed as Record<string, unknown>).version;
		return typeof version === "string" ? cleanVersion(version) : undefined;
	} catch {
		return undefined;
	}
}

function stripTomlComment(value: string): string {
	let quote = "";
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (quote) {
			if (ch === "\\" && quote === '"') i += 1;
			else if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === "#") {
			return value.slice(0, i).trim();
		}
	}
	return value.trim();
}

/**
 * Value of `key = …` inside TOML table `[section]` (dotted headers compared
 * literally). Inline tables / multi-line values yield the raw text, which
 * `cleanVersion` then rejects.
 */
function readTomlSectionValue(raw: string, section: string, key: string): string | undefined {
	let inSection = false;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const header = trimmed.match(/^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/);
		if (header) {
			inSection = header[1] === section;
			continue;
		}
		if (!inSection) continue;
		const match = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
		if (match?.[1] === key) return stripTomlComment(match[2] ?? "") || undefined;
	}
	return undefined;
}

function parseCargoToml(raw: string): string | undefined {
	const direct = cleanVersion(readTomlSectionValue(raw, "package", "version"));
	if (direct) return direct;
	// `version.workspace = true` (or `version = { workspace = true }`) inherits
	// `[workspace.package].version`.
	const inherited =
		/^\s*true\s*$/.test(readTomlSectionValue(raw, "package", "version.workspace") ?? "") ||
		/workspace\s*=\s*true/.test(readTomlSectionValue(raw, "package", "version") ?? "");
	return inherited
		? cleanVersion(readTomlSectionValue(raw, "workspace.package", "version"))
		: undefined;
}

function parsePyprojectToml(raw: string): string | undefined {
	return (
		cleanVersion(readTomlSectionValue(raw, "project", "version")) ??
		cleanVersion(readTomlSectionValue(raw, "tool.poetry", "version"))
	);
}

const MANIFESTS: readonly {
	file: string;
	ecosystem: string;
	parse: (raw: string) => string | undefined;
}[] = [
	{ file: "package.json", ecosystem: "nodejs", parse: readJsonVersion },
	{ file: "Cargo.toml", ecosystem: "rust", parse: parseCargoToml },
	{ file: "pyproject.toml", ecosystem: "python", parse: parsePyprojectToml },
	{ file: "composer.json", ecosystem: "php", parse: readJsonVersion },
];

type ManifestCacheEntry = {
	mtimeMs: number;
	size: number;
	ino: number;
	version: string | undefined;
};

const MANIFEST_CACHE_MAX = 64;
const manifestCache = new Map<string, ManifestCacheEntry>();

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

function setManifestCache(key: string, entry: ManifestCacheEntry): void {
	manifestCache.delete(key);
	manifestCache.set(key, entry);
	while (manifestCache.size > MANIFEST_CACHE_MAX) {
		const oldest = manifestCache.keys().next().value;
		if (oldest === undefined) break;
		manifestCache.delete(oldest);
	}
}

export async function readPackageVersion(
	cwd: string,
	options: ReadPackageVersionOptions = {},
): Promise<PackageVersionResult | null> {
	const signal = options.signal;
	for (const manifest of MANIFESTS) {
		if (signal?.aborted) throw createAbortError(signal);
		const path = join(cwd, manifest.file);
		const cacheKey = `${cwd}\0${manifest.file}`;

		let fileStat: Awaited<ReturnType<typeof stat>>;
		try {
			fileStat = await stat(path);
		} catch {
			manifestCache.delete(cacheKey);
			continue;
		}
		if (signal?.aborted) throw createAbortError(signal);

		// Reject directories, FIFOs/sockets, empty files, and oversized manifests BEFORE readFile.
		if (!fileStat.isFile() || fileStat.size <= 0 || fileStat.size > MAX_MANIFEST_BYTES) {
			manifestCache.delete(cacheKey);
			continue;
		}

		const cached = manifestCache.get(cacheKey);
		if (
			cached &&
			cached.mtimeMs === fileStat.mtimeMs &&
			cached.size === fileStat.size &&
			cached.ino === fileStat.ino
		) {
			manifestCache.delete(cacheKey);
			manifestCache.set(cacheKey, cached);
			if (cached.version) return { ecosystem: manifest.ecosystem, version: cached.version };
			continue;
		}

		let raw: string;
		try {
			raw = await readFile(path, { encoding: "utf8", signal });
		} catch (error) {
			if (signal?.aborted || isAbortError(error)) throw error;
			continue;
		}
		if (signal?.aborted) throw createAbortError(signal);
		if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_BYTES) continue;

		const version = manifest.parse(raw);
		setManifestCache(cacheKey, {
			mtimeMs: fileStat.mtimeMs,
			size: fileStat.size,
			ino: fileStat.ino,
			version,
		});
		if (version) return { ecosystem: manifest.ecosystem, version };
	}
	return null;
}

/**
 * Async wrapper for the project-refresh path. `null` (no manifest) is `ok`
 * so the caller clears the segment; exceptions become `error` (keep last-good).
 */
export async function readPackageVersionResult(
	cwd: string,
	options: ReadPackageVersionOptions = {},
): Promise<PackageVersionReadResult> {
	const signal = options.signal;
	if (signal?.aborted) return { kind: "aborted" };
	try {
		const result = await readPackageVersion(cwd, options);
		if (signal?.aborted) return { kind: "aborted" };
		return { kind: "ok", result };
	} catch (error) {
		if (signal?.aborted || isAbortError(error)) return { kind: "aborted" };
		return { kind: "error" };
	}
}
