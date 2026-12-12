import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { autoIndex, runCodegraph, runCodegraphOutcome } from "../src/autoindex.ts";
import { cliFailureReason, describeRunFailure, failureWarning } from "../src/cli-failure.ts";

test("sanitizer strips ANSI escapes and the CLI's own Failed to index: prefix", () => {
	assert.equal(cliFailureReason("\x1b[31m✗ Failed to index: database is locked\x1b[0m\n"), "database is locked");
});

test("sanitizer returns undefined for empty or blank stderr", () => {
	assert.equal(cliFailureReason(""), undefined);
	assert.equal(cliFailureReason("   \n  \n  "), undefined);
	assert.equal(cliFailureReason("\x1b[31m\n\x1b[0m"), undefined);
});

test("sanitizer truncates long reasons to 160 characters plus an ASCII ...", () => {
	assert.equal(cliFailureReason("x".repeat(200)), "x".repeat(160) + "...");
});

test("sanitizer strips leading decoration and collapses inner whitespace", () => {
	assert.equal(cliFailureReason("│  ┌ something   went\t wrong └"), "something went wrong");
});

test("describeRunFailure maps timeout, spawn and exit with and without a usable reason", () => {
	assert.equal(describeRunFailure({ ok: false, failure: "timeout", stderr: "" }), "timed out");
	assert.equal(describeRunFailure({ ok: false, failure: "spawn", stderr: "" }), "could not start codegraph");
	assert.equal(describeRunFailure({ ok: false, failure: "exit", stderr: "✗ Failed to index: database is locked" }), "database is locked");
	assert.equal(describeRunFailure({ ok: false, failure: "exit", stderr: "" }), undefined);
	assert.equal(describeRunFailure({ ok: true, stderr: "" }), undefined);
});

/**
 * Puts a fake `codegraph` in `dir` that runs `dir/fake.js` with node: the `.cmd` shim cmd.exe resolves on Windows,
 * an executable shell script elsewhere (where `codegraphSpawn` runs a bare `codegraph` without a shell).
 */
function installFakeCodegraph(dir: string): void {
	if (process.platform === "win32") {
		writeFileSync(join(dir, "codegraph.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0fake.js" %*\r\n`);
		return;
	}
	const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
	const shim = join(dir, "codegraph");
	writeFileSync(shim, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(dir, "fake.js"))} "$@"\n`);
	chmodSync(shim, 0o755);
}

/**
 * Runs `autoIndex` in a fresh git project (`.git` + `package.json`, no `.codegraph`) whose PATH starts with a fake
 * `codegraph` that writes `stderr` and exits `code`, through the real `runCodegraphOutcome`. Returns the project
 * path and the result; both temp dirs are removed before returning.
 */
async function runInitWithFake(stderr: string, code: number): Promise<{ dir: string; result: Awaited<ReturnType<typeof autoIndex>> }> {
	const dir = mkdtempSync(join(tmpdir(), "pcs-cli-fail-"));
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, "package.json"), "{}");
	const fakeDir = mkdtempSync(join(tmpdir(), "pcs-fakecg-"));
	writeFileSync(join(fakeDir, "fake.js"), `process.stderr.write(${JSON.stringify(stderr)});\nprocess.exit(${code});\n`);
	installFakeCodegraph(fakeDir);
	const oldPath = process.env.PATH ?? "";
	process.env.PATH = `${fakeDir}${delimiter}${oldPath}`;
	try {
		const result = await autoIndex({ cwd: dir, env: {}, reason: "startup", exists: existsSync, run: runCodegraph, runDetailed: runCodegraphOutcome });
		return { dir, result };
	} finally {
		process.env.PATH = oldPath;
		for (const scratch of [fakeDir, dir]) { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* scratch cleanup is best-effort */ } }
	}
}

test("e2e: a failed init surfaces the CLI's sanitized lock reason through autoIndex", async () => {
	const { dir, result } = await runInitWithFake("✗ Failed to index: database is locked\n", 1);
	assert.equal(result.action, "init");
	assert.equal(result.ok, false);
	assert.equal(result.failure?.failure, "exit");
	assert.equal(failureWarning("init", dir, result.failure), `codegraph init failed in ${dir}: database is locked`);
});

