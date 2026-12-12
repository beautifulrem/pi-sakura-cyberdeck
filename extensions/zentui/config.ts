import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	describeConfigError,
	isJsonObject as isRecord,
	type JsonObject,
	readJsonConfigFile,
	writeJsonConfigAtomically,
} from "../shared/config-file";
import { normalizeIconMode, type IconMode } from "./icons";
import {
	DEFAULT_ANIMATIONS,
	DEFAULT_FEATURES,
	DEFAULT_FOOTER_SEGMENTS,
	type AnimationsConfig,
	type ColorSourcesConfig,
	type ContextStyle,
	type ExtensionStatusColorMode,
	type ExtensionStatusPlacement,
	type FooterSegmentsConfig,
	type GitBranchConfig,
	type PathDisplayConfig,
	type PolishedTuiConfig,
	type SeparatorStyle,
	type UiFeaturesConfig,
} from "./config-defaults";
import {
	booleanOverrides,
	colorSourceOverrides,
	isExtensionStatusColorMode,
	isExtensionStatusPlacement,
	isPathDisplayMode,
	isValidExtensionStatusKey,
	mergeConfig,
	normalizeGitBranchMaxLength,
	normalizePathDisplayDepth,
	normalizeUiFeatures,
	parseContextStyle,
	parseSeparatorStyle,
} from "./config-normalize";

export type * from "./config-defaults";
export { FOOTER_FORMAT_ALIASES } from "./footer-format";
export {
	defaultConfig,
	getExtensionStatusColorMode,
	getExtensionStatusPlacement,
	isExtensionStatusColorMode,
	isExtensionStatusPlacement,
	isPathDisplayMode,
	isSeparatorStyle,
	mergeConfig,
} from "./config-normalize";

const CONFIG_FILENAME = "sakura-cyberdeck-zentui.json";

/** Resolve the Zentui config path lazily so Pi `--agent-dir` / `PI_CODING_AGENT_DIR` changes after import take effect. */
export function getConfigPath(): string {
	return join(getAgentDir(), CONFIG_FILENAME);
}

function mutateConfig(path: string, mutate: (record: JsonObject) => boolean | void): PolishedTuiConfig {
	const state = readJsonConfigFile(path);
	if (state.kind !== "missing" && state.kind !== "valid") {
		const detail = state.error instanceof Error ? ` (${state.error.message})` : "";
		throw new Error(
			`Refusing to save Zentui config because ${path} is corrupt or unreadable; fix or remove it first.${detail}`,
		);
	}
	const record: JsonObject = state.kind === "valid" ? state.record : {};
	if (mutate(record) === false) {
		return mergeConfig(record);
	}
	writeJsonConfigAtomically(
		state.writePath,
		`${JSON.stringify(record, null, 2)}\n`,
		state.kind === "valid" ? { mode: state.mode } : undefined,
	);
	return mergeConfig(record);
}

export type ConfigLoadResult = {
	config: PolishedTuiConfig;
	/** Set when the file exists but cannot be read or parsed; defaults are used instead. */
	problem?: string;
	/** The file still enables the removed fixed-editor feature. */
	legacyFixedEditorEnabled: boolean;
	/** Any obsolete `fixedEditor` block is present (cleaned up silently unless it was enabled). */
	hasLegacyFixedEditor: boolean;
};

export function loadConfigWithDiagnostics(path = getConfigPath()): ConfigLoadResult {
	const state = readJsonConfigFile(path);
	if (state.kind !== "missing" && state.kind !== "valid") {
		return {
			config: mergeConfig({}),
			problem: `${path}: ${describeConfigError(state.error)}`,
			legacyFixedEditorEnabled: false,
			hasLegacyFixedEditor: false,
		};
	}
	const record = state.kind === "valid" ? state.record : {};
	const legacy = record.fixedEditor;
	return {
		config: mergeConfig(record),
		legacyFixedEditorEnabled: isRecord(legacy) && legacy.enabled === true,
		hasLegacyFixedEditor: legacy !== undefined,
	};
}

export function loadConfig(path = getConfigPath()): PolishedTuiConfig {
	return loadConfigWithDiagnostics(path).config;
}

/** Drop the obsolete `fixedEditor` block (feature removed; Pi has native fullscreen mode). */
export function removeLegacyFixedEditorConfig(path = getConfigPath()): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		delete record.fixedEditor;
	});
}

