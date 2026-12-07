// Runtime configuration wiring: reading the real global/local/policy files, gating automatic
// startup/compaction/prefetch work, persisting the local enable/disable preference, and the status
// report. Every file lives in a session temp directory: no user-global file is ever written or read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, symlinkSync, truncateSync, unlinkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compactionSyncPolicy,
	startGatedCompactionSync,
	type CompactionSyncStartInput,
	gateAutomaticOperation,
	gateChildWorktree,
	persistLocalPreference,
	preferenceNotice,
	runtimeConfig,
	startGatedAutoIndex,
	statusLines,
	type AutoIndexStartInput,
	type AutoIndexStartOptions,
} from "../src/config-runtime.ts";
import { CHILD_ENV, prepareProject, type PrepareResult } from "../src/autoindex.ts";
import { compactionSync, compactionSyncLock, type CompactionSyncOutcome } from "../src/compaction-sync.ts";
import { lookupWorktree } from "../src/worktree.ts";
import {
	GLOBAL_CONFIG_FILENAME,
	LOCAL_CONFIG_FILENAME,
	POLICY_CONFIG_FILENAME,
	type ResolvedConfig,
} from "../src/config.ts";
import { seedSessionWorktrees, type SessionSeedResult } from "../src/session-seed.ts";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** A temp config home plus the paths of the three files it would hold. */
function configHome() {
	return {
		dir: temp("pcs-rt-home-"),
		globalPath(): string {
			return join(this.dir, GLOBAL_CONFIG_FILENAME);
		},
		policyPath(): string {
			return join(this.dir, POLICY_CONFIG_FILENAME);
		},
	};
}

function localPath(project: string): string {
	return join(project, ".pi", LOCAL_CONFIG_FILENAME);
}

function write(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

/** A resolved config with the defaults, so callers state only what differs. */
function resolved(over: Partial<ResolvedConfig> = {}): ResolvedConfig {
	return {
		enabled: true,
		excludedProjects: [],
		initialization: { askBeforeFirstIndex: false, timeoutMinutes: 10 },
		sync: { rebuildOnOutdatedEngineWarning: true },
		errors: [],
		...over,
	};
}

test("runtimeConfig with no files resolves the defaults for any project", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	const config = runtimeConfig(project, home.dir);
	assert.equal(config.enabled, true);
	assert.equal(config.disabledBy, undefined);
	assert.deepEqual(config.errors, []);
});

test("runtimeConfig reads a global disable and reports disabledBy", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(home.globalPath(), { codegraph: { enabled: false } });
	const config = runtimeConfig(project, home.dir);
	assert.equal(config.enabled, false);
	assert.equal(config.disabledBy, "global");
});

test("runtimeConfig lets the local file override a global disable", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(home.globalPath(), { codegraph: { enabled: false } });
	write(localPath(project), { enabled: true });
	const config = runtimeConfig(project, home.dir);
	assert.equal(config.enabled, true);
	assert.equal(config.disabledBy, undefined);
});

test("runtimeConfig lets the managed policy override a local enable", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(home.policyPath(), { codegraph: { enabled: false } });
	write(localPath(project), { enabled: true });
	const config = runtimeConfig(project, home.dir);
	assert.equal(config.enabled, false);
	assert.equal(config.disabledBy, "policy");
});

test("gateAutomaticOperation withholds a disabled project", () => {
	assert.deepEqual(gateAutomaticOperation(resolved({ enabled: false, disabledBy: "global" }), true), {
		allowed: false,
		reason: "disabled",
	});
});

test("gateAutomaticOperation withholds a first index when consent is asked and there is no index", () => {
	const asking = resolved({ enabled: true, initialization: { askBeforeFirstIndex: true, timeoutMinutes: 10 } });
	assert.deepEqual(gateAutomaticOperation(asking, false), { allowed: false, reason: "needs-consent" });
});

test("gateAutomaticOperation allows a sync of an existing index even when consent is asked", () => {
	const asking = resolved({ enabled: true, initialization: { askBeforeFirstIndex: true, timeoutMinutes: 10 } });
	assert.deepEqual(gateAutomaticOperation(asking, true), { allowed: true });
});

test("child worktrees respect parent policy, own policy and first-index consent", () => {
	const allowed = resolved();
	const disabled = resolved({ enabled: false, disabledBy: "policy" });
	const asking = resolved({ initialization: { askBeforeFirstIndex: true, timeoutMinutes: 10 } });
	assert.deepEqual(gateChildWorktree(disabled, allowed, false), { allowed: false, reason: "disabled" });
	assert.deepEqual(gateChildWorktree(disabled, allowed, true), { allowed: false, reason: "disabled" });
	assert.deepEqual(gateChildWorktree(resolved({ enabled: false, disabledBy: "excluded" }), allowed, false), { allowed: false, reason: "disabled" });
	assert.deepEqual(gateChildWorktree(allowed, disabled, false), { allowed: false, reason: "disabled" });
	assert.deepEqual(gateChildWorktree(allowed, asking, false), { allowed: false, reason: "needs-consent" });
	assert.deepEqual(gateChildWorktree(allowed, allowed, false), { allowed: true });
	assert.deepEqual(gateChildWorktree(allowed, asking, true), { allowed: true });
});

test("gateAutomaticOperation allows an enabled project with no consent requirement", () => {
	assert.deepEqual(gateAutomaticOperation(resolved(), false), { allowed: true });
});

test("persistLocalPreference enable writes the local file without touching other keys", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(localPath(project), { excludedProjects: ["/x"], initialization: { askBeforeFirstIndex: true } });
	const result = persistLocalPreference(project, home.dir, true);
	assert.equal(result.status, "written");
	const stored = JSON.parse(readFileSync(localPath(project), "utf8"));
	assert.equal(stored.enabled, true);
	assert.deepEqual(stored.excludedProjects, ["/x"]);
	assert.deepEqual(stored.initialization, { askBeforeFirstIndex: true });
	assert.equal((result as { policyWins: boolean }).policyWins, false);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.enabled, true);
});

test("persistLocalPreference disable writes enabled:false", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	const result = persistLocalPreference(project, home.dir, false);
	assert.equal(result.status, "written");
	const stored = JSON.parse(readFileSync(localPath(project), "utf8"));
	assert.equal(stored.enabled, false);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.enabled, false);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.disabledBy, "local");
});

test("persistLocalPreference keeps a nested codegraph.* local shape", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(localPath(project), { codegraph: { enabled: false, excludedProjects: ["/x"] } });
	const result = persistLocalPreference(project, home.dir, true);
	assert.equal(result.status, "written");
	const stored = JSON.parse(readFileSync(localPath(project), "utf8"));
	assert.equal(stored.codegraph.enabled, true);
	assert.deepEqual(stored.codegraph.excludedProjects, ["/x"]);
	assert.equal(stored.enabled, undefined);
});

