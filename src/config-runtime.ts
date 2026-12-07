// Runtime wiring for the CodeGraph index policy: reading the three real config files, gating the
// extension-owned startup/compaction/prefetch work, persisting the local enable/disable preference, and
// the status report for the /codegraph command.
//
// This module never reads or writes a real user config on its own beyond the exact project/config-home
// paths the caller passes in. `configHome` is resolved by the extension (src/tool-overlay.ts) and tests
// always pass a session temp directory, so no user-global file is ever touched here.
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	defaultConfigPaths,
	localConfigPath,
	readConfigFile,
	resolveConfig,
	type ResolvedConfig,
} from "./config.ts";
import type { SessionStartReason } from "./autoindex.ts";
import type { WorktreeInfo } from "./worktree.ts";

/**
 * Resolves the effective config for one project by reading the three real files: the global and policy
 * files under `configHome`, and the project's local file under `<project>/.pi/`. Missing files fall back
 * normally; a present-but-bad policy fails closed (the project is disabled).
 */
export function runtimeConfig(projectRoot: string, configHome: string): ResolvedConfig {
	const paths = defaultConfigPaths(configHome);
	return resolveConfig(projectRoot, {
		global: readConfigFile(paths.global),
		local: readConfigFile(localConfigPath(projectRoot)),
		policy: readConfigFile(paths.policy),
	});
}

/** Why an automatic operation was withheld. */
export type GateReason = "disabled" | "needs-consent";

export type GateDecision = { allowed: true } | { allowed: false; reason: GateReason };

/**
 * Whether an automatic operation may proceed for a project.
 *
 * A disabled project (policy, local, global or excluded) never starts index work. A project with no index
 * whose config asks before the first index is withheld until the extension obtains explicit consent; the
 * extension fails closed when there is no UI to ask. Compaction and the explorer prefetch only ever touch an
 * already-existing index, so their callers pass `hasIndex: true` and this only checks `enabled` for them.
 */
export function gateAutomaticOperation(config: ResolvedConfig, hasIndex: boolean): GateDecision {
	if (!config.enabled) return { allowed: false, reason: "disabled" };
	if (!hasIndex && config.initialization.askBeforeFirstIndex) return { allowed: false, reason: "needs-consent" };
	return { allowed: true };
}

/** Gate a child's own worktree without treating an available UI as consent. */
export function gateChildWorktree(parent: ResolvedConfig, child: ResolvedConfig, hasIndex: boolean): GateDecision {
	if (!parent.enabled) return { allowed: false, reason: "disabled" };
	return gateAutomaticOperation(child, hasIndex);
}

/** The resolved policy values an allowed session start hands to the index preparation. */
export interface AutoIndexStartOptions {
	rebuildOnOutdatedEngine: boolean | undefined;
	timeoutMs: number | undefined;
}

/** What the extension's session-start index work depends on; the extension passes the real implementations. */
export interface AutoIndexStartInput {
	reason: SessionStartReason;
	cwd: string;
	/** Whether this process is a subagent child. */
	isChild: boolean;
	hasUI: boolean;
	/** Resolves the effective config of one project root; a throw means the policy could not be read. */
	config(root: string): ResolvedConfig;
	exists(path: string): boolean;
	/**
	 * Whether `cwd` is a linked worktree. A throw means the main checkout could not be identified (the extension passes
	 * `lookupWorktree`, which throws on an unreadable or broken `.git` pointer and on a linked worktree of a
	 * `--separate-git-dir` repository); the gate then starts nothing.
	 */
	worktreeOf(cwd: string): WorktreeInfo;
	/** Asks the user before a first index; true only on an explicit yes. */
	requestConsent(): Promise<boolean>;
	say(text: string, level: "info" | "warning"): void;
	/** Starts the index preparation in the background; called at most once, and only when the policy allows it. */
	prepare(options: AutoIndexStartOptions): void;
}

/**
 * The policy gate of the session-start index work, then the preparation. Any session (child or not) started in a
 * linked worktree must obey both the worktree's own policy and its main checkout's policy: a disabled or excluded
 * main project withholds the worktree's seed/init even when the worktree's own config enables CodeGraph. A child
 * cannot grant first-index consent through its own UI; a normal session asks, and a disable of either root written
 * while the prompt is open revokes that consent. A /reload skips the gate (the preparation itself skips a reload).
 * True when the preparation was started.
 */
