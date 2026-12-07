import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

test("lookupWorktree: a .git pointer to a gitdir that exists but is not a directory is a failed lookup, like a missing one", (t) => {
	const dir = scratch();
	cleanup(t, dir);
	const notADirectory = join(dir, "gitdir-file");
	writeFileSync(notADirectory, "not a git directory\n");
	writeFileSync(join(dir, ".git"), `gitdir: ${notADirectory}\n`);
	assert.throws(() => lookupWorktree(dir), /\.git pointer.*not a directory/);
	assert.deepEqual(worktreeOf(dir), { worktree: false }, "the lenient lookup keeps its answer (preserved)");
});

test("lookupWorktree: a .git pointer whose gitdir is a link to the real worktree gitdir directory still resolves the linked worktree (preserved)", (t) => {
	const { repo, worktree, base } = realWorktree();
	cleanup(t, base);
	const real = readFileSync(join(worktree, ".git"), "utf8").trim().replace(/^gitdir:\s*/i, "");
	const alias = join(resolve(real, ".."), "alias");
	symlinkSync(resolve(real), alias, "junction");
	unlinkSync(join(worktree, ".git")); // git may mark the pointer hidden, which Windows will not overwrite in place
	writeFileSync(join(worktree, ".git"), `gitdir: ${alias}\n`);
	const found = lookupWorktree(worktree);
	assert.equal(found.worktree, true, JSON.stringify(found));
	if (found.worktree) assert.ok(samePath(found.commonRoot, repo), found.commonRoot);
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

// --- lookupWorktree: linked worktrees whose repository is not a checkout's `.git` directory ---
// A linked worktree's gitdir names its repository in `commondir`. When that repository is a `--separate-git-dir`
// store, nothing on disk names the main checkout (git itself lists the store as the main worktree), so the strict
// lookup fails closed instead of reporting an ordinary project or an unrelated ancestor checkout.

const gitIn = (cwd: string, ...args: string[]): string =>
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A committed checkout at `repo`, optionally with its repository kept in a separate store. */
function committedRepo(repo: string, store?: string): void {
	mkdirSync(repo, { recursive: true });
	if (store === undefined) gitIn(repo, "init", "-q");
	else gitIn(repo, "init", "-q", "--separate-git-dir", store);
	writeFileSync(join(repo, "file.txt"), "x\n");
	gitIn(repo, "add", "file.txt");
	gitIn(repo, "commit", "-qm", "x");
}

test("lookupWorktree: a linked worktree of a --separate-git-dir repository is a failed lookup: its main checkout cannot be identified", (t) => {
	const base = scratch();
	cleanup(t, base);
	const main = join(base, "main");
	const worktree = join(base, "wt");
	committedRepo(main, join(base, "store.git"));
	gitIn(main, "worktree", "add", "-q", worktree, "-b", "wt-branch");
	assert.throws(() => lookupWorktree(worktree), /main checkout cannot be identified/);
	assert.deepEqual(lookupWorktree(main), { worktree: false }, "the main checkout itself stays an ordinary repository");
	assert.deepEqual(worktreeOf(worktree), { worktree: false }, "the lenient lookup keeps its answer (preserved)");
});

test("lookupWorktree: a linked worktree of a separate store kept inside an unrelated checkout is not attributed to that checkout", (t) => {
	const base = scratch();
	cleanup(t, base);
	const unrelated = join(base, "unrelated");
	committedRepo(unrelated);
	mkdirSync(join(unrelated, "stores"));
	const main = join(base, "main");
	const worktree = join(base, "wt");
	committedRepo(main, join(unrelated, "stores", "store.git"));
	gitIn(main, "worktree", "add", "-q", worktree, "-b", "wt-branch");
	assert.throws(() => lookupWorktree(worktree), /main checkout cannot be identified/);
	assert.deepEqual(lookupWorktree(main), { worktree: false }, "the main checkout (a gitdir without commondir) is its own project, not the unrelated checkout's worktree");
});

test("lookupWorktree: a linked worktree whose commondir cannot be read is a failed lookup", (t) => {
	const { worktree, base } = realWorktree();
	cleanup(t, base);
	const pointer = readFileSync(join(worktree, ".git"), "utf8").trim().replace(/^gitdir:\s*/i, "");
	const restore = makeUnreadable(join(pointer, "commondir"));
	if (restore === undefined) { t.skip("cannot make a file unreadable as root"); return; }
	let strict: unknown;
	try { lookupWorktree(worktree); } catch (error) { strict = error; } finally { restore(); }
	assert.match(String(strict), /commondir/);
});

test("lookupWorktree: a linked worktree of a bare repository keeps its answer: no main checkout, not a worktree (preserved)", (t) => {
	const base = scratch();
	cleanup(t, base);
	const source = join(base, "source");
	committedRepo(source);
	const bare = join(base, "bare.git");
	gitIn(base, "clone", "-q", "--bare", source, bare);
	const worktree = join(base, "wt");
	gitIn(bare, "worktree", "add", "-q", worktree, "-b", "wt-branch");
	assert.deepEqual(lookupWorktree(worktree), { worktree: false });
	assert.deepEqual(worktreeOf(worktree), { worktree: false });
});

test("lookupWorktree: a bare repository whose core.bare is a quoted true (bare = \"true\") is read as bare, as git does", (t) => {
	const base = scratch();
	cleanup(t, base);
	const source = join(base, "source");
	committedRepo(source);
	const bare = join(base, "bare.git");
	gitIn(base, "clone", "-q", "--bare", source, bare);
	const worktree = join(base, "wt");
	gitIn(bare, "worktree", "add", "-q", worktree, "-b", "wt-branch");
	const config = join(bare, "config");
	const quoted = readFileSync(config, "utf8").replace(/^(\s*bare\s*=\s*)true\s*$/m, '$1"TRUE"');
	assert.match(quoted, /bare = "TRUE"/);
	writeFileSync(config, quoted);
	assert.equal(gitIn(bare, "config", "--bool", "core.bare").trim(), "true", "git reads the quoted value as true");
	assert.deepEqual(lookupWorktree(worktree), { worktree: false });
});

test("lookupWorktree: a linked worktree of a repository nested in another checkout resolves the nested repository (preserved)", (t) => {
	const base = scratch();
	cleanup(t, base);
	const outer = join(base, "outer");
	committedRepo(outer);
	const inner = join(outer, "inner");
	committedRepo(inner);
	const worktree = join(base, "wt");
	gitIn(inner, "worktree", "add", "-q", worktree, "-b", "wt-branch");
	const found = lookupWorktree(worktree);
	assert.equal(found.worktree, true, JSON.stringify(found));
	if (found.worktree) assert.equal(found.commonRoot.toLowerCase(), inner.toLowerCase());
});

test("lookupWorktree: a submodule checkout (gitdir under .git/modules, no commondir) is its own project, not a worktree of the superproject", (t) => {
	const base = scratch();
	cleanup(t, base);
	const source = join(base, "source");
	committedRepo(source);
	const outer = join(base, "outer");
	committedRepo(outer);
	gitIn(outer, "submodule", "add", "-q", source, "sub");
	assert.deepEqual(lookupWorktree(join(outer, "sub")), { worktree: true, commonRoot: outer }, "its enclosing checkout governs it, and can only withhold indexing");
	assert.deepEqual(lookupWorktree(outer), { worktree: false }, "the superproject stays an ordinary repository");
});

test("lookupWorktree: a submodule inside a linked superproject worktree is governed by the main checkout", (t) => {
	const base = scratch();
	cleanup(t, base);
	const source = join(base, "source");
	committedRepo(source);
	const outer = join(base, "outer");
	committedRepo(outer);
	const worktree = join(base, "super-wt");
	gitIn(outer, "worktree", "add", "-q", worktree, "-b", "wt-branch");
	// Git stores this gitdir at <outer>/.git/worktrees/<name>/modules/sub, with no `commondir` of its own.
	gitIn(worktree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
	assert.deepEqual(lookupWorktree(join(worktree, "sub")), { worktree: true, commonRoot: outer }, "the main checkout governs a submodule of a linked worktree");
});

test("lookupWorktree: a linked worktree of a submodule (repository under the superproject's .git/modules) is a failed lookup", (t) => {
	const base = scratch();
	cleanup(t, base);
	const source = join(base, "source");
	committedRepo(source);
	const outer = join(base, "outer");
	committedRepo(outer);
	gitIn(outer, "submodule", "add", "-q", source, "sub");
	const worktree = join(base, "sub-wt");
	gitIn(join(outer, "sub"), "worktree", "add", "-q", worktree, "-b", "wt-branch");
	assert.throws(() => lookupWorktree(worktree), /main checkout cannot be identified/);
});

// --- Known limitation (docs/known-limits.md): a separate store named `.git` follows git's own attribution ---
// `git init --separate-git-dir <other>/.git` leaves metadata identical to an ordinary checkout's `.git` directory, and
// git itself lists `<other>` as the main worktree. lookupWorktree follows that attribution, so a linked worktree is
// gated by `<other>`'s policy, not by the real main checkout's. This pins the observed behavior; it is not a guarantee.

// Same directory, whatever separators git prints and whatever the platform's case rules: resolve() normalizes the
// separators, and only Windows folds case, so this assertion also holds on a POSIX host.
const samePath = (a: string, b: string): boolean => {
	const left = resolve(a);
	const right = resolve(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
};

test("lookupWorktree: a linked worktree of a separate store named .git is attributed to the store's parent folder, as git does (known limitation)", (t) => {
	const base = scratch();
	cleanup(t, base);
	const other = join(base, "other");
	mkdirSync(other);
	const main = join(base, "main");
	const worktree = join(base, "wt");
	committedRepo(main, join(other, ".git"));
	gitIn(main, "worktree", "add", "-q", worktree, "-b", "wt-branch");
	const listed = gitIn(worktree, "worktree", "list", "--porcelain").split(/\r?\n/, 1)[0] ?? "";
	assert.ok(samePath(listed.replace(/^worktree\s+/, ""), other), `git lists the store's parent folder as the main worktree: ${listed}`);
	const found = lookupWorktree(worktree);
	assert.equal(found.worktree, true, JSON.stringify(found));
	if (found.worktree) assert.ok(samePath(found.commonRoot, other), `the real main checkout is not identified: ${found.commonRoot}`);
	assert.deepEqual(lookupWorktree(main), { worktree: false }, "the real main checkout (a gitdir without commondir) keeps its own gate");
});