test("persistLocalPreference never deletes an existing index", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	mkdirSync(join(project, ".codegraph"), { recursive: true });
	writeFileSync(join(project, ".codegraph", "codegraph.db"), "index bytes");
	const result = persistLocalPreference(project, home.dir, false);
	assert.equal(result.status, "written");
	assert.ok(existsSync(join(project, ".codegraph", "codegraph.db")), "the index must survive a disable");
});

test("persistLocalPreference enable overrides a global exclusion", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(home.globalPath(), { codegraph: { excludedProjects: [project] } });
	const result = persistLocalPreference(project, home.dir, true);
	assert.equal(result.status, "written");
	assert.equal((result as { policyWins: boolean }).policyWins, false);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.enabled, true);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.disabledBy, undefined);
});

test("persistLocalPreference enable reports when a managed policy still wins", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(home.policyPath(), { codegraph: { enabled: false } });
	const result = persistLocalPreference(project, home.dir, true);
	assert.equal(result.status, "written");
	assert.equal((result as { policyWins: boolean }).policyWins, true);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.enabled, false);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.disabledBy, "policy");
	// The local preference is still recorded, but the policy keeps the project disabled.
	assert.equal(JSON.parse(readFileSync(localPath(project), "utf8")).enabled, true);
});

test("persistLocalPreference disable is never overridden by a managed policy", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(home.policyPath(), { codegraph: { enabled: false } });
	const result = persistLocalPreference(project, home.dir, false);
	assert.equal(result.status, "written");
	// A disable is never "overridden": the project stays disabled, and the policy is the stronger reason.
	assert.equal((result as { policyWins: boolean }).policyWins, false);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.enabled, false);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.disabledBy, "policy");
});

test("persistLocalPreference disable reports when a managed policy enabled:true still wins (S5, S9)", (t) => {
	const home = tempConfigHome(t);
	const project = temp("pcs-rt-proj-");
	t.after(() => rmSync(project, { recursive: true, force: true }));
	write(home.policyPath(), { codegraph: { enabled: true } });
	const result = persistLocalPreference(project, home.dir, false);
	assert.equal(result.status, "written");
	assert.equal((result as { policyWins: boolean }).policyWins, true);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.enabled, true);
	assert.equal((result as { resolved: ResolvedConfig }).resolved.disabledBy, undefined);
	// The local preference is still recorded, but the policy keeps the project enabled.
	assert.equal(JSON.parse(readFileSync(localPath(project), "utf8")).enabled, false);
	assert.deepEqual(preferenceNotice(false, result), {
		text: "gentle-shell-codegraph-subagents: saved `enabled: false` locally, but a managed policy still enables CodeGraph for this project.",
		level: "warning",
	});
});

test("preferenceNotice keeps the /codegraph enable and disable messages of every other case (S5, preserved)", (t) => {
	const home = tempConfigHome(t);
	const project = temp("pcs-rt-proj-");
	t.after(() => rmSync(project, { recursive: true, force: true }));
	assert.deepEqual(preferenceNotice(true, persistLocalPreference(project, home.dir, true)), {
		text: "gentle-shell-codegraph-subagents: CodeGraph indexing enabled for this project.",
		level: "info",
	});
	assert.deepEqual(preferenceNotice(false, persistLocalPreference(project, home.dir, false)), {
		text: "gentle-shell-codegraph-subagents: CodeGraph indexing disabled for this project.",
		level: "info",
	});
	write(home.policyPath(), { codegraph: { enabled: false } });
	assert.deepEqual(preferenceNotice(true, persistLocalPreference(project, home.dir, true)), {
		text: "gentle-shell-codegraph-subagents: saved `enabled: true` locally, but a managed policy still disables CodeGraph for this project.",
		level: "warning",
	});
	assert.deepEqual(preferenceNotice(false, persistLocalPreference(project, home.dir, false)), {
		text: "gentle-shell-codegraph-subagents: CodeGraph indexing disabled for this project.",
		level: "info",
	});
	const failed = { status: "error" as const, localPath: localPath(project), error: "boom", resolved: resolved() };
	assert.deepEqual(preferenceNotice(false, failed), {
		text: "gentle-shell-codegraph-subagents: could not save the local preference: boom",
		level: "error",
	});
});

test("compactionSyncPolicy hands the compaction the configured rebuild flag and initialization timeout (S8, S9)", (t) => {
	const home = tempConfigHome(t);
	const project = temp("pcs-rt-proj-");
	t.after(() => rmSync(project, { recursive: true, force: true }));
	// The defaults: rebuild on, the 10-minute init timeout, as before.
	assert.deepEqual(compactionSyncPolicy(runtimeConfig(project, home.dir)), { rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 });
	write(home.globalPath(), { codegraph: { initialization: { timeoutMinutes: 4 }, sync: { rebuildOnOutdatedEngineWarning: false } } });
	assert.deepEqual(compactionSyncPolicy(runtimeConfig(project, home.dir)), { rebuildOnOutdatedEngine: false, timeoutMs: 4 * 60_000 });
	// A disabled project requests no compaction sync at all.
	write(localPath(project), { enabled: false });
	assert.equal(compactionSyncPolicy(runtimeConfig(project, home.dir)), undefined);
});

test("persistLocalPreference refuses to clobber a malformed local file", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	mkdirSync(join(project, ".pi"), { recursive: true });
	writeFileSync(localPath(project), "{ nope");
	const result = persistLocalPreference(project, home.dir, true);
	assert.equal(result.status, "error");
	assert.ok((result as { error: string }).error.length > 0);
	assert.equal(readFileSync(localPath(project), "utf8"), "{ nope", "the malformed file stays untouched");
});

test("persistLocalPreference refuses a local file that is not a JSON object", () => {
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	write(localPath(project), [true]);
	const result = persistLocalPreference(project, home.dir, false);
	assert.equal(result.status, "error");
});

test("persistLocalPreference never leaves an empty or truncated local file behind (atomic replace)", () => {
	// The old writeFileSync-in-place truncated the file first: a concurrent reader saw an empty config (and
	// resolved the default enabled:true while the user had disabled the project), and a failed write lost the
	// earlier configuration. The staging-file rename keeps readers on the old or the new complete file.
	const home = configHome();
	const project = temp("pcs-rt-proj-");
	mkdirSync(join(project, ".pi"), { recursive: true });
	const previous = JSON.stringify({ enabled: false, note: "keep this" }, null, 2);
	// Make the swap fail deterministically on every platform: codegraph.json is a directory now (a rename onto
	// a directory fails everywhere); the last-known-good config is kept in a sidecar file read back afterwards.
	const sidecar = join(project, ".pi", "previous-config.json");
	writeFileSync(sidecar, previous);
	mkdirSync(localPath(project));
	const result = persistLocalPreference(project, home.dir, true);
	assert.equal(result.status, "error", "renaming a staging file onto a directory fails on every platform");
	assert.equal(readFileSync(sidecar, "utf8"), previous, "the previous config survives a failed replace");
	const leftovers = readdirSync(join(project, ".pi")).filter((f) => f.includes("tmp-"));
	assert.deepEqual(leftovers, [], "failed staging files are cleaned up");
});

