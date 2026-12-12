import { test } from "node:test";
import assert from "node:assert/strict";
import { runStartupSync } from "../src/startup-sync.ts";
import { autoIndex } from "../src/autoindex.ts";

const collision = "Sync could not acquire the file lock; retry when the index is available.";

test("waits for an external writer, then runs its own sync", async () => {
	const events: string[] = [];
	let busy = true;
	const ok = await runStartupSync("project", 1000, undefined, {
		busy: () => busy,
		now: () => 0,
		pause: async () => { events.push("wait"); busy = false; },
		run: async () => { events.push("sync"); return { ok: true, stderr: "" }; },
	});
	assert.equal(ok, true);
	assert.deepEqual(events, ["wait", "sync"]);
});

test("retries a reported lock collision but not an unrelated failure", async () => {
	let attempts = 0;
	const ok = await runStartupSync("project", 1000, undefined, {
		busy: () => false, now: () => 0, pause: async () => {},
		run: async () => ++attempts === 1 ? { ok: false, stderr: collision } : { ok: true, stderr: "" },
	});
	assert.equal(ok, true);
	assert.equal(attempts, 2);
	attempts = 0;
	const failed = await runStartupSync("project", 1000, undefined, {
		busy: () => false, now: () => 0, pause: async () => {},
		run: async () => { attempts++; return { ok: false, stderr: "database error" }; },
	});
	assert.equal(failed, false);
	assert.equal(attempts, 1);
});

test("bounded waiting ends in failure without running a sync", async () => {
	let clock = 0;
	let attempts = 0;
	const ok = await runStartupSync("project", 1000, undefined, {
		busy: () => true, now: () => clock, pause: async (ms) => { clock += ms; },
		run: async () => { attempts++; return { ok: true, stderr: "" }; },
	});
	assert.equal(ok, false);
	assert.equal(attempts, 0);
});

test("repeated lock collisions exhaust the shared timeout", async () => {
	let clock = 0;
	let attempts = 0;
	const ok = await runStartupSync("project", 500, undefined, {
		busy: () => false, now: () => clock, pause: async (ms) => { clock += ms; },
		run: async () => { attempts++; return { ok: false, stderr: collision }; },
	});
	assert.equal(ok, false);
	assert.equal(attempts, 2);
});

test("startup uses the sync runner with and without a coordinator", async () => {
	for (const coordinated of [false, true]) {
		const calls: string[] = [];
		const result = await autoIndex({
			cwd: "project", env: {}, reason: "startup", exists: (p) => p.endsWith(".codegraph"),
			run: async () => { calls.push("ordinary"); return false; },
			runSync: async () => { calls.push("startup"); return true; },
			...(coordinated ? { sync: { request: async (_project: string, attempt: (spawn: () => void) => Promise<{ ran: boolean; ok?: boolean }>) => {
				const value = await attempt(() => {});
				return { status: "ran" as const, ok: value.ok === true };
			} } } : {}),
		});
		assert.deepEqual(result, { action: "sync", ok: true });
		assert.deepEqual(calls, ["startup"]);
	}
});

test("sync runs normally when no watcher or writer is active", async () => {
	const calls: unknown[] = [];
	const onSpawn = () => {};
	const ok = await runStartupSync("project", 1000, onSpawn, {
		busy: () => false, now: () => 0, pause: async () => assert.fail("unexpected wait"),
		run: async (...args) => { calls.push(args); return { ok: true, stderr: "" }; },
	});
	assert.equal(ok, true);
	assert.deepEqual(calls, [["project", 1000, onSpawn]]);
});
