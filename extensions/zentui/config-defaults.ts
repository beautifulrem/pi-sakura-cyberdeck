import type { ResolvedIcons } from "./icons";
import type { ColorSource, ColorSpec } from "./style";

export type { ColorSource, ColorSpec } from "./style";
export type { IconMode } from "./icons";

export type ContextStyle = "text" | "gauge" | "text+gauge";
export type SeparatorStyle = "pipe" | "dot" | "chevron" | "none";

export type ContextThresholds = {
	warning: number;
	error: number;
};

export type PathDisplayMode = "basename" | "full";

export type PathDisplayConfig = {
	mode: PathDisplayMode;
	/** Trailing directories to show in full mode. 0 = unlimited; clamped to 0..5. */
	depth: number;
};

export type GitBranchMaxLength = "full" | number;

export type GitBranchConfig = {
	maxLength: GitBranchMaxLength;
};

export type ColorSourcesConfig = {
	starship: ColorSource;
	editor: ColorSource;
	userMessages: ColorSource;
};

export type UiFeaturesConfig = {
	editor: boolean;
	statusLine: boolean;
	copyFriendly: boolean;
	/** Zentui styling of transcript messages, tool blocks and selector borders. */
	messageStyle: boolean;
	/** Collapse visible thinking blocks into a compact "✦ Thought trail" digest. */
	thinkingTrail: boolean;
};

export type AnimationsConfig = {
	/** Shimmer the footer gradients while the agent is working (re-renders 4×/s). */
	footerPulse: boolean;
};

export type FooterSegmentsConfig = {
	cwd: boolean;
	gitBranch: boolean;
	gitStatus: boolean;
	gitCounts: boolean;
	gitCommit: boolean;
	gitMetrics: boolean;
	runtime: boolean;
	context: boolean;
	tokens: boolean;
	cost: boolean;
	sessionDuration: boolean;
	username: boolean;
	time: boolean;
	os: boolean;
	packageVersion: boolean;
};

export type ExtensionStatusPlacement = "off" | "left" | "middle" | "right";
export type ExtensionStatusColorMode = "zentui" | "original";

/**
 * Starship `git_commit`-style options.
 * See https://starship.rs/config/#git-commit
 */
export type GitCommitConfig = {
	hashLength: number;
	onlyDetached: boolean;
	showTag: boolean;
};

/**
 * Starship `git_metrics`-style options.
 * See https://starship.rs/config/#git-metrics
 */
export type GitMetricsConfig = {
	onlyNonzero: boolean;
	ignoreSubmodules: boolean;
};

export const DEFAULT_EXTENSION_STATUS_COLOR_MODE: ExtensionStatusColorMode = "zentui";

export type ExtensionStatusesConfig = {
	defaultPlacement: ExtensionStatusPlacement;
	placements: Record<string, ExtensionStatusPlacement>;
	colorModes: Record<string, ExtensionStatusColorMode>;
};

/** Background git/runtime rescan; branch switches and agent turns refresh sooner. */
export const DEFAULT_PROJECT_REFRESH_INTERVAL_MS = 60_000;
export const MIN_PROJECT_REFRESH_INTERVAL_MS = 5_000;

export type PolishedTuiConfig = {
	projectRefreshIntervalMs: number;
	footerFormat: string;
	separator: SeparatorStyle;
	contextStyle: ContextStyle;
	contextThresholds: ContextThresholds;
	pathDisplay: PathDisplayConfig;
	gitBranch: GitBranchConfig;
	icons: ResolvedIcons;
	colors: {
		cwd: ColorSpec;
		gitBranch: ColorSpec;
		gitStatus: ColorSpec;
		contextNormal: ColorSpec;
		contextWarning: ColorSpec;
		contextError: ColorSpec;
		tokens: ColorSpec;
		cost: ColorSpec;
		separator: ColorSpec;
		runtimePrefix: ColorSpec;
		extensionStatus: ColorSpec;
		sessionDuration: ColorSpec;
		packageVersion: ColorSpec;
		gitCommit: ColorSpec;
		gitMetricsAdded: ColorSpec;
		gitMetricsDeleted: ColorSpec;
		username: ColorSpec;
		time: ColorSpec;
		os: ColorSpec;
		editorAccent?: ColorSpec;
		editorPrompt?: ColorSpec;
		editorBorder?: ColorSpec;
		editorModel?: ColorSpec;
		editorProvider?: ColorSpec;
		editorThinking?: ColorSpec;
		editorThinkingMinimal?: ColorSpec;
		editorThinkingLow?: ColorSpec;
		editorThinkingMedium?: ColorSpec;
		editorThinkingHigh?: ColorSpec;
		editorThinkingXhigh?: ColorSpec;
		editorThinkingMax?: ColorSpec;
	};
	colorSources: ColorSourcesConfig;
	features: UiFeaturesConfig;
	animations: AnimationsConfig;
	footerSegments: FooterSegmentsConfig;
	gitCommit: GitCommitConfig;
	gitMetrics: GitMetricsConfig;
	extensionStatuses: ExtensionStatusesConfig;
};

