// Black-box Pi 1.7.0 Host Driver for E2E tests.
// Loads extensions strictly from package.json#pi.extensions (zero internal module imports).

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { TestContext } from "node:test";
import {
	AssistantMessageComponent,
	CustomEditor,
	DynamicBorder,
	ModelSelectorComponent,
	SettingsSelectorComponent,
	Theme,
	ToolExecutionComponent,
	UserMessageComponent,
	VERSION,
	createBashToolDefinition,
	getAgentDir,
	getMarkdownTheme,
	getPackageDir,
	getSelectListTheme,
	getSettingsListTheme,
	highlightCode,
	initTheme,
} from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	KeybindingsManager as CodingAgentKeybindingsManager,
	MarkdownTransformContext,
	MarkdownTransformer,
	ReadonlyFooterDataProvider,
	SettingsCallbacks,
	SettingsConfig,
	ThemeBg,
	ThemeColor,
	ToolDefinition,
	ToolRenderers,
	UIPromptKind,
	WorkingIndicatorOptions,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Editor,
	KeybindingsManager,
	Markdown,
	SettingsList,
	TUI_KEYBINDINGS,
	getCapabilities,
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
} from "@earendil-works/pi-tui";
import type {
	Component,
	EditorTheme,
	KeybindingDefinitions,
	KeybindingsConfig,
	TUI,
	TuiMouseEvent,
	TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { makeMouseEvent } from "./assertions.ts";
import { REPO_ROOT, createTempSandbox } from "./fixtures.ts";
import type { TempSandbox } from "./fixtures.ts";

export {
	REPO_ROOT,
	VERSION,
	Container,
	Editor,
	CustomEditor,
	SettingsList,
	Markdown,
	DynamicBorder,
	KeybindingsManager,
	TUI_KEYBINDINGS,
	UserMessageComponent,
	AssistantMessageComponent,
	ToolExecutionComponent,
	ModelSelectorComponent,
	SettingsSelectorComponent,
	Theme,
	getAgentDir,
	highlightCode,
	getMarkdownTheme,
	getSelectListTheme,
	getSettingsListTheme,
};

export const PACK_EXTENSIONS = ["header", "matrix", "zentui", "claude-shimmer", "changelog"] as const;
export type PackExtensionKey = (typeof PACK_EXTENSIONS)[number];

export interface PackageManifest {
	name: string;
	packageManager: string;
	version: string;
	files?: string[];
	peerDependencies?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	scripts?: Record<string, string>;
	pi?: {
		extensions?: string[];
		themes?: string[];
		image?: string;
	};
	[key: string]: unknown;
}

const THEME_BG_TOKENS = new Set<string>([
	"selectedBg",
	"searchMatchBg",
	"userMessageBg",
	"customMessageBg",
	"toolPendingBg",
	"toolSuccessBg",
	"toolErrorBg",
]);

interface PrototypeTargetEntry {
	readonly label: string;
	readonly target: object;
}

interface PrototypeMethodSpec {
	readonly label: string;
	readonly target: object;
	readonly key: string;
}

interface PrototypeMethodSnapshot {
	readonly label: string;
	readonly target: object;
	readonly key: string;
	readonly descriptor: PropertyDescriptor | undefined;
}

interface PrototypeSymbolsSnapshot {
	readonly label: string;
	readonly target: object;
	readonly symbols: ReadonlyMap<symbol, PropertyDescriptor>;
}

interface PrototypesSnapshot {
	readonly methods: readonly PrototypeMethodSnapshot[];
	readonly ownSymbols: readonly PrototypeSymbolsSnapshot[];
}

const TRACKED_PROTOTYPE_TARGETS: readonly PrototypeTargetEntry[] = [
	{ label: "ToolExecutionComponent.prototype", target: ToolExecutionComponent.prototype },
	{ label: "UserMessageComponent.prototype", target: UserMessageComponent.prototype },
	{ label: "ModelSelectorComponent.prototype", target: ModelSelectorComponent.prototype },
	{ label: "SettingsSelectorComponent.prototype", target: SettingsSelectorComponent.prototype },
];

const TRACKED_PROTOTYPE_METHODS: readonly PrototypeMethodSpec[] = [
	{
		label: "ToolExecutionComponent.prototype.render",
		target: ToolExecutionComponent.prototype,
		key: "render",
	},
	{
		label: "ToolExecutionComponent.prototype.handleMouse",
		target: ToolExecutionComponent.prototype,
		key: "handleMouse",
	},
	{
		label: "UserMessageComponent.prototype.render",
		target: UserMessageComponent.prototype,
		key: "render",
	},
	{
		label: "ModelSelectorComponent.prototype.render",
		target: ModelSelectorComponent.prototype,
		key: "render",
	},
	{
		label: "SettingsSelectorComponent.prototype.render",
		target: SettingsSelectorComponent.prototype,
		key: "render",
	},
];

function capturePrototypesSnapshot(): PrototypesSnapshot {
	const methods: PrototypeMethodSnapshot[] = TRACKED_PROTOTYPE_METHODS.map((entry) => ({
		label: entry.label,
		target: entry.target,
		key: entry.key,
		descriptor: Object.getOwnPropertyDescriptor(entry.target, entry.key),
	}));
	const ownSymbols: PrototypeSymbolsSnapshot[] = TRACKED_PROTOTYPE_TARGETS.map((entry) => {
		const symbols = new Map<symbol, PropertyDescriptor>();
		for (const sym of Object.getOwnPropertySymbols(entry.target)) {
			const desc = Object.getOwnPropertyDescriptor(entry.target, sym);
			if (desc) {
				symbols.set(sym, desc);
			}
		}
		return {
			label: entry.label,
			target: entry.target,
			symbols,
		};
	});
	return { methods, ownSymbols };
}

// Snapshot all 5 Pi prototype method descriptors AND own Symbols on all 4 stock prototypes
// at module load BEFORE any extension runs (strictly black-box — zero internal symbol names).
const STOCK_PROTOTYPES: PrototypesSnapshot = capturePrototypesSnapshot();

const STOCK_CAPABILITIES = structuredClone(getCapabilities());
let globalThemeInitialized = false;
let customKeybindingsDepth = 0;

interface KeybindingsStackFrame {
	readonly kb: KeybindingsManager;
	prev: KeybindingsManager;
}

const keybindingsStack: KeybindingsStackFrame[] = [];

function pushKeybindingsFrame(kb: KeybindingsManager): KeybindingsStackFrame {
	const frame: KeybindingsStackFrame = { kb, prev: getKeybindings() };
	keybindingsStack.push(frame);
	setKeybindings(kb);
	return frame;
}

function releaseKeybindingsFrame(frame: KeybindingsStackFrame, forceRestore: boolean): void {
	const idx = keybindingsStack.indexOf(frame);
	if (idx === -1) return;
	const prev = frame.prev;
	keybindingsStack.splice(idx, 1);
	if (idx < keybindingsStack.length) {
		keybindingsStack[idx]!.prev = prev;
	}
	if (forceRestore || getKeybindings() === frame.kb) {
		setKeybindings(prev);
	}
}

export function getStockCapabilities(): ReturnType<typeof getCapabilities> {
	return structuredClone(STOCK_CAPABILITIES);
}

function descriptorsEqual(a: PropertyDescriptor | undefined, b: PropertyDescriptor | undefined): boolean {
	if (a === undefined && b === undefined) return true;
	if (a === undefined || b === undefined) return false;
	return (
		a.value === b.value &&
		a.get === b.get &&
		a.set === b.set &&
		a.writable === b.writable &&
		a.enumerable === b.enumerable &&
		a.configurable === b.configurable
	);
}

function comparePrototypesToSnapshot(snapshot: PrototypesSnapshot): { ok: boolean; diffs: string[] } {
	const diffs: string[] = [];
	for (const entry of snapshot.methods) {
		const current = Object.getOwnPropertyDescriptor(entry.target, entry.key);
		if (!descriptorsEqual(current, entry.descriptor)) {
			const expectedKind = entry.descriptor ? "own property (expected)" : "inherited (no own property)";
			const actualKind = current ? "own property (modified)" : "deleted/inherited";
			diffs.push(`${entry.label}: expected ${expectedKind}, found ${actualKind}`);
		}
	}
	for (const entry of snapshot.ownSymbols) {
		const currentSymbols = Object.getOwnPropertySymbols(entry.target);
		for (const sym of currentSymbols) {
			if (!entry.symbols.has(sym)) {
				diffs.push(`${entry.label}: unexpected own symbol ${String(sym)}`);
			}
		}
		for (const [sym, expectedDesc] of entry.symbols.entries()) {
			const currentDesc = Object.getOwnPropertyDescriptor(entry.target, sym);
			if (!descriptorsEqual(currentDesc, expectedDesc)) {
				diffs.push(`${entry.label}: own symbol ${String(sym)} modified or missing`);
			}
		}
	}
	return { ok: diffs.length === 0, diffs };
}

function restorePrototypesSnapshot(snapshot: PrototypesSnapshot): void {
	for (const entry of snapshot.methods) {
		if (entry.descriptor) {
			Object.defineProperty(entry.target, entry.key, entry.descriptor);
		} else {
			Reflect.deleteProperty(entry.target, entry.key);
		}
	}
	for (const entry of snapshot.ownSymbols) {
		for (const sym of Object.getOwnPropertySymbols(entry.target)) {
			if (!entry.symbols.has(sym)) {
				Reflect.deleteProperty(entry.target, sym);
			}
		}
		for (const [sym, expectedDesc] of entry.symbols.entries()) {
			Object.defineProperty(entry.target, sym, expectedDesc);
		}
	}
}

export function isPrototypesStock(): { ok: boolean; diffs: string[] } {
	return comparePrototypesToSnapshot(STOCK_PROTOTYPES);
}

export function assertPrototypesStock(message?: string): void {
	const status = isPrototypesStock();
	assert.ok(
		status.ok,
		`${message ? `${message}: ` : ""}Pi component prototypes are not stock:\n  - ${status.diffs.join("\n  - ")}`,
	);
}

export function forceRestoreStockPrototypes(): void {
	restorePrototypesSnapshot(STOCK_PROTOTYPES);
}

export function loadPackManifest(): PackageManifest {
	return JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as PackageManifest;
}

export function resolvePackExtensionPaths(keys: "all" | readonly PackExtensionKey[] = "all"): string[] {
	const manifest = loadPackManifest();
	const declared = manifest.pi?.extensions ?? [];
	const byKey = new Map<string, string>();
	for (const rel of declared) {
		const normalized = rel.replace(/^\.\//, "");
		const match = /^extensions\/([^/]+)\/index\.ts$/.exec(normalized);
		if (match) {
			byKey.set(match[1]!, resolve(REPO_ROOT, rel));
		}
	}

	if (keys === "all") {
		return declared.map((rel) => resolve(REPO_ROOT, rel));
	}

	const paths: string[] = [];
	for (const key of keys) {
		const found = byKey.get(key);
		if (!found) {
			throw new Error(`Extension "${key}" is not declared in package.json#pi.extensions`);
		}
		paths.push(found);
	}
	return paths;
}

interface RawThemeJson {
	name?: string;
	appearance?: "dark" | "light";
	vars?: Record<string, string | number>;
	colors: Record<string, string | number>;
}

function resolveThemeValue(
	value: string | number,
	vars: Record<string, string | number>,
	seen = new Set<string>(),
): string | number {
	if (typeof value !== "string" || value === "") return value;
	if (!Object.hasOwn(vars, value)) return value;
	if (seen.has(value)) {
		throw new Error(`Circular theme var reference: ${value}`);
	}
	seen.add(value);
	return resolveThemeValue(vars[value]!, vars, seen);
}

function buildThemeFromJson(
	json: RawThemeJson,
	colorMode: "truecolor" | "256color",
	sourcePath?: string,
): Theme {
	const vars = json.vars ?? {};
	const fgColors: Record<string, string | number> = {};
	const bgColors: Record<string, string | number> = {};
	for (const [token, raw] of Object.entries(json.colors)) {
		const resolved = resolveThemeValue(raw, vars);
		if (THEME_BG_TOKENS.has(token)) {
			bgColors[token] = resolved;
		} else {
			fgColors[token] = resolved;
		}
	}
	return new Theme(
		fgColors as Record<ThemeColor, string | number>,
		bgColors as Record<ThemeBg, string | number>,
		colorMode,
		{
			name: json.name,
			sourcePath,
			appearance: json.appearance,
		},
	);
}

export function loadPackTheme(colorMode: "truecolor" | "256color" = "truecolor"): Theme {
	const manifest = loadPackManifest();
	const themeRel = manifest.pi?.themes?.[0];
	if (!themeRel) {
		throw new Error("package.json#pi.themes does not declare a theme");
	}
	const themePath = resolve(REPO_ROOT, themeRel);
	const raw = JSON.parse(readFileSync(themePath, "utf8")) as RawThemeJson;
	return buildThemeFromJson(raw, colorMode, themePath);
}

export function loadBuiltinTheme(
	name: "dark" | "light",
	colorMode: "truecolor" | "256color" = "truecolor",
): Theme {
	const pkgDir = getPackageDir();
	const candidates = [
		join(pkgDir, "dist", "modes", "interactive", "theme", `${name}.json`),
		join(pkgDir, "src", "modes", "interactive", "theme", `${name}.json`),
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			const raw = JSON.parse(readFileSync(candidate, "utf8")) as RawThemeJson;
			return buildThemeFromJson({ ...raw, name }, colorMode, candidate);
		}
	}
	// Fallback if built-in theme JSON path changes in a future Pi release.
	const manifest = loadPackManifest();
	const themeRel = manifest.pi?.themes?.[0] ?? "./themes/sakura-macaron.json";
	const base = JSON.parse(readFileSync(resolve(REPO_ROOT, themeRel), "utf8")) as RawThemeJson;
	return buildThemeFromJson(
		{
			...base,
			name,
			appearance: name,
		},
		colorMode,
	);
}

export function createAltTheme(colorMode: "truecolor" | "256color" = "truecolor"): Theme {
	const manifest = loadPackManifest();
	const themeRel = manifest.pi?.themes?.[0] ?? "./themes/sakura-macaron.json";
	const base = JSON.parse(readFileSync(resolve(REPO_ROOT, themeRel), "utf8")) as RawThemeJson;
	const altVars: Record<string, string> = {
		bg: "#0B1622",
		surface: "#122234",
		surfaceRaised: "#1D3550",
		text: "#E8F6FF",
		textSoft: "#B8D8EE",
		muted: "#7FA4C0",
		dim: "#5C7B96",
		sakura: "#00D1FF",
		petal: "#67E8F9",
		peach: "#FF9E00",
		lavender: "#818CF8",
		sky: "#38BDF8",
		mint: "#34D399",
		butter: "#FACC15",
		coral: "#FB7185",
		border: "#3B82F6",
		borderMuted: "#2563EB",
		plum: "#1E3A5F",
	};
	const altColors: Record<string, string | number> = {
		...base.colors,
		bashMode: "peach",
	};
	return buildThemeFromJson(
		{
			name: "cyber-ocean-alt",
			appearance: "dark",
			vars: altVars,
			colors: altColors,
		},
		colorMode,
	);
}

export function createNoColorTheme(): Theme {
	const base = loadPackTheme("256color");
	const identity = (text: string): string => text;
	const overrides: Record<string, unknown> = {
		name: "no-color",
		getColorMode: () => "none",
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		style: (text: string) => text,
		bold: identity,
		italic: identity,
		underline: identity,
		inverse: identity,
		strikethrough: identity,
		getFgAnsi: () => "",
		getBgAnsi: () => "",
		getThinkingBorderColor: () => identity,
		getBashModeBorderColor: () => identity,
	};
	for (const [key, value] of Object.entries(overrides)) {
		Object.defineProperty(base, key, {
			value,
			writable: true,
			configurable: true,
		});
	}
	return base;
}

export function initPackGlobalTheme(_agentDir?: string): void {
	const manifest = loadPackManifest();
	const themeRel = manifest.pi?.themes?.[0] ?? "./themes/sakura-macaron.json";
	const sourceThemePath = resolve(REPO_ROOT, themeRel);

	// Stage the theme in an ephemeral temp dir so caller agentDirs are NEVER mutated
	// (preserving read-only 0o500 and nonexistent lazy-mkdir F4 tests).
	const stagingDir = mkdtempSync(join(tmpdir(), "sakura-e2e-theme-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const themesDir = join(stagingDir, "themes");
		mkdirSync(themesDir, { recursive: true });
		copyFileSync(sourceThemePath, join(themesDir, "sakura-macaron.json"));
		process.env.PI_CODING_AGENT_DIR = stagingDir;
		// Always pass enableWatcher = false so Pi never opens an fs.watch handle.
		initTheme("sakura-macaron", false);
		globalThemeInitialized = true;
	} finally {
		if (prevAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}
		rmSync(stagingDir, { recursive: true, force: true });
	}
}

function ensureGlobalThemeInitialized(): void {
	if (!globalThemeInitialized) {
		initPackGlobalTheme();
	}
}

export function createDefaultKeybindings(
	userBindings?: KeybindingsConfig | Record<string, string | string[]>,
): KeybindingsManager {
	const definitions: KeybindingDefinitions = {
		...TUI_KEYBINDINGS,
		"app.interrupt": { defaultKeys: "escape" },
		"app.clear": { defaultKeys: "ctrl+c" },
		"app.exit": { defaultKeys: "ctrl+d" },
		"app.tools.expand": { defaultKeys: "ctrl+o" },
		"app.message.copy": { defaultKeys: "ctrl+x" },
		"app.message.followUp": { defaultKeys: "alt+enter" },
		"app.clipboard.pasteImage": { defaultKeys: "ctrl+v" },
		"app.thinking.cycle": { defaultKeys: "shift+tab" },
		"app.models.save": { defaultKeys: "ctrl+s" },
	};
	return new KeybindingsManager(definitions, userBindings as KeybindingsConfig | undefined);
}

export async function withCustomKeybindings<T>(
	bindings: KeybindingsConfig | Record<string, string | string[]>,
	fn: (kb: KeybindingsManager) => T | Promise<T>,
): Promise<T> {
	const custom = createDefaultKeybindings(bindings);
	const frame = pushKeybindingsFrame(custom);
	customKeybindingsDepth += 1;
	try {
		return await fn(custom);
	} finally {
		customKeybindingsDepth = Math.max(0, customKeybindingsDepth - 1);
		releaseKeybindingsFrame(frame, true);
	}
}

export interface FakeClock {
	now(): number;
	perfNow(): number;
	tick(ms: number): void;
	step(totalMs: number, stepMs?: number): void;
	restore(): void;
}

export function useFakeClock(t: TestContext, opts?: { startEpoch?: number }): FakeClock {
	const startEpoch = opts?.startEpoch ?? Date.UTC(2026, 11, 2, 12, 0, 0);
	const originPerf = performance.now();
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: startEpoch });
	const originEpoch = Date.now();
	const perfMock = t.mock.method(performance, "now", () => originPerf + (Date.now() - originEpoch));
	let restored = false;

	const restore = (): void => {
		if (restored) return;
		restored = true;
		perfMock.mock.restore();
		t.mock.timers.reset();
	};

	t.after(restore);

	return {
		now: () => Date.now(),
		perfNow: () => performance.now(),
		tick(ms: number): void {
			if (!Number.isFinite(ms) || ms <= 0) return;
			t.mock.timers.tick(ms);
		},
		step(totalMs: number, stepMs = 50): void {
			if (!Number.isFinite(totalMs) || totalMs <= 0) return;
			const stride = Number.isFinite(stepMs) && stepMs > 0 ? Math.max(1, Math.floor(stepMs)) : 50;
			let remaining = totalMs;
			while (remaining > 0) {
				const delta = Math.min(stride, remaining);
				t.mock.timers.tick(delta);
				remaining -= delta;
			}
		},
		restore,
	};
}

