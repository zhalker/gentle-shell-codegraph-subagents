// pi-mcp-adapter compatibility: when CODEGRAPH_SUBAGENTS_MCP_ADAPTER=1 the package reads and
// normalizes the adapter's mcp-adapter.json (Pi schema: directTools/disabled) instead of Pi's own mcp.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	adapterCodegraphTool,
	inspectEffectiveMcpExposure,
	inspectMcpExposure,
	isCodegraphServerMissing,
	mcpConfigName,
	mcpMode,
	MCP_ADAPTER_ENV,
	normalizeMcpConfig,
} from "../src/mcp.ts";
import { CODEGRAPH_ADAPTER_TOOL, CODEGRAPH_MCP_TOOL } from "../src/agents.ts";

const adapter = (codegraph: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
	JSON.stringify({ settings: { freezeDirectTools: true }, mcpServers: { codegraph, engram: { command: "node" } }, ...extra }, null, 2) + "\n";

test("adapter S1: the mode is selected by CODEGRAPH_SUBAGENTS_MCP_ADAPTER=1 and defaults to Pi's own mcp.json", () => {
	assert.equal(mcpMode({}), "builtin");
	assert.equal(mcpMode({ [MCP_ADAPTER_ENV]: "0" }), "builtin");
	assert.equal(mcpMode({ [MCP_ADAPTER_ENV]: "" }), "builtin");
	assert.equal(mcpMode({ [MCP_ADAPTER_ENV]: "1" }), "adapter");
	assert.equal(mcpConfigName("builtin"), "mcp.json");
	assert.equal(mcpConfigName("adapter"), "mcp-adapter.json");
});

test("adapter S2: selects the explore tool as a direct tool and keeps every other key and server", () => {
	const out = JSON.parse(normalizeMcpConfig(adapter({ command: "codegraph", args: ["serve", "--mcp"] }), "adapter"));
	assert.deepEqual(out.mcpServers.codegraph, { command: "codegraph", args: ["serve", "--mcp"], directTools: [CODEGRAPH_ADAPTER_TOOL] });
	assert.deepEqual(out.mcpServers.engram, { command: "node" });
	assert.deepEqual(out.settings, { freezeDirectTools: true });
	assert.equal(normalizeMcpConfig(out === undefined ? "" : JSON.stringify(out, null, 2) + "\n", "adapter"), JSON.stringify(out, null, 2) + "\n");
});

test("adapter S2: directTools: true already exposes explore directly and is left byte for byte", () => {
	const input = adapter({ command: "codegraph", directTools: true });
	assert.equal(normalizeMcpConfig(input, "adapter"), input);
	assert.equal(inspectMcpExposure(input, "adapter"), undefined);
});

test("adapter S2: an existing directTools list gets explore appended, keeping the tools it names", () => {
	const out = JSON.parse(normalizeMcpConfig(adapter({ command: "codegraph", directTools: ["codegraph_query"] }), "adapter"));
	assert.deepEqual(out.mcpServers.codegraph.directTools, ["codegraph_query", CODEGRAPH_ADAPTER_TOOL]);
	assert.equal(normalizeMcpConfig(adapter({ command: "codegraph", directTools: [CODEGRAPH_ADAPTER_TOOL] }), "adapter"), adapter({ command: "codegraph", directTools: [CODEGRAPH_ADAPTER_TOOL] }));
});

test("adapter S2: a disabled server, search mode or tool filters are preserved and reported", () => {
	for (const [entry, expected] of [
		[{ command: "codegraph", disabled: true }, "disabled"],
		[{ command: "codegraph", directTools: "search" }, "search"],
		[{ command: "codegraph", excludeTools: [CODEGRAPH_ADAPTER_TOOL] }, "hidden"],
		[{ command: "codegraph", includeTools: ["codegraph_query"] }, "hidden"],
	] as Array<[Record<string, unknown>, string]>) {
		const input = adapter(entry);
		assert.equal(normalizeMcpConfig(input, "adapter"), input, JSON.stringify(entry));
		assert.equal(inspectMcpExposure(input, "adapter"), expected, JSON.stringify(entry));
	}
	// A server reachable only through the proxy is reported as such and is the one case normalization edits.
	const proxy = adapter({ command: "codegraph" });
	assert.equal(inspectMcpExposure(proxy, "adapter"), "proxy");
});

test("adapter S2: wildcard selectors in includeTools/excludeTools are matched against the explore tool", () => {
	for (const entry of [
		{ command: "codegraph", excludeTools: ["codegraph_*"] },
		{ command: "codegraph", includeTools: ["codegraph_web_*"] },
	]) {
		const input = adapter(entry);
		assert.equal(normalizeMcpConfig(input, "adapter"), input, JSON.stringify(entry));
		assert.equal(inspectMcpExposure(input, "adapter"), "hidden", JSON.stringify(entry));
	}
});

test("adapter S2: the global settings.directTools default counts when the server sets no directTools", () => {
	const global = JSON.stringify({ settings: { directTools: true }, mcpServers: { codegraph: { command: "codegraph" } } }, null, 2) + "\n";
	assert.equal(normalizeMcpConfig(global, "adapter"), global);
	assert.equal(inspectMcpExposure(global, "adapter"), undefined);
	const search = JSON.stringify({ settings: { directTools: "search" }, mcpServers: { codegraph: { command: "codegraph" } } }, null, 2) + "\n";
	assert.equal(normalizeMcpConfig(search, "adapter"), search);
	assert.equal(inspectMcpExposure(search, "adapter"), "search");
	// A per-server directTools overrides the global default.
	const override = JSON.stringify({ settings: { directTools: "search" }, mcpServers: { codegraph: { command: "codegraph", directTools: ["codegraph_explore"] } } }, null, 2) + "\n";
	assert.equal(inspectMcpExposure(override, "adapter"), undefined);
});

test("adapter S2: a wildcard selector that does not match the explore tool's names leaves the server as it is", () => {
	const input = adapter({ command: "codegraph", excludeTools: ["codegraph_web_*"] });
	assert.equal(normalizeMcpConfig(input, "adapter").includes("directTools"), true, "explore is not excluded, so it is selected");
	assert.equal(inspectMcpExposure(adapter({ command: "codegraph", excludeTools: ["mcp__codegraph_*"] }), "adapter"), "hidden");
});

test("adapter S2: a trusted project's adapter override is inspected on top of the global server", () => {
	const global = adapter({ command: "codegraph", directTools: true });
	const project = JSON.stringify({ mcpServers: { codegraph: { excludeTools: [CODEGRAPH_ADAPTER_TOOL] } } });
	assert.equal(inspectEffectiveMcpExposure(global, project, "adapter"), "hidden");
	assert.equal(inspectEffectiveMcpExposure(global, undefined, "adapter"), undefined);
	const replaced = JSON.stringify({ mcpServers: { codegraph: { command: "other" } } });
	assert.equal(inspectEffectiveMcpExposure(global, replaced, "adapter"), undefined, "the adapter merges fields, so the global directTools is inherited");
});

test("adapter S3: the adapter's server presence is read from mcp-adapter.json, with socket as a transport", () => {
	const global = adapter({ command: "codegraph" });
	assert.equal(isCodegraphServerMissing(global, undefined, false, "adapter"), false);
	assert.equal(isCodegraphServerMissing("{}", undefined, false, "adapter"), true);
	assert.equal(isCodegraphServerMissing("{}", undefined, true, "adapter"), false);
	const socket = JSON.stringify({ mcpServers: { codegraph: { socket: "/tmp/codegraph.sock" } } });
	assert.equal(isCodegraphServerMissing(socket, undefined, false, "adapter"), false);
	const projectOnly = JSON.stringify({ mcpServers: { codegraph: { directTools: true } } });
	assert.equal(isCodegraphServerMissing("{}", projectOnly, false, "adapter"), true);
	assert.equal(isCodegraphServerMissing(global, projectOnly, false, "adapter"), false);
});

// The adapter prefixes a direct tool as `joinToolName` does in its own types.ts: `server`/`short` mode gives
// `<server>_<tool>` unless the tool already starts with that prefix, `none` leaves it bare, and `mcp` mode
// gives `mcp__<server>_<tool>`. Checked against the installed adapter's formatToolName.
test("adapter S4: the direct tool name follows the adapter toolPrefix; default and non-mcp prefixes yield codegraph_explore", () => {
	assert.equal(adapterCodegraphTool(undefined), CODEGRAPH_ADAPTER_TOOL);
	assert.equal(adapterCodegraphTool("not json"), CODEGRAPH_ADAPTER_TOOL);
	assert.equal(adapterCodegraphTool(adapter({ command: "codegraph" })), CODEGRAPH_ADAPTER_TOOL);
	assert.equal(adapterCodegraphTool(JSON.stringify({ settings: { toolPrefix: "short" }, mcpServers: { codegraph: {} } })), CODEGRAPH_ADAPTER_TOOL);
	assert.equal(adapterCodegraphTool(JSON.stringify({ settings: { toolPrefix: "none" }, mcpServers: { codegraph: {} } })), CODEGRAPH_ADAPTER_TOOL);
	assert.equal(adapterCodegraphTool(JSON.stringify({ settings: { toolPrefix: "mcp" }, mcpServers: { codegraph: {} } })), "mcp__codegraph_codegraph_explore");
	assert.equal(adapterCodegraphTool(JSON.stringify({ settings: { toolPrefix: "mcp" }, mcpServers: { codegraph: { toolPrefix: "server" } } })), CODEGRAPH_ADAPTER_TOOL);
	assert.equal(adapterCodegraphTool(JSON.stringify({ settings: { toolPrefix: "server" }, mcpServers: { codegraph: { toolPrefix: "mcp" } } })), "mcp__codegraph_codegraph_explore");
});
