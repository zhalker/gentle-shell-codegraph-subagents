import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * How a directory relates to a git repository. A linked worktree carries its own `.codegraph` decision: it
 * indexes its own tree, never the main checkout's.
 */
export type WorktreeInfo = { worktree: false } | { worktree: true; /** The shared repository root every worktree of this clone hangs from. */ commonRoot: string };

/**
 * Detects whether `cwd` is a linked git worktree: there, `.git` is a file with `gitdir: <path>` pointing into
 * the main repository's `.git/worktrees/<name>`. The common root is that main repository, found from the
 * gitdir by walking up to the directory whose `.git` is a directory (the worktree's gitdir lives inside it).
 * A plain repo (.git as a directory), a `.git` file that is not a worktree pointer, or anything unreadable is
 * not a worktree: the caller falls back to the normal per-directory decision.
 */
export function worktreeOf(cwd: string): WorktreeInfo {
	try {
		const dotGit = join(cwd, ".git");
		if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return { worktree: false };
		const first = readFileSync(dotGit, "utf8").split(/\r?\n/, 1)[0] ?? "";
		const match = /^gitdir:\s*(.+)$/i.exec(first.trim());
		if (!match) return { worktree: false };
		const gitdir = resolve(cwd, match[1].trim());
		if (!existsSync(gitdir)) return { worktree: false };
		// The worktree gitdir is <commonRoot>/.git/worktrees/<name>; walk up to the .git directory itself.
		let dir = dirname(gitdir);
		while (true) {
			const candidate = join(dir, ".git");
			if (existsSync(candidate) && statSync(candidate).isDirectory()) return { worktree: true, commonRoot: dir };
			const parent = dirname(dir);
			if (parent === dir) return { worktree: false };
			dir = parent;
		}
	} catch {
		return { worktree: false };
	}
}

/** True for the errors that mean "nothing is there": a confirmed absence, not a failed lookup. */
function isAbsent(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The stat of `path` (following links), or undefined when nothing at all is there; any other failure is rethrown.
 * Only the entry itself being missing is an absence: a link whose target is missing (a dangling symlink or
 * junction) is present but unresolvable, so it throws instead of reading as absent.
 */
function statIfPresent(path: string): ReturnType<typeof statSync> | undefined {
	let entry: ReturnType<typeof lstatSync>;
	try {
		entry = lstatSync(path);
	} catch (error) {
		if (isAbsent(error)) return undefined;
		throw error;
	}
	if (!entry.isSymbolicLink()) return entry;
	try {
		return statSync(path);
	} catch (error) {
		throw new Error(`cannot resolve the link at ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * The strict form of {@link worktreeOf} for policy gates: it gives the same answer whenever the answer is
 * confirmed, and throws whenever it is not. No `.git` at all and a `.git` directory (an ordinary repository) are
 * confirmed non-worktrees, as is a `.git` pointer to an existing gitdir that lives under no repository's `.git`
 * directory (a checkout made with `--separate-git-dir`). A linked worktree resolves to its common root. A `.git`
 * entry that cannot be stat'ed or read (including a dangling `.git` symlink or junction, which is present, not
 * absent), a pointer without a `gitdir:` line, and a pointer to a missing gitdir are failed lookups: the main checkout cannot be identified, so a caller gating on its policy must fail closed rather
 * than treat the directory as an ordinary project. {@link worktreeOf} keeps its lenient answer for every other
 * caller.
 */
export function lookupWorktree(cwd: string): WorktreeInfo {
	const dotGit = join(cwd, ".git");
	const stat = statIfPresent(dotGit);
	if (stat === undefined || !stat.isFile()) return { worktree: false };
	let first: string;
	try {
		first = readFileSync(dotGit, "utf8").split(/\r?\n/, 1)[0] ?? "";
	} catch (error) {
		throw new Error(`cannot read the .git pointer at ${dotGit}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const match = /^gitdir:\s*(.+)$/i.exec(first.trim());
	if (!match) throw new Error(`the .git pointer at ${dotGit} has no gitdir line`);
	const gitdir = resolve(cwd, match[1].trim());
	let target: ReturnType<typeof statSync> | undefined;
	try {
		target = statIfPresent(gitdir);
	} catch (error) {
		throw new Error(`cannot resolve the .git pointer at ${dotGit}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (target === undefined) throw new Error(`the .git pointer at ${dotGit} names a missing gitdir ${gitdir}`);
	// The worktree gitdir is <commonRoot>/.git/worktrees/<name>; walk up to the .git directory itself.
	let dir = dirname(gitdir);
	while (true) {
		const candidate = statIfPresent(join(dir, ".git"));
		if (candidate?.isDirectory()) return { worktree: true, commonRoot: dir };
		const parent = dirname(dir);
		if (parent === dir) return { worktree: false };
		dir = parent;
	}
}
