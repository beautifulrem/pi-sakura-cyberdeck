import type { SessionLifecycle } from "./session-lifecycle";

/** Minimal structural view of a streamed message's usage (Pi 0.87 → 0.99). */
type UsageLike = {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	totalTokens?: unknown;
};

type AssistantMessageLike = {
	role?: unknown;
	stopReason?: unknown;
	usage?: UsageLike;
};

export type LiveContextOverride = {
	tokens: number;
};

function usageComponent(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function calculateLiveContextTokens(usage: UsageLike | undefined): number | undefined {
	if (!usage) return undefined;
	const totalTokens = usageComponent(usage.totalTokens);
	if (totalTokens > 0) return totalTokens;
	const calculated =
		usageComponent(usage.input) +
		usageComponent(usage.output) +
		usageComponent(usage.cacheRead) +
		usageComponent(usage.cacheWrite);
	return Number.isFinite(calculated) && calculated > 0 ? calculated : undefined;
}

function liveContextFromMessage(message: unknown): LiveContextOverride | undefined {
	if (!message || typeof message !== "object") return undefined;
	const assistant = message as AssistantMessageLike;
	if (assistant.role !== "assistant") return undefined;
	if (assistant.stopReason === "error" || assistant.stopReason === "aborted") return undefined;
	const tokens = calculateLiveContextTokens(assistant.usage);
	return tokens === undefined ? undefined : { tokens };
}

export class LiveContextController {
	private readonly lifecycle: SessionLifecycle;
	private readonly requestRender: () => void;
	private override: LiveContextOverride | undefined;
	private cancelScheduledRender: (() => void) | undefined;
	private scheduledGeneration: number | undefined;

	constructor(lifecycle: SessionLifecycle, requestRender: () => void) {
		this.lifecycle = lifecycle;
		this.requestRender = requestRender;
	}

	get(): LiveContextOverride | undefined {
		return this.override;
	}

	update(message: unknown): boolean {
		const next = liveContextFromMessage(message);
		if (!next || !this.lifecycle.isCurrent()) return false;
		if (this.override?.tokens === next.tokens) return false;
		this.override = next;
		const generation = this.lifecycle.currentGeneration();
		if (this.cancelScheduledRender && this.scheduledGeneration !== generation) {
			this.cancelScheduledRender = undefined;
			this.scheduledGeneration = undefined;
		}
		if (!this.cancelScheduledRender) {
			this.scheduledGeneration = generation;
			this.cancelScheduledRender = this.lifecycle.defer(() => {
				this.cancelScheduledRender = undefined;
				this.scheduledGeneration = undefined;
				if (this.override) this.requestRender();
			}, 250);
		}
		return true;
	}

	clear(): void {
		this.override = undefined;
		this.cancelScheduledRender?.();
		this.cancelScheduledRender = undefined;
		this.scheduledGeneration = undefined;
	}
}
