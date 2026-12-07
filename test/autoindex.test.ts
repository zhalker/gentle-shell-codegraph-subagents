import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { autoIndex, codegraphWritingIndex, planIndexAction, runCodegraph, runRebuildAttempt, runSyncAttempt, SYNC_TIMEOUT_MS } from "../src/autoindex.ts";
import { LOCK_MAX_AGE_MS, isInitLocked, isInitRunning, realInitLock, tryAcquireInitLock, type InitLock } from "../src/initlock.ts";

type Calls = { args: string[]; cwd: string }[];

function fakeRun(calls: Calls, ok = true) {
	return async (args: string[], cwd: string) => {
		calls.push({ args, cwd });
		return ok;
	};
}

function withFiles(...present: string[]) {
	return (path: string) => present.some((name) => path.endsWith(name));
}

const CWD = join("some", "repo");

test("S11: with .codegraph in the directory where Pi starts, a new session runs `codegraph sync` there", async () => {
	const calls: Calls = [];
	const result = await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), run: fakeRun(calls) });
	assert.deepEqual(calls, [{ args: ["sync", "-q"], cwd: CWD }]);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S11: .codegraph present never triggers init, even with .git and package.json", async () => {
	const calls: Calls = [];
	await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph", ".git", "package.json"), run: fakeRun(calls) });
	assert.deepEqual(calls.map((call) => call.args), [["sync", "-q"]]);
});

test("S12: no .codegraph, .git and package.json -> `codegraph init -y`", async () => {
	const calls: Calls = [];
	const result = await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "package.json"), run: fakeRun(calls) });
	assert.deepEqual(calls, [{ args: ["init", "-y"], cwd: CWD }]);
	assert.deepEqual(result, { action: "init", ok: true });
});

test("S12: no .codegraph, .git and composer.json -> `codegraph init -y`", async () => {
	const calls: Calls = [];
	await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "composer.json"), run: fakeRun(calls) });
	assert.deepEqual(calls.map((call) => call.args), [["init", "-y"]]);
});

test("S12: every other project marker next to .git also triggers init", async () => {
	for (const marker of ["pyproject.toml", "go.mod", "Cargo.toml", "Gemfile", "pom.xml", "build.gradle", "build.gradle.kts"]) {
		const calls: Calls = [];
		await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", marker), run: fakeRun(calls) });
		assert.deepEqual(calls.map((call) => call.args), [["init", "-y"]], marker);
		const noGit: Calls = [];
		await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(marker), run: fakeRun(noGit) });
		assert.deepEqual(noGit, [], `${marker} without .git`);
	}
});

test("S12: .git without any project marker does nothing", async () => {
	const calls: Calls = [];
	const result = await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "README.md"), run: fakeRun(calls) });
	assert.deepEqual(calls, []);
	assert.deepEqual(result, { action: "none", ok: true });
});

test("S12: package.json or composer.json without .git does nothing", async () => {
	const calls: Calls = [];
	await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles("package.json", "composer.json"), run: fakeRun(calls) });
	assert.deepEqual(calls, []);
});

test("planIndexAction is a pure decision over the three paths", () => {
	assert.equal(planIndexAction(CWD, withFiles(".codegraph")), "sync");
	assert.equal(planIndexAction(CWD, withFiles(".git", "package.json")), "init");
	assert.equal(planIndexAction(CWD, withFiles()), "none");
});

test("a subagent child never syncs or inits", async () => {
	const calls: Calls = [];
	const result = await autoIndex({ cwd: CWD, env: { GENTLE_PI_AGENTS_CHILD: "1" }, reason: "startup", exists: withFiles(".codegraph"), run: fakeRun(calls) });
	assert.deepEqual(calls, []);
	assert.equal(result.action, "none");
});

test("a /reload does nothing; startup, new, resume and fork do", async () => {
	for (const reason of ["reload"] as const) {
		const calls: Calls = [];
		await autoIndex({ cwd: CWD, env: {}, reason, exists: withFiles(".codegraph"), run: fakeRun(calls) });
		assert.deepEqual(calls, [], reason);
	}
	for (const reason of ["startup", "new", "resume", "fork"] as const) {
		const calls: Calls = [];
		await autoIndex({ cwd: CWD, env: {}, reason, exists: withFiles(".codegraph"), run: fakeRun(calls) });
		assert.equal(calls.length, 1, reason);
	}
});

test("a failing or throwing command is reported as not ok and never rejects", async () => {
	const failed = await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), run: fakeRun([], false) });
	assert.deepEqual(failed, { action: "sync", ok: false });
	const thrown = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		run: async () => { throw new Error("boom"); },
	});
	assert.deepEqual(thrown, { action: "sync", ok: false });
});

test("onStart announces the action before the command runs, and only when one runs", async () => {
	for (const [present, expected] of [[[".codegraph"], "sync"], [[".git", "package.json"], "init"]] as const) {
		const order: string[] = [];
		await autoIndex({
			cwd: CWD, env: {}, reason: "startup", exists: withFiles(...present),
			onStart: (action) => order.push(`start:${action}`),
			run: async () => { order.push("run"); return true; },
		});
		assert.deepEqual(order, [`start:${expected}`, "run"]);
	}
	const silent: string[] = [];
	const skipped = [
		{ present: [".git"], env: {}, reason: "startup" as const },
		{ present: [".codegraph"], env: { GENTLE_PI_AGENTS_CHILD: "1" }, reason: "startup" as const },
		{ present: [".codegraph"], env: {}, reason: "reload" as const },
	];
	for (const { present, env, reason } of skipped) {
		await autoIndex({ cwd: CWD, env, reason, exists: withFiles(...present), onStart: (action) => silent.push(action), run: fakeRun([]) });
	}
	assert.deepEqual(silent, []);
});