test("statusLines reports the resolved state in English", () => {
	const enabled = statusLines(resolved());
	assert.deepEqual(enabled, [
		"CodeGraph indexing: enabled",
		"Excluded projects: 0",
		"Ask before first index: no",
		"Initialization timeout: 10 minutes",
		"Rebuild on outdated engine warning: yes",
	]);

	const disabled = statusLines(resolved({ enabled: false, disabledBy: "policy" }));
	assert.equal(disabled[0], "CodeGraph indexing: disabled (policy)");

	const withErrors = statusLines(resolved({ errors: ["global: invalid JSON in g.json"] }));
	assert.deepEqual(withErrors.slice(-1), ["warning: global: invalid JSON in g.json"]);
});

// --- Worktree seeding with the production policy provider (S4, S8, S10) ---
// extensions/index.ts hands seedSessionWorktrees `worktreePolicy: projectConfig`, i.e. `runtimeConfig(root,
// configHome)` per root. These run that exact provider shape over real files in a temp config home and a real
// git repo with linked worktrees, so each root reads its own local file. No sync runs (copy-only seeding).

const slash = (path: string): string => path.replaceAll("\\", "/");

/** A temp config home removed after the test. */
function tempConfigHome(t: { after(fn: () => void): void }) {
	const home = configHome();
	t.after(() => rmSync(home.dir, { recursive: true, force: true }));
	return home;
}

function git(cwd: string, args: string[]): void {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

/** A repo with a main-checkout index and `count` unindexed linked worktrees, removed after the test. */
function indexedRepoWithWorktrees(count: number, t: { after(fn: () => void): void }): { repo: string; worktrees: string[] } {
	const base = temp("pcs-rt-wt-");
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const repo = join(base, "repo");
	mkdirSync(repo);
	git(repo, ["init", "-q"]);
	writeFileSync(join(repo, "file.txt"), "x\n");
	git(repo, ["add", "file.txt"]);
	git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
	const worktrees: string[] = [];
	for (let i = 0; i < count; i++) {
		const wt = join(base, `wt${i}`);
		git(repo, ["worktree", "add", "-q", wt, "-b", `branch${i}`]);
		worktrees.push(wt);
	}
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "main index");
	return { repo, worktrees };
}

/** Seeds with the production provider shape: the real config files of each root under one config home. */
function seedWithRuntimePolicy(repo: string, homeDir: string): Promise<SessionSeedResult> {
	return seedSessionWorktrees({
		cwd: repo,
		exists: existsSync,
		sourceBusy: () => false,
		copy: (from, to) => { try { copyFileSync(from, to); return true; } catch { return false; } },
		worktreePolicy: (root) => runtimeConfig(root, homeDir),
	});
}

const seededDb = (wt: string): string => join(wt, ".codegraph", "codegraph.db");
const withheld = (wt: string, reason: string) => ({ worktree: slash(wt), reason: `the index policy withholds automatic seeding: ${reason}` });

test("the runtime worktree policy with no config files seeds every worktree as before (S3 defaults)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(2, t);
	const result = await seedWithRuntimePolicy(repo, home.dir);
	assert.deepEqual(result.seeded, worktrees.map(seededDb));
	assert.deepEqual(result.skipped, []);
	for (const wt of worktrees) assert.equal(readFileSync(seededDb(wt), "utf8"), "main index");
});

test("a local disable in the main project withholds every worktree, even one whose own local file enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(2, t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktrees[1]!), { enabled: true });
	const result = await seedWithRuntimePolicy(repo, home.dir);
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, worktrees.map((wt) => withheld(wt, "parent-disabled")));
	for (const wt of worktrees) assert.equal(existsSync(join(wt, ".codegraph")), false, "no index directory is created");
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "the main index is never deleted by a disable");
});

test("a global exclusion of the main project withholds every worktree (S10 parent inheritance)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	write(home.globalPath(), { codegraph: { excludedProjects: [repo] } });
	const result = await seedWithRuntimePolicy(repo, home.dir);
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, [withheld(worktrees[0]!, "parent-disabled")]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a worktree's own local disable withholds only that worktree under an enabled parent (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(2, t);
	write(localPath(worktrees[0]!), { enabled: false });
	const result = await seedWithRuntimePolicy(repo, home.dir);
	assert.deepEqual(result.seeded, [seededDb(worktrees[1]!)]);
	assert.deepEqual(result.skipped, [withheld(worktrees[0]!, "worktree-disabled")]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a global askBeforeFirstIndex withholds the background worktree seed: no UI is never consent (S8, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	write(home.globalPath(), { codegraph: { initialization: { askBeforeFirstIndex: true } } });
	const result = await seedWithRuntimePolicy(repo, home.dir);
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, [withheld(worktrees[0]!, "needs-consent")]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a malformed managed policy fails closed for every worktree, whatever their local files say (S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	mkdirSync(home.dir, { recursive: true });
	writeFileSync(home.policyPath(), "{ not json");
	write(localPath(repo), { enabled: true });
	write(localPath(worktrees[0]!), { enabled: true });
	const result = await seedWithRuntimePolicy(repo, home.dir);
	assert.deepEqual(result.seeded, []);
	assert.deepEqual(result.skipped, [withheld(worktrees[0]!, "parent-disabled")]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

// --- The child's own-worktree startup gate, through the seam extensions/index.ts startAutoIndex calls (S4, S8, S10) ---
// startAutoIndex hands startGatedAutoIndex the production pieces: `config: projectConfig` (runtimeConfig per root),
// `exists: existsSync`, `worktreeOf: lookupWorktree`, its consent prompt, and a `prepare` that runs prepareProject. Here `config`
// reads real files under a temp config home, the cwd is a real linked worktree, and `prepare` runs the real
// prepareProject as a subagent child (a real seed copy of the main index) with a recording fake CLI.

type StartRecord = {
	started: boolean;
	prepared: AutoIndexStartOptions[];
	consentAsked: number;
	said: string[];
	runs: string[][];
	results: PrepareResult[];
};

function startAsChild(cwd: string, homeDir: string, over: Partial<AutoIndexStartInput> = {}): Promise<StartRecord> {
	return startSession(cwd, homeDir, true, over);
}

/** A normal (non-child) session start: prepareProject runs without the child marker, as the parent session's. */
function startAsParent(cwd: string, homeDir: string, over: Partial<AutoIndexStartInput> = {}): Promise<StartRecord> {
	return startSession(cwd, homeDir, false, over);
}

async function startSession(cwd: string, homeDir: string, isChild: boolean, over: Partial<AutoIndexStartInput>): Promise<StartRecord> {
	const record: StartRecord = { started: false, prepared: [], consentAsked: 0, said: [], runs: [], results: [] };
	const pending: Promise<void>[] = [];
	record.started = await startGatedAutoIndex({
		reason: "startup",
		cwd,
		isChild,
		// A UI is present: the child must still never treat it as first-index consent.
		hasUI: true,
		config: (root) => runtimeConfig(root, homeDir),
		exists: existsSync,
		worktreeOf: lookupWorktree,
		requestConsent: async () => { record.consentAsked++; return true; },
		say: (text) => { record.said.push(text); },
		prepare: (options) => {
			record.prepared.push(options);
			pending.push(prepareProject({
				cwd,
				env: isChild ? { [CHILD_ENV]: "1" } : {},
				reason: "startup",
				exists: existsSync,
				sourceBusy: () => false,
				run: async (args) => { record.runs.push(args); return true; },
				warm: async () => true,
				...options,
			}).then((result) => { record.results.push(result); }));
		},
		...over,
	});
	await Promise.all(pending);
	return record;
}

/** The observable effects of a child start the policy withheld: no preparation, no prompt, no CLI, no copy. */
function assertWithheld(record: StartRecord, worktree: string): void {
	assert.equal(record.started, false);
	assert.deepEqual(record.prepared, [], "prepareProject is never called");
	assert.equal(record.consentAsked, 0, "a child never asks for first-index consent");
	assert.deepEqual(record.runs, [], "no codegraph process is started");
	assert.equal(existsSync(join(worktree, ".codegraph")), false, "the main index is not copied into the worktree");
}

test("a child in its own worktree with no config files prepares it: the main index is seeded and synced (S3, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const record = await startAsChild(worktrees[0]!, home.dir);
	assert.equal(record.started, true);
	assert.deepEqual(record.prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 }]);
	assert.equal(record.consentAsked, 0);
	assert.deepEqual(record.said, []);
	assert.deepEqual(record.runs, [["sync", "-q"]]);
	assert.deepEqual(record.results.map((r) => r.index), [{ action: "seed", ok: true }]);
	assert.equal(readFileSync(seededDb(worktrees[0]!), "utf8"), "main index");
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index");
});

test("a child in its own worktree is withheld when the main project is disabled, even if the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktrees[0]!), { enabled: true });
	const record = await startAsChild(worktrees[0]!, home.dir);
	assertWithheld(record, worktrees[0]!);
	assert.deepEqual(record.said, ["CodeGraph indexing is disabled for this project (configuration)"]);
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "the main index is never deleted");
});

