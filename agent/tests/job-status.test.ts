/**
 * Tests for the job-status extension: the formatting the widget shows, and
 * which status records count as live.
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
	fmtDuration,
	fmtSize,
	formatFooter,
	formatLine,
	isLive,
	logsDirs,
	pidAlive,
	readJobs,
	widgetLines,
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

// --- which records are live ------------------------------------------------

assert.equal(isLive({ state: "running" }), true);
assert.equal(isLive({ state: "started" }), true);
assert.equal(isLive({ state: "blocked" }), true);
assert.equal(isLive({ state: "stalled" }), true);
assert.equal(isLive({ state: "exited" }), false);
assert.equal(isLive({}), false);
assert.equal(pidAlive(process.pid), true);
assert.equal(pidAlive(undefined), false);
assert.equal(pidAlive(0), false);
assert.equal(pidAlive(2 ** 22 + 12345), false); // no such process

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

// widget body: oldest first, so the newest job sits closest to the editor
assert.deepEqual(
	widgetLines([running, { ...quietRun, started: (NOW - 5_000) / 1000 }], NOW).map((l) =>
		l.split(" · ")[0],
	),
	["⚙ build 1:12", "⚙ t 0:05"],
);

// --- footer ----------------------------------------------------------------

assert.equal(formatFooter([], NOW), undefined);
assert.equal(formatFooter([running], NOW), "build 1:12");
assert.equal(formatFooter([running, blocked], NOW), "build 1:12 · ⚠ m1 0:32");
// oldest first, and the rest are summarised as a count
assert.equal(formatFooter([running, blocked, stalled], NOW), "⏸ s 5:00 · build 1:12 +1");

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
fs.writeFileSync(path.join(dir, "junk.status"), "{not json");
fs.writeFileSync(path.join(dir, "notes.txt"), "ignored");

const jobs = readJobs([dir, path.join(dir, "missing")]);
assert.deepEqual(
	jobs.map((job) => job.name),
	["live"],
);
assert.deepEqual(readJobs([]), []);
assert.deepEqual(readJobs([path.join(dir, "missing")]), []);

fs.rmSync(dir, { recursive: true, force: true });

console.log("job-status: all checks passed");
