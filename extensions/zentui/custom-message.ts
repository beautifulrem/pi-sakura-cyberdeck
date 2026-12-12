import type { Theme } from "@earendil-works/pi-coding-agent";
import { installFramedCard } from "./card-renderer";
import { componentPrototype, installComponents } from "./host-components";
import { collectPanelBgWrappers, CUSTOM_MESSAGE_BG_TOKENS } from "./panel-bg";

/**
 * Extension and system message card chrome: Sakura gradient rounded frame + neutral sky-blue rail
 * around Pi's `CustomMessageComponent` (used by extensions such as `@spences10/pi-lsp`'s
 * `[lsp-diagnostics]`, `pi.sendMessage`, and custom message renderers) as well as Pi's sibling
 * `customMessageBg` cards (`BranchSummaryMessageComponent`, `CompactionSummaryMessageComponent`,
 * and `SkillInvocationMessageComponent`).
 *
 * Body rows remain Pi's (or the plugin's) own render output at `cardWidth - 3` columns, with
 * only Pi's matching outer panel background fill stripped so cards stay transparent on any theme.
 * Wide plugin rows are clipped to the frame width, short unpadded rows are padded so the right
 * rail lines up, unclosed SGR is closed before the right rail, terminal images keep the left rail
 * only, and mouse clicks/drags map cleanly back to Pi's inner layout.
 */

type Cleanup = () => void;

type CustomMessageRuntime = {
	message?: { customType?: unknown };
	skillBlock?: { name?: unknown };
};

const ANSI_ESCAPE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g;
const LINE_BREAK_OR_TAB = /[\r\n\t]+/g;
const UNSAFE_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function formatCustomCardLabel(raw: unknown, fallback = "MESSAGE"): string {
	if (typeof raw !== "string") return fallback;
	const clean = raw
		.replace(ANSI_ESCAPE, "")
		.replace(LINE_BREAK_OR_TAB, " ")
		.replace(UNSAFE_CONTROLS, "")
		.replace(/[_-]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return clean ? clean.toUpperCase() : fallback;
}

type CustomMessageTarget = {
	exportName: string;
	labelFor: (runtime: CustomMessageRuntime) => string;
};

const TARGETS: readonly CustomMessageTarget[] = [
	{
		exportName: "CustomMessageComponent",
		labelFor: (runtime) => `◇ ${formatCustomCardLabel(runtime.message?.customType, "MESSAGE")}`,
	},
	{
		exportName: "BranchSummaryMessageComponent",
		labelFor: () => "◇ BRANCH",
	},
	{
		exportName: "CompactionSummaryMessageComponent",
		labelFor: () => "◇ COMPACTION",
	},
	{
		exportName: "SkillInvocationMessageComponent",
		labelFor: (runtime) => {
			const name = formatCustomCardLabel(runtime.skillBlock?.name, "");
			return name ? `◇ SKILL · ${name}` : "◇ SKILL";
		},
	},
];

export function installCustomMessageStyle(
	getTheme?: () => Theme | undefined,
	getRightInset?: () => number,
): Cleanup {
	return installComponents(
		TARGETS.map(({ exportName, labelFor }) => () => {
			const prototype = componentPrototype(exportName);
			if (!prototype) return () => {};
			// Plugin messages have no reliable success/error state. Keep the neutral sky-blue rail.
			return installFramedCard(
				prototype,
				"custom-message",
				(receiver) => ({
					label: labelFor(receiver),
					backgrounds: collectPanelBgWrappers(CUSTOM_MESSAGE_BG_TOKENS, getTheme?.()),
				}),
				getRightInset,
			);
		}),
	);
}
