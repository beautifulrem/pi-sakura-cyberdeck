/**
 * Sakura Matrix: a short candy-colored rain widget shown above the editor while
 * the agent works. Opt-in (`/sakura-matrix on`), interactive TUI only, and a pure
 * widget: it never touches Pi's working message/indicator (the shimmer owns those).
 * One timer runs only while the rain is visible; idle CPU is zero.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getColorMode, syncColorMode } from "../shared/color";
import { isInteractiveTui, normalizeWidth } from "../shared/tui-context";
import {
  DEFAULT_CONFIG,
  HELP_TEXT,
  type MatrixConfig,
  describeConfig,
  getConfigPath,
  loadConfig,
  parseMatrixCommand,
  saveConfig,
} from "./config";
import { type Drop, type Phase, createDrops, renderSakuraMatrix } from "./rain";

export {
  DEFAULT_CONFIG,
  HELP_TEXT,
  LIMITS,
  type MatrixCommand,
  type MatrixConfig,
  describeConfig,
  getConfigPath,
  loadConfig,
  normalizeConfig,
  parseMatrixCommand,
  saveConfig,
} from "./config";
export { createDrops, renderSakuraMatrix } from "./rain";

const WIDGET_KEY = "sakura-matrix-engine";
const PREVIEW_MS = 5_000;
type Timer = ReturnType<typeof setTimeout>;

function isContextIdle(ctx: ExtensionContext): boolean {
  try {
    return typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
  } catch {
    return true;
  }
}

export default function sakuraMatrixExtension(pi: ExtensionAPI): void {
  let config: MatrixConfig = { ...DEFAULT_CONFIG };
  let loadedConfigPath: string | undefined;
  let configWarning: string | undefined;

  let activeContext: ExtensionContext | undefined;
  const activeTools = new Set<string>();
  let phase: Phase = "working";
  let active = false;
  let previewing = false;
  let promptPaused = false;
  let promptPausedAt = 0;
  let timer: Timer | undefined;
  let previewTimer: Timer | undefined;
  let startedAt = 0;
  let nextDeadline = 0;
  let lastHostUpdateAt = 0;
  let frame = 0;
  let generation = 0;
  let requestRender: (() => void) | undefined;
  let cachedKey = "";
  let cachedLines: string[] = [];
  const dropsByWidth = new Map<number, Drop[]>();

  const invalidate = () => {
    cachedKey = "";
    cachedLines = [];
  };

  const reloadConfig = (force = false) => {
    const path = getConfigPath();
    if (!force && loadedConfigPath === path) return;
    const loaded = loadConfig(path);
    config = loaded.config;
    loadedConfigPath = path;
    dropsByWidth.clear();
    invalidate();
    configWarning = loaded.error
      ? `Sakura Matrix: could not read ${path} (${loaded.error}); using defaults. Changing a setting will overwrite that file.`
      : undefined;
  };

  const component = {
    render(width: number): string[] {
      const safeWidth = normalizeWidth(width);
      if (safeWidth <= 0) {
        if (cachedKey === "0") return cachedLines;
        cachedLines = [];
        cachedKey = "0";
        return cachedLines;
      }
      const colorMode = getColorMode();
      const key = `${safeWidth}:${config.height}:${frame}:${phase}:${colorMode}`;
      if (key === cachedKey) return cachedLines;
      let drops = dropsByWidth.get(safeWidth);
      if (!drops) {
        drops = createDrops(safeWidth, config.density, config.height);
        if (dropsByWidth.size >= 4) dropsByWidth.delete(dropsByWidth.keys().next().value ?? safeWidth);
        dropsByWidth.set(safeWidth, drops);
      }
      cachedLines = renderSakuraMatrix(
        safeWidth,
        config.height,
        Math.max(0, performance.now() - startedAt) / 1000,
        phase,
        drops,
      );
      cachedKey = key;
      return cachedLines;
    },
    invalidate(): void {
      dropsByWidth.clear();
      invalidate();
    },
  };

  const clearTimers = () => {
    if (timer) clearTimeout(timer);
    if (previewTimer) clearTimeout(previewTimer);
    timer = undefined;
    previewTimer = undefined;
  };

  const schedule = (token: number) => {
    if (!active || promptPaused || token !== generation) return;
    const frameMs = 1000 / config.fps;
    const now = performance.now();
    if (now - nextDeadline > frameMs * 3) nextDeadline = now;
    nextDeadline += frameMs;
    timer = setTimeout(
      () => {
        if (!active || promptPaused || token !== generation) return;
        frame += 1;
        invalidate();
        // Streaming/tool updates already trigger a host render; skip a redundant one.
        try {
          if (performance.now() - lastHostUpdateAt >= frameMs) requestRender?.();
        } catch {
          // Host UI disposed between a scheduled frame and its render.
          stop();
          return;
        }
        schedule(token);
      },
      Math.max(16, nextDeadline - performance.now()),
    );
    timer.unref?.();
  };

  const stop = () => {
    generation += 1;
    active = false;
    activeTools.clear();
    previewing = false;
    clearTimers();
    const ctx = activeContext;
    activeContext = undefined;
    requestRender = undefined;
    lastHostUpdateAt = 0;
    invalidate();
    if (!ctx) return;
    try {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
    } catch {
      // UI may already be disposed during shutdown; cleanup stays idempotent.
    }
  };

  /** Starts the rain; returns false when it cannot run (non-TUI or UI failure). */
  const start = (ctx: ExtensionContext, initialPhase: Phase = "working"): boolean => {
    stop();
    if (!isInteractiveTui(ctx)) return false;
    syncColorMode(ctx.ui?.theme);
    activeContext = ctx;
    active = true;
    phase = initialPhase;
    frame = 0;
    startedAt = performance.now();
    nextDeadline = startedAt;
    dropsByWidth.clear();
    const token = generation;
    try {
      ctx.ui.setWidget(WIDGET_KEY, (tui) => {
        requestRender = () => tui.requestRender();
        return component;
      });
    } catch {
      stop();
      return false;
    }
    schedule(token);
    return true;
  };

  const noteHostUpdate = () => {
    lastHostUpdateAt = performance.now();
  };

  const setPhase = (next: Phase) => {
    noteHostUpdate();
    if (!active || phase === next) return;
    phase = next;
    frame += 1;
    invalidate();
  };

  const notify = (ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info") => {
    try {
      ctx?.ui?.notify?.(message, type);
    } catch {}
  };

  const persist = (ctx: ExtensionContext, done: string) => {
    const path = getConfigPath();
    const error = saveConfig(config, path);
    loadedConfigPath = path;
    if (error) notify(ctx, `${done} (not saved: ${error})`, "warning");
    else notify(ctx, done);
    configWarning = undefined;
  };

  pi.on("session_start", (_event, ctx) => {
    stop();
    promptPaused = false;
    promptPausedAt = 0;
    reloadConfig(true);
    if (!isInteractiveTui(ctx)) return;
    syncColorMode(ctx.ui?.theme);
    if (configWarning) {
      notify(ctx, configWarning, "warning");
      configWarning = undefined;
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    reloadConfig();
    if (config.enabled) start(ctx);
  });
  pi.on("agent_end", () => stop());
  pi.on("agent_settled", () => stop());
  pi.on("session_shutdown", () => {
    stop();
    promptPaused = false;
    promptPausedAt = 0;
  });

  pi.on("ui_prompt_start", () => {
    if (promptPaused) return;
    promptPaused = true;
    promptPausedAt = performance.now();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  });

  pi.on("ui_prompt_end", () => {
    if (!promptPaused) return;
    const pausedMs = Math.max(0, performance.now() - promptPausedAt);
    promptPaused = false;
    promptPausedAt = 0;
    if (!active) return;
    startedAt += pausedMs;
    nextDeadline = performance.now();
    schedule(generation);
  });

  pi.on("turn_start", () => {
    if (!activeTools.size) return;
    activeTools.clear();
    setPhase("working");
  });

  pi.on("message_update", (event) => {
    if (!active) return;
    noteHostUpdate();
    if (activeTools.size) return;
    const type = (event?.assistantMessageEvent as { type?: string } | undefined)?.type;
    if (type === "thinking_start" || type === "thinking_delta") setPhase("thinking");
    else if (type === "thinking_end" || type === "text_delta") setPhase("working");
  });

  pi.on("tool_execution_start", (event) => {
    if (!active) return;
    activeTools.add(event.toolCallId);
    setPhase("tool");
  });
  pi.on("tool_execution_update", () => noteHostUpdate());
  pi.on("tool_execution_end", (event) => {
    if (activeTools.delete(event.toolCallId)) setPhase(activeTools.size ? "tool" : "working");
  });

  function preview(ctx: ExtensionContext) {
    if (!isInteractiveTui(ctx)) {
      notify(ctx, "Sakura Matrix preview needs the interactive terminal UI", "warning");
      return;
    }
    if (active && !previewing) {
      notify(ctx, "Sakura Matrix is already running");
      return;
    }
    if (!start(ctx, "thinking")) {
      notify(ctx, "Sakura Matrix preview could not start", "warning");
      return;
    }
    previewing = true;
    const token = generation;
    previewTimer = setTimeout(() => {
      if (generation === token && previewing) stop();
    }, PREVIEW_MS);
    previewTimer.unref?.();
    notify(ctx, "Sakura Matrix preview: 5 seconds");
  }

  function enable(ctx: ExtensionContext) {
    config.enabled = true;
    if (!isContextIdle(ctx)) {
      if (previewing) {
        // Adopt an active preview so its timer can't stop the new run.
        if (previewTimer) clearTimeout(previewTimer);
        previewTimer = undefined;
        previewing = false;
      } else if (!active) start(ctx);
    }
    persist(ctx, "Sakura Matrix enabled");
  }

  pi.registerCommand("sakura-matrix", {
    description: "Sakura Matrix rain: status | on | off | preview | fps N | density N | height N | help",
    handler: async (args, ctx) => {
      reloadConfig();
      const command = parseMatrixCommand(args ?? "");
      switch (command.type) {
        case "status":
          notify(ctx, describeConfig(config));
          return;
        case "help":
          notify(ctx, HELP_TEXT);
          return;
        case "invalid":
          notify(ctx, command.message, "error");
          return;
        case "on":
          return enable(ctx);
        case "off":
          config.enabled = false;
          stop();
          persist(ctx, "Sakura Matrix disabled");
          return;
        case "set":
          config[command.key] = command.value;
          dropsByWidth.clear();
          invalidate();
          persist(ctx, describeConfig(config));
          return;
        case "preview":
          return preview(ctx);
      }
    },
  });
}
