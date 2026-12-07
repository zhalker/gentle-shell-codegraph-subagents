// Configuration resolution: defaults, validation, normalized path exclusions, local override,
// managed mandatory policy, and worktree inheritance. No user config is read or written here:
// every file touches a session temp directory only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_CONFIG,
	GLOBAL_CONFIG_FILENAME,
	LOCAL_CONFIG_FILENAME,
	MAX_TIMEOUT_MINUTES,
	POLICY_CONFIG_FILENAME,
	defaultConfigPaths,
	localConfigPath,
	parseConfig,
	readConfigFile,
	resolveConfig,
	worktreeAutomaticOperation,
	type ResolvedConfig,
} from "../src/config.ts";
import { canonicalRoot } from "../src/paths.ts";
import { mappedDrive } from "./helpers.ts";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** A resolved config with the defaults, so worktree tests only state what differs. */
function resolved(over: Partial<ResolvedConfig> = {}): ResolvedConfig {
	return {
		enabled: true,
		excludedProjects: [],
		initialization: { askBeforeFirstIndex: false, timeoutMinutes: 10 },
		sync: { rebuildOnOutdatedEngineWarning: false },
		errors: [],
		...over,
	};
}

test("DEFAULT_CONFIG preserves existing initialization behavior and enables the requested warning rebuild", () => {
	assert.deepEqual(DEFAULT_CONFIG, {
		enabled: true,
		excludedProjects: [],
		initialization: { askBeforeFirstIndex: false, timeoutMinutes: 10 },
		sync: { rebuildOnOutdatedEngineWarning: true },
	});
});

test("resolveConfig with no sources yields the defaults for any project", () => {
	const resolvedConfig = resolveConfig(join(tmpdir(), "not-a-real-project"), {});
	assert.equal(resolvedConfig.enabled, true);
	assert.deepEqual(resolvedConfig.excludedProjects, []);
	assert.deepEqual(resolvedConfig.initialization, { askBeforeFirstIndex: false, timeoutMinutes: 10 });
	assert.deepEqual(resolvedConfig.sync, { rebuildOnOutdatedEngineWarning: true });
	assert.equal(resolvedConfig.disabledBy, undefined);
	assert.deepEqual(resolvedConfig.errors, []);
});

test("parseConfig accepts the global codegraph.* shape and the local flat shape", () => {
	const global = parseConfig({
		codegraph: {
			enabled: true,
			excludedProjects: ["/a"],
			initialization: { askBeforeFirstIndex: true, timeoutMinutes: 20 },
			sync: { rebuildOnOutdatedEngineWarning: false },
		},
	});
	assert.equal(global.errors.length, 0);
	assert.equal(global.config.enabled, true);
	assert.equal(global.config.initialization?.askBeforeFirstIndex, true);
	assert.equal(global.config.initialization?.timeoutMinutes, 20);
	assert.equal(global.config.sync?.rebuildOnOutdatedEngineWarning, false);

	const local = parseConfig({ enabled: false });
	assert.deepEqual(local, { config: { enabled: false }, errors: [] });
});

test("parseConfig reports invalid values and omits them so lower layers win", () => {
	const valid = temp("pcs-valid-");
	const { config, errors } = parseConfig({
		codegraph: {
			enabled: "yes",
			excludedProjects: [42, valid, ""],
			initialization: { askBeforeFirstIndex: "yes", timeoutMinutes: -1 },
			sync: { rebuildOnOutdatedEngineWarning: "yes" },
		},
	});
	assert.equal(config.enabled, undefined);
	assert.deepEqual(config.excludedProjects, [canonicalRoot(valid)]);
	assert.equal(config.initialization?.askBeforeFirstIndex, undefined);
	assert.equal(config.initialization?.timeoutMinutes, undefined);
	assert.equal(config.sync?.rebuildOnOutdatedEngineWarning, undefined);
	assert.ok(errors.length >= 6, `expected at least 6 errors, got ${errors.length}: ${errors.join(" | ")}`);
});

test("timeoutMinutes must be a positive integer; anything else is rejected and omitted", () => {
	for (const bad of [0, -5, 1.5, "10", null, true, Number.POSITIVE_INFINITY]) {
		const { config, errors } = parseConfig({ initialization: { timeoutMinutes: bad } });
		assert.equal(config.initialization?.timeoutMinutes, undefined, `timeout=${String(bad)} must be rejected`);
		assert.ok(errors.some((e) => e.includes("timeoutMinutes")), `no error for timeout=${String(bad)}`);
	}
	assert.equal(parseConfig({ initialization: { timeoutMinutes: 120 } }).config.initialization?.timeoutMinutes, 120);
});

