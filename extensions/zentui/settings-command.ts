import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	Key,
	matchesKey,
	type SettingItem,
	SettingsList,
	type SettingsListTheme,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { isInteractiveTui, normalizeWidth } from "../shared/tui-context";
import {
	type ColorSource,
	type ColorSourcesConfig,
	type ContextStyle,
	type ExtensionStatusColorMode,
	type ExtensionStatusPlacement,
	type AnimationsConfig,
	type FooterSegmentsConfig,
	type GitBranchConfig,
	type GitBranchMaxLength,
	getExtensionStatusColorMode,
	getExtensionStatusPlacement,
	type IconMode,
	isExtensionStatusColorMode,
	isExtensionStatusPlacement,
	isSeparatorStyle,
	type PathDisplayConfig,
	type PathDisplayMode,
	type PolishedTuiConfig,
	type SeparatorStyle,
	type UiFeaturesConfig,
} from "./config";
import { sanitizeExtensionStatusText } from "./extension-status";
import { isIconMode } from "./icons";
import type { SessionLifecycle } from "./session-lifecycle";
import { EDITOR_BORDER_STYLE, renderChromeBorder, safeThemeFg } from "./style";

const colorSourceValues: ColorSource[] = ["theme", "terminal"];
const extensionStatusPlacementValues: ExtensionStatusPlacement[] = [
	"off",
	"left",
	"middle",
	"right",
];
const extensionStatusColorModeValues: ExtensionStatusColorMode[] = ["zentui", "original"];
const contextStyleValues: ContextStyle[] = ["text", "gauge", "text+gauge"];
const separatorStyleValues: SeparatorStyle[] = ["pipe", "dot", "chevron", "none"];
const pathDisplayModeValues: PathDisplayMode[] = ["basename", "full"];
const pathDepthValues = ["0", "1", "2", "3", "4", "5"] as const;
const branchLengthPresetValues = ["full", "10", "20", "30", "40", "50"] as const;
const iconModeValues: IconMode[] = ["auto", "nerd", "ascii"];
type FeatureState = "enabled" | "disabled";

const featureStateValues: FeatureState[] = ["enabled", "disabled"];
const settingsSections = [
	"coloring",
	"features",
	"layout",
	"builtinSegments",
	"extensionSegments",
] as const;

type ColorSettingId = "starship" | "editorMessages";
type FeatureSettingId = keyof UiFeaturesConfig;
type FooterSegmentSettingId = keyof FooterSegmentsConfig;
type SettingsSection = (typeof settingsSections)[number];
type LayoutSettingId =
	| "contextStyle"
	| "separator"
	| "pathDisplay"
	| "pathDepth"
	| "branchLength"
	| "iconMode";

type SettingsCommandDeps = {
	sessionLifecycle: SessionLifecycle;
	getConfig: () => PolishedTuiConfig;
	setColorSources: (patch: Partial<ColorSourcesConfig>) => void;
	setUiFeatures: (
		patch: Partial<UiFeaturesConfig>,
		ctx: ExtensionContext,
	) => { applied: boolean; reason?: string };
	setFooterSegments: (patch: Partial<FooterSegmentsConfig>) => void;
	setFooterFormat: (value: string) => void;
	setIconMode: (mode: IconMode) => void;
	setContextStyle: (style: ContextStyle) => void;
	setSeparator: (separator: SeparatorStyle) => void;
	setPathDisplay: (patch: Partial<PathDisplayConfig>) => void;
	setGitBranch: (patch: Partial<GitBranchConfig>) => void;
	getActiveExtensionStatuses: () => ReadonlyMap<string, string>;
	setExtensionStatusPlacement: (key: string, placement: ExtensionStatusPlacement) => void;
	setExtensionStatusColorMode: (key: string, colorMode: ExtensionStatusColorMode) => void;
	setAnimations: (patch: Partial<AnimationsConfig>) => void;
	requestRender: () => void;
	settingsListTheme?: SettingsListTheme;
};

const colorSettingLabels: Record<ColorSettingId, string> = {
	starship: "Starship/footer colors",
	editorMessages: "Editor + previous messages",
};

// "theme" only remaps named colors; hex colors (every default in `colors`) render the same in
// both modes, deliberately since 1.5.1. Runtime styles ("bold green", …) are named, so they follow. Describe exactly that, so the setting does not overpromise.
const colorSettingDescriptions: Record<ColorSettingId, string> = {
	starship:
		"Theme maps named footer colors (e.g. green, the runtime styles) to Pi theme tokens; terminal uses the palette. Hex colors, incl. all default footer colors, look the same in both.",
	editorMessages:
		"Theme maps named editor colors to Pi theme tokens and tints the sent-message rail; terminal uses the palette. Hex defaults and Sakura gradient borders are unchanged.",
};