test("failureWarning keeps the generic message when the run left no usable reason", () => {
	assert.equal(failureWarning("init", "/repo", { ok: false, failure: "exit", stderr: "" }), "codegraph init failed in /repo");
	assert.equal(failureWarning("index", "/repo"), "codegraph index failed in /repo");
	assert.equal(failureWarning("sync", "/repo", { ok: true, stderr: "ignored" }), "codegraph sync failed in /repo");
});

test("failureWarning names the operation and distinguishes a timeout and a spawn failure", () => {
	assert.equal(failureWarning("index", "/repo", { ok: false, failure: "timeout", stderr: "" }), "codegraph index failed in /repo: timed out");
	assert.equal(failureWarning("index", "/repo", { ok: false, failure: "spawn", stderr: "" }), "codegraph index failed in /repo: could not start codegraph");
	assert.equal(failureWarning("index", "/repo", { ok: false, failure: "exit", stderr: "✗ Failed to index: database is locked" }), "codegraph index failed in /repo: database is locked");
});

test("e2e: a failed init with no useful stderr keeps the generic message (no detail)", async () => {
	const { dir, result } = await runInitWithFake("", 1);
	assert.equal(result.action, "init");
	assert.equal(result.ok, false);
	assert.equal(result.failure?.failure, "exit");
	assert.equal(failureWarning("init", dir, result.failure), `codegraph init failed in ${dir}`);
});

test("e2e: a successful init leaves failure undefined", async () => {
	const { result } = await runInitWithFake("", 0);
	assert.equal(result.action, "init");
	assert.equal(result.ok, true);
	assert.equal(result.failure, undefined);
});

test("sanitizer turns tabs into spaces and keeps the words apart", () => {
	assert.equal(cliFailureReason("✗ Failed to index: database\tis\tlocked"), "database is locked");
});

test("sanitizer ends an OSC sequence at ST and keeps the diagnostic that follows", () => {
	assert.equal(cliFailureReason("\x1b]0;codegraph\x1b\\✗ Failed to index: database is locked"), "database is locked");
});

/** Writes a fake `codegraph` and puts it first on PATH for the length of one async call. */
async function withFakeCodegraph<T>(body: string, run: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "pcs-cli-failure-"));
	writeFileSync(join(dir, "fake.js"), body);
	installFakeCodegraph(dir);
	const oldPath = process.env.PATH ?? "";
	process.env.PATH = `${dir}${delimiter}${oldPath}`;
	try {
		return await run(dir);
	} finally {
		process.env.PATH = oldPath;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

test("the runner decodes stderr across chunk boundaries, so a split accent survives", async () => {
	const outcome = await withFakeCodegraph([
		`process.stderr.write(Buffer.from("✗ Failed to index: caf"));`,
		`setTimeout(() => {`,
		`  process.stderr.write(Buffer.from([0xC3]));`,
		`  process.stderr.write(Buffer.from([0xA9]));`,
		`  process.stderr.write(" locked\\n");`,
		`  process.exit(1);`,
		`}, 30);`,
	].join("\n"), (dir) => runCodegraphOutcome(["init", "-y"], dir, 20_000));
	assert.equal(outcome.ok, false);
	assert.equal(cliFailureReason(outcome.stderr), "café locked");
});

test("a successful exit settles even when a descendant keeps the stderr pipe open", async () => {
	const started = Date.now();
	const outcome = await withFakeCodegraph([
		`const cp = require("node:child_process");`,
		`const fs = require("node:fs");`,
		`const survivor = cp.spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: ["ignore", "ignore", "inherit"] });`,
		`fs.writeFileSync(require("node:path").join(__dirname, "survivor.pid"), String(survivor.pid));`,
		`survivor.unref();`,
		`process.exit(0);`,
	].join("\n"), async (dir) => {
		const result = await runCodegraph(["init", "-y"], dir, 5_000);
		const pidFile = join(dir, "survivor.pid");
		const survivorPid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
		if (survivorPid > 0) {
			spawnSync(process.platform === "win32" ? "taskkill" : "kill", process.platform === "win32" ? ["/PID", String(survivorPid), "/T", "/F"] : ["-9", String(survivorPid)], { windowsHide: true, stdio: "ignore" });
		}
		return { result, elapsed: Date.now() - started };
	});
	assert.equal(outcome.result, true);
	assert.ok(outcome.elapsed < 5_000, `settled in ${outcome.elapsed} ms, not at the timeout`);
});
