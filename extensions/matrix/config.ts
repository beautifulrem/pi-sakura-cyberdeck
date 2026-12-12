import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { describeConfigError, readJsonConfigFile, writeJsonConfigAtomically } from "../shared/config-file";

const CONFIG_FILENAME = "sakura-cyberdeck-matrix.json";

/** Resolve the Matrix config path lazily so Pi `--agent-dir` / `PI_CODING_AGENT_DIR` changes after import take effect. */
export function getConfigPath(): string {
  return join(getAgentDir(), CONFIG_FILENAME);
}

export interface MatrixConfig {
  enabled: boolean;
  fps: number;
  density: number;
  height: number;
}

export const LIMITS = {
  fps: { min: 8, max: 18 },
  density: { min: 0.45, max: 0.95 },
  height: { min: 3, max: 6 },
} as const;

export const DEFAULT_CONFIG: Readonly<MatrixConfig> = {
  enabled: false,
  fps: 10,
  density: 0.65,
  height: 4,
};

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function numberOr(value: unknown, fallback: number): number {
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Normalize any parsed JSON into a valid config (unknown/invalid fields fall back to defaults). */
export function normalizeConfig(parsed: unknown): MatrixConfig {
  const raw = (parsed && typeof parsed === "object" ? parsed : {}) as Partial<Record<keyof MatrixConfig, unknown>>;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
    fps: Math.round(clamp(numberOr(raw.fps, DEFAULT_CONFIG.fps), LIMITS.fps.min, LIMITS.fps.max)),
    density:
      Math.round(clamp(numberOr(raw.density, DEFAULT_CONFIG.density), LIMITS.density.min, LIMITS.density.max) * 100) /
      100,
    height: Math.round(clamp(numberOr(raw.height, DEFAULT_CONFIG.height), LIMITS.height.min, LIMITS.height.max)),
  };
}

export function loadConfig(path = getConfigPath()): { config: MatrixConfig; error?: string } {
  const state = readJsonConfigFile(path);
  if (state.kind === "missing") return { config: { ...DEFAULT_CONFIG } };
  if (state.kind === "valid") return { config: normalizeConfig(state.record) };
  return { config: { ...DEFAULT_CONFIG }, error: describeConfigError(state.error) };
}

/** Returns an error message instead of throwing. */
export function saveConfig(config: MatrixConfig, path = getConfigPath()): string | undefined {
  try {
    // Explicit setting changes repair invalid files. Preserve future fields in valid ones.
    const previous = readJsonConfigFile(path);
    const saved = { ...(previous.kind === "valid" ? previous.record : {}), ...normalizeConfig(config) };
    writeJsonConfigAtomically(path, `${JSON.stringify(saved, null, 2)}\n`);
    return undefined;
  } catch (error) {
    return describeConfigError(error);
  }
}

export type MatrixCommand =
  | { type: "status" }
  | { type: "help" }
  | { type: "on" }
  | { type: "off" }
  | { type: "preview" }
  | { type: "set"; key: "fps" | "density" | "height"; value: number }
  | { type: "invalid"; message: string };

export const HELP_TEXT = [
  "/sakura-matrix status        show current settings",
  "/sakura-matrix on | off      enable or disable the rain while the agent works",
  "/sakura-matrix preview       show the rain for 5 seconds",
  `/sakura-matrix fps N         frame rate (${LIMITS.fps.min}-${LIMITS.fps.max})`,
  `/sakura-matrix density N     column density (${LIMITS.density.min}-${LIMITS.density.max})`,
  `/sakura-matrix height N      rows (${LIMITS.height.min}-${LIMITS.height.max})`,
].join("\n");

function parseNumericSetting(key: keyof typeof LIMITS, tokens: string[]): MatrixCommand {
  const { min, max } = LIMITS[key];
  const value = Number(tokens[1]);
  if (tokens.length !== 2 || !Number.isFinite(value) || value < min || value > max) {
    return { type: "invalid", message: `Usage: /sakura-matrix ${key} <${min}-${max}>` };
  }
  const rounded = key === "density" ? Math.round(value * 100) / 100 : Math.round(value);
  return { type: "set", key, value: rounded };
}

export function parseMatrixCommand(args: string): MatrixCommand {
  const trimmed = typeof args === "string" ? args.trim() : "";
  if (!trimmed) return { type: "status" };
  const tokens = trimmed.toLowerCase().split(/\s+/);
  const command = tokens[0]!;
  switch (command) {
    case "status":
    case "help":
    case "?":
    case "on":
    case "off":
    case "preview":
      if (tokens.length > 1) {
        return { type: "invalid", message: `Unexpected arguments for "${command}".\n${HELP_TEXT}` };
      }
      return { type: command === "?" ? "help" : command };
    case "fps":
    case "density":
    case "height":
      return parseNumericSetting(command, tokens);
    default:
      return { type: "invalid", message: `Unknown subcommand "${command}".\n${HELP_TEXT}` };
  }
}

export function describeConfig(config: MatrixConfig): string {
  return `Sakura Matrix: ${config.enabled ? "on" : "off"} · ${config.fps} FPS · ${config.height} lines · density ${config.density}`;
}
