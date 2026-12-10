// BACKGROUND_JOBS=off (src/background-jobs.js): a second copy of the wallet (while moving hosts) runs no timed work, so
// Pro charges, reminders, alerts, monitor checks and the digest don't run twice, and the live copy keeps its webhook.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backgroundJobsOn } from "../src/background-jobs.js";

test("background jobs: on unless BACKGROUND_JOBS is off", () => {
  assert.equal(backgroundJobsOn({}), true);
  assert.equal(backgroundJobsOn({ BACKGROUND_JOBS: "" }), true);
  assert.equal(backgroundJobsOn({ BACKGROUND_JOBS: "on" }), true);
  assert.equal(backgroundJobsOn({ BACKGROUND_JOBS: "off" }), false);
  assert.equal(backgroundJobsOn({ BACKGROUND_JOBS: " OFF " }), false);
});

test("background jobs: server.js starts the hourly job, IndexNow and the Telegram webhook only when they are on", () => {
  const src = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.match(src, /const jobsOn = backgroundJobsOn\(env\);/);
  assert.match(src, /if \(jobsOn\) telegram\.setup\(\)/);
  assert.match(src, /if \(jobsOn\) indexNow\.scheduleIndexNow\(/);
  assert.match(src, /if \(jobsOn\) \{\n  setTimeout\(hourly, 60_000\)\.unref\(\);\n  setInterval\(hourly, 3_600_000\)\.unref\(\);\n\}/);
  // No other place starts the hourly job or sets the webhook.
  assert.equal(src.match(/setInterval\(/g).length, 1);
  assert.equal(src.match(/telegram\.setup\(\)/g).length, 1);
  assert.equal(src.match(/scheduleIndexNow\(/g).length, 1);
});