export type UiMethodName =
	| "setHeader"
	| "setFooter"
	| "setWidget"
	| "setEditorComponent"
	| "getEditorComponent"
	| "setWorkingMessage"
	| "setWorkingIndicator"
	| "setWorkingVisible"
	| "setHiddenThinkingLabel"
	| "notify"
	| "setStatus"
	| "custom";

export interface PiModelInfo {
	provider: string;
	id: string;
	name?: string;
	contextWindow?: number;
	[key: string]: unknown;
}

export interface ContextUsageInfo {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export interface PiHostOptions {
	extensions?: "all" | readonly PackExtensionKey[];
	agentDir?: string;
	cwd?: string;
	mode?: "tui" | "rpc" | "print" | "json" | undefined;
	hasUI?: boolean;
	theme?: Theme;
	terminal?: { rows?: number; columns?: number };
	model?: PiModelInfo | undefined;
	thinkingLevel?: string;
	trusted?: boolean;
	idle?: boolean;
	omitIsIdle?: boolean;
	settings?: Record<string, unknown>;
	omitGetSettings?: boolean;
	gitBranch?: string | null;
	extensionStatuses?: Record<string, string>;
	keybindings?: KeybindingsManager;
	env?: Record<string, string | undefined>;
	uiThrows?: Partial<Record<UiMethodName, boolean>>;
	contextUsage?: ContextUsageInfo | undefined;
}

export interface ModalHandle {
	readonly component: Component & {
		handleInput?(data: string): void;
		handleMouse?(ev: TuiMouseEvent): TuiMouseEventResult | undefined;
		dispose?(): void;
	};
	render(width: number): readonly string[];
	sendKey(data: string): void;
	sendMouse(event: Partial<TuiMouseEvent>): TuiMouseEventResult | undefined;
	invalidate(): void;
	isClosed(): boolean;
	close(result?: unknown): void;
	readonly settled: Promise<void>;
}

export interface NotificationRecord {
	message: string;
	type: "info" | "warning" | "error";
}

export interface ToolExecutionBuilderOptions {
	toolName?: string;
	name?: string;
	toolCallId?: string;
	args?: Record<string, unknown>;
	toolDefinition?: ToolRenderers | ToolDefinition<any, any, any>;
	useBashToolDefinition?: boolean;
	options?: {
		showImages?: boolean;
		imageWidthCells?: number;
		outputPad?: number;
	};
	cwd?: string;
	started?: boolean;
	argsComplete?: boolean;
	result?: {
		content: Array<{
			type: string;
			text?: string;
			data?: string;
			mimeType?: string;
		}>;
		details?: unknown;
		isError: boolean;
		durationMs?: number;
	};
	isPartial?: boolean;
	expanded?: boolean;
}

export interface AssistantMessageInput {
	text?: string;
	thinking?: string;
	content?: Array<Record<string, unknown>>;
	stopReason?: string;
	usage?: Record<string, unknown>;
	[key: string]: unknown;
}

interface RegisteredCommand {
	name: string;
	description?: string;
	getArgumentCompletions?: (prefix: string) => unknown;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
}

interface RegisteredMarkdownTransformer {
	extensionKey: string;
	transformer: MarkdownTransformer;
	messageTypes: readonly string[];
}

type DisposableComponent = Component & { dispose?(): void };

export interface PiHostDriver {
	readonly agentDir: string;
	readonly cwd: string;
	readonly loadedExtensions: readonly string[];
	readonly tui: TUI & {
		terminal: { rows: number; columns: number };
		requestRenderCount: number;
		invalidateCount: number;
	};
	readonly api: ExtensionAPI;
	readonly ctx: ExtensionCommandContext;
	readonly footerData: ReadonlyFooterDataProvider;
	readonly keybindings: KeybindingsManager;

