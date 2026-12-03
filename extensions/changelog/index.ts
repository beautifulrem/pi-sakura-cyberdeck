// `/sakura-changelog` — scrollable viewer for this pack's changelog.
//
// After an update, Pi itself shows the new entries under "Extension Updates" (it reads
// the root CHANGELOG.md, or `pi.changelogPath`), records the seen version, and honours
// the `collapseChangelog` setting — so this extension no longer keeps its own notice or
// state file. `/sakura-changelog` remains useful because Pi's `/changelog` only shows
// Pi's own changelog, never package changelogs.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Keybinding,
	type KeyId,
	matchesKey,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { isInteractiveTui, normalizeWidth } from "../shared/tui-context";

export interface ChangelogSection {
	title: string;
	lines: string[];
}

export interface ChangelogEntry {
	version: string;
	date?: string;
	sections: ChangelogSection[];
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ---------------------------------------------------------------------------
// Parsing (pure)

const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})[ \t]*$/;

function matchFenceOpen(line: string): string | undefined {
	const match = FENCE_OPEN.exec(line);
	if (!match) return undefined;
	const marker = match[1]!;
	// CommonMark §4.5: backtick fence info strings cannot contain backticks
	// (single-line inline spans like ```code``` do not open a fenced block).
	if (marker[0] === "`" && line.indexOf("`", match.index + match[0].length) !== -1) {
		return undefined;
	}
	return marker;
}

function closesFence(line: string, fence: string): boolean {
	const match = FENCE_CLOSE.exec(line);
	return !!match && match[1]![0] === fence[0] && match[1]!.length >= fence.length;
}

