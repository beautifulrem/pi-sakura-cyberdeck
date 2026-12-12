import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PolishedTuiConfig } from "./config";
import { emptyGitStatus, readGitStatus } from "./git";
import { readPackageVersionResult } from "./package-version";
import {
	createProjectRefreshScheduler,
	planProjectProbes,
	type ProjectProbePlan,
	startProjectRefreshInterval,
} from "./project-refresh";
import { applyProjectRefreshToState } from "./project-state";
import { readRuntimeInfo } from "./runtime";
import type { SessionLifecycle } from "./session-lifecycle";
import type { FooterState } from "./state";

type ProjectContext = Pick<ExtensionContext, "cwd"> & { isProjectTrusted?: () => boolean };

/** Older Pi releases have no trust API. If one is present it must affirm trust. */
function isProjectTrusted(ctx: ProjectContext): boolean {
	try {
		return !("isProjectTrusted" in ctx) || ctx.isProjectTrusted?.() === true;
	} catch {
		return false;
	}
}

function sameProjectProbes(a: ProjectProbePlan, b: ProjectProbePlan): boolean {
	if (a.runtime !== b.runtime || a.packageVersion !== b.packageVersion) return false;
	if (!a.git && !b.git) return true;
	if (!a.git || !b.git) return false;
	return (
		a.git.readStatus === b.git.readStatus &&
		a.git.readState === b.git.readState &&
		a.git.readExactTag === b.git.readExactTag &&
		a.git.readMetrics === b.git.readMetrics &&
		a.git.ignoreSubmodules === b.git.ignoreSubmodules
	);
}

function hasProbes(plan: ProjectProbePlan): boolean {
	return Boolean(plan.git || plan.runtime || plan.packageVersion);
}

function clockDelay(plan: ProjectProbePlan, start: number | undefined): number {
	const now = Date.now();
	let delay = plan.clock ? 60_000 - (now % 60_000) : Infinity;
	if (plan.duration && start !== undefined && Number.isFinite(start)) {
		const elapsed = Math.max(0, now - start);
		const step = elapsed < 3_600_000 ? 1_000 : 60_000;
		delay = Math.min(delay, step - (elapsed % step));
	}
	return delay;
}

/** A mounted footer owns all of its scheduled work. Disposal cancels both
 * the deferred first scan and any outstanding subprocesses, even on takeover. */
export function createFooterActivity(state: FooterState, lifecycle: SessionLifecycle, refresh: () => void) {
	let plan: ProjectProbePlan | undefined;
	let lastCwd: string | undefined;
	let stopInterval: (() => void) | undefined;
	let stopClock: (() => void) | undefined;
	let cancelStart: (() => void) | undefined;
	let intervalMs: number | undefined;

	function clearProject() {
		Object.assign(state, emptyGitStatus(), { runtime: undefined, packageVersion: undefined });
		lastCwd = undefined;
	}

	type Target = { ctx: ProjectContext; cwd: string; probes: ProjectProbePlan };
	const scheduler = createProjectRefreshScheduler<Target>(async ({ ctx, cwd, probes }, signal) => {
		// Trust or cwd may change while waiting for the refresh throttle.
		if (signal.aborted || !lifecycle.isCurrent()) return;
		if (ctx.cwd !== cwd || !isProjectTrusted(ctx)) return clearProject();
		const [git, runtime, packageVersion] = await Promise.all([
			probes.git ? readGitStatus(cwd, { ...probes.git, signal }) : undefined,
			probes.runtime ? readRuntimeInfo(cwd, { signal }) : undefined,
			probes.packageVersion ? readPackageVersionResult(cwd, { signal }) : undefined,
		]);
		if (signal.aborted || !lifecycle.isCurrent()) return;
		if (ctx.cwd !== cwd || !isProjectTrusted(ctx)) return clearProject();
		applyProjectRefreshToState(state, { cwd, previousCwd: lastCwd, git, runtime, packageVersion });
	}, refresh);

	function schedule(ctx: ProjectContext, force = false) {
		if (!plan || !lifecycle.isCurrent() || !hasProbes(plan)) return;
		if (!isProjectTrusted(ctx)) {
			scheduler.stop();
			clearProject();
			refresh();
			return;
		}
		const cwd = ctx.cwd;
		if (cwd !== lastCwd) {
			clearProject();
			lastCwd = cwd;
			force = true;
		}
		scheduler.schedule({ ctx, cwd, probes: plan }, { force });
	}

	function startClock() {
		stopClock?.();
		if (!plan) return;
		const delay = clockDelay(plan, state.sessionStartEpoch);
		if (!Number.isFinite(delay)) return;
		stopClock = lifecycle.defer(
			() => {
				refresh();
				startClock();
			},
			Math.max(50, delay + 20),
		);
	}

	function stop() {
		plan = undefined;
		cancelStart?.();
		stopClock?.();
		stopInterval?.();
		cancelStart = stopClock = stopInterval = undefined;
		intervalMs = undefined;
		scheduler.stop();
		clearProject();
	}

	function configure(ctx: ProjectContext, config: PolishedTuiConfig) {
		if (!config.features.statusLine || !lifecycle.isCurrent()) return stop();
		const previous = plan;
		plan = planProjectProbes(config);
		const interval = hasProbes(plan) ? config.projectRefreshIntervalMs : 0;
		if (interval !== intervalMs) {
			stopInterval?.();
			intervalMs = interval;
			stopInterval = startProjectRefreshInterval(interval, () => schedule(ctx));
		}
		if (!previous) {
			// Paint the footer shell before starting background work.
			cancelStart = lifecycle.defer(() => {
				cancelStart = undefined;
				schedule(ctx, true);
				startClock();
			});
			return;
		}
		if (cancelStart) return;
		if (previous.clock !== plan.clock || previous.duration !== plan.duration) startClock();
		if (!sameProjectProbes(plan, previous)) {
			if (hasProbes(plan)) schedule(ctx, true);
			else scheduler.stop();
		}
	}

	return { configure, schedule, stop };
}
