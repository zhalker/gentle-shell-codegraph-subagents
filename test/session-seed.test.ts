import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedSessionWorktrees } from "../src/session-seed.ts";
import { SYNC_TIMEOUT_MS } from "../src/autoindex.ts";
import { codegraphWritingIndex, type InitLock } from "../src/initlock.ts";
import { DEFAULT_CONFIG, type ResolvedConfig } from "../src/config.ts";

const git = (cwd: string, args: string[]): void => {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
};

function repoWithWorktrees(count: number): { repo: string; worktrees: string[]; base: string } {
	const base = mkdtempSync(join(tmpdir(), "session-seed-"));
	const repo = join(base, "repo");
	mkdirSync(repo);
	git(repo, ["init"]);
	writeFileSync(join(repo, "file.txt"), "x\n");
	git(repo, ["add", "file.txt"]);
	git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
	const worktrees: string[] = [];
	for (let i = 0; i < count; i++) {
		const wt = join(base, `wt${i}`);
		git(repo, ["worktree", "add", wt, "-b", `branch${i}`]);
		worktrees.push(wt);
	}
	return { repo, worktrees, base };
}

test("a session in the main repo seeds only its unindexed sibling worktrees, in background terms", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(2);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	// First worktree already indexed: it must be left alone. Second is fresh: seeded.
	mkdirSync(join(worktrees[0]!, ".codegraph"));
	const seeded: string[] = [];
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (from, to) => { seeded.push(to); writeFileSync(to, "seed"); return true; },
	});
	assert.deepEqual(result.seeded, [join(worktrees[1]!, ".codegraph", "codegraph.db")], "only the fresh worktree is seeded");
	assert.equal(existsSync(join(worktrees[1]!, ".codegraph", "codegraph.db")), true);
	assert.equal(existsSync(join(worktrees[1]!, ".codegraph", "codegraph.db.seeding")), false, "no staging leftovers");
});

test("a session whose repo has no index seeds nothing", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const result = await seedSessionWorktrees({ cwd: repo, exists: existsSync, sourceBusy: () => false, copy: () => { throw new Error("must not copy"); } });
	assert.deepEqual(result.seeded, []);
});

test("an unwritable or busy main index aborts every seed attempt without touching worktrees", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const result = await seedSessionWorktrees({ cwd: repo, exists: existsSync, sourceBusy: () => true, copy: () => { throw new Error("must not copy"); } });
	assert.deepEqual(result.seeded, []);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a copy failure in one worktree does not stop the others and leaves nothing half-built", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(2);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	let attempts = 0;
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (_from, to) => {
			attempts++;
			if (attempts === 1) return false; // first worktree fails
			writeFileSync(to, "seed");
			return true;
		},
	});
	assert.equal(result.seeded.length, 1, "the second worktree was still seeded");
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false, "the failed one left nothing");
});

test("a directory that is not a git repo seeds nothing and never throws", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "session-seed-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = await seedSessionWorktrees({ cwd: dir, exists: existsSync, sourceBusy: () => false, copy: () => true });
	assert.deepEqual(result.seeded, []);
});

test("a copied seed is only counted as seeded once its sync succeeded", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const runs: { args: string[]; cwd: string; timeoutMs: number }[] = [];
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (from, to) => { writeFileSync(to, "seed"); return true; },
		run: (args, cwd, timeoutMs) => { runs.push({ args, cwd, timeoutMs }); return Promise.resolve(true); },
	});
	assert.deepEqual(result.seeded, [join(worktrees[0]!, ".codegraph", "codegraph.db")], "copy plus sync counts as seeded");
	assert.deepEqual(result.skipped, []);
	assert.deepEqual(runs, [{ args: ["sync", "-q"], cwd: worktrees[0]!.replaceAll("\\", "/"), timeoutMs: SYNC_TIMEOUT_MS }], "one sync in the worktree, with the package's sync timeout");
});

test("a seed whose sync failed is not seeded, says why and removes the copied index", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (from, to) => { writeFileSync(to, "seed"); return true; },
		run: () => Promise.resolve(false),
	});
	assert.deepEqual(result.seeded, [], "the copied db still holds the main checkout's data, so it is not seeded");
	assert.deepEqual(result.skipped, [{ worktree: worktrees[0]!.replaceAll("\\", "/"), reason: "the seed sync failed" }]);
	// The half-built index is gone, so a later child initializes the worktree fresh instead of answering from the
	// main checkout's data.
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false, "the copied index was removed after the failed sync");
});