/** Parses `## [1.2.0] - 2026-09-30` / `## 1.2.0` headings with `###` sections and `-` bullets. */
export function parseChangelog(markdown: string): ChangelogEntry[] {
	const entries: ChangelogEntry[] = [];
	let entry: ChangelogEntry | undefined;
	let section: ChangelogSection | undefined;
	// Markdown soft line breaks: a hard-wrapped bullet or paragraph continues on the next
	// non-bullet line until a blank line or heading ends it.
	let open = false;
	let fence: string | undefined;

	const pushLineToSection = (line: string) => {
		if (!entry) return;
		if (!section) {
			section = { title: "", lines: [] };
			entry.sections.push(section);
		}
		section.lines.push(line);
	};

	for (const raw of markdown.split(/\r?\n/)) {
		const line = raw.trimEnd();
		if (fence !== undefined) {
			if (closesFence(line, fence)) {
				fence = undefined;
				open = false;
			}
			pushLineToSection(line);
			continue;
		}

		const fenceOpen = matchFenceOpen(line);
		if (fenceOpen !== undefined) {
			fence = fenceOpen;
			open = false;
			pushLineToSection(line);
			continue;
		}

		const heading = line.match(/^##\s+\[?v?(\d+\.\d+\.\d+[^\]\s]*)\]?(?:\s+[-–—]\s+(.+))?\s*$/);
		if (heading) {
			entry = { version: heading[1]!, date: heading[2]?.trim(), sections: [] };
			section = undefined;
			open = false;
			entries.push(entry);
			continue;
		}
		if (!entry) continue;
		if (/^#\s/.test(line) || /^##\s/.test(line)) {
			entry = undefined;
			continue;
		}
		const sub = line.match(/^###\s+(.+)$/);
		if (sub) {
			section = { title: sub[1]!.trim(), lines: [] };
			entry.sections.push(section);
			open = false;
			continue;
		}
		if (!line.trim()) {
			open = false;
			continue;
		}
		// Join continuation lines into their bullet/paragraph so the viewer wraps at the
		// terminal width (not at source line breaks) and inline spans can cross lines.
		if (open && section?.lines.length && !isBullet(line)) {
			section.lines[section.lines.length - 1] += ` ${line.trim()}`;
			continue;
		}
		open = true;
		pushLineToSection(line);
	}
	return entries;
}

function stripInlineMarkdown(text: string): string {
	return text
		.replace(/\*\*(.+?)\*\*/g, "$1")
		// A code span closes only with a backtick run of the same length (CommonMark), so a
		// literal ``` with no partner stays as written instead of swallowing later spans.
		.replace(/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, "$2")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

function isBullet(line: string): boolean {
	return /^\s*[-*]\s+/.test(line);
}

function bulletText(line: string): string {
	return stripInlineMarkdown(line.replace(/^\s*[-*]\s+/, ""));
}

/** Full changelog lines (used by the scrollable viewer). */
export function renderChangelogLines(entries: ChangelogEntry[], width: number, theme: Paint): string[] {
	const safeWidth = normalizeWidth(width);
	if (safeWidth <= 0) return [];
	const compact = safeWidth < 16;
	const baseIndent = compact ? "" : "    ";
	const out: string[] = [];
	const wrap = (text: string, indent: string, hanging: string) => {
		const body = wrapTextWithAnsi(text, Math.max(1, safeWidth - hanging.length));
		body.forEach((part, index) => out.push(`${index === 0 ? indent : hanging}${part}`));
	};
	for (const entry of entries) {
		if (out.length) out.push("");
		out.push(theme.bold(theme.fg("accent", `✿ ${entry.version}`)) + (entry.date ? theme.fg("dim", `  ${entry.date}`) : ""));
		for (const section of entry.sections) {
			if (section.title) out.push(theme.fg("mdHeading", compact ? section.title : `  ${section.title}`));
			let fence: string | undefined;
			for (const line of section.lines) {
				if (fence !== undefined) {
					if (closesFence(line, fence)) {
						fence = undefined;
						wrap(theme.fg("dim", line.trim()), baseIndent, baseIndent);
					} else if (!line.trim()) {
						out.push("");
					} else {
						wrap(line, baseIndent, baseIndent);
					}
					continue;
				}
				const fenceOpen = matchFenceOpen(line);
				if (fenceOpen !== undefined) {
					fence = fenceOpen;
					wrap(theme.fg("dim", line.trim()), baseIndent, baseIndent);
					continue;
				}
				const nested = /^\s{2,}[-*]\s+/.test(line);
				if (isBullet(line)) {
					const indent = compact ? "" : nested ? "      " : "    ";
					const hanging = compact ? "" : `${indent}  `;
					wrap(`${theme.fg("dim", nested ? "◦" : "•")} ${bulletText(line)}`, indent, hanging);
				} else {
					wrap(stripInlineMarkdown(line.trim()), baseIndent, baseIndent);
				}
			}
		}
	}
	return out.map((line) => truncateToWidth(line, safeWidth, ""));
}

export type Paint = Pick<Theme, "fg" | "bold">;

// ---------------------------------------------------------------------------
// Files

function readChangelog(): ChangelogEntry[] {
	const path = join(packageRoot, "CHANGELOG.md");
	if (!existsSync(path)) return [];
	try {
		return parseChangelog(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
}

// ---------------------------------------------------------------------------
// Scrollable viewer

type KeybindingsMatcher = {
	matches?: (data: string, keybinding: Keybinding) => boolean;
};

export class ChangelogViewer implements Component {
	readonly capturesViewportInput = true;
	private offset = 0;
	private lastWidth = 0;
	private cache: string[] = [];
	private lastFrameKey = "";
	private lastFrameLines: string[] = [];
	private readonly entries: ChangelogEntry[];
	private readonly theme: Paint;
	private readonly rows: () => number;
	private readonly requestRender: () => void;
	private readonly done: () => void;
	private readonly keybindings: KeybindingsMatcher | undefined;

	constructor(
		entries: ChangelogEntry[],
		theme: Paint,
		rows: () => number,
		requestRender: () => void,
		done: () => void,
		keybindings?: KeybindingsMatcher,
	) {
		this.entries = entries;
		this.theme = theme;
		this.rows = rows;
		this.requestRender = requestRender;
		this.done = done;
		this.keybindings = keybindings;
	}

	private pageSize(): number {
		const rawRows = this.rows();
		const safeRows = typeof rawRows === "number" && Number.isFinite(rawRows) && rawRows > 0 ? Math.floor(rawRows) : 24;
		return Math.max(5, Math.min(40, safeRows - 8));
	}

	private maxOffset(): number {
		return Math.max(0, this.cache.length - this.pageSize());
	}

	private matchesBinding(data: string, binding: Keybinding, fallbackKeys: readonly KeyId[]): boolean {
		if (typeof this.keybindings?.matches === "function") {
			return this.keybindings.matches(data, binding);
		}
		return fallbackKeys.some((key) => matchesKey(data, key));
	}

	private isCloseInput(data: string): boolean {
		return (
			this.matchesBinding(data, "tui.select.cancel", ["escape", "ctrl+c"]) ||
			matchesKey(data, "ctrl+c") ||
			data === "q" ||
			matchesKey(data, "return")
		);
	}

	private nextScrollOffset(data: string, max: number): number | undefined {
		if (this.matchesBinding(data, "tui.select.up", ["up"]) || data === "k") return this.offset - 1;
		if (this.matchesBinding(data, "tui.select.down", ["down"]) || data === "j") return this.offset + 1;
		if (this.matchesBinding(data, "tui.select.pageUp", ["pageUp"])) return this.offset - this.pageSize();
		if (this.matchesBinding(data, "tui.select.pageDown", ["pageDown"]) || data === " ") return this.offset + this.pageSize();
		if (matchesKey(data, "home") || data === "g") return 0;
		if (matchesKey(data, "end") || data === "G") return max;
		return undefined;
	}

	handleInput(data: string): void {
		if (this.isCloseInput(data)) {
			this.done();
			return;
		}
		const max = this.maxOffset();
		const target = this.nextScrollOffset(data, max);
		if (target === undefined) return;
		const previous = this.offset;
		this.offset = Math.max(0, Math.min(max, target));
		if (this.offset !== previous) this.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel") return undefined;
		const rawDelta = event.wheelDelta;
		if (typeof rawDelta !== "number" || !Number.isFinite(rawDelta) || rawDelta === 0) {
			return { handled: true, render: false };
		}
		const step = rawDelta < 0 ? Math.min(-1, Math.trunc(rawDelta)) : Math.max(1, Math.trunc(rawDelta));
		const previous = this.offset;
		this.offset = Math.max(0, Math.min(this.maxOffset(), this.offset + step));
		const changed = this.offset !== previous;
		if (changed) this.requestRender();
		return { handled: true, render: changed };
	}

	render(width: number): string[] {
		const safeWidth = normalizeWidth(width);
		if (safeWidth <= 0) return [];
		if (safeWidth !== this.lastWidth) {
			this.cache = renderChangelogLines(this.entries, safeWidth, this.theme);
			this.lastWidth = safeWidth;
			this.lastFrameKey = "";
		}
		// A wider width shortens the text and a taller terminal grows the page, so the offset
		// a key press clamped earlier can point past the end: clamp again on every render.
		this.offset = Math.max(0, Math.min(this.maxOffset(), this.offset));
		const size = this.pageSize();
		const frameKey = `${safeWidth}:${this.offset}:${size}`;
		if (frameKey === this.lastFrameKey) return this.lastFrameLines;
		const visible = this.cache.slice(this.offset, this.offset + size);
		const end = Math.min(this.cache.length, this.offset + size);
		const range = this.cache.length === 0 ? "0/0" : `${this.offset + 1}-${end}/${this.cache.length}`;
		const footer = this.theme.fg(
			"muted",
			`  ${range} · ↑↓ j/k scroll · PgUp/PgDn · q/Esc close`,
		);
		this.lastFrameLines = [...visible, "", truncateToWidth(footer, safeWidth, "…")];
		this.lastFrameKey = frameKey;
		return this.lastFrameLines;
	}

	invalidate(): void {
		this.lastWidth = 0;
		this.lastFrameKey = "";
	}
}

// ---------------------------------------------------------------------------
// Extension

function safeNotify(
	ctx: { hasUI?: boolean; ui?: { notify?: (message: string, type?: "info" | "warning" | "error") => void } } | null | undefined,
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (!ctx?.hasUI || typeof ctx.ui?.notify !== "function") return;
	try {
		ctx.ui.notify(message, type);
	} catch {
		// Headless/disposed UI: fail soft.
	}
}

export default function sakuraChangelog(pi: ExtensionAPI) {
	pi.registerCommand("sakura-changelog", {
		description: "Show the pi-sakura-cyberdeck changelog (optionally for one version)",
		handler: async (args, ctx) => {
			const all = readChangelog();
			const wanted = (typeof args === "string" ? args : "").trim().replace(/^v/, "");
			const entries = wanted ? all.filter((e) => e.version === wanted) : all;
			if (!entries.length) {
				safeNotify(
					ctx,
					wanted ? `No changelog entry for ${wanted}.` : "Changelog not found in this installation.",
					"warning",
				);
				return;
			}
			if (!isInteractiveTui(ctx)) {
				const plain = renderChangelogLines(entries, 100, { fg: (_c: string, t: string) => t, bold: (t: string) => t });
				safeNotify(ctx, plain.slice(0, 40).join("\n"), "info");
				return;
			}
			await ctx.ui.custom<void>((tui, theme, kb, done) => {
				const rows = () => {
					const value = (tui as { terminal?: { rows?: number } }).terminal?.rows;
					return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 24;
				};
				return new ChangelogViewer(entries, theme, rows, () => tui.requestRender(), () => done(), kb);
			});
		},
	});
}
