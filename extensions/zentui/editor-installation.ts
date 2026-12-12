import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { PolishedTuiConfig } from "./config";
import type { EditorMeta } from "./editor-frame";
import { PolishedEditor, WrappedPolishedEditor } from "./ui";

// Pack-unique keys so upstream pi-zentui and pi-sakura-cyberdeck never mistake each other's factories.
const ZENTUI_EDITOR_FACTORY = Symbol.for("pi-sakura-cyberdeck.zentui.editor-factory");
const ZENTUI_EDITOR_BASE_FACTORY = Symbol.for("pi-sakura-cyberdeck.zentui.editor-base-factory");

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

type ZentuiEditorFactory = EditorFactory & {
	[ZENTUI_EDITOR_FACTORY]?: true;
	[ZENTUI_EDITOR_BASE_FACTORY]?: EditorFactory;
};

type EditorOptions = {
	getTheme: () => Theme | undefined;
	getConfig: () => PolishedTuiConfig;
	getMeta: () => EditorMeta;
	getThinkingLevel: () => string | undefined;
	onMount: (tui: TUI) => void;
};

/** The factory itself records the editor underneath it, so reloads can unwrap
 * the previous Sakura factory without accumulating editor layers. */
export function createEditorInstallation(options: EditorOptions) {
	let installed: ZentuiEditorFactory | undefined;

	function install(ctx: ExtensionContext): boolean {
		const { ui } = ctx;
		if (typeof ui.getEditorComponent !== "function" || typeof ui.setEditorComponent !== "function")
			return false;
		const current = ui.getEditorComponent() as ZentuiEditorFactory | undefined;
		if (installed && current === installed) return true;
		const base = current?.[ZENTUI_EDITOR_FACTORY] ? current[ZENTUI_EDITOR_BASE_FACTORY] : current;
		const fallback = ui.theme;
		const liveTheme = () => options.getTheme() ?? fallback;
		const { getConfig, getMeta, getThinkingLevel } = options;
		const factory: ZentuiEditorFactory = (tui, theme, keybindings) => {
			options.onMount(tui);
			return base
				? new WrappedPolishedEditor(
						base(tui, theme, keybindings),
						liveTheme,
						getConfig,
						getMeta,
						getThinkingLevel,
					)
				: new PolishedEditor(tui, theme, keybindings, liveTheme, getConfig, getMeta, getThinkingLevel);
		};
		factory[ZENTUI_EDITOR_FACTORY] = true;
		factory[ZENTUI_EDITOR_BASE_FACTORY] = base;
		ui.setEditorComponent(factory);
		installed = factory;
		return true;
	}

	function uninstall(ctx: ExtensionContext): boolean {
		if (!installed) return true;
		const current = ctx.ui.getEditorComponent?.();
		if (current !== installed) {
			// A replacement belongs to its installer, even if it is another Sakura instance.
			installed = undefined;
			return !current;
		}
		ctx.ui.setEditorComponent(installed[ZENTUI_EDITOR_BASE_FACTORY]);
		installed = undefined;
		return true;
	}

	return {
		install,
		uninstall,
		isCurrent: (ctx: ExtensionContext) =>
			installed !== undefined && ctx.ui.getEditorComponent?.() === installed,
		forget: () => {
			installed = undefined;
		},
	};
}