/** The largest accepted timeoutMinutes: its milliseconds plus the lock's 60 000 ms margin stay a safe integer. */
const MAX_MINUTES = 150_119_987_578;
const timeoutError = (shown: string) => `codegraph.initialization.timeoutMinutes must be a positive integer no greater than 150119987578, got ${shown}`;

test("T2: the timeoutMinutes maximum is floor((MAX_SAFE_INTEGER - 60000) / 60000), so its milliseconds and the lock margin stay exact", () => {
	assert.equal(MAX_TIMEOUT_MINUTES, MAX_MINUTES);
	assert.equal(MAX_MINUTES, Math.floor((Number.MAX_SAFE_INTEGER - 60_000) / 60_000));
	assert.equal(MAX_MINUTES * 60_000, 9_007_199_254_680_000);
	assert.equal(Number.isSafeInteger(MAX_MINUTES * 60_000 + 60_000), true);
	assert.equal(Number.isSafeInteger((MAX_MINUTES + 1) * 60_000 + 60_000), false);
});

test("T2: timeoutMinutes around Node's single-timer limit (35791/35792 minutes) and up to the maximum stays accepted without errors", () => {
	for (const minutes of [35_791, 35_792, 100_000, 525_600, 525_601, MAX_MINUTES]) {
		const { config, errors } = parseConfig({ initialization: { timeoutMinutes: minutes } });
		assert.equal(config.initialization?.timeoutMinutes, minutes);
		assert.deepEqual(errors, []);
	}
});

test("T2: timeoutMinutes above the maximum, up to values whose milliseconds overflow, is rejected with the exact error", () => {
	const cases: [number, string][] = [
		[MAX_MINUTES + 1, "150119987579"],
		[Number.MAX_SAFE_INTEGER, "9007199254740991"],
		[1e300, "1e+300"],
		[Number.MAX_VALUE, "1.7976931348623157e+308"],
	];
	for (const [minutes, shown] of cases) {
		const { config, errors } = parseConfig({ initialization: { timeoutMinutes: minutes } });
		assert.equal(config.initialization?.timeoutMinutes, undefined, `timeout=${shown} must be rejected`);
		assert.deepEqual(errors, [timeoutError(shown)]);
	}
	// The rejected values are the ones whose milliseconds are no longer exact, or not even finite.
	assert.equal(Number.isFinite(Number.MAX_VALUE * 60_000), false);
	assert.equal(Number.isSafeInteger(1e300 * 60_000), false);
	assert.equal(Number.isSafeInteger(Number.MAX_SAFE_INTEGER * 60_000), false);
});

test("T2: an out-of-range timeoutMinutes falls back to the default in global, to the lower layer in local, and fails closed in the policy", () => {
	const project = temp("pcs-timeout-max-");
	const error = (layer: string, shown: string) => `${layer}: ${timeoutError(shown)}`;

	const none = resolveConfig(project, {});
	assert.equal(none.enabled, true);
	assert.equal(none.initialization.timeoutMinutes, 10);
	assert.deepEqual(none.errors, []);

	const globalOnly = resolveConfig(project, { global: { codegraph: { initialization: { timeoutMinutes: 1e300 } } } });
	assert.equal(globalOnly.enabled, true);
	assert.equal(globalOnly.disabledBy, undefined);
	assert.equal(globalOnly.initialization.timeoutMinutes, 10);
	assert.deepEqual(globalOnly.errors, [error("global", "1e+300")]);

	const localOver = resolveConfig(project, {
		global: { codegraph: { initialization: { timeoutMinutes: MAX_MINUTES } } },
		local: { initialization: { timeoutMinutes: MAX_MINUTES + 1 } },
	});
	assert.equal(localOver.enabled, true);
	assert.equal(localOver.initialization.timeoutMinutes, MAX_MINUTES);
	assert.deepEqual(localOver.errors, [error("local", "150119987579")]);

	const policy = resolveConfig(project, {
		global: { codegraph: { initialization: { timeoutMinutes: 30 } } },
		policy: { codegraph: { initialization: { timeoutMinutes: MAX_MINUTES + 1 } } },
	});
	assert.equal(policy.enabled, false);
	assert.equal(policy.disabledBy, "policy");
	assert.equal(policy.initialization.timeoutMinutes, 30);
	assert.deepEqual(policy.errors, [error("policy", "150119987579")]);

	const policyMax = resolveConfig(project, { policy: { codegraph: { initialization: { timeoutMinutes: MAX_MINUTES } } } });
	assert.equal(policyMax.enabled, true);
	assert.equal(policyMax.initialization.timeoutMinutes, MAX_MINUTES);
	assert.deepEqual(policyMax.errors, []);
});

