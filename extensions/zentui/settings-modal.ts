import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import {
	Key,
	matchesKey,
	SettingsList,
	type SettingsListTheme,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { normalizeWidth } from "../shared/tui-context";
import {
	type FeatureSettingId,
	type FeatureState,
	type SettingsCommandDeps,
	type SettingsSection,
	applySetting,
	buildItems,
	featureNotification,
	formatErrorMessage,
	isFeatureSettingId,
	isFeatureState,
	sectionLabels,
	settingsSections,
} from "./settings-model";
import { EDITOR_BORDER_STYLE, renderChromeBorder, safeThemeFg } from "./style";

function nextSection(section: SettingsSection): SettingsSection {
	const currentIndex = settingsSections.indexOf(section);
	return settingsSections[(currentIndex + 1) % settingsSections.length] ?? "coloring";
}

function previousSection(section: SettingsSection): SettingsSection {
	const currentIndex = settingsSections.indexOf(section);
	return (
		settingsSections[(currentIndex - 1 + settingsSections.length) % settingsSections.length] ?? "coloring"
	);
}

const SETTINGS_HEADER_ROWS = 3;
const SETTINGS_FOOTER_ROWS = 1;
const SECTION_TAB_PREFIX = "  ";
const SECTION_TAB_SEPARATOR = " / ";

function formatSectionTabs(activeSection: SettingsSection, theme: ExtensionContext["ui"]["theme"]): string {
	const rendered = settingsSections.map((section) => {
		const label = sectionLabels[section];
		return section === activeSection ? theme.bold(label) : safeThemeFg(theme, "muted", label);
	});
	return `${SECTION_TAB_PREFIX}${rendered.join(safeThemeFg(theme, "muted", SECTION_TAB_SEPARATOR))}`;
}

export function sectionTabAtColumn(x: number, width: number): SettingsSection | undefined {
	const maxWidth = normalizeWidth(width);
	if (!Number.isFinite(x) || x < 0 || x >= maxWidth) return undefined;
	let col = visibleWidth(SECTION_TAB_PREFIX);
	const sepWidth = visibleWidth(SECTION_TAB_SEPARATOR);
	for (const section of settingsSections) {
		const labelWidth = visibleWidth(sectionLabels[section]);
		const visibleEnd = Math.min(col + labelWidth, maxWidth);
		if (x >= col && x < visibleEnd) return section;
		col += labelWidth + sepWidth;
		if (col >= maxWidth) break;
	}
	return undefined;
}

const SETTINGS_HINT_FULL =
	/^(\s*(?:Type to search\s*·\s*)?)(.+?)\s+to change\s*·\s*(.*?)\s+to (?:cancel|close)\s*$/i;
const SETTINGS_HINT_TRUNCATED =
	/^(\s*(?:Type to search\s*·\s*)?)(.+?)\s+to change(?:\s*·.*|\s*(?:\.{3}|…)|\s*)$/i;

export function withSectionFooter(
	lines: readonly string[],
	theme: Pick<ExtensionContext["ui"]["theme"], "fg">,
): string[] {
	const next = [...lines];
	for (let index = next.length - 1; index >= 0; index -= 1) {
		const plain = stripVTControlCharacters(next[index] ?? "");
		if (plain.trim().length === 0) continue;
		if (plain.includes("Tab/Shift+Tab")) break;
		const full = SETTINGS_HINT_FULL.exec(plain);
		if (full) {
			const [, prefix, confirm, cancel] = full;
			const cancelKey = cancel?.trim();
			const tail = cancelKey ? ` · ${cancelKey} to close` : "";
			next[index] = safeThemeFg(
				theme,
				"muted",
				`${prefix}${confirm} to change · Tab/Shift+Tab to switch sections${tail}`,
			);
			break;
		}
		const truncated = SETTINGS_HINT_TRUNCATED.exec(plain);
		if (truncated) {
			const [, prefix, confirm] = truncated;
			next[index] = safeThemeFg(
				theme,
				"muted",
				`${prefix}${confirm} to change · Tab/Shift+Tab to switch sections`,
			);
		}
		break;
	}
	return next;
}

type ModalMouseCoords = {
	col: number;
	row: number;
	safeWidth: number;
	safeHeight: number;
};

type RenderRequester = { requestRender: () => void };

function resolveSettingsListTheme(
	theme: ExtensionContext["ui"]["theme"],
	override?: SettingsListTheme,
): SettingsListTheme {
	if (override) return override;
	try {
		return getSettingsListTheme();
	} catch {
		return {
			label: (text, selected) => (selected ? safeThemeFg(theme, "accent", text) : text),
			value: (text, selected) =>
				selected ? safeThemeFg(theme, "accent", text) : safeThemeFg(theme, "muted", text),
			description: (text) => safeThemeFg(theme, "dim", text),
			cursor: safeThemeFg(theme, "accent", "→ "),
			hint: (text) => safeThemeFg(theme, "dim", text),
		};
	}
}

function normalizeModalMouseCoords(event: TuiMouseEvent): ModalMouseCoords | undefined {
	if (
		!Number.isFinite(event.x) ||
		!Number.isFinite(event.y) ||
		!Number.isFinite(event.width) ||
		!Number.isFinite(event.height)
	) {
		return undefined;
	}
	const safeWidth = normalizeWidth(event.width);
	const safeHeight = normalizeWidth(event.height);
	if (safeWidth <= 0 || safeHeight <= 0) return undefined;
	const col = Math.floor(event.x);
	const row = Math.floor(event.y);
	if (col < 0 || col >= safeWidth || row < 0 || row >= safeHeight) return undefined;
	return { col, row, safeWidth, safeHeight };
}

function isTabActivateEvent(event: TuiMouseEvent, row: number): boolean {
	return row === 1 && event.button === "left" && (event.type === "press" || event.type === "click");
}

function shouldRequestMouseRender(result: TuiMouseEventResult | undefined, defaultRender: boolean): boolean {
	return (
		Boolean(result && (result.handled || result.focus || result.capture)) && (result?.render ?? defaultRender)
	);
}

function forwardWheelToList(
	settingsList: SettingsList,
	tui: RenderRequester,
	event: TuiMouseEvent,
	coords: ModalMouseCoords,
	listHeight: number,
): TuiMouseEventResult {
	const rawDelta = event.wheelDelta;
	if (typeof rawDelta !== "number" || !Number.isFinite(rawDelta) || rawDelta === 0) {
		return { handled: true, render: false };
	}
	const result = settingsList.handleMouse?.({
		...event,
		x: coords.col,
		y: Math.max(0, coords.row - SETTINGS_HEADER_ROWS),
		width: coords.safeWidth,
		height: listHeight,
	});
	if (shouldRequestMouseRender(result, true)) {
		tui.requestRender();
	}
	return result ?? { handled: true, render: false };
}

function forwardPointerToList(
	settingsList: SettingsList,
	tui: RenderRequester,
	event: TuiMouseEvent,
	coords: ModalMouseCoords,
	listHeight: number,
): TuiMouseEventResult | undefined {
	const listY = coords.row - SETTINGS_HEADER_ROWS;
	if (listY < 0 || listY >= listHeight) return undefined;
	const result = settingsList.handleMouse?.({
		...event,
		x: coords.col,
		y: listY,
		width: coords.safeWidth,
		height: listHeight,
	});
	const defaultRender = event.type === "press" || event.type === "click" || event.type === "drag";
	if (shouldRequestMouseRender(result, defaultRender)) {
		tui.requestRender();
	}
	return result;
}

export async function showSettings(ctx: ExtensionContext, deps: SettingsCommandDeps): Promise<void> {
	await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		const settingsListTheme = resolveSettingsListTheme(theme, deps.settingsListTheme);
		let activeSection: SettingsSection = "coloring";
		let lastListHeight = 0;
		let settingsList: SettingsList;

		const applyAndNotify = (id: string, newValue: string, message: string) => {
			settingsList.updateValue(id, newValue);
			deps.requestRender();
			ctx.ui.notify(message, "info");
			tui.requestRender();
		};

		const applyFeatureChange = (id: FeatureSettingId, newValue: FeatureState) => {
			const result = deps.setUiFeatures({ [id]: newValue === "enabled" }, ctx);
			// Displayed thinking is cached inside Pi's Markdown components. Zentui may hold
			// no TUI handle of its own (footer and editor off), so invalidate from here too.
			if (id === "thinkingTrail") tui.invalidate();
			deps.requestRender();
			ctx.ui.notify(featureNotification(id, newValue, result), "info");
			tui.requestRender();
		};

		const applyFeatureSetting = (id: FeatureSettingId, newValue: FeatureState) => {
			if (id === "editor") {
				done(undefined);
				// Changing the editor component while ctx.ui.custom() is active clears the
				// custom component without resolving it, leaving Pi's input loop stuck.
				// Close the settings UI first, then apply the editor swap on the next tick.
				deps.sessionLifecycle.defer(() => {
					try {
						applyFeatureChange(id, newValue);
					} catch (error) {
						ctx.ui.notify(`Could not update Zentui settings: ${formatErrorMessage(error)}`, "error");
					}
				});
				return;
			}
			applyFeatureChange(id, newValue);
			settingsList.updateValue(id, newValue);
		};

		const handleSettingChange = (id: string, newValue: string) => {
			try {
				if (isFeatureSettingId(id) && isFeatureState(newValue)) {
					applyFeatureSetting(id, newValue);
					return;
				}
				const message = applySetting(id, newValue, deps);
				if (message !== undefined) applyAndNotify(id, newValue, message);
			} catch (error) {
				settingsList = makeSettingsList();
				lastListHeight = 0;
				tui.requestRender();
				ctx.ui.notify(`Could not update Zentui settings: ${formatErrorMessage(error)}`, "error");
			}
		};

		const makeSettingsList = () =>
			new SettingsList(
				buildItems(activeSection, deps.getConfig(), deps.getActiveExtensionStatuses()),
				8,
				settingsListTheme,
				handleSettingChange,
				() => done(undefined),
			);
		settingsList = makeSettingsList();

		const selectSection = (section: SettingsSection): boolean => {
			if (section === activeSection) return false;
			activeSection = section;
			settingsList = makeSettingsList();
			lastListHeight = 0;
			tui.requestRender();
			return true;
		};
		const switchSection = (direction: "forward" | "backward") => {
			selectSection(direction === "forward" ? nextSection(activeSection) : previousSection(activeSection));
		};

		return {
			capturesViewportInput: true,
			render(width: number) {
				const safeWidth = normalizeWidth(width);
				if (safeWidth <= 0) {
					lastListHeight = 0;
					return [];
				}
				const colorSource = deps.getConfig().colorSources.editor;
				const border = renderChromeBorder(theme, colorSource, EDITOR_BORDER_STYLE, "─".repeat(safeWidth));
				const listLines = withSectionFooter(settingsList.render(safeWidth), theme).map((line) =>
					truncateToWidth(line, safeWidth, ""),
				);
				lastListHeight = listLines.length;
				return [
					truncateToWidth(border, safeWidth, ""),
					truncateToWidth(formatSectionTabs(activeSection, theme), safeWidth, ""),
					truncateToWidth(border, safeWidth, ""),
					...listLines,
					truncateToWidth(border, safeWidth, ""),
				];
			},
			invalidate() {
				settingsList.invalidate();
			},
			handleInput(data: string) {
				if (matchesKey(data, Key.tab)) {
					switchSection("forward");
					return;
				}
				if (matchesKey(data, Key.shift("tab"))) {
					switchSection("backward");
					return;
				}
				settingsList.handleInput(data);
			},
			handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
				const coords = normalizeModalMouseCoords(event);
				if (!coords) return undefined;

				const listHeight =
					lastListHeight > 0
						? lastListHeight
						: Math.max(0, coords.safeHeight - SETTINGS_HEADER_ROWS - SETTINGS_FOOTER_ROWS);

				// Tab bar clicks/presses (row === 1): handle BOTH press (so AltScreenTUI captures click
				// instead of text selection) and click (idempotent for direct tests or synthesized clicks).
				if (isTabActivateEvent(event, coords.row)) {
					const targetSection = sectionTabAtColumn(coords.col, coords.safeWidth);
					if (!targetSection) return undefined;
					const changed = selectSection(targetSection);
					return { handled: true, focus: true, render: changed };
				}

				// Wheel scrolling anywhere inside the modal scrolls settingsList and prevents
				// fullscreen transcript fallthrough.
				if (event.type === "wheel") {
					return forwardWheelToList(settingsList, tui, event, coords, listHeight);
				}

				// Forward pointer events strictly inside settingsList row bounds.
				return forwardPointerToList(settingsList, tui, event, coords, listHeight);
			},
		};
	});
}
