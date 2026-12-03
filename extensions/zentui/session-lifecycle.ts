export class SessionLifecycle {
	private generation = 0;
	private active = false;
	private readonly timeouts = new Set<ReturnType<typeof setTimeout>>();

	start(): number {
		this.cancelTimeouts();
		this.generation += 1;
		this.active = true;
		return this.generation;
	}

	currentGeneration(): number {
		return this.generation;
	}

	isCurrent(generation = this.generation): boolean {
		return this.active && generation === this.generation;
	}

	defer(callback: () => void, delayMs = 0): () => void {
		if (!this.active) return () => {};
		const generation = this.generation;
		const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
		let canceled = false;
		const timeout = setTimeout(() => {
			this.timeouts.delete(timeout);
			if (!canceled && this.isCurrent(generation)) callback();
		}, safeDelay);
		timeout.unref?.();
		this.timeouts.add(timeout);
		return () => {
			if (canceled) return;
			canceled = true;
			clearTimeout(timeout);
			this.timeouts.delete(timeout);
		};
	}

	shutdown(): void {
		if (!this.active && this.timeouts.size === 0) return;
		this.active = false;
		this.generation += 1;
		this.cancelTimeouts();
	}

	private cancelTimeouts(): void {
		for (const timeout of this.timeouts) clearTimeout(timeout);
		this.timeouts.clear();
	}
}
