import { getColorMode, paintFg, type ColorMode } from "../shared/color";
import { normalizeWidth, resolveRightInset, sameLines } from "../shared/tui-context";
import {
	type CardGeometry,
	FRAME_RGB,
	frameBottom,
	frameTop,
	LEFT_RAIL,
	MIN_CARD_WIDTH,
	patchCardMouse,
	RAIL_COLUMNS,
	railLine,
	RIGHT_RAIL,
} from "./card-frame";
import { renderSakuraFrameGradient } from "./gradient";
import { installComponents } from "./host-components";
import { type PanelBgWrapper, panelBgSignature } from "./panel-bg";
import { installPrototypePatch } from "./prototype-patch-registry";

type CardStyle = {
	label: string;
	left?: string;
	backgrounds: readonly PanelBgWrapper[];
};

type CachedCard = CardGeometry & {
	label: string;
	left: string;
	mode: ColorMode;
	backgroundKey: string;
	lines: string[];
};

function sameCard(
	cached: CachedCard,
	geometry: CardGeometry,
	style: CardStyle,
	left: string,
	mode: ColorMode,
	backgroundKey: string,
) {
	return (
		cached.width === geometry.width &&
		cached.innerWidth === geometry.innerWidth &&
		cached.label === style.label &&
		cached.left === left &&
		cached.mode === mode &&
		cached.backgroundKey === backgroundKey &&
		sameLines(cached.inner, geometry.inner)
	);
}

function renderCard(card: CardGeometry, style: CardStyle, left: string, mode: ColorMode): string[] {
	const { inner, prefix, innerWidth } = card;
	const width = innerWidth + RAIL_COLUMNS;
	const right = paintFg(FRAME_RGB, RIGHT_RAIL, mode);
	const lines = inner.slice(0, prefix);
	lines.push(renderSakuraFrameGradient(frameTop(style.label, width)));
	for (let i = prefix; i < inner.length; i++) {
		lines.push(railLine(inner[i]!, innerWidth, left, right, mode, style.backgrounds));
	}
	lines.push(renderSakuraFrameGradient(frameBottom(width)));
	return lines;
}

/**
 * Keep the host's inner render, hit testing and our visible frame on the same
 * geometry. Pi can reuse a child array across frames. Never mutate it or the
 * previously returned array, even when a theme or a status changes in place.
 */
export function installFramedCard(
	prototype: object,
	kind: "tool-execution" | "custom-message",
	describe: (receiver: object) => CardStyle | undefined,
	getRightInset?: () => number,
): () => void {
	const cards = new WeakMap<object, CachedCard>();
	const installRender = () =>
		installPrototypePatch(prototype, "render", `${kind}-render`, ({ predecessor, receiver, args }) => {
			const target = receiver as object;
			const rawWidth = args[0];
			if (typeof rawWidth !== "number") {
				cards.delete(target);
				return Reflect.apply(predecessor, receiver, args);
			}
			const width = normalizeWidth(rawWidth);
			const style = width >= MIN_CARD_WIDTH ? describe(target) : undefined;
			if (!style) {
				cards.delete(target);
				if (width <= 0) return [];
				return Reflect.apply(predecessor, receiver, width === rawWidth ? args : [width, ...args.slice(1)]);
			}

			const innerWidth = width - resolveRightInset(getRightInset, width, MIN_CARD_WIDTH) - RAIL_COLUMNS;
			const inner = Reflect.apply(predecessor, receiver, [innerWidth, ...args.slice(1)]);
			// Pi's Spacer(1) stays above the title. Don't frame a spacer alone.
			const prefix = Array.isArray(inner) && inner[0] === "" ? 1 : 0;
			if (!Array.isArray(inner) || inner.length === prefix) {
				cards.delete(target);
				return inner;
			}
			const mode = getColorMode();
			const left = style.left ?? paintFg(FRAME_RGB, LEFT_RAIL, mode);
			const backgroundKey = panelBgSignature(style.backgrounds);
			const cached = cards.get(target);
			const geometry = { width, innerWidth, prefix, inner };
			if (cached && sameCard(cached, geometry, style, left, mode, backgroundKey)) return cached.lines;
			const lines = renderCard(geometry, style, left, mode);
			cards.set(target, { ...geometry, label: style.label, left, mode, backgroundKey, lines });
			return lines;
		});

	// Tool cards always need hit testing. Custom messages may be display-only.
	if (
		kind === "custom-message" &&
		typeof (prototype as { handleMouse?: unknown }).handleMouse !== "function"
	) {
		return installRender();
	}
	return installComponents(
		[installRender, () => patchCardMouse(prototype, `${kind}-mouse`, cards, new WeakMap())],
		"paired",
	);
}
