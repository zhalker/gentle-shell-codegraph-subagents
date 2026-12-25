// The rest of the package under pi-mcp-adapter: the file it reads and normalizes is mcp-adapter.json,
// the six agents get the adapter's own tool name, and the explorer/notice paths recognize that name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCodegraphSubagents, readCodegraphTool, readExposureWarning, readMissingServerWarning } from "../src/apply.ts";
import { CODEGRAPH_ADAPTER_TOOL, CODEGRAPH_MCP_TOOL, normalizeAgent } from "../src/agents.ts";
import { isExplorerChild } from "../src/prefetch.ts";
import { chooseIndexNotice, codegraphTools } from "../src/index-notice.ts";
import { applyToolOverlays, CODEGRAPH_DROPPIN, OVERLAY_DROPPIN_DIR } from "../src/tool-overlay.ts";

const AGENT = `---\nname: gentle-ai-verify\ndescription: v\ntools: read, bash\n---\n\nYou verify.\n`;
const MCP_ADAPTER = JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve", "--mcp"] } } }, null, 2) + "\n";

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "pcs-adapter-"));
	mkdirSync(join(dir, "agents"));
	writeFileSync(join(dir, "agents", "gentle-ai-verify.md"), AGENT);
	writeFileSync(join(dir, "mcp-adapter.json"), MCP_ADAPTER);
	return dir;
}

test("adapter S5: apply normalizes mcp-adapter.json and adds the adapter's tool name, not Pi's", () => {
	const dir = setup();
	writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { codegraph: { command: "codegraph" } } }, null, 2) + "\n");
	const result = applyCodegraphSubagents(dir, { mcpMode: "adapter", tool: CODEGRAPH_ADAPTER_TOOL });
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.changed, [join(dir, "mcp-adapter.json"), join(dir, "agents", "gentle-ai-verify.md")].sort());
	assert.equal(JSON.parse(readFileSync(join(dir, "mcp-adapter.json"), "utf8")).mcpServers.codegraph.directTools[0], CODEGRAPH_ADAPTER_TOOL);
	const agent = readFileSync(join(dir, "agents", "gentle-ai-verify.md"), "utf8");
	assert.ok(agent.includes(`tools: read, bash, ${CODEGRAPH_ADAPTER_TOOL}`), agent);
	assert.ok(!agent.includes(CODEGRAPH_MCP_TOOL), "Pi's name would not exist with the adapter installed");
	// Pi's own mcp.json is left byte for byte.
	assert.equal(readFileSync(join(dir, "mcp.json"), "utf8").includes("toolExposure"), false);
	// Idempotent on the second pass.
	assert.deepEqual(applyCodegraphSubagents(dir, { mcpMode: "adapter", tool: CODEGRAPH_ADAPTER_TOOL }), { changed: [], errors: [] });
});

test("adapter S5: normalizeAgent adds the tool name it is given, once", () => {
	const once = normalizeAgent(AGENT, CODEGRAPH_ADAPTER_TOOL);
	assert.ok(once.includes(`tools: read, bash, ${CODEGRAPH_ADAPTER_TOOL}`));
	assert.equal(normalizeAgent(once, CODEGRAPH_ADAPTER_TOOL), once);
	assert.equal(normalizeAgent(AGENT), normalizeAgent(AGENT, CODEGRAPH_MCP_TOOL), "the default stays Pi's own name");
});

test("adapter S5: normalizeAgent replaces Pi's tool name with the adapter's, so the allowlist names a tool that exists", () => {
	const withPiName = `---\nname: gentle-ai-verify\ndescription: v\ntools: read, ${CODEGRAPH_MCP_TOOL}\n---\n\nYou verify.\n`;
	const out = normalizeAgent(withPiName, CODEGRAPH_ADAPTER_TOOL);
	assert.ok(out.includes(`tools: read, ${CODEGRAPH_ADAPTER_TOOL}`), out);
	assert.ok(!out.includes(CODEGRAPH_MCP_TOOL), out);
	// Every other tool name stays where it was, in the order it was written.
	const list = `---\nname: gentle-ai-worker\ndescription: w\ntools:\n  - read\n  - ${CODEGRAPH_MCP_TOOL}\n  - bash\n---\n\nYou work.\n`;
	const listOut = normalizeAgent(list, CODEGRAPH_ADAPTER_TOOL);
	assert.ok(listOut.includes(`  - ${CODEGRAPH_ADAPTER_TOOL}\n  - bash`), listOut);
	// Another agent's tool list is never touched.
	const other = `---\nname: review-risk\ndescription: r\ntools: read, ${CODEGRAPH_MCP_TOOL}\n---\n\nYou review.\n`;
	assert.equal(normalizeAgent(other, CODEGRAPH_ADAPTER_TOOL), other);
});

