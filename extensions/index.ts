import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { applyCodegraphSubagents, readExposureWarning, readMissingServerWarning } from "../src/apply.ts";
import { CHILD_ENV, codegraphEngineVersion, codegraphIndexStale, prepareProject, readIndexVersionMarker, runCodegraph, writeIndexVersionMarker, type SessionStartReason } from "../src/autoindex.ts";
import { compactionSync, realSyncLock } from "../src/compaction-sync.ts";
import { gateAutomaticOperation, persistLocalPreference, runtimeConfig, statusLines } from "../src/config-runtime.ts";
import { exploreViaDaemon } from "../src/daemonclient.ts";
import { realInitLock, isInitLocked, isInitRunning } from "../src/initlock.ts";
import { chooseIndexNotice, firstPromptMessage, INDEX_NOTICE_TYPE, logPrefetch, logSync, noticeTools, type PrefetchOutcome } from "../src/index-notice.ts";
import { explorePerCase, prefetchForExplorer } from "../src/prefetch.ts";
import { messageText, promptContext, promptMessageLine } from "../src/prompt-context.ts";
import { seedSessionWorktrees } from "../src/session-seed.ts";
import { seedWorktreeIndex } from "../src/seed.ts";
import { applyToolOverlays, findGentlePiVersion, resolveConfigHome, shouldUseOverlay } from "../src/tool-overlay.ts";
import { worktreeOf } from "../src/worktree.ts";
import { warmUpDaemon } from "../src/warmup.ts";
import { repairFrozenAgentFiles, repairNotices, settleAgentFileRepairs, type RepairOutcome } from "../src/repair.ts";
import { chooseSkillReminder, SKILL_REMINDER_TYPE } from "../src/skill-reminder.ts";

// The repair never throws into extension loading or into a prompt: a failed repair is simply no repair.
function safeRepair(run: () => RepairOutcome): RepairOutcome | undefined {
	try {
		return run();
	} catch {
		return undefined;
	}
}

// Resolves the effective CodeGraph config for one project directory, reading the global and policy files
// under gentle-pi's config home and the project's own local file. Cheap and safe to run per session start,
// compaction and prompt: a missing file falls back normally and only a broken managed policy fails closed.
// It is also the worktree seeding policy provider: seedSessionWorktrees calls it once for the main checkout and
// once per worktree root, so each root resolves its own local file against the same global and policy files.
function projectConfig(cwd: string) {
	const configHome = resolveConfigHome({ home: homedir(), env: process.env, prefix: process.env.GENTLE_SHELL_PREFIX });
	return runtimeConfig(cwd, configHome);
}

// Asks before the first index of a project. False when there is no UI to ask (fail closed) or the user
// declines; true only on an explicit yes. Invoked only when the resolved config asks before the first index.
async function requestFirstIndexConsent(ctx: ExtensionContext): Promise<boolean> {
	if (!ctx.hasUI) return false;
	try {
		return await ctx.ui.confirm("CodeGraph", "This project has no CodeGraph index. Build one now? It may take several minutes on large projects.");
	} catch {
		return false;
	}
}

// The engine version is asked once per process; a subagent child or a /reload does no index work worth it.
let engineVersionProbe: Promise<string | undefined> | undefined;
function sessionEngineVersion(reason: SessionStartReason): Promise<string | undefined> {
	if (reason === "reload" || process.env[CHILD_ENV] === "1") return Promise.resolve(undefined);
	engineVersionProbe ??= codegraphEngineVersion();
	return engineVersionProbe;
}