test("a throwing onStart does not stop the command", async () => {
	const calls: Calls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		onStart: () => { throw new Error("ui gone"); },
		run: fakeRun(calls),
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S16: an init that fails while CodeGraph's own lock names a live process (another session got there first) is not a failure and nothing else is run", async () => {
	const calls: Calls = [];
	let created = false;
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup",
		exists: (path) => (path.endsWith(".git") || path.endsWith("package.json")) || (created && path.endsWith(".codegraph")),
		codegraphBusy: () => true,
		run: async (args, cwd) => {
			calls.push({ args, cwd });
			if (args[0] === "init") { created = true; return false; }
			return true;
		},
	});
	assert.deepEqual(calls.map((call) => call.args), [["init", "-y"]]);
	assert.deepEqual(result, { action: "init", ok: true, joined: true });
});

test("S18: an init of this session that creates .codegraph and fails is a failure, not a join", async () => {
	const calls: Calls = [];
	let created = false;
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup",
		exists: (path) => (path.endsWith(".git") || path.endsWith("package.json")) || (created && path.endsWith(".codegraph")),
		codegraphBusy: () => false,
		run: async (args, cwd) => {
			calls.push({ args, cwd });
			if (args[0] === "init") { created = true; return false; }
			return true;
		},
	});
	assert.deepEqual(calls.map((call) => call.args), [["init", "-y"]]);
	assert.deepEqual(result, { action: "init", ok: false });
});

test("S18: when another party created .codegraph after planning, this session joins without running or announcing", async () => {
	const log: string[] = [];
	let lookups = 0;
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup",
		// The first lookup is the plan; by the time this session has the lock, the index is there.
		exists: (path) => {
			if (path.endsWith(".codegraph")) { lookups++; return lookups > 1; }
			return path.endsWith(".git") || path.endsWith("package.json");
		},
		lock: fakeLock(log, false),
		onStart: (action) => log.push(`start:${action}`),
		run: async (args) => { log.push(`run:${args[0]}`); return true; },
	});
	assert.deepEqual(log, ["lock:acquire", "lock:release"]);
	assert.deepEqual(result, { action: "init", ok: true, joined: true });
	assert.equal(lookups, 2);
});

test("S18: the join does not depend on having a lock: an index created after planning is left alone too", async () => {
	const calls: Calls = [];
	let lookups = 0;
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup",
		exists: (path) => {
			if (path.endsWith(".codegraph")) { lookups++; return lookups > 1; }
			return path.endsWith(".git") || path.endsWith("package.json");
		},
		run: fakeRun(calls),
	});
	assert.deepEqual(calls, []);
	assert.deepEqual(result, { action: "init", ok: true, joined: true });
});

test("S18: the pid of this session's init is adopted by the lock", async () => {
	const log: string[] = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "package.json"), lock: fakeLock(log, false),
		run: async (args, cwd, timeoutMs, onSpawn) => { log.push(`run:${args[0]}:${timeoutMs}`); onSpawn?.(4242); return true; },
	});
	assert.deepEqual(log, ["lock:acquire", "run:init:600000", "lock:adopt:4242", "lock:release"]);
	assert.deepEqual(result, { action: "init", ok: true });
});

test("S18: a pid that is only the shell around the init is recorded as a proxy, not as the init itself", async () => {
	const log: string[] = [];
	await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "package.json"), lock: fakeLock(log, false),
		run: async (args, cwd, timeoutMs, onSpawn) => { onSpawn?.(4242, { proxy: true }); return true; },
	});
	assert.ok(log.includes("lock:adopt:4242:proxy"), log.join(","));
});

const codegraphDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pcs-cg-"));
	mkdirSync(join(dir, ".codegraph"));
	return dir;
};

test("S18: CodeGraph's own lock names the process writing the index, and counts only a live one", () => {
	const dir = codegraphDir();
	const lock = join(dir, ".codegraph", "codegraph.lock");
	writeFileSync(lock, String(process.pid));
	assert.equal(codegraphWritingIndex(dir), true);
	const dead = spawnSync(process.execPath, ["-e", ""]).pid;
	writeFileSync(lock, String(dead));
	assert.equal(codegraphWritingIndex(dir), false, `dead pid ${dead}`);
	writeFileSync(lock, "not a pid");
	assert.equal(codegraphWritingIndex(dir), false);
	writeFileSync(lock, "");
	assert.equal(codegraphWritingIndex(dir), false);
	rmSync(lock);
	assert.equal(codegraphWritingIndex(dir), false);
	assert.equal(codegraphWritingIndex(join(dir, "nowhere")), false);
});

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

