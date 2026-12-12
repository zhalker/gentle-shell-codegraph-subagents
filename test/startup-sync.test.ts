import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runStartupSync } from "../src/startup-sync.ts";
import { autoIndex } from "../src/autoindex.ts";
import { codegraphSpawn } from "../src/paths.ts";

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

// --- The real detailed sync runner (default dependencies) against a fake `codegraph` on PATH. ---

/**
 * Puts a fake `codegraph` in `dir` that runs `dir/fake.js` with node: the `.cmd` shim cmd.exe resolves on Windows, an
 * executable shell script elsewhere (where `codegraphSpawn` runs a bare `codegraph` without a shell).
 */
function installFakeCodegraph(dir: string): void {
	if (process.platform === "win32") {
		writeFileSync(join(dir, "codegraph.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0fake.js" %*\r\n`);
		return;
	}
	const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
	const shim = join(dir, "codegraph");
	writeFileSync(shim, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(dir, "fake.js"))} "$@"\n`);
	chmodSync(shim, 0o755);
}

interface FakeRun { ok: boolean; invocations: string[]; pids: number[]; dir: string; project: string }

/**
 * Runs `runStartupSync` with its default dependencies on a temp project without `.codegraph/codegraph.lock` (so the
 * busy check is false), with a fake `codegraph` first on PATH. `body` is the fake's code after it has appended one
 * line, its pid, to `COUNTER` (`dir/invocations`); `COLLISION` holds the lock diagnostic. `inspect` runs before cleanup.
 */
async function runWithFake(body: string, timeoutMs: number, inspect?: (run: FakeRun) => void): Promise<FakeRun> {
	const dir = mkdtempSync(join(tmpdir(), "pcs-startup-sync-"));
	const project = join(dir, "project");
	mkdirSync(project);
	const counter = join(dir, "invocations");
	writeFileSync(join(dir, "fake.js"), [
		`const COLLISION = ${JSON.stringify(collision)};`,
		`const COUNTER = ${JSON.stringify(counter)};`,
		`require("node:fs").appendFileSync(COUNTER, process.pid + "\\n");`,
		body,
	].join("\n"));
	installFakeCodegraph(dir);
	const oldPath = process.env.PATH ?? "";
	process.env.PATH = `${dir}${delimiter}${oldPath}`;
	try {
		const pids: number[] = [];
		const ok = await runStartupSync(project, timeoutMs, (pid) => { pids.push(pid); });
		const invocations = existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean) : [];
		const run = { ok, invocations, pids, dir, project };
		inspect?.(run);
		return run;
	} finally {
		process.env.PATH = oldPath;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

const assertPids = (pids: number[], count: number) => {
	assert.equal(pids.length, count, `onSpawn calls: ${JSON.stringify(pids)}`);
	for (const pid of pids) assert.ok(Number.isInteger(pid) && pid > 0, `onSpawn pid ${pid} is a positive integer`);
};

test("T3 runner: a reported lock collision on stderr with exit 1 is retried once and the second sync's success is the result", async () => {
	const run = await runWithFake([
		"const seen = require('node:fs').readFileSync(COUNTER, 'utf8').split('\\n').filter(Boolean).length;",
		"if (seen === 1) { process.stderr.write(COLLISION); process.exitCode = 1; }",
	].join("\n"), 20_000);
	assert.equal(run.ok, true);
	assert.equal(run.invocations.length, 2, `invocations: ${JSON.stringify(run.invocations)}`);
	assertPids(run.pids, 2);
});

test("T3 runner: an unrelated failure on stderr with exit 1 is not retried and the result is false", async () => {
	const run = await runWithFake("process.stderr.write('database error'); process.exitCode = 1;", 20_000);
	assert.equal(run.ok, false);
	assert.equal(run.invocations.length, 1, `invocations: ${JSON.stringify(run.invocations)}`);
	assertPids(run.pids, 1);
});

test("T3 runner: a sync still running at the timeout is killed with its process tree, fails and is not retried", async () => {
	const started = Date.now();
	const run = await runWithFake("setTimeout(() => {}, 120000);", 1_500, (result) => {
		assert.equal(result.invocations.length, 1, `invocations: ${JSON.stringify(result.invocations)}`);
		const fakePid = Number(result.invocations[0]);
		assert.ok(fakePid > 0, "the fake wrote its pid");
		assert.throws(() => process.kill(fakePid, 0), `the killed sync (pid ${fakePid}) is gone`);
		for (const pid of result.pids) assert.throws(() => process.kill(pid, 0), `the spawned process (pid ${pid}) is gone`);
	});
	assert.equal(run.ok, false);
	assertPids(run.pids, 1);
	assert.ok(Date.now() - started < 20_000, "did not wait long after killing");
});

// --- Real CodeGraph CLI: the diagnostic the startup sync retries on. ---

const hasCommand = (command: string) => spawnSync(command, ["--version"], { shell: true, stdio: "ignore" }).status === 0;
const REAL = hasCommand("codegraph") && hasCommand("git");

/** Runs the real `codegraph <args> <dir>` the way the extension starts it (src/paths.ts `codegraphSpawn`). */
function realCodegraph(args: string[], dir: string) {
	const run = codegraphSpawn(args, dir);
	const options = { cwd: run.cwd, env: { ...process.env, ...run.env }, encoding: "utf8" as const, windowsHide: true, timeout: 120_000 };
	return run.shell ? spawnSync(run.command, { ...options, shell: true }) : spawnSync(run.command, run.args, options);
}

test("T3 real: the installed CodeGraph still prints the lock-collision diagnostic the startup sync retries on (non-quiet sync against a live-PID lock)", { skip: !REAL }, () => {
	const dir = mkdtempSync(join(tmpdir(), "pcs-startup-real-"));
	const lock = join(dir, ".codegraph", "codegraph.lock");
	try {
		mkdirSync(join(dir, "src"));
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, "src", "a.ts"), "export function lockDriftFn(){return 1}\n");
		const init = realCodegraph(["init", "-y"], dir);
		assert.equal(init.status, 0, `codegraph init -y failed: ${init.stderr}`);
		// The test process itself is alive, so CodeGraph must treat the index as locked by another writer.
		writeFileSync(lock, String(process.pid));
		writeFileSync(join(dir, "src", "a.ts"), "export function lockDriftFn(){return 2}\n");
		const sync = realCodegraph(["sync"], dir);
		assert.ok(sync.stderr.includes(collision),
			`the installed CodeGraph no longer prints "${collision}" on a lock collision, so the startup sync would not retry it; exit ${sync.status}, stderr: ${sync.stderr}`);
	} finally {
		rmSync(lock, { force: true });
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
});
