import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupWorktree, worktreeOf } from "../src/worktree.ts";

const scratch = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "wt-"));
	process.on?.("exit", () => undefined);
	return dir;
};

const git = (cwd: string, args: string): string =>
	execFileSync("git", args.split(" "), { cwd, encoding: "utf8" });

/** A throwaway repo with one commit and a real linked worktree next to it. */
function realWorktree(): { repo: string; worktree: string; base: string } {
	const base = mkdtempSync(join(tmpdir(), "wt-"));
	const repo = join(base, "repo");
	const worktree = join(base, "wt");
	mkdirSync(repo);
	git(repo, "init");
	writeFileSync(join(repo, "file.txt"), "x\n");
	git(repo, "add file.txt");
	git(repo, "-c user.email=t@t -c user.name=t commit -m x");
	git(repo, `worktree add ${worktree} -b wt-branch`);
	return { repo, worktree, base };
}

const cleanup = (t: import("node:test").TestContext, base: string) =>
	t.after(() => rmSync(base, { recursive: true, force: true }));

test("a directory without .git is not a worktree", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	assert.deepEqual(worktreeOf(dir), { worktree: false });
});

test("a plain repository (.git directory) is not a worktree", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	mkdirSync(join(dir, ".git"));
	assert.deepEqual(worktreeOf(dir), { worktree: false });
});

test("a .git file without a gitdir line is not a worktree", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	writeFileSync(join(dir, ".git"), "not a gitdir pointer\n");
	assert.deepEqual(worktreeOf(dir), { worktree: false });
});

test("a .git file whose gitdir does not exist is not a worktree", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	writeFileSync(join(dir, ".git"), "gitdir: C:/definitely/missing/path\n");
	assert.deepEqual(worktreeOf(dir), { worktree: false });
});

test("a real git worktree is detected with the repo as its common root", (t) => {
	const { repo, worktree, base } = realWorktree();
	cleanup(t, base);
	const found = worktreeOf(worktree);
	assert.equal(found.worktree, true, JSON.stringify(found));
	if (found.worktree) assert.equal(found.commonRoot.toLowerCase(), repo.toLowerCase());
});

test("the main repository itself is not reported as a worktree", (t) => {
	const { repo, base } = realWorktree();
	cleanup(t, base);
	assert.deepEqual(worktreeOf(repo), { worktree: false });
});

// --- lookupWorktree: the strict lookup the startup and compaction policy gates use ---
// It answers the same as worktreeOf for a confirmed answer, but a `.git` pointer it cannot read or resolve is a
// failed lookup (a throw), never "not a worktree": the gates fail closed instead of skipping the main policy.

/** Makes `path` unreadable for this user and returns the undo, or undefined when the platform cannot. */
function makeUnreadable(path: string): (() => void) | undefined {
	if (process.platform === "win32") {
		execFileSync("icacls", [path, "/deny", "*S-1-1-0:(R)"], { stdio: "ignore" });
		return () => execFileSync("icacls", [path, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
	}
	if (process.getuid?.() === 0) return undefined; // root reads anything: no unreadable file to test with
	chmodSync(path, 0o000);
	return () => chmodSync(path, 0o644);
}

test("lookupWorktree: a directory without .git is confirmed not a worktree", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	assert.deepEqual(lookupWorktree(dir), { worktree: false });
});

test("lookupWorktree: an ordinary repository (.git directory) is confirmed not a worktree", (t) => {
	const { repo, base } = realWorktree();
	cleanup(t, base);
	assert.deepEqual(lookupWorktree(repo), { worktree: false });
});

test("lookupWorktree: a linked worktree is detected with the repo as its common root", (t) => {
	const { repo, worktree, base } = realWorktree();
	cleanup(t, base);
	const found = lookupWorktree(worktree);
	assert.equal(found.worktree, true, JSON.stringify(found));
	if (found.worktree) assert.equal(found.commonRoot.toLowerCase(), repo.toLowerCase());
});

test("lookupWorktree: a repository with a separate git dir (.git file to a plain gitdir) is confirmed not a worktree", (t) => {
	const base = scratch();
	cleanup(t, base);
	const repo = join(base, "repo");
	mkdirSync(repo);
	git(repo, `init --separate-git-dir ${join(base, "store.git")}`);
	assert.deepEqual(lookupWorktree(repo), { worktree: false });
	assert.deepEqual(worktreeOf(repo), { worktree: false });
});

test("lookupWorktree: a .git file without a gitdir line is a failed lookup, not a non-worktree", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	writeFileSync(join(dir, ".git"), "not a gitdir pointer\n");
	assert.throws(() => lookupWorktree(dir), /\.git pointer/);
	assert.deepEqual(worktreeOf(dir), { worktree: false }, "the lenient lookup keeps its answer (preserved)");
});

