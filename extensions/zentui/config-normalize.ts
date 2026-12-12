import { isJsonObject as isRecord } from "../shared/config-file";
import { ICON_GLYPH_KEYS, type IconGlyphs, normalizeIconMode, resolveConfiguredIcons } from "./icons";
import { isSupportedColorSpec } from "./style";
import {
	DEFAULT_ANIMATIONS,
	DEFAULT_COLORS,
	DEFAULT_COLOR_SOURCES,
	DEFAULT_CONTEXT_STYLE,
	DEFAULT_CONTEXT_THRESHOLDS,
	DEFAULT_EXTENSION_PLACEMENTS,
	DEFAULT_EXTENSION_STATUS_COLOR_MODE,
	DEFAULT_FEATURES,
	DEFAULT_FOOTER_FORMAT,
	DEFAULT_FOOTER_SEGMENTS,
	DEFAULT_GIT_BRANCH_MAX_LENGTH,
	DEFAULT_GIT_COMMIT,
	DEFAULT_GIT_METRICS,
	DEFAULT_PATH_DISPLAY,
	DEFAULT_PROJECT_REFRESH_INTERVAL_MS,
	DEFAULT_SEPARATOR,
	MIN_PROJECT_REFRESH_INTERVAL_MS,
	type ColorSourcesConfig,
	type ContextStyle,
	type ContextThresholds,
	type ExtensionStatusColorMode,
	type ExtensionStatusPlacement,
	type ExtensionStatusesConfig,
	type GitBranchConfig,
	type GitBranchMaxLength,
	type GitCommitConfig,
	type GitMetricsConfig,
	type PathDisplayConfig,
	type PathDisplayMode,
	type PolishedTuiConfig,
	type SeparatorStyle,
	type UiFeaturesConfig,
} from "./config-defaults";

/** Prototype-free record so user-controlled keys like `__proto__` stay plain data. */
function nullProtoRecord<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
	const record = Object.create(null) as Record<string, T>;
	for (const [key, value] of entries) record[key] = value;
	return record;
}

function parseProjectRefreshIntervalMs(value: unknown): number {
	if (value === 0) return 0;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_PROJECT_REFRESH_INTERVAL_MS;
	}

	const interval = Math.round(value);
	if (interval <= 0) return 0;
	// Node converts timer delays above the signed 32-bit range into 1 ms.
	return Math.min(2_147_483_647, Math.max(MIN_PROJECT_REFRESH_INTERVAL_MS, interval));
}

function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

export function parseContextStyle(value: unknown): ContextStyle {
	if (value === "text" || value === "gauge" || value === "text+gauge") return value;
	return DEFAULT_CONTEXT_STYLE;
}

export function isSeparatorStyle(value: unknown): value is SeparatorStyle {
	return value === "pipe" || value === "dot" || value === "chevron" || value === "none";
}

export function parseSeparatorStyle(value: unknown): SeparatorStyle {
	return isSeparatorStyle(value) ? value : DEFAULT_SEPARATOR;
}

function parseContextThresholds(value: unknown): ContextThresholds {
	const defaults = DEFAULT_CONTEXT_THRESHOLDS;
	if (!isRecord(value)) return { ...defaults };

	const warningRaw = value.warning;
	const errorRaw = value.error;
	let warning =
		typeof warningRaw === "number" && Number.isFinite(warningRaw)
			? clampPercent(Math.round(warningRaw))
			: defaults.warning;
	let error =
		typeof errorRaw === "number" && Number.isFinite(errorRaw)
			? clampPercent(Math.round(errorRaw))
			: defaults.error;
	if (error < warning) {
		const swapped = warning;
		warning = error;
		error = swapped;
	}
	return { warning, error };
}

const MAX_PATH_DISPLAY_DEPTH = 5;

export function isPathDisplayMode(value: unknown): value is PathDisplayMode {
	return value === "full" || value === "basename";
}

export function normalizePathDisplayDepth(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.max(0, Math.min(MAX_PATH_DISPLAY_DEPTH, Math.floor(value)));
}

function parsePathDisplay(value: unknown): PathDisplayConfig {
	const defaults = DEFAULT_PATH_DISPLAY;
	if (!isRecord(value)) return { ...defaults };
	const mode = isPathDisplayMode(value.mode) ? value.mode : defaults.mode;
	const depth = normalizePathDisplayDepth(value.depth) ?? defaults.depth;
	return { mode, depth };
}