	readonly notifications: NotificationRecord[];
	readonly emittedEvents: Array<{ event: string; payload: unknown }>;
	readonly workingMessageCalls: Array<string | undefined>;
	readonly workingIndicatorCalls: Array<{ frames?: string[]; intervalMs?: number } | undefined>;
	readonly workingVisibleCalls: boolean[];
	readonly hiddenThinkingLabelCalls: Array<string | undefined>;
	readonly widgetCalls: Array<{ key: string; action: "set" | "clear" }>;

	readonly workingMessage: string | undefined;
	readonly workingIndicator: { frames?: string[]; intervalMs?: number } | undefined;
	readonly workingVisible: boolean | undefined;
	readonly hiddenThinkingLabel: string | undefined;
	readonly headerComponent: DisposableComponent | undefined;
	readonly headerFactory: unknown;
	readonly headerCalls: number;
	readonly footerComponent: DisposableComponent | undefined;
	readonly footerFactory: unknown;
	readonly footerCalls: number;
	readonly editorFactory: unknown;
	readonly editorCalls: number;
	readonly activeModal: ModalHandle | undefined;
	readonly toolRendererCount: number;
	readonly markdownTransformerCount: number;

	getWidget(key: string): DisposableComponent | undefined;
	getWidgetKeys(): string[];
	getRegisteredCommands(): string[];

	emit(event: string, payload?: Record<string, unknown>): Promise<unknown[]>;
	startSession(reason?: "startup" | "reload" | "new" | "resume" | "fork"): Promise<unknown[]>;
	shutdownSession(reason?: "quit" | "reload" | "new" | "resume" | "fork"): Promise<unknown[]>;

	runCommand(name: string, args?: string): Promise<void>;
	openCommandModal(name: string, args?: string): Promise<ModalHandle>;
	getCompletions(
		name: string,
		prefix: string,
	): Promise<Array<{ value: string; label?: string; description?: string }> | null>;

	switchTheme(nextTheme: Theme): void;
	setCwd(nextCwd: string): void;
	setModel(nextModel: PiModelInfo | undefined): void;
	setThinkingLevel(level: string): void;
	setContextUsage(usage: ContextUsageInfo | undefined): void;
	setTrusted(trusted: boolean): void;
	setIdle(idle: boolean): void;
	setTerminalSize(columns: number, rows: number): void;
	emitBranchChange(nextBranch: string | null): void;
	setExtensionStatus(key: string, text: string | undefined): void;
	addSessionEntry(entry: Record<string, unknown>): void;
	clearSessionEntries(): void;
	setLeafId(id: string | null): void;
	setSessionId(id: string): void;
	abort(): void;
	resetAbort(): void;

	resolveToolRenderer(
		toolName: string,
		base?: () => ToolRenderers | ToolDefinition<any, any, any> | undefined,
	): ToolRenderers | ToolDefinition<any, any, any> | undefined;
	applyMarkdownTransformers(
		markdown: string,
		opts?: Partial<MarkdownTransformContext>,
	): string;

	renderHeader(width: number): readonly string[];
	renderFooter(width: number): readonly string[];
	renderWidget(key: string, width: number): readonly string[];

	createEditor(opts?: { text?: string }): CustomEditor & {
		render(width: number): readonly string[];
		handleInput(data: string): void;
		handleMouse?(ev: TuiMouseEvent): TuiMouseEventResult | undefined;
		invalidate(): void;
	};
	createUserMessage(
		text: string,
		opts?: { outputPad?: number; messageId?: string; timestamp?: string },
	): UserMessageComponent;
	createAssistantMessage(
		message?: AssistantMessageInput,
		opts?: {
			hideThinkingBlock?: boolean;
			hiddenThinkingLabel?: string;
			outputPad?: number;
			isStreaming?: boolean;
		},
	): AssistantMessageComponent;
	createToolExecution(opts?: ToolExecutionBuilderOptions): ToolExecutionComponent;
	createThinkingMarkdown(
		text: string,
		opts?: {
			messageType?: MarkdownTransformContext["messageType"];
			isStreaming?: boolean;
			paddingX?: number;
			paddingY?: number;
		},
	): Markdown;
	createSelector(
		kind: "model",
		opts?: { bordered?: boolean; models?: PiModelInfo[]; initialSearchInput?: string },
	): ModelSelectorComponent;
	createSelector(
		kind: "settings",
		opts?: { bordered?: boolean },
	): SettingsSelectorComponent;

	waitForCondition(
		predicate: () => boolean,
		opts?: { timeoutMs?: number; label?: string },
	): Promise<void>;