test("scalar precedence is policy over local over global over default", () => {
	const global = {
		codegraph: {
			enabled: false,
			initialization: { askBeforeFirstIndex: true, timeoutMinutes: 20 },
			sync: { rebuildOnOutdatedEngineWarning: false },
		},
	};
	const local = { enabled: true, initialization: { timeoutMinutes: 30 } };
	const policy = { codegraph: { sync: { rebuildOnOutdatedEngineWarning: true } } };
	const out = resolveConfig(temp("pcs-precedence-"), { global, local, policy });
	assert.equal(out.enabled, true, "local enabled beats global enabled");
	assert.equal(out.initialization.askBeforeFirstIndex, true, "global supplies what local leaves unset");
	assert.equal(out.initialization.timeoutMinutes, 30, "local timeout beats global");
	assert.equal(out.sync.rebuildOnOutdatedEngineWarning, true, "policy beats local and global");
	assert.equal(out.disabledBy, undefined);
	assert.deepEqual(out.errors, []);
});

test("a project excluded by the global list is disabled, and its local config re-enables it", () => {
	const proj = temp("pcs-global-excl-");
	const global = { codegraph: { excludedProjects: [proj] } };
	const excluded = resolveConfig(proj, { global });
	assert.equal(excluded.enabled, false);
	assert.equal(excluded.disabledBy, "excluded");

	const optedIn = resolveConfig(proj, { global, local: { enabled: true } });
	assert.equal(optedIn.enabled, true, "local override of a global exclusion");
	assert.equal(optedIn.disabledBy, undefined);
});

test("mandatory policy exclusions and policy enabled:false cannot be overridden locally", () => {
	const proj = temp("pcs-policy-");
	const excluded = resolveConfig(proj, {
		policy: { codegraph: { excludedProjects: [proj] } },
		local: { enabled: true },
		global: { codegraph: { enabled: true } },
	});
	assert.equal(excluded.enabled, false);
	assert.equal(excluded.disabledBy, "policy");

	const disabled = resolveConfig(proj, {
		policy: { codegraph: { enabled: false } },
		local: { enabled: true },
	});
	assert.equal(disabled.enabled, false);
	assert.equal(disabled.disabledBy, "policy");
});

test("local excludedProjects replace the global list, and the policy list always applies", () => {
	const a = temp("pcs-list-a-");
	const b = temp("pcs-list-b-");
	const c = temp("pcs-list-c-");
	const global = { codegraph: { excludedProjects: [a] } };
	const local = { excludedProjects: [b] };
	const policy = { codegraph: { excludedProjects: [c] } };

	// a was only in the global list; the local list replaces it, so a is enabled again.
	assert.equal(resolveConfig(a, { global, local, policy }).enabled, true);
	// b is in the local list only.
	assert.equal(resolveConfig(b, { global, local, policy }).enabled, false);
	assert.equal(resolveConfig(b, { global, local, policy }).disabledBy, "excluded");
	// c is in the mandatory policy list and stays disabled even when the local config opts its project in.
	assert.equal(resolveConfig(c, { global, local: { enabled: true }, policy }).enabled, false);
	assert.equal(resolveConfig(c, { global, local: { enabled: true }, policy }).disabledBy, "policy");
});

test("excludedProjects are normalized to one canonical form and de-duplicated", () => {
	const proj = temp("pcs-norm-");
	const withSep = proj + (process.platform === "win32" ? "\\" : "/");
	const global = { codegraph: { excludedProjects: [proj, withSep, proj] } };
	const out = resolveConfig(proj, { global });
	assert.deepEqual(out.excludedProjects, [canonicalRoot(proj)]);
	assert.equal(out.enabled, false);
	assert.equal(out.disabledBy, "excluded");
});

test("a project excluded by its mapped-drive path is also excluded by its UNC path", { skip: mappedDrive() === undefined && "no mapped network drive on this machine" }, () => {
	const { drive, unc } = mappedDrive()!;
	const global = { codegraph: { excludedProjects: [drive] } };
	assert.equal(resolveConfig(unc, { global }).enabled, false);
});