test("S18: a timed-out runCodegraph resolves only once the killed process is gone", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pcs-kill-"));
	const pidFile = join(dir, "fake.pid");
	writeFileSync(join(dir, "fake.js"), `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 120000);\n`);
	installFakeCodegraph(dir);
	const oldPath = process.env.PATH ?? "";
	process.env.PATH = `${dir}${delimiter}${oldPath}`;
	try {
		const started = Date.now();
		let spawned: { pid: number; proxy?: boolean } | undefined;
		assert.equal(await runCodegraph(["init", "-y"], dir, 500, (pid, options) => { spawned = { pid, proxy: options?.proxy }; }), false);
		assert.ok(spawned !== undefined && spawned.pid > 0, "the pid of the spawned command is reported");
		// On Windows `codegraph` runs through the npm shell shim, so that pid is the shell, not the init.
		assert.equal(spawned?.proxy, process.platform === "win32", JSON.stringify(spawned));
		assert.ok(Date.now() - started < 20_000, "did not wait long after killing");
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.ok(pid > 0, "the fake wrote its pid");
		assert.throws(() => process.kill(pid, 0), `the killed init (pid ${pid}) is gone`);
	} finally {
		process.env.PATH = oldPath;
	}
});

/**
 * Runs a fake `codegraph` that exits 0 after `runForMs`, under `runCodegraph` with `timeoutMs`, and returns the
 * outcome plus any TimeoutOverflowWarning Node emitted meanwhile (a delay above 2^31-1 ms fires after 1 ms).
 */
async function runFakeWithTimeout(timeoutMs: number, runForMs: number): Promise<{ ok: boolean; overflow: string[] }> {
	const dir = mkdtempSync(join(tmpdir(), "pcs-long-timeout-"));
	writeFileSync(join(dir, "fake.js"), `setTimeout(() => process.exit(0), ${runForMs});\n`);
	installFakeCodegraph(dir);
	const oldPath = process.env.PATH ?? "";
	process.env.PATH = `${dir}${delimiter}${oldPath}`;
	const overflow: string[] = [];
	const onWarning = (warning: Error) => { if (warning.name === "TimeoutOverflowWarning") overflow.push(warning.message); };
	process.on("warning", onWarning);
	try {
		const ok = await runCodegraph(["init", "-y"], dir, timeoutMs);
		// Warnings are emitted on the next tick: let them arrive before the listener goes.
		await new Promise((resolve) => setImmediate(resolve));
		return { ok, overflow };
	} finally {
		process.off("warning", onWarning);
		process.env.PATH = oldPath;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("T2: a configured init timeout of 35792 minutes, above Node's single-timer limit, does not kill the init after 1 ms", async () => {
	const result = await runFakeWithTimeout(35_792 * 60_000, 1_500);
	assert.deepEqual(result, { ok: true, overflow: [] });
});

test("T2: accepted timeouts at and far beyond Node's single-timer limit (35791 minutes and up) let a finishing init succeed", async () => {
	for (const minutes of [35_791, 100_000, 525_600]) {
		const result = await runFakeWithTimeout(minutes * 60_000, 300);
		assert.deepEqual(result, { ok: true, overflow: [] }, `timeoutMinutes=${minutes}`);
	}
});

/** Node's longest single timer delay; the mocked clock moves in steps no longer than this, like real time does. */
const MAX_TIMER_MS = 2_147_483_647;

test("T2: a long configured timeout expires exactly at its deadline, not before (35791, 35792 and 525600 minutes, mocked clock)", { timeout: 60_000 }, async () => {
	// The chain is exercised with a long but reasonable timeout (15 steps for 525600 minutes); the validation
	// maximum (150119987578 minutes, over four million steps) is pinned by the config tests instead.
	for (const minutes of [35_791, 35_792, 525_600]) {
		const timeoutMs = minutes * 60_000;
		const dir = mkdtempSync(join(tmpdir(), "pcs-deadline-"));
		writeFileSync(join(dir, "fake.js"), "setTimeout(() => {}, 120000);\n");
		installFakeCodegraph(dir);
		const oldPath = process.env.PATH ?? "";
		process.env.PATH = `${dir}${delimiter}${oldPath}`;
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			let outcome: boolean | undefined;
			const run = runCodegraph(["init", "-y"], dir, timeoutMs).then((ok) => { outcome = ok; return ok; });
			for (let left = timeoutMs - 1; left > 0; left -= Math.min(left, MAX_TIMER_MS)) mock.timers.tick(Math.min(left, MAX_TIMER_MS));
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(outcome, undefined, `timeoutMinutes=${minutes}: still running 1 ms before the deadline`);
			mock.timers.tick(1);
			assert.equal(await run, false, `timeoutMinutes=${minutes}: killed at the deadline`);
		} finally {
			mock.timers.reset();
			process.env.PATH = oldPath;
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("S16: a failed init without .codegraph is still a failure and nothing else is run", async () => {
	const calls: Calls = [];
	const result = await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "package.json"), run: fakeRun(calls, false) });
	assert.deepEqual(calls.map((call) => call.args), [["init", "-y"]]);
	assert.deepEqual(result, { action: "init", ok: false });
});

function fakeLock(log: string[], held: boolean) {
	return {
		acquire: () => {
			log.push("lock:acquire");
			return held
				? ({ status: "busy" } as const)
				: ({ status: "acquired", adopt: (pid: number, options?: { proxy?: boolean }) => log.push(`lock:adopt:${pid}${options?.proxy ? ":proxy" : ""}`), release: () => log.push("lock:release") } as const);
		},
		isHeld: () => { log.push("lock:isHeld"); return held; },
	};
}

test("S17: the init runs holding the lock, taken before anything is announced and released afterwards, whatever the outcome", async () => {
	for (const outcome of ["ok", "fail", "throw"] as const) {
		const log: string[] = [];
		const result = await autoIndex({
			cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "package.json"), lock: fakeLock(log, false),
			onStart: (action) => log.push(`start:${action}`),
			run: async (args) => { log.push(`run:${args[0]}`); if (outcome === "throw") throw new Error("boom"); return outcome === "ok"; },
		});
		assert.deepEqual(log, ["lock:acquire", "start:init", "run:init", "lock:release"], outcome);
		assert.equal(result.action, "init", outcome);
		assert.equal(result.ok, outcome === "ok", outcome);
	}
});

test("S17: a session that finds the init lock held does nothing: no init, no announcement", async () => {
	const log: string[] = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "package.json"), lock: fakeLock(log, true),
		onStart: (action) => log.push(`start:${action}`),
		run: async (args) => { log.push(`run:${args[0]}`); return true; },
	});
	assert.deepEqual(log, ["lock:acquire"]);
	assert.deepEqual(result, { action: "init", ok: true, joined: true });
});