const featureSettingLabels: Record<FeatureSettingId, string> = {
	editor: "Editor",
	statusLine: "Status line",
	messageStyle: "Message & tool styling",
	thinkingTrail: "Thought trail",
	copyFriendly: "Copy-friendly mode",
};

const featureSettingDescriptions: Record<FeatureSettingId, string> = {
	editor: "Enable or disable Zentui's framed editor (model/provider/thinking line).",
	statusLine: "Enable or disable Zentui's custom footer/status line.",
	messageStyle:
		"Style previous user messages, tool blocks, thinking labels and selector borders. Independent of the editor.",
	thinkingTrail:
		"Collapse visible thinking blocks (and <thinking> tags in replies) into a compact \"✦ Thought trail\" digest. Display-only; Ctrl+T still toggles thinking.",
	copyFriendly:
		"Hide editor and previous-message rail glyphs for cleaner native terminal selection.",
};

const FOOTER_PULSE_SETTING_ID = "footerPulse";

const footerSegmentSettingLabels: Record<FooterSegmentSettingId, string> = {
	cwd: "Current directory",
	gitBranch: "Git branch",
	gitStatus: "Git status",
	gitCounts: "Git counts",
	sessionDuration: "Session duration",
	username: "Username@host",
	time: "Current time",
	os: "OS icon",
	runtime: "Runtime",
	context: "Context usage",
	tokens: "Token counts",
	cost: "Session cost",
	packageVersion: "Package version",
	gitCommit: "Git commit",
	gitMetrics: "Git line metrics",
};

const footerSegmentSettingDescriptions: Record<FooterSegmentSettingId, string> = {
	cwd: "Show or hide the current working directory segment on the left.",
	gitBranch: "Show or hide the git branch name on the left.",
	gitStatus: "Show or hide git status icons and ahead/behind markers.",
	gitCounts:
		"Show numeric ahead/behind and stash counts (requires the Git status segment to be enabled).",
	sessionDuration: "Show session running time on the left, after the runtime.",
	username: "Show user@hostname on the left.",
	time: "Show the current time (HH:MM) on the right.",
	os: "Show an operating-system icon on the left.",
	runtime: "Show or hide the detected runtime/language segment on the left.",
	context: "Show or hide context usage on the right.",
	tokens: "Show or hide input/output token counts on the right.",
	cost: "Show or hide session cost on the right.",
	packageVersion:
		"Show the project’s own manifest version (package.json, Cargo.toml, pyproject.toml, …). Distinct from the runtime segment, which shows the installed toolchain version.",
	gitCommit:
		"Show the current commit hash (and optional exact-match tag). On detached HEAD this provides context the branch segment can’t. Starship `git_commit`-style; default off.",
	gitMetrics:
		"Show aggregate added/deleted line counts (e.g. `+12 −3`) via `git diff HEAD --numstat`. Complements the git status counts. Starship `git_metrics`-style; default off.",
};

type DirectTarget = FeatureSettingId | typeof FOOTER_PULSE_SETTING_ID;

/** Exact first-token → target. Anything else is rejected with the usage text. */
const directTargets: Record<string, DirectTarget> = {
	editor: "editor",
	statusline: "statusLine",
	"status-line": "statusLine",
	status: "statusLine",
	footer: "statusLine",
	messages: "messageStyle",
	"message-style": "messageStyle",
	"thinking-trail": "thinkingTrail",
	thinking: "thinkingTrail",
	trail: "thinkingTrail",
	"copy-friendly": "copyFriendly",
	copyfriendly: "copyFriendly",
	copy: "copyFriendly",
	pulse: FOOTER_PULSE_SETTING_ID,
	"footer-pulse": FOOTER_PULSE_SETTING_ID,
};

type DirectAction = "enable" | "disable" | "toggle";

const directActions: Record<string, DirectAction> = {
	enable: "enable",
	enabled: "enable",
	on: "enable",
	disable: "disable",
	disabled: "disable",
	off: "disable",
	toggle: "toggle",
};

const directCommandSuggestions = [
	"editor enable",
	"editor disable",
	"editor toggle",
	"statusline enable",
	"statusline disable",
	"statusline toggle",
	"messages enable",
	"messages disable",
	"messages toggle",
	"thinking-trail enable",
	"thinking-trail disable",
	"thinking-trail toggle",
	"copy-friendly enable",
	"copy-friendly disable",
	"copy-friendly toggle",
	"pulse enable",
	"pulse disable",
	"format clear",
	"format $cwd on $git_branch $fill $context",
	"format $cwd( on $git_branch)($git_status)$fill($context)( | $cost)",
];

const sectionLabels: Record<SettingsSection, string> = {
	coloring: "Coloring",
	features: "Features",
	layout: "Layout",
	builtinSegments: "Built-in segments",
	extensionSegments: "Extension segments",
};