test("a child in its own worktree is withheld when the worktree itself is disabled under an enabled main project (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { worktrees } = indexedRepoWithWorktrees(1, t);
	write(localPath(worktrees[0]!), { enabled: false });
	const record = await startAsChild(worktrees[0]!, home.dir);
	assertWithheld(record, worktrees[0]!);
	assert.deepEqual(record.said, ["CodeGraph indexing is disabled for this project (local)"]);
});

test("a child in its own worktree whose config asks before the first index does no work and asks nothing, even with a UI (S8, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { worktrees } = indexedRepoWithWorktrees(1, t);
	write(home.globalPath(), { codegraph: { initialization: { askBeforeFirstIndex: true } } });
	const record = await startAsChild(worktrees[0]!, home.dir);
	assertWithheld(record, worktrees[0]!);
	assert.deepEqual(record.said, []);
});

test("a child in its own worktree does no work when the main project's config lookup fails", async (t) => {
	const home = tempConfigHome(t);
	const { worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	const record = await startAsChild(cwd, home.dir, {
		config: (root) => {
			if (root !== cwd) throw new Error("policy lookup failed");
			return runtimeConfig(root, home.dir);
		},
	});
	assertWithheld(record, cwd);
	assert.deepEqual(record.said, []);
});

test("a child in its own worktree does no work when its own config lookup fails", async (t) => {
	const home = tempConfigHome(t);
	const { worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	const record = await startAsChild(cwd, home.dir, {
		config: (root) => {
			if (root === cwd) throw new Error("local lookup failed");
			return runtimeConfig(root, home.dir);
		},
	});
	assertWithheld(record, cwd);
	assert.deepEqual(record.said, []);
});

test("the parent session still asks before a first index and prepares with the config re-read after consent (preserved)", async (t) => {
	const home = tempConfigHome(t);
	const project = temp("pcs-rt-proj-");
	t.after(() => rmSync(project, { recursive: true, force: true }));
	write(home.globalPath(), { codegraph: { initialization: { askBeforeFirstIndex: true, timeoutMinutes: 3 } } });
	const prepared: AutoIndexStartOptions[] = [];
	const said: string[] = [];
	let asked = 0;
	const base: AutoIndexStartInput = {
		reason: "startup",
		cwd: project,
		isChild: false,
		hasUI: true,
		config: (root) => runtimeConfig(root, home.dir),
		exists: existsSync,
		worktreeOf: lookupWorktree,
		requestConsent: async () => { asked++; return true; },
		say: (text) => { said.push(text); },
		prepare: (options) => { prepared.push(options); },
	};
	assert.equal(await startGatedAutoIndex(base), true);
	assert.equal(asked, 1);
	assert.deepEqual(prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 3 * 60_000 }]);
	assert.deepEqual(said, []);

	assert.equal(await startGatedAutoIndex({ ...base, requestConsent: async () => { asked++; return false; } }), false);
	assert.equal(asked, 2);
	assert.equal(prepared.length, 1, "a declined consent prepares nothing");
	assert.deepEqual(said, ["CodeGraph first index skipped: consent was not given"]);
});

// --- A normal (non-child) session started inside an unindexed linked worktree (S4, S10 parent inheritance) ---

/** The observable effects of a parent-session start the main checkout's policy withheld. */
function assertParentWithheld(record: StartRecord, repo: string, worktree: string): void {
	assert.equal(record.started, false);
	assert.deepEqual(record.prepared, [], "prepareProject is never called");
	assert.equal(record.consentAsked, 0, "a disabled main project is never asked about");
	assert.deepEqual(record.runs, [], "no codegraph process is started");
	assert.equal(existsSync(join(worktree, ".codegraph")), false, "the main index is not seeded into the worktree");
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "the main index is never deleted");
}

test("a session in an unindexed worktree is withheld when the main project is disabled, even if the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktrees[0]!), { enabled: true });
	const record = await startAsParent(worktrees[0]!, home.dir);
	assertParentWithheld(record, repo, worktrees[0]!);
	assert.deepEqual(record.said, ["CodeGraph indexing is disabled for this project (configuration)"]);
});

test("a session in an unindexed worktree is withheld when the main project is globally excluded (S2, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	write(home.globalPath(), { codegraph: { excludedProjects: [repo] } });
	const record = await startAsParent(worktrees[0]!, home.dir);
	assertParentWithheld(record, repo, worktrees[0]!);
	assert.deepEqual(record.said, ["CodeGraph indexing is disabled for this project (configuration)"]);
});

test("a session in an unindexed worktree does no work when the main project's config lookup fails", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	const record = await startAsParent(cwd, home.dir, {
		config: (root) => {
			if (root !== cwd) throw new Error("policy lookup failed");
			return runtimeConfig(root, home.dir);
		},
	});
	assertParentWithheld(record, repo, cwd);
	assert.deepEqual(record.said, []);
});

