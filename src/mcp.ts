// CodeGraph MCP configuration: exposure normalization and warnings for the two Pi MCP stacks.
//
// `builtin` is Pi's own MCP (`~/.pi/agent/mcp.json`): `exposure`/`toolExposure` choose how a server's tools
// reach the model, `enabled: false` disables a server, and a direct tool is named `mcp__<server>__<tool>`.
// `adapter` is pi-mcp-adapter (`~/.pi/agent/mcp-adapter.json`): a server's `directTools` (true | ["tool"] |
// "search") is the equivalent of `toolExposure`, `disabled: true` turns it off, `includeTools`/`excludeTools`
// filter its tools, there is no `toolExposure`, and the direct tool name follows `toolPrefix` (default
// `server`, so `codegraph_explore`). Writing Pi's fields into the adapter file would be silently ignored.

import { CODEGRAPH_MCP_TOOL, EXPLORE } from "./agents.ts";

export { CODEGRAPH_ADAPTER_TOOL, CODEGRAPH_MCP_TOOL, isCodegraphExploreTool } from "./agents.ts";

/** Environment switch: any non-empty value other than `0` selects the pi-mcp-adapter stack. */
export const MCP_ADAPTER_ENV = "CODEGRAPH_SUBAGENTS_MCP_ADAPTER";

export type McpMode = "builtin" | "adapter";

/** Which MCP stack this process talks to, from the environment. Defaults to Pi's own MCP. */
export function mcpMode(env: Record<string, string | undefined> = process.env): McpMode {
	const value = env[MCP_ADAPTER_ENV]?.trim();
	return value !== undefined && value.length > 0 && value !== "0" ? "adapter" : "builtin";
}

/** The configuration file name of a stack, used in the agent dir and in a trusted project's `.pi` folder. */
export function mcpConfigName(mode: McpMode): string {
	return mode === "adapter" ? "mcp-adapter.json" : "mcp.json";
}

// The direct tool name the adapter registers for codegraph's explore tool, from one config file's text.
// Mirrors the adapter's `formatToolName(tool, server, resolveToolPrefix(definition, settings.toolPrefix))`:
// `server`/`short` give `<server>_<tool>` unless the tool already starts with that prefix, `none` leaves the
// bare name, and `mcp` gives `mcp__<server>_<tool>`. When the second file is given, its settings and codegraph
// entry merge field by field over the first one's, as the adapter merges a project file over the global one.
export function adapterCodegraphTool(globalText: string, projectText?: string): string {
	const global = parseObject(globalText);
	const project = parseObject(projectText);
	const settings = { ...(global?.settings as Record<string, unknown> | undefined), ...(project?.settings as Record<string, unknown> | undefined) };
	const entry = { ...codegraphEntry(global), ...codegraphEntry(project) };
	const prefix = typeof entry.toolPrefix === "string" ? entry.toolPrefix
		: typeof settings.toolPrefix === "string" ? settings.toolPrefix
		: "server";
	if (prefix === "none") return EXPLORE;
	if (prefix === "mcp") return `mcp__codegraph_${EXPLORE}`;
	// `joinToolName` skips the prefix when the tool already carries it, so `codegraph_explore` stays as is.
	return EXPLORE;
}

/** The direct tool name the active stack exposes for codegraph explore, given its configuration texts. */
export function codegraphMcpTool(mode: McpMode, globalText?: string, projectText?: string): string {
	if (mode !== "adapter") return CODEGRAPH_MCP_TOOL;
	return adapterCodegraphTool(globalText ?? "", projectText);
}

function parseObject(text: string | undefined): Record<string, unknown> | undefined {
	if (text === undefined) return undefined;
	try {
		const value = JSON.parse(text);
		return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
	} catch { return undefined; }
}

function codegraphEntry(config: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const servers = config?.mcpServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) return undefined;
	const entry = (servers as Record<string, unknown>).codegraph;
	return entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : undefined;
}

