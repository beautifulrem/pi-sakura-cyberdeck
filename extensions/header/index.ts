import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fgAnsi, getColorMode, syncColorMode, type ColorMode, type RGB } from "../shared/color";
import { isInteractiveTui, mixRgb, normalizeWidth } from "../shared/tui-context";

const SAKURA: RGB = [242, 167, 198];
const PEACH: RGB = [246, 188, 154];
const LAVENDER: RGB = [199, 184, 245];
const SKY: RGB = [159, 211, 242];
const LABEL = "◈  SAKURA CYBERDECK  ◈";
const LABEL_CHARS = [...LABEL];
const LABEL_WIDTH = LABEL_CHARS.length;
/** Fixed blank rows above the artwork (independent of terminal height). */
export const TOP_PADDING = 1;

function gradient(text: string, from: RGB, to: RGB, bold = false): string {
  const colorMode = getColorMode();
  if (colorMode === "none" || text.length === 0) return text;
  const chars = [...text];
  const span = Math.max(1, chars.length - 1);
  const prefix = bold ? "\x1b[1m" : "";
  let out = "";
  let lastAnsi = "";
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index]!;
    if (char === " " || char === "\u2800") {
      if (lastAnsi) {
        out += "\x1b[0m";
        lastAnsi = "";
      }
      out += char;
      continue;
    }
    const ansi = fgAnsi(mixRgb(from, to, index / span), colorMode);
    if (ansi !== lastAnsi) {
      out += lastAnsi ? ansi : `${prefix}${ansi}`;
      lastAnsi = ansi;
    }
    out += char;
  }
  if (lastAnsi) out += "\x1b[0m";
  return out;
}

const ANIME_ART = [
  "⠀⠀⠂⠈⣿⣷⣿⣿⣿⡅⡹⢿⠆⠙⠋⠉⠻⠿⣿⣿⣿⣿⣿⣿⣮⠻⣦⡙⢷⡑⠘⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣌⠡⠌⠂⣙⠻⣛⠻⠷⠐⠈⠛⢱⣮⠁⠐⠀",
  "⠀⠂⠈⣿⡇⢿⢹⣿⣶⠐⠁⠀⣀⣠⣤⠄⠀⠀⠈⠙⠻⣿⣿⣿⣦⣵⣌⠻⣷⢝⠦⠚⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⢟⣻⣿⣊⡃⠀⣙⠿⣿⣿⣿⣎⢮⡀⢮⣽⠁⠐",
  "⠂⠈⣿⣿⣧⡸⡎⡛⡩⠖⠀⣴⣿⣿⣿⠀⠀⠀⠀⠸⠇⠀⠙⢿⣿⣿⣿⣷⣌⢷⣑⢷⣄⠻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⣫⠶⠛⠉⠀⠁⠀⠈⠈⠀⠠⠜⠻⣿⣆⢿⣼⣿⣿⠁",
  " ⠈⣿⣿⣿⣧⢧⣧⢻⣦⢀⣹⣿⣿⣿⣇⠀⠄⠀⠀⠀⡀⠀⠈⢻⣿⣿⣿⣿⣷⣝⢦⡹⠷⡙⢿⣿⣿⣿⣿⣿⣿⣿⣿⠈⠁⠀⠀⠀⠁⠀⠀⠀⠱⣶⣄⡀⠀⠈⠛⠜⣿⣿⣿⣿",
  "⠀⠊⢫⣿⣏⣿⡌⣼⣄⢫⡌⣿⣿⣿⣿⣿⣦⡈⠲⣄⣤⣤⡡⢀⣠⣿⣿⣿⣿⣿⣿⣷⣼⣍⢬⣦⡙⣿⣿⣿⣿⣿⣯⢁⡄⠀⡀⡀⠀⠄⢈⣠⢪⠀⣿⣿⣿⣦⠀⢉⢂⠹⡿⣿⣿",
  "⠀⠀⠄⢹⢃⢻⣟⠙⣿⣦⠱⢻⣿⣿⣿⣿⣿⣿⣷⣬⣍⣭⣥⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣶⡙⢿⣼⡿⣿⣿⣿⣿⣿⣷⣄⠘⣱⢦⣤⡴⡿⢈⣼⣿⣿⣿⣇⣴⣶⣮⣅⢻⣿⡏",
  "⠀⠀⠈⠹⣇⢡⢿⡆⠻⣿⣷⠀⢻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣍⡻⣿⣟⣻⣿⣿⣿⣿⣷⣦⣥⣬⣤⣴⣾⣿⣿⣿⣿⣷⣿⣿⣿⣿⣷⡜⠃",
  "⠀⠀⠀⢀⣘⠈⢂⠃⣧⡹⣿⣷⡄⠙⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣮⣅⡙⢿⣟⠿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠋⡕⠂",
  "⠀⠀⠀⠀⠀⠀⠛⢷⣜⢷⡌⠻⣿⣿⣦⣝⣻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣯⣹⣷⣦⣹⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠿⠉⠃⠀",
] as const;

