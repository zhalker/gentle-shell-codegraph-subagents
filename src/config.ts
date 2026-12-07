// CodeGraph index policy configuration: defaults, validation, normalized project/UNC path exclusions,
// local-over-global precedence with a higher-priority managed policy, and worktree inheritance.
//
// The module is standalone: it never reads or writes a real user config on its own. Every path it touches
// is passed in by the caller, so the extension wiring (T2) owns the actual file locations, and the tests
// here run entirely inside the session temp directory. The default file locations below are documented
// proposals for that wiring, not something this module consults by itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalRoot } from "./paths.ts";

/** Why a resolved project ended up disabled; absent when it is enabled. */
export type DisabledBy = "policy" | "local" | "global" | "excluded";

/** The effective configuration for one project, with every field filled in. */
export interface CodegraphConfig {
	enabled: boolean;
	excludedProjects: string[];
	initialization: {
		askBeforeFirstIndex: boolean;
		timeoutMinutes: number;
	};
	sync: {
		rebuildOnOutdatedEngineWarning: boolean;
	};
}

/** One layer as written: every field optional, so a lower layer or the default can fill it. */
export interface PartialConfig {
	enabled?: boolean;
	excludedProjects?: string[];
	initialization?: {
		askBeforeFirstIndex?: boolean;
		timeoutMinutes?: number;
	};
	sync?: {
		rebuildOnOutdatedEngineWarning?: boolean;
	};
}

/**
 * The defaults are what the package does today: CodeGraph is enabled, no project is excluded, the first
 * index is not preceded by a prompt, and an initialization may take up to ten minutes. The requested
 * rebuild on an outdated-engine warning is enabled by default.
 */
export const DEFAULT_CONFIG: CodegraphConfig = {
	enabled: true,
	excludedProjects: [],
	initialization: { askBeforeFirstIndex: false, timeoutMinutes: 10 },
	sync: { rebuildOnOutdatedEngineWarning: true },
};

/** The result of reading one config file, so a missing file and a present-but-bad file stay distinguishable. */
export type ConfigFileResult =
	/** The file does not exist (ENOENT): no config at all. */
	| { status: "missing" }
	/** The file was read and parsed. */
	| { status: "ok"; value: unknown }
	/** The file exists but could not be read, or its JSON is malformed. */
	| { status: "error"; error: string };

/**
 * Marks a value as a file-read result envelope rather than parsed configuration. A Symbol key cannot
 * survive JSON.parse (JSON objects only have string keys), so a project file that literally contains
 * `{ "enabled": false, "status": "ok" }` is never mistaken for an envelope — only a value read via
 * {@link readConfigFile} carries the marker (CodeRabbit PR #16, unknown-key finding).
 */
const FILE_RESULT = Symbol("codegraph-subagents-file-result");

/** True only for the discriminated file-read results {@link readConfigFile} returns. */
export function isFileResult(source: unknown): source is ConfigFileResult {
	return typeof source === "object" && source !== null && (source as Record<symbol, unknown>)[FILE_RESULT] === true
		&& (source as { status?: unknown }).status === "ok"
		|| (typeof source === "object" && source !== null
			&& (source as Record<symbol, unknown>)[FILE_RESULT] === true
			&& ((source as { status?: unknown }).status === "missing" || (source as { status?: unknown }).status === "error"));
}

/** A config layer is either its parsed value, or the result of reading its file. */
export type ConfigSourceInput = unknown | ConfigFileResult;

/** The config layers, lowest to highest priority: default < global < local < policy. */
export interface ConfigSources {
	/** The user's global config (outside the project), parsed or as a file read. */
	global?: ConfigSourceInput;
	/** The project's local config (inside the project), parsed or as a file read. */
	local?: ConfigSourceInput;
	/** The managed mandatory policy, parsed or as a file read; a present-but-bad file fails closed. */
	policy?: ConfigSourceInput;
}

/** The resolved configuration plus the errors found while validating each layer. */
export interface ResolvedConfig extends CodegraphConfig {
	disabledBy?: DisabledBy;
	errors: string[];
}

/**
 * The longest accepted `initialization.timeoutMinutes` (150119987578): the largest whole number of minutes whose
 * milliseconds plus the init lock's 60 000 ms margin is still a safe integer. A larger value could lose
 * millisecond precision or even become Infinity once converted, leaving a writer that never times out under a
 * lock that expires at the default limit.
 */