test("S17: while another session holds the init lock, an existing .codegraph is not synced either", async () => {
	const log: string[] = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), lock: fakeLock(log, true),
		onStart: (action) => log.push(`start:${action}`),
		run: async (args) => { log.push(`run:${args[0]}`); return true; },
	});
	assert.deepEqual(log, ["lock:isHeld"]);
	assert.deepEqual(result, { action: "sync", ok: true, joined: true });
});

test("S17: with no init lock held an existing index is synced as always", async () => {
	const log: string[] = [];
	const result = await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), lock: fakeLock(log, false), run: async (args) => { log.push(`run:${args[0]}`); return true; } });
	assert.deepEqual(log, ["lock:isHeld", "run:sync"]);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S17: subagent children and /reload never even look at the lock, unless the child runs in an unindexed worktree", async (t) => {
	// The parent's own project: the parent did the work, the child skips everything.
	for (const options of [{ env: { GENTLE_PI_AGENTS_CHILD: "1" }, reason: "startup" as const }, { env: {}, reason: "reload" as const }]) {
		const log: string[] = [];
		await autoIndex({ cwd: CWD, ...options, exists: withFiles(".git", "package.json"), lock: fakeLock(log, false), run: async () => true });
		assert.deepEqual(log, [], JSON.stringify(options));
	}
	// An unindexed linked worktree is the one place a child does the background work of a fresh session.
	const base = mkdtempSync(join(tmpdir(), "child-s17-"));
	const repo = join(base, "repo");
	const worktree = join(base, "wt");
	mkdirSync(repo);
	spawnSync("git", ["init"], { cwd: repo });
	writeFileSync(join(repo, "file.txt"), "x\n");
	spawnSync("git", ["add", "file.txt"], { cwd: repo });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"], { cwd: repo });
	spawnSync("git", ["worktree", "add", worktree, "-b", "s17-branch"], { cwd: repo });
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const log: string[] = [];
	const result = await autoIndex({
		cwd: worktree, env: { GENTLE_PI_AGENTS_CHILD: "1" }, reason: "startup", exists: existsSync,
		lock: fakeLock(log, false), copySeed: (from, to) => { writeFileSync(to, "seed"); return true; }, run: async () => true,
	});
	assert.deepEqual(result, { action: "seed", ok: true }, "the child seeds its worktree's own index");
	// The seed checks the source checkout's busy state twice: the seed path's own gate, and seedWorktreeIndex's
	// recheck right before the copy. Both must see a quiet source before any write happens.
	assert.deepEqual(log, ["lock:acquire", "lock:isHeld", "lock:isHeld", "lock:release"], JSON.stringify(log));
});

// --- Coordination with the other sessions of this user: startup and compaction syncs never run at the same time. ---

/** A coordinator that runs the attempt here and now, like a session that found the lease free. */
const runsHere = (log?: string[]) => ({
	request: async (project: string, attempt: (onSpawn: (pid: number, options?: { proxy?: boolean }) => void) => Promise<{ ran: boolean; ok?: boolean }>) => {
		if (log !== undefined) log.push(`coordinate:${project}`);
		const result = await attempt(() => {});
		return result.ran ? { status: "ran" as const, ok: result.ok === true } : { status: "queued" as const };
	},
});

test("S2: a startup sync goes through the coordinator, which runs the quiet command once", async () => {
	const calls: Calls = [];
	const seen: string[] = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		sync: runsHere(seen),
		run: fakeRun(calls),
	});
	assert.deepEqual(seen, [`coordinate:${CWD}`]);
	assert.deepEqual(calls, [{ args: ["sync", "-q"], cwd: CWD }]);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S2: while another session syncs, this one leaves the run to it and says so", async () => {
	const calls: Calls = [];
	const announced: string[] = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		onStart: (action) => announced.push(action),
		sync: { request: async () => ({ status: "coalesced" as const }) },
		run: fakeRun(calls),
	});
	assert.deepEqual(calls, [], "this session ran nothing: the other session syncs");
	assert.deepEqual(announced, ["sync"]);
	assert.deepEqual(result, { action: "sync", ok: true, coalesced: true });
});