function recordOrEmpty(value: unknown): JsonObject {
	return isRecord(value) ? value : {};
}

export function saveColorSourcesPatch(
	patch: Partial<ColorSourcesConfig>,
	path = getConfigPath(),
): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		record.colorSources = { ...recordOrEmpty(record.colorSources), ...colorSourceOverrides(patch) };
	});
}

export function saveUiFeaturesPatch(
	patch: Partial<UiFeaturesConfig>,
	path = getConfigPath(),
): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		const existing = { ...recordOrEmpty(record.features) };
		// An absent messageStyle falls back to `editor` (≤1.1.6 configs). Pin the value it
		// resolves to now, so saving only `editor` (e.g. a new user disabling the editor)
		// cannot silently switch message styling too, while legacy files keep their look.
		if (typeof existing.messageStyle !== "boolean") {
			existing.messageStyle = normalizeUiFeatures(existing).messageStyle;
		}
		record.features = { ...existing, ...booleanOverrides(DEFAULT_FEATURES, patch) };
	});
}

export function saveFooterSegmentsPatch(
	patch: Partial<FooterSegmentsConfig>,
	path = getConfigPath(),
): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		record.footerSegments = {
			...recordOrEmpty(record.footerSegments),
			...booleanOverrides(DEFAULT_FOOTER_SEGMENTS, patch),
		};
	});
}

export function saveFooterFormatPatch(value: string, path = getConfigPath()): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		record.footerFormat = typeof value === "string" ? value : "";
	});
}

export function saveIconsModePatch(mode: IconMode, path = getConfigPath()): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		record.icons = { ...recordOrEmpty(record.icons), mode: normalizeIconMode(mode) };
	});
}

export function saveContextStylePatch(style: ContextStyle, path = getConfigPath()): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		record.contextStyle = parseContextStyle(style);
	});
}

export function saveSeparatorPatch(separator: SeparatorStyle, path = getConfigPath()): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		record.separator = parseSeparatorStyle(separator);
	});
}

export function savePathDisplayPatch(
	patch: Partial<PathDisplayConfig>,
	path = getConfigPath(),
): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		if (!isRecord(patch)) return false;
		const hasValidMode = isPathDisplayMode(patch.mode);
		const depth = normalizePathDisplayDepth(patch.depth);
		if (!hasValidMode && depth === undefined) return false;
		const existing = { ...recordOrEmpty(record.pathDisplay) };
		if (hasValidMode) existing.mode = patch.mode;
		if (depth !== undefined) existing.depth = depth;
		record.pathDisplay = existing;
	});
}

export function saveGitBranchPatch(
	patch: Partial<GitBranchConfig>,
	path = getConfigPath(),
): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		const existing = { ...recordOrEmpty(record.gitBranch) };
		if (patch.maxLength !== undefined) existing.maxLength = normalizeGitBranchMaxLength(patch.maxLength);
		record.gitBranch = existing;
	});
}

function saveStatusSetting(
	path: string,
	field: "placements" | "colorModes",
	key: string,
	value: ExtensionStatusPlacement | ExtensionStatusColorMode,
): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		if (!isValidExtensionStatusKey(key)) return false;
		if (field === "placements" ? !isExtensionStatusPlacement(value) : !isExtensionStatusColorMode(value))
			return false;
		const statuses = recordOrEmpty(record.extensionStatuses);
		// A computed property preserves literal "__proto__" keys without invoking setters.
		record.extensionStatuses = { ...statuses, [field]: { ...recordOrEmpty(statuses[field]), [key]: value } };
	});
}

export function saveExtensionStatusPlacement(
	key: string,
	placement: ExtensionStatusPlacement,
	path = getConfigPath(),
): PolishedTuiConfig {
	return saveStatusSetting(path, "placements", key, placement);
}

export function saveExtensionStatusColorMode(
	key: string,
	colorMode: ExtensionStatusColorMode,
	path = getConfigPath(),
): PolishedTuiConfig {
	return saveStatusSetting(path, "colorModes", key, colorMode);
}

export function saveAnimationsPatch(
	patch: Partial<AnimationsConfig>,
	path = getConfigPath(),
): PolishedTuiConfig {
	return mutateConfig(path, (record) => {
		record.animations = {
			...recordOrEmpty(record.animations),
			...booleanOverrides(DEFAULT_ANIMATIONS, patch),
		};
	});
}
