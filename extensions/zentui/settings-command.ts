import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isInteractiveTui } from "../shared/tui-context";
import type { PolishedTuiConfig } from "./config";
import { sanitizeExtensionStatusText } from "./extension-status";
import { showSettings } from "./settings-modal";
import {
	type FeatureSettingId,
	type SettingsCommandDeps,
	FOOTER_PULSE_SETTING_ID,
	featureNotification,
	featureValue,
	formatErrorMessage,
} from "./settings-model";

export { sectionTabAtColumn, withSectionFooter } from "./settings-modal";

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
	...["editor", "statusline", "messages", "thinking-trail", "copy-friendly", "pulse"].flatMap((target) =>
		["enable", "disable", "toggle"].map((action) => `${target} ${action}`),
	),
	"format clear",
	"format $cwd on $git_branch $fill $context",
	"format $cwd( on $git_branch)($git_status)$fill($context)( | $cost)",
];

export function usageText(): string {
	return 'Usage: /zentui [editor|statusline|messages|thinking-trail|copy-friendly|pulse] [enable|disable|toggle] or /zentui format "<template>"';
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

	const unquoted = rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2 ? rest.slice(1, -1) : rest;
	return { value: unquoted === "" ? undefined : unquoted };
}

function argumentCompletions(prefix: string): AutocompleteItem[] | null {
	const trimmedPrefix = prefix.trimStart().toLowerCase();
	const items = directCommandSuggestions.map((value) => ({ value, label: value }));
	const matches = items.filter((item) => item.value.startsWith(trimmedPrefix));
	return matches.length > 0 ? matches : null;
}

function handleFormatCommand(args: string, ctx: ExtensionContext, deps: SettingsCommandDeps): boolean {
	const formatCommand = parseFormatCommand(args);
	if (!formatCommand) return false;
	try {
		deps.setFooterFormat(formatCommand.value ?? "");
		deps.requestRender();
		if (ctx.hasUI) {
			const message =
				formatCommand.value === undefined
					? "Footer format cleared (using default layout)"
					: `Footer format: ${sanitizeExtensionStatusText(formatCommand.value)}`;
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
			ctx.ui.notify(featureNotification(command.feature, featureValue(command.enabled), result), "info");
		}
	} catch (error) {
		if (ctx.hasUI) {
			ctx.ui.notify(`Could not update Zentui settings: ${formatErrorMessage(error)}`, "error");
		}
	}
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
			if (isInteractiveTui(ctx)) await showSettings(ctx, deps);
		},
	});
}