test("S2: a coalesced startup sync still reports the failure the runner hit", async () => {
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		// The coordinator ran the sync in this process and it failed.
		sync: runsHere(),
		run: fakeRun([], false),
	});
	assert.deepEqual(result, { action: "sync", ok: false });
});

test("S2: a startup sync that is still waiting for the index is reported as queued, not as a failure", async () => {
	const calls: Calls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		sync: { request: async () => ({ status: "queued" as const }) },
		run: fakeRun(calls),
	});
	assert.deepEqual(calls, []);
	assert.deepEqual(result, { action: "sync", ok: true, queued: true });
});

test("S2: unusable sync coordination starts no sync and is reported as such (fail closed)", async () => {
	const calls: Calls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		sync: { request: async () => ({ status: "unavailable" as const }) },
		run: fakeRun(calls),
	});
	assert.deepEqual(calls, []);
	assert.deepEqual(result, { action: "sync", ok: false, unavailable: true });
});

test("S2: a startup sync during another session's sync is coalesced, not skipped as if an init ran", async () => {
	const log: string[] = [];
	const calls: Calls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		lock: { ...fakeLock(log, true), isInitRunning: () => false },
		sync: { request: async () => { log.push("coordinate"); return { status: "coalesced" as const }; } },
		run: fakeRun(calls),
	});
	assert.deepEqual(log, ["lock:isHeld", "coordinate"], "the index is locked by a sync, so this request is coalesced");
	assert.deepEqual(result, { action: "sync", ok: true, coalesced: true });
});

test("S17: with an init running, startup does not even ask for a coordinated sync", async () => {
	const calls: Calls = [];
	let asked = false;
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		lock: { ...fakeLock([], true), isInitRunning: () => true },
		sync: { request: async () => { asked = true; return { status: "coalesced" as const }; } },
		run: fakeRun(calls),
	});
	assert.equal(asked, false);
	assert.deepEqual(calls, []);
	assert.deepEqual(result, { action: "sync", ok: true, joined: true });
});

test("A5: a coordinated startup sync holds the index lock as a sync while it runs", async () => {
	const log: string[] = [];
	const lock = {
		acquire: (_project: string, options?: { kind?: string }) => {
			log.push(`lock:acquire:${options?.kind}`);
			return {
				status: "acquired" as const,
				adopt: (pid: number) => log.push(`lock:adopt:${pid}`),
				release: () => log.push("lock:release"),
			};
		},
		isHeld: () => false,
		isInitRunning: () => false,
	};
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), lock,
		sync: runsHere(),
		run: async (args, cwd, timeoutMs, onSpawn) => { log.push(`run:${args[0]}`); onSpawn?.(4242); return true; },
	});
	assert.deepEqual(log, ["lock:acquire:sync", "run:sync", "lock:adopt:4242", "lock:release"]);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S1: an init never goes through the sync coordinator", async () => {
	const calls: Calls = [];
	let asked = false;
	await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".git", "package.json"),
		sync: { request: async () => { asked = true; return { status: "coalesced" as const }; } },
		run: fakeRun(calls),
	});
	assert.equal(asked, false);
	assert.deepEqual(calls.map((call) => call.args), [["init", "-y"]]);
});

// --- The stale-engine warning (S1/S7): a sync turns into a coordinated rebuild, not a second sync. ---

test("S7: a stale-engine warning turns a startup sync into a full rebuild instead of a sync", async () => {
	const calls: Calls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		staleEngine: async () => true,
		run: fakeRun(calls),
	});
	assert.deepEqual(calls, [{ args: ["index", "-q"], cwd: CWD }]);
	assert.deepEqual(result, { action: "reindex", ok: true });
});

test("S7: a startup sync whose engine is current stays a plain sync (unchanged)", async () => {
	const calls: Calls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		staleEngine: async () => false,
		run: fakeRun(calls),
	});
	assert.deepEqual(calls, [{ args: ["sync", "-q"], cwd: CWD }]);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S7: the rebuild-on-warning behavior is on by default and can be turned off", async () => {
	const calls: Calls = [];
	await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		rebuildOnOutdatedEngine: false,
		staleEngine: async () => true,
		run: fakeRun(calls),
	});
	assert.deepEqual(calls.map((call) => call.args), [["sync", "-q"]], "disabled: the stale warning leaves the sync as it is");
});

test("S7: a throwing stale-engine probe is treated as not stale and never fails the sync", async () => {
	const calls: Calls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		staleEngine: async () => { throw new Error("boom"); },
		run: fakeRun(calls),
	});
	assert.deepEqual(calls.map((call) => call.args), [["sync", "-q"]]);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S7: no stale-engine probe at all leaves the sync unchanged", async () => {
	const calls: Calls = [];
	const result = await autoIndex({ cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), run: fakeRun(calls) });
	assert.deepEqual(calls.map((call) => call.args), [["sync", "-q"]]);
	assert.deepEqual(result, { action: "sync", ok: true });
});

