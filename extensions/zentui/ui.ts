import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import type { PolishedTuiConfig } from "./config";
import type { EditorMeta } from "./editor-frame";
import { type EditorMouseEvent, EditorRenderer, type ThemeSource, resolveTheme } from "./editor-renderer";
import { safeThemeFg } from "./style";

type WrappedEditor = EditorComponent & {
	isShowingAutocomplete?: () => boolean;
	focused?: boolean;
	onEscape?: () => void;
	onCtrlD?: () => void;
	onPasteImage?: () => void;
	onExtensionShortcut?: (data: string) => boolean;
	actionHandlers?: Map<unknown, () => void>;
	wantsKeyRelease?: boolean;
	disableSubmit?: boolean;
	getLines?: () => string[];
	getCursor?: () => unknown;
	getMode?: () => unknown;
	getPaddingX?: () => number;
	getAutocompleteMaxVisible?: () => number;
};

export class PolishedEditor extends CustomEditor {
	private readonly renderer: EditorRenderer;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		uiTheme: ThemeSource,
		getConfig: () => PolishedTuiConfig,
		getModelMeta: () => EditorMeta,
		getThinkingLevel: () => string | undefined,
	) {
		super(tui, theme, keybindings, { paddingX: 0 });
		this.borderColor = (text) => safeThemeFg(resolveTheme(uiTheme), "border", text);
		this.renderer = new EditorRenderer({
			host: this,
			wrapped: false,
			uiTheme,
			getConfig,
			getModelMeta,
			getThinkingLevel,
			renderBase: (width) => super.render(width),
			dispatchMouse: (event) => super.handleMouse?.(event),
		});
	}

	override invalidate(): void {
		this.renderer?.invalidate();
		super.invalidate();
	}

	override render(width: number): string[] {
		return this.renderer.render(width);
	}

	override handleMouse(event: EditorMouseEvent) {
		return this.renderer.handleMouse(event);
	}
}

export class WrappedPolishedEditor implements EditorComponent {
	private readonly base: WrappedEditor;
	private readonly renderer: EditorRenderer;

	constructor(
		base: WrappedEditor,
		uiTheme: ThemeSource,
		getConfig: () => PolishedTuiConfig,
		getModelMeta: () => EditorMeta,
		getThinkingLevel: () => string | undefined,
	) {
		this.base = base;
		this.renderer = new EditorRenderer({
			host: base,
			wrapped: true,
			uiTheme,
			getConfig,
			getModelMeta,
			getThinkingLevel,
			renderBase: (width) => base.render(width),
			dispatchMouse: (event) => base.handleMouse?.(event),
		});
	}

	get capturesViewportInput(): boolean {
		return this.base.capturesViewportInput === true;
	}

	get focused(): boolean {
		return Boolean(this.base.focused);
	}
	set focused(value: boolean) {
		this.base.focused = value;
	}

	get borderColor(): ((str: string) => string) | undefined {
		return this.base.borderColor;
	}
	set borderColor(value: ((str: string) => string) | undefined) {
		this.base.borderColor = value;
	}

	get onSubmit(): ((text: string) => void) | undefined {
		return this.base.onSubmit;
	}
	set onSubmit(value: ((text: string) => void) | undefined) {
		this.base.onSubmit = value;
	}

	get onChange(): ((text: string) => void) | undefined {
		return this.base.onChange;
	}
	set onChange(value: ((text: string) => void) | undefined) {
		this.base.onChange = value;
	}

	get onEscape(): (() => void) | undefined {
		return this.base.onEscape;
	}
	set onEscape(value: (() => void) | undefined) {
		this.base.onEscape = value;
	}

	get onCtrlD(): (() => void) | undefined {
		return this.base.onCtrlD;
	}
	set onCtrlD(value: (() => void) | undefined) {
		this.base.onCtrlD = value;
	}

	get onPasteImage(): (() => void) | undefined {
		return this.base.onPasteImage;
	}
	set onPasteImage(value: (() => void) | undefined) {
		this.base.onPasteImage = value;
	}

	get onExtensionShortcut(): ((data: string) => boolean) | undefined {
		return this.base.onExtensionShortcut;
	}
	set onExtensionShortcut(value: ((data: string) => boolean) | undefined) {
		this.base.onExtensionShortcut = value;
	}

	get actionHandlers(): Map<unknown, () => void> | undefined {
		return this.base.actionHandlers;
	}
	set actionHandlers(value: Map<unknown, () => void> | undefined) {
		this.base.actionHandlers = value;
	}

	get wantsKeyRelease(): boolean | undefined {
		return this.base.wantsKeyRelease;
	}
	set wantsKeyRelease(value: boolean | undefined) {
		this.base.wantsKeyRelease = value;
	}

	get disableSubmit(): boolean | undefined {
		return this.base.disableSubmit;
	}
	set disableSubmit(value: boolean | undefined) {
		this.base.disableSubmit = value;
	}

	render(width: number): string[] {
		return this.renderer.render(width);
	}

	handleMouse(event: EditorMouseEvent) {
		return this.renderer.handleMouse(event);
	}

	isShowingAutocomplete(): boolean {
		return this.base.isShowingAutocomplete?.() === true;
	}

	invalidate(): void {
		this.renderer.invalidate();
		this.base.invalidate?.();
	}

	handleInput(data: string): void {
		this.base.handleInput(data);
	}

	getText(): string {
		return this.base.getText();
	}

	setText(text: string): void {
		this.base.setText(text);
	}

	addToHistory(text: string): void {
		this.base.addToHistory?.(text);
	}

	insertTextAtCursor(text: string): void {
		this.base.insertTextAtCursor?.(text);
	}

	getExpandedText(): string {
		return this.base.getExpandedText?.() ?? this.base.getText();
	}

	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.base.setAutocompleteProvider?.(provider);
	}

	setPaddingX(padding: number): void {
		this.base.setPaddingX?.(padding);
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.base.setAutocompleteMaxVisible?.(maxVisible);
	}

	getLines(): string[] {
		return this.base.getLines?.() ?? this.base.getText().split("\n");
	}

	getCursor(): unknown {
		return this.base.getCursor?.();
	}

	getMode(): unknown {
		return this.base.getMode?.();
	}

	getPaddingX(): number | undefined {
		return this.base.getPaddingX?.();
	}

	getAutocompleteMaxVisible(): number | undefined {
		return this.base.getAutocompleteMaxVisible?.();
	}
}