export async function startGatedAutoIndex(input: AutoIndexStartInput): Promise<boolean> {
	const { say } = input;
	let rebuildOnOutdatedEngine: boolean | undefined;
	let timeoutMs: number | undefined;
	if (input.reason !== "reload") {
		try {
			const isChild = input.isChild;
			const worktree = input.worktreeOf(input.cwd);
			const mainRoot = worktree.worktree ? worktree.commonRoot : undefined;
			const config = input.config(input.cwd);
			const hasIndex = input.exists(join(input.cwd, ".codegraph"));
			const gate = mainRoot !== undefined
				? gateChildWorktree(input.config(mainRoot), config, hasIndex)
				: gateAutomaticOperation(config, hasIndex);
			if (!gate.allowed) {
				if (gate.reason === "disabled") {
					say(`CodeGraph indexing is disabled for this project (${config.disabledBy ?? "configuration"})`, "info");
					return false;
				}
				// A child cannot grant consent for its parent session's automatic work.
				if (isChild) return false;
				const consented = await input.requestConsent();
				if (!consented) {
					say(input.hasUI ? "CodeGraph first index skipped: consent was not given" : "CodeGraph first index skipped: consent requires an interactive session", "info");
					return false;
				}
				// The prompt can stay open for minutes: re-read the config, so a disable written while it was open
				// also revokes the consent just granted and stops the first index here. Consent is per attempt;
				// a config that cannot be re-read is withheld by the fail-closed catch below.
				const afterConsent = input.config(input.cwd);
				const mainEnabled = mainRoot === undefined || input.config(mainRoot).enabled;
				if (!afterConsent.enabled || !mainEnabled) {
					say(`CodeGraph indexing was disabled for this project (${afterConsent.disabledBy ?? "configuration"}) while consent was pending`, "info");
					return false;
				}
				rebuildOnOutdatedEngine = afterConsent.sync.rebuildOnOutdatedEngineWarning;
				timeoutMs = afterConsent.initialization.timeoutMinutes * 60_000;
			} else {
				// No consent needed: the gate already validated this config; reuse it for the rebuild flag and the
				// timeout the same resolved values imply.
				rebuildOnOutdatedEngine = config.sync.rebuildOnOutdatedEngineWarning;
				timeoutMs = config.initialization.timeoutMinutes * 60_000;
			}
		} catch {
			// A failed policy lookup must not authorize automatic indexing.
			return false;
		}
	}
	input.prepare({ rebuildOnOutdatedEngine, timeoutMs });
	return true;
}

/** What persisting the local preference did, and the effective config afterwards. */
export type PersistPreferenceOutcome =
	/** The local file now records the requested `enabled` value. */
	| { status: "written"; localPath: string; resolved: ResolvedConfig; policyWins: boolean }
	/** The local file could not be written, or exists in a shape this package refuses to clobber. */
	| { status: "error"; localPath: string; error: string; resolved: ResolvedConfig };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Writes the local enable/disable preference (`/codegraph enable`, `/codegraph disable`) into the project's
 * own config file, preserving every other key it already holds — a flat `{ "enabled": false }` and a nested
 * `{ "codegraph": { ... } }` file are both kept in their own shape. A missing file is created; a malformed
 * file, or one that is not a JSON object, is never clobbered and is reported as an error. The index itself is
 * never touched: disabling only records the preference, it does not delete `.codegraph/`.
 *
 * A managed policy can never be overridden by the local preference: when the caller asks to enable a project
 * the policy still disables, or to disable a project a policy `enabled: true` still enables, the preference is
 * recorded but `policyWins` is true so the command can say so instead of silently claiming success. A disable
 * the policy also disables is not overridden: the project ends up disabled as asked.
 */
export function persistLocalPreference(projectRoot: string, configHome: string, enabled: boolean): PersistPreferenceOutcome {
	const localPath = localConfigPath(projectRoot);
	const resolved = runtimeConfig(projectRoot, configHome);

	let base: Record<string, unknown>;
	const read = readConfigFile(localPath);
	if (read.status === "missing") {
		base = {};
	} else if (read.status === "error") {
		return { status: "error", localPath, error: read.error, resolved };
	} else if (!isPlainObject(read.value)) {
		return { status: "error", localPath, error: `local config at ${localPath} is not a JSON object`, resolved };
	} else {
		base = { ...read.value };
	}

	// Keep the file's own shape: a nested `codegraph` object stays nested, anything else is flat.
	if (isPlainObject(base.codegraph)) {
		base.codegraph = { ...base.codegraph, enabled };
	} else {
		base.enabled = enabled;
	}

	try {
		mkdirSync(dirname(localPath), { recursive: true });
		// An atomic replace: readers in other sessions see either the previous file or the new one, never a
		// truncated or empty local config mid-write, and a failed write leaves the earlier configuration intact.
		const staging = `${localPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		try {
			writeFileSync(staging, JSON.stringify(base, null, 2) + "\n");
			renameSync(staging, localPath);
		} finally {
			try { unlinkSync(staging); } catch { /* rename already consumed it, or it was never created */ }
		}
	} catch (error) {
		return { status: "error", localPath, error: error instanceof Error ? error.message : String(error), resolved };
	}

	const after = runtimeConfig(projectRoot, configHome);
	// Only the managed policy outranks the local `enabled` just written (policy > local), so any mismatch is it.
	const policyWins = after.enabled !== enabled;
	return { status: "written", localPath, resolved: after, policyWins };
}

/**
 * The notice `/codegraph enable` and `/codegraph disable` show for a persist outcome. When a managed policy
 * still decides the other way (a policy `enabled: false` against an enable, or a policy `enabled: true` against
 * a disable), the preference is reported as saved but overridden, never as a silent success.
 */
export function preferenceNotice(enabled: boolean, outcome: PersistPreferenceOutcome): { text: string; level: "info" | "warning" | "error" } {
	const prefix = "gentle-shell-codegraph-subagents: ";
	if (outcome.status === "error") return { text: `${prefix}could not save the local preference: ${outcome.error}`, level: "error" };
	if (outcome.policyWins) {
		return {
			text: `${prefix}saved \`enabled: ${enabled}\` locally, but a managed policy still ${enabled ? "disables" : "enables"} CodeGraph for this project.`,
			level: "warning",
		};
	}
	return { text: `${prefix}CodeGraph indexing ${enabled ? "enabled" : "disabled"} for this project.`, level: "info" };
}

