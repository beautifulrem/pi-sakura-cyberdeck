import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { mergeConfig, type PolishedTuiConfig } from "../extensions/zentui/config";
import { footerWantsPulse, installFooter } from "../extensions/zentui/footer";
import {
	invalidateSessionCaches,
	resolveConfiguredCompactionReserveTokens,
	resolveEffectiveContextWindow,
} from "../extensions/zentui/format";
import { emptyGitStatus } from "../extensions/zentui/git";
import type { LiveContextOverride } from "../extensions/zentui/live-context";
import { createInitialState } from "../extensions/zentui/state";

const cwd = mkdtempSync(join(tmpdir(), "zentui-core-footer-"));
after(() => rmSync(cwd, { recursive: true, force: true }));

/** Only the context segment, as plain text. */
const contextOnly: PolishedTuiConfig = mergeConfig({
	contextStyle: "text",
	footerFormat: "$context",
});

function renderContext(options: {
	model: { provider: string; id: string; contextWindow: number } | undefined;
	usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
	live?: LiveContextOverride;
	compactionReserveTokens?: number;
	config?: PolishedTuiConfig;
}): string {
	invalidateSessionCaches();
	let footer: { render(width: number): string[]; dispose?(): void } | undefined;
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const ctx = {
		cwd,
		model: options.model,
		getContextUsage: () => options.usage,
		sessionManager: { getEntries: () => [], getLeafId: () => "leaf", getSessionId: () => "s" },
		ui: {
			setFooter(factory: (...args: unknown[]) => typeof footer) {
				footer = factory(
					{ requestRender() {} },
					theme,
					{
						getGitBranch: () => undefined,
						getExtensionStatuses: () => new Map(),
						onBranchChange: () => () => {},
					},
				);
			},
		},
	};
	installFooter(ctx as never, createInitialState(emptyGitStatus()), () => options.config ?? contextOnly, {
		setRequestRender() {},
		scheduleProjectRefresh() {},
		getLiveContext: () => options.live,
		getCompactionReserveTokens: () => options.compactionReserveTokens,
		isAgentWorking: () => false,
		setAnimationSync() {},
	});
	const line = stripVTControlCharacters(footer?.render(80)[0] ?? "").trim();
	footer?.dispose?.();
	return line;
}

test("routed virtual models use the context window Pi reports", () => {
	// Pi's virtual models carry contextWindow 0; getContextUsage() answers for the routed model.
	const virtualModel = { provider: "router", id: "auto", contextWindow: 0 };
	const usage = { tokens: 50_000, contextWindow: 200_000, percent: 25 };
	assert.equal(renderContext({ model: virtualModel, usage }), "25%/200k");
	assert.equal(
		renderContext({ model: virtualModel, usage, live: { tokens: 100_000 } }),
		"50%/200k",
		"live streaming usage divides by the routed window too",
	);
	// No usage and no positive model window: still unknown.
	assert.equal(renderContext({ model: virtualModel, usage: undefined }), "--");
	// Ordinary models are unchanged, including the model-only fallback.
	const model = { provider: "openai", id: "gpt-5", contextWindow: 1000 };
	assert.equal(renderContext({ model, usage: { tokens: 100, contextWindow: 1000, percent: 10 } }), "10%/1.0k");
	assert.equal(renderContext({ model, usage: undefined, live: { tokens: 300 } }), "30%/1.0k");
});

test("footer pulse recognises format aliases of gradient variables", () => {
	const pulse = (footerFormat: string) =>
		footerWantsPulse(mergeConfig({ animations: { footerPulse: true }, footerFormat }));
	assert.equal(pulse("$cwd $tokens"), true);
	assert.equal(pulse("$directory $tokens"), true, "$directory is an alias of $cwd");
	assert.equal(pulse("${directory} $tokens"), true);
	assert.equal(pulse("$context"), true);
	assert.equal(pulse("$os"), true);
	assert.equal(pulse("$tokens $cost $directoryx"), false);
	assert.equal(pulse("$branch $status"), false);
});