export const MAX_TIMEOUT_MINUTES = Math.floor((Number.MAX_SAFE_INTEGER - 60_000) / 60_000);

/** Proposed config file names, under gentle-pi's config home; see docs/configuration.md. */
export const GLOBAL_CONFIG_FILENAME = "codegraph-subagents.json";
export const POLICY_CONFIG_FILENAME = "codegraph-subagents-policy.json";
export const LOCAL_CONFIG_FILENAME = "codegraph.json";

/** The two outside-the-project config files, under an already-resolved gentle-pi config home. */
export interface ConfigPaths {
	global: string;
	policy: string;
}
export function defaultConfigPaths(configHome: string): ConfigPaths {
	return {
		global: join(configHome, GLOBAL_CONFIG_FILENAME),
		policy: join(configHome, POLICY_CONFIG_FILENAME),
	};
}

/** The project's local config, inside its `.pi` directory (Pi's own project config home). */
export function localConfigPath(projectRoot: string): string {
	return join(projectRoot, ".pi", LOCAL_CONFIG_FILENAME);
}

function typeName(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstDefined(...values: unknown[]): unknown {
	for (const value of values) if (value !== undefined) return value;
	return undefined;
}

function dedupe(values: string[]): string[] {
	return [...new Set(values)];
}

/**
 * Validates and normalizes one config layer. The global and policy files nest their keys under a top-level
 * `codegraph` object (`codegraph.enabled`, `codegraph.excludedProjects`, ...); the project's local file is
 * flat (`{ "enabled": false }`). Either spelling is accepted here, so a nested local file also works.
 *
 * An invalid value is reported in `errors` and omitted from the result, so a lower-priority layer (or the
 * default) fills that field instead. Unknown keys are ignored for forward compatibility. Every exclusion is
 * folded to one canonical root (symlinks resolved, case folded, mapped drive and UNC unified) and de-duplicated.
 */
export function parseConfig(raw: unknown, platform: NodeJS.Platform = process.platform): { config: PartialConfig; errors: string[] } {
	const errors: string[] = [];
	if (raw === undefined || raw === null) return { config: {}, errors };
	if (!isRecord(raw)) return { config: {}, errors: [`config must be a JSON object, got ${typeName(raw)}`] };
	const source = isRecord(raw.codegraph) ? raw.codegraph : raw;
	const config: PartialConfig = {};

	if ("enabled" in source) {
		if (typeof source.enabled === "boolean") config.enabled = source.enabled;
		else errors.push(`codegraph.enabled must be a boolean, got ${typeName(source.enabled)}`);
	}

	if ("excludedProjects" in source) {
		if (Array.isArray(source.excludedProjects)) {
			const seen = new Set<string>();
			const normalized: string[] = [];
			source.excludedProjects.forEach((entry, index) => {
				if (typeof entry !== "string") {
					errors.push(`codegraph.excludedProjects[${index}] must be a string, got ${typeName(entry)}`);
					return;
				}
				if (entry.trim() === "") {
					errors.push(`codegraph.excludedProjects[${index}] is empty`);
					return;
				}
				const canonical = canonicalRoot(entry, platform);
				if (!seen.has(canonical)) {
					seen.add(canonical);
					normalized.push(canonical);
				}
			});
			config.excludedProjects = normalized;
		} else {
			errors.push(`codegraph.excludedProjects must be an array, got ${typeName(source.excludedProjects)}`);
		}
	}

	if ("initialization" in source) {
		const init = source.initialization;
		if (isRecord(init)) {
			const partial: PartialConfig["initialization"] = {};
			if ("askBeforeFirstIndex" in init) {
				if (typeof init.askBeforeFirstIndex === "boolean") partial.askBeforeFirstIndex = init.askBeforeFirstIndex;
				else errors.push(`codegraph.initialization.askBeforeFirstIndex must be a boolean, got ${typeName(init.askBeforeFirstIndex)}`);
			}
			if ("timeoutMinutes" in init) {
				const value = init.timeoutMinutes;
				if (typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_TIMEOUT_MINUTES) partial.timeoutMinutes = value;
				else errors.push(`codegraph.initialization.timeoutMinutes must be a positive integer no greater than ${MAX_TIMEOUT_MINUTES}, got ${JSON.stringify(value)}`);
			}
			config.initialization = partial;
		} else if (init !== undefined && init !== null) {
			errors.push(`codegraph.initialization must be an object, got ${typeName(init)}`);
		}
	}

	if ("sync" in source) {
		const sync = source.sync;
		if (isRecord(sync)) {
			const partial: PartialConfig["sync"] = {};
			if ("rebuildOnOutdatedEngineWarning" in sync) {
				if (typeof sync.rebuildOnOutdatedEngineWarning === "boolean") partial.rebuildOnOutdatedEngineWarning = sync.rebuildOnOutdatedEngineWarning;
				else errors.push(`codegraph.sync.rebuildOnOutdatedEngineWarning must be a boolean, got ${typeName(sync.rebuildOnOutdatedEngineWarning)}`);
			}
			config.sync = partial;
		} else if (sync !== undefined && sync !== null) {
			errors.push(`codegraph.sync must be an object, got ${typeName(sync)}`);
		}
	}

	return { config, errors };
}

/** Turns a config source (a parsed value or a file-read result) into the value to parse plus an optional read/parse error. */
function sourceInput(source: ConfigSourceInput | undefined): { value: unknown; error?: string } {
	if (source === undefined || source === null) return { value: undefined };
	// Only a real file-read envelope (marked by a Symbol no parsed JSON can carry) is unwrapped here; a
	// project file that literally says `{ "status": "ok" }` stays parsed configuration.
	if (isFileResult(source)) {
		if (source.status === "missing") return { value: undefined };
		if (source.status === "error") return { value: undefined, error: source.error as string };
		return { value: source.value };
	}
	return { value: source };
}

/**
 * Resolves the configuration for one project path. Scalars follow policy > local > global > default.
 * Exclusions are a list, so they merge differently: the managed policy list always applies, and the local
 * list replaces the global list (a project's own config decides whether it is excluded, except by policy).
 * A project whose canonical path sits in the effective non-policy list is disabled unless its own local
 * config sets `enabled` explicitly, which is how the local override beats a global exclusion. A managed
 * policy that is present but unreadable or malformed fails closed: the project is disabled.
 */
export function resolveConfig(projectPath: string, sources: ConfigSources, platform: NodeJS.Platform = process.platform): ResolvedConfig {
	const globalSource = sourceInput(sources.global);
	const localSource = sourceInput(sources.local);
	const policySource = sourceInput(sources.policy);

	const global = parseConfig(globalSource.value, platform);
	const local = parseConfig(localSource.value, platform);
	const policy = parseConfig(policySource.value, platform);
	const policyErrorsDigest = policy.errors.length > 0 ? policy.errors.join(": ") : undefined;

	const errors = [
		...(policySource.error !== undefined ? [`policy: ${policySource.error}`] : []),
		...policy.errors.map((e) => `policy: ${e}`),
		...(localSource.error !== undefined ? [`local: ${localSource.error}`] : []),
		...local.errors.map((e) => `local: ${e}`),
		...(globalSource.error !== undefined ? [`global: ${globalSource.error}`] : []),
		...global.errors.map((e) => `global: ${e}`),
	];

	const enabled = (firstDefined(policy.config.enabled, local.config.enabled, global.config.enabled) ?? DEFAULT_CONFIG.enabled) as boolean;
	const askBeforeFirstIndex = (firstDefined(
		policy.config.initialization?.askBeforeFirstIndex,
		local.config.initialization?.askBeforeFirstIndex,
		global.config.initialization?.askBeforeFirstIndex,
	) ?? DEFAULT_CONFIG.initialization.askBeforeFirstIndex) as boolean;
	const timeoutMinutes = (firstDefined(
		policy.config.initialization?.timeoutMinutes,
		local.config.initialization?.timeoutMinutes,
		global.config.initialization?.timeoutMinutes,
	) ?? DEFAULT_CONFIG.initialization.timeoutMinutes) as number;
	const rebuildOnOutdatedEngineWarning = (firstDefined(
		policy.config.sync?.rebuildOnOutdatedEngineWarning,
		local.config.sync?.rebuildOnOutdatedEngineWarning,
		global.config.sync?.rebuildOnOutdatedEngineWarning,
	) ?? DEFAULT_CONFIG.sync.rebuildOnOutdatedEngineWarning) as boolean;

	const policyList = policy.config.excludedProjects ?? [];
	const nonPolicyList = local.config.excludedProjects !== undefined ? local.config.excludedProjects : (global.config.excludedProjects ?? []);
	const excludedProjects = dedupe([...policyList, ...nonPolicyList]);

	const canonical = canonicalRoot(projectPath, platform);
	const inPolicy = policyList.includes(canonical);
	const inNonPolicy = nonPolicyList.includes(canonical);

	let finalEnabled = enabled;
	let disabledBy: DisabledBy | undefined;
	if (policySource.error !== undefined) {
		// A managed policy that is present but unreadable or malformed must not be silently treated as
		// absent: fail closed, so initialization is never permitted on the strength of a policy we could not read.
		finalEnabled = false;
		disabledBy = "policy";
	} else if (inPolicy) {
		finalEnabled = false;
		disabledBy = "policy";
	} else if (policy.config.enabled === false) {
		finalEnabled = false;
		disabledBy = "policy";
	} else if (policyErrorsDigest !== undefined) {
		// A policy that parses but holds invalid values (wrong types, a non-array excludedProjects, ...)
		// is not a valid managed policy: fail closed here too, because a typo in a mandatory restriction
		// must not be silently relaxed. parseConfig already recorded the specific advisory errors above.
		finalEnabled = false;
		disabledBy = "policy";
	} else if (local.config.enabled === false && policy.config.enabled !== true) {
		// A lower layer may only disable when no higher layer set an enabled value: policy > local > global >
		// default are scalar layers, so a policy true or a local true outranks a global false, and a global
		// false never overrides a local value. Managed exclusions and policy-read errors stay separate:
		// they are list/authority checks, not scalar precedence.
		finalEnabled = false;
		disabledBy = "local";
	} else if (local.config.enabled === undefined && global.config.enabled === false && policy.config.enabled !== true) {
		finalEnabled = false;
		disabledBy = "global";
	} else if (local.config.enabled === undefined && inNonPolicy) {
		finalEnabled = false;
		disabledBy = "excluded";
	}

	return {
		enabled: finalEnabled,
		excludedProjects,
		initialization: { askBeforeFirstIndex, timeoutMinutes },
		sync: { rebuildOnOutdatedEngineWarning },
		disabledBy,
		errors,
	};
}

export type WorktreeReason = "allowed" | "parent-disabled" | "worktree-disabled" | "needs-consent";

export interface WorktreeDecision {
	allowed: boolean;
	reason: WorktreeReason;
}

/**
 * Worktree inheritance (S10): a disabled main project prevents automatic index/seed in every worktree,
 * regardless of what the worktree's own config says. An enabled parent hands the decision to the worktree's
 * own resolved config. Asking before the first index always withholds the automatic operation: being able
 * to ask (an interactive context) is not consent, so until the extension wires an explicit consent (T2), an
 * asking project is never started automatically.
 */
export function worktreeAutomaticOperation(parent: ResolvedConfig, worktree: ResolvedConfig): WorktreeDecision {
	if (!parent.enabled) return { allowed: false, reason: "parent-disabled" };
	if (!worktree.enabled) return { allowed: false, reason: "worktree-disabled" };
	if (worktree.initialization.askBeforeFirstIndex) return { allowed: false, reason: "needs-consent" };
	return { allowed: true, reason: "allowed" };
}

/**
 * Reads and parses a config file, keeping a missing file and a present-but-bad file apart: ENOENT is
 * `{ status: "missing" }` (no config), while a file that exists but cannot be read, or whose JSON is
 * malformed, is `{ status: "error" }` so a caller can fail closed instead of silently falling back. An
 * empty file is treated as missing, the same as before.
 */
export function readConfigFile(path: string): ConfigFileResult {
	const withMarker = (result: ConfigFileResult): ConfigFileResult => Object.defineProperty(result, FILE_RESULT, { value: true, enumerable: false });
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return withMarker({ status: "missing" });
		return withMarker({ status: "error", error: `cannot read ${path}: ${(error as Error).message}` });
	}
	if (text.trim() === "") return withMarker({ status: "missing" });
	try {
		return withMarker({ status: "ok", value: JSON.parse(text) });
	} catch (error) {
		return withMarker({ status: "error", error: `invalid JSON in ${path}: ${(error as Error).message}` });
	}
}
