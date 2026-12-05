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
 * A managed policy can never be overridden by a local enable: when the caller asks to enable a project the
 * policy still disables, the preference is recorded but `policyWins` is true so the command can say so
 * instead of silently claiming success. A disable is never overridden (the policy only restricts further).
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
	const policyWins = enabled && !after.enabled && after.disabledBy === "policy";
	return { status: "written", localPath, resolved: after, policyWins };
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