test("S7: a stale-engine rebuild announces `reindex` before the command, like the version-marker rebuild", async () => {
	const log: string[] = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		onStart: (action) => log.push(`start:${action}`),
		staleEngine: async () => true,
		run: async (args) => { log.push(`run:${args[0]}`); return true; },
	});
	assert.deepEqual(log, ["start:reindex", "run:index"]);
	assert.deepEqual(result, { action: "reindex", ok: true });
});

test("S7: a stale-engine rebuild takes the init lock, runs `codegraph index` and releases it", async () => {
	const log: string[] = [];
	const lock = {
		acquire: (_project: string, options?: { kind?: string }) => {
			log.push(`acquire:${options?.kind ?? "init"}`);
			return { status: "acquired" as const, adopt: (pid: number) => log.push(`adopt:${pid}`), release: () => log.push("release") };
		},
		isHeld: () => { log.push("lock:isHeld"); return false; },
	};
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), lock,
		staleEngine: async () => true,
		run: async (args) => { log.push(`run:${args.join(" ")}`); return true; },
	});
	assert.deepEqual(log, ["lock:isHeld", "acquire:init", "run:index -q", "release"]);
	assert.deepEqual(result, { action: "reindex", ok: true });
});

test("S7: an init holding the index is joined, not rebuilt over, even when the index is stale", async () => {
	const log: string[] = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"),
		lock: fakeLock(log, true),
		staleEngine: async () => true,
		run: fakeRun([]),
	});
	assert.deepEqual(log, ["lock:isHeld"], "an init holding the lock is joined before the stale probe");
	assert.deepEqual(result, { action: "sync", ok: true, joined: true });
});

// --- S8: a configured initialization timeout longer than the default keeps one index writer at a time. ---

const LONG_TIMEOUT_MS = 30 * 60_000;
/** Scratch folders of the S8 tests, removed once the file is done. */
const s8Scratch: string[] = [];
after(() => { for (const path of s8Scratch) rmSync(path, { recursive: true, force: true }); });

/** The package's real lock in a scratch folder, read with a clock the test moves: every session of one machine. */
function clockedLock(): { lock: InitLock; dir: string; project: string; advance(ms: number): void } {
	const dir = mkdtempSync(join(tmpdir(), "pcs-clock-locks-"));
	const project = mkdtempSync(join(tmpdir(), "pcs-clock-project-"));
	s8Scratch.push(dir, project);
	let now = Date.now();
	const options = { dir, now: () => now };
	return {
		dir,
		project,
		advance: (ms) => { now += ms; },
		lock: {
			acquire: (p, o) => tryAcquireInitLock(p, options, o?.kind, o?.timeoutMs),
			isHeld: (p) => isInitLocked(p, options),
			isInitRunning: (p) => isInitRunning(p, options),
		},
	};
}

test("S8: an init with a longer configured timeout still excludes a second session's init after the default lock limit", async () => {
	const { lock, project, advance } = clockedLock();
	const exists = (path: string) => path.endsWith(".git") || path.endsWith("package.json");
	const second: string[] = [];
	let late: Awaited<ReturnType<typeof autoIndex>> | undefined;
	const first = await autoIndex({
		cwd: project, env: {}, reason: "startup", exists, lock, timeoutMs: LONG_TIMEOUT_MS,
		run: async (args, _cwd, timeoutMs, onSpawn) => {
			assert.deepEqual([args[0], timeoutMs], ["init", LONG_TIMEOUT_MS]);
			onSpawn?.(process.pid);
			// Twelve minutes into a 30-minute init, another session starts in the same project.
			advance(LOCK_MAX_AGE_MS + 60_000);
			late = await autoIndex({ cwd: project, env: {}, reason: "startup", exists, lock, run: async (a) => { second.push(a[0]); return true; } });
			return true;
		},
	});
	assert.deepEqual(first, { action: "init", ok: true });
	assert.deepEqual(second, [], "no second writer started while the first init runs");
	assert.deepEqual(late, { action: "init", ok: true, joined: true });
	assert.equal(lock.isHeld(project), false, "the first session released the lock");
});

test("S8: a rebuild with a longer configured timeout still excludes another rebuild and a sync after the default lock limit", async () => {
	const { lock, project, advance } = clockedLock();
	const exists = (path: string) => path.endsWith(".codegraph");
	const others: string[] = [];
	const late: unknown[] = [];
	const first = await autoIndex({
		cwd: project, env: {}, reason: "startup", exists, lock, timeoutMs: LONG_TIMEOUT_MS,
		engineVersion: "2.0.0", readIndexVersion: () => "1.0.0",
		run: async (args, _cwd, timeoutMs, onSpawn) => {
			assert.deepEqual([args[0], timeoutMs], ["index", LONG_TIMEOUT_MS]);
			onSpawn?.(process.pid);
			advance(LOCK_MAX_AGE_MS + 60_000);
			const run = async (a: string[]) => { others.push(a[0]); return true; };
			// A startup reindex of another session, a compaction rebuild and a compaction sync all find the writer.
			late.push(await autoIndex({ cwd: project, env: {}, reason: "startup", exists, lock, engineVersion: "2.0.0", readIndexVersion: () => "1.0.0", run }));
			late.push(await runRebuildAttempt({ cwd: project, lock, run }, () => {}));
			late.push(await runSyncAttempt({ cwd: project, lock, run }, () => {}));
			return true;
		},
	});
	assert.deepEqual(first, { action: "reindex", ok: true });
	assert.deepEqual(others, [], "no second writer started while the first rebuild runs");
	assert.deepEqual(late, [{ action: "reindex", ok: true, joined: true }, { ran: false }, { ran: false }]);
	assert.equal(lock.isHeld(project), false);
});