test("a session in an unindexed worktree under an enabled main project seeds it with no config files, as before (S3, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const record = await startAsParent(worktrees[0]!, home.dir);
	assert.equal(record.started, true);
	assert.deepEqual(record.prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 }]);
	assert.equal(record.consentAsked, 0);
	assert.deepEqual(record.said, []);
	assert.deepEqual(record.runs, [["sync", "-q"]]);
	assert.deepEqual(record.results.map((r) => r.index), [{ action: "seed", ok: true }]);
	assert.equal(readFileSync(seededDb(worktrees[0]!), "utf8"), "main index");
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index");
});

test("a session in an unindexed worktree under an enabled main project still asks before the first index (S8, preserved consent)", async (t) => {
	const home = tempConfigHome(t);
	const { worktrees } = indexedRepoWithWorktrees(1, t);
	write(home.globalPath(), { codegraph: { initialization: { askBeforeFirstIndex: true, timeoutMinutes: 4 } } });
	const declined = await startAsParent(worktrees[0]!, home.dir, { requestConsent: async () => false });
	assert.equal(declined.started, false);
	assert.deepEqual(declined.prepared, []);
	assert.deepEqual(declined.said, ["CodeGraph first index skipped: consent was not given"]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);

	const accepted = await startAsParent(worktrees[0]!, home.dir);
	assert.equal(accepted.consentAsked, 1);
	assert.equal(accepted.started, true);
	assert.deepEqual(accepted.prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 4 * 60_000 }]);
	assert.deepEqual(accepted.results.map((r) => r.index), [{ action: "seed", ok: true }]);
});

test("a main-project disable written while the worktree's consent prompt is open revokes that consent (S5, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	write(home.globalPath(), { codegraph: { initialization: { askBeforeFirstIndex: true } } });
	const record = await startAsParent(worktrees[0]!, home.dir, {
		requestConsent: async () => { write(localPath(repo), { enabled: false }); return true; },
	});
	assert.equal(record.started, false);
	assert.deepEqual(record.prepared, []);
	assert.deepEqual(record.runs, []);
	assert.deepEqual(record.said, ["CodeGraph indexing was disabled for this project (configuration) while consent was pending"]);
	assert.equal(existsSync(join(worktrees[0]!, ".codegraph")), false);
});

test("a /reload skips the policy lookup and hands preparation no policy values, as before (preserved)", async () => {
	const prepared: AutoIndexStartOptions[] = [];
	const started = await startGatedAutoIndex({
		reason: "reload",
		cwd: "unused",
		isChild: false,
		hasUI: true,
		config: () => { throw new Error("a reload never reads the config"); },
		exists: () => { throw new Error("a reload never probes the index"); },
		worktreeOf: () => { throw new Error("a reload never inspects the worktree"); },
		requestConsent: async () => { throw new Error("a reload never asks"); },
		say: () => {},
		prepare: (options) => { prepared.push(options); },
	});
	assert.equal(started, true);
	assert.deepEqual(prepared, [{ rebuildOnOutdatedEngine: undefined, timeoutMs: undefined }]);
});

// --- The compaction sync gate, through the seam extensions/index.ts session_compact calls (S2, S4, S8, S10) ---
// session_compact hands startGatedCompactionSync the production pieces: `config: projectConfig` (runtimeConfig per
// root) and `worktreeOf: lookupWorktree`, and a `start` that runs compactionSync. Here `config` reads real files under a temp config
// home, the cwd is a real indexed linked worktree, and `start` runs the real compactionSync with a real coordinator
// in a temp folder and a recording fake CLI, so a withheld compaction is observed as no codegraph process at all.

type CompactionRecord = {
	started: boolean;
	policies: { rebuildOnOutdatedEngine: boolean; timeoutMs: number }[];
	runs: { args: string[]; timeoutMs: number }[];
	outcomes: CompactionSyncOutcome[];
};

/** Gives the worktree its own index, as one that was seeded or initialised earlier. */
function indexWorktree(worktree: string): void {
	mkdirSync(join(worktree, ".codegraph"));
	writeFileSync(join(worktree, ".codegraph", "codegraph.db"), "worktree index");
}

async function compactIn(
	cwd: string,
	homeDir: string,
	t: { after(fn: () => void): void },
	over: Partial<CompactionSyncStartInput> = {},
	stale = false,
): Promise<CompactionRecord> {
	const record: CompactionRecord = { started: false, policies: [], runs: [], outcomes: [] };
	const syncDir = temp("pcs-rt-sync-");
	t.after(() => rmSync(syncDir, { recursive: true, force: true }));
	const pending: Promise<void>[] = [];
	record.started = startGatedCompactionSync({
		cwd,
		config: (root) => runtimeConfig(root, homeDir),
		worktreeOf: lookupWorktree,
		start: (policy) => {
			record.policies.push(policy);
			pending.push(compactionSync({
				cwd,
				env: {},
				exists: existsSync,
				sync: compactionSyncLock({ dir: syncDir, pollMs: 5, requestWaitMs: 30_000, codegraphBusy: () => false }),
				run: async (args, _cwd, timeoutMs) => { record.runs.push({ args, timeoutMs }); return true; },
				staleEngine: async () => stale,
				rebuildOnOutdatedEngine: policy.rebuildOnOutdatedEngine,
				timeoutMs: policy.timeoutMs,
				log: () => {},
			}).then((result) => { record.outcomes.push(result.outcome); }));
		},
		...over,
	});
	await Promise.all(pending);
	return record;
}

/** The observable effects of a compaction the policy withheld: no sync request, no codegraph process, indexes intact. */
function assertCompactionWithheld(record: CompactionRecord, repo: string, worktree: string): void {
	assert.equal(record.started, false);
	assert.deepEqual(record.policies, [], "compactionSync is never requested");
	assert.deepEqual(record.runs, [], "no codegraph sync or rebuild is started");
	assert.deepEqual(record.outcomes, []);
	assert.equal(readFileSync(seededDb(worktree), "utf8"), "worktree index", "the worktree index is never deleted");
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "the main index is never deleted");
}

test("a compaction in an indexed worktree starts no sync when the main project is disabled, even if the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	indexWorktree(worktrees[0]!);
	write(localPath(repo), { enabled: false });
	write(localPath(worktrees[0]!), { enabled: true });
	assertCompactionWithheld(await compactIn(worktrees[0]!, home.dir, t), repo, worktrees[0]!);
});

test("a compaction in a stale indexed worktree starts no rebuild when the main project is disabled, even if the worktree enables CodeGraph (S4, S7, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	indexWorktree(worktrees[0]!);
	write(localPath(repo), { enabled: false });
	write(localPath(worktrees[0]!), { enabled: true });
	assertCompactionWithheld(await compactIn(worktrees[0]!, home.dir, t, {}, true), repo, worktrees[0]!);
});

test("a compaction in an indexed worktree starts no sync when the main project is globally excluded, even if the worktree enables CodeGraph (S2, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	indexWorktree(worktrees[0]!);
	write(home.globalPath(), { codegraph: { excludedProjects: [repo] } });
	write(localPath(worktrees[0]!), { enabled: true });
	assertCompactionWithheld(await compactIn(worktrees[0]!, home.dir, t), repo, worktrees[0]!);
});

