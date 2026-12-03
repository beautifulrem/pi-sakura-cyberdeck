#!/usr/bin/env node
// Standalone black-box E2E test runner for pi-sakura-cyberdeck.
// Supports --tier=1|2|3|4|all, --host-root=<path>, --list, --reporter=<name>, --test-name-pattern=<regex>, --help.

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(E2E_DIR, "..");
const VALID_TIERS = new Set(["1", "2", "3", "4", "all"]);
const TIER_FILE_RE = /^tier([1-4])-.+\.test\.ts$/;
const AMBIENT_TERMINAL_ENV_KEYS = [
	"NO_COLOR",
	"FORCE_COLOR",
	"PI_TRUE_COLOR",
	"COLORTERM",
	"TERM",
	"TMUX",
	"STY",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"KITTY_WINDOW_ID",
	"GHOSTTY_RESOURCES_DIR",
	"WT_SESSION",
	"ALACRITTY_WINDOW_ID",
	"ALACRITTY_SOCKET",
	"WEZTERM_PANE",
	"WEZTERM_EXECUTABLE",
	"ITERM_SESSION_ID",
	"VTE_VERSION",
	"KONSOLE_VERSION",
	"DOMTERM",
	"COLORFGBG",
	"VSCODE_PID",
	"ZED_TERM",
	"WARP_SESSION_ID",
	"WARP_TERMINAL_SESSION_UUID",
	"ORCA_IMAGE_PROTOCOL",
	"TERMINAL_EMULATOR",
];

function usageText() {
	return [
		"Usage: node e2e/run.mjs [options]",
		"",
		"Options:",
		"  --tier=1|2|3|4|all           Run tests for a specific tier or all tiers (default: all)",
		"  --host-root=<path>           Path to Pi host workspace (.dev) or @earendil-works/pi-coding-agent package dir",
		"  --list                       Print resolved Pi host and matching test files without running",
		"  --reporter=<name>            Forward --test-reporter=<name> to node --test",
		"  --test-name-pattern=<regex>  Forward --test-name-pattern=<regex> to node --test",
		"  -h, --help                   Show this usage message",
		"",
		"Host resolution order:",
		"  1. --host-root=<path>",
		"  2. PI_HOST_ROOT environment variable",
		"  3. <repoRoot>/.dev",
	].join("\n");
}

function parseArgs(argv) {
	const opts = {
		tier: "all",
		hostRoot: undefined,
		list: false,
		reporter: undefined,
		testNamePattern: undefined,
		help: false,
	};

	const readValue = (flag, inlineValue, idx) => {
		if (inlineValue !== undefined) {
			if (inlineValue.length === 0) {
				throw new Error(`Missing value for ${flag}`);
			}
			return { value: inlineValue, nextIdx: idx };
		}
		const next = argv[idx + 1];
		if (next === undefined || next.startsWith("-")) {
			throw new Error(`Missing value for ${flag}`);
		}
		return { value: next, nextIdx: idx + 1 };
	};

	for (let i = 0; i < argv.length; i += 1) {
		const raw = argv[i];
		if (raw === "-h" || raw === "--help") {
			opts.help = true;
			continue;
		}
		if (raw === "--list") {
			opts.list = true;
			continue;
		}

		const eq = raw.indexOf("=");
		const flag = eq === -1 ? raw : raw.slice(0, eq);
		const inlineValue = eq === -1 ? undefined : raw.slice(eq + 1);

		switch (flag) {
			case "--tier": {
				const parsed = readValue("--tier", inlineValue, i);
				if (!VALID_TIERS.has(parsed.value)) {
					throw new Error(`Invalid --tier value "${parsed.value}". Expected one of: 1, 2, 3, 4, all.`);
				}
				opts.tier = parsed.value;
				i = parsed.nextIdx;
				break;
			}
			case "--host-root": {
				const parsed = readValue("--host-root", inlineValue, i);
				opts.hostRoot = parsed.value;
				i = parsed.nextIdx;
				break;
			}
			case "--reporter": {
				const parsed = readValue("--reporter", inlineValue, i);
				opts.reporter = parsed.value;
				i = parsed.nextIdx;
				break;
			}
			case "--test-name-pattern": {
				const parsed = readValue("--test-name-pattern", inlineValue, i);
				opts.testNamePattern = parsed.value;
				i = parsed.nextIdx;
				break;
			}
			default:
				throw new Error(`Unknown option: ${raw}`);
		}
	}

	return opts;
}