test("worktreeAutomaticOperation: a disabled main project prevents automatic worktree index/seed", () => {
	const parent = resolved({ enabled: false, disabledBy: "global" });
	const worktree = resolved({ enabled: true });
	assert.deepEqual(worktreeAutomaticOperation(parent, worktree), { allowed: false, reason: "parent-disabled" });
});

test("worktreeAutomaticOperation: an enabled parent defers to the worktree's own configuration", () => {
	const parent = resolved({ enabled: true });
	assert.deepEqual(worktreeAutomaticOperation(parent, resolved({ enabled: true })), { allowed: true, reason: "allowed" });
	assert.deepEqual(worktreeAutomaticOperation(parent, resolved({ enabled: false, disabledBy: "local" })), { allowed: false, reason: "worktree-disabled" });
});

test("worktreeAutomaticOperation: asking before the first index is never consent, even when a prompt could be shown", () => {
	const parent = resolved({ enabled: true });
	const asking = resolved({ enabled: true, initialization: { askBeforeFirstIndex: true, timeoutMinutes: 10 } });
	assert.deepEqual(worktreeAutomaticOperation(parent, asking), { allowed: false, reason: "needs-consent" });
	assert.deepEqual(worktreeAutomaticOperation(parent, resolved({ enabled: true })), { allowed: true, reason: "allowed" });
});

test("worktree inheritance through resolveConfig: a disabled main project stops the worktree even when the worktree opts in", () => {
	const parent = resolveConfig(temp("pcs-wt-parent-"), { global: { codegraph: { enabled: false } } });
	const worktree = resolveConfig(temp("pcs-wt-child-"), {
		global: { codegraph: { enabled: false } },
		local: { enabled: true },
	});
	assert.deepEqual(worktreeAutomaticOperation(parent, worktree), { allowed: false, reason: "parent-disabled" });
});

test("readConfigFile reports missing, ok and error distinctly", () => {
	const dir = temp("pcs-read-");
	assert.deepEqual(readConfigFile(join(dir, "missing.json")), { status: "missing" });

	writeFileSync(join(dir, "empty.json"), "  \n");
	assert.deepEqual(readConfigFile(join(dir, "empty.json")), { status: "missing" });

	writeFileSync(join(dir, "good.json"), JSON.stringify({ codegraph: { enabled: false } }));
	assert.deepEqual(readConfigFile(join(dir, "good.json")), { status: "ok", value: { codegraph: { enabled: false } } });

	writeFileSync(join(dir, "bad.json"), "{ nope");
	const bad = readConfigFile(join(dir, "bad.json"));
	assert.equal(bad.status, "error");
	assert.ok((bad as { error: string }).error.includes("invalid JSON"));
});

test("readConfigFile distinguishes a missing file (ENOENT) from a present but unreadable one", () => {
	const dir = temp("pcs-read-err-");
	assert.deepEqual(readConfigFile(join(dir, "absent.json")), { status: "missing" });

	// A directory exists but cannot be read as a file: a real read error, never ENOENT.
	const unreadable = join(dir, "subdir");
	mkdirSync(unreadable);
	const result = readConfigFile(unreadable);
	assert.equal(result.status, "error");
	assert.ok((result as { error: string }).error.length > 0);
});

/**
 * Mirrors a readConfigFile envelope (they carry a Symbol marker no JSON can fake), built from a
 * guaranteed-missing file's marker so it cannot depend on the current working directory (review
 * finding R3-test-envelope-helper-cwd-dependent).
 */
function withFileMarker(envelope: Record<string, unknown>): unknown {
	const result = readConfigFile(join(temp("pcs-marker-"), "absent.json"));
	const marker = Object.getOwnPropertySymbols(result)[0];
	if (marker !== undefined) envelope[marker] = true;
	return envelope;
}
const withFileError = (error: string) => withFileMarker({ status: "error", error });

test("a present but malformed or unreadable managed policy fails closed instead of permitting initialization", () => {
	const proj = temp("pcs-policy-bad-");
	const out = resolveConfig(proj, {
		policy: withFileError("invalid JSON in /policy.json: boom"),
		local: { enabled: true },
		global: { codegraph: { enabled: true } },
	});
	assert.equal(out.enabled, false);
	assert.equal(out.disabledBy, "policy");
	assert.ok(out.errors.some((e) => e.includes("invalid JSON")));
});

test("a missing managed policy (ENOENT) is no policy, so resolution falls back normally", () => {
	const proj = temp("pcs-policy-missing-");
	const out = resolveConfig(proj, { policy: { status: "missing" }, local: { enabled: true } });
	assert.equal(out.enabled, true);
	assert.equal(out.disabledBy, undefined);
	assert.deepEqual(out.errors, []);
});

