import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoIndex, prepareProject } from "../src/autoindex.ts";
import { resolveConfig, type PartialConfig, type ResolvedConfig } from "../src/config.ts";
import { worktreeOf } from "../src/worktree.ts";

const git = (cwd: string, args: string): string =>
	execFileSync("git", args.split(" "), { cwd, encoding: "utf8" });

function realWorktree(): { repo: string; worktree: string; base: string } {
	const base = mkdtempSync(join(tmpdir(), "child-"));
	const repo = join(base, "repo");
	const worktree = join(base, "wt");
	mkdirSync(repo);
	git(repo, "init");
	writeFileSync(join(repo, "file.txt"), "x\n");
	git(repo, "add file.txt");
	git(repo, "-c user.email=t@t -c user.name=t commit -qm x");
	git(repo, `worktree add ${worktree} -b wt-branch`);
	return { repo, worktree, base };
}

const cleanup = (t: import("node:test").TestContext, base: string) =>
	t.after(() => rmSync(base, { recursive: true, force: true }));

const CHILD = { GENTLE_PI_AGENTS_CHILD: "1" };

test("S-T6: a subagent child in a worktree without an index seeds it and syncs its own tree", async (t) => {
	const { repo, worktree, base } = realWorktree();
	cleanup(t, base);
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed bytes");
	const runs: string[][] = [];
	const result = await autoIndex({
		cwd: worktree,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: async (args) => { runs.push(args); return true; },
		copySeed: (from, to) => { writeFileSync(to, "seed bytes"); return true; },
	});
	assert.deepEqual(result, { action: "seed", ok: true });
	assert.equal(existsSync(join(worktree, ".codegraph", "codegraph.db")), true, "the worktree has its own index");
	assert.deepEqual(runs, [["sync", "-q"]], "one sync of the worktree, never an init");
});

test("S-T6: a subagent child in a directory with an index does nothing new (normal children unchanged)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "child-"));
	cleanup(t, dir);
	mkdirSync(join(dir, ".codegraph"));
	mkdirSync(join(dir, ".git"));
	const runs: string[][] = [];
	const result = await autoIndex({
		cwd: dir,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: async (args) => { runs.push(args); return true; },
	});
	assert.deepEqual(result, { action: "none", ok: true });
	assert.deepEqual(runs, [], "a child never syncs the shared project of its parent");
});

test("S-T6: a subagent child in a worktree whose main repo has no index takes the plain init path", async (t) => {
	const { worktree, base } = realWorktree();
	cleanup(t, base);
	writeFileSync(join(worktree, "package.json"), "{}\n");
	const runs: string[][] = [];
	const result = await autoIndex({
		cwd: worktree,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: async (args) => { runs.push(args); return true; },
	});
	assert.deepEqual(result, { action: "init", ok: true });
	assert.deepEqual(runs, [["init", "-y"]]);
});

// A resolved config for one root, built through the public resolver from a local layer only.
const policy = (root: string, local: PartialConfig): ResolvedConfig => resolveConfig(root, { local });

/** A child in its own worktree whose main checkout has an index: the seed path. */
function seedableWorktree(t: import("node:test").TestContext): { repo: string; worktree: string; commonRoot: string } {
	const { repo, worktree, base } = realWorktree();
	cleanup(t, base);
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "seed bytes");
	const found = worktreeOf(worktree);
	assert.equal(found.worktree, true);
	return { repo, worktree, commonRoot: (found as { commonRoot: string }).commonRoot };
}

const mustNotRun = async (): Promise<boolean> => { throw new Error("must not run"); };
const mustNotCopy = (): boolean => { throw new Error("must not copy"); };

for (const [label, parent, own, reason] of [
	["a disabled main project", { enabled: false }, {}, "parent-disabled"],
	["a worktree whose own config disables CodeGraph", {}, { enabled: false }, "worktree-disabled"],
	["a worktree that asks before its first index (a child has no consent to give)", {}, { initialization: { askBeforeFirstIndex: true } }, "needs-consent"],
] as const) {
	test(`S10/S4: ${label} withholds a child's own-worktree seed (${reason}): nothing runs, is announced or is created`, async (t) => {
		const { worktree, commonRoot } = seedableWorktree(t);
		const asked: string[] = [];
		const started: string[] = [];
		const result = await autoIndex({
			cwd: worktree,
			env: CHILD,
			reason: "new",
			exists: existsSync,
			run: mustNotRun,
			copySeed: mustNotCopy,
			onStart: (action) => { started.push(action); },
			worktreePolicy: (root) => { asked.push(root); return policy(root, root === worktree ? own : parent); },
		});
		assert.deepEqual(result, { action: "none", ok: true });
		assert.deepEqual(started, [], "nothing is announced");
		assert.equal(existsSync(join(worktree, ".codegraph")), false, "the worktree keeps no index");
		assert.deepEqual(asked, [commonRoot, worktree], "the policy of the main checkout and of the worktree root is consulted");
	});
}