test("adapter S5: the tool overlay adds the adapter's tool name to the six agents", () => {
	const configHome = mkdtempSync(join(tmpdir(), "pcs-adapter-overlay-"));
	const result = applyToolOverlays({ configHome, tool: CODEGRAPH_ADAPTER_TOOL });
	assert.deepEqual(result.changed, [join(configHome, OVERLAY_DROPPIN_DIR, CODEGRAPH_DROPPIN)]);
	const parsed = JSON.parse(readFileSync(join(configHome, OVERLAY_DROPPIN_DIR, CODEGRAPH_DROPPIN), "utf8")) as Record<string, { add: string[] }>;
	for (const entry of Object.values(parsed)) assert.deepEqual(entry.add, [CODEGRAPH_ADAPTER_TOOL]);
});

test("adapter S5: warnings read mcp-adapter.json, never mcp.json", () => {
	const dir = setup();
	const project = mkdtempSync(join(tmpdir(), "pcs-adapter-project-"));
	mkdirSync(join(project, ".pi"));
	// Pi's mcp.json says direct; the adapter file says proxy, and the adapter file is the one that counts.
	writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", toolExposure: { codegraph_explore: "direct" } } } }) + "\n");
	assert.equal(readExposureWarning(dir, project, false, "adapter"), "proxy");
	assert.equal(readMissingServerWarning(dir, project, false, false, "adapter"), false);
	const emptyDir = mkdtempSync(join(tmpdir(), "pcs-adapter-empty-"));
	writeFileSync(join(emptyDir, "mcp.json"), JSON.stringify({ mcpServers: { codegraph: { command: "codegraph" } } }) + "\n");
	assert.equal(readMissingServerWarning(emptyDir, project, false, false, "adapter"), true, "Pi's own file does not count in adapter mode");
});

test("adapter S5: readCodegraphTool reads the adapter tool name, including a project override and toolPrefix", () => {
	const dir = setup();
	const project = mkdtempSync(join(tmpdir(), "pcs-adapter-tool-"));
	mkdirSync(join(project, ".pi"));
	assert.equal(readCodegraphTool(dir, project, true, "adapter"), CODEGRAPH_ADAPTER_TOOL);
	writeFileSync(join(dir, "mcp-adapter.json"), JSON.stringify({ settings: { toolPrefix: "mcp" }, mcpServers: { codegraph: { command: "codegraph" } } }));
	assert.equal(readCodegraphTool(dir, project, true, "adapter"), "mcp__codegraph_codegraph_explore");
	// A project override changing the server's prefix wins over the global setting.
	writeFileSync(join(project, ".pi", "mcp-adapter.json"), JSON.stringify({ mcpServers: { codegraph: { toolPrefix: "server" } } }));
	assert.equal(readCodegraphTool(dir, project, true, "adapter"), CODEGRAPH_ADAPTER_TOOL);
	assert.equal(readCodegraphTool(dir, project, false, "adapter"), "mcp__codegraph_codegraph_explore", "an untrusted project is ignored");
	assert.equal(readCodegraphTool(dir, project, true, "builtin"), CODEGRAPH_MCP_TOOL);
});

test("adapter S6: the explorer child is recognized with either tool name", () => {
	const env = (tools: string) => ({ GENTLE_PI_AGENTS_CHILD: "1", GENTLE_PI_AGENTS_REQUESTED_TOOLS: tools });
	assert.equal(isExplorerChild(env(`read,grep,find,${CODEGRAPH_ADAPTER_TOOL}`)), true);
	assert.equal(isExplorerChild(env(`read,grep,find,${CODEGRAPH_MCP_TOOL}`)), true);
	assert.equal(isExplorerChild(env(`read,grep,find,${CODEGRAPH_ADAPTER_TOOL},bash`)), false);
	assert.equal(isExplorerChild(env("read,grep,find")), false);
});

test("adapter S6: the index notice recognizes the adapter's direct tool name", () => {
	assert.deepEqual(codegraphTools(["read", CODEGRAPH_ADAPTER_TOOL]), [CODEGRAPH_ADAPTER_TOOL]);
	assert.deepEqual(codegraphTools(["read", CODEGRAPH_MCP_TOOL]), [CODEGRAPH_MCP_TOOL]);
	assert.deepEqual(codegraphTools(["read", "codegraph_other"]), [], "only explore counts");
	const root = mkdtempSync(join(tmpdir(), "pcs-adapter-notice-"));
	mkdirSync(join(root, ".codegraph"));
	writeFileSync(join(root, ".codegraph", "codegraph.db"), "");
	const notice = chooseIndexNotice({ cwd: root, child: true, selectedTools: ["read", CODEGRAPH_ADAPTER_TOOL], isUserPrompt: true, alreadySent: false });
	assert.ok(notice && notice.includes(`\`${CODEGRAPH_ADAPTER_TOOL}\``), notice ?? "");
});

test("adapter S5: a second adapter run leaves no backup of mcp.json and backs up mcp-adapter.json once", () => {
	const dir = setup();
	applyCodegraphSubagents(dir, { mcpMode: "adapter", tool: CODEGRAPH_ADAPTER_TOOL });
	assert.equal(readFileSync(join(dir, "mcp-adapter.json.pre-codegraph-subagents.bak"), "utf8"), MCP_ADAPTER);
	assert.equal(existsSync(join(dir, "mcp.json.pre-codegraph-subagents.bak")), false);
});