test("a parseable but invalid policy fails closed too: wrong-type enabled, bad excludedProjects", () => {
	// A mandatory policy that parses but holds invalid values must never relax a restriction (review
	// finding R3-policy-invalid-field-fails-open): any parse-layer error in the policy fails closed.
	// Only a real file-read envelope (marked) unwraps to the parsed value; the marker is what no JSON can fake.
	for (const invalidPolicy of [
		{ codegraph: { enabled: "false" } },
		{ codegraph: { excludedProjects: "everything" } },
		["top-level array"],
	]) {
		const out = resolveConfig(temp("pcs-policy-valid-json-"), {
			policy: withFileMarker({ status: "ok", value: invalidPolicy }),
			local: { enabled: true },
		});
		assert.equal(out.enabled, false, JSON.stringify(invalidPolicy));
		assert.equal(out.disabledBy, "policy");
		assert.ok(out.errors.some((e) => e.startsWith("policy: ")));
	}
});

test("a malformed global or local file is advisory: its error is surfaced but it does not block", () => {
	const proj = temp("pcs-global-bad-");
	const out = resolveConfig(proj, { global: withFileError("invalid JSON in global.json") });
	assert.equal(out.enabled, true, "only the policy fails closed; global stays advisory");
	assert.deepEqual(out.errors, ["global: invalid JSON in global.json"]);
});

test("readConfigFile's error for a malformed policy file, fed to resolveConfig, disables the project", () => {
	const dir = temp("pcs-policy-e2e-");
	writeFileSync(join(dir, "policy.json"), "{ nope");
	const read = readConfigFile(join(dir, "policy.json"));
	assert.equal(read.status, "error");
	const out = resolveConfig(temp("pcs-proj-"), { policy: read, local: { enabled: true } });
	assert.equal(out.enabled, false);
	assert.equal(out.disabledBy, "policy");
});

test("a project file that literally contains a status key stays parsed configuration, never an envelope", () => {
	const proj = temp("pcs-envelope-ambiguity-");
	// Without the fix, sourceInput mistook { enabled: false, status: "ok" } for a file-read envelope and
	// dropped the real enabled: false (CodeRabbit PR #16, unknown-key finding).
	const out = resolveConfig(proj, { local: { enabled: false, status: "ok" } });
	assert.equal(out.enabled, false, "the local opt-out survives a status key in the parsed JSON");
	assert.equal(out.disabledBy, "local");
	assert.deepEqual(out.errors, []);
});

test("scalar precedence: a higher layer's enabled wins over a lower layer's enabled false", () => {
	const P = join("C:/", "no-such-project-for-config-tests");
	// policy true over local false and over global false
	const policyTrueLocalFalse = resolveConfig(P, { policy: { enabled: true }, local: { enabled: false }, global: { enabled: false } });
	assert.equal(policyTrueLocalFalse.enabled, true, "policy true outranks both a local false and a global false");
	assert.equal(policyTrueLocalFalse.disabledBy, undefined);
	// local true over global false (the old code let the global false override the local true)
	const localTrueGlobalFalse = resolveConfig(P, { local: { enabled: true }, global: { enabled: false } });
	assert.equal(localTrueGlobalFalse.enabled, true, "local true outranks the global false");
	assert.equal(localTrueGlobalFalse.disabledBy, undefined);
	// local false still disables when no higher layer sets enabled
	const localFalseOnly = resolveConfig(P, { local: { enabled: false } });
	assert.equal(localFalseOnly.enabled, false, "local false keeps disabling when no higher layer speaks");
	assert.equal(localFalseOnly.disabledBy, "local");
	// local unset, global false still disables (previous default behavior)
	const globalFalseOnly = resolveConfig(P, { global: { enabled: false } });
	assert.equal(globalFalseOnly.enabled, false, "global false keeps disabling when local is silent");
	assert.equal(globalFalseOnly.disabledBy, "global");
});

test("config file locations are namespaced under the config home and the project .pi directory", () => {
	assert.equal(defaultConfigPaths("/cfg").global, join("/cfg", GLOBAL_CONFIG_FILENAME));
	assert.equal(defaultConfigPaths("/cfg").policy, join("/cfg", POLICY_CONFIG_FILENAME));
	assert.equal(localConfigPath("/proj"), join("/proj", ".pi", LOCAL_CONFIG_FILENAME));
});
