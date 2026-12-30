/**
 * Tests for the job-status extension: the formatting the widget shows, and
 * which status records count as live or finished.
 *
 * The tests import the real extension file — no copy to drift. They run with
 * the jiti loader bundled with pi, so no dev dependencies are needed:
 *
 *   node --import ~/.local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti-register.mjs \
 *     agent/tests/job-status.test.ts
 *
 * (`import type` in the extension is erased by the loader, so the test never
 * resolves the pi package.)
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	ageSeconds,
	finishedAt,
	fmtDuration,
	fmtSize,
	formatLine,
	isFinished,
	isLive,
	liveRecords,
	logsDirs,
	pidAlive,
	readRc,
	readRecords,
	renderLines,
	updateFinished,
	type FinishedJob,
	type JobRecord,
} from "../extensions/job-status.ts";

const NOW = 1_700_000_000_000; // fixed clock: no test depends on wall time

// --- numbers ---------------------------------------------------------------

assert.equal(fmtDuration(0), "0:00");
assert.equal(fmtDuration(9), "0:09");
assert.equal(fmtDuration(72), "1:12");
assert.equal(fmtDuration(3725), "1:02:05");
assert.equal(fmtDuration(-4), "0:00");

assert.equal(fmtSize(0), "0B");
assert.equal(fmtSize(1023), "1023B");
assert.equal(fmtSize(2048), "2.0K");
assert.equal(fmtSize(1_572_864), "1.5M");

// the clock comes from `started`, so a record that stopped being rewritten
// still shows the right age
assert.equal(ageSeconds({ started: NOW / 1000 - 30 }, NOW), 30);
assert.equal(ageSeconds({ started: (NOW - 90_000) / 1000, elapsed: 200 }, NOW), 200);
assert.equal(ageSeconds({}, NOW), 0);

// --- which records are live or finished ------------------------------------

assert.equal(isLive({ state: "running" }), true);
assert.equal(isLive({ state: "started" }), true);
assert.equal(isLive({ state: "blocked" }), true);
assert.equal(isLive({ state: "stalled" }), true);
assert.equal(isLive({ state: "exited" }), false);
assert.equal(isLive({}), false);
assert.equal(isFinished({ state: "exited" }), true);
assert.equal(isFinished({ state: "finished" }), true);
assert.equal(isFinished({ state: "running" }), false);
assert.equal(pidAlive(process.pid), true);
assert.equal(pidAlive(undefined), false);
assert.equal(pidAlive(0), false);
assert.equal(pidAlive(2 ** 22 + 12345), false); // no such process

// a finished job's clock is frozen at the authoritative elapsed, else the last
// status write, else the fallback
assert.equal(
	finishedAt({ state: "exited", started: NOW / 1000 - 90, elapsed: 60 }, NOW),
	NOW - 30_000,
);
// a still-"running" record left by a killed job has a stale elapsed of 0, so
// the last status write decides
assert.equal(
	finishedAt({ state: "running", started: NOW / 1000 - 90, elapsed: 0, updated: NOW / 1000 - 5 }, NOW),
	NOW - 5_000,
);
assert.equal(finishedAt({ updated: NOW / 1000 - 5 }, NOW), NOW - 5_000);
assert.equal(finishedAt({}, NOW), NOW);

// --- one line per job ------------------------------------------------------

const running: JobRecord = {
	name: "build",
	state: "running",
	started: (NOW - 72_000) / 1000,
	size: 2_200_000,
	lines: 412,
	paint_bytes: 6144,
	repaint_marks: 20,
	last: "Running 4/9",
	pid: process.pid,
};
assert.equal(
	formatLine(running, NOW),
	"⚙ build 1:12 · 2.1M · 412 line(s) · 6.0K paint · last: Running 4/9",
);

const quietRun: JobRecord = { name: "t", state: "started", started: NOW / 1000 };
assert.equal(formatLine(quietRun, NOW), "⚙ t 0:00 · 0B · 0 line(s) · last: (no output)");

const blocked: JobRecord = {
	name: "m1",
	state: "blocked",
	started: (NOW - 32_000) / 1000,
	last: "[info] started sbt server",
};
assert.equal(
	formatLine(blocked, NOW),
	"⚠ m1 0:32 · blocked · repainting, no cpu: waiting for input that cannot arrive" +
		" · last: [info] started sbt server",
);

const blockedDetail = { ...blocked, detail: "repaints, no cpu" };
assert.equal(
	formatLine(blockedDetail, NOW),
	"⚠ m1 0:32 · blocked · repaints, no cpu · last: [info] started sbt server",
);

const stalled: JobRecord = { name: "s", state: "stalled", started: (NOW - 300_000) / 1000 };
assert.equal(formatLine(stalled, NOW), "⏸ s 5:00 · stalled · no output, no cpu");

// finished jobs linger, with the outcome spelled out
const passed: JobRecord = {
	name: "build",
	state: "exited",
	rc: 0,
	started: (NOW - 72_000) / 1000,
	elapsed: 72,
	size: 2_200_000,
	lines: 412,
	last: "BUILD SUCCESS",
};
assert.equal(
	formatLine(passed, NOW),
	"✓ build 1:12 · finished rc=0 · 2.1M · 412 line(s) · last: BUILD SUCCESS",
);
const failed: JobRecord = { ...passed, name: "test", rc: 1 };
assert.equal(
	formatLine(failed, NOW),
	"✗ test 1:12 · finished rc=1 · 2.1M · 412 line(s) · last: BUILD SUCCESS",
);
const killed: JobRecord = { ...passed, name: "k", rc: undefined };
assert.equal(
	formatLine(killed, NOW),
	"✗ k 1:12 · finished rc=? · 2.1M · 412 line(s) · last: BUILD SUCCESS",
);

// widget body: oldest first, so the newest job sits closest to the editor.
// active jobs run at `now`; finished ones stay frozen at their end time.
assert.deepEqual(
	renderLines(
		[running, { ...quietRun, started: (NOW - 5_000) / 1000 }],
		[
			{
				record: { ...passed, started: (NOW - 200_000) / 1000, elapsed: 180 },
				endedAt: NOW - 20_000,
			},
		],
		NOW,
	).map((line) => line.split(" · ")[0]),
	["✓ build 3:00", "⚙ build 1:12", "⚙ t 0:05"],
);
assert.deepEqual(renderLines([], [], NOW), []);

// --- lingering finished jobs ----------------------------------------------

const dotLog = (name: string) => `/logs/${name}.log`;
const exited = (name: string): JobRecord => ({
	name,
	state: "exited",
	rc: 0,
	started: NOW / 1000 - 60,
	elapsed: 60,
	log: dotLog(name),
});

// a job that ran last tick and is gone this tick starts lingering, frozen at
// the end of its run rather than at the wall clock
{
	const finished = new Map<string, FinishedJob>();
	updateFinished(new Set([dotLog("a")]), [exited("a")], new Set(), finished, NOW);
	assert.deepEqual([...finished.keys()], [dotLog("a")]);
	assert.equal(finished.get(dotLog("a"))?.endedAt, NOW); // started + elapsed = NOW
	assert.equal(formatLine(finished.get(dotLog("a"))!.record, NOW), "✓ a 1:00 · finished rc=0 · 0B · 0 line(s) · last: (no output)");
}

// a job that was already finished when the session opened is not resurrected
{
	const finished = new Map<string, FinishedJob>();
	updateFinished(new Set(), [exited("old")], new Set(), finished, NOW);
	assert.equal(finished.size, 0);
}

// a killed job with no "exited" record still reads as an outcome, timed from
// its last status write rather than from the stale elapsed of zero
{
	const finished = new Map<string, FinishedJob>();
	const killed: JobRecord = {
		name: "k",
		state: "running",
		started: NOW / 1000 - 90,
		elapsed: 0,
		updated: NOW / 1000 - 5,
		log: dotLog("k"),
	};
	updateFinished(new Set([dotLog("k")]), [killed], new Set(), finished, NOW);
	const entry = finished.get(dotLog("k"))!;
	assert.equal(entry.record.state, "exited");
	assert.equal(entry.endedAt, NOW - 5_000);
	assert.equal(
		formatLine(entry.record, entry.endedAt),
		"✗ k 1:25 · finished rc=? · 0B · 0 line(s) · last: (no output)",
	);
}

// starting a new job clears the lingering ones
{
	const finished = new Map<string, FinishedJob>();
	const a = dotLog("a");
	updateFinished(new Set([a]), [exited("a")], new Set(), finished, NOW);
	assert.equal(finished.size, 1);
	const b = { name: "b", state: "running", pid: process.pid, log: dotLog("b") };
	updateFinished(new Set([a]), [exited("a"), b], new Set([dotLog("b")]), finished, NOW);
	assert.equal(finished.size, 0);
}

// a restarted name drops its old finished line
{
	const finished = new Map<string, FinishedJob>();
	const a = dotLog("a");
	updateFinished(new Set([a]), [exited("a")], new Set(), finished, NOW);
	updateFinished(new Set([a]), [], new Set([a]), finished, NOW);
	assert.equal(finished.size, 0);
}

// and a lingering job eventually ages out on its own
{
	const finished = new Map<string, FinishedJob>();
	const a = dotLog("a");
	updateFinished(new Set([a]), [exited("a")], new Set(), finished, NOW);
	updateFinished(new Set(), [exited("a")], new Set(), finished, NOW + 60_000, 30_000);
	assert.equal(finished.size, 0);
}

// --- log directory discovery ----------------------------------------------

assert.deepEqual(
	logsDirs("/home/x/.pi/agent/sessions", "abc"),
	["/home/x/.pi/agent/logs/abc", path.join(os.homedir(), ".pi/agent/logs/abc")],
);
assert.deepEqual(logsDirs(undefined, undefined), [
	path.join(os.homedir(), ".pi/agent/logs/adhoc"),
]);

// --- reading records -------------------------------------------------------

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-status-test-"));
const write = (name: string, record: Record<string, unknown>) =>
	fs.writeFileSync(path.join(dir, `${name}.status`), JSON.stringify(record));

write("live", { name: "live", state: "running", pid: process.pid, log: `/${dir}/live.log` });
write("half", { name: "half", state: "running", pid: 2 ** 22 + 1, log: "/x/half.log" });
write("done", { name: "done", state: "exited", pid: process.pid, rc: 0, log: "/x/done.log" });
write("rcjob", { name: "rcjob", state: "running", pid: 2 ** 22 + 2, log: `${dir}/rcjob.log` });
fs.writeFileSync(`${dir}/rcjob.log.rc`, "2\n");
fs.writeFileSync(path.join(dir, "junk.status"), "{not json");
fs.writeFileSync(path.join(dir, "notes.txt"), "ignored");

// readRecords returns everything parseable; liveRecords keeps only the jobs
// with a live state and a process that answers
const records = readRecords([dir, path.join(dir, "missing")]);
assert.deepEqual(
	records.map((record) => record.name).sort(),
	["done", "half", "live", "rcjob"],
);
assert.equal(records.find((record) => record.name === "rcjob")?.rc, 2);
assert.equal(readRc(`${dir}/rcjob.log`), 2);
assert.equal(readRc(`${dir}/missing.log`), undefined);
assert.deepEqual(
	liveRecords(records).map((record) => record.name),
	["live"],
);
assert.deepEqual(readRecords([]), []);
assert.deepEqual(readRecords([path.join(dir, "missing")]), []);

fs.rmSync(dir, { recursive: true, force: true });

console.log("job-status: all checks passed");
