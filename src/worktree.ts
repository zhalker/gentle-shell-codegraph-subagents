import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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
 * confirmed non-worktrees, as is a `.git` pointer to a gitdir without a `commondir` file (a checkout made with
 * `--separate-git-dir`, or a submodule whose gitdir lives under the superproject's `.git/modules`): that checkout is
 * its own project. A linked worktree (a gitdir with `commondir`) resolves to its common root. A `.git`
 * entry that cannot be stat'ed or read (including a dangling `.git` symlink or junction, which is present, not
 * absent), a pointer without a `gitdir:` line, and a pointer to a gitdir that is missing or is not a directory (a
 * link is followed) are failed lookups: the main checkout cannot be identified, so a caller gating on its policy must fail closed rather
 * than treat the directory as an ordinary project. So is a linked worktree (a gitdir with a `commondir` file) whose
 * repository is a non-bare store other than a checkout's `.git` directory (`git init --separate-git-dir`): nothing on
 * disk names its main checkout, and git itself lists the store as the main worktree. A `commondir` or repository
 * config that cannot be read is a failed lookup too. A bare repository's worktrees keep the answer below (no main
 * checkout). {@link worktreeOf} keeps its lenient answer for every other caller.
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
	if (!target.isDirectory()) throw new Error(`the .git pointer at ${dotGit} names a gitdir that is not a directory: ${gitdir}`);
	const commonDir = linkedCommonDir(gitdir);
	// Only a linked worktree's gitdir has `commondir`; without it (a separate git dir, a submodule) the checkout is its
	// own repository, whatever checkout its gitdir happens to live in.
	if (commonDir === undefined) {
		// A submodule is not a linked worktree, but its enclosing checkout still governs it: reporting that checkout as
		// the common root lets the existing gates withhold indexing. An enclosing checkout can only withhold, never
		// grant, so the submodule keeps its own policy for everything else.
		const enclosing = enclosingCheckout(gitdir);
		return enclosing === undefined ? { worktree: false } : { worktree: true, commonRoot: enclosing };
	}
	if (basename(commonDir) !== ".git" && !isBareRepository(commonDir)) {
		throw new Error(`the .git pointer at ${dotGit} names a linked worktree of ${commonDir}, whose main checkout cannot be identified`);
	}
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

/**
 * The ordinary checkout a submodule's gitdir belongs to, or undefined for any other gitdir without a `commondir` (a
 * `--separate-git-dir` checkout), which names no enclosing checkout here. A submodule is stored at
 * `<root>/.git/modules/<name>`, and one initialized inside a linked worktree at
 * `<root>/.git/worktrees/<worktree>/modules/<name>`: both resolve to `<root>`, the main checkout whose policy governs
 * the submodule. A `modules` gitdir whose enclosing checkout cannot be confirmed fails closed rather than escaping it.
 */
function enclosingCheckout(gitdir: string): string | undefined {
	const path = resolve(gitdir);
	const match = /[\\/]\.git[\\/](?:worktrees[\\/][^\\/]+[\\/])?modules[\\/]/i.exec(path);
	if (match === null || match.index <= 0) return undefined;
	const root = path.slice(0, match.index);
	if (statIfPresent(join(root, ".git"))?.isDirectory()) return root;
	throw new Error(`the gitdir at ${path} belongs to no checkout that can be identified`);
}

/**
 * The repository (common git directory) a linked worktree's gitdir names in its `commondir` file, or undefined when
 * the gitdir has none (an ordinary repository or a submodule's gitdir). A `commondir` that cannot be read or is
 * empty throws.
 */
function linkedCommonDir(gitdir: string): string | undefined {
	const path = join(gitdir, "commondir");
	let text: string;
	try {
		if (statIfPresent(path) === undefined) return undefined;
		text = readFileSync(path, "utf8").trim();
	} catch (error) {
		throw new Error(`cannot read the worktree commondir at ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (text === "") throw new Error(`the worktree commondir at ${path} is empty`);
	return resolve(gitdir, text);
}

/**
 * Whether the repository at `commonDir` declares itself bare (`core.bare` true in its own `config`). Only an explicit
 * true value counts; anything else, including a setting reached only through an `include`, is not bare. A config that
 * cannot be read throws.
 */
function isBareRepository(commonDir: string): boolean {
	const path = join(commonDir, "config");
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`cannot read the repository config at ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	let inCore = false;
	let bare = false;
	for (const raw of text.split(/\r?\n/)) {
		let line = raw.trim();
		const section = /^\[([^\]]*)\]\s*(.*)$/.exec(line);
		if (section) {
			inCore = section[1].trim().toLowerCase() === "core";
			line = section[2];
		}
		if (!inCore) continue;
		const entry = /^bare\s*(?:=\s*([^;#]*))?(?:[;#].*)?$/i.exec(line);
		if (!entry) continue;
		// Like git, one pair of enclosing double quotes is not part of the value: `bare = "true"` is true.
		const value = entry[1] === undefined ? "true" : entry[1].trim().replace(/^"(.*)"$/, "$1").toLowerCase();
		bare = value === "true" || value === "yes" || value === "on" || value === "1";
	}
	return bare;
}
