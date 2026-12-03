import {
	DynamicBorder,
	ModelSelectorComponent,
	SettingsSelectorComponent,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { getColorMode } from "../shared/color";
import { normalizeWidth, sameLines } from "../shared/tui-context";
import type { PolishedTuiConfig } from "./config";
import { renderSakuraFrameGradient } from "./gradient";
import { installPrototypePatch } from "./prototype-patch-registry";

/**
 * Recolor the top/bottom DynamicBorder hairlines of Pi's model and settings selectors with the
 * sakura frame gradient. Only rows produced by a DynamicBorder child at the first/last position
 * are touched, and only when they are a plain `─` run; anything else renders stock.
 */

type Cleanup = () => void;
type SelectorLike = { children?: unknown };
type SelectorBorderCache = {
	width: number;
	colorMode: string;
	firstIsBorder: boolean;
	lastIsBorder: boolean;
	source: readonly string[];
	lines: string[];
};

const SGR = /\x1b\[[0-9;]*m/g;

function isHairline(line: unknown): boolean {
	if (typeof line !== "string") return false;
	const plain = line.replace(SGR, "");
	return plain.length > 0 && /^─+$/.test(plain);
}

export function patchSelectorBorderStyle(
	prototype: object,
	getTheme?: () => Theme | undefined,
): Cleanup {
	const cache = new WeakMap<object, SelectorBorderCache>();
	return installPrototypePatch(prototype, "render", "selector-border-render", ({ predecessor, receiver, args }) => {
		const rawWidth = args[0];
		if (typeof rawWidth !== "number") return Reflect.apply(predecessor, receiver, args);
		const width = normalizeWidth(rawWidth);
		if (width <= 0) {
			cache.delete(receiver as object);
			return [];
		}
		const rendered = Reflect.apply(
			predecessor,
			receiver,
			width === rawWidth ? args : [width, ...args.slice(1)],
		);
		if (!Array.isArray(rendered) || rendered.length < 2) {
			cache.delete(receiver as object);
			return rendered;
		}
		const children = (receiver as SelectorLike).children;
		if (!Array.isArray(children) || children.length < 2) {
			cache.delete(receiver as object);
			return rendered;
		}
		const firstIsBorder = children[0] instanceof DynamicBorder;
		const lastIsBorder = children[children.length - 1] instanceof DynamicBorder;
		if (!firstIsBorder && !lastIsBorder) {
			cache.delete(receiver as object);
			return rendered;
		}

		const source = rendered as readonly string[];
		getTheme?.();
		const colorMode = getColorMode();
		const cached = cache.get(receiver as object);
		if (
			cached &&
			cached.width === width &&
			cached.colorMode === colorMode &&
			cached.firstIsBorder === firstIsBorder &&
			cached.lastIsBorder === lastIsBorder &&
			sameLines(cached.source, source)
		) {
			return cached.lines;
		}

		const last = source.length - 1;
		const recolorFirst = firstIsBorder && isHairline(source[0]);
		const recolorLast = lastIsBorder && isHairline(source[last]);
		if (!recolorFirst && !recolorLast) {
			cache.delete(receiver as object);
			return rendered;
		}
		const lines = [...source];
		const gradient = renderSakuraFrameGradient("─".repeat(width));
		if (recolorFirst) lines[0] = gradient;
		if (recolorLast) lines[last] = gradient;
		cache.set(receiver as object, {
			width,
			colorMode,
			firstIsBorder,
			lastIsBorder,
			source,
			lines,
		});
		return lines;
	});
}

function runCleanupsIsolated(list: readonly Cleanup[]): { hasError: boolean; firstError: unknown } {
	let firstError: unknown;
	let hasError = false;
	for (let i = list.length - 1; i >= 0; i -= 1) {
		try {
			list[i]?.();
		} catch (err) {
			if (!hasError) {
				hasError = true;
				firstError = err;
			}
		}
	}
	return { hasError, firstError };
}

export function installSelectorBorderStyle(
	getTheme?: () => Theme | undefined,
	_getConfig?: () => PolishedTuiConfig,
): Cleanup {
	const cleanups: Cleanup[] = [];
	try {
		for (const prototype of [ModelSelectorComponent.prototype, SettingsSelectorComponent.prototype]) {
			cleanups.push(patchSelectorBorderStyle(prototype, getTheme));
		}
	} catch (error) {
		runCleanupsIsolated(cleanups);
		throw error;
	}
	return () => {
		const { hasError, firstError } = runCleanupsIsolated(cleanups);
		if (hasError) throw firstError;
	};
}