test("S10/S4: a disabled main project withholds a child's own-worktree init too", async (t) => {
	const { worktree, base } = realWorktree();
	cleanup(t, base);
	writeFileSync(join(worktree, "package.json"), "{}\n");
	const result = await autoIndex({
		cwd: worktree,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: mustNotRun,
		worktreePolicy: (root) => policy(root, root === worktree ? {} : { enabled: false }),
	});
	assert.deepEqual(result, { action: "none", ok: true });
	assert.equal(existsSync(join(worktree, ".codegraph")), false);
});

test("S10/S4: a policy that cannot be resolved withholds a child's own-worktree seed (fail closed)", async (t) => {
	const { worktree } = seedableWorktree(t);
	const result = await autoIndex({
		cwd: worktree,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: mustNotRun,
		copySeed: mustNotCopy,
		worktreePolicy: () => { throw new Error("policy unreadable"); },
	});
	assert.deepEqual(result, { action: "none", ok: true });
	assert.equal(existsSync(join(worktree, ".codegraph")), false);
});

test("S10/S4: a child's own-worktree seed withheld by policy is not warmed either", async (t) => {
	const { worktree } = seedableWorktree(t);
	const result = await prepareProject({
		cwd: worktree,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: mustNotRun,
		copySeed: mustNotCopy,
		warm: async () => { throw new Error("must not warm"); },
		worktreePolicy: (root) => policy(root, root === worktree ? { enabled: false } : {}),
	});
	assert.deepEqual(result, { index: { action: "none", ok: true }, warm: "skipped" });
});

test("S10: an allowing policy keeps a child's own-worktree seed unchanged", async (t) => {
	const { worktree } = seedableWorktree(t);
	const runs: string[][] = [];
	const result = await autoIndex({
		cwd: worktree,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: async (args) => { runs.push(args); return true; },
		copySeed: (from, to) => { writeFileSync(to, "seed bytes"); return true; },
		worktreePolicy: (root) => policy(root, {}),
	});
	assert.deepEqual(result, { action: "seed", ok: true });
	assert.deepEqual(runs, [["sync", "-q"]]);
	assert.equal(existsSync(join(worktree, ".codegraph", "codegraph.db")), true);
});

test("PRESERVE: a child sharing its parent's project never consults the worktree policy and still does nothing", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "child-"));
	cleanup(t, dir);
	mkdirSync(join(dir, ".codegraph"));
	mkdirSync(join(dir, ".git"));
	const result = await autoIndex({
		cwd: dir,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: mustNotRun,
		worktreePolicy: () => { throw new Error("must not be consulted"); },
	});
	assert.deepEqual(result, { action: "none", ok: true });
});

test("PRESERVE: a parent session in a worktree is not gated by the child worktree policy (its gate lives in the extension)", async (t) => {
	const { worktree } = seedableWorktree(t);
	const runs: string[][] = [];
	const result = await autoIndex({
		cwd: worktree,
		env: {},
		reason: "new",
		exists: existsSync,
		run: async (args) => { runs.push(args); return true; },
		copySeed: (from, to) => { writeFileSync(to, "seed bytes"); return true; },
		worktreePolicy: () => { throw new Error("must not be consulted"); },
	});
	assert.deepEqual(result, { action: "seed", ok: true });
	assert.deepEqual(runs, [["sync", "-q"]]);
});

test("S-T6: a subagent child in a plain directory without a marker creates nothing", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "child-"));
	cleanup(t, dir);
	const result = await autoIndex({
		cwd: dir,
		env: CHILD,
		reason: "new",
		exists: existsSync,
		run: async () => { throw new Error("must not run"); },
	});
	assert.deepEqual(result, { action: "none", ok: true });
});
