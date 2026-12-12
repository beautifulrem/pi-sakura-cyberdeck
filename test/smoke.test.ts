import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions, SessionManager } from "@earendil-works/pi-coding-agent";
import { getUsageTotals } from "../extensions/zentui/session-usage";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderSakuraGradient } from "../extensions/zentui/gradient";

test("harness resolves Pi host packages and extensionless imports", () => {
	assert.equal(visibleWidth(renderSakuraGradient("sakura")), 6);
});

test("Pi discovers all declared extensions and registers package commands", async () => {
	const profile = process.env.PI_CODING_AGENT_DIR!;
	const root = fileURLToPath(new URL("../", import.meta.url));
	const { extensions, errors } = await discoverAndLoadExtensions([root], profile, profile);
	assert.deepEqual(errors, []);
	assert.equal(extensions.length, 5);
	assert.deepEqual(extensions.flatMap((extension) => [...extension.commands.keys()]).sort(), [
		"sakura-changelog",
		"sakura-matrix",
		"zentui",
	]);
});

test("Pi usage entries update a warm footer without creating assistant messages", () => {
	const sessionManager = SessionManager.inMemory();
	const ctx = { sessionManager };
	assert.equal(getUsageTotals(ctx).cost, 0);
	sessionManager.appendUsage("subagent", "test", "model", {
		input: 120,
		output: 25,
		cacheRead: 8,
		cacheWrite: 0,
		totalTokens: 153,
		cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
	});
	const totals = getUsageTotals(ctx);
	assert.equal(totals.input, 120);
	assert.equal(totals.output, 25);
	assert.equal(totals.cacheRead, 8);
	assert.equal(totals.cost, 0.03);
	assert.equal(totals.latestCacheHitRate, undefined);
	assert.equal(getUsageTotals(ctx), totals);
});