test("S8: a session whose init process is gone leaves a longer-timeout lock that the next session recovers at once", async () => {
	const { lock, dir, project, advance } = clockedLock();
	const exists = (path: string) => path.endsWith(".git") || path.endsWith("package.json");
	// A session took the lock for a 30-minute init in another process that died: neither pid lives any more.
	const dead = spawnSync(process.execPath, ["-e", ""]).pid;
	const orphan = lock.acquire(project, { timeoutMs: LONG_TIMEOUT_MS });
	assert.equal(orphan.status, "acquired");
	const lockDir = join(dir, readdirSync(dir).filter((entry) => entry.startsWith("pcs-init-"))[0]);
	const record = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8"));
	writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ ...record, pid: dead, initPid: dead }));
	advance(60_000);
	const calls: string[] = [];
	const result = await autoIndex({ cwd: project, env: {}, reason: "startup", exists, lock, timeoutMs: LONG_TIMEOUT_MS, run: async (a) => { calls.push(a[0]); return true; } });
	assert.deepEqual(calls, ["init"], "the dead owner's lock was recovered");
	assert.deepEqual(result, { action: "init", ok: true });
});

// --- S6/S3: at session start the configured timeout bounds the stale-engine rebuild, never a plain sync. ---

type TimedCalls = { args: string[]; timeoutMs: number }[];

function timedRun(calls: TimedCalls) {
	return async (args: string[], _cwd: string, timeoutMs: number) => {
		calls.push({ args, timeoutMs });
		return true;
	};
}

test("S6: a configured initialization timeout bounds the startup rebuild a stale-engine warning triggers", async () => {
	const calls: TimedCalls = [];
	const result = await autoIndex({
		cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), timeoutMs: 180_000,
		staleEngine: async () => true,
		run: timedRun(calls),
	});
	assert.deepEqual(calls, [{ args: ["index", "-q"], timeoutMs: 180_000 }]);
	assert.deepEqual(result, { action: "reindex", ok: true });
});

test("S3: a configured initialization timeout leaves a startup plain sync on the sync timeout, coordinated or not", async () => {
	for (const sync of [undefined, runsHere()]) {
		const calls: TimedCalls = [];
		const result = await autoIndex({
			cwd: CWD, env: {}, reason: "startup", exists: withFiles(".codegraph"), timeoutMs: 180_000, sync,
			staleEngine: async () => false,
			run: timedRun(calls),
		});
		const label = sync === undefined ? "uncoordinated" : "coordinated";
		assert.deepEqual(calls, [{ args: ["sync", "-q"], timeoutMs: SYNC_TIMEOUT_MS }], label);
		assert.deepEqual(result, { action: "sync", ok: true }, label);
	}
});

// --- Real CodeGraph CLI: the promises, observed on disk and through the CLI. ---

const hasCommand = (command: string) => spawnSync(command, ["--version"], { shell: true, stdio: "ignore" }).status === 0;
const REAL = hasCommand("codegraph") && hasCommand("git");

function project(files: Record<string, string>, git: boolean): string {
	const dir = mkdtempSync(join(tmpdir(), "pcs-auto-"));
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), text);
	}
	if (git) spawnSync("git", ["init", "-q"], { cwd: dir });
	return dir;
}

// Without a lock this helper models a session that does no coordination at all; a test that claims to observe two
// sessions racing must pass `lock: realInitLock`, as the extension does (extensions/index.ts wires realInitLock).
const real = (cwd: string, reason: "startup" | "new" = "startup", lock?: InitLock) =>
	autoIndex({ cwd, env: {}, reason, exists: existsSync, run: runCodegraph, ...(lock !== undefined ? { lock } : {}) });

test("S12 real: git + package.json and no index -> init builds .codegraph with a database", { skip: !REAL }, async () => {
	const dir = project({ "package.json": "{}", "src/a.ts": "export function realInitFn(){return 1}\n" }, true);
	const result = await real(dir);
	assert.deepEqual(result, { action: "init", ok: true });
	assert.ok(existsSync(join(dir, ".codegraph", "codegraph.db")));
});

test("S12 real: git + composer.json and no index -> init builds .codegraph", { skip: !REAL }, async () => {
	const dir = project({ "composer.json": "{}", "src/a.php": "<?php function realPhpFn(){ return 1; }\n" }, true);
	assert.deepEqual(await real(dir), { action: "init", ok: true });
	assert.ok(existsSync(join(dir, ".codegraph", "codegraph.db")));
});

test("S12 real: no .git -> nothing is created", { skip: !REAL }, async () => {
	const dir = project({ "package.json": "{}", "src/a.ts": "export const a = 1\n" }, false);
	assert.deepEqual(await real(dir), { action: "none", ok: true });
	assert.equal(existsSync(join(dir, ".codegraph")), false);
});