export function normalizeGitBranchMaxLength(value: unknown): GitBranchMaxLength {
	if (value === "full") return value;
	if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	return DEFAULT_GIT_BRANCH_MAX_LENGTH;
}

function parseGitBranchConfig(value: unknown): GitBranchConfig {
	if (!isRecord(value)) return { maxLength: DEFAULT_GIT_BRANCH_MAX_LENGTH };
	return {
		maxLength: normalizeGitBranchMaxLength(value.maxLength),
	};
}

function stringValue(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function colorValue(record: Record<string, unknown>, key: string): string | undefined {
	const value = stringValue(record, key);
	if (key === "editorBorder" && value === "sakura-macaron-gradient") return value;
	return value !== undefined && isSupportedColorSpec(value) ? value : undefined;
}

function normalizeIconOverrides(record: Record<string, unknown>): Partial<IconGlyphs> {
	return Object.fromEntries(
		ICON_GLYPH_KEYS.flatMap((key) => {
			const value = stringValue(record, key);
			return value === undefined ? [] : [[key, value]];
		}),
	) as Partial<IconGlyphs>;
}

function normalizeColors(record: Record<string, unknown>): PolishedTuiConfig["colors"] {
	const colors = { ...DEFAULT_COLORS };
	for (const key of Object.keys(colors) as (keyof typeof colors)[]) {
		let value = colorValue(record, key);
		if (key === "cwd") value ??= colorValue(record, "cwdText");
		if (key === "gitBranch") value ??= colorValue(record, "git");
		if (value !== undefined) colors[key] = value;
	}
	return colors;
}

/** Loading and patching accept exactly the same known keys and values. */
export function booleanOverrides<T extends Record<string, boolean>>(defaults: T, value: unknown): Partial<T> {
	if (!isRecord(value)) return {};
	return Object.fromEntries(
		Object.entries(value).filter(([key, flag]) => Object.hasOwn(defaults, key) && typeof flag === "boolean"),
	) as Partial<T>;
}

export function colorSourceOverrides(value: unknown): Partial<ColorSourcesConfig> {
	if (!isRecord(value)) return {};
	return Object.fromEntries(
		Object.entries(value).filter(
			([key, source]) =>
				Object.hasOwn(DEFAULT_COLOR_SOURCES, key) && (source === "theme" || source === "terminal"),
		),
	);
}

export function normalizeUiFeatures(value: unknown): UiFeaturesConfig {
	const features = { ...DEFAULT_FEATURES, ...booleanOverrides(DEFAULT_FEATURES, value) };
	// Before 1.1.7 message styling was tied to the editor switch.
	if (isRecord(value) && typeof value.messageStyle !== "boolean") features.messageStyle = features.editor;
	return features;
}

/** Clamp hashLength to Git's valid abbreviation range [4, 40]. */
function normalizeGitHashLength(value: unknown): number {
	if (typeof value !== "number" && typeof value !== "string") return DEFAULT_GIT_COMMIT.hashLength;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return DEFAULT_GIT_COMMIT.hashLength;
	const rounded = Math.round(parsed);
	return Math.min(40, Math.max(4, rounded));
}

function normalizeGitCommitConfig(record: Record<string, unknown>): GitCommitConfig {
	return {
		hashLength: normalizeGitHashLength(record.hashLength),
		onlyDetached:
			typeof record.onlyDetached === "boolean" ? record.onlyDetached : DEFAULT_GIT_COMMIT.onlyDetached,
		showTag: typeof record.showTag === "boolean" ? record.showTag : DEFAULT_GIT_COMMIT.showTag,
	};
}

function normalizeGitMetricsConfig(record: Record<string, unknown>): GitMetricsConfig {
	return {
		onlyNonzero:
			typeof record.onlyNonzero === "boolean" ? record.onlyNonzero : DEFAULT_GIT_METRICS.onlyNonzero,
		ignoreSubmodules:
			typeof record.ignoreSubmodules === "boolean"
				? record.ignoreSubmodules
				: DEFAULT_GIT_METRICS.ignoreSubmodules,
	};
}

export function isExtensionStatusPlacement(value: unknown): value is ExtensionStatusPlacement {
	return value === "off" || value === "left" || value === "middle" || value === "right";
}

export function isExtensionStatusColorMode(value: unknown): value is ExtensionStatusColorMode {
	return value === "zentui" || value === "original";
}

export function isValidExtensionStatusKey(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function normalizeExtensionStatuses(record: Record<string, unknown>): ExtensionStatusesConfig {
	const explicitDefault = isExtensionStatusPlacement(record.defaultPlacement);
	const defaultPlacement = isExtensionStatusPlacement(record.defaultPlacement)
		? record.defaultPlacement
		: "right";
	const placements = nullProtoRecord([
		// Built-in per-key placements sit under the user's own. Zentui's saves write this
		// section without `defaultPlacement`, so saving one status must not move codex-goal
		// to the right; a hand-written `defaultPlacement` is a global choice and still wins.
		...(explicitDefault ? [] : Object.entries(DEFAULT_EXTENSION_PLACEMENTS)),
		...(isRecord(record.placements)
			? Object.entries(record.placements).filter(
					(entry): entry is [string, ExtensionStatusPlacement] =>
						isValidExtensionStatusKey(entry[0]) && isExtensionStatusPlacement(entry[1]),
				)
			: []),
	]);
	const colorModes = nullProtoRecord(
		isRecord(record.colorModes)
			? Object.entries(record.colorModes).filter(
					(entry): entry is [string, ExtensionStatusColorMode] =>
						isValidExtensionStatusKey(entry[0]) && isExtensionStatusColorMode(entry[1]),
				)
			: [],
	);

	return {
		defaultPlacement,
		placements,
		colorModes,
	};
}

export function mergeConfig(parsed: unknown): PolishedTuiConfig {
	const config = isRecord(parsed) ? parsed : {};
	const iconsRecord = isRecord(config.icons) ? config.icons : {};
	return {
		projectRefreshIntervalMs: parseProjectRefreshIntervalMs(config.projectRefreshIntervalMs),
		footerFormat: stringValue(config, "footerFormat") ?? DEFAULT_FOOTER_FORMAT,
		separator: parseSeparatorStyle(config.separator),
		contextStyle: parseContextStyle(config.contextStyle),
		contextThresholds: parseContextThresholds(config.contextThresholds),
		pathDisplay: parsePathDisplay(config.pathDisplay),
		gitBranch: parseGitBranchConfig(config.gitBranch),
		icons: resolveConfiguredIcons(normalizeIconMode(iconsRecord.mode), normalizeIconOverrides(iconsRecord)),
		colors: normalizeColors(isRecord(config.colors) ? config.colors : {}),
		colorSources: { ...DEFAULT_COLOR_SOURCES, ...colorSourceOverrides(config.colorSources) },
		features: normalizeUiFeatures(config.features),
		animations: { ...DEFAULT_ANIMATIONS, ...booleanOverrides(DEFAULT_ANIMATIONS, config.animations) },
		footerSegments: {
			...DEFAULT_FOOTER_SEGMENTS,
			...booleanOverrides(DEFAULT_FOOTER_SEGMENTS, config.footerSegments),
		},
		gitCommit: isRecord(config.gitCommit)
			? normalizeGitCommitConfig(config.gitCommit)
			: { ...DEFAULT_GIT_COMMIT },
		gitMetrics: isRecord(config.gitMetrics)
			? normalizeGitMetricsConfig(config.gitMetrics)
			: { ...DEFAULT_GIT_METRICS },
		extensionStatuses: normalizeExtensionStatuses(
			isRecord(config.extensionStatuses) ? config.extensionStatuses : {},
		),
	};
}

/** Built-in defaults: exactly what an empty or missing config file resolves to. */
export const defaultConfig: PolishedTuiConfig = mergeConfig({});

export function getExtensionStatusPlacement(
	config: PolishedTuiConfig,
	key: string,
): ExtensionStatusPlacement {
	const placements = config.extensionStatuses.placements;
	const placement = Object.hasOwn(placements, key) ? placements[key] : undefined;
	return isExtensionStatusPlacement(placement) ? placement : config.extensionStatuses.defaultPlacement;
}

export function getExtensionStatusColorMode(
	config: PolishedTuiConfig,
	key: string,
): ExtensionStatusColorMode {
	const colorModes = config.extensionStatuses.colorModes;
	const colorMode = Object.hasOwn(colorModes, key) ? colorModes[key] : undefined;
	return isExtensionStatusColorMode(colorMode) ? colorMode : DEFAULT_EXTENSION_STATUS_COLOR_MODE;
}