test("resolveConfiguredCompactionReserveTokens mirrors Pi compaction settings precedence and fails safe", () => {
	const model = { provider: "google", id: "gemini-2.5-pro" };
	// Unconfigured settings leave Pi's built-in 16,384 default unapplied.
	assert.equal(resolveConfiguredCompactionReserveTokens(undefined, model), undefined);
	assert.equal(resolveConfiguredCompactionReserveTokens({}, model), undefined);
	assert.equal(resolveConfiguredCompactionReserveTokens({ compaction: { enabled: true } }, model), undefined);
	assert.equal(
		resolveConfiguredCompactionReserveTokens({ compaction: { keepRecentTokens: 20_000 } }, model),
		undefined,
	);

	// Disabled auto-compaction returns undefined even with explicit reserves.
	assert.equal(
		resolveConfiguredCompactionReserveTokens(
			{
				compaction: {
					enabled: false,
					reserveTokens: 32_768,
					modelOverrides: { "google/gemini-2.5-pro": { reserveTokens: 648_576 } },
				},
			},
			model,
		),
		undefined,
	);

	// Model override wins over top-level reserveTokens (including explicit 0 and slashed model IDs).
	const settings = {
		compaction: {
			enabled: true,
			reserveTokens: 32_768,
			modelOverrides: {
				"google/gemini-2.5-pro": { reserveTokens: 648_576, keepRecentTokens: 40_000 },
				"anthropic/claude-sonnet-4-6": { reserveTokens: 0 },
				"openrouter/google/gemini-2.5-pro": { reserveTokens: 600_000 },
				"openai/gpt-5": { keepRecentTokens: 24_000 },
			},
		},
	};
	assert.equal(resolveConfiguredCompactionReserveTokens(settings, model), 648_576);
	assert.equal(
		resolveConfiguredCompactionReserveTokens(settings, { provider: "anthropic", id: "claude-sonnet-4-6" }),
		0,
	);
	assert.equal(
		resolveConfiguredCompactionReserveTokens(settings, {
			provider: "openrouter",
			id: "google/gemini-2.5-pro",
		}),
		600_000,
	);
	// Model override omitting reserveTokens falls back to top-level compaction.reserveTokens.
	assert.equal(
		resolveConfiguredCompactionReserveTokens(settings, { provider: "openai", id: "gpt-5" }),
		32_768,
	);
	// Unlisted model falls back to top-level compaction.reserveTokens.
	assert.equal(
		resolveConfiguredCompactionReserveTokens(settings, { provider: "xai", id: "grok-4" }),
		32_768,
	);

	// Malformed entries and prototype keys fail safe to undefined without throwing.
	assert.equal(
		resolveConfiguredCompactionReserveTokens(
			{ compaction: { reserveTokens: 32_768, modelOverrides: { "google/gemini-2.5-pro": { reserveTokens: -1 } } } },
			model,
		),
		undefined,
	);
	assert.equal(
		resolveConfiguredCompactionReserveTokens(
			{ compaction: { reserveTokens: 32_768, modelOverrides: { "google/gemini-2.5-pro": "invalid" } } },
			model,
		),
		undefined,
	);
	assert.equal(
		resolveConfiguredCompactionReserveTokens({ compaction: { reserveTokens: 12.5 } }, model),
		undefined,
	);
	assert.equal(
		resolveConfiguredCompactionReserveTokens(
			{ compaction: { modelOverrides: {} } },
			{ provider: "toString", id: "valueOf" },
		),
		undefined,
	);
});

test("footer context display reflects explicit compaction reserveTokens and recalculates percentage", () => {
	const bigModel = { provider: "google", id: "gemini-2.5-pro", contextWindow: 1_048_576 };
	const usage = { tokens: 380_000, contextWindow: 1_048_576, percent: (380_000 / 1_048_576) * 100 };

	// Without reserve override: raw 1.0M window (36%).
	assert.equal(renderContext({ model: bigModel, usage }), "36%/1.0M");

	// With 648,576 reserve (1,048,576 - 648,576 = 400,000): displays 95%/400k and full gauge.
	assert.equal(renderContext({ model: bigModel, usage, compactionReserveTokens: 648_576 }), "95%/400k");
	const gaugeConfig = mergeConfig({
		contextStyle: "text+gauge",
		footerFormat: "$context",
		icons: { mode: "ascii" },
	});
	assert.equal(
		renderContext({ model: bigModel, usage, compactionReserveTokens: 648_576, config: gaugeConfig }),
		"[##########] 95%/400k",
	);

	// Live streaming tokens also divide by the 400k effective budget.
	assert.equal(
		renderContext({
			model: bigModel,
			usage,
			live: { tokens: 200_000 },
			compactionReserveTokens: 648_576,
		}),
		"50%/400k",
	);

	// Post-compaction unknown tokens keep "?" against the effective 400k budget.
	assert.equal(
		renderContext({
			model: bigModel,
			usage: { tokens: null, contextWindow: 1_048_576, percent: null },
			compactionReserveTokens: 648_576,
		}),
		"?/400k",
	);

	// Reserve >= contextWindow falls back safely to the raw model window instead of "--".
	assert.equal(resolveEffectiveContextWindow(200_000, 648_576), 200_000);
	assert.equal(
		renderContext({
			model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
			usage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
			compactionReserveTokens: 648_576,
		}),
		"25%/200k",
	);

	// Routed virtual model applies compaction reserve to the routed physical window.
	assert.equal(
		renderContext({
			model: { provider: "router", id: "auto", contextWindow: 0 },
			usage: { tokens: 200_000, contextWindow: 1_048_576, percent: 19.07 },
			compactionReserveTokens: 648_576,
		}),
		"50%/400k",
	);
});