test("S12 real: .git but no composer.json/package.json -> nothing is created", { skip: !REAL }, async () => {
	const dir = project({ "src/a.ts": "export const a = 1\n" }, true);
	assert.deepEqual(await real(dir), { action: "none", ok: true });
	assert.equal(existsSync(join(dir, ".codegraph")), false);
});

test("S11 real: a file added while no watcher ran is in the index after a new session's sync", { skip: !REAL }, async () => {
	const dir = project({ "package.json": "{}", "src/a.ts": "export function firstFn(){return 1}\n" }, true);
	await real(dir);
	const before = spawnSync("codegraph", ["status"], { cwd: dir, shell: true, encoding: "utf8" }).stdout;
	assert.match(before, /up to date/i);
	writeFileSync(join(dir, "src", "b.ts"), "export function addedLaterFn(){return 2}\n");
	const stale = spawnSync("codegraph", ["status"], { cwd: dir, shell: true, encoding: "utf8" }).stdout;
	assert.match(stale, /Added:\s+1/);
	assert.deepEqual(await real(dir, "new"), { action: "sync", ok: true });
	const after = spawnSync("codegraph", ["status"], { cwd: dir, shell: true, encoding: "utf8" }).stdout;
	assert.match(after, /up to date/i);
	const found = spawnSync("codegraph", ["explore", "addedLaterFn"], { cwd: dir, shell: true, encoding: "utf8" }).stdout;
	assert.match(found, /addedLaterFn/);
});

test("S11 real: sync handles removed and modified files too", { skip: !REAL }, async () => {
	const dir = project({ "package.json": "{}", "src/a.ts": "export function keepFn(){return 1}\n", "src/gone.ts": "export function goneFn(){return 1}\n" }, true);
	await real(dir);
	writeFileSync(join(dir, "src", "a.ts"), "export function keepFn(){return 2}\nexport function changedFn(){return 3}\n");
	const { rmSync } = await import("node:fs");
	rmSync(join(dir, "src", "gone.ts"));
	assert.deepEqual(await real(dir), { action: "sync", ok: true });
	const status = spawnSync("codegraph", ["status"], { cwd: dir, shell: true, encoding: "utf8" }).stdout;
	assert.match(status, /up to date/i);
	assert.match(spawnSync("codegraph", ["explore", "changedFn"], { cwd: dir, shell: true, encoding: "utf8" }).stdout, /changedFn/);
});

test("S11 real: an existing index is synced, not re-initialised (the database file is kept)", { skip: !REAL }, async () => {
	const dir = project({ "package.json": "{}", "src/a.ts": "export function oneFn(){return 1}\n" }, true);
	await real(dir);
	const marker = join(dir, ".codegraph", "keep-me.txt");
	writeFileSync(marker, "x");
	assert.equal((await real(dir)).action, "sync");
	assert.ok(existsSync(marker));
});

test("S16 real: two sessions starting an init at the same moment both end well and the index is complete", { skip: !REAL }, async () => {
	for (let round = 0; round < 3; round++) {
		const files: Record<string, string> = { "package.json": "{}" };
		for (let i = 0; i < 40; i++) files[`src/f${i}.ts`] = `export function raceFn${i}(){return ${i}}
`;
		const dir = project(files, true);
		// The package lock is what makes this deterministic: the atomic acquisition lets one session run the init while
		// the other joins it. Without it both sessions spawn `codegraph init` on a project that has no index yet, the
		// loser's CLI can fail, and the join probe below can sample between its exit and the winner's lock file.
		const results = await Promise.all([real(dir, "startup", realInitLock), real(dir, "startup", realInitLock)]);
		assert.deepEqual(results.map((result) => result.ok), [true, true], `round ${round}: ${JSON.stringify(results)}`);
		assert.ok(existsSync(join(dir, ".codegraph", "codegraph.db")));
		const status = spawnSync("codegraph", ["status"], { cwd: dir, shell: true, encoding: "utf8" }).stdout;
		assert.match(status, /up to date/i, `round ${round}`);
		assert.match(status, /Files:\s+40/, `round ${round}`);
	}
});

test("S17 real: two sessions starting an init at the very same instant: one creates the index, the other leaves it alone, nothing hangs", { skip: !REAL, timeout: 240_000 }, async () => {
	for (let round = 0; round < 5; round++) {
		const files: Record<string, string> = { "package.json": "{}" };
		for (let i = 0; i < 200; i++) files[`src/f${i}.ts`] = `export function sameFn${i}(){return ${i}}
`;
		const dir = project(files, true);
		const session = () => autoIndex({ cwd: dir, env: {}, reason: "startup", exists: existsSync, run: runCodegraph, lock: realInitLock });
		const results = await Promise.all([session(), session()]);
		assert.deepEqual(results.map((result) => result.ok), [true, true], `round ${round}: ${JSON.stringify(results)}`);
		assert.equal(results.filter((result) => result.joined).length, 1, `round ${round}: exactly one session joined: ${JSON.stringify(results)}`);
		const status = spawnSync("codegraph", ["status"], { cwd: dir, shell: true, encoding: "utf8" }).stdout;
		assert.match(status, /Files:\s+200/, `round ${round}`);
		assert.match(status, /up to date/i, `round ${round}`);
	}
});
