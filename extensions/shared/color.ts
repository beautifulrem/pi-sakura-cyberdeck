// Shared color output for every extension in this pack.
// Emits 24-bit SGR on truecolor terminals, the nearest xterm-256 index otherwise,
// and nothing at all when NO_COLOR or TERM=dumb is set. Call `syncColorMode(ctx.ui.theme)`
// on session start so Pi's own detection (including `terminal.trueColor`) wins.

export type RGB = readonly [number, number, number];
export type ColorMode = "truecolor" | "256color" | "none";

const TRUECOLOR_TERM_PROGRAMS = new Set([
	"iterm.app",
	"wezterm",
	"ghostty",
	"vscode",
	"hyper",
	"tabby",
	"rio",
	"warpterminal",
	"kitty",
	"rex",
	"alacritty",
	"zed",
]);

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	const lower = value.toLowerCase();
	return lower !== "0" && lower !== "false";
}

export function detectColorMode(env: NodeJS.ProcessEnv = process.env): ColorMode {
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
	const term = env.TERM?.toLowerCase() ?? "";
	if (term === "dumb") return "none";
	if (env.PI_TRUE_COLOR === "1") return "truecolor";
	if (env.PI_TRUE_COLOR === "0") return "256color";

	const colorTerm = env.COLORTERM?.toLowerCase() ?? "";
	const hasTrueColorHint =
		colorTerm === "truecolor" ||
		colorTerm === "24bit" ||
		term.includes("truecolor") ||
		term.includes("24bit") ||
		term.endsWith("-direct");
	const termProgram = env.TERM_PROGRAM?.toLowerCase() ?? "";

	// Multiplexers and nested panes can inherit outer-terminal env vars (e.g.
	// KITTY_WINDOW_ID); match Pi 1.7.0 by requiring an explicit truecolor hint.
	if (env.TMUX || term.startsWith("tmux") || term.startsWith("screen") || termProgram === "herdr") {
		return hasTrueColorHint ? "truecolor" : "256color";
	}

	if (hasTrueColorHint) return "truecolor";
	if (termProgram === "orca" && env.ORCA_IMAGE_PROTOCOL === "kitty") return "truecolor";
	if (
		env.WT_SESSION ||
		env.KITTY_WINDOW_ID ||
		env.WEZTERM_PANE ||
		env.ITERM_SESSION_ID ||
		env.GHOSTTY_RESOURCES_DIR ||
		env.ALACRITTY_WINDOW_ID ||
		env.WARP_SESSION_ID ||
		env.WARP_TERMINAL_SESSION_UUID ||
		isTruthyEnvFlag(env.ZED_TERM)
	) {
		return "truecolor";
	}
	if (term.includes("ghostty") || term.startsWith("alacritty")) return "truecolor";
	if (termProgram && TRUECOLOR_TERM_PROGRAMS.has(termProgram)) return "truecolor";
	if (env.TERMINAL_EMULATOR?.toLowerCase() === "jetbrains-jediterm") return "truecolor";
	return "256color";
}

let mode: ColorMode = detectColorMode();

export function getColorMode(): ColorMode {
	return mode;
}

export function setColorMode(next: ColorMode): void {
	mode = next;
}

/** Adopt Pi's detected color mode when the theme exposes it; NO_COLOR / TERM=dumb always wins. */
export function syncColorMode(theme?: { getColorMode?: () => string } | null): ColorMode {
	const detected = detectColorMode();
	if (detected === "none") return (mode = "none");
	let piMode: string | undefined;
	try {
		piMode = typeof theme?.getColorMode === "function" ? theme.getColorMode() : undefined;
	} catch {
		piMode = undefined;
	}
	mode = piMode === "truecolor" || piMode === "256color" || piMode === "none" ? piMode : detected;
	return mode;
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function nearestCubeIndex(value: number): number {
	return value <= 47.5 ? 0 : value <= 115 ? 1 : value <= 155 ? 2 : value <= 195 ? 3 : value <= 235 ? 4 : 5;
}

function clampChannel(value: number): number {
	return !Number.isFinite(value) ? 0 : Math.max(0, Math.min(255, Math.round(value)));
}

function rgbTo256Scalar(r: number, g: number, b: number): number {
	const ri = nearestCubeIndex(r);
	const gi = nearestCubeIndex(g);
	const bi = nearestCubeIndex(b);
	const cr = CUBE_LEVELS[ri]!;
	const cg = CUBE_LEVELS[gi]!;
	const cb = CUBE_LEVELS[bi]!;
	const avg = (r + g + b) / 3;
	const grayStep = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
	const gray = 8 + grayStep * 10;
	const dgr = gray - r;
	const dgg = gray - g;
	const dgb = gray - b;
	const dcr = cr - r;
	const dcg = cg - g;
	const dcb = cb - b;
	return dgr * dgr + dgg * dgg + dgb * dgb < dcr * dcr + dcg * dcg + dcb * dcb
		? 232 + grayStep
		: 16 + 36 * ri + 6 * gi + bi;
}

/** Nearest xterm-256 palette index (6×6×6 cube or 24-step gray ramp). */
export function rgbTo256([r, g, b]: RGB): number {
	return rgbTo256Scalar(clampChannel(r), clampChannel(g), clampChannel(b));
}

/** Opening foreground sequence for the active mode ("" when colors are disabled). */
export function fgAnsi(rgb: RGB, colorMode: ColorMode = mode): string {
	if (colorMode === "none") return "";
	const r = clampChannel(rgb[0]);
	const g = clampChannel(rgb[1]);
	const b = clampChannel(rgb[2]);
	return colorMode === "truecolor" ? `\x1b[38;2;${r};${g};${b}m` : `\x1b[38;5;${rgbTo256Scalar(r, g, b)}m`;
}

/** Opening background sequence for the active mode ("" when colors are disabled). */
export function bgAnsi(rgb: RGB, colorMode: ColorMode = mode): string {
	if (colorMode === "none") return "";
	const r = clampChannel(rgb[0]);
	const g = clampChannel(rgb[1]);
	const b = clampChannel(rgb[2]);
	return colorMode === "truecolor" ? `\x1b[48;2;${r};${g};${b}m` : `\x1b[48;5;${rgbTo256Scalar(r, g, b)}m`;
}

/** Foreground-colored text that restores only the foreground afterwards. */
export function paintFg(rgb: RGB, text: string, colorMode: ColorMode = mode): string {
	const open = fgAnsi(rgb, colorMode);
	return open ? `${open}${text}\x1b[39m` : text;
}

export function hexToRgb(hex: string): RGB {
	const value = hex.replace(/^#/, "");
	const full =
		value.length === 3
			? `${value[0]}${value[0]}${value[1]}${value[1]}${value[2]}${value[2]}`
			: value;
	const n = Number.parseInt(full, 16);
	if (!/^[0-9a-f]{6}$/i.test(full) || Number.isNaN(n)) return [255, 255, 255];
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
