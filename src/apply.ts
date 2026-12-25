import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeAgent } from "./agents.ts";
import { codegraphMcpTool, inspectEffectiveMcpExposure, isCodegraphServerMissing, mcpConfigName, mcpMode, normalizeMcpConfig, type McpMode } from "./mcp.ts";

export interface ApplyResult {
	/** Files that were rewritten. */
	changed: string[];
	/** One message per file that could not be processed. */
	errors: string[];
}

const BACKUP_SUFFIX = ".pre-codegraph-subagents.bak";

/** Reads the effective file settings only; untrusted project configuration is not loaded by Pi. */
export function readExposureWarning(agentDir: string, cwd: string, projectTrusted: boolean, mode: McpMode = mcpMode()): string | undefined {
	const read = (path: string): string | undefined => {
		try { return readFileSync(path, "utf8"); } catch { return undefined; }
	};
	const file = mcpConfigName(mode);
	const global = read(join(agentDir, file)) ?? "{}";
	const project = projectTrusted ? read(join(cwd, ".pi", file)) : undefined;
	return inspectEffectiveMcpExposure(global, project, mode);
}

/** Reports absent file configuration without creating it; registered servers also count. */
export function readMissingServerWarning(agentDir: string, cwd: string, projectTrusted: boolean, registered = false, mode: McpMode = mcpMode()): boolean {
	const read = (path: string): string | undefined => {
		try { return readFileSync(path, "utf8"); } catch (error) {
			return codeOf(error) === "ENOENT" ? undefined : "invalid";
		}
	};
	const file = mcpConfigName(mode);
	const global = read(join(agentDir, file)) ?? "{}";
	const project = projectTrusted ? read(join(cwd, ".pi", file)) : undefined;
	return isCodegraphServerMissing(global, project, registered, mode);
}

function readSettings(agentDir: string, mode: McpMode): string | undefined {
	try { return readFileSync(join(agentDir, mcpConfigName(mode)), "utf8"); } catch { return undefined; }
}

/** The direct CodeGraph explore tool name for the active stack, read from its own configuration files. */
export function readCodegraphTool(agentDir: string, cwd: string, projectTrusted: boolean, mode: McpMode = mcpMode()): string {
	const read = (path: string): string | undefined => {
		try { return readFileSync(path, "utf8"); } catch { return undefined; }
	};
	const file = mcpConfigName(mode);
	return codegraphMcpTool(mode, read(join(agentDir, file)), projectTrusted ? read(join(cwd, ".pi", file)) : undefined);
}

// Write beside the target and rename, so a reader never sees a half-written file.
function writeAtomic(file: string, text: string): void {
	const temp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, text);
		renameSync(temp, file);
	} catch (error) {
		try { unlinkSync(temp); } catch { /* nothing to clean */ }
		throw error;
	}
}

// Several sessions can start at the same moment and rewrite the same files: on Windows a rename over a file
// another session is replacing fails with one of these, and a retry finds the work already done.
const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOENT"]);
const ATTEMPTS = 8;

const codeOf = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

function pauseBriefly(): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.floor(Math.random() * 30));
}

// The backup holds the original, so whoever gets there first wins and the others leave it alone.
function saveBackupOnce(file: string, original: string): void {
	try {
		writeFileSync(file + BACKUP_SUFFIX, original, { flag: "wx" });
	} catch (error) {
		if (codeOf(error) !== "EEXIST") throw error;
	}
}

function alreadyNormalized(file: string, normalize: (text: string) => string): boolean {
	try {
		const text = readFileSync(file, "utf8");
		return normalize(text) === text;
	} catch {
		return false;
	}
}

function rewrite(file: string, normalize: (text: string) => string, result: ApplyResult): void {
	let failure: unknown;
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		try {
			const before = readFileSync(file, "utf8");
			const after = normalize(before);
			if (after === before) return;
			saveBackupOnce(file, before);
			writeAtomic(file, after);
			result.changed.push(file);
			return;
		} catch (error) {
			failure = error;
			if (!TRANSIENT_CODES.has(codeOf(error) ?? "")) break;
			pauseBriefly();
		}
	}
	if (alreadyNormalized(file, normalize)) return;
	result.errors.push(`${file}: ${failure instanceof Error ? failure.message : String(failure)}`);
}

/** Options for applyCodegraphSubagents. */
export interface ApplyOptions {
	/** false skips the agent .md files (the overlay path owns the tool list then); the MCP file is still normalized. */
	agentFiles?: boolean;
	/** Which MCP stack to read and normalize; defaults to the CODEGRAPH_SUBAGENTS_MCP_ADAPTER switch. */
	mcpMode?: McpMode;
	/** The CodeGraph MCP tool name the active stack exposes; defaults to Pi's own name. */
	tool?: string;
}

/**
 * Applies the CodeGraph wiring to the global agent definitions and to mcp.json
 * under `agentDir`. Idempotent and never throws: failures are returned in `errors`.
 */
export function applyCodegraphSubagents(agentDir: string, options: ApplyOptions = {}): ApplyResult {
	const result: ApplyResult = { changed: [], errors: [] };
	const mode = options.mcpMode ?? mcpMode();
	// The default name follows the mode and the adapter configuration, so a caller that only selects the
	// mode still names a tool that exists.
	const tool = options.tool ?? codegraphMcpTool(mode, readSettings(agentDir, mode));
	const normalize = (text: string) => normalizeAgent(text, tool);
	if (options.agentFiles !== false) {
		for (const folder of ["agents", "subagents"]) {
			const dir = join(agentDir, folder);
			let entries: string[];
			try {
				entries = readdirSync(dir).filter((entry) => entry.toLowerCase().endsWith(".md")).sort();
			} catch {
				continue;
			}
			for (const entry of entries) rewrite(join(dir, entry), normalize, result);
		}
	}
	const mcp = join(agentDir, mcpConfigName(mode));
	if (existsSync(mcp)) rewrite(mcp, (text) => normalizeMcpConfig(text, mode), result);
	return result;
}
