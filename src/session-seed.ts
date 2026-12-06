import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { worktreeOf } from "./worktree.ts";
import { seedWorktreeIndex } from "./seed.ts";
import { SYNC_TIMEOUT_MS } from "./autoindex.ts";
import { codegraphWritingIndex, type InitLock } from "./initlock.ts";

export interface SessionSeedResult {
	/** The worktree db files that were seeded and then synced, one per worktree that lacked an index. */
	seeded: string[];
	/** Worktrees that were skipped, with why (already indexed, unsuitable, another session writing it, a failed copy or a failed sync). */
	skipped: { worktree: string; reason: string }[];
}

export interface SessionSeedInput {
	cwd: string;
	exists(path: string): boolean;
	sourceBusy?(commonRoot: string): boolean;
	copy(from: string, to: string): boolean;
	readSourceIndexVersion?(commonRoot: string): string | undefined;
	writeIndexVersion?(worktree: string, version: string): void;
	/**
	 * Runs `codegraph <args>` in `cwd`; true when it exited 0. This is the sync that follows the copy, so a seeded
	 * worktree answers with its own tree. Absent means the seed stays copy-only (the unit tests, and any caller
	 * that runs seeding without a CLI). `onSpawn` gets the pid of the spawned process, as `runCodegraph` does.
	 */
	run?(args: string[], cwd: string, timeoutMs: number, onSpawn?: (pid: number, options?: { proxy?: boolean }) => void): Promise<boolean>;
	/**
	 * Resolves the index policy for one project root (the main checkout on the first call, each worktree root
	 * after). A disabled, excluded or unreadable parent withholds every worktree; the destination worktree's own
	 * disable or askBeforeFirstIndex withholds it, before any lock, copy or sync: a background seed has no UI to
	 * ask, and being unable to ask is never consent. The parent's askBeforeFirstIndex does not apply: the seed
	 * copies the parent's existing index, so it is never the parent's first index. Absent means no policy check
	 * (the unit tests without config), which keeps the previous seed-everything behavior for callers that have
	 * not adopted the policy yet.
	 */
	worktreePolicy?(root: string): { enabled: boolean; disabledBy?: string; errors: string[]; initialization: { askBeforeFirstIndex: boolean } };
	/**
	 * The package's index lock, so the seed copy plus its sync never overlaps another session's init or sync on
	 * the same worktree. Absent means no coordination (the unit tests, and any caller that seeds without a lock);
	 * the failure cleanup below does not depend on it.
	 */
	lock?: InitLock;
}

/** Lists the linked worktrees of the repo that `cwd` belongs to, via one short `git worktree list`. */
function siblingWorktrees(cwd: string): string[] {
	const found = worktreeOf(cwd);
	const repoRoot = found.worktree ? found.commonRoot : cwd;
	const run = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
	if (run.status !== 0 || typeof run.stdout !== "string") return [];
	const roots: string[] = [];
	for (const line of run.stdout.split("\n")) {
		if (line.startsWith("worktree ")) roots.push(line.slice("worktree ".length).trim());
	}
	return roots;
}

/**
 * Seeds the unindexed linked worktrees of this session's repository, so the index exists before the first
 * subagent child is handed the worktree as its `workspace_root`. One `git worktree list` from the session's
 * repo, then the same seeding decision as everywhere else: a worktree that already has an index, or whose
 * main repo has none, is left alone. A seeded worktree is a file copy plus one sync in that tree, exactly as at
 * a session start: only when the sync succeeded does it count as seeded, because the copied db still holds the
 * main checkout's data. The copy and its sync run under the package's index lock, so they never overlap another
 * session's init or sync on the same worktree, and a failed sync removes the copied index instead of leaving
 * stale main-checkout data behind. Callers run it in the background and never wait for it.
 */