/** A lock double that records what the seeding does with it; `busy` stands for another session's writer. */
function fakeLock(log: string[], busy = false): InitLock {
	return {
		acquire: (project) => {
			log.push(`acquire:${project}`);
			if (busy) return { status: "busy" };
			return {
				status: "acquired",
				adopt: (pid, options) => { log.push(`adopt:${pid}${options?.proxy === true ? ":proxy" : ""}`); },
				release: () => { log.push(`release:${project}`); },
			};
		},
		isHeld: () => false,
		isInitRunning: () => false,
	};
}

test("a worktree another session is writing is skipped under the coordination and nothing runs there", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const log: string[] = [];
	const copies: string[] = [];
	const runs: string[] = [];
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (_from, to) => { copies.push(to); writeFileSync(to, "seed"); return true; },
		run: (args) => { runs.push(args.join(" ")); return Promise.resolve(true); },
		lock: fakeLock(log, true),
	});
	const wt = worktrees[0]!.replaceAll("\\", "/");
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, [{ worktree: wt, reason: "another session is writing this worktree's index" }]);
	assert.deepEqual(log, [`acquire:${wt}`], "a busy lock is never adopted or released");
	assert.deepEqual(copies, [], "nothing is copied while another session writes the worktree");
	assert.deepEqual(runs, [], "no sync is started while another session writes the worktree");
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a seeded worktree holds the package's index lock, adopts the spawned pid and releases the lock", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const log: string[] = [];
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (_from, to) => { log.push("copy"); writeFileSync(to, "seed"); return true; },
		run: (args, cwd, timeoutMs, onSpawn) => {
			log.push(`run:${args.join(" ")}:${cwd}:${timeoutMs}`);
			onSpawn?.(4242, { proxy: true });
			return Promise.resolve(true);
		},
		lock: fakeLock(log),
	});
	const wt = worktrees[0]!.replaceAll("\\", "/");
	assert.deepEqual(result.seeded, [join(worktrees[0]!, ".codegraph", "codegraph.db")]);
	assert.deepEqual(log, [`acquire:${wt}`, `acquire:${repo}`, "copy", `release:${repo}`, `run:sync -q:${wt}:${SYNC_TIMEOUT_MS}`, "adopt:4242:proxy", `release:${wt}`], "the lock covers the copy and the sync, and the spawned pid is adopted inside it");
});

test("a failed copy releases the lock and starts no sync", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const log: string[] = [];
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: () => false,
		run: () => { log.push("run"); return Promise.resolve(true); },
		lock: fakeLock(log),
	});
	const wt = worktrees[0]!.replaceAll("\\", "/");
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, [{ worktree: wt, reason: "the seed copy failed" }]);
	assert.deepEqual(log, [`acquire:${wt}`, `acquire:${repo}`, `release:${repo}`, `release:${wt}`]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a seed with no run callback stays copy-only and still counts as seeded", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (from, to) => { writeFileSync(to, "seed"); return true; },
	});
	assert.deepEqual(result.seeded, [join(worktrees[0]!, ".codegraph", "codegraph.db")]);
	assert.deepEqual(result.skipped, []);
});

test("a worktree that gained an index while the seed waited for its lock is skipped, its index untouched", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	// Another session completes its init and releases the lock between the outer check and this seed's
	// acquire: its index appears exactly when this seed acquires, so only the in-lock recheck can still see it.
	const copies: string[] = [];
	const runs: string[] = [];
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: (path) => existsSync(path), // the stub acquire creates the index before the recheck reads it
		sourceBusy: () => false,
		copy: (from, to) => { copies.push(to); writeFileSync(to, "stale-seed"); return true; },
		lock: {
			acquire: (project) => {
				const dir = join(String(project), ".codegraph");
				mkdirSync(dir, { recursive: true }); // the other session's completed init, seen at acquire time
				writeFileSync(join(dir, "codegraph.db"), "other-session");
				return { status: "acquired", adopt: () => {}, release: () => {} };
			},
			isHeld: () => false,
		},
		run: async () => { runs.push("sync"); return true; },
	});
	assert.deepEqual(result.seeded, [], "a worktree whose index appeared before the copy is not seeded");
	assert.deepEqual(copies, [], "the finished index is not overwritten by the seed copy");
	assert.deepEqual(runs, [], "no sync runs against the finished index");
	assert.deepEqual(result.skipped, [{ worktree: worktrees[0]!.replaceAll("\\", "/"), reason: "already has an index" }]);
});