test("lookupWorktree: an empty .git file is a failed lookup", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	writeFileSync(join(dir, ".git"), "");
	assert.throws(() => lookupWorktree(dir), /\.git pointer/);
});

test("lookupWorktree: a .git pointer to a missing gitdir is a failed lookup, not a non-worktree", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	writeFileSync(join(dir, ".git"), `gitdir: ${join(dir, "definitely", "missing")}\n`);
	assert.throws(() => lookupWorktree(dir), /\.git pointer/);
	assert.deepEqual(worktreeOf(dir), { worktree: false }, "the lenient lookup keeps its answer (preserved)");
});

test("lookupWorktree: a linked worktree whose .git pointer cannot be read is a failed lookup", (t) => {
	const { worktree, base } = realWorktree();
	cleanup(t, base);
	const restore = makeUnreadable(join(worktree, ".git"));
	if (restore === undefined) { t.skip("cannot make a file unreadable as root"); return; }
	let strict: unknown;
	let lenient: unknown;
	try {
		try { lookupWorktree(worktree); } catch (error) { strict = error; }
		lenient = worktreeOf(worktree);
	} finally {
		restore(); // before the temp tree is removed
	}
	assert.match(String(strict), /\.git pointer/);
	assert.deepEqual(lenient, { worktree: false }, "the lenient lookup keeps its answer (preserved)");
});

/**
 * Puts a link at `path` to `target`: a file symlink, or a directory junction where symlinks need a privilege this
 * user lacks. Both read as a symbolic link, so a missing target leaves a dangling `.git` link.
 */
function link(target: string, path: string): void {
	try {
		symlinkSync(target, path, "file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		symlinkSync(target, path, "junction");
	}
}

test("lookupWorktree: a dangling .git symlink is a failed lookup, not an absent .git", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	link(join(dir, "moved-away", ".git"), join(dir, ".git"));
	assert.throws(() => lookupWorktree(dir), /\.git/);
	assert.deepEqual(worktreeOf(dir), { worktree: false }, "the lenient lookup keeps its answer (preserved)");
});

test("lookupWorktree: a linked worktree whose .git became a dangling symlink is a failed lookup", (t) => {
	const { worktree, base } = realWorktree();
	cleanup(t, base);
	unlinkSync(join(worktree, ".git"));
	link(join(base, "gone", ".git"), join(worktree, ".git"));
	assert.throws(() => lookupWorktree(worktree), /\.git/);
});

test("lookupWorktree: a .git symlink to a real worktree pointer still resolves the linked worktree (preserved)", (t) => {
	const { repo, worktree, base } = realWorktree();
	cleanup(t, base);
	const pointer = join(base, "pointer");
	writeFileSync(pointer, readFileSync(join(worktree, ".git")));
	unlinkSync(join(worktree, ".git"));
	try {
		symlinkSync(pointer, join(worktree, ".git"), "file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("file symlinks need a privilege this user lacks"); return; }
		throw error;
	}
	const found = lookupWorktree(worktree);
	assert.equal(found.worktree, true, JSON.stringify(found));
	if (found.worktree) assert.equal(found.commonRoot.toLowerCase(), repo.toLowerCase());
});

test("lookupWorktree: a .git link to a real git directory is an ordinary repository (preserved)", (t) => {
	const { repo, base } = realWorktree();
	cleanup(t, base);
	const checkout = join(base, "checkout");
	mkdirSync(checkout);
	symlinkSync(join(repo, ".git"), join(checkout, ".git"), "junction");
	assert.deepEqual(lookupWorktree(checkout), { worktree: false });
});