export const DEFAULT_COLORS: PolishedTuiConfig["colors"] = {
	cwd: "bold #F2A7C6",
	gitBranch: "bold #C7B8F5",
	gitStatus: "bold #F6BC9A",
	contextNormal: "#9FD3F2",
	contextWarning: "bold #F3D98B",
	contextError: "bold #FF8FA3",
	tokens: "#A99BAE",
	cost: "#F6BC9A",
	separator: "#877C8F",
	runtimePrefix: "#9FD3F2",
	extensionStatus: "#EFC3E6",
	sessionDuration: "#F3D98B",
	packageVersion: "#F6BC9A",
	gitCommit: "#AEE5C5",
	gitMetricsAdded: "#AEE5C5",
	gitMetricsDeleted: "#FF8FA3",
	username: "#F3D98B",
	time: "#F3D98B",
	os: "#F7EEF8",
	editorAccent: "bold #F2A7C6",
	editorPrompt: "bold #F2A7C6",
	editorBorder: "sakura-macaron-gradient",
	editorModel: "bold #F2A7C6",
	editorProvider: "#B8BEDD",
	editorThinking: "#C7B8F5",
	editorThinkingMinimal: "#877C8F",
	editorThinkingLow: "#9FD3F2",
	editorThinkingMedium: "#EFC3E6",
	editorThinkingHigh: "bold #F2A7C6",
	editorThinkingXhigh: "bold #C7B8F5",
	editorThinkingMax: "bold #FF8FA3",
};

export const DEFAULT_COLOR_SOURCES: ColorSourcesConfig = {
	starship: "terminal",
	editor: "terminal",
	userMessages: "theme",
};

export const DEFAULT_FEATURES: UiFeaturesConfig = {
	editor: true,
	statusLine: true,
	copyFriendly: false,
	messageStyle: true,
	thinkingTrail: true,
};

export const DEFAULT_ANIMATIONS: AnimationsConfig = {
	footerPulse: false,
};

export const DEFAULT_FOOTER_SEGMENTS: FooterSegmentsConfig = {
	cwd: true,
	gitBranch: true,
	gitStatus: true,
	gitCounts: false,
	runtime: true,
	context: true,
	tokens: true,
	cost: true,
	sessionDuration: false,
	username: false,
	time: false,
	os: true,
	packageVersion: false,
	gitCommit: false,
	gitMetrics: false,
};

export const DEFAULT_GIT_COMMIT: GitCommitConfig = { hashLength: 7, onlyDetached: true, showTag: true };
export const DEFAULT_GIT_METRICS: GitMetricsConfig = { onlyNonzero: true, ignoreSubmodules: false };
export const DEFAULT_CONTEXT_THRESHOLDS: ContextThresholds = { warning: 70, error: 90 };
export const DEFAULT_PATH_DISPLAY: PathDisplayConfig = { mode: "basename", depth: 0 };
export const DEFAULT_GIT_BRANCH_MAX_LENGTH: GitBranchMaxLength = 30;
export const DEFAULT_SEPARATOR: SeparatorStyle = "chevron";
export const DEFAULT_CONTEXT_STYLE: ContextStyle = "text+gauge";
/** Empty = segment-toggle layout (a format string would override the segment toggles). */
export const DEFAULT_FOOTER_FORMAT = "";
export const DEFAULT_EXTENSION_PLACEMENTS: Record<string, ExtensionStatusPlacement> = {
	"codex-goal": "middle",
	"xai-usage": "right",
};