const ART_WIDTH = Math.max(...ANIME_ART.map((line) => [...line].length));

/** Centered left padding with an optical nudge, never pushing content past `width`. */
function centerPad(width: number, contentWidth: number, nudge = 0): string {
  const pad = Math.floor((width - contentWidth) / 2) + nudge;
  return " ".repeat(Math.max(0, Math.min(width - contentWidth, pad)));
}

/** Header lines; every line fits within `width` columns and the height never depends on the terminal. */
export function renderHeader(width: number): string[] {
  const w = normalizeWidth(width);
  if (w <= 0) return [];

  const artWidth = Math.min(w, ART_WIDTH);
  const artPad = centerPad(w, artWidth, -2);
  // Every ANIME_ART cell is single-column BMP Braille/space, so slicing before painting avoids coloring clipped columns.
  const art = ANIME_ART.map(
    (line) => `${artPad}${gradient(artWidth < line.length ? line.slice(0, artWidth) : line, SAKURA, SKY)}`,
  );

  // Keep the divider visually subordinate: inset it symmetrically from the artwork.
  const railInset = artWidth >= 8 ? Math.max(2, Math.round(artWidth * 0.15)) : 0;
  const railWidth = Math.max(1, artWidth - railInset * 2);
  const rail = `${centerPad(w, railWidth, 1)}${gradient("━".repeat(railWidth), SAKURA, SKY)}`;

  // Every LABEL character and "…" is single-column BMP; slice before painting to avoid ANSI resets in NO_COLOR mode.
  const visibleLabel =
    w >= LABEL_WIDTH
      ? LABEL
      : w === 1
        ? "…"
        : `${LABEL_CHARS.slice(0, w - 1).join("")}…`;
  const label = gradient(visibleLabel, LAVENDER, PEACH, true);
  const labelLine = `${centerPad(w, Math.min(w, LABEL_WIDTH), 1)}${label}`;

  return [...Array<string>(TOP_PADDING).fill(""), ...art, "", rail, labelLine, ""];
}

export default function sakuraCyberdeckHeader(pi: ExtensionAPI): void {
  let headerToken = 0;
  let headerOwned = false;

  pi.on("session_start", (_event, ctx) => {
    if (!isInteractiveTui(ctx)) return;
    syncColorMode(ctx.ui?.theme);
    const token = ++headerToken;
    headerOwned = true;
    try {
      ctx.ui.setHeader(() => {
        let cachedWidth = -1;
        let cachedMode: ColorMode | undefined;
        let cachedLines: string[] = [];
        return {
          render(width: number): string[] {
            const safeWidth = normalizeWidth(width);
            const colorMode = getColorMode();
            if (safeWidth !== cachedWidth || colorMode !== cachedMode) {
              cachedLines = renderHeader(safeWidth);
              cachedWidth = safeWidth;
              cachedMode = colorMode;
            }
            return cachedLines;
          },
          invalidate() {
            cachedWidth = -1;
            cachedMode = undefined;
          },
          dispose() {
            if (token === headerToken) {
              headerOwned = false;
            }
          },
        };
      });
    } catch {
      if (token === headerToken) headerOwned = false;
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    const owned = headerOwned;
    headerToken += 1;
    headerOwned = false;
    if (!owned || !isInteractiveTui(ctx)) return;
    try {
      ctx.ui.setHeader(undefined);
    } catch {
      // UI may already be disposed.
    }
  });
}