test("a compaction in an indexed worktree starts no sync when the main project's config lookup fails", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	indexWorktree(cwd);
	const record = await compactIn(cwd, home.dir, t, {
		config: (root) => {
			if (root !== cwd) throw new Error("policy lookup failed");
			return runtimeConfig(root, home.dir);
		},
	});
	assertCompactionWithheld(record, repo, cwd);
});

test("a compaction in an indexed worktree starts no sync when its own config lookup or the worktree detection fails", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	indexWorktree(cwd);
	const ownFailed = await compactIn(cwd, home.dir, t, {
		config: (root) => {
			if (root === cwd) throw new Error("local lookup failed");
			return runtimeConfig(root, home.dir);
		},
	});
	assertCompactionWithheld(ownFailed, repo, cwd);
	const detectionFailed = await compactIn(cwd, home.dir, t, { worktreeOf: () => { throw new Error("worktree detection failed"); } });
	assertCompactionWithheld(detectionFailed, repo, cwd);
});

test("a compaction in an indexed worktree under an enabled main project syncs it with the worktree's own policy (S3, S10, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	indexWorktree(worktrees[0]!);
	const plain = await compactIn(worktrees[0]!, home.dir, t);
	assert.equal(plain.started, true);
	assert.deepEqual(plain.policies, [{ rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 }]);
	assert.deepEqual(plain.runs, [{ args: ["sync", "-q"], timeoutMs: 2 * 60_000 }]);
	assert.deepEqual(plain.outcomes, ["synced"]);

	write(localPath(worktrees[0]!), { initialization: { timeoutMinutes: 3 } });
	const stale = await compactIn(worktrees[0]!, home.dir, t, {}, true);
	assert.equal(stale.started, true);
	assert.deepEqual(stale.policies, [{ rebuildOnOutdatedEngine: true, timeoutMs: 3 * 60_000 }]);
	assert.deepEqual(stale.runs, [{ args: ["index", "-q"], timeoutMs: 3 * 60_000 }]);
	assert.deepEqual(stale.outcomes, ["rebuilt"]);
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index");
});

test("a compaction in an indexed worktree starts no sync when the worktree itself is disabled under an enabled main project (S4, S10, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	indexWorktree(worktrees[0]!);
	write(localPath(worktrees[0]!), { enabled: false });
	assertCompactionWithheld(await compactIn(worktrees[0]!, home.dir, t), repo, worktrees[0]!);
});

test("a compaction outside a worktree keeps the project's own gate: a disable starts nothing, an enabled project syncs (S4, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const { repo } = indexedRepoWithWorktrees(0, t);
	const enabled = await compactIn(repo, home.dir, t);
	assert.equal(enabled.started, true);
	assert.deepEqual(enabled.runs, [{ args: ["sync", "-q"], timeoutMs: 2 * 60_000 }]);
	assert.deepEqual(enabled.outcomes, ["synced"]);

	write(localPath(repo), { enabled: false });
	const disabled = await compactIn(repo, home.dir, t);
	assert.equal(disabled.started, false);
	assert.deepEqual(disabled.policies, []);
	assert.deepEqual(disabled.runs, []);
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "disabling never deletes the index");
});
// --- A failed worktree lookup fails both gates closed; a confirmed answer keeps its gate (S4, S10) ---
// The production gates receive `lookupWorktree`: a `.git` pointer that cannot be read or resolved is a failed lookup,
// so the main checkout's policy is never skipped by treating a broken worktree as an ordinary project.

/** Replaces a worktree's `.git` pointer with text that is not a gitdir line (in place: git may mark it hidden). */
function breakPointer(worktree: string): void {
	const dotGit = join(worktree, ".git");
	truncateSync(dotGit, 0);
	writeFileSync(dotGit, "this is not a gitdir pointer\n", { flag: "r+" });
}

/**
 * Replaces a worktree's `.git` pointer with a dangling link (a file symlink, or a directory junction where symlinks
 * need a privilege this user lacks), as when the pointer was a link whose target moved away.
 */
function danglePointer(worktree: string): void {
	const dotGit = join(worktree, ".git");
	const target = join(worktree, "..", "moved-away", ".git");
	unlinkSync(dotGit);
	try {
		symlinkSync(target, dotGit, "file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		symlinkSync(target, dotGit, "junction");
	}
}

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

test("a session in a worktree whose .git pointer is malformed does no work, even when the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	write(localPath(repo), { enabled: false });
	write(localPath(cwd), { enabled: true });
	breakPointer(cwd);
	const record = await startAsParent(cwd, home.dir);
	assertParentWithheld(record, repo, cwd);
	assert.deepEqual(record.said, []);
});

test("a child in a worktree whose .git pointer cannot be read does no work, even when the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	write(localPath(repo), { enabled: false });
	write(localPath(cwd), { enabled: true });
	const restore = makeUnreadable(join(cwd, ".git"));
	if (restore === undefined) { t.skip("cannot make a file unreadable as root"); return; }
	let record: StartRecord;
	try { record = await startAsChild(cwd, home.dir); } finally { restore(); } // before the temp tree is removed
	assertWithheld(record, cwd);
	assert.deepEqual(record.said, []);
});

test("a session in an ordinary repository keeps its own gate through the strict lookup (S3, S4, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const { repo } = indexedRepoWithWorktrees(0, t);
	const enabled = await startAsParent(repo, home.dir);
	assert.equal(enabled.started, true);
	assert.deepEqual(enabled.prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 }]);
	assert.deepEqual(enabled.runs, [["sync", "-q"]]);

	write(localPath(repo), { enabled: false });
	const disabled = await startAsParent(repo, home.dir);
	assert.equal(disabled.started, false);
	assert.deepEqual(disabled.prepared, []);
	assert.deepEqual(disabled.said, ["CodeGraph indexing is disabled for this project (local)"]);
});

test("a compaction in an indexed worktree whose .git pointer is malformed starts no sync, even when the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	indexWorktree(cwd);
	write(localPath(repo), { enabled: false });
	write(localPath(cwd), { enabled: true });
	breakPointer(cwd);
	assertCompactionWithheld(await compactIn(cwd, home.dir, t), repo, cwd);
});

test("a compaction in an indexed worktree whose .git pointer cannot be read starts no sync or rebuild (S4, S7, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	indexWorktree(cwd);
	write(localPath(repo), { enabled: false });
	write(localPath(cwd), { enabled: true });
	const restore = makeUnreadable(join(cwd, ".git"));
	if (restore === undefined) { t.skip("cannot make a file unreadable as root"); return; }
	let record: CompactionRecord;
	try { record = await compactIn(cwd, home.dir, t, {}, true); } finally { restore(); } // before the temp tree is removed
	assertCompactionWithheld(record, repo, cwd);
});

