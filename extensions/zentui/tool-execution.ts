import type { Theme } from "@earendil-works/pi-coding-agent";
import { paintFg, type RGB } from "../shared/color";
import { LEFT_RAIL } from "./card-frame";
import { installFramedCard } from "./card-renderer";
import { sanitizeDisplayText } from "./extension-status";
import { componentPrototype } from "./host-components";
import { collectPanelBgWrappers, TOOL_PANEL_BG_TOKENS } from "./panel-bg";
import { safeThemeFg } from "./style";

export { frameBottom, frameTop, mapCardMouseEvent } from "./card-frame";

/**
 * Tool card chrome: sakura gradient title frame + status rail around Pi's own tool rendering.
 *
 * Body lines are Pi's render output at `width - 3` columns, with only Pi's outer panel background
 * fill (`toolPendingBg` / `toolSuccessBg` / `toolErrorBg`) stripped so the framed card stays
 * transparent on any theme; foreground styles, semantic colors, and any ANSI background emitted
 * by tool output itself stay untouched. Only hidden cards stay stock; `renderShell: "self"` tools
 * such as `edit` and results with images (e.g. `read` of a PNG on a vision model, browser
 * screenshots) are framed like any other. Terminal image rows are passed through untouched apart
 * from the left rail (see `railLine`).
 *
 * Why a component hook instead of `pi.registerToolRenderer()`: that API selects a tool's own
 * `renderShell`/`renderCall`/`renderResult`, which draws the *inside* of the tool row. This card
 * frames the whole rendered row (Pi's box, title and status) and remaps mouse hit-testing to it,
 * so it has to hook `ToolExecutionComponent` itself. The hook is registered through
 * `installPrototypePatch` (idempotent, removable, shielded from other Zentui forks).
 */

type Cleanup = () => void;
type ToolStatus = "running" | "ok" | "error";

/** Private ToolExecutionComponent fields read defensively (present in Pi 0.87.1 and 0.99.1). */
type ToolExecutionRuntime = {
	isPartial?: unknown;
	result?: { isError?: unknown; details?: unknown };
	toolName?: unknown;
	hideComponent?: unknown;
};

// Running always uses Sakura sky blue (#9FD3F2) because Pi themes have no semantic running-status
// token (`toolTitle` is neutral text on Pi's built-in system/dark/light themes). Settled cards
// follow the active theme's `success`/`error` tokens and fall back to these RGBs without a theme.
const STATUS_RGB: Record<ToolStatus, RGB> = {
	running: [159, 211, 242],
	ok: [174, 229, 197],
	error: [255, 143, 163],
};

function toolStatus(runtime: ToolExecutionRuntime): ToolStatus | undefined {
	if (typeof runtime.isPartial !== "boolean") return undefined; // unknown shape: stay stock
	if (runtime.isPartial) return "running";
	return runtime.result?.isError === true ? "error" : "ok";
}

function toolLabelName(runtime: ToolExecutionRuntime): string {
	const raw = typeof runtime.toolName === "string" && runtime.toolName ? runtime.toolName : "tool";
	// Chrome only (never body content): drop control characters so the frame cannot be corrupted.
	return sanitizeDisplayText(raw).replaceAll("_", " ").toUpperCase() || "TOOL";
}

export type DiffStats = { added: number; removed: number };

function parseHunkHeader(line: string): { oldLeft: number; newLeft: number } | undefined {
	if (!line.startsWith("@@")) return undefined;
	const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
	if (!hunk) return undefined;
	return { oldLeft: Number(hunk[1] ?? 1), newLeft: Number(hunk[2] ?? 1) };
}

/**
 * `+N −M` from the tool result's own unified diff (`result.details.diff`, as Pi's edit tool
 * provides). Read, never rewritten — unlike counting markers in the rendered body.
 */
export function diffStats(diff: string | undefined): DiffStats | undefined {
	if (typeof diff !== "string" || !diff) return undefined;
	let added = 0;
	let removed = 0;
	let oldLeft = 0;
	let newLeft = 0;
	for (const line of diff.split(/\r?\n/)) {
		const hunk = parseHunkHeader(line);
		if (hunk) {
			({ oldLeft, newLeft } = hunk);
			continue;
		}
		const inHunk = oldLeft > 0 || newLeft > 0;
		if (!inHunk && /^(?:\+\+\+|---)/.test(line)) continue;
		if (line.startsWith("+")) {
			added += 1;
			newLeft = Math.max(0, newLeft - 1);
		} else if (line.startsWith("-")) {
			removed += 1;
			oldLeft = Math.max(0, oldLeft - 1);
		} else if (line.startsWith(" ") || line === "") {
			oldLeft = Math.max(0, oldLeft - 1);
			newLeft = Math.max(0, newLeft - 1);
		}
	}
	return added || removed ? { added, removed } : undefined;
}

/**
 * Diff stats per result object. Pi replaces `result` on every update, so cached frames reuse the
 * counts without re-parsing a possibly large diff; the stored diff string still guards against a
 * result whose details were changed in place.
 */
const resultStats = new WeakMap<object, { diff: string | undefined; stats: DiffStats | undefined }>();

function statsForResult(result: ToolExecutionRuntime["result"]): DiffStats | undefined {
	const details = result?.details as { diff?: unknown } | undefined;
	const diff = typeof details?.diff === "string" ? details.diff : undefined;
	if (!result || typeof result !== "object") return diffStats(diff);
	const known = resultStats.get(result);
	if (known && known.diff === diff) return known.stats;
	const stats = diffStats(diff);
	resultStats.set(result, { diff, stats });
	return stats;
}

function statsSuffix(stats: DiffStats | undefined): string {
	if (!stats) return "";
	const parts: string[] = [];
	if (stats.added > 0) parts.push(`+${stats.added}`);
	if (stats.removed > 0) parts.push(`−${stats.removed}`);
	return parts.length ? ` · ${parts.join(" ")}` : "";
}

function statusText(status: ToolStatus, name: string, stats: DiffStats | undefined): string {
	const tail = statsSuffix(stats);
	if (status === "running") return `◆ ${name}${tail} · RUNNING`;
	if (status === "error") return `× ${name}${tail} · FAILED`;
	return `✓ ${name}${tail} · COMPLETE`;
}

function statusThemeRole(status: ToolStatus): "success" | "error" | undefined {
	if (status === "error") return "error";
	if (status === "ok") return "success";
	return undefined;
}

export function installToolExecutionStyle(
	getTheme?: () => Theme | undefined,
	getRightInset?: () => number,
): Cleanup {
	const prototype = componentPrototype("ToolExecutionComponent");
	if (!prototype) return () => {};
	return installFramedCard(
		prototype,
		"tool-execution",
		(receiver) => {
			const runtime = receiver as ToolExecutionRuntime;
			const status = toolStatus(runtime);
			if (!status || runtime.hideComponent === true) return undefined;
			const theme = getTheme?.();
			const role = statusThemeRole(status);
			return {
				label: statusText(status, toolLabelName(runtime), statsForResult(runtime.result)),
				left: role && theme ? safeThemeFg(theme, role, LEFT_RAIL) : paintFg(STATUS_RGB[status], LEFT_RAIL),
				backgrounds: collectPanelBgWrappers(TOOL_PANEL_BG_TOKENS, theme),
			};
		},
		getRightInset,
	);
}