// Starts the index sync (or first init, or a rebuild for a new engine version) and then the daemon warm-up in the
// background; the session never waits for them. The policy gate runs first, before any process is spawned.
async function startAutoIndex(reason: SessionStartReason, ctx: ExtensionContext): Promise<void> {
	const say = (text: string, level: "info" | "warning") => {
		if (ctx.hasUI) ctx.ui.notify(`gentle-shell-codegraph-subagents: ${text}`, level);
	};
	// The policy gate applies to the session's own project work. A child sharing its parent's project does
	// none, and a reload does none, so neither is gated here (a child handed its own worktree seeds or inits it
	// through prepareProject, and that child path is still ungated; the parent's background seeding of sibling
	// worktrees in session_start is gated per root through seedSessionWorktrees). The gate runs before the engine
	// version probe, so a disabled or consent-withheld project spawns nothing.
	let rebuildOnOutdatedEngine: boolean | undefined;
	let timeoutMs: number | undefined;
	if (reason !== "reload" && process.env[CHILD_ENV] !== "1") {
		try {
			const config = projectConfig(ctx.cwd);
			const gate = gateAutomaticOperation(config, existsSync(join(ctx.cwd, ".codegraph")));
			if (!gate.allowed) {
				if (gate.reason === "disabled") {
					say(`CodeGraph indexing is disabled for this project (${config.disabledBy ?? "configuration"})`, "info");
					return;
				}
				// A first index requires explicit consent; without a UI there is no way to ask, so nothing starts.
				const consented = await requestFirstIndexConsent(ctx);
				if (!consented) {
					say(ctx.hasUI ? "CodeGraph first index skipped: consent was not given" : "CodeGraph first index skipped: consent requires an interactive session", "info");
					return;
				}
				// The prompt can stay open for minutes: re-read the config, so a disable written while it was open
				// also revokes the consent just granted and stops the first index here (consent is per attempt, and
				// a config that cannot be re-read after consent falls through to the default path with it).
				const afterConsent = projectConfig(ctx.cwd);
				if (!afterConsent.enabled) {
					say(`CodeGraph indexing was disabled for this project (${afterConsent.disabledBy ?? "configuration"}) while consent was pending`, "info");
					return;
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
			// A gate that cannot be evaluated must never break startup: fall through to the default path.
		}
	}
	sessionEngineVersion(reason).then((engineVersion) => prepareProject({
		cwd: ctx.cwd,
		env: process.env,
		reason,
		exists: existsSync,
		engineVersion,
		readIndexVersion: () => readIndexVersionMarker(ctx.cwd, existsSync),
		writeIndexVersion: (version) => writeIndexVersionMarker(ctx.cwd, version),
		run: runCodegraph,
		lock: realInitLock,
		sync: realSyncLock,
		staleEngine: codegraphIndexStale,
		rebuildOnOutdatedEngine,
		timeoutMs,
		warm: (cwd) => warmUpDaemon(cwd),
		onStart: (action) => say(
			action === "init" ? "creating the CodeGraph index of this project..."
				: action === "seed" ? "seeding this worktree's CodeGraph index from the main repo's index..."
				: action === "reindex" ? "rebuilding the CodeGraph index for the new CodeGraph version..."
				: "syncing the CodeGraph index...", "info"),
		onIndexed: (result) => {
			if (result.joined && result.action === "reindex") say("another session is writing the CodeGraph index of this project; the rebuild for the new CodeGraph version is left to a later session", "info");
			else if (result.joined) say("another session is creating the CodeGraph index of this project", "info");
			else if (result.coalesced) say("another session is syncing the CodeGraph index of this project", "info");
			else if (result.queued) say("the CodeGraph index sync is waiting for the index to be free", "info");
			else if (result.unavailable) say(`could not coordinate the CodeGraph index sync in ${ctx.cwd}`, "warning");
			else if (!result.ok) say(`codegraph ${result.action === "reindex" ? "index" : result.action} failed in ${ctx.cwd}`, "warning");
			else say(result.action === "init" ? "CodeGraph index created"
				: result.action === "seed" ? "CodeGraph index seeded from the main repo and synced"
				: result.action === "reindex" ? "CodeGraph index rebuilt"
				: "CodeGraph index synced", "info");
		},
		onWarmStart: () => say("warming up CodeGraph...", "info"),
	}))
		.then((result) => {
			if (result.warm === "ok") say("CodeGraph ready", "info");
			else if (result.warm === "failed") say(`CodeGraph warm-up failed in ${ctx.cwd}`, "warning");
		})
		.catch(() => {
			// The session may already be gone; nothing to report to.
		});
}

// Reapplied on every session start so a reinstall (pi install, gentle-shell install)
// or a gentle-ai sync that rewrote the agent files is corrected on the next launch.
// Applies the CodeGraph wiring to gentle-pi: on gentle-pi >= 4.9.0 via the subagent tool overlay
// (a drop-in JSON under gentle-pi's config home), on older versions by rewriting the agent files.
// Both paths keep the mcp.json normalization; a failure never throws into session start.
export function applyCodegraphWiring(ctx: ExtensionContext): { changed: string[]; errors: string[] } {
	const agentDir = getAgentDir();
	const overlay = shouldUseOverlay(findGentlePiVersion(agentDir));
	let wiring: { changed: string[]; errors: string[] };
	if (overlay) {
		// Gentle-pi resolves its own config home from the bundled prefix first; our approximation passes
		// GENTLE_SHELL_PREFIX through and relies on the existing <prefix>/config/gentle-ai existence check.
		const configHome = resolveConfigHome({ home: homedir(), env: process.env, prefix: process.env.GENTLE_SHELL_PREFIX });
		const result = applyToolOverlays({ configHome });
		// In overlay mode the agent files stay untouched, so gentle-pi's installer keeps owning them.
		const apply = applyCodegraphSubagents(agentDir, { agentFiles: false });
		wiring = { changed: result.changed, errors: [...result.errors, ...apply.errors] };
	} else {
		const apply = applyCodegraphSubagents(agentDir);
		wiring = { changed: apply.changed, errors: apply.errors };
	}
	return wiring;
}

export default function (pi: ExtensionAPI) {
	let firstPromptSeen = false;
	// Runs at load, before gentle-pi's own startup install: a frozen agent file is moved aside here, so that
	// install recreates it from its assets and manages it again. A subagent child repairs nothing.
	const loadRepair = process.env.GENTLE_PI_AGENTS_CHILD === "1" ? undefined : safeRepair(() => repairFrozenAgentFiles({ agentDir: getAgentDir(), home: homedir(), env: process.env }));
	const notifyRepair = (ctx: ExtensionContext, outcome: RepairOutcome | undefined) => {
		if (!ctx.hasUI) return;
		for (const notice of repairNotices(outcome)) ctx.ui.notify(`gentle-shell-codegraph-subagents: ${notice.text}`, notice.level);
	};
	// The swap is settled once, on the first prompt of the parent session: gentle-pi's install has run by then.
	let swapSettled = false;
	// The summary of a compaction drops the first-prompt message; the next user prompt may send it again.
	pi.on("session_compact", (_event, ctx) => {
		firstPromptSeen = false;
		// A long session's index is only as fresh as its last sync, so a compaction asks for one in the
		// background: never an init, never a notification, and its result goes to sync.log. The policy gate
		// runs first, before any process is spawned: a disabled project requests no sync at all.
		const config = projectConfig(ctx.cwd);
		if (!config.enabled) return;
		void compactionSync({
			cwd: ctx.cwd,
			env: process.env,
			exists: existsSync,
			lock: realInitLock,
			sync: realSyncLock,
			run: runCodegraph,
			staleEngine: codegraphIndexStale,
			rebuildOnOutdatedEngine: config.sync.rebuildOnOutdatedEngineWarning,
			engineVersion: () => sessionEngineVersion("startup"),
			writeIndexVersion: (version) => writeIndexVersionMarker(ctx.cwd, version),
			log: (entry) => logSync(entry),
		});
	});

	// The first-prompt message as one short line that expands to the full text; what the model gets is unchanged.
	// Only displayed messages are drawn, so a message sent again after a compaction never shows.
	for (const customType of [SKILL_REMINDER_TYPE, INDEX_NOTICE_TYPE, "codegraph-prefetch"]) {
		pi.registerMessageRenderer?.(customType, (message, options, theme) => {
			const line = promptMessageLine(messageText(message.content), options.expanded, options.keyHint("app.tools.expand", options.expanded ? "to collapse" : "to expand"));
			return new Text(theme.fg("customMessageText", line), options.outputPad, 0);
		});
	}

	pi.on("session_start", async (event, ctx) => {
		void startAutoIndex(event.reason, ctx);
		// Seed the session repo's unindexed worktrees in the background, so the index exists before the first
		// subagent child is handed one. Never waits, never announces: a skipped worktree costs nothing. Each
		// worktree is a file copy plus one sync in that tree, so it answers with its own files, not the main
		// checkout's. The index policy (S10) is read per root from the real config files before any lock, copy or
		// sync: a disabled main project withholds every worktree, a disabled worktree or one that asks before its
		// first index is withheld (a background seed has no UI to ask), and a config that cannot be resolved fails
		// closed for that worktree.
		if (event.reason !== "reload") {
			void Promise.resolve().then(() => seedSessionWorktrees({ cwd: ctx.cwd, exists: existsSync, sourceBusy: (commonRoot) => isInitLocked(ctx.cwd) || isInitLocked(commonRoot), copy: (from, to) => {
				try { copyFileSync(from, to); return true; } catch { return false; }
			}, run: runCodegraph, lock: realInitLock, readSourceIndexVersion: (commonRoot) => readIndexVersionMarker(commonRoot, existsSync), writeIndexVersion: (root, version) => writeIndexVersionMarker(root, version), worktreePolicy: projectConfig })).catch(() => {});
		}
		// The precise hook, when it exists: gentle-pi emits its session worktree registry event on Pi's shared
		// extension event bus every time a worktree joins the session's working set (explicit register today).
		// Subscribing here makes seeding event-driven instead of scan-driven. The channel is still gentle-pi's
		// internal constant (see zh_lia/issues/gentle-shell-worktree-registry-event.md): a refactor that renames
		// it must only degrade to the scan above, never break the session, so both the string and the payload
		// are read defensively and the subscription is best-effort.
		try {
			const unsubscribeWorktreeEvent = pi.events?.on?.("gentle-pi:session-worktree-changed", (payload: unknown) => {
				try {
					const e = payload as { sessionId?: unknown } | undefined;
					if (!e || e.sessionId !== ctx.sessionManager.getSessionId()) return;
					// The same per-root index policy as the scan above: an event never bypasses it.
					void Promise.resolve().then(() => seedSessionWorktrees({ cwd: ctx.cwd, exists: existsSync, sourceBusy: (commonRoot) => isInitLocked(ctx.cwd) || isInitLocked(commonRoot), copy: (from, to) => {
						try { copyFileSync(from, to); return true; } catch { return false; }
					}, run: runCodegraph, lock: realInitLock, readSourceIndexVersion: (commonRoot) => readIndexVersionMarker(commonRoot, existsSync), writeIndexVersion: (root, version) => writeIndexVersionMarker(root, version), worktreePolicy: projectConfig })).catch(() => {});
				} catch { /* a failed event-driven seed just falls back to the next scan */ }
			});
			if (typeof unsubscribeWorktreeEvent === "function") pi.on("session_shutdown", () => unsubscribeWorktreeEvent());
		} catch { /* without the bus the scan at session start still covers every worktree it sees */ }
		try {
			const { changed, errors } = applyCodegraphWiring(ctx);
			if (!ctx.hasUI) return;
			if (changed.length > 0) ctx.ui.notify(`gentle-shell-codegraph-subagents: updated ${changed.length} item(s)`, "info");
			notifyRepair(ctx, loadRepair);
			if (errors.length > 0) ctx.ui.notify(`gentle-shell-codegraph-subagents: ${errors.length} item(s) skipped: ${errors[0]}`, "warning");
			const registered = pi.getMcpServers?.().some((server) => server.name === "codegraph") ?? false;
			if (process.env.GENTLE_PI_AGENTS_CHILD !== "1" && readMissingServerWarning(getAgentDir(), ctx.cwd, ctx.isProjectTrusted(), registered)) {
				ctx.ui.notify("gentle-shell-codegraph-subagents: CodeGraph MCP server was not found in the current configuration. Subagents may not have direct access; configure the server to enable it.", "warning");
			}
			const exposure = readExposureWarning(getAgentDir(), ctx.cwd, ctx.isProjectTrusted());
			if (exposure === "hidden-with-direct") ctx.ui.notify("gentle-shell-codegraph-subagents: CodeGraph server is hidden, but its direct explore exception is configured to expose that tool. Your settings were preserved.", "warning");
			else if (exposure) ctx.ui.notify(`gentle-shell-codegraph-subagents: CodeGraph explore is configured as ${exposure}; direct subagent access may be unavailable. Your setting was preserved.`, "warning");
		} catch {
			// Never block a session over this.
		}
	});

	// First prompt of a session: the skill reminder and, when there is an index, the notice that says so.
	// Only the explorer child: hand it the CodeGraph answer for its task before its first model call.
	// With no index, no daemon or too slow a daemon, nothing is added and the daemon warm-up starts on its own.
	pi.on("before_agent_start", async (event, ctx) => {
		try {
			const isUserPrompt = event.messageType === "user";
			const child = process.env.GENTLE_PI_AGENTS_CHILD === "1";
			if (!swapSettled) {
				swapSettled = true;
				if (!child) notifyRepair(ctx, safeRepair(() => settleAgentFileRepairs({ agentDir: getAgentDir(), env: process.env })));
			}
			// Already sent means still in what the model sees: after a compaction both come back once.
			const state = promptContext(ctx.sessionManager.getBranch());
			const alreadySent = firstPromptSeen || state.reminderInContext;
			const reminder = chooseSkillReminder({
				expectedPath: join(import.meta.dirname, "..", "skills", "codegraph-workflow", "SKILL.md"),
				skills: event.systemPromptOptions?.skills ?? [],
				child,
				systemPrompt: event.systemPrompt,
				// A worker child is recognised by where gentle-pi put its body, not by a marker in its file.
				argv: process.argv,
				alreadySent,
				isUserPrompt,
			});
			// A disabled or excluded project is not directed to CodeGraph: neither the index notice nor the
			// explorer prefetch is produced for it.
			const indexingDisabled = !projectConfig(ctx.cwd).enabled;
			const notice = indexingDisabled ? undefined : chooseIndexNotice({
				cwd: ctx.cwd,
				selectedTools: noticeTools(event.systemPromptOptions?.selectedTools ?? [], process.env.GENTLE_PI_AGENTS_REQUESTED_TOOLS, child),
				isUserPrompt,
				alreadySent: state.noticeInContext,
			});
			// The loaded context files are not inspected: a conflicting rule is neither detected nor reported.
			if (isUserPrompt) firstPromptSeen = true;
			const prompt = isUserPrompt ? event.prompt : undefined;
			// The first prompt does wait for this, bounded by the daemon timeout; its outcome is always logged.
			let outcome: PrefetchOutcome | undefined;
			const started = Date.now();
			const content = indexingDisabled ? undefined : await prefetchForExplorer({
				env: process.env,
				prompt,
				cwd: ctx.cwd,
				exists: existsSync,
				initRunning: (cwd) => {
					// Only an init creates the database; a sync of an existing index leaves the prefetch to do its work.
					const held = isInitRunning(cwd);
					if (held) outcome = "skipped-init-running";
					return held;
				},
				explore: async (query, cwd) => {
					const result = await explorePerCase(query, cwd, {
						daemon: (q, c, timeoutMs) => exploreViaDaemon(c, q, timeoutMs),
						warm: (c) => warmUpDaemon(c, undefined, { background: true }),
					});
					outcome = result.outcome;
					return result.text;
				},
			});
			if (outcome !== undefined) logPrefetch({ cwd: ctx.cwd, outcome, ms: Date.now() - started });
			const message = firstPromptMessage({ notice, reminder, prefetch: content, child, afterCompaction: state.afterCompaction });
			return message === undefined ? undefined : { message };
		} catch {
			return undefined;
		}
	});

	// The /codegraph command reads and writes only the project's local preference file (and reads the global
	// and policy files for status and the override check). Disabling never deletes the index, and enabling a
	// project a managed policy still disables is reported as overridden, never as a silent success.
	pi.registerCommand("codegraph", {
		description: "Manage CodeGraph indexing for this project (enable, disable, status)",
		getArgumentCompletions: (prefix) => {
			const subcommands = ["enable", "disable", "status"].filter((name) => name.startsWith(prefix.trim()));
			return subcommands.length > 0 ? subcommands.map((name) => ({ value: name, label: name })) : null;
		},
		handler: async (args, ctx) => {
			const subcommand = (args.trim().split(/\s+/)[0] ?? "").toLowerCase();
			const configHome = resolveConfigHome({ home: homedir(), env: process.env, prefix: process.env.GENTLE_SHELL_PREFIX });
			if (subcommand === "status") {
				const lines = statusLines(runtimeConfig(ctx.cwd, configHome));
				ctx.ui.notify(`gentle-shell-codegraph-subagents: ${lines.join(" ")}`, "info");
				return;
			}
			if (subcommand === "enable" || subcommand === "disable") {
				const enabled = subcommand === "enable";
				const result = persistLocalPreference(ctx.cwd, configHome, enabled);
				if (result.status === "error") {
					ctx.ui.notify(`gentle-shell-codegraph-subagents: could not save the local preference: ${result.error}`, "error");
					return;
				}
				if (result.policyWins) {
					ctx.ui.notify("gentle-shell-codegraph-subagents: saved `enabled: true` locally, but a managed policy still disables CodeGraph for this project.", "warning");
				} else {
					ctx.ui.notify(`gentle-shell-codegraph-subagents: CodeGraph indexing ${enabled ? "enabled" : "disabled"} for this project.`, "info");
				}
				return;
			}
			ctx.ui.notify("gentle-shell-codegraph-subagents: usage: /codegraph enable | disable | status", "warning");
		},
	});
}
