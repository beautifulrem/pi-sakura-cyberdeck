import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createProjectRefreshScheduler } from "../extensions/zentui/project-refresh";

function harness() {
	const started: string[] = [];
	const finish: Array<() => void> = [];
	const scheduler = createProjectRefreshScheduler<string>(
		(target) => {
			started.push(target);
			return new Promise<void>((resolve) => finish.push(resolve));
		},
		() => {},
		60_000,
	);
	return { scheduler, started, finish };
}

test("a forced refresh requested mid-flight runs as soon as the in-flight one ends", async (t) => {
	const { scheduler, started, finish } = harness();
	t.after(() => scheduler.stop());
	scheduler.schedule("a", { force: true });
	assert.deepEqual(started, ["a"]);
	scheduler.schedule("b", { force: true });
	// A later unforced request must not downgrade the pending force.
	scheduler.schedule("c");
	assert.deepEqual(started, ["a"]);
	finish[0]?.();
	await flush();
	assert.deepEqual(started, ["a", "c"]);
});

test("an unforced refresh requested mid-flight stays throttled", async (t) => {
	const { scheduler, started, finish } = harness();
	t.after(() => scheduler.stop());
	scheduler.schedule("a", { force: true });
	scheduler.schedule("b");
	finish[0]?.();
	await flush();
	assert.deepEqual(started, ["a"]);
});

test("stop() drops a pending forced refresh", async (t) => {
	const { scheduler, started, finish } = harness();
	t.after(() => scheduler.stop());
	scheduler.schedule("a", { force: true });
	scheduler.schedule("b", { force: true });
	scheduler.stop();
	scheduler.schedule("c");
	assert.deepEqual(started, ["a", "c"]);
	finish[1]?.();
	await flush();
	// The new cycle's pending state starts clean: an unforced request waits.
	scheduler.schedule("d");
	finish[0]?.();
	await flush();
	assert.deepEqual(started, ["a", "c"]);
});

test("forced refresh and stop() abort the in-flight AbortSignal and skip afterRefresh on aborted runs", async (t) => {
	const started: string[] = [];
	const signals: AbortSignal[] = [];
	const finish: Array<() => void> = [];
	let afterCalls = 0;

	const scheduler = createProjectRefreshScheduler<string>(
		(target, signal) => {
			started.push(target);
			signals.push(signal);
			return new Promise<void>((resolve) => finish.push(resolve));
		},
		() => {
			afterCalls += 1;
		},
		60_000,
	);
	t.after(() => scheduler.stop());

	scheduler.schedule("a", { force: true });
	assert.equal(signals[0]?.aborted, false);

	// Unforced mid-flight must NOT abort the in-flight refresh.
	scheduler.schedule("b");
	assert.equal(signals[0]?.aborted, false);

	// Forced mid-flight aborts in-flight immediately while preserving single-flight.
	scheduler.schedule("c", { force: true });
	assert.equal(signals[0]?.aborted, true);
	assert.deepEqual(started, ["a"]);

	// Completing aborted run skips afterRefresh() and launches superseding target with a fresh signal.
	finish[0]?.();
	await flush();
	assert.equal(afterCalls, 0, "aborted refresh must not trigger afterRefresh()");
	assert.deepEqual(started, ["a", "c"]);
	assert.equal(signals[1]?.aborted, false);

	// Completing normal run calls afterRefresh().
	finish[1]?.();
	await flush();
	assert.equal(afterCalls, 1);

	// stop() aborts in-flight refresh immediately.
	scheduler.schedule("d", { force: true });
	assert.equal(signals[2]?.aborted, false);
	scheduler.stop();
	assert.equal(signals[2]?.aborted, true);
	finish[2]?.();
	await flush();
	assert.equal(afterCalls, 1);
});