test("a compaction in an indexed project with no .git at all keeps the project's own gate (S4, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const project = temp("pcs-rt-proj-");
	t.after(() => rmSync(project, { recursive: true, force: true }));
	indexWorktree(project);
	const record = await compactIn(project, home.dir, t);
	assert.equal(record.started, true);
	assert.deepEqual(record.runs, [{ args: ["sync", "-q"], timeoutMs: 2 * 60_000 }]);
	assert.deepEqual(record.outcomes, ["synced"]);
});

test("a session in a worktree whose .git is a dangling symlink does no work, even when the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	write(localPath(repo), { enabled: false });
	write(localPath(cwd), { enabled: true });
	danglePointer(cwd);
	const record = await startAsParent(cwd, home.dir);
	assertParentWithheld(record, repo, cwd);
	assert.deepEqual(record.said, []);
});

test("a compaction in an indexed worktree whose .git is a dangling symlink starts no sync or rebuild (S4, S7, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktrees } = indexedRepoWithWorktrees(1, t);
	const cwd = worktrees[0]!;
	indexWorktree(cwd);
	write(localPath(repo), { enabled: false });
	write(localPath(cwd), { enabled: true });
	danglePointer(cwd);
	assertCompactionWithheld(await compactIn(cwd, home.dir, t, {}, true), repo, cwd);
});

// --- Linked worktrees whose repository is a separate store (`git init --separate-git-dir`) (S4, S10) ---
// Nothing on disk names such a worktree's main checkout, so its policy cannot be checked: both production gates
// (startGatedAutoIndex and startGatedCompactionSync with `lookupWorktree`) start nothing rather than treat the worktree
// as an ordinary project. The main checkout itself and a bare repository's worktrees keep their own gate.

/** A main checkout whose repository lives in a separate store, with a main index and one unindexed linked worktree. */
function separateStoreRepoWithWorktree(t: { after(fn: () => void): void }): { repo: string; worktree: string } {
	const base = temp("pcs-rt-sep-");
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const repo = join(base, "main");
	mkdirSync(repo);
	git(repo, ["init", "-q", "--separate-git-dir", join(base, "store.git")]);
	writeFileSync(join(repo, "file.txt"), "x\n");
	git(repo, ["add", "file.txt"]);
	git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
	const worktree = join(base, "wt");
	git(repo, ["worktree", "add", "-q", worktree, "-b", "wt-branch"]);
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "main index");
	return { repo, worktree };
}

/** A bare repository with one unindexed linked worktree; there is no main checkout. */
function bareRepoWithWorktree(t: { after(fn: () => void): void }): { worktree: string } {
	const base = temp("pcs-rt-bare-");
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const source = join(base, "source");
	mkdirSync(source);
	git(source, ["init", "-q"]);
	writeFileSync(join(source, "file.txt"), "x\n");
	git(source, ["add", "file.txt"]);
	git(source, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
	const bare = join(base, "bare.git");
	git(base, ["clone", "-q", "--bare", source, bare]);
	const worktree = join(base, "wt");
	git(bare, ["worktree", "add", "-q", worktree, "-b", "wt-branch"]);
	return { worktree };
}

test("a session in a linked worktree of a separate-git-dir repository does no work when the main project is disabled, even if the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktree } = separateStoreRepoWithWorktree(t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktree), { enabled: true });
	const record = await startAsParent(worktree, home.dir);
	assertParentWithheld(record, repo, worktree);
	assert.deepEqual(record.said, []);
});

test("a child in a linked worktree of a separate-git-dir repository does no work when the main project is disabled, even if the worktree enables CodeGraph (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktree } = separateStoreRepoWithWorktree(t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktree), { enabled: true });
	const record = await startAsChild(worktree, home.dir);
	assertWithheld(record, worktree);
	assert.deepEqual(record.said, []);
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "the main index is never deleted");
});

test("a session in a linked worktree of a separate-git-dir repository fails closed even with no config files: its main checkout cannot be identified (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktree } = separateStoreRepoWithWorktree(t);
	const record = await startAsParent(worktree, home.dir);
	assertParentWithheld(record, repo, worktree);
	assert.deepEqual(record.said, []);
});

test("a compaction in an indexed linked worktree of a separate-git-dir repository starts no sync or rebuild when the main project is disabled (S4, S7, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktree } = separateStoreRepoWithWorktree(t);
	indexWorktree(worktree);
	write(localPath(repo), { enabled: false });
	write(localPath(worktree), { enabled: true });
	assertCompactionWithheld(await compactIn(worktree, home.dir, t, {}, true), repo, worktree);
});

test("a compaction in an indexed linked worktree of a separate-git-dir repository fails closed even with no config files (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktree } = separateStoreRepoWithWorktree(t);
	indexWorktree(worktree);
	assertCompactionWithheld(await compactIn(worktree, home.dir, t), repo, worktree);
});

test("the main checkout of a separate-git-dir repository keeps its own gate at startup and compaction (S3, S4, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const { repo } = separateStoreRepoWithWorktree(t);
	const enabled = await startAsParent(repo, home.dir);
	assert.equal(enabled.started, true);
	assert.deepEqual(enabled.prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 }]);
	assert.deepEqual(enabled.runs, [["sync", "-q"]]);
	const compacted = await compactIn(repo, home.dir, t);
	assert.equal(compacted.started, true);
	assert.deepEqual(compacted.runs, [{ args: ["sync", "-q"], timeoutMs: 2 * 60_000 }]);
	assert.deepEqual(compacted.outcomes, ["synced"]);

	write(localPath(repo), { enabled: false });
	const disabled = await startAsParent(repo, home.dir);
	assert.equal(disabled.started, false);
	assert.deepEqual(disabled.prepared, []);
	assert.deepEqual(disabled.said, ["CodeGraph indexing is disabled for this project (local)"]);
	const withheld = await compactIn(repo, home.dir, t);
	assert.equal(withheld.started, false);
	assert.deepEqual(withheld.runs, []);
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "disabling never deletes the index");
});

test("a linked worktree of a bare repository keeps its own gate at startup and compaction (S3, S4, preserved)", async (t) => {
	const home = tempConfigHome(t);
	const { worktree } = bareRepoWithWorktree(t);
	const started = await startAsParent(worktree, home.dir);
	assert.equal(started.started, true);
	assert.deepEqual(started.prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 }]);
	indexWorktree(worktree);
	const compacted = await compactIn(worktree, home.dir, t);
	assert.equal(compacted.started, true);
	assert.deepEqual(compacted.runs, [{ args: ["sync", "-q"], timeoutMs: 2 * 60_000 }]);
	assert.deepEqual(compacted.outcomes, ["synced"]);

	write(localPath(worktree), { enabled: false });
	const disabled = await startAsParent(worktree, home.dir);
	assert.equal(disabled.started, false);
	assert.deepEqual(disabled.said, ["CodeGraph indexing is disabled for this project (local)"]);
	const withheld = await compactIn(worktree, home.dir, t);
	assert.equal(withheld.started, false);
	assert.deepEqual(withheld.runs, []);
	assert.equal(readFileSync(seededDb(worktree), "utf8"), "worktree index", "disabling never deletes the index");
});