export async function seedSessionWorktrees(input: SessionSeedInput): Promise<SessionSeedResult> {
	try {
		const mainIndex = join(input.cwd, ".codegraph", "codegraph.db");
		if (!input.exists(mainIndex) || input.sourceBusy?.(input.cwd) === true) return { seeded: [], skipped: [{ worktree: input.cwd, reason: "the session's own index is missing or being written" }] };
		// The index policy is read per root before any lock, copy or sync (S10). The failure shape is any config
		// that cannot be resolved without error (a malformed managed policy, for example): resolveConfig surfaces
		// read/parse problems in `errors`, and a caller-supplied policy may throw — both withhold the root.
		type RootPolicy = { allowed: boolean | undefined; reason: string };
		// Consent is the destination's alone: the parent is already indexed (it is the seed source), so its
		// askBeforeFirstIndex never asks about this seed; only its disable or config error gates the worktrees.
		const decide: (root: string, askConsent: boolean) => RootPolicy = input.worktreePolicy === undefined
			? () => ({ allowed: undefined, reason: "no policy" })
			: (root, askConsent) => {
				let config;
				try {
					config = input.worktreePolicy!(root);
				} catch (error) {
					return { allowed: false, reason: `config error: ${error instanceof Error ? error.message : String(error)}` };
				}
				if (config.errors.length > 0) return { allowed: false, reason: `config error: ${config.errors[0]}` };
				if (!config.enabled) return { allowed: false, reason: config.disabledBy ?? "configuration" };
				if (askConsent && config.initialization.askBeforeFirstIndex) return { allowed: false, reason: "needs-consent" };
				return { allowed: true, reason: "allowed" };
			};
		const reported = (disallowed: { reason: string }): string =>
			disallowed.reason === "needs-consent" || disallowed.reason === "no policy"
				? disallowed.reason
				: "parent-disabled";
		const result: SessionSeedResult = { seeded: [], skipped: [] };
		for (const root of siblingWorktrees(input.cwd)) {
			try {
				const wt = worktreeOf(root);
				if (!wt.worktree) continue;
				// Per-root policy first: a withheld root is skipped without touching the main index's source lock.
				// The parent's disable yields `parent-disabled`, the worktree's own disable `worktree-disabled`.
				const parentPolicy = decide(wt.commonRoot, false);
				if (parentPolicy.allowed === false) { result.skipped.push({ worktree: root, reason: `the index policy withholds automatic seeding: ${reported(parentPolicy)}` }); continue; }
				const ownPolicy = decide(root, true);
				if (ownPolicy.allowed === false) { result.skipped.push({ worktree: root, reason: `the index policy withholds automatic seeding: ${reported(ownPolicy).replace("parent-disabled", "worktree-disabled")}` }); continue; }
				if (input.exists(join(root, ".codegraph"))) { result.skipped.push({ worktree: root, reason: "already has an index" }); continue; }
				// One index writer per worktree at a time: the copy plus its sync hold the package's lock, exactly as
				// an init or reindex does, so this never overlaps another session's work on the same tree.
				const attempt = input.lock?.acquire(root);
				if (attempt?.status === "busy") { result.skipped.push({ worktree: root, reason: "another session is writing this worktree's index" }); continue; }
				const adopt = attempt?.status === "acquired" ? attempt.adopt : () => {};
				try {
					// Another session may have completed an init between the outer check and this lock: overwriting its
					// index and then deleting it on a failed sync would destroy a finished index.
					if (input.exists(join(root, ".codegraph"))) { result.skipped.push({ worktree: root, reason: "already has an index" }); continue; }
					// The copy reads the source checkout's db: hold the source's own index lock across the copy, so a
					// concurrent init or sync of the main checkout cannot start while its database is being read. The
					// follow-up sync runs after this release: it writes the worktree, not the source.
					const source = input.lock?.acquire(wt.commonRoot, { kind: "sync" });
					if (source?.status === "busy") { result.skipped.push({ worktree: root, reason: "the main checkout's index is being written" }); continue; }
					let copied = false;
					let sourceVersion: string | undefined;
					try {
						// This seed now holds the package lock on the source, so the package's own busy state must not
						// block its copy (it would see its own lock and skip every worktree). The remaining hazard is an
						// external writer such as CodeGraph's own process: only its writer lock counts inside our lock.
						copied = seedWorktreeIndex({ worktree: root, commonRoot: wt.commonRoot, sourceBusy: (root0) => codegraphWritingIndex(root0) || (source === undefined && input.sourceBusy?.(root0) === true), copy: input.copy });
						// The source's recorded version is captured under this same lock: it describes the db being copied.
						sourceVersion = input.readSourceIndexVersion?.(wt.commonRoot);
					} finally {
						source?.release();
					}
					if (!copied) { result.skipped.push({ worktree: root, reason: "the seed copy failed" }); continue; }
					// The copy alone still carries the main checkout's data, so the worktree counts as seeded only after
					// the sync that reconciles it to this tree. Without a run callback nothing syncs (copy-only).
					if (input.run !== undefined) {
						let synced = false;
						try {
							synced = await input.run(["sync", "-q"], root, SYNC_TIMEOUT_MS, (pid, options) => {
								try { adopt(pid, options); } catch { /* recording the pid is never worth failing the sync */ }
							});
						} catch {
							synced = false;
						}
						if (!synced) {
							// The copied db is still the main checkout's: leaving it behind would make every later child
							// read stale data and skip preparation. Removing it restores a worktree that initializes fresh.
							try { rmSync(join(root, ".codegraph"), { recursive: true, force: true }); } catch { /* a leftover index is still the next session's problem, never a throw */ }
							result.skipped.push({ worktree: root, reason: "the seed sync failed" });
							continue;
						}
					}
					result.seeded.push(join(root, ".codegraph", "codegraph.db"));
					if (input.run !== undefined && sourceVersion !== undefined) input.writeIndexVersion?.(root, sourceVersion);
				} finally {
					attempt?.release();
				}
			} catch (error) {
				result.skipped.push({ worktree: root, reason: `unexpected: ${(error as Error).message}` });
			}
		}
		return result;
	} catch {
		return { seeded: [], skipped: [] };
	}
}