function readPackageJson(pkgPath) {
	if (!existsSync(pkgPath)) return null;
	try {
		return JSON.parse(readFileSync(pkgPath, "utf8"));
	} catch {
		return null;
	}
}

function findReachablePiTui(piCodingAgentDir) {
	// Walk upward from piCodingAgentDir checking node_modules/@earendil-works/pi-tui/package.json
	// (matches Node ESM resolution for both nested and hoisted installations).
	let current = resolve(piCodingAgentDir);
	while (true) {
		const candidate = join(current, "node_modules", "@earendil-works", "pi-tui", "package.json");
		const pkg = readPackageJson(candidate);
		if (pkg && pkg.name === "@earendil-works/pi-tui") {
			return { dir: dirname(candidate), version: String(pkg.version ?? "unknown") };
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return null;
}

function compareSemver(a, b) {
	const parse = (v) =>
		String(v)
			.split("-")[0]
			.split(".")
			.map((n) => Number.parseInt(n, 10) || 0);
	const pa = parse(a);
	const pb = parse(b);
	for (let i = 0; i < 3; i += 1) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
	}
	return 0;
}

function resolvePiHost(explicitHostRoot) {
	let sourceLabel;
	let rawCandidate;
	if (explicitHostRoot) {
		sourceLabel = "--host-root";
		rawCandidate = explicitHostRoot;
	} else if (process.env.PI_HOST_ROOT) {
		sourceLabel = "PI_HOST_ROOT";
		rawCandidate = process.env.PI_HOST_ROOT;
	} else {
		sourceLabel = "default (<repoRoot>/.dev)";
		rawCandidate = join(REPO_ROOT, ".dev");
	}

	const absCandidate = resolve(process.cwd(), rawCandidate);
	const directPkgPath = join(absCandidate, "package.json");
	const nestedPkgDir = join(absCandidate, "node_modules", "@earendil-works", "pi-coding-agent");
	const nestedPkgPath = join(nestedPkgDir, "package.json");

	let piCodingAgentDir = null;
	let piPkg = null;

	const directPkg = readPackageJson(directPkgPath);
	if (directPkg && directPkg.name === "@earendil-works/pi-coding-agent") {
		piCodingAgentDir = absCandidate;
		piPkg = directPkg;
	} else {
		const nestedPkg = readPackageJson(nestedPkgPath);
		if (nestedPkg && nestedPkg.name === "@earendil-works/pi-coding-agent") {
			piCodingAgentDir = nestedPkgDir;
			piPkg = nestedPkg;
		}
	}

	if (!piCodingAgentDir || !piPkg) {
		throw new Error(
			[
				`Unable to locate @earendil-works/pi-coding-agent from ${sourceLabel}: ${absCandidate}`,
				"Expected either:",
				"  - <host-root>/package.json (@earendil-works/pi-coding-agent package dir), or",
				"  - <host-root>/node_modules/@earendil-works/pi-coding-agent/package.json (workspace dir such as .dev)",
				"Fix by running `npm run dev:setup`, passing `--host-root=<path>`, or setting `PI_HOST_ROOT=<path>`.",
			].join("\n"),
		);
	}

	const logicalPiCodingAgentDir = piCodingAgentDir;
	try {
		piCodingAgentDir = realpathSync(piCodingAgentDir);
	} catch {
		// Fall back to logical path if realpathSync fails.
	}

	let piTui = findReachablePiTui(piCodingAgentDir);
	if (!piTui && piCodingAgentDir !== logicalPiCodingAgentDir) {
		piTui = findReachablePiTui(logicalPiCodingAgentDir);
		if (piTui) {
			piCodingAgentDir = logicalPiCodingAgentDir;
		}
	}
	if (!piTui) {
		throw new Error(
			[
				`Found @earendil-works/pi-coding-agent@${piPkg.version ?? "unknown"} at ${piCodingAgentDir},`,
				"but @earendil-works/pi-tui could not be resolved in nested or parent node_modules.",
				"Install @earendil-works/pi-tui alongside @earendil-works/pi-coding-agent or run `npm run dev:setup`.",
			].join("\n"),
		);
	}

	return {
		sourceLabel,
		piCodingAgentDir,
		piVersion: String(piPkg.version ?? "unknown"),
		piTuiDir: piTui.dir,
		piTuiVersion: piTui.version,
	};
}

function discoverTierFiles(tier) {
	const entries = readdirSync(E2E_DIR, { withFileTypes: true });
	const matched = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const m = TIER_FILE_RE.exec(entry.name);
		if (!m) continue;
		if (tier !== "all" && m[1] !== tier) continue;
		matched.push(`e2e/${entry.name}`);
	}
	// Deterministic ASCII lexicographical order (independent of system locale).
	matched.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return matched;
}