	dispose(): Promise<void>;
}

// Pi 1.11 added the link URL setting. Keep both fixtures checked against older hosts too.
function buildDefaultSettingsConfig(
	currentThemeName: string,
	currentModel?: PiModelInfo,
): SettingsConfig & { showLinkUrls: boolean } {
	const typedModel = currentModel as SettingsConfig["currentModel"];
	return {
		autoCompact: true,
		defaultModel: currentModel ? `${currentModel.provider}/${currentModel.id}` : "anthropic/claude-sonnet-4-6",
		currentModel: typedModel,
		availableDefaultModels: typedModel ? [typedModel] : [],
		showImages: true,
		imageWidthCells: 60,
		autoResizeImages: true,
		blockImages: false,
		enableSkillCommands: true,
		steeringMode: "one-at-a-time",
		followUpMode: "one-at-a-time",
		transport: "sse",
		sessionShareDestination: "gist",
		httpIdleTimeoutMs: 60_000,
		cacheWarmingMode: "off",
		thinkingLevel: "high",
		availableThinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		modelThinkingLevels: {},
		currentTheme: currentThemeName,
		terminalTheme: "dark",
		availableThemes: ["sakura-macaron", "dark", "light"],
		hideThinkingBlock: false,
		mermaidRenderingMode: "final",
		showLinkUrls: false,
		collapseChangelog: false,
		doubleEscapeAction: "tree",
		treeFilterMode: "default",
		showHardwareCursor: false,
		editorPaddingX: 1,
		outputPad: 0,
		autocompleteMaxVisible: 5,
		quietStartup: false,
		defaultProjectTrust: "ask",
		clearOnShrink: false,
		showTerminalProgress: true,
		tuiMode: "regular",
		fullscreenExitOutput: "transcript",
		fullscreenScrollbar: "auto",
		fullscreenCopyOnSelect: true,
		fullscreenWheelScrollLines: 3,
		warnings: { anthropicExtraUsage: true },
		notices: {
			cacheMisses: true,
			cacheWarming: true,
			compactionCosts: true,
			reasoningDrops: true,
		},
	};
}

function buildNoopSettingsCallbacks(): SettingsCallbacks & { onShowLinkUrlsChange: (show: boolean) => void } {
	const noop = (): void => {};
	return {
		onAutoCompactChange: noop,
		onShowImagesChange: noop,
		onImageWidthCellsChange: noop,
		onAutoResizeImagesChange: noop,
		onBlockImagesChange: noop,
		onEnableSkillCommandsChange: noop,
		onSteeringModeChange: noop,
		onFollowUpModeChange: noop,
		onTransportChange: noop,
		onSessionShareDestinationChange: noop,
		onHttpIdleTimeoutMsChange: noop,
		onCacheWarmingModeChange: noop,
		onModelThinkingLevelChange: noop,
		onModelThinkingLevelRemove: noop,
		onThemeChange: noop,
		onThemePreview: noop,
		onHideThinkingBlockChange: noop,
		onMermaidRenderingModeChange: noop,
		onShowLinkUrlsChange: noop,
		onCollapseChangelogChange: noop,
		onDoubleEscapeActionChange: noop,
		onTreeFilterModeChange: noop,
		onShowHardwareCursorChange: noop,
		onEditorPaddingXChange: noop,
		onOutputPadChange: noop,
		onAutocompleteMaxVisibleChange: noop,
		onQuietStartupChange: noop,
		onDefaultProjectTrustChange: noop,
		onClearOnShrinkChange: noop,
		onShowTerminalProgressChange: noop,
		onTuiModeChange: noop,
		onFullscreenExitOutputChange: noop,
		onFullscreenScrollbarChange: noop,
		onFullscreenCopyOnSelectChange: noop,
		onFullscreenWheelScrollLinesChange: noop,
		onWarningsChange: noop,
		onNoticeChange: noop,
		onCancel: noop,
	};
}

function stripOuterDynamicBorders(container: Container): void {
	if (container.children.length > 0 && container.children[0] instanceof DynamicBorder) {
		container.removeChild(container.children[0]);
	}
	if (
		container.children.length > 0 &&
		container.children[container.children.length - 1] instanceof DynamicBorder
	) {
		container.removeChild(container.children[container.children.length - 1]!);
	}
}

export async function createPiHost(options: PiHostOptions = {}): Promise<PiHostDriver> {
	// Capture pre-host prototype descriptors, own symbols, and global keybindings so
	// driver.dispose() (and init error recovery) restores exact pre-host state.
	const preHostPrototypes = capturePrototypesSnapshot();
	const prevGlobalKeybindings = getKeybindings();
	let globalKeybindingsSynced = false;
	let keybindingsFrame: KeybindingsStackFrame | undefined;
	const restoreGlobalKeybindings = (): void => {
		if (globalKeybindingsSynced && keybindingsFrame) {
			releaseKeybindingsFrame(keybindingsFrame, false);
		}
		globalKeybindingsSynced = false;
		keybindingsFrame = undefined;
	};
	const ownedSandboxes: TempSandbox[] = [];
	const envSnapshot = new Map<string, string | undefined>();
	const setEnvTracked = (key: string, value: string | undefined): void => {
		if (!envSnapshot.has(key)) {
			envSnapshot.set(key, process.env[key]);
		}
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	};

	const restoreTrackedEnv = (): void => {
		for (const [key, prev] of envSnapshot.entries()) {
			if (prev === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = prev;
			}
		}
		envSnapshot.clear();
	};

	const cleanupOwnedSandboxes = (): void => {
		for (const sb of ownedSandboxes.splice(0)) {
			sb.cleanup();
		}
	};

	try {
		let agentDir: string;
		if (options.agentDir !== undefined) {
			// NEVER mkdirSync caller-supplied agentDir (preserves read-only 0o500 and nonexistent lazy-mkdir F4 tests).
			agentDir = options.agentDir;
		} else {
			const agentSandbox = createTempSandbox("sakura-e2e-agent-");
			ownedSandboxes.push(agentSandbox);
			agentDir = agentSandbox.dir;
			mkdirSync(agentDir, { recursive: true });
		}

		let currentCwd: string;
		if (options.cwd !== undefined) {
			currentCwd = options.cwd;
		} else {
			const cwdSandbox = createTempSandbox("sakura-e2e-cwd-");
			ownedSandboxes.push(cwdSandbox);
			currentCwd = cwdSandbox.dir;
			mkdirSync(currentCwd, { recursive: true });
		}

		// Always isolate PI_CODING_AGENT_DIR to this driver's agentDir before applying caller env overrides.
		setEnvTracked("PI_CODING_AGENT_DIR", agentDir);
		if (options.env) {
			for (const [key, value] of Object.entries(options.env)) {
				setEnvTracked(key, value);
			}
		}

		// Initialize Pi's global theme singleton safely via ephemeral staging dir (never touches agentDir).
		initPackGlobalTheme();

		const hasExplicitMode = "mode" in options;
		const mode = hasExplicitMode ? options.mode : "tui";
		const hasUI =
			options.hasUI !== undefined ? options.hasUI : mode === undefined || mode === "tui" || mode === "rpc";

		let currentTheme: Theme = options.theme ?? loadPackTheme("truecolor");
		// Live Theme proxy matching Pi 1.7.0 interactive-mode.js (passed to header/footer/widget/custom factories),
		// while ctx.ui.theme continues returning currentTheme directly so F11 tests catch stale theme captures.
		const themeProxy = new Proxy({} as Theme, {
			get(_target, prop) {
				const value = Reflect.get(currentTheme, prop, currentTheme);
				return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(currentTheme) : value;
			},
			has(_target, prop) {
				return Reflect.has(currentTheme, prop);
			},
			ownKeys() {
				return Reflect.ownKeys(currentTheme);
			},
			getOwnPropertyDescriptor(_target, prop) {
				const desc = Reflect.getOwnPropertyDescriptor(currentTheme, prop);
				return desc ? { ...desc, configurable: true } : undefined;
			},
			getPrototypeOf() {
				return Object.getPrototypeOf(currentTheme);
			},
		});
		let currentModel: PiModelInfo | undefined =
			"model" in options
				? options.model
				: { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000 };
		let currentThinkingLevel = options.thinkingLevel ?? "high";
		let currentTrusted = options.trusted ?? true;
		let currentIdle = options.idle ?? true;
		let currentContextUsage: ContextUsageInfo | undefined = options.contextUsage;
		let currentGitBranch: string | null = options.gitBranch ?? null;
		let abortController = new AbortController();
		let toolsExpanded = false;
		let editorText = "";

		const settings: Record<string, unknown> = { ...options.settings };
		const keybindings: KeybindingsManager =
			options.keybindings ?? (customKeybindingsDepth > 0 ? getKeybindings() : createDefaultKeybindings());
		// Sync Pi TUI global keybindings manager (matching Pi 1.7.0 interactive-mode.js:478)
		// so SettingsList, keyHint("app.tools.expand", ...), modals, and editors share the active bindings.
		// Only push when keybindings differs from prevGlobalKeybindings so non-LIFO t.after() dispose
		// inside withCustomKeybindings(...) never re-installs expired custom keybindings.
		if (keybindings !== prevGlobalKeybindings) {
			keybindingsFrame = pushKeybindingsFrame(keybindings);
			globalKeybindingsSynced = true;
		}
		const uiThrows = options.uiThrows ?? {};

		const maybeThrowUi = (method: UiMethodName): void => {
			if (uiThrows[method]) {
				throw new Error(`Simulated UI failure in ${method}`);
			}
		};

		// Event listeners, commands, tool renderers, markdown transformers.
		const listeners = new Map<string, Set<(event: unknown, ctx: ExtensionContext) => unknown>>();
		const commands = new Map<string, RegisteredCommand>();
		const toolRenderers: Array<
			(
				toolName: string,
				next: () => ToolRenderers | ToolDefinition<any, any, any> | undefined,
			) => ToolRenderers | ToolDefinition<any, any, any> | undefined
		> = [];
		const markdownTransformers: RegisteredMarkdownTransformer[] = [];
		const eventBusHandlers = new Map<string, Set<(payload: unknown) => void>>();
		const flags = new Map<string, unknown>();

		const notifications: NotificationRecord[] = [];
		const emittedEvents: Array<{ event: string; payload: unknown }> = [];
		const workingMessageCalls: Array<string | undefined> = [];
		const workingIndicatorCalls: Array<{ frames?: string[]; intervalMs?: number } | undefined> = [];
		const workingVisibleCalls: boolean[] = [];
		const hiddenThinkingLabelCalls: Array<string | undefined> = [];
		const widgetCalls: Array<{ key: string; action: "set" | "clear" }> = [];

		let workingMessage: string | undefined;
		let workingIndicator: { frames?: string[]; intervalMs?: number } | undefined;
		let workingVisible: boolean | undefined;
		let hiddenThinkingLabel: string | undefined;
		let headerComponent: DisposableComponent | undefined;
		let headerFactory: ((tui: TUI, theme: Theme) => DisposableComponent) | undefined;
		let headerCalls = 0;
		let footerComponent: DisposableComponent | undefined;
		let footerFactory:
			| ((tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => DisposableComponent)
			| undefined;
		let footerCalls = 0;
		let editorFactory: ((tui: TUI, theme: EditorTheme, kb: KeybindingsManager) => unknown) | undefined;
		let editorCalls = 0;
		const widgets = new Map<string, DisposableComponent>();
		const trackedDisposables = new Set<{ dispose(): void }>();
		const extensionStatuses = new Map<string, string>(Object.entries(options.extensionStatuses ?? {}));
		const branchListeners = new Set<() => void>();
		const renderWaiters = new Set<() => void>();

		let sessionEntries: Array<Record<string, unknown>> = [];
		let leafId: string | null = null;
		let sessionId = `e2e-session-${Date.now()}`;
		let sessionName: string | undefined;
		let sessionActive = false;
		let disposed = false;
		let disposePromise: Promise<void> | undefined;
		let activePromptDepth = 0;
		let activePrompt: { kind: UIPromptKind; title?: string } | undefined;
		const openModals: Array<{ inner: ModalHandle; publicHandle: ModalHandle }> = [];
		const inFlightModalSettlements = new Set<Promise<void>>();
		let pendingModalResolve: ((handle: ModalHandle) => void) | undefined;
		let pendingModalReject: ((err: Error) => void) | undefined;

		const getActiveModal = (): ModalHandle | undefined => openModals[openModals.length - 1]?.publicHandle;

		const removeOpenModal = (target: ModalHandle): void => {
			for (let i = openModals.length - 1; i >= 0; i -= 1) {
				const entry = openModals[i]!;
				if (entry.inner === target || entry.publicHandle === target) {
					openModals.splice(i, 1);
					return;
				}
			}
		};

		const trackSettlement = (promise: Promise<unknown>): Promise<void> => {
			let tracked!: Promise<void>;
			tracked = promise.then(
				() => {
					inFlightModalSettlements.delete(tracked);
				},
				() => {
					inFlightModalSettlements.delete(tracked);
				},
			);
			inFlightModalSettlements.add(tracked);
			return tracked;
		};

		const terminal = {
			rows: options.terminal?.rows ?? 24,
			columns: options.terminal?.columns ?? 100,
		};

		const tui = {
			terminal,
			requestRenderCount: 0,
			invalidateCount: 0,
			requestRender(): void {
				tui.requestRenderCount += 1;
				for (const listener of Array.from(renderWaiters)) {
					listener();
				}
			},
			invalidate(): void {
				tui.invalidateCount += 1;
				headerComponent?.invalidate?.();
				footerComponent?.invalidate?.();
				for (const widget of widgets.values()) {
					widget.invalidate?.();
				}
				for (const entry of openModals) {
					entry.publicHandle.invalidate();
				}
			},
		} as unknown as TUI & {
			terminal: { rows: number; columns: number };
			requestRenderCount: number;
			invalidateCount: number;
		};

		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => currentGitBranch,
			getExtensionStatuses: () => extensionStatuses,
			getAvailableProviderCount: () => 1,
			onBranchChange(cb: () => void): () => void {
				branchListeners.add(cb);
				return () => {
					branchListeners.delete(cb);
				};
			},
		};

		const sessionManager = {
			getEntries: () => [...sessionEntries],
			getBranch: () => [...sessionEntries],
			getLeafId: () => leafId,
			getSessionId: () => sessionId,
			getEntryCount: () => sessionEntries.length,
			getCwd: () => currentCwd,
			getSessionName: () => sessionName,
		};

		const emit = async (event: string, payload?: Record<string, unknown>): Promise<unknown[]> => {
			const eventObj = payload ? { type: event, ...payload } : { type: event };
			emittedEvents.push({ event, payload: eventObj });
			if (event === "session_start") sessionActive = true;
			if (event === "session_shutdown") sessionActive = false;
			const set = listeners.get(event);
			if (!set || set.size === 0) return [];
			const results: unknown[] = [];
			// Snapshot the listeners before awaiting handlers that may register more.
			for (const handler of Array.from(set)) {
				results.push(await handler(eventObj, ctx));
			}
			return results;
		};

		const beginUiPrompt = async (kind: UIPromptKind, title?: string): Promise<void> => {
			activePromptDepth += 1;
			if (activePromptDepth === 1) {
				activePrompt = { kind, ...(title ? { title } : {}) };
				try {
					await emit("ui_prompt_start", {
						type: "ui_prompt_start",
						reason: "ui_prompt",
						kind,
						...(title ? { title } : {}),
					});
				} catch (err) {
					activePromptDepth = Math.max(0, activePromptDepth - 1);
					if (activePromptDepth === 0) {
						activePrompt = undefined;
					}
					throw err;
				}
			}
		};

		const endUiPrompt = async (kind: UIPromptKind, title?: string): Promise<void> => {
			activePromptDepth = Math.max(0, activePromptDepth - 1);
			if (activePromptDepth === 0) {
				const outer = activePrompt ?? { kind, ...(title ? { title } : {}) };
				activePrompt = undefined;
				await emit("ui_prompt_end", {
					type: "ui_prompt_end",
					reason: "ui_prompt",
					kind: outer.kind,
					...(outer.title ? { title: outer.title } : {}),
				});
			}
		};

		const resolveThemeByName = (name: string): Theme | undefined => {
			if (name === currentTheme.name) return currentTheme;
			const targetColorMode: "truecolor" | "256color" =
				currentTheme.getColorMode() === "256color" ? "256color" : "truecolor";
			if (name === "sakura-macaron") return loadPackTheme(targetColorMode);
			if (name === "dark" || name === "light") return loadBuiltinTheme(name, targetColorMode);
			if (name === "cyber-ocean-alt") return createAltTheme(targetColorMode);
			if (name === "no-color") return createNoColorTheme();
			return undefined;
		};

		const runSimpleUiPrompt = <T>(kind: UIPromptKind, title: string, result: T): Promise<T> => {
			const promptPromise = (async (): Promise<T> => {
				await beginUiPrompt(kind, title);
				try {
					return result;
				} finally {
					await endUiPrompt(kind, title);
				}
			})();
			trackSettlement(promptPromise);
			return promptPromise;
		};

		const ui: ExtensionUIContext = {
			get theme(): Theme {
				return currentTheme;
			},
			getAllThemes: () => [
				{ name: "sakura-macaron", path: resolve(REPO_ROOT, "themes/sakura-macaron.json") },
				{ name: "dark", path: undefined },
				{ name: "light", path: undefined },
			],
			getTheme: (name: string): Theme | undefined => resolveThemeByName(name),
			setTheme: (next: string | Theme): { success: boolean; error?: string } => {
				if (typeof next === "string") {
					const resolved = resolveThemeByName(next);
					if (!resolved) {
						return { success: false, error: `Theme "${next}" not found` };
					}
					currentTheme = resolved;
				} else {
					currentTheme = next;
				}
				tui.invalidate();
				tui.requestRender();
				return { success: true };
			},
			setHeader(factory: ((tui: TUI, theme: Theme) => DisposableComponent) | undefined): void {
				maybeThrowUi("setHeader");
				headerCalls += 1;
				headerComponent?.dispose?.();
				headerComponent = undefined;
				headerFactory = factory;
				if (factory) {
					headerComponent = factory(tui, themeProxy);
				}
				tui.requestRender();
			},
			setFooter(
				factory: ((tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => DisposableComponent) | undefined,
			): void {
				maybeThrowUi("setFooter");
				footerCalls += 1;
				// Pi disposes the previous footer BEFORE creating the replacement footer.
				footerComponent?.dispose?.();
				footerComponent = undefined;
				footerFactory = factory;
				if (factory) {
					footerComponent = factory(tui, themeProxy, footerData);
				}
				tui.requestRender();
			},
			setWidget(
				key: string,
				content: string[] | ((tui: TUI, theme: Theme) => DisposableComponent) | undefined,
				_options?: ExtensionWidgetOptions,
			): void {
				maybeThrowUi("setWidget");
				const prev = widgets.get(key);
				if (prev) {
					prev.dispose?.();
					widgets.delete(key);
				}
				if (content === undefined) {
					widgetCalls.push({ key, action: "clear" });
				} else if (typeof content === "function") {
					widgets.set(key, content(tui, themeProxy));
					widgetCalls.push({ key, action: "set" });
				} else if (Array.isArray(content)) {
					const lines = [...content];
					widgets.set(key, {
						render: () => lines,
						invalidate: () => {},
					});
					widgetCalls.push({ key, action: "set" });
				}
				tui.requestRender();
			},
			setEditorComponent(factory: ReturnType<ExtensionUIContext["getEditorComponent"]>): void {
				maybeThrowUi("setEditorComponent");
				editorCalls += 1;
				editorFactory = factory as unknown as typeof editorFactory;
				tui.requestRender();
			},
			getEditorComponent(): ReturnType<ExtensionUIContext["getEditorComponent"]> {
				maybeThrowUi("getEditorComponent");
				return editorFactory as unknown as ReturnType<ExtensionUIContext["getEditorComponent"]>;
			},
			setWorkingMessage(message?: string): void {
				maybeThrowUi("setWorkingMessage");
				workingMessage = message;
				workingMessageCalls.push(message);
				tui.requestRender();
			},
			setWorkingIndicator(indicator?: WorkingIndicatorOptions): void {
				maybeThrowUi("setWorkingIndicator");
				workingIndicator = indicator;
				workingIndicatorCalls.push(indicator);
				tui.requestRender();
			},
			setWorkingVisible(visible: boolean): void {
				maybeThrowUi("setWorkingVisible");
				workingVisible = visible;
				workingVisibleCalls.push(visible);
				tui.requestRender();
			},
			setHiddenThinkingLabel(label?: string): void {
				maybeThrowUi("setHiddenThinkingLabel");
				hiddenThinkingLabel = label;
				hiddenThinkingLabelCalls.push(label);
				tui.requestRender();
			},
			notify(message: string, type?: "info" | "warning" | "error"): void {
				maybeThrowUi("notify");
				notifications.push({ message, type: type ?? "info" });
			},
			setStatus(key: string, text: string | undefined): void {
				maybeThrowUi("setStatus");
				if (text === undefined) {
					extensionStatuses.delete(key);
				} else {
					extensionStatuses.set(key, text);
				}
				tui.requestRender();
			},
			async custom<T>(
				factory: (
					tui: TUI,
					theme: Theme,
					keybindings: CodingAgentKeybindingsManager,
					done: (result: T) => void,
				) => DisposableComponent | Promise<DisposableComponent>,
				_customOpts?: Record<string, unknown>,
			): Promise<T> {
				maybeThrowUi("custom");
				let resolveSettled!: () => void;
				const settled = new Promise<void>((res) => {
					resolveSettled = res;
				});
				let settledResolved = false;
				const finishSettled = (): void => {
					if (settledResolved) return;
					settledResolved = true;
					inFlightModalSettlements.delete(settled);
					resolveSettled();
				};
				inFlightModalSettlements.add(settled);

				try {
					await beginUiPrompt("custom");
				} catch (err) {
					finishSettled();
					if (pendingModalReject) {
						const reject = pendingModalReject;
						pendingModalResolve = undefined;
						pendingModalReject = undefined;
						reject(err instanceof Error ? err : new Error(String(err)));
					}
					throw err;
				}

				let closed = false;
				let endPromptDispatched = false;
				let componentDisposed = false;
				let handle: ModalHandle | undefined;
				let component: ModalHandle["component"] | undefined;
				let resolveCustom!: (value: T) => void;
				const customPromise = new Promise<T>((res) => {
					resolveCustom = res;
				});

				const disposeComponent = (): void => {
					if (componentDisposed || !component) return;
					componentDisposed = true;
					try {
						component.dispose?.();
					} catch {
						// Ignore component dispose errors (matching Pi 1.7.0 showExtensionCustom).
					}
				};

				const dispatchEndUiPrompt = (): Promise<void> => {
					if (endPromptDispatched) return Promise.resolve();
					endPromptDispatched = true;
					return endUiPrompt("custom").catch(() => {});
				};

				if (disposed) {
					closed = true;
					await dispatchEndUiPrompt();
					finishSettled();
					return undefined as T;
				}

				const done = (result: T): void => {
					if (closed) return;
					closed = true;
					if (handle) {
						removeOpenModal(handle);
					}
					disposeComponent();
					void dispatchEndUiPrompt().finally(() => {
						resolveCustom(result);
						finishSettled();
					});
				};

				const modalKeybindings = getKeybindings() as unknown as CodingAgentKeybindingsManager;
				try {
					component = (await factory(tui, themeProxy, modalKeybindings, done)) as ModalHandle["component"];
				} catch (err) {
					closed = true;
					disposeComponent();
					await dispatchEndUiPrompt();
					finishSettled();
					if (pendingModalReject) {
						const reject = pendingModalReject;
						pendingModalResolve = undefined;
						pendingModalReject = undefined;
						reject(err instanceof Error ? err : new Error(String(err)));
					}
					throw err;
				}

				if (disposed && !closed) {
					done(undefined as T);
				}

				if (closed) {
					disposeComponent();
				}

				const mounted = component;
				handle = {
					component: mounted,
					render(width: number): readonly string[] {
						return mounted.render(width);
					},
					sendKey(data: string): void {
						mounted.handleInput?.(data);
					},
					sendMouse(event: Partial<TuiMouseEvent>): TuiMouseEventResult | undefined {
						return mounted.handleMouse?.(makeMouseEvent(event));
					},
					invalidate(): void {
						mounted.invalidate();
					},
					isClosed(): boolean {
						return closed;
					},
					close(result?: unknown): void {
						done(result as T);
					},
					settled,
				};

				if (!closed) {
					openModals.push({ inner: handle, publicHandle: handle });
				}
				if (pendingModalResolve) {
					const resolveWaiter = pendingModalResolve;
					pendingModalResolve = undefined;
					pendingModalReject = undefined;
					resolveWaiter(handle);
				}

				return customPromise;
			},
			select(title: string, items: string[], _opts?: ExtensionUIDialogOptions): Promise<string | undefined> {
				return runSimpleUiPrompt("select", title, items[0]);
			},
			confirm(title: string, _message: string, _opts?: ExtensionUIDialogOptions): Promise<boolean> {
				return runSimpleUiPrompt("confirm", title, false);
			},
			input(title: string, _placeholder?: string, _opts?: ExtensionUIDialogOptions): Promise<string | undefined> {
				return runSimpleUiPrompt("input", title, undefined);
			},
			editor(title: string, prefill?: string): Promise<string | undefined> {
				return runSimpleUiPrompt("editor", title, prefill);
			},
			onTerminalInput: () => () => {},
			setTitle: () => {},
			pasteToEditor: (text: string) => {
				editorText += text;
			},
			setEditorText: (text: string) => {
				editorText = text;
			},
			getEditorText: () => editorText,
			getToolsExpanded: () => toolsExpanded,
			setToolsExpanded: (expanded: boolean) => {
				toolsExpanded = expanded;
			},
			addAutocompleteProvider: () => () => {},
		} as unknown as ExtensionUIContext;

		const ctxBase: Record<string, unknown> = {
			ui,
			get mode() {
				return mode;
			},
			get hasUI() {
				return hasUI;
			},
			get cwd() {
				return currentCwd;
			},
			sessionManager,
			get model() {
				return currentModel;
			},
			scopedModels: [],
			get thinkingLevel() {
				return currentThinkingLevel;
			},
			isProjectTrusted: () => currentTrusted,
			get signal() {
				return abortController.signal;
			},
			abort: () => {
				abortController.abort();
			},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => currentContextUsage,
			compact: async () => {},
			getSystemPrompt: () => "",
			getSystemPromptOptions: () => ({}),
			waitForIdle: async () => {},
			newSession: async () => ({ cancelled: false }),
			fork: async () => ({ cancelled: false }),
			navigateTree: async () => ({ cancelled: false }),
			switchSession: async () => ({ cancelled: false }),
			reload: async () => {},
		};
		if (!options.omitIsIdle) {
			ctxBase.isIdle = () => currentIdle;
		}
		const ctx = ctxBase as unknown as ExtensionCommandContext;

		const createExtensionApi = (extensionKey: string): ExtensionAPI => {
			const apiObj: Record<string, unknown> = {
				on(event: string, handler: (ev: unknown, c: ExtensionContext) => unknown): () => void {
					let set = listeners.get(event);
					if (!set) {
						set = new Set();
						listeners.set(event, set);
					}
					set.add(handler);
					return () => {
						set?.delete(handler);
					};
				},
				registerCommand(name: string, cmdOpts: Omit<RegisteredCommand, "name">): void {
					commands.set(name, { name, ...cmdOpts });
				},
				registerToolRenderer(
					resolver: (
						toolName: string,
						next: () => ToolRenderers | ToolDefinition<any, any, any> | undefined,
					) => ToolRenderers | ToolDefinition<any, any, any> | undefined,
				): void {
					toolRenderers.push(resolver);
				},
				registerMarkdownTransformer(
					transformer: MarkdownTransformer,
					mdOpts?: { messageTypes?: readonly string[] },
				): void {
					const types = mdOpts?.messageTypes ?? ["user", "assistant", "assistant-thinking"];
					const existingIdx = markdownTransformers.findIndex((entry) => entry.extensionKey === extensionKey);
					const record: RegisteredMarkdownTransformer = {
						extensionKey,
						transformer,
						messageTypes: [...types],
					};
					if (existingIdx >= 0) {
						markdownTransformers[existingIdx] = record;
					} else {
						markdownTransformers.push(record);
					}
				},
				getThinkingLevel: () => currentThinkingLevel,
				setThinkingLevel: (level: string) => {
					currentThinkingLevel = level;
				},
				getCommands: () => [...commands.values()].map((c) => ({ name: c.name, description: c.description })),
				setSessionName: (name: string) => {
					sessionName = name;
				},
				getSessionName: () => sessionName,
				registerFlag: (name: string, flagOpts?: { default?: unknown }) => {
					if (flagOpts && "default" in flagOpts) {
						flags.set(name, flagOpts.default);
					}
				},
				getFlag: (name: string) => flags.get(name),
				registerMessageRenderer: () => {},
				registerEntryRenderer: () => {},
				registerTool: () => {},
				registerShortcut: () => {},
				sendMessage: () => {},
				sendUserMessage: () => {},
				appendEntry: () => {},
				setLabel: () => {},
				getActiveTools: () => [],
				getAllTools: () => [],
				setActiveTools: () => {},
				setModel: async () => true,
				events: {
					on(name: string, fn: (payload: unknown) => void): () => void {
						let set = eventBusHandlers.get(name);
						if (!set) {
							set = new Set();
							eventBusHandlers.set(name, set);
						}
						set.add(fn);
						return () => {
							set?.delete(fn);
						};
					},
					emit(name: string, payload: unknown): void {
						for (const fn of eventBusHandlers.get(name) ?? []) {
							fn(payload);
						}
					},
				},
			};
			if (!options.omitGetSettings) {
				apiObj.getSettings = () => ({ ...settings });
			}
			return apiObj as unknown as ExtensionAPI;
		};

		const hostApi = createExtensionApi("host");

		// Dynamically import selected extensions ONLY via package.json#pi.extensions.
		const extensionPaths = resolvePackExtensionPaths(options.extensions ?? "all");
		const loadedExtensions: string[] = [];
		for (const extPath of extensionPaths) {
			const extKeyMatch = /extensions\/([^/]+)\/index\.ts$/.exec(extPath);
			const extKey = extKeyMatch ? extKeyMatch[1]! : extPath;
			const mod = (await import(pathToFileURL(extPath).href)) as {
				default?: (api: ExtensionAPI) => void | Promise<void>;
			};
			const extensionFactory = mod.default;
			if (typeof extensionFactory !== "function") {
				assert.fail(`Extension entry point ${extPath} must export a default function`);
			}
			await extensionFactory(createExtensionApi(extKey));
			loadedExtensions.push(extKey);
		}

		const resolveToolRenderer = (
			toolName: string,
			base?: () => ToolRenderers | ToolDefinition<any, any, any> | undefined,
		): ToolRenderers | ToolDefinition<any, any, any> | undefined => {
			let index = 0;
			const next = (): ToolRenderers | ToolDefinition<any, any, any> | undefined => {
				if (index >= toolRenderers.length) {
					return base ? base() : undefined;
				}
				const resolver = toolRenderers[index++]!;
				return resolver(toolName, next);
			};
			return next();
		};

		const getWrappedMarkdownTransformers = (): MarkdownTransformer[] =>
			markdownTransformers.map(
				(entry) => (md: string, mdCtx: MarkdownTransformContext) =>
					entry.messageTypes.includes(mdCtx.messageType) ? entry.transformer(md, mdCtx) : md,
			);

		const applyMarkdownTransformers = (
			markdown: string,
			mdOpts?: Partial<MarkdownTransformContext>,
		): string => {
			const context: MarkdownTransformContext = {
				messageType: mdOpts?.messageType ?? "assistant-thinking",
				availableWidth: mdOpts?.availableWidth ?? 80,
				isStreaming: mdOpts?.isStreaming ?? false,
				...(mdOpts?.messageId !== undefined ? { messageId: mdOpts.messageId } : {}),
				...(mdOpts?.timestamp !== undefined ? { timestamp: mdOpts.timestamp } : {}),
			};
			let current = markdown;
			for (const entry of markdownTransformers) {
				if (!entry.messageTypes.includes(context.messageType)) continue;
				try {
					const transformed = entry.transformer(current, context);
					if (typeof transformed === "string") {
						current = transformed;
					}
				} catch {
					// Match Pi 1.7.0 markdown-transform.js: catch throwing transformer and preserve previous markdown.
				}
			}
			return current;
		};

		const getCommandOrThrow = (rawName: string): RegisteredCommand => {
			const clean = rawName.startsWith("/") ? rawName.slice(1) : rawName;
			const cmd = commands.get(clean);
			if (!cmd) {
				throw new Error(
					`Command "/${clean}" is not registered. Registered commands: ${[...commands.keys()].map((k) => `/${k}`).join(", ") || "(none)"}`,
				);
			}
			return cmd;
		};

		const driver: PiHostDriver = {
			agentDir,
			get cwd() {
				return currentCwd;
			},
			loadedExtensions,
			tui,
			api: hostApi,
			ctx,
			footerData,
			get keybindings() {
				return getKeybindings();
			},

			notifications,
			emittedEvents,
			workingMessageCalls,
			workingIndicatorCalls,
			workingVisibleCalls,
			hiddenThinkingLabelCalls,
			widgetCalls,

			get workingMessage() {
				return workingMessage;
			},
			get workingIndicator() {
				return workingIndicator;
			},
			get workingVisible() {
				return workingVisible;
			},
			get hiddenThinkingLabel() {
				return hiddenThinkingLabel;
			},
			get headerComponent() {
				return headerComponent;
			},
			get headerFactory() {
				return headerFactory;
			},
			get headerCalls() {
				return headerCalls;
			},
			get footerComponent() {
				return footerComponent;
			},
			get footerFactory() {
				return footerFactory;
			},
			get footerCalls() {
				return footerCalls;
			},
			get editorFactory() {
				return editorFactory;
			},
			get editorCalls() {
				return editorCalls;
			},
			get activeModal() {
				return getActiveModal();
			},
			get toolRendererCount() {
				return toolRenderers.length;
			},
			get markdownTransformerCount() {
				return markdownTransformers.length;
			},

			getWidget: (key: string) => widgets.get(key),
			getWidgetKeys: () => [...widgets.keys()],
			getRegisteredCommands: () => [...commands.keys()],

			emit,
			startSession: (reason = "startup") => emit("session_start", { type: "session_start", reason }),
			shutdownSession: (reason = "quit") => emit("session_shutdown", { type: "session_shutdown", reason }),

			async runCommand(name: string, args = ""): Promise<void> {
				const cmd = getCommandOrThrow(name);
				await cmd.handler(args, ctx);
			},

			async openCommandModal(name: string, args = ""): Promise<ModalHandle> {
				const cmd = getCommandOrThrow(name);
				const currentTop = getActiveModal();
				if (pendingModalResolve || (currentTop && !currentTop.isClosed())) {
					throw new Error("A modal is already open in this PiHostDriver");
				}
				let resolveModal!: (handle: ModalHandle) => void;
				let rejectModal!: (err: Error) => void;
				const modalPromise = new Promise<ModalHandle>((res, rej) => {
					resolveModal = res;
					rejectModal = rej;
				});
				pendingModalResolve = resolveModal;
				pendingModalReject = rejectModal;

				const commandPromise = Promise.resolve().then(() => cmd.handler(args, ctx));
				trackSettlement(commandPromise);
				commandPromise.then(
					() => {
						if (pendingModalReject) {
							const rej = pendingModalReject;
							pendingModalResolve = undefined;
							pendingModalReject = undefined;
							rej(
								new Error(
									`Command "${`/${cmd.name} ${args}`.trim()}" finished without opening a ctx.ui.custom() modal`,
								),
							);
						}
					},
					(err) => {
						if (pendingModalReject) {
							const rej = pendingModalReject;
							pendingModalResolve = undefined;
							pendingModalReject = undefined;
							rej(err instanceof Error ? err : new Error(String(err)));
						}
					},
				);

				const innerHandle = await modalPromise;
				const wrappedSettled = Promise.all([innerHandle.settled, commandPromise]).then(() => undefined);
				trackSettlement(wrappedSettled);
				const wrappedHandle: ModalHandle = {
					...innerHandle,
					close(result?: unknown): void {
						removeOpenModal(wrappedHandle);
						innerHandle.close(result);
					},
					settled: wrappedSettled,
				};
				for (let i = openModals.length - 1; i >= 0; i -= 1) {
					if (openModals[i]!.inner === innerHandle) {
						openModals[i]!.publicHandle = wrappedHandle;
						break;
					}
				}
				return wrappedHandle;
			},

			async getCompletions(name: string, prefix: string) {
				const cmd = getCommandOrThrow(name);
				if (!cmd.getArgumentCompletions) return null;
				const res = await cmd.getArgumentCompletions(prefix);
				return (res as Array<{ value: string; label?: string; description?: string }> | null) ?? null;
			},

			switchTheme(nextTheme: Theme): void {
				currentTheme = nextTheme;
				tui.invalidate();
				tui.requestRender();
			},
			setCwd(nextCwd: string): void {
				currentCwd = nextCwd;
			},
			setModel(nextModel: PiModelInfo | undefined): void {
				currentModel = nextModel;
			},
			setThinkingLevel(level: string): void {
				currentThinkingLevel = level;
			},
			setContextUsage(usage: ContextUsageInfo | undefined): void {
				currentContextUsage = usage;
			},
			setTrusted(trusted: boolean): void {
				currentTrusted = trusted;
			},
			setIdle(idle: boolean): void {
				currentIdle = idle;
			},
			setTerminalSize(columns: number, rows: number): void {
				terminal.columns = columns;
				terminal.rows = rows;
				tui.invalidate();
				tui.requestRender();
			},
			emitBranchChange(nextBranch: string | null): void {
				currentGitBranch = nextBranch;
				for (const cb of Array.from(branchListeners)) {
					cb();
				}
				tui.requestRender();
			},
			setExtensionStatus(key: string, text: string | undefined): void {
				if (text === undefined) {
					extensionStatuses.delete(key);
				} else {
					extensionStatuses.set(key, text);
				}
				tui.requestRender();
			},
			addSessionEntry(entry: Record<string, unknown>): void {
				sessionEntries.push(entry);
				if (typeof entry.id === "string") {
					leafId = entry.id;
				}
			},
			clearSessionEntries(): void {
				sessionEntries = [];
				leafId = null;
			},
			setLeafId(id: string | null): void {
				leafId = id;
			},
			setSessionId(id: string): void {
				sessionId = id;
			},
			abort(): void {
				abortController.abort();
			},
			resetAbort(): void {
				abortController = new AbortController();
			},

			resolveToolRenderer,
			applyMarkdownTransformers,

			renderHeader(width: number): readonly string[] {
				assert.ok(headerComponent, "No header component is currently mounted");
				return headerComponent.render(width);
			},
			renderFooter(width: number): readonly string[] {
				assert.ok(footerComponent, "No footer component is currently mounted");
				return footerComponent.render(width);
			},
			renderWidget(key: string, width: number): readonly string[] {
				const widget = widgets.get(key);
				assert.ok(widget, `No widget mounted for key "${key}"`);
				return widget.render(width);
			},

			createEditor(editorOpts?: { text?: string }) {
				ensureGlobalThemeInitialized();
				const editorTheme: EditorTheme = {
					borderColor: (s: string) => currentTheme.fg("borderMuted", s),
					selectList: getSelectListTheme(),
				};
				const activeEditorKb = getKeybindings();
				const instance = editorFactory
					? (editorFactory(tui, editorTheme, activeEditorKb) as CustomEditor & {
							render(width: number): readonly string[];
							handleInput(data: string): void;
							handleMouse?(ev: TuiMouseEvent): TuiMouseEventResult | undefined;
							invalidate(): void;
						})
					: (new CustomEditor(
							tui,
							editorTheme,
							activeEditorKb as unknown as CodingAgentKeybindingsManager,
						) as CustomEditor & {
							render(width: number): readonly string[];
							handleInput(data: string): void;
							handleMouse?(ev: TuiMouseEvent): TuiMouseEventResult | undefined;
							invalidate(): void;
						});
				if (editorOpts?.text !== undefined && typeof instance.setText === "function") {
					instance.setText(editorOpts.text);
				}
				return instance;
			},

			createUserMessage(
				text: string,
				msgOpts?: { outputPad?: number; messageId?: string; timestamp?: string },
			): UserMessageComponent {
				ensureGlobalThemeInitialized();
				const wrappedTransformers = getWrappedMarkdownTransformers();
				return new UserMessageComponent(
					text,
					getMarkdownTheme(),
					msgOpts?.outputPad,
					wrappedTransformers.length > 0 ? wrappedTransformers : undefined,
					msgOpts?.messageId,
					msgOpts?.timestamp,
				);
			},

			createAssistantMessage(
				message?: AssistantMessageInput,
				msgOpts?: {
					hideThinkingBlock?: boolean;
					hiddenThinkingLabel?: string;
					outputPad?: number;
					isStreaming?: boolean;
				},
			): AssistantMessageComponent {
				ensureGlobalThemeInitialized();
				const wrappedTransformers = getWrappedMarkdownTransformers();
				let builtMessage: Record<string, unknown> | undefined;
				if (message) {
					if (Array.isArray(message.content) && message.role === "assistant") {
						builtMessage = message;
					} else {
						const content: Array<Record<string, unknown>> = [];
						if (message.thinking !== undefined) {
							content.push({ type: "thinking", thinking: message.thinking });
						}
						if (message.text !== undefined) {
							content.push({ type: "text", text: message.text });
						}
						if (Array.isArray(message.content)) {
							content.push(...message.content);
						}
						builtMessage = {
							role: "assistant",
							api: "anthropic-messages",
							provider: currentModel?.provider ?? "anthropic",
							model: currentModel?.id ?? "claude-sonnet-4-6",
							timestamp: Date.now(),
							stopReason: message.stopReason ?? "stop",
							usage: message.usage ?? {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							...message,
							content,
						};
					}
				}
				const component = new AssistantMessageComponent(
					builtMessage as unknown as ConstructorParameters<typeof AssistantMessageComponent>[0],
					msgOpts?.hideThinkingBlock ?? false,
					getMarkdownTheme(),
					msgOpts?.hiddenThinkingLabel ?? hiddenThinkingLabel,
					msgOpts?.outputPad,
					wrappedTransformers.length > 0 ? wrappedTransformers : undefined,
				);
				if (builtMessage && msgOpts?.isStreaming !== undefined) {
					component.updateContent(
						builtMessage as unknown as Parameters<AssistantMessageComponent["updateContent"]>[0],
						msgOpts.isStreaming,
					);
				}
				return component;
			},

			createToolExecution(toolOpts: ToolExecutionBuilderOptions = {}): ToolExecutionComponent {
				ensureGlobalThemeInitialized();
				const toolName = toolOpts.toolName ?? toolOpts.name ?? "bash";
				const toolCallId = toolOpts.toolCallId ?? `tool-${Date.now()}`;
				const args = toolOpts.args ?? (toolName === "bash" ? { command: "echo hi" } : {});
				const toolCwd = toolOpts.cwd ?? currentCwd;
				const baseDef =
					toolOpts.toolDefinition ??
					(toolOpts.useBashToolDefinition || toolName === "bash"
						? createBashToolDefinition(toolCwd)
						: undefined);
				const resolvedDef = resolveToolRenderer(toolName, () => baseDef);

				const component = new ToolExecutionComponent(
					toolName,
					toolCallId,
					args,
					toolOpts.options,
					resolvedDef,
					tui,
					toolCwd,
				);
				if (toolOpts.started) {
					component.markExecutionStarted();
				}
				if (toolOpts.argsComplete) {
					component.setArgsComplete();
				}
				if (toolOpts.result) {
					component.updateResult(toolOpts.result, toolOpts.isPartial ?? false);
				}
				if (toolOpts.expanded !== undefined) {
					component.setExpanded(toolOpts.expanded);
				}
				return component;
			},

			createThinkingMarkdown(
				text: string,
				mdOpts?: {
					messageType?: MarkdownTransformContext["messageType"];
					isStreaming?: boolean;
					paddingX?: number;
					paddingY?: number;
				},
			): Markdown {
				ensureGlobalThemeInitialized();
				return new Markdown(text, mdOpts?.paddingX ?? 0, mdOpts?.paddingY ?? 0, getMarkdownTheme(), undefined, {
					transform: (md: string, availableWidth: number) =>
						applyMarkdownTransformers(md, {
							messageType: mdOpts?.messageType ?? "assistant-thinking",
							availableWidth,
							isStreaming: mdOpts?.isStreaming ?? false,
						}),
				});
			},

			createSelector(
				kind: "model" | "settings",
				selOpts?: { bordered?: boolean; models?: PiModelInfo[]; initialSearchInput?: string },
			): any {
				ensureGlobalThemeInitialized();
				if (kind === "model") {
					const models = selOpts?.models ?? (currentModel ? [currentModel] : []);
					const modelRuntimeStub = {
						getAvailableSnapshot: () => models,
						getModel: (provider: string, id: string) =>
							models.find((m) => m.provider === provider && m.id === id),
						getError: () => undefined,
						refresh: async () => ({ errors: new Map(), aborted: false }),
					};
					const selector = new ModelSelectorComponent(
						tui,
						currentModel as ConstructorParameters<typeof ModelSelectorComponent>[1],
						modelRuntimeStub as unknown as ConstructorParameters<typeof ModelSelectorComponent>[2],
						[],
						() => {},
						() => {},
						selOpts?.initialSearchInput,
					);
					// CRITICAL: Track every ModelSelectorComponent so dispose() clears its 15s refreshTimeout.
					trackedDisposables.add(selector);
					if (selOpts?.bordered === false) {
						stripOuterDynamicBorders(selector);
					}
					return selector;
				}

				const selector = new SettingsSelectorComponent(
					buildDefaultSettingsConfig(currentTheme.name ?? "sakura-macaron", currentModel),
					buildNoopSettingsCallbacks(),
				);
				if (selOpts?.bordered === false) {
					stripOuterDynamicBorders(selector);
				}
				return selector;
			},

			async waitForCondition(
				predicate: () => boolean,
				waitOpts?: { timeoutMs?: number; label?: string },
			): Promise<void> {
				if (predicate()) return;
				const rawTimeout = waitOpts?.timeoutMs ?? 4_000;
				const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(0, rawTimeout) : 4_000;
				const label = waitOpts?.label ?? "condition";
				await new Promise<void>((resolveWait, rejectWait) => {
					let settled = false;
					const cleanup = (): void => {
						renderWaiters.delete(check);
						clearTimeout(deadline);
						clearInterval(poll);
					};
					const check = (): void => {
						if (settled) return;
						try {
							if (predicate()) {
								settled = true;
								cleanup();
								resolveWait();
							}
						} catch (err) {
							settled = true;
							cleanup();
							rejectWait(err);
						}
					};
					renderWaiters.add(check);
					const poll = setInterval(check, 15);
					poll.unref?.();
					// Keep deadline ref'd (cleanup() always clears it on resolve, throw, or timeout)
					// so node --test / runNodeWithHost do not drain the event loop prematurely.
					const deadline = setTimeout(() => {
						if (settled) return;
						settled = true;
						cleanup();
						rejectWait(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
					}, timeoutMs);
				});
			},

			dispose(): Promise<void> {
				if (disposePromise) return disposePromise;
				disposed = true;
				disposePromise = (async (): Promise<void> => {
					try {
						while (openModals.length > 0 || inFlightModalSettlements.size > 0) {
							if (openModals.length > 0) {
								const top = openModals[openModals.length - 1]!;
								if (!top.publicHandle.isClosed()) {
									top.publicHandle.close(undefined);
								} else {
									openModals.pop();
								}
								await top.publicHandle.settled.catch(() => {});
								continue;
							}
							if (inFlightModalSettlements.size > 0) {
								await Promise.all([...inFlightModalSettlements].map((p) => p.catch(() => {})));
							}
						}
						for (const disposable of trackedDisposables) {
							try {
								disposable.dispose();
							} catch {
								// Ignore disposal errors during teardown.
							}
						}
						trackedDisposables.clear();

						if (sessionActive) {
							try {
								await emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
							} catch {
								// Crash-safe isolation: keep cleaning up even if a shutdown listener throws.
							}
						}

						try {
							headerComponent?.dispose?.();
						} catch {
							// Ignore header disposal errors.
						}
						headerComponent = undefined;

						try {
							footerComponent?.dispose?.();
						} catch {
							// Ignore footer disposal errors.
						}
						footerComponent = undefined;

						for (const widget of widgets.values()) {
							try {
								widget.dispose?.();
							} catch {
								// Ignore widget disposal errors.
							}
						}
						widgets.clear();
					} finally {
						restoreGlobalKeybindings();
						restoreTrackedEnv();
						resetCapabilitiesCache();
						setCapabilities(getStockCapabilities());
						cleanupOwnedSandboxes();
						if (!comparePrototypesToSnapshot(preHostPrototypes).ok) {
							restorePrototypesSnapshot(preHostPrototypes);
						}
					}
				})();
				return disposePromise;
			},
		};

		return driver;
	} catch (err) {
		restoreGlobalKeybindings();
		restoreTrackedEnv();
		resetCapabilitiesCache();
		setCapabilities(getStockCapabilities());
		cleanupOwnedSandboxes();
		if (!comparePrototypesToSnapshot(preHostPrototypes).ok) {
			restorePrototypesSnapshot(preHostPrototypes);
		}
		throw err;
	}
}
