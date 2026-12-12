import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SettingItem, SettingsListTheme } from "@earendil-works/pi-tui";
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
	isPathDisplayMode,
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

const colorSourceValues: ColorSource[] = ["theme", "terminal"];
const extensionStatusPlacementValues: ExtensionStatusPlacement[] = ["off", "left", "middle", "right"];
const extensionStatusColorModeValues: ExtensionStatusColorMode[] = ["zentui", "original"];
const contextStyleValues: ContextStyle[] = ["text", "gauge", "text+gauge"];
const separatorStyleValues: SeparatorStyle[] = ["pipe", "dot", "chevron", "none"];
const pathDisplayModeValues: PathDisplayMode[] = ["basename", "full"];
const pathDepthValues = ["0", "1", "2", "3", "4", "5"] as const;
const branchLengthPresetValues = ["full", "10", "20", "30", "40", "50"] as const;
const iconModeValues: IconMode[] = ["auto", "nerd", "ascii"];
export type FeatureState = "enabled" | "disabled";

const featureStateValues: FeatureState[] = ["enabled", "disabled"];
export const settingsSections = [
	"coloring",
	"features",
	"layout",
	"builtinSegments",
	"extensionSegments",
] as const;

type ColorSettingId = "starship" | "editorMessages";
export type FeatureSettingId = keyof UiFeaturesConfig;
type FooterSegmentSettingId = keyof FooterSegmentsConfig;
export type SettingsSection = (typeof settingsSections)[number];
type LayoutSettingId =
	| "contextStyle"
	| "separator"
	| "pathDisplay"
	| "pathDepth"
	| "branchLength"
	| "iconMode";

export type SettingsCommandDeps = {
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
		'Collapse visible thinking blocks (and <thinking> tags in replies) into a compact "✦ Thought trail" digest. Display-only; Ctrl+T still toggles thinking.',
	copyFriendly: "Hide editor and previous-message rail glyphs for cleaner native terminal selection.",
};

export const FOOTER_PULSE_SETTING_ID = "footerPulse";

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
	gitCounts: "Show numeric ahead/behind and stash counts (requires the Git status segment to be enabled).",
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

export const sectionLabels: Record<SettingsSection, string> = {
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

export function isFeatureSettingId(value: string): value is FeatureSettingId {
	return Object.hasOwn(featureSettingLabels, value);
}

function isFooterSegmentSettingId(value: string): value is FooterSegmentSettingId {
	return Object.hasOwn(footerSegmentSettingLabels, value);
}

export function isFeatureState(value: string): value is FeatureState {
	return value === "enabled" || value === "disabled";
}

function isContextStyle(value: string): value is ContextStyle {
	return value === "text" || value === "gauge" || value === "text+gauge";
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

export function featureValue(enabled: boolean): FeatureState {
	return enabled ? "enabled" : "disabled";
}

function footerSegmentSettingId(key: FooterSegmentSettingId): string {
	return `${footerSegmentSettingPrefix}${key}`;
}

function footerSegmentSettingFromId(id: string): FooterSegmentSettingId | undefined {
	if (!id.startsWith(footerSegmentSettingPrefix)) return undefined;
	const key = id.slice(footerSegmentSettingPrefix.length);
	return isFooterSegmentSettingId(key) ? key : undefined;
}

export function featureNotification(
	feature: FeatureSettingId,
	value: FeatureState,
	result: { applied: boolean; reason?: string },
): string {
	const base = `${featureSettingLabels[feature]}: ${value}`;
	return result.applied ? base : `${base} (${result.reason ?? "reload Pi to apply this change"})`;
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

// Preserve the opaque status key in storage and item IDs, sanitize only its display.
function statusName(key: string): string {
	return sanitizeExtensionStatusText(key) || "Extension";
}

export function buildItems(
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
		const items: SettingItem[] = (Object.keys(featureSettingLabels) as FeatureSettingId[]).map((key) => ({
			id: key,
			label: featureSettingLabels[key],
			description: featureSettingDescriptions[key],
			currentValue: featureValue(config.features[key]),
			values: featureStateValues,
		}));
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
				description: "In full mode, trailing directories to show (0 = all, max 5). Ignored for basename.",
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

	const statuses = Array.from(activeStatuses.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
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
		const name = statusName(key);
		const sanitizedText = sanitizeExtensionStatusText(value);
		const description = sanitizedText ? `Current status: ${sanitizedText}` : undefined;
		return [
			{
				id: thirdPartyStatusSettingId(key, "placement"),
				label: `${name} placement`,
				description,
				currentValue: getExtensionStatusPlacement(config, key),
				values: extensionStatusPlacementValues,
			},
			{
				id: thirdPartyStatusSettingId(key, "colorMode"),
				label: `${name} color`,
				description,
				currentValue: getExtensionStatusColorMode(config, key),
				values: extensionStatusColorModeValues,
			},
		];
	});
}

function setStatusOption(id: string, value: string, deps: SettingsCommandDeps): string | undefined {
	const setting = thirdPartyStatusSettingFromId(id);
	if (!setting) return undefined;
	const name = statusName(setting.key);
	if (setting.kind === "placement" && isExtensionStatusPlacement(value)) {
		deps.setExtensionStatusPlacement(setting.key, value);
		return `Third-party status ${name} placement: ${value}`;
	}
	if (setting.kind === "colorMode" && isExtensionStatusColorMode(value)) {
		deps.setExtensionStatusColorMode(setting.key, value);
		return `Third-party status ${name} color: ${value}`;
	}
	return undefined;
}

/** Return a notification only after successfully persisting the option. Editor changes
 * have their own path because Pi must close a modal before swapping the editor. */
export function applySetting(id: string, value: string, deps: SettingsCommandDeps): string | undefined {
	if (isColorSettingId(id) && isColorSource(value)) {
		deps.setColorSources(patchForSetting(id, value));
		return `${colorSettingLabels[id]}: ${value}`;
	}
	if (Object.hasOwn(layoutSettingAppliers, id)) {
		return layoutSettingAppliers[id as LayoutSettingId](value, deps);
	}
	if (isFeatureState(value)) {
		const segment = footerSegmentSettingFromId(id);
		if (segment) {
			deps.setFooterSegments({ [segment]: value === "enabled" });
			return `${footerSegmentSettingLabels[segment]}: ${value}`;
		}
		if (id === FOOTER_PULSE_SETTING_ID) {
			deps.setAnimations({ footerPulse: value === "enabled" });
			return `Footer pulse animation: ${value}`;
		}
	}
	return setStatusOption(id, value, deps);
}

export function formatErrorMessage(error: unknown): string {
	return sanitizeExtensionStatusText(error instanceof Error ? error.message : String(error));
}