function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n\n${usageText()}\n`);
		process.exit(2);
	}

	if (opts.help) {
		process.stdout.write(`${usageText()}\n`);
		process.exit(0);
	}

	let host;
	try {
		host = resolvePiHost(opts.hostRoot);
	} catch (err) {
		process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(1);
	}

	if (host.piVersion !== "unknown" && compareSemver(host.piVersion, "1.7.0") < 0) {
		process.stderr.write(
			`Warning: resolved @earendil-works/pi-coding-agent@${host.piVersion} is older than target 1.7.0.\n`,
		);
	}

	const files = discoverTierFiles(opts.tier);

	if (opts.list) {
		process.stdout.write(`Pi host: ${host.piCodingAgentDir} (v${host.piVersion}, pi-tui v${host.piTuiVersion})\n`);
		process.stdout.write(`Tier: ${opts.tier}\n`);
		process.stdout.write(`Matched files (${files.length}):\n`);
		for (const file of files) {
			process.stdout.write(`  ${file}\n`);
		}
		process.exit(0);
	}

	if (files.length === 0) {
		process.stderr.write(
			`Error: no E2E test files matched tier "${opts.tier}" in ${E2E_DIR} (expected e2e/tier[1-4]-*.test.ts).\n`,
		);
		process.exit(1);
	}

	const restoreWritableRecursive = (targetPath) => {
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
			let entries = [];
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
	};

	let createdAgentDir = null;
	const cleanupCreatedAgentDir = () => {
		if (!createdAgentDir) return;
		const dir = createdAgentDir;
		createdAgentDir = null;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			try {
				restoreWritableRecursive(dir);
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of runner-created agent dir.
			}
		}
	};

	const env = { ...process.env, PI_HOST_ROOT: host.piCodingAgentDir };
	delete env.NODE_TEST_CONTEXT;
	for (const key of AMBIENT_TERMINAL_ENV_KEYS) {
		delete env[key];
	}
	if (!env.PI_CODING_AGENT_DIR) {
		createdAgentDir = mkdtempSync(join(tmpdir(), "sakura-e2e-runner-agent-"));
		env.PI_CODING_AGENT_DIR = createdAgentDir;
		process.on("exit", cleanupCreatedAgentDir);
	}

	const nodeArgs = ["--no-warnings", "--import", "./test/register.mjs", "--test"];
	if (opts.reporter) {
		nodeArgs.push("--test-reporter", opts.reporter);
	}
	if (opts.testNamePattern) {
		nodeArgs.push("--test-name-pattern", opts.testNamePattern);
	}
	nodeArgs.push(...files);

	let exitCode = 1;
	try {
		const result = spawnSync(process.execPath, nodeArgs, {
			cwd: REPO_ROOT,
			env,
			stdio: "inherit",
		});
		if (result.error) {
			process.stderr.write(`Error spawning node test runner: ${result.error.message}\n`);
			exitCode = 1;
		} else {
			exitCode = result.status ?? (result.signal ? 128 : 1);
		}
	} finally {
		cleanupCreatedAgentDir();
	}
	process.exit(exitCode);
}

main();
