import type { Theme } from "@earendil-works/pi-coding-agent";
import { getColorMode } from "../shared/color";
import { normalizeWidth, sameLines } from "../shared/tui-context";
import { componentPrototype, installComponents } from "./host-components";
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

function hasSelectorRows(rendered: unknown): rendered is string[] {
	return Array.isArray(rendered) && rendered.length >= 2;
}

function borderPositions(receiver: SelectorLike, border: object) {
	const children = receiver.children;
	if (!Array.isArray(children) || children.length < 2) return undefined;
	const firstIsBorder = Object.prototype.isPrototypeOf.call(border, children[0]);
	const lastIsBorder = Object.prototype.isPrototypeOf.call(border, children.at(-1));
	return firstIsBorder || lastIsBorder ? { firstIsBorder, lastIsBorder } : undefined;
}

function matchesSelector(
	cached: SelectorBorderCache,
	width: number,
	colorMode: string,
	first: boolean,
	last: boolean,
	source: readonly string[],
) {
	return (
		cached.width === width &&
		cached.colorMode === colorMode &&
		cached.firstIsBorder === first &&
		cached.lastIsBorder === last &&
		sameLines(cached.source, source)
	);
}

export function patchSelectorBorderStyle(prototype: object, getTheme?: () => Theme | undefined): Cleanup {
	const border = componentPrototype("DynamicBorder");
	if (!border) return () => {};
	const cache = new WeakMap<object, SelectorBorderCache>();
	return installPrototypePatch(
		prototype,
		"render",
		"selector-border-render",
		({ predecessor, receiver, args }) => {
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
			if (!hasSelectorRows(rendered)) {
				cache.delete(receiver as object);
				return rendered;
			}
			const borders = borderPositions(receiver as SelectorLike, border);
			if (!borders) {
				cache.delete(receiver as object);
				return rendered;
			}
			const { firstIsBorder, lastIsBorder } = borders;
			const source = rendered;
			getTheme?.();
			const colorMode = getColorMode();
			const cached = cache.get(receiver as object);
			if (cached && matchesSelector(cached, width, colorMode, firstIsBorder, lastIsBorder, source)) {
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
		},
	);
}

export function installSelectorBorderStyle(getTheme?: () => Theme | undefined): Cleanup {
	return installComponents(
		["ModelSelectorComponent", "SettingsSelectorComponent"].map((name) => () => {
			const prototype = componentPrototype(name);
			if (!prototype) throw new TypeError(`Missing Pi selector ${name}`);
			return patchSelectorBorderStyle(prototype, getTheme);
		}),
		"paired",
	);
}