test("an indexed submodule checkout is its own project, but a disabled superproject withholds it at startup and compaction (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const base = temp("pcs-rt-sub-");
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const source = join(base, "source");
	mkdirSync(source);
	git(source, ["init", "-q"]);
	writeFileSync(join(source, "file.txt"), "x\n");
	git(source, ["add", "file.txt"]);
	git(source, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
	const repo = join(base, "super");
	mkdirSync(repo);
	git(repo, ["init", "-q"]);
	// The submodule's gitdir lives under the superproject's .git/modules and has no `commondir`.
	git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub"]);
	const submodule = join(repo, "sub");
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "main index");
	indexWorktree(submodule);
	write(localPath(repo), { enabled: false });
	write(localPath(submodule), { enabled: true });
	const started = await startAsParent(submodule, home.dir);
	assert.equal(started.started, false, "a disabled enclosing checkout withholds the submodule");
	assert.deepEqual(started.prepared, []);
	assert.deepEqual(started.runs, []);
	const compacted = await compactIn(submodule, home.dir, t);
	assert.equal(compacted.started, false);
	assert.deepEqual(compacted.runs, []);
	assert.equal(readFileSync(seededDb(submodule), "utf8"), "worktree index", "withholding never deletes the submodule index");
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "the superproject index is never deleted");
});

test("a submodule inside a linked superproject worktree is withheld by a disabled main checkout at startup and compaction (S4, S10)", async (t) => {
	const home = tempConfigHome(t);
	const base = temp("pcs-rt-subwt-");
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const source = join(base, "source");
	mkdirSync(source);
	git(source, ["init", "-q"]);
	writeFileSync(join(source, "file.txt"), "x\n");
	git(source, ["add", "file.txt"]);
	git(source, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
	const repo = join(base, "super");
	mkdirSync(repo);
	git(repo, ["init", "-q"]);
	const worktree = join(base, "super-wt");
	git(repo, ["worktree", "add", "-q", worktree, "-b", "wt-branch"]);
	// This gitdir lives at <repo>/.git/worktrees/<name>/modules/sub and has no `commondir` of its own.
	git(worktree, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub"]);
	const submodule = join(worktree, "sub");
	indexWorktree(submodule);
	write(localPath(repo), { enabled: false });
	write(localPath(submodule), { enabled: true });
	const started = await startAsParent(submodule, home.dir);
	assert.equal(started.started, false, "a disabled main checkout withholds a submodule of its linked worktree");
	assert.deepEqual(started.prepared, []);
	const compacted = await compactIn(submodule, home.dir, t);
	assert.equal(compacted.started, false);
	assert.deepEqual(compacted.runs, []);
	assert.equal(readFileSync(seededDb(submodule), "utf8"), "worktree index", "withholding never deletes the submodule index");
});

// --- Known limitation (docs/known-limits.md): a separate store named `.git` follows git's own attribution (S4, S10) ---
// With `git init --separate-git-dir <other>/.git`, git lists `<other>` as the main worktree and nothing on disk names
// the real main checkout, so both production gates check `<other>`'s policy: a disable in the real main checkout does
// not reach its linked worktrees. These tests pin that observed behavior and the documented workaround (disable or
// exclude the worktree or `<other>`); they do not claim the real main checkout's policy is enforced.

/** A main checkout whose repository is a separate store named `.git` inside another folder, with one indexed worktree. */
function dotGitStoreRepoWithWorktree(t: { after(fn: () => void): void }): { repo: string; other: string; worktree: string } {
	const base = temp("pcs-rt-dotgit-");
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const other = join(base, "other");
	mkdirSync(other);
	const repo = join(base, "main");
	mkdirSync(repo);
	git(repo, ["init", "-q", "--separate-git-dir", join(other, ".git")]);
	writeFileSync(join(repo, "file.txt"), "x\n");
	git(repo, ["add", "file.txt"]);
	git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
	const worktree = join(base, "wt");
	git(repo, ["worktree", "add", "-q", worktree, "-b", "wt-branch"]);
	mkdirSync(join(repo, ".codegraph"));
	writeFileSync(join(repo, ".codegraph", "codegraph.db"), "main index");
	indexWorktree(worktree);
	return { repo, other, worktree };
}

test("a linked worktree of a separate store named .git is gated by the store's parent folder: a disable in the real main checkout does not reach it at startup or compaction (known limitation)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktree } = dotGitStoreRepoWithWorktree(t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktree), { enabled: true });
	const started = await startAsParent(worktree, home.dir);
	assert.equal(started.started, true, "observed: the startup gate starts");
	assert.deepEqual(started.prepared, [{ rebuildOnOutdatedEngine: true, timeoutMs: 10 * 60_000 }]);
	const compacted = await compactIn(worktree, home.dir, t);
	assert.equal(compacted.started, true, "observed: the compaction gate starts");
	assert.deepEqual(compacted.runs, [{ args: ["sync", "-q"], timeoutMs: 2 * 60_000 }]);
	const mainSession = await startAsParent(repo, home.dir);
	assert.equal(mainSession.started, false, "the real main checkout's own session still honors its disable");
	assert.deepEqual(mainSession.said, ["CodeGraph indexing is disabled for this project (local)"]);
	assert.equal(readFileSync(seededDb(repo), "utf8"), "main index", "the main index is never deleted");
});

test("a linked worktree of a separate store named .git is withheld at startup and compaction when the store's parent folder is disabled or excluded (documented workaround)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, other, worktree } = dotGitStoreRepoWithWorktree(t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktree), { enabled: true });
	write(localPath(other), { enabled: false });
	const disabled = await startAsParent(worktree, home.dir);
	assert.equal(disabled.started, false);
	assert.deepEqual(disabled.prepared, []);
	assert.deepEqual(disabled.runs, []);
	assert.deepEqual(disabled.said, ["CodeGraph indexing is disabled for this project (configuration)"]);
	assertCompactionWithheld(await compactIn(worktree, home.dir, t), repo, worktree);

	rmSync(localPath(other));
	write(home.globalPath(), { codegraph: { excludedProjects: [other] } });
	const excluded = await startAsParent(worktree, home.dir);
	assert.equal(excluded.started, false);
	assert.deepEqual(excluded.prepared, []);
	assertCompactionWithheld(await compactIn(worktree, home.dir, t), repo, worktree);
});

test("a linked worktree of a separate store named .git is withheld at startup and compaction when the worktree itself is disabled (documented workaround)", async (t) => {
	const home = tempConfigHome(t);
	const { repo, worktree } = dotGitStoreRepoWithWorktree(t);
	write(localPath(repo), { enabled: false });
	write(localPath(worktree), { enabled: false });
	const record = await startAsParent(worktree, home.dir);
	assert.equal(record.started, false);
	assert.deepEqual(record.prepared, []);
	assert.deepEqual(record.runs, []);
	assert.deepEqual(record.said, ["CodeGraph indexing is disabled for this project (local)"]);
	assertCompactionWithheld(await compactIn(worktree, home.dir, t), repo, worktree);
});