/**
 * The resolved policy values a compaction sync needs, or undefined when the project is disabled (no sync is
 * requested then). The timeout bounds a stale-engine rebuild exactly like an init; a plain sync keeps its own.
 */
export function compactionSyncPolicy(config: ResolvedConfig): CompactionSyncPolicy | undefined {
	if (!config.enabled) return undefined;
	return {
		rebuildOnOutdatedEngine: config.sync.rebuildOnOutdatedEngineWarning,
		timeoutMs: config.initialization.timeoutMinutes * 60_000,
	};
}

/** The resolved policy values an allowed compaction sync runs with. */
export interface CompactionSyncPolicy {
	rebuildOnOutdatedEngine: boolean;
	timeoutMs: number;
}

/** What the extension's compaction sync depends on; the extension passes the real implementations. */
export interface CompactionSyncStartInput {
	cwd: string;
	/** Resolves the effective config of one project root; a throw means the policy could not be read. */
	config(root: string): ResolvedConfig;
	/**
	 * Whether `cwd` is a linked worktree. A throw means the main checkout could not be identified (the extension passes
	 * `lookupWorktree`, which throws on an unreadable or broken `.git` pointer and on a linked worktree of a
	 * `--separate-git-dir` repository); the gate then starts nothing.
	 */
	worktreeOf(cwd: string): WorktreeInfo;
	/** Requests the background compaction sync; called at most once, and only when the policy allows it. */
	start(policy: CompactionSyncPolicy): void;
}

/**
 * The policy gate of the compaction sync, then the request. In a linked worktree the main checkout's resolved
 * policy is checked too, exactly as at session start: a disabled or excluded main project withholds the worktree's
 * sync and stale-engine rebuild even when the worktree's own config enables CodeGraph. An enabled main project
 * hands the decision to the worktree's own policy, whose rebuild flag and timeout the sync then uses. A failed
 * policy or worktree lookup starts nothing (fail closed). True when the sync was requested.
 */
export function startGatedCompactionSync(input: CompactionSyncStartInput): boolean {
	let policy: CompactionSyncPolicy | undefined;
	try {
		const worktree = input.worktreeOf(input.cwd);
		const config = input.config(input.cwd);
		// A compaction only ever syncs an existing index, so no first-index consent applies here.
		const gate = worktree.worktree
			? gateChildWorktree(input.config(worktree.commonRoot), config, true)
			: gateAutomaticOperation(config, true);
		if (!gate.allowed) return false;
		policy = compactionSyncPolicy(config);
	} catch {
		// A failed policy or worktree lookup must not authorize an automatic sync or rebuild.
		return false;
	}
	if (policy === undefined) return false;
	input.start(policy);
	return true;
}

/** The English status report shown by `/codegraph status`. */
export function statusLines(config: ResolvedConfig): string[] {
	const lines: string[] = [];
	lines.push(config.enabled
		? "CodeGraph indexing: enabled"
		: `CodeGraph indexing: disabled${config.disabledBy === undefined ? "" : ` (${config.disabledBy})`}`);
	lines.push(`Excluded projects: ${config.excludedProjects.length}`);
	lines.push(`Ask before first index: ${config.initialization.askBeforeFirstIndex ? "yes" : "no"}`);
	lines.push(`Initialization timeout: ${config.initialization.timeoutMinutes} minute${config.initialization.timeoutMinutes === 1 ? "" : "s"}`);
	lines.push(`Rebuild on outdated engine warning: ${config.sync.rebuildOnOutdatedEngineWarning ? "yes" : "no"}`);
	for (const error of config.errors) lines.push(`warning: ${error}`);
	return lines;
}
