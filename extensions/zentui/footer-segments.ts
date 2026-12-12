import type { SeparatorStyle } from "./config";
import type { FooterRenderContext } from "./footer-context";
import {
	canonicalFormatVar,
	parseFooterFormat,
	renderFormatSplit,
	stripOrphanSeparators,
} from "./footer-format";
import {
	buildSessionDurationLabel,
	formatGitCommitSegment,
	formatGitMetricsSegment,
	formatPackageVersionSegment,
	formatRuntimeSegment,
	formatTimeLabel,
	formatUsernameHostLabel,
} from "./format";
import { resolveRuntimeSymbol } from "./icons";
import { renderStyleForSource } from "./style";

export const SEPARATOR_TEXT: Record<SeparatorStyle, string> = {
	pipe: " | ",
	dot: " · ",
	chevron: " › ",
	none: " ",
};

export type FooterSegmentContent = {
	left: string;
	middle: string;
	right: string;
};

function renderFormattedRuntime(rc: FooterRenderContext): string {
	if (!rc.state.runtime) return "";
	const symbol = resolveRuntimeSymbol(rc.state.runtime.name, rc.state.runtime.symbol, rc.iconMode);
	const label = rc.state.runtime.version ? `${symbol} ${rc.state.runtime.version}` : symbol;
	return renderStyleForSource(rc.theme, rc.colorSource, rc.state.runtime.style, label);
}

function renderFormattedBranch(rc: FooterRenderContext): string {
	if (!rc.branchText) return "";
	const icon = rc.getGitIcon();
	const styled = rc.gitColor(rc.branchText);
	return icon ? `${icon} ${styled}` : styled;
}

const VARIABLE_RENDERERS: ReadonlyMap<string, (rc: FooterRenderContext) => string> = new Map<
	string,
	(rc: FooterRenderContext) => string
>([
	["cwd", (rc) => rc.getCwdLabel()],
	["git_branch", renderFormattedBranch],
	["git_status", (rc) => rc.getGitStatusBlock()],
	["git_state", (rc) => rc.getGitStateBlock()],
	["runtime", renderFormattedRuntime],
	[
		"session_duration",
		(rc) =>
			rc.state.sessionStartEpoch
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.sessionDuration,
						buildSessionDurationLabel(rc.state.sessionStartEpoch, rc.nowMs),
					)
				: "",
	],
	[
		"username",
		(rc) =>
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.username,
				formatUsernameHostLabel(rc.config.icons.username),
			),
	],
	["os", (rc) => rc.getOsSegment()],
	[
		"time",
		(rc) =>
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.time,
				formatTimeLabel(rc.config.icons.time, rc.nowMs),
			),
	],
	["context", (rc) => rc.getContextSegment()],
	["tokens", (rc) => rc.getTokensSegment()],
	["cost", (rc) => rc.getCostSegment()],
	[
		"package",
		(rc) =>
			formatPackageVersionSegment(
				rc.theme,
				rc.state.packageVersion,
				rc.colorSource,
				rc.iconMode,
				rc.config.icons.package,
				rc.config.colors.packageVersion,
			),
	],
	[
		"package_version",
		(rc) =>
			rc.state.packageVersion?.version
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.packageVersion,
						rc.state.packageVersion.version,
					)
				: "",
	],
	[
		"sep",
		(rc) => renderStyleForSource(rc.theme, rc.colorSource, rc.config.colors.separator, rc.separatorRaw),
	],
	[
		"git_commit",
		(rc) =>
			formatGitCommitSegment(
				rc.theme,
				rc.state.commit,
				rc.config.gitCommit,
				rc.colorSource,
				rc.config.colors.gitCommit,
			),
	],
	[
		"git_tag",
		(rc) =>
			rc.config.gitCommit.showTag && rc.state.commit?.tag
				? renderStyleForSource(rc.theme, rc.colorSource, rc.config.colors.gitCommit, rc.state.commit.tag)
				: "",
	],
	[
		"git_metrics",
		(rc) =>
			formatGitMetricsSegment(
				rc.theme,
				rc.state.metrics,
				rc.config.gitMetrics,
				rc.colorSource,
				rc.config.colors.gitMetricsAdded,
				rc.config.colors.gitMetricsDeleted,
			),
	],
	[
		"git_added",
		(rc) =>
			rc.state.metrics
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.gitMetricsAdded,
						`+${rc.state.metrics.added}`,
					)
				: "",
	],
	[
		"git_deleted",
		(rc) =>
			rc.state.metrics
				? renderStyleForSource(
						rc.theme,
						rc.colorSource,
						rc.config.colors.gitMetricsDeleted,
						`−${rc.state.metrics.deleted}`,
					)
				: "",
	],
]);

export function renderFooterVariable(rc: FooterRenderContext, name: string): string {
	const renderer = VARIABLE_RENDERERS.get(canonicalFormatVar(name));
	return renderer ? renderer(rc) : "";
}

