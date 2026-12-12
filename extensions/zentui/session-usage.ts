import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type UsageTotals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	latestCacheHitRate?: number;
	cost: number;
};

/** Structural usage shape shared by old and current Pi versions (every field guarded). */
type UsageLike = {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	cost?: { total?: unknown };
};

/** Structural session entry (assistant/toolResult messages, `usage`, compaction, branch_summary). */
export type UsageSessionEntry = {
	type?: string;
	usage?: UsageLike;
	message?: { role?: string; usage?: UsageLike };
};

type SessionManagerLike = {
	getEntries(): readonly UsageSessionEntry[];
	getLeafId?(): string | null;
	getSessionId?(): string;
	/** Pi ≥ 0.99: O(1) entry count without copying the entry list. */
	getEntryCount?(): number;
};

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function calculateCacheHitRate(input: number, cacheRead: number, cacheWrite: number): number | undefined {
	const promptTokens = input + cacheRead + cacheWrite;
	return promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined;
}

function addUsage(totals: { -readonly [K in keyof UsageTotals]: UsageTotals[K] }, usage: UsageLike) {
	totals.input += num(usage.input);
	totals.output += num(usage.output);
	totals.cacheRead += num(usage.cacheRead);
	totals.cacheWrite += num(usage.cacheWrite);
	totals.cost += num(usage.cost?.total);
}

/**
 * Session-wide usage totals, mirroring Pi's own footer (including extension `appendUsage` records):
 * `usage` entries, assistant messages, tool results that carry usage, and
 * compaction / branch-summary usage. Cache-hit rate follows the latest assistant turn.
 */
export function computeUsageTotals(entries: readonly UsageSessionEntry[]): UsageTotals {
	const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } as {
		-readonly [K in keyof UsageTotals]: UsageTotals[K];
	};
	for (const entry of entries) {
		if (entry.type === "usage") {
			if (entry.usage) addUsage(totals, entry.usage);
		} else if (entry.type === "message") {
			const message = entry.message;
			if (!message?.usage) continue;
			if (message.role === "assistant") {
				addUsage(totals, message.usage);
				const usage = message.usage;
				totals.latestCacheHitRate = calculateCacheHitRate(
					num(usage.input),
					num(usage.cacheRead),
					num(usage.cacheWrite),
				);
			} else if (message.role === "toolResult") {
				addUsage(totals, message.usage);
			}
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsage(totals, entry.usage);
		}
	}
	return Object.freeze(totals);
}

/**
 * O(1) identity of the session state: entries are append-only and every append
 * moves the leaf (same invariant Pi's footer relies on). `undefined` = not cacheable.
 */
function sessionStateKey(sessionManager: SessionManagerLike): string | undefined {
	if (typeof sessionManager.getLeafId !== "function") return undefined;
	const count = typeof sessionManager.getEntryCount === "function" ? sessionManager.getEntryCount() : "";
	return `${sessionManager.getSessionId?.() ?? ""}\0${sessionManager.getLeafId() ?? ""}\0${count}`;
}

// Independent Pi sessions can share the same IDs (a fork, a reload or an embedded
// host). Partition by manager as well as the cheap session state key.
let totalsByManager = new WeakMap<SessionManagerLike, { key: string; totals: UsageTotals }>();
let contextByManager = new WeakMap<
	SessionManagerLike,
	{
		key: string;
		usage: ReturnType<ExtensionContext["getContextUsage"]>;
	}
>();

export function invalidateSessionCaches(): void {
	totalsByManager = new WeakMap();
	contextByManager = new WeakMap();
}

const EMPTY_TOTALS: UsageTotals = Object.freeze({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
});

export function getUsageTotals(ctx: Pick<ExtensionContext, "sessionManager">): UsageTotals {
	try {
		const sessionManager = ctx.sessionManager as unknown as SessionManagerLike;
		const key = sessionStateKey(sessionManager);
		const cached = totalsByManager.get(sessionManager);
		if (key !== undefined && cached?.key === key) return cached.totals;
		const totals = computeUsageTotals(sessionManager.getEntries());
		if (key !== undefined) totalsByManager.set(sessionManager, { key, totals });
		return totals;
	} catch {
		// A disposed session must never display the previous session's spend.
		return EMPTY_TOTALS;
	}
}

/**
 * `ctx.getContextUsage()` scans the session (O(n)); the footer renders on every
 * TUI frame, so memoize on session state + model like Pi's own footer does.
 */
export function getCachedContextUsage(
	ctx: Pick<ExtensionContext, "sessionManager" | "model" | "getContextUsage">,
): ReturnType<ExtensionContext["getContextUsage"]> {
	try {
		const manager = ctx.sessionManager as unknown as SessionManagerLike;
		const stateKey = sessionStateKey(manager);
		const model = ctx.model;
		const key =
			stateKey === undefined
				? undefined
				: `${stateKey}\0${model?.provider ?? ""}\0${model?.id ?? ""}\0${model?.contextWindow ?? ""}`;
		const cached = contextByManager.get(manager);
		if (key !== undefined && cached?.key === key) return cached.usage;
		const usage = ctx.getContextUsage();
		if (key !== undefined) contextByManager.set(manager, { key, usage });
		return usage;
	} catch {
		return undefined;
	}
}