test("a seed holding the source lock still copies, and an external codegraph writer still blocks it", async (t) => {
	const { repo, worktrees, base } = repoWithWorktrees(2);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const statefulLock = {
		// Production-shaped: held tracks the real acquire state of every project this seed and others touched.
		held: {} as Record<string, boolean>,
		isHeld: (project: string) => statefulLock.held[project] === true,
		acquire: (project: string) => {
			statefulLock.held[project] = true; // like the real lock: once acquired, isHeld reports it
			return { status: "acquired" as const, adopt: () => {}, release: () => { statefulLock.held[project] = false; } };
		},
	};
	const copies: string[] = [];
	// Case 1: the seed itself holds the source lock; the production busy predicate must still let the copy run.
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: (root0) => statefulLock.isHeld(root0) || codegraphWritingIndex(root0), // production fallback shape
		copy: (from, to) => { copies.push(to); writeFileSync(to, "seed"); return true; },
		lock: statefulLock,
		run: async () => true,
	});
	assert.deepEqual(result.seeded, [...worktrees.map((wt) => join(wt, ".codegraph", "codegraph.db"))], "own source lock does not block the copy");
	assert.deepEqual(result.skipped, [], JSON.stringify(result.skipped));
	// Case 2: an external codegraph writer holds the main checkout: every seed copy is now blocked.
	// The production sourceBusy predicate consults the package lock too, but the seed released every lock it
	// took in case 1; only the external writer below remains for case 2.
	writeFileSync(join(repo, ".codegraph", "codegraph.lock"), String(process.pid)); // a live external writer pid
	for (const file of copies) rmSync(file, { force: true });
	rmSync(join(worktrees[0]!, ".codegraph"), { recursive: true, force: true });
	const blocked = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => codegraphWritingIndex(repo), // external writer visible through the production predicate
		copy: (from, to) => { copies.push(to); writeFileSync(to, "seed"); return true; },
		lock: statefulLock,
		run: async () => true,
	});
	assert.deepEqual(blocked.seeded, [], "an external codegraph writer blocks the copy");
	// The external writer is visible before any worktree work: the session skips seeding entirely.
	assert.deepEqual(blocked.skipped, [{ worktree: repo, reason: "the session's own index is missing or being written" }], JSON.stringify(blocked.skipped));
});

test("without a source lock, a writer starting after the initial gate prevents copying", async (t) => {
	const { repo, base } = repoWithWorktrees(1);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	let checks = 0;
	let copies = 0;
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => ++checks > 1,
		copy: () => { copies++; return true; },
	});
	assert.equal(copies, 0);
	assert.deepEqual(result.seeded, []);
	assert.equal(result.skipped[0]?.reason, "the seed copy failed");
});

// --- Per-worktree index policy gate (S2-S4, S8-S10) ---

const slash = (path: string): string => path.replaceAll("\\", "/");

/** A resolved config for the policy provider double: the package defaults with the given overrides. */
function policyConfig(overrides: { enabled?: boolean; askBeforeFirstIndex?: boolean } = {}): ResolvedConfig {
	return {
		...DEFAULT_CONFIG,
		enabled: overrides.enabled ?? DEFAULT_CONFIG.enabled,
		initialization: { ...DEFAULT_CONFIG.initialization, askBeforeFirstIndex: overrides.askBeforeFirstIndex ?? DEFAULT_CONFIG.initialization.askBeforeFirstIndex },
		errors: [],
	};
}

type PolicyProvider = (projectRoot: string) => ResolvedConfig;

/**
 * Seeds a repo with an index and the given number of worktrees, recording every lock, copy and sync. `makePolicy`
 * receives the main checkout and the worktree roots (forward slashes) and returns the provider, or undefined for
 * no gate at all.
 */
async function seedWithPolicy(count: number, makePolicy: (repo: string, worktrees: string[]) => PolicyProvider | undefined, t: { after(fn: () => void): void }) {
	const { repo, worktrees, base } = repoWithWorktrees(count);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const worktreePolicy = makePolicy(slash(repo), worktrees.map(slash));
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed");
	const log: string[] = [];
	const result = await seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (_from, to) => { log.push(`copy:${slash(to)}`); writeFileSync(to, "seed"); return true; },
		run: (args, cwd) => { log.push(`run:${args.join(" ")}:${slash(cwd)}`); return Promise.resolve(true); },
		lock: fakeLock(log),
		...(worktreePolicy === undefined ? {} : { worktreePolicy }),
	});
	return { repo, worktrees, result, log };
}

