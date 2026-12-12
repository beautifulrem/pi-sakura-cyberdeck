import assert from "node:assert/strict";
import { test } from "node:test";
import { LruCache } from "../extensions/shared/lru-cache";

test("LRU updates and reads refresh recency without evicting unrelated keys", () => {
	const cache = new LruCache<string>(2);
	cache.set("one", "");
	cache.set("two", "2");
	assert.equal(cache.get("one"), "");
	cache.set("three", "3");
	assert.equal(cache.get("two"), undefined);
	cache.set("one", "1");
	assert.equal(cache.size, 2);
	cache.set("four", "4");
	assert.equal(cache.get("three"), undefined);
	assert.equal(cache.get("one"), "1");
	cache.delete("one");
	assert.equal(cache.size, 1);
	cache.clear();
	assert.equal(cache.size, 0);
	assert.throws(() => new LruCache(0), RangeError);
});
