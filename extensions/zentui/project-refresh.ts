import { FOOTER_FORMAT_ALIASES, type PolishedTuiConfig } from "./config";
import { collectFormatVariables, parseFooterFormat } from "./footer-format";
import type { ReadGitStatusOptions } from "./git";

export type StopProjectRefreshInterval = () => void;

export type ScheduleProjectRefreshOptions = {
	force?: boolean;
};

export type ProjectRefreshScheduler<T> = {
	schedule: (target: T, options?: ScheduleProjectRefreshOptions) => void;
	stop: () => void;
};

const PROJECT_REFRESH_THROTTLE_MS = 5_000;

export function startProjectRefreshInterval(
	intervalMs: number,
	refresh: () => void,
): StopProjectRefreshInterval {
	if (intervalMs <= 0) return () => {};

	const timer = setInterval(refresh, intervalMs);
	timer.unref?.();

	return () => clearInterval(timer);
}

export function createProjectRefreshScheduler<T>(
	refresh: (target: T, signal: AbortSignal) => Promise<void>,
	afterRefresh: () => void,
	throttleMs = PROJECT_REFRESH_THROTTLE_MS,
): ProjectRefreshScheduler<T> {
	let refreshInFlight = false;
	let refreshPending = false;
	/** Some request queued behind the in-flight refresh was forced; sticky until it runs. */
	let pendingForce = false;
	let pendingTarget: T | undefined;
	let delayedRefresh: ReturnType<typeof setTimeout> | undefined;
	let lastRefreshStartedAt: number | undefined;
	let inFlightController: AbortController | undefined;
	let generation = 0;

	const clearDelayedRefresh = () => {
		if (!delayedRefresh) return;
		clearTimeout(delayedRefresh);
		delayedRefresh = undefined;
	};

	const runRefresh = (target: T, force = false) => {
		clearDelayedRefresh();
		if (refreshInFlight) {
			refreshPending = true;
			pendingForce ||= force;
			pendingTarget = target;
			if (force) inFlightController?.abort();
			return;
		}

		const currentGeneration = generation;
		const controller = new AbortController();
		inFlightController = controller;
		refreshInFlight = true;
		lastRefreshStartedAt = Date.now();
		let task: Promise<void>;
		try {
			task = Promise.resolve(refresh(target, controller.signal));
		} catch {
			task = Promise.resolve();
		}
		void task
			.catch(() => undefined)
			.finally(() => {
				if (currentGeneration !== generation) return;
				if (inFlightController === controller) inFlightController = undefined;
				refreshInFlight = false;
				if (!controller.signal.aborted) afterRefresh();
				if (refreshPending) {
					refreshPending = false;
					const nextTarget = pendingTarget ?? target;
					pendingTarget = undefined;
					// A forced request (session start, config change, cwd change) must not wait
					// out the throttle just because it arrived while another refresh was running.
					const nextForce = pendingForce;
					pendingForce = false;
					schedule(nextTarget, { force: nextForce });
				}
			});
	};

	const schedule = (target: T, options: ScheduleProjectRefreshOptions = {}) => {
		if (options.force || throttleMs <= 0 || lastRefreshStartedAt === undefined) {
			runRefresh(target, options.force);
			return;
		}

		const delayMs = Math.max(0, throttleMs - (Date.now() - lastRefreshStartedAt));
		if (delayMs === 0) {
			runRefresh(target);
			return;
		}

		pendingTarget = target;
		if (delayedRefresh) return;
		delayedRefresh = setTimeout(() => {
			delayedRefresh = undefined;
			const nextTarget = pendingTarget ?? target;
			pendingTarget = undefined;
			runRefresh(nextTarget);
		}, delayMs);
		delayedRefresh.unref?.();
	};

	return {
		schedule,
		stop() {
			generation += 1;
			inFlightController?.abort();
			inFlightController = undefined;
			clearDelayedRefresh();
			refreshInFlight = false;
			refreshPending = false;
			pendingForce = false;
			pendingTarget = undefined;
			lastRefreshStartedAt = undefined;
		},
	};
}

export type ProjectProbePlan = {
	/** Git probes to run; `undefined` = no git subprocess at all. */
	git?: ReadGitStatusOptions;
	runtime: boolean;
	packageVersion: boolean;
	/** Wall-clock label (HH:MM) visible → tick on minute boundaries. */
	clock: boolean;
	/** Session duration visible → tick when the label changes. */
	duration: boolean;
};

function collectCanonicalFormatVars(format: string): Set<string> {
	const canonicalVars = new Set<string>();
	for (const raw of collectFormatVariables(parseFooterFormat(format))) {
		const canonical = Object.hasOwn(FOOTER_FORMAT_ALIASES, raw)
			? FOOTER_FORMAT_ALIASES[raw]!
			: raw;
		canonicalVars.add(canonical);
	}
	return canonicalVars;
}

/**
 * Decide which probes/timers the visible footer actually needs. A non-empty
 * `footerFormat` replaces the segment layout entirely, so only its variables count.
 * The branch name itself comes from Pi's footer data provider (no subprocess).
 */
export function planProjectProbes(config: PolishedTuiConfig): ProjectProbePlan {
	const format = config.footerFormat;
	const segments = config.footerSegments;
	const vars = format ? collectCanonicalFormatVars(format) : undefined;
	const visible = vars
		? {
				status: vars.has("git_status"),
				state: vars.has("git_state"),
				commit: vars.has("git_commit"),
				tag: vars.has("git_tag"),
				metrics: vars.has("git_metrics") || vars.has("git_added") || vars.has("git_deleted"),
				runtime: vars.has("runtime"),
				packageVersion: vars.has("package") || vars.has("package_version"),
				clock: vars.has("time"),
				duration: vars.has("session_duration"),
			}
		: {
				status: segments.gitStatus,
				state: segments.gitBranch || segments.gitStatus,
				commit: segments.gitCommit,
				tag: false,
				metrics: segments.gitMetrics,
				runtime: segments.runtime,
				packageVersion: segments.packageVersion,
				clock: segments.time,
				duration: segments.sessionDuration,
			};
	const git: ReadGitStatusOptions = {
		readStatus: visible.status || visible.commit || visible.tag,
		readState: visible.state,
		readExactTag: visible.tag || (visible.commit && config.gitCommit.showTag),
		readMetrics: visible.metrics,
		ignoreSubmodules: config.gitMetrics.ignoreSubmodules,
	};
	const needsGit = git.readStatus || git.readState || git.readExactTag || git.readMetrics;
	return {
		git: needsGit ? git : undefined,
		runtime: visible.runtime,
		packageVersion: visible.packageVersion,
		clock: visible.clock,
		duration: visible.duration,
	};
}
