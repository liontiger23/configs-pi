/**
 * job-status — live progress of pi-run jobs, outside the conversation
 *
 * pi-run / pi-wait publish a small json record next to each job log
 * (<name>.status: state, elapsed, line count, paint count, last output line).
 * This extension reads the records of the current session once a second and
 * renders them as a widget above the editor plus a one-line footer status, so
 * a build that takes twenty minutes is visible while it runs and still costs
 * the model no context: nothing is printed, nothing is added to a tool result.
 *
 * Only jobs that are still alive and working appear (started, running,
 * blocked, stalled). Finished jobs vanish immediately; there is no history —
 * `pi-logs` is for that.
 *
 * Blocked means the job repaints its log (progress meters, prompt repaints)
 * but says nothing and burns no cpu: it is waiting for input that cannot
 * arrive, so it will never finish on its own. Stalled means no output and no
 * cpu at all. Both are worth seeing at a glance.
 *
 * Configuration: none. The log directory is the one pi-run uses,
 * <agent dir>/logs/<session id>.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const WIDGET_ID = "job-status";
const STATUS_KEY = "jobs";
const TICK_MS = 1000;
const LIVE_STATES = new Set(["started", "running", "blocked", "stalled"]);

// ---------------------------------------------------------------------------
// Formatting (pure; covered by agent/tests/job-status.test.ts)
// ---------------------------------------------------------------------------

export type JobRecord = {
	name?: string;
	pid?: number;
	state?: string;
	started?: number;
	elapsed?: number;
	size?: number;
	lines?: number;
	paint_bytes?: number;
	repaint_marks?: number;
	last?: string;
	detail?: string;
	log?: string;
	updated?: number;
};

export function fmtDuration(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const secs = total % 60;
	const pad = (value: number) => String(value).padStart(2, "0");
	if (hours > 0) return `${hours}:${pad(minutes)}:${pad(secs)}`;
	return `${minutes}:${pad(secs)}`;
}

export function fmtSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

export function ageSeconds(job: JobRecord, nowMs: number): number {
	const started = typeof job.started === "number" ? job.started * 1000 : nowMs;
	const fromStart = (nowMs - started) / 1000;
	const reported = typeof job.elapsed === "number" ? job.elapsed : 0;
	return Math.max(fromStart, reported);
}

export function isLive(job: JobRecord): boolean {
	return LIVE_STATES.has(String(job.state ?? ""));
}

/** One widget line for one job. */
export function formatLine(job: JobRecord, nowMs: number): string {
	const name = job.name || "job";
	const age = fmtDuration(ageSeconds(job, nowMs));
	const last = (job.last || "").slice(0, 90);
	const state = String(job.state ?? "running");
	if (state === "blocked") {
		const why = job.detail || "repainting, no cpu: waiting for input that cannot arrive";
		return `⚠ ${name} ${age} · blocked · ${why}${last ? ` · last: ${last}` : ""}`;
	}
	if (state === "stalled") {
		const why = job.detail || "no output, no cpu";
		return `⏸ ${name} ${age} · stalled · ${why}${last ? ` · last: ${last}` : ""}`;
	}
	const parts = [fmtSize(job.size ?? 0), `${job.lines ?? 0} line(s)`];
	if ((job.paint_bytes ?? 0) > 0) {
		parts.push(`${fmtSize(job.paint_bytes ?? 0)} paint`);
	}
	parts.push(`last: ${last || "(no output)"}`);
	return `⚙ ${name} ${age} · ${parts.join(" · ")}`;
}

/** Widget body: one line per live job, newest last. */
export function widgetLines(jobs: JobRecord[], nowMs: number): string[] {
	return [...jobs]
		.sort((a, b) => (a.started ?? 0) - (b.started ?? 0))
		.map((job) => formatLine(job, nowMs));
}

/** Footer status: compact, so it fits next to the model and token count. */
export function formatFooter(jobs: JobRecord[], nowMs: number): string | undefined {
	if (jobs.length === 0) return undefined;
	const items = [...jobs]
		.sort((a, b) => (a.started ?? 0) - (b.started ?? 0))
		.slice(0, 2)
		.map((job) => {
			const mark = job.state === "blocked" ? "⚠ " : job.state === "stalled" ? "⏸ " : "";
			return `${mark}${job.name || "job"} ${fmtDuration(ageSeconds(job, nowMs))}`;
		});
	const more = jobs.length > items.length ? ` +${jobs.length - items.length}` : "";
	return items.join(" · ") + more;
}

// ---------------------------------------------------------------------------
// Looking at the session's log directory
// ---------------------------------------------------------------------------

/**
 * Where pi-run puts its logs for this session. The agent directory is normally
 * one level above the sessions directory; the home default is also tried, so a
 * session running with a custom --session-dir still finds its jobs.
 */
export function logsDirs(
	sessionDir: string | undefined,
	sessionId: string | undefined,
): string[] {
	const id = sessionId || "adhoc";
	const candidates = new Set<string>();
	if (sessionDir) candidates.add(path.join(path.dirname(sessionDir), "logs", id));
	candidates.add(path.join(os.homedir(), ".pi", "agent", "logs", id));
	return [...candidates];
}

export function pidAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function readJobs(directories: string[]): JobRecord[] {
	const jobs = new Map<string, JobRecord>();
	for (const directory of directories) {
		let names: string[];
		try {
			names = fs.readdirSync(directory);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".status")) continue;
			let record: JobRecord;
			try {
				record = JSON.parse(fs.readFileSync(path.join(directory, name), "utf-8")) as JobRecord;
			} catch {
				continue; // half-written or garbage: try again next tick
			}
			if (!isLive(record)) continue;
			// A record whose process is gone is a leftover from a kill or a crash;
			// the exit-code file, not the widget, is where that story is told.
			if (!pidAlive(record.pid)) continue;
			jobs.set(record.log || path.join(directory, name), record);
		}
	}
	return [...jobs.values()];
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function jobStatus(pi: ExtensionAPI): void {
	let directories: string[] = [];
	let timer: ReturnType<typeof setInterval> | null = null;
	let rendered = "";

	const clear = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(WIDGET_ID, undefined);
		ctx.ui.setStatus(STATUS_KEY, undefined);
		rendered = "";
	};

	const tick = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI || directories.length === 0) return;
		const now = Date.now();
		const jobs = readJobs(directories);
		if (jobs.length === 0) {
			if (rendered !== "") clear(ctx);
			return;
		}
		const lines = widgetLines(jobs, now);
		const footer = formatFooter(jobs, now);
		const signature = lines.join("\n") + "\u0000" + footer;
		if (signature === rendered) return; // nothing changed: do not repaint
		rendered = signature;
		ctx.ui.setWidget(WIDGET_ID, lines, { placement: "aboveEditor" });
		ctx.ui.setStatus(STATUS_KEY, footer);
	};

	pi.on("session_start", (_event, ctx) => {
		directories = logsDirs(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
		rendered = "";
		if (!ctx.hasUI) return;
		if (timer) clearInterval(timer);
		timer = setInterval(() => tick(ctx), TICK_MS);
		// Never hold the process open just to watch an empty directory.
		(timer as unknown as { unref?: () => void }).unref?.();
		tick(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (timer) clearInterval(timer);
		timer = null;
		directories = [];
		// The context can already be stale during a session switch; clearing a
		// widget is never worth throwing over.
		try {
			clear(ctx);
		} catch {
			rendered = "";
		}
	});
}