test("a worktree whose own config disables CodeGraph gets no lock, copy, sync or index, while an allowed sibling still seeds", async (t) => {
	const { repo, worktrees, result, log } = await seedWithPolicy(2, (_repo, wts) => (projectRoot) => policyConfig({ enabled: slash(projectRoot) !== wts[0] }), t);
	const [off, on] = worktrees.map(slash) as [string, string];
	assert.deepEqual(result.seeded, [join(worktrees[1]!, ".codegraph", "codegraph.db")], "only the allowed sibling is seeded");
	assert.deepEqual(result.skipped, [{ worktree: off, reason: "the index policy withholds automatic seeding: worktree-disabled" }]);
	assert.deepEqual(log, [`acquire:${on}`, `acquire:${repo}`, `copy:${on}/.codegraph/codegraph.db.seeding`, `release:${repo}`, `run:sync -q:${on}`, `release:${on}`], "the disabled worktree is never locked, copied into or synced");
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false, "no index directory is created in the disabled worktree");
});

test("a disabled main project blocks seeding in every worktree, even one whose own config enables CodeGraph", async (t) => {
	const { worktrees, result, log } = await seedWithPolicy(2, (repo) => (projectRoot) => policyConfig({ enabled: slash(projectRoot) !== repo }), t);
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, worktrees.map((wt) => ({ worktree: slash(wt), reason: "the index policy withholds automatic seeding: parent-disabled" })));
	assert.deepEqual(log, [], "no lock, copy or sync runs anywhere");
	for (const wt of worktrees) assert.equal(existsSync(join(wt, ".codegraph")), false);
});

test("a worktree whose config asks before the first index is never seeded automatically", async (t) => {
	const { worktrees, result, log } = await seedWithPolicy(1, () => () => policyConfig({ askBeforeFirstIndex: true }), t);
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, [{ worktree: slash(worktrees[0]!), reason: "the index policy withholds automatic seeding: needs-consent" }]);
	assert.deepEqual(log, []);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a policy that cannot be resolved fails closed for that worktree only", async (t) => {
	const { repo, worktrees, result, log } = await seedWithPolicy(2, (_repo, wts) => (projectRoot) => {
		if (slash(projectRoot) === wts[0]) throw new Error("unreadable config");
		return policyConfig();
	}, t);
	const [broken, ok] = worktrees.map(slash) as [string, string];
	assert.deepEqual(result.seeded, [join(worktrees[1]!, ".codegraph", "codegraph.db")]);
	assert.deepEqual(result.skipped, [{ worktree: broken, reason: "the index policy could not be resolved: unreadable config" }]);
	assert.deepEqual(log, [`acquire:${ok}`, `acquire:${repo}`, `copy:${ok}/.codegraph/codegraph.db.seeding`, `release:${repo}`, `run:sync -q:${ok}`, `release:${ok}`]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a main project whose policy cannot be resolved fails closed for every worktree", async (t) => {
	const { worktrees, result, log } = await seedWithPolicy(1, (repo) => (projectRoot) => {
		if (slash(projectRoot) === repo) throw new Error("malformed policy");
		return policyConfig();
	}, t);
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, [{ worktree: slash(worktrees[0]!), reason: "the index policy could not be resolved: malformed policy" }]);
	assert.deepEqual(log, []);
});

test("an index policy that allows every worktree seeds exactly as no policy does", async (t) => {
	const gated = await seedWithPolicy(2, () => () => policyConfig(), t);
	const ungated = await seedWithPolicy(2, () => undefined, t);
	const relative = (log: string[], repo: string, worktrees: string[]) => log.map((line) => worktrees.reduce((acc, wt, i) => acc.replaceAll(slash(wt), `<wt${i}>`), line.replaceAll(repo.replaceAll("\\", "/"), "<repo>").replaceAll(repo, "<repo>")));
	assert.deepEqual(gated.result.seeded.length, 2);
	assert.deepEqual(ungated.result.seeded.length, 2);
	assert.deepEqual(gated.result.skipped, []);
	assert.deepEqual(ungated.result.skipped, []);
	assert.deepEqual(relative(gated.log, gated.repo, gated.worktrees), relative(ungated.log, ungated.repo, ungated.worktrees));
});
