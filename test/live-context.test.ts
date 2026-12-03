import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveContextController } from "../extensions/zentui/live-context";
import { SessionLifecycle } from "../extensions/zentui/session-lifecycle";

function createFakeLifecycle() {
	let scheduledCount = 0;
	let canceledCount = 0;
	const pending: Array<() => void> = [];

	class RecordingLifecycle extends SessionLifecycle {
		override defer(task: () => void): () => void {
			if (!this.isCurrent()) return () => {};
			const generation = this.currentGeneration();
			scheduledCount += 1;
			let active = true;
			pending.push(() => {
				if (active && this.isCurrent(generation)) task();
			});
			return () => {
				if (active) {
					active = false;
					canceledCount += 1;
				}
			};
		}
	}

	const lifecycle = new RecordingLifecycle();
	lifecycle.start();

	return {
		lifecycle,
		getScheduledCount: () => scheduledCount,
		getCanceledCount: () => canceledCount,
		flush() {
			const tasks = pending.splice(0);
			for (const task of tasks) task();
		},
	};
}

test("LiveContextController deduplicates unchanged token counts and guards non-finite totals", () => {
	const fake = createFakeLifecycle();
	let renders = 0;
	const controller = new LiveContextController(fake.lifecycle, () => {
		renders += 1;
	});

	const msg = (tokens: number) => ({
		role: "assistant",
		usage: { totalTokens: tokens },
	});

	// First update schedules exactly 1 deferred render.
	assert.equal(controller.update(msg(100)), true);
	assert.deepEqual(controller.get(), { tokens: 100 });
	assert.equal(fake.getScheduledCount(), 1);

	// Repeated streaming deltas with identical tokens return false and schedule 0 extra timers.
	for (let i = 0; i < 50; i++) {
		assert.equal(controller.update(msg(100)), false);
	}
	assert.equal(fake.getScheduledCount(), 1);

	// Flush executes the scheduled render.
	fake.flush();
	assert.equal(renders, 1);

	// Even after the pending timer flushed, identical tokens STILL return false and schedule 0 renders!
	assert.equal(controller.update(msg(100)), false);
	assert.equal(fake.getScheduledCount(), 1);

	// New token count updates and schedules 1 new render.
	assert.equal(controller.update(msg(250)), true);
	assert.deepEqual(controller.get(), { tokens: 250 });
	assert.equal(fake.getScheduledCount(), 2);

	// clear() cancels pending timer and resets override so previous token count is accepted again.
	controller.clear();
	assert.equal(controller.get(), undefined);
	assert.equal(fake.getCanceledCount(), 1);
	assert.equal(controller.update(msg(250)), true);
	assert.equal(fake.getScheduledCount(), 3);

	// Non-finite overflow sums and error/aborted messages are ignored.
	assert.equal(
		controller.update({
			role: "assistant",
			usage: { input: Number.MAX_VALUE, output: Number.MAX_VALUE },
		}),
		false,
	);
	assert.equal(
		controller.update({ role: "assistant", stopReason: "error", usage: { totalTokens: 999 } }),
		false,
	);
	assert.equal(
		controller.update({ role: "assistant", stopReason: "aborted", usage: { totalTokens: 999 } }),
		false,
	);
	assert.deepEqual(controller.get(), { tokens: 250 });
});
