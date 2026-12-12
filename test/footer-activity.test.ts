import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeConfig } from "../extensions/zentui/config";
import { createFooterActivity } from "../extensions/zentui/footer-activity";
import { emptyGitStatus } from "../extensions/zentui/git";
import { SessionLifecycle } from "../extensions/zentui/session-lifecycle";
import { createInitialState } from "../extensions/zentui/state";

function createActivity() {
	const lifecycle = new SessionLifecycle();
	lifecycle.start();
	const state = createInitialState(emptyGitStatus());
	let renders = 0;
	const activity = createFooterActivity(state, lifecycle, () => {
		renders++;
	});
	return { activity, state, renders: () => renders };
}

test("a thrown or malformed trust check clears old project data instead of launching probes", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 });
	const { activity, state } = createActivity();
	t.after(activity.stop);
	const ctx = {
		cwd: "/untrusted",
		isProjectTrusted: () => {
			throw new Error("disposed");
		},
	};
	activity.configure(ctx, mergeConfig({ footerFormat: "$git_status $package", projectRefreshIntervalMs: 0 }));
	state.branch = "old-project";
	state.staged = 4;
	t.mock.timers.tick(0);
	assert.equal(state.branch, undefined);
	assert.equal(state.staged, 0);
	state.branch = "stale";
	activity.schedule({ cwd: ctx.cwd, isProjectTrusted: () => undefined as never });
	assert.equal(state.branch, undefined);
});

test("a replaced footer cancels its deferred scan and clock without waiting for session shutdown", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 });
	const { activity, renders } = createActivity();
	let checks = 0;
	const ctx = {
		cwd: "/unused",
		isProjectTrusted: () => {
			checks++;
			return false;
		},
	};
	activity.configure(ctx, mergeConfig({ footerFormat: "$time $git_status" }));
	activity.stop();
	activity.configure(ctx, mergeConfig({ footerFormat: "$session_duration" }));
	t.mock.timers.tick(0);
	assert.equal(checks, 0);
	t.mock.timers.tick(1100);
	assert.equal(renders(), 1);
	activity.stop();
	t.mock.timers.tick(120_000);
	assert.equal(renders(), 1);
});
