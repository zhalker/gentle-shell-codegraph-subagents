import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CODEGRAPH_MCP_TOOL, isCodegraphExploreTool } from "./agents.ts";
import type { PerCaseOutcome } from "./prefetch.ts";
import { SKILL_REMINDER_TYPE } from "./skill-reminder.ts";

// A live explorer run had the CodeGraph MCP tool, was told to use it only "in an already indexed workspace",
// checked with Pi's find tool, got nothing because .codegraph/ is git-ignored, and never called CodeGraph.
// The extension can see the index, so it states the fact instead of leaving the model to guess.

export const INDEX_NOTICE_TYPE = "codegraph-index-notice";
export const INDEX_NOTICE_MARKER = "[codegraph-index]";

/** Nearest directory at or above cwd holding .codegraph/codegraph.db. */
export function findIndexRoot(cwd: string, exists: (path: string) => boolean = existsSync): string | undefined {
	for (let dir = resolve(cwd); ;) {
		if (exists(join(dir, ".codegraph", "codegraph.db"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** CodeGraph tools among the selected ones; the MCP wildcard stands for the explore tool. */
export function codegraphTools(selectedTools: readonly string[]): string[] {
	const tools: string[] = [];
	if (selectedTools.includes("codegraph")) tools.push("codegraph");
	// Any name a Pi MCP stack gives explore counts: Pi's own `mcp__codegraph__codegraph_explore`, the
	// adapter's `codegraph_explore` (or its `mcp`-prefixed form), and the MCP wildcard.
	const explore = selectedTools.find((tool) => isCodegraphExploreTool(tool) || tool === "mcp__codegraph__*");
	if (explore !== undefined) tools.push(explore === "mcp__codegraph__*" ? CODEGRAPH_MCP_TOOL : explore);
	return tools;
}

/**
 * Tools to consider for the notice. In a subagent child the MCP tools are not in selectedTools yet when
 * before_agent_start runs, so the tool list gentle-pi requested for the child counts too.
 */
export function noticeTools(selectedTools: readonly string[], requestedToolsEnv: string | undefined, child: boolean): string[] {
	const requested = child ? (requestedToolsEnv ?? "").split(",").map((tool) => tool.trim()).filter(Boolean) : [];
	return [...new Set([...selectedTools, ...requested])];
}

function toolLine(tools: string[]): string {
	const parts: string[] = [];
	if (tools.includes("codegraph")) parts.push('the `codegraph` tool (operation "explore" with symbol names or a question returns verbatim source plus call paths; "query" searches symbols)');
	for (const tool of tools) {
		if (tool !== "codegraph" && isCodegraphExploreTool(tool)) parts.push(`\`${tool}\` (verbatim source plus call paths in one call)`);
	}
	return parts.join(", or ");
}

export function indexNotice(root: string, tools: string[]): string {
	return [
		`${INDEX_NOTICE_MARKER} This workspace HAS a CodeGraph index at ${root}. The extension verified that .codegraph/codegraph.db exists.`,
		`- To locate or understand code (where X is defined, who calls Y, how Z works), call ${toolLine(tools)} FIRST, before grep, find or broad reads.`,
		"- Do not check whether the index exists: the extension already verified it. Pi's find and grep tools, fd and rg respect .gitignore, so they never show .codegraph/.",
		"- Use read for exact line ranges once you know the file, and grep for string literals CodeGraph does not index (translations, configs, docs) or when CodeGraph did not find what you need.",
		'- If CodeGraph reports a file "changed on disk after the last index sync", read that file directly with targeted line ranges instead of falling back to recursive search.',
	].join("\n");
}

export interface IndexNoticeInput {
	cwd: string;
	selectedTools: readonly string[];
	isUserPrompt: boolean;
	alreadySent: boolean;
	exists?: (path: string) => boolean;
}

/** The notice for the first user prompt of a session that has an index and a CodeGraph tool; otherwise undefined. */
export function chooseIndexNotice(input: IndexNoticeInput): string | undefined {
	if (!input.isUserPrompt || input.alreadySent) return undefined;
	const tools = codegraphTools(input.selectedTools);
	if (tools.length === 0) return undefined;
	const root = findIndexRoot(input.cwd, input.exists);
	return root === undefined ? undefined : indexNotice(root, tools);
}

/** What the extension can record for one explorer prefetch: its own cases plus a held init lock, which skips it. */
export type PrefetchOutcome = PerCaseOutcome | "skipped-init-running";

/** Appends one line of diagnostics to `file`; control characters in the folder become "?" so a record cannot be forged. */
function appendLog(dir: string, file: string, entry: { cwd: string; outcome: string; ms: number }): void {
	try {
		mkdirSync(dir, { recursive: true });
		const cwd = entry.cwd.replace(/[\u0000-\u001f\u007f]/g, "?");
		appendFileSync(join(dir, file), `${new Date().toISOString()}\t${entry.outcome}\t${entry.ms}ms\t${cwd}\n`);
	} catch {
		// Logging must never break a prompt.
	}
}

/**
 * Where this package writes its diagnostic logs: its own folder inside the Pi agent dir, so a host that resolves a
 * custom agent home writes them there instead of under a hardcoded `~/.pi/agent`.
 */
export const logDirectory = (agentDir: string): string => join(agentDir, "codegraph-subagents");

// Only a caller that names no directory falls back to the default Pi home (the tests do).
const DEFAULT_LOG_DIR = () => logDirectory(join(homedir(), ".pi", "agent"));

/** Appends one line per explorer prefetch, so a failure that the model never sees can still be diagnosed. */
export function logPrefetch(
	entry: { cwd: string; outcome: PrefetchOutcome; ms: number },
	dir: string = DEFAULT_LOG_DIR(),
): void {
	appendLog(dir, "prefetch.log", entry);
}

/**
 * Appends one line per compaction sync request. A compaction sync never notifies the session, not even when it
 * failed, so this log is the only place its result can be seen.
 */
export function logSync(
	entry: { cwd: string; outcome: string; ms: number },
	dir: string = DEFAULT_LOG_DIR(),
): void {
	appendLog(dir, "sync.log", entry);
}

export interface FirstPromptParts {
	/** The index notice, when this prompt gets one. */
	notice?: string;
	/** The codegraph-workflow skill reminder, when this prompt gets one. */
	reminder?: string;
	/** The CodeGraph pre-fetch of an explorer child, when it produced anything. */
	prefetch?: string;
	child: boolean;
	/** The session was compacted before: this message brings back what the summary dropped, never displayed. */
	afterCompaction?: boolean;
}

export interface PromptMessage {
	customType: string;
	content: string;
	display: boolean;
}

/**
 * The one message the first prompt carries. The type follows precedence reminder, then notice, then pre-fetch;
 * its content is the notice, then the reminder, then the pre-fetch. Only a notice shown to the main session is
 * displayed in the transcript; children keep it hidden, and so does every message sent again after a compaction.
 */
export function firstPromptMessage(input: FirstPromptParts): PromptMessage | undefined {
	const part = (text: string | undefined): string | undefined => (text !== undefined && text.length > 0 ? text : undefined);
	const notice = part(input.notice);
	const reminder = part(input.reminder);
	const prefetch = part(input.prefetch);
	const content = [notice, reminder, prefetch].filter((text): text is string => text !== undefined).join("\n\n");
	if (content.length === 0) return undefined;
	const customType = reminder !== undefined ? SKILL_REMINDER_TYPE : notice !== undefined ? INDEX_NOTICE_TYPE : "codegraph-prefetch";
	return { customType, content, display: !input.child && input.afterCompaction !== true && notice !== undefined };
}
