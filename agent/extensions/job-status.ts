/**
 * job-status — live progress of pi-run jobs, outside the conversation
 *
 * pi-run / pi-wait publish a small json record next to each job log
 * (<name>.status: state, elapsed, line count, paint count, last output line).
 * This extension reads the records of the current session once a second and
 * renders them as a widget just above the editor, so a build that takes twenty
 * minutes is visible while it runs and still costs the model no context:
 * nothing is printed, nothing is added to a tool result.
 *
 * The footer status line is deliberately left alone — other extensions and pi
 * itself own it. The widget is the only surface this extension writes.
 *
 * Live jobs (started, running, blocked, stalled) appear while their process is
 * alive. When a job finishes it does not vanish: its last line stays in the
 * widget for a short while (LINGER_MS) so the completed build, its duration
 * and its exit code can be read at a glance, and it is dropped earlier as soon
 * as a new job is started. `pi-logs` remains the place to look for older
 * history.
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
const TICK_MS = 1000;
const LIVE_STATES = new Set(["started", "running", "blocked", "stalled"]);
/** How long a finished job stays in the widget, unless a new job replaces it. */
const LINGER_MS = 60 * 1000;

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
	rc?: number;
	log?: string;
	updated?: number;
};

/** A job whose process is gone, with the moment its clock was frozen. */
export type FinishedJob = { record: JobRecord; endedAt: number };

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

export function isFinished(job: JobRecord): boolean {
	const state = String(job.state ?? "");
	return state === "exited" || state === "finished";
}

/**
 * When a job's clock stopped. pi-wait publishes the authoritative duration for
 * an exited job (`elapsed`); otherwise the last write of the status record is
 * the closest thing to an end time, and `fallbackMs` is the last resort. The
 * `elapsed` of a still-"running" record is a stale zero, so it is only trusted
 * once the state says the job is finished.
 */
export function finishedAt(job: JobRecord, fallbackMs: number): number {
	if (isFinished(job) && typeof job.started === "number" && typeof job.elapsed === "number") {
		return (job.started + job.elapsed) * 1000;
	}
	if (typeof job.updated === "number") return job.updated * 1000;
	return fallbackMs;
}

/** One widget line for one job, at a given moment (frozen for finished jobs). */
export function formatLine(job: JobRecord, nowMs: number): string {
	const name = job.name || "job";
	const age = fmtDuration(ageSeconds(job, nowMs));
	const last = (job.last || "").slice(0, 90);
	const state = String(job.state ?? "running");
	if (isFinished(job)) {
		const failed = job.rc !== 0; // unknown rc (killed) reads as failure too
		const mark = failed ? "✗" : "✓";
		const outcome = typeof job.rc === "number" ? `rc=${job.rc}` : "rc=?";
		const parts = [fmtSize(job.size ?? 0), `${job.lines ?? 0} line(s)`];
		parts.push(`last: ${last || "(no output)"}`);
		return `${mark} ${name} ${age} · finished ${outcome} · ${parts.join(" · ")}`;
	}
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

/**
 * Widget body: one line per job, oldest first, so the newest sits closest to
 * the editor. Finished jobs are formatted at their frozen end time.
 */
export function renderLines(
	active: JobRecord[],
	finished: FinishedJob[],
	nowMs: number,
): string[] {
	const entries = [
		...active.map((job) => ({ job, at: nowMs })),
		...finished.map((entry) => ({ job: entry.record, at: entry.endedAt })),
	];
	return entries
		.sort((a, b) => (a.job.started ?? 0) - (b.job.started ?? 0))
		.map((entry) => formatLine(entry.job, entry.at));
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

/** The exit code pi-run recorded next to a log, if it has finished. */
export function readRc(log: string | undefined): number | undefined {
	if (!log) return undefined;
	try {
		const value = Number.parseInt(fs.readFileSync(log + ".rc", "utf-8").trim(), 10);
		return Number.isFinite(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Every parseable status record in the directories, whatever its state. */
export function readRecords(directories: string[]): JobRecord[] {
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
			// A job that finished without anyone waiting on it never got an
			// "exited" record; the exit code file it left still tells the story.
			if (typeof record.rc !== "number" && record.log) {
				const rc = readRc(record.log);
				if (rc !== undefined) record.rc = rc;
			}
			jobs.set(record.log || path.join(directory, name), record);
		}
	}
	return [...jobs.values()];
}

/**
 * Records that are still running: a live state and a process that answers.
 * A live record whose pid is gone is the tail of a killed job, not a running
 * one, so the widget reports it as finished instead.
 */
export function liveRecords(records: JobRecord[]): JobRecord[] {
	return records.filter((record) => isLive(record) && pidAlive(record.pid));
}

/** Identity of a job, used to detect that a name was restarted. */
export function jobKey(record: JobRecord): string {
	return record.log || record.name || "job";
}

/**
 * Fold one tick's records into the lingering set. A job that was running last
 * tick and is not now has just finished: freeze it so it keeps its last line
 * and exit code. Jobs that were already finished when the session opened are
 * not in `previousPaths` and are ignored, so no pile of old records reappears.
 *
 * A job running that was not running last tick means the user started
 * something new; the finished ones have been read by then, so they are dropped.
 * Entries that were restarted or have lingered past `lingerMs` are dropped
 * too. Pure enough to test directly: it only touches the map it is given.
 */
export function updateFinished(
	previousPaths: Set<string>,
	records: JobRecord[],
	livePaths: Set<string>,
	finished: Map<string, FinishedJob>,
	nowMs: number,
	lingerMs: number = LINGER_MS,
): void {
	for (const record of records) {
		const key = jobKey(record);
		if (livePaths.has(key)) continue;
		if (!previousPaths.has(key) || finished.has(key)) continue;
		// A live state left behind by a killed job (no "exited" record was ever
		// written) is presented as finished, so it reads as an outcome rather
		// than a build that is still going.
		const frozen = isFinished(record) ? record : { ...record, state: "exited" };
		finished.set(key, { record: frozen, endedAt: finishedAt(record, nowMs) });
	}
	if ([...livePaths].some((key) => !previousPaths.has(key))) finished.clear();
	for (const [key, entry] of finished) {
		if (livePaths.has(key) || nowMs - entry.endedAt > lingerMs) finished.delete(key);
	}
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function jobStatus(pi: ExtensionAPI): void {
	let directories: string[] = [];
	let timer: ReturnType<typeof setInterval> | null = null;
	let rendered = "";
	let previousPaths = new Set<string>();
	const finished = new Map<string, FinishedJob>();

	const clear = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(WIDGET_ID, undefined);
		rendered = "";
	};

	const tick = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI || directories.length === 0) return;
		const now = Date.now();
		const records = readRecords(directories);
		const live = liveRecords(records);
		const livePaths = new Set(live.map(jobKey));
		updateFinished(previousPaths, records, livePaths, finished, now);
		previousPaths = livePaths;

		const lingering = [...finished.values()];
		if (live.length === 0 && lingering.length === 0) {
			if (rendered !== "") clear(ctx);
			return;
		}
		const lines = renderLines(live, lingering, now);
		const signature = lines.join("\n");
		if (signature === rendered) return; // nothing changed: do not repaint
		rendered = signature;
		ctx.ui.setWidget(WIDGET_ID, lines, { placement: "aboveEditor" });
	};

	pi.on("session_start", (_event, ctx) => {
		directories = logsDirs(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
		rendered = "";
		previousPaths = new Set();
		finished.clear();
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
