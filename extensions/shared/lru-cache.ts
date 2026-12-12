/** Small bounded caches for parsed formats, static frames and project probes.
 * Keep values scoped to their owner. Map insertion order tracks recency. */
export class LruCache<T> {
	private readonly entries = new Map<string, T>();
	private readonly limit: number;

	constructor(limit: number) {
		if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid cache limit");
		this.limit = limit;
	}

	get size(): number {
		return this.entries.size;
	}

	get(key: string): T | undefined {
		const value = this.entries.get(key);
		if (value !== undefined) {
			this.entries.delete(key);
			this.entries.set(key, value);
		}
		return value;
	}

	set(key: string, value: T): void {
		this.entries.delete(key);
		this.entries.set(key, value);
		if (this.entries.size > this.limit) {
			this.entries.delete(this.entries.keys().next().value!);
		}
	}

	delete(key: string): void {
		this.entries.delete(key);
	}

	clear(): void {
		this.entries.clear();
	}
}