function buildDetachedCommitTag(rc: FooterRenderContext): string {
	if (!rc.config.footerSegments.gitCommit || !rc.state.commit?.oid) return "";
	const shortHash = rc.state.commit.oid.slice(0, rc.config.gitCommit.hashLength);
	const tag = rc.config.gitCommit.showTag && rc.state.commit.tag ? rc.state.commit.tag : "";
	const inner = tag ? `${shortHash} ${tag}` : shortHash;
	return renderStyleForSource(rc.theme, rc.colorSource, rc.config.colors.gitCommit, `(${inner})`);
}

function buildDefaultBranchLabel(rc: FooterRenderContext): string {
	const segments = rc.config.footerSegments;
	const parts: string[] = [];
	if (segments.gitBranch) {
		if (rc.branchText) {
			parts.push("on", rc.getGitIcon(), rc.gitColor(rc.branchText));
		} else if (rc.detachedHead) {
			// `HEAD` uses git-branch style; `(hash)` uses git-commit style
			// (bold green) per Starship `git_commit` format.
			parts.push("on", rc.getGitIcon(), rc.gitColor("HEAD"), buildDetachedCommitTag(rc));
		}
	}
	if (segments.gitStatus) parts.push(rc.getGitStatusBlock());
	if (segments.gitBranch || segments.gitStatus) parts.push(rc.getGitStateBlock());
	return parts.filter(Boolean).join(" ");
}

function buildDefaultSessionDuration(rc: FooterRenderContext): string {
	if (!rc.config.footerSegments.sessionDuration || !rc.state.sessionStartEpoch) return "";
	const timeLabel = buildSessionDurationLabel(rc.state.sessionStartEpoch, rc.nowMs);
	const prefix = renderStyleForSource(rc.theme, rc.colorSource, "", "up for");
	const time = renderStyleForSource(rc.theme, rc.colorSource, rc.config.colors.sessionDuration, timeLabel);
	return `${prefix} ${time}`;
}

function buildDefaultLeft(rc: FooterRenderContext): string {
	const segments = rc.config.footerSegments;
	const parts: string[] = [];
	if (segments.os) parts.push(rc.getOsSegment());
	if (segments.username) {
		parts.push(
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.username,
				formatUsernameHostLabel(rc.config.icons.username),
			),
		);
	}
	if (segments.cwd) parts.push(rc.getCwdLabel());
	parts.push(buildDefaultBranchLabel(rc));
	// Skip standalone gitCommit when hash is already folded into the branch display on detached HEAD.
	if (segments.gitCommit && !(rc.detachedHead && segments.gitBranch)) {
		parts.push(
			formatGitCommitSegment(
				rc.theme,
				rc.state.commit,
				rc.config.gitCommit,
				rc.colorSource,
				rc.config.colors.gitCommit,
			),
		);
	}
	if (segments.gitMetrics) {
		parts.push(
			formatGitMetricsSegment(
				rc.theme,
				rc.state.metrics,
				rc.config.gitMetrics,
				rc.colorSource,
				rc.config.colors.gitMetricsAdded,
				rc.config.colors.gitMetricsDeleted,
			),
		);
	}
	if (segments.packageVersion) {
		parts.push(
			formatPackageVersionSegment(
				rc.theme,
				rc.state.packageVersion,
				rc.colorSource,
				rc.iconMode,
				rc.config.icons.package,
				rc.config.colors.packageVersion,
			),
		);
	}
	if (segments.runtime) {
		parts.push(
			formatRuntimeSegment(
				rc.theme,
				rc.state.runtime,
				rc.config.colors.runtimePrefix,
				rc.colorSource,
				rc.iconMode,
			),
		);
	}
	parts.push(buildDefaultSessionDuration(rc));
	return parts.filter(Boolean).join(" ");
}

function buildDefaultRight(rc: FooterRenderContext): string {
	const segments = rc.config.footerSegments;
	const parts: string[] = [];
	if (segments.context) parts.push(rc.getContextSegment());
	if (segments.tokens) parts.push(rc.getTokensSegment());
	if (segments.cost) parts.push(rc.getCostSegment());
	if (segments.time) {
		parts.push(
			renderStyleForSource(
				rc.theme,
				rc.colorSource,
				rc.config.colors.time,
				formatTimeLabel(rc.config.icons.time, rc.nowMs),
			),
		);
	}
	return parts.filter(Boolean).join(rc.separator);
}

export function buildDefaultFooterContent(rc: FooterRenderContext): FooterSegmentContent {
	return {
		left: buildDefaultLeft(rc),
		middle: "",
		right: buildDefaultRight(rc),
	};
}

export function buildFormattedFooterContent(rc: FooterRenderContext): FooterSegmentContent {
	const { left, middle, right } = renderFormatSplit(parseFooterFormat(rc.config.footerFormat), (name) =>
		renderFooterVariable(rc, name),
	);
	const glyph = rc.separatorRaw.trim();
	return {
		left: stripOrphanSeparators(left, glyph),
		middle: stripOrphanSeparators(middle, glyph),
		right: stripOrphanSeparators(right, glyph),
	};
}