const thirdPartyStatusSettingPrefix = "thirdPartyStatus:";
const footerSegmentSettingPrefix = "footerSegment:";
type ThirdPartyStatusSettingKind = "placement" | "colorMode";

function isColorSource(value: string): value is ColorSource {
	return value === "theme" || value === "terminal";
}

function isColorSettingId(value: string): value is ColorSettingId {
	return value === "starship" || value === "editorMessages";
}

function isFeatureSettingId(value: string): value is FeatureSettingId {
	return Object.hasOwn(featureSettingLabels, value);
}

function isFooterSegmentSettingId(value: string): value is FooterSegmentSettingId {
	return Object.hasOwn(footerSegmentSettingLabels, value);
}

function isFeatureState(value: string): value is FeatureState {
	return value === "enabled" || value === "disabled";
}

function isContextStyle(value: string): value is ContextStyle {
	return value === "text" || value === "gauge" || value === "text+gauge";
}

function isPathDisplayMode(value: string): value is PathDisplayMode {
	return value === "basename" || value === "full";
}

function isPathDepthValue(value: string): boolean {
	return (pathDepthValues as readonly string[]).includes(value);
}

function parseGitBranchLengthValue(value: string): GitBranchMaxLength | undefined {
	if (value === "full") return value;
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function branchLengthValues(maxLength: GitBranchMaxLength): string[] {
	const current = String(maxLength);
	return (branchLengthPresetValues as readonly string[]).includes(current)
		? [...branchLengthPresetValues]
		: [current, ...branchLengthPresetValues];
}

type LayoutSettingApplier = (newValue: string, deps: SettingsCommandDeps) => string | undefined;

const layoutSettingAppliers: Record<LayoutSettingId, LayoutSettingApplier> = {
	contextStyle(newValue, deps) {
		if (!isContextStyle(newValue)) return undefined;
		deps.setContextStyle(newValue);
		return `Context style: ${newValue}`;
	},
	separator(newValue, deps) {
		if (!isSeparatorStyle(newValue)) return undefined;
		deps.setSeparator(newValue);
		return `Separator: ${newValue}`;
	},
	pathDisplay(newValue, deps) {
		if (!isPathDisplayMode(newValue)) return undefined;
		deps.setPathDisplay({ mode: newValue });
		return `Path display: ${newValue}`;
	},
	pathDepth(newValue, deps) {
		if (!isPathDepthValue(newValue)) return undefined;
		deps.setPathDisplay({ depth: Number(newValue) });
		return `Path depth: ${newValue}`;
	},
	branchLength(newValue, deps) {
		const maxLength = parseGitBranchLengthValue(newValue);
		if (maxLength === undefined) return undefined;
		deps.setGitBranch({ maxLength });
		return `Branch length: ${newValue}`;
	},
	iconMode(newValue, deps) {
		if (!isIconMode(newValue)) return undefined;
		deps.setIconMode(newValue);
		return `Icon mode: ${newValue}`;
	},
};

function editorMessageValue(config: PolishedTuiConfig): ColorSource | "mixed" {
	return config.colorSources.editor === config.colorSources.userMessages
		? config.colorSources.editor
		: "mixed";
}

function patchForSetting(id: ColorSettingId, value: ColorSource): Partial<ColorSourcesConfig> {
	return id === "starship" ? { starship: value } : { editor: value, userMessages: value };
}

function featureValue(enabled: boolean): FeatureState {
	return enabled ? "enabled" : "disabled";
}

function featurePatch(id: FeatureSettingId, value: FeatureState): Partial<UiFeaturesConfig> {
	return { [id]: value === "enabled" } as Partial<UiFeaturesConfig>;
}

function footerSegmentSettingId(key: FooterSegmentSettingId): string {
	return `${footerSegmentSettingPrefix}${key}`;
}

function footerSegmentSettingFromId(id: string): FooterSegmentSettingId | undefined {
	if (!id.startsWith(footerSegmentSettingPrefix)) return undefined;
	const key = id.slice(footerSegmentSettingPrefix.length);
	return isFooterSegmentSettingId(key) ? key : undefined;
}

function footerSegmentPatch(
	id: FooterSegmentSettingId,
	value: FeatureState,
): Partial<FooterSegmentsConfig> {
	return { [id]: value === "enabled" } as Partial<FooterSegmentsConfig>;
}

export function usageText(): string {
	return 'Usage: /zentui [editor|statusline|messages|thinking-trail|copy-friendly|pulse] [enable|disable|toggle] or /zentui format "<template>"';
}

function featureNotification(
	feature: FeatureSettingId,
	value: FeatureState,
	result: { applied: boolean; reason?: string },
): string {
	const base = `${featureSettingLabels[feature]}: ${value}`;
	return result.applied ? base : `${base} (${result.reason ?? "reload Pi to apply this change"})`;
}

export type DirectCommand =
	| { kind: "feature"; feature: FeatureSettingId; enabled: boolean }
	| { kind: "footerPulse"; enabled: boolean }
	| { kind: "removed"; message: string }
	| { kind: "invalid" };

export const FIXED_EDITOR_REMOVED_MESSAGE =
	'Zentui fixed-editor was removed. For a pinned editor use Pi\'s built-in fullscreen mode: set "tuiMode": "fullscreen" in Pi settings.';

/** Same notice, but acknowledges a user already in fullscreen mode. */
export function fixedEditorRemovedMessage(tuiMode?: string): string {
	return tuiMode === "fullscreen"
		? "Zentui fixed-editor was removed; Pi's built-in fullscreen mode (already active) replaces it."
		: FIXED_EDITOR_REMOVED_MESSAGE;
}

/**
 * Strict `/zentui <target> <action>` parser: exactly two tokens, each matched
 * exactly (case-insensitive). No fuzzy word search, so e.g. `fixed-editor disable`
 * can never toggle the main editor.
 */
export function parseDirectCommand(args: string, config: PolishedTuiConfig): DirectCommand {
	const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const [targetToken = "", actionToken = ""] = tokens;
	if (["fixed-editor", "fixed_editor", "fixededitor"].includes(targetToken)) {
		return { kind: "removed", message: FIXED_EDITOR_REMOVED_MESSAGE };
	}
	if (tokens.length !== 2) return { kind: "invalid" };
	const target = Object.hasOwn(directTargets, targetToken) ? directTargets[targetToken] : undefined;
	const action = Object.hasOwn(directActions, actionToken) ? directActions[actionToken] : undefined;
	if (!target || !action) return { kind: "invalid" };
	if (target === FOOTER_PULSE_SETTING_ID) {
		const current = config.animations.footerPulse;
		return { kind: "footerPulse", enabled: action === "toggle" ? !current : action === "enable" };
	}
	const current = config.features[target];
	return {
		kind: "feature",
		feature: target,
		enabled: action === "toggle" ? !current : action === "enable",
	};
}

export function parseFormatCommand(args: string): { value: string | undefined } | undefined {
	const trimmed = args.trim();
	if (!/^format(?:\s|$)/i.test(trimmed)) return undefined;

	const rest = trimmed.slice("format".length).trim();
	if (!rest || rest.toLowerCase() === "clear") return { value: undefined };

	const unquoted =
		rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2 ? rest.slice(1, -1) : rest;
	return { value: unquoted === "" ? undefined : unquoted };
}

function argumentCompletions(prefix: string): AutocompleteItem[] | null {
	const trimmedPrefix = prefix.trimStart().toLowerCase();
	const items = directCommandSuggestions.map((value) => ({ value, label: value }));
	const matches = items.filter((item) => item.value.startsWith(trimmedPrefix));
	return matches.length > 0 ? matches : null;
}

function thirdPartyStatusSettingId(key: string, kind: ThirdPartyStatusSettingKind): string {
	return `${thirdPartyStatusSettingPrefix}${kind}:${key}`;
}

function thirdPartyStatusSettingFromId(
	id: string,
): { kind: ThirdPartyStatusSettingKind; key: string } | undefined {
	if (!id.startsWith(thirdPartyStatusSettingPrefix)) return undefined;
	const rest = id.slice(thirdPartyStatusSettingPrefix.length);
	const separatorIndex = rest.indexOf(":");
	if (separatorIndex < 0) return undefined;

	const kind = rest.slice(0, separatorIndex);
	if (kind !== "placement" && kind !== "colorMode") return undefined;

	return { kind, key: rest.slice(separatorIndex + 1) };
}

function buildItems(
	section: SettingsSection,
	config: PolishedTuiConfig,
	activeStatuses: ReadonlyMap<string, string>,
): SettingItem[] {
	if (section === "coloring") {
		return (Object.keys(colorSettingLabels) as ColorSettingId[]).map((key) => ({
			id: key,
			label: colorSettingLabels[key],
			description: colorSettingDescriptions[key],
			currentValue: key === "starship" ? config.colorSources.starship : editorMessageValue(config),
			values: colorSourceValues,
		}));
	}

	if (section === "features") {
		const items: SettingItem[] = (Object.keys(featureSettingLabels) as FeatureSettingId[]).map(
			(key) => ({
				id: key,
				label: featureSettingLabels[key],
				description: featureSettingDescriptions[key],
				currentValue: featureValue(config.features[key]),
				values: featureStateValues,
			}),
		);
		items.push({
			id: FOOTER_PULSE_SETTING_ID,
			label: "Footer pulse animation",
			description:
				"Shimmer footer gradients while the agent is working (re-renders the screen 4×/s). Off keeps the footer fully static.",
			currentValue: featureValue(config.animations.footerPulse),
			values: featureStateValues,
		});
		return items;
	}

	if (section === "layout") {
		return [
			{
				id: "contextStyle",
				label: "Context style",
				description: "Render context as text, a gauge bar, or both.",
				currentValue: config.contextStyle,
				values: contextStyleValues,
			},
			{
				id: "separator",
				label: "Separator",
				description: "Choose the separator between default footer segments.",
				currentValue: config.separator,
				values: separatorStyleValues,
			},
			{
				id: "pathDisplay",
				label: "Path display",
				description: "Show cwd as basename or full path (home contracted to ~).",
				currentValue: config.pathDisplay.mode,
				values: pathDisplayModeValues,
			},
			{
				id: "pathDepth",
				label: "Path depth",
				description:
					"In full mode, trailing directories to show (0 = all, max 5). Ignored for basename.",
				currentValue: String(config.pathDisplay.depth),
				values: [...pathDepthValues],
			},
			{
				id: "branchLength",
				label: "Branch length",
				description: "Show the full branch name or truncate it to a preset visible width.",
				currentValue: String(config.gitBranch.maxLength),
				values: branchLengthValues(config.gitBranch.maxLength),
			},
			{
				id: "iconMode",
				label: "Icon mode",
				description: "auto/nerd use Nerd Font glyphs; ascii uses plain fallbacks.",
				currentValue: config.icons.mode,
				values: iconModeValues,
			},
		];
	}

	if (section === "builtinSegments") {
		return (Object.keys(footerSegmentSettingLabels) as FooterSegmentSettingId[]).map((key) => ({
			id: footerSegmentSettingId(key),
			label: footerSegmentSettingLabels[key],
			description: footerSegmentSettingDescriptions[key],
			currentValue: featureValue(config.footerSegments[key]),
			values: featureStateValues,
		}));
	}

	const statuses = Array.from(activeStatuses.entries()).sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	if (statuses.length === 0) {
		return [
			{
				id: "noThirdPartyStatuses",
				label: "No active statuses",
				description: "This tab only lists statuses currently published through ctx.ui.setStatus().",
				currentValue: "—",
			},
		];
	}

	return statuses.flatMap(([key, value]) => {
		const sanitizedText = sanitizeExtensionStatusText(value);
		const description = sanitizedText ? `Current status: ${sanitizedText}` : undefined;
		return [
			{
				id: thirdPartyStatusSettingId(key, "placement"),
				label: `${key} placement`,
				description,
				currentValue: getExtensionStatusPlacement(config, key),
				values: extensionStatusPlacementValues,
			},
			{
				id: thirdPartyStatusSettingId(key, "colorMode"),
				label: `${key} color`,
				description,
				currentValue: getExtensionStatusColorMode(config, key),
				values: extensionStatusColorModeValues,
			},
		];
	});
}

function nextSection(section: SettingsSection): SettingsSection {
	const currentIndex = settingsSections.indexOf(section);
	return settingsSections[(currentIndex + 1) % settingsSections.length] ?? "coloring";
}

function previousSection(section: SettingsSection): SettingsSection {
	const currentIndex = settingsSections.indexOf(section);
	return (
		settingsSections[(currentIndex - 1 + settingsSections.length) % settingsSections.length] ??
		"coloring"
	);
}

const SETTINGS_HEADER_ROWS = 3;
const SETTINGS_FOOTER_ROWS = 1;
const SECTION_TAB_PREFIX = "  ";
const SECTION_TAB_SEPARATOR = " / ";

function formatSectionTabs(
	activeSection: SettingsSection,
	theme: ExtensionContext["ui"]["theme"],
): string {
	const rendered = settingsSections.map((section) => {
		const label = sectionLabels[section];
		return section === activeSection ? theme.bold(label) : safeThemeFg(theme, "muted", label);
	});
	return `${SECTION_TAB_PREFIX}${rendered.join(safeThemeFg(theme, "muted", SECTION_TAB_SEPARATOR))}`;
}

export function sectionTabAtColumn(x: number, width: number): SettingsSection | undefined {
	const maxWidth = normalizeWidth(width);
	if (!Number.isFinite(x) || x < 0 || x >= maxWidth) return undefined;
	let col = visibleWidth(SECTION_TAB_PREFIX);
	const sepWidth = visibleWidth(SECTION_TAB_SEPARATOR);
	for (const section of settingsSections) {
		const labelWidth = visibleWidth(sectionLabels[section]);
		const visibleEnd = Math.min(col + labelWidth, maxWidth);
		if (x >= col && x < visibleEnd) return section;
		col += labelWidth + sepWidth;
		if (col >= maxWidth) break;
	}
	return undefined;
}

const SETTINGS_HINT_FULL =
	/^(\s*(?:Type to search\s*·\s*)?)(.+?)\s+to change\s*·\s*(.*?)\s+to (?:cancel|close)\s*$/i;
const SETTINGS_HINT_TRUNCATED =
	/^(\s*(?:Type to search\s*·\s*)?)(.+?)\s+to change(?:\s*·.*|\s*(?:\.{3}|…)|\s*)$/i;

export function withSectionFooter(
	lines: readonly string[],
	theme: Pick<ExtensionContext["ui"]["theme"], "fg">,
): string[] {
	const next = [...lines];
	for (let index = next.length - 1; index >= 0; index -= 1) {
		const plain = stripVTControlCharacters(next[index] ?? "");
		if (plain.trim().length === 0) continue;
		if (plain.includes("Tab/Shift+Tab")) break;
		const full = SETTINGS_HINT_FULL.exec(plain);
		if (full) {
			const [, prefix, confirm, cancel] = full;
			const cancelKey = cancel?.trim();
			const tail = cancelKey ? ` · ${cancelKey} to close` : "";
			next[index] = safeThemeFg(
				theme,
				"muted",
				`${prefix}${confirm} to change · Tab/Shift+Tab to switch sections${tail}`,
			);
			break;
		}
		const truncated = SETTINGS_HINT_TRUNCATED.exec(plain);
		if (truncated) {
			const [, prefix, confirm] = truncated;
			next[index] = safeThemeFg(
				theme,
				"muted",
				`${prefix}${confirm} to change · Tab/Shift+Tab to switch sections`,
			);
		}
		break;
	}
	return next;
}

type ModalMouseCoords = {
	col: number;
	row: number;
	safeWidth: number;
	safeHeight: number;
};

type RenderRequester = { requestRender: () => void };

function formatErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function resolveSettingsListTheme(
	theme: ExtensionContext["ui"]["theme"],
	override?: SettingsListTheme,
): SettingsListTheme {
	if (override) return override;
	try {
		return getSettingsListTheme();
	} catch {
		return {
			label: (text, selected) => (selected ? safeThemeFg(theme, "accent", text) : text),
			value: (text, selected) =>
				selected ? safeThemeFg(theme, "accent", text) : safeThemeFg(theme, "muted", text),
			description: (text) => safeThemeFg(theme, "dim", text),
			cursor: safeThemeFg(theme, "accent", "→ "),
			hint: (text) => safeThemeFg(theme, "dim", text),
		};
	}
}

function handleFormatCommand(
	args: string,
	ctx: ExtensionContext,
	deps: SettingsCommandDeps,
): boolean {
	const formatCommand = parseFormatCommand(args);
	if (!formatCommand) return false;
	try {
		deps.setFooterFormat(formatCommand.value ?? "");
		deps.requestRender();
		if (ctx.hasUI) {
			const message =
				formatCommand.value === undefined
					? "Footer format cleared (using default layout)"
					: `Footer format: ${formatCommand.value}`;
			ctx.ui.notify(message, "info");
		}
	} catch (error) {
		if (ctx.hasUI) ctx.ui.notify(`Could not update footer format: ${formatErrorMessage(error)}`, "error");
	}
	return true;
}

function handleDirectCommand(args: string, ctx: ExtensionContext, deps: SettingsCommandDeps): void {
	const command = parseDirectCommand(args, deps.getConfig());
	if (command.kind === "invalid" || command.kind === "removed") {
		if (ctx.hasUI) {
			ctx.ui.notify(command.kind === "removed" ? command.message : usageText(), "warning");
		}
		return;
	}
	try {
		if (command.kind === "footerPulse") {
			deps.setAnimations({ footerPulse: command.enabled });
			deps.requestRender();
			if (ctx.hasUI) {
				ctx.ui.notify(`Footer pulse animation: ${featureValue(command.enabled)}`, "info");
			}
			return;
		}
		const result = deps.setUiFeatures({ [command.feature]: command.enabled }, ctx);
		deps.requestRender();
		if (ctx.hasUI) {
			ctx.ui.notify(
				featureNotification(command.feature, featureValue(command.enabled), result),
				"info",
			);
		}
	} catch (error) {
		if (ctx.hasUI) {
			ctx.ui.notify(`Could not update Zentui settings: ${formatErrorMessage(error)}`, "error");
		}
	}
}

function normalizeModalMouseCoords(event: TuiMouseEvent): ModalMouseCoords | undefined {
	if (
		!Number.isFinite(event.x) ||
		!Number.isFinite(event.y) ||
		!Number.isFinite(event.width) ||
		!Number.isFinite(event.height)
	) {
		return undefined;
	}
	const safeWidth = normalizeWidth(event.width);
	const safeHeight = normalizeWidth(event.height);
	if (safeWidth <= 0 || safeHeight <= 0) return undefined;
	const col = Math.floor(event.x);
	const row = Math.floor(event.y);
	if (col < 0 || col >= safeWidth || row < 0 || row >= safeHeight) return undefined;
	return { col, row, safeWidth, safeHeight };
}

function isTabActivateEvent(event: TuiMouseEvent, row: number): boolean {
	return row === 1 && event.button === "left" && (event.type === "press" || event.type === "click");
}

function shouldRequestMouseRender(
	result: TuiMouseEventResult | undefined,
	defaultRender: boolean,
): boolean {
	return Boolean(result && (result.handled || result.focus || result.capture)) && (result?.render ?? defaultRender);
}

function forwardWheelToList(
	settingsList: SettingsList,
	tui: RenderRequester,
	event: TuiMouseEvent,
	coords: ModalMouseCoords,
	listHeight: number,
): TuiMouseEventResult {
	const rawDelta = event.wheelDelta;
	if (typeof rawDelta !== "number" || !Number.isFinite(rawDelta) || rawDelta === 0) {
		return { handled: true, render: false };
	}
	const result = settingsList.handleMouse?.({
		...event,
		x: coords.col,
		y: Math.max(0, coords.row - SETTINGS_HEADER_ROWS),
		width: coords.safeWidth,
		height: listHeight,
	});
	if (shouldRequestMouseRender(result, true)) {
		tui.requestRender();
	}
	return result ?? { handled: true, render: false };
}

function forwardPointerToList(
	settingsList: SettingsList,
	tui: RenderRequester,
	event: TuiMouseEvent,
	coords: ModalMouseCoords,
	listHeight: number,
): TuiMouseEventResult | undefined {
	const listY = coords.row - SETTINGS_HEADER_ROWS;
	if (listY < 0 || listY >= listHeight) return undefined;
	const result = settingsList.handleMouse?.({
		...event,
		x: coords.col,
		y: listY,
		width: coords.safeWidth,
		height: listHeight,
	});
	const defaultRender = event.type === "press" || event.type === "click" || event.type === "drag";
	if (shouldRequestMouseRender(result, defaultRender)) {
		tui.requestRender();
	}
	return result;
}

export function registerZentuiSettingsCommand(pi: ExtensionAPI, deps: SettingsCommandDeps): void {
	pi.registerCommand("zentui", {
		description: "Configure Zentui",
		getArgumentCompletions: argumentCompletions,
		handler: async (_args, ctx) => {
			const args = typeof _args === "string" ? _args : "";

			if (handleFormatCommand(args, ctx, deps)) return;
			if (args.trim()) {
				handleDirectCommand(args, ctx, deps);
				return;
			}
			if (!isInteractiveTui(ctx)) return;

			await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
				const settingsListTheme = resolveSettingsListTheme(theme, deps.settingsListTheme);
				let activeSection: SettingsSection = "coloring";
				let lastListHeight = 0;
				let settingsList: SettingsList;

				const applyAndNotify = (id: string, newValue: string, message: string) => {
					settingsList.updateValue(id, newValue);
					deps.requestRender();
					ctx.ui.notify(message, "info");
					tui.requestRender();
				};

				const applyFeatureChange = (id: FeatureSettingId, newValue: FeatureState) => {
					const result = deps.setUiFeatures(featurePatch(id, newValue), ctx);
					// Displayed thinking is cached inside Pi's Markdown components. Zentui may hold
					// no TUI handle of its own (footer and editor off), so invalidate from here too.
					if (id === "thinkingTrail") tui.invalidate();
					deps.requestRender();
					ctx.ui.notify(featureNotification(id, newValue, result), "info");
					tui.requestRender();
				};

				const applyFeatureSetting = (id: FeatureSettingId, newValue: FeatureState) => {
					if (id === "editor") {
						done(undefined);
						// Changing the editor component while ctx.ui.custom() is active clears the
						// custom component without resolving it, leaving Pi's input loop stuck.
						// Close the settings UI first, then apply the editor swap on the next tick.
						deps.sessionLifecycle.defer(() => {
							try {
								applyFeatureChange(id, newValue);
							} catch (error) {
								ctx.ui.notify(`Could not update Zentui settings: ${formatErrorMessage(error)}`, "error");
							}
						});
						return;
					}
					applyFeatureChange(id, newValue);
					settingsList.updateValue(id, newValue);
				};

				const applyLayoutSetting = (id: string, newValue: string): boolean => {
					if (!Object.hasOwn(layoutSettingAppliers, id)) return false;
					const message = layoutSettingAppliers[id as LayoutSettingId](newValue, deps);
					if (message !== undefined) applyAndNotify(id, newValue, message);
					return true;
				};

				const applyNonLayoutSetting = (id: string, newValue: string): boolean => {
					const footerSegmentSetting = footerSegmentSettingFromId(id);
					if (footerSegmentSetting && isFeatureState(newValue)) {
						deps.setFooterSegments(footerSegmentPatch(footerSegmentSetting, newValue));
						applyAndNotify(id, newValue, `${footerSegmentSettingLabels[footerSegmentSetting]}: ${newValue}`);
						return true;
					}
					if (id === FOOTER_PULSE_SETTING_ID && isFeatureState(newValue)) {
						deps.setAnimations({ footerPulse: newValue === "enabled" });
						applyAndNotify(id, newValue, `Footer pulse animation: ${newValue}`);
						return true;
					}
					return false;
				};

				const applyThirdPartyStatusSetting = (id: string, newValue: string): void => {
					const setting = thirdPartyStatusSettingFromId(id);
					if (!setting) return;
					if (setting.kind === "placement" && isExtensionStatusPlacement(newValue)) {
						deps.setExtensionStatusPlacement(setting.key, newValue);
						applyAndNotify(id, newValue, `Third-party status ${setting.key} placement: ${newValue}`);
						return;
					}
					if (setting.kind === "colorMode" && isExtensionStatusColorMode(newValue)) {
						deps.setExtensionStatusColorMode(setting.key, newValue);
						applyAndNotify(id, newValue, `Third-party status ${setting.key} color: ${newValue}`);
					}
				};

				const handleSettingChange = (id: string, newValue: string) => {
					try {
						if (isColorSettingId(id) && isColorSource(newValue)) {
							deps.setColorSources(patchForSetting(id, newValue));
							applyAndNotify(id, newValue, `${colorSettingLabels[id]}: ${newValue}`);
							return;
						}
						if (isFeatureSettingId(id) && isFeatureState(newValue)) {
							applyFeatureSetting(id, newValue);
							return;
						}
						if (applyLayoutSetting(id, newValue) || applyNonLayoutSetting(id, newValue)) return;
						applyThirdPartyStatusSetting(id, newValue);
					} catch (error) {
						settingsList = makeSettingsList();
						lastListHeight = 0;
						tui.requestRender();
						ctx.ui.notify(`Could not update Zentui settings: ${formatErrorMessage(error)}`, "error");
					}
				};

				const makeSettingsList = () =>
					new SettingsList(
						buildItems(activeSection, deps.getConfig(), deps.getActiveExtensionStatuses()),
						8,
						settingsListTheme,
						handleSettingChange,
						() => done(undefined),
					);
				settingsList = makeSettingsList();

				const selectSection = (section: SettingsSection): boolean => {
					if (section === activeSection) return false;
					activeSection = section;
					settingsList = makeSettingsList();
					lastListHeight = 0;
					tui.requestRender();
					return true;
				};
				const switchSection = (direction: "forward" | "backward") => {
					selectSection(
						direction === "forward" ? nextSection(activeSection) : previousSection(activeSection),
					);
				};

				return {
					capturesViewportInput: true,
					render(width: number) {
						const safeWidth = normalizeWidth(width);
						if (safeWidth <= 0) {
							lastListHeight = 0;
							return [];
						}
						const colorSource = deps.getConfig().colorSources.editor;
						const border = renderChromeBorder(
							theme,
							colorSource,
							EDITOR_BORDER_STYLE,
							"─".repeat(safeWidth),
						);
						const listLines = withSectionFooter(settingsList.render(safeWidth), theme).map((line) =>
							truncateToWidth(line, safeWidth, ""),
						);
						lastListHeight = listLines.length;
						return [
							truncateToWidth(border, safeWidth, ""),
							truncateToWidth(formatSectionTabs(activeSection, theme), safeWidth, ""),
							truncateToWidth(border, safeWidth, ""),
							...listLines,
							truncateToWidth(border, safeWidth, ""),
						];
					},
					invalidate() {
						settingsList.invalidate();
					},
					handleInput(data: string) {
						if (matchesKey(data, Key.tab)) {
							switchSection("forward");
							return;
						}
						if (matchesKey(data, Key.shift("tab"))) {
							switchSection("backward");
							return;
						}
						settingsList.handleInput(data);
					},
					handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
						const coords = normalizeModalMouseCoords(event);
						if (!coords) return undefined;

						const listHeight =
							lastListHeight > 0
								? lastListHeight
								: Math.max(0, coords.safeHeight - SETTINGS_HEADER_ROWS - SETTINGS_FOOTER_ROWS);

						// Tab bar clicks/presses (row === 1): handle BOTH press (so AltScreenTUI captures click
						// instead of text selection) and click (idempotent for direct tests or synthesized clicks).
						if (isTabActivateEvent(event, coords.row)) {
							const targetSection = sectionTabAtColumn(coords.col, coords.safeWidth);
							if (!targetSection) return undefined;
							const changed = selectSection(targetSection);
							return { handled: true, focus: true, render: changed };
						}

						// Wheel scrolling anywhere inside the modal scrolls settingsList and prevents
						// fullscreen transcript fallthrough.
						if (event.type === "wheel") {
							return forwardWheelToList(settingsList, tui, event, coords, listHeight);
						}

						// Forward pointer events strictly inside settingsList row bounds.
						return forwardPointerToList(settingsList, tui, event, coords, listHeight);
					},
				};
			});
		},
	});
}