function globRegex(pattern: string): RegExp {
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`);
}

// The adapter's selectors match the original tool name and the names its prefix modes generate for it
// (getToolNameCandidates in its types.ts): `codegraph_explore` in `server`/`short`/`none` mode,
// `mcp__codegraph_codegraph_explore` in `mcp` mode, and `mcp__codegraph__codegraph_explore` as the
// Pi-style name.
function selectorCandidates(tool: string): string[] {
	return [...new Set([tool, `codegraph_${tool}`, `mcp__codegraph_${tool}`, `mcp__codegraph__${tool}`])];
}

function matchesSelector(patterns: unknown, tool: string): boolean {
	if (!Array.isArray(patterns)) return false;
	const candidates = selectorCandidates(tool);
	for (const pattern of patterns) {
		if (typeof pattern !== "string") continue;
		if (!pattern.includes("*") && !pattern.includes("?")) {
			if (candidates.includes(pattern)) return true;
		} else if (candidates.some((candidate) => globRegex(pattern).test(candidate))) {
			return true;
		}
	}
	return false;
}

/** How the adapter exposes codegraph's explore tool: `undefined` means it is registered directly. */
function adapterExposure(entry: Record<string, unknown>, tool: string, settings?: Record<string, unknown>): string | undefined {
	if (entry.disabled === true) return "disabled";
	if (matchesSelector(entry.excludeTools, tool)) return "hidden";
	if (Array.isArray(entry.includeTools) && entry.includeTools.length > 0 && !matchesSelector(entry.includeTools, tool)) return "hidden";
	// A per-server directTools overrides the global settings.directTools.
	const direct = entry.directTools !== undefined ? entry.directTools : settings?.directTools;
	if (direct === true) return undefined;
	if (direct === "search") return "search";
	if (Array.isArray(direct) && direct.includes(EXPLORE)) return undefined;
	return "proxy";
}

function settingsOf(config: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const settings = config?.settings;
	return settings && typeof settings === "object" && !Array.isArray(settings) ? settings as Record<string, unknown> : undefined;
}

function matchingExposure(entry: Record<string, unknown>): string | undefined {
	const tools = entry.toolExposure;
	if (!tools || typeof tools !== "object" || Array.isArray(tools)) return undefined;
	const values = tools as Record<string, unknown>;
	if (typeof values[EXPLORE] === "string") return values[EXPLORE] as string;
	for (const [pattern, exposure] of Object.entries(values)) {
		if (!pattern.includes("*") || typeof exposure !== "string") continue;
		const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
		if (regex.test(EXPLORE)) return exposure;
	}
	return undefined;
}

/** Missing is distinct from disabled, invalid configuration and servers registered by extensions. */
export function isCodegraphServerMissing(globalText: string, projectText?: string, registered = false, mode: McpMode = "builtin"): boolean {
	if (registered) return false;
	const global = parseObject(globalText);
	const project = projectText === undefined ? undefined : parseObject(projectText);
	if (!global || (projectText !== undefined && !project)) return false;
	const hasServer = (config: Record<string, unknown>): boolean => codegraphEntry(config) !== undefined;
	if (hasServer(global)) return false;
	if (!project || !hasServer(project)) return true;
	const entry = codegraphEntry(project)!;
	// A project-only override cannot create a server without a transport definition.
	return !("command" in entry || "url" in entry || "type" in entry || (mode === "adapter" && "socket" in entry));
}

/** Explicit restrictions must be respected, not overridden silently. */
export function inspectMcpExposure(text: string, mode: McpMode = "builtin"): string | undefined {
	const entry = codegraphEntry(parseObject(text));
	if (!entry) return undefined;
	if (mode === "adapter") return adapterExposure(entry, adapterCodegraphTool(text), settingsOf(parseObject(text)));
	if (entry.enabled === false) return "disabled";
	const selected = matchingExposure(entry);
	if (entry.exposure === "hidden" && selected === "direct") return "hidden-with-direct";
	if (selected !== undefined) return selected === "direct" ? undefined : selected;
	const exposure = typeof entry.exposure === "string" ? entry.exposure : "codemode";
	return exposure === "direct" ? undefined : exposure;
}

/** Inspect the effective file configuration, including a trusted project's override when supplied. */
export function inspectEffectiveMcpExposure(globalText: string, projectText?: string, mode: McpMode = "builtin"): string | undefined {
	const global = codegraphEntry(parseObject(globalText));
	const project = projectText === undefined ? undefined : codegraphEntry(parseObject(projectText));
	if (!project) return inspectMcpExposure(globalText, mode);
	if (mode === "adapter") {
		// The adapter merges a project entry field by field over the global one, so only the fields the
		// project sets win, and the settings of both files apply on top of the global server.
		const settings = { ...settingsOf(parseObject(globalText)), ...settingsOf(parseObject(projectText)) };
		const merged = JSON.stringify({ settings, mcpServers: { codegraph: { ...global, ...project } } });
		return inspectMcpExposure(merged, "adapter");
	}
	const replacement = "command" in project || "url" in project || "type" in project;
	const entry = replacement ? project : { ...global, ...project };
	return inspectMcpExposure(JSON.stringify({ mcpServers: { codegraph: entry } }), mode);
}

/** Select direct access for explore without changing the server-wide exposure. */
export function normalizeMcpConfig(text: string, mode: McpMode = "builtin"): string {
	let config: unknown;
	try {
		config = JSON.parse(text);
	} catch {
		return text;
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) return text;
	const servers = (config as { mcpServers?: unknown }).mcpServers;
	if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return text;
	const entry = codegraphEntry(config as Record<string, unknown>);
	if (!entry) return text;
	const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
	if (mode === "adapter") {
		// Nothing changes when explore is already direct, or when an explicit choice (off, a tool filter,
		// search mode) restricts it; those settings are preserved and reported by inspectMcpExposure.
		if (adapterExposure(entry, adapterCodegraphTool(text), settingsOf(config as Record<string, unknown>)) !== "proxy") return text;
		// A list that names other tools keeps them; explore is appended so the server's own selection stands.
		entry.directTools = Array.isArray(entry.directTools) ? [...entry.directTools, EXPLORE] : [EXPLORE];
		return JSON.stringify(config, null, indent) + "\n";
	}
	if (entry.enabled === false || matchingExposure(entry) !== undefined || entry.exposure === "hidden") return text;
	if (entry.toolExposure !== undefined && (typeof entry.toolExposure !== "object" || entry.toolExposure === null || Array.isArray(entry.toolExposure))) return text;
	entry.toolExposure = { ...(entry.toolExposure as Record<string, unknown> | undefined), [EXPLORE]: "direct" };
	return JSON.stringify(config, null, indent) + "\n";
}
