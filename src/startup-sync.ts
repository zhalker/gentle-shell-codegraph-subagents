import { spawn } from "node:child_process";
import { codegraphWritingIndex } from "./initlock.ts";
import { projectArgument } from "./daemonclient.ts";
import { codegraphSpawn } from "./paths.ts";
import { killTree } from "./prefetch.ts";

const LOCK_COLLISION = "Sync could not acquire the file lock; retry when the index is available.";
const POLL_MS = 250;
const KILL_WAIT_MS = 5_000;

interface SyncResult { ok: boolean; stderr: string }
interface Dependencies {
	busy(cwd: string): boolean;
	now(): number;
	pause(ms: number): Promise<void>;
	run(cwd: string, timeoutMs: number, onSpawn?: (pid: number, options?: { proxy?: boolean }) => void): Promise<SyncResult>;
}

/** Run without quiet mode so CodeGraph's lock-specific diagnostic is available, but never display output. */
function runDetailedSync(cwd: string, timeoutMs: number, onSpawn?: (pid: number, options?: { proxy?: boolean }) => void): Promise<SyncResult> {
	return new Promise((resolve) => {
		let settled = false;
		let timedOut = false;
		let stderr = "";
		let grace: ReturnType<typeof setTimeout> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(grace);
			resolve({ ok, stderr: timedOut ? "" : stderr });
		};
		try {
			const run = codegraphSpawn(["sync"], projectArgument(cwd));
			const env = { ...process.env, ...run.env };
			const child = run.shell
				? spawn(run.command, { cwd: run.cwd, env, shell: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] })
				: spawn(run.command, run.args, { cwd: run.cwd, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
			child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
			if (child.pid !== undefined) {
				try { onSpawn?.(child.pid, { proxy: process.platform === "win32" }); } catch { /* diagnostic bookkeeping is optional */ }
			}
			timer = setTimeout(() => {
				timedOut = true;
				killTree(child.pid, child);
				grace = setTimeout(() => finish(false), KILL_WAIT_MS);
			}, timeoutMs);
			child.on("error", () => finish(false));
			child.on("close", (code) => finish(!timedOut && code === 0));
		} catch {
			finish(false);
		}
	});
}

/** Wait for an external writer and retry only a confirmed lock collision, within one sync timeout. */
export async function runStartupSync(
	cwd: string,
	timeoutMs: number,
	onSpawn?: (pid: number, options?: { proxy?: boolean }) => void,
	dependencies: Dependencies = {
		busy: codegraphWritingIndex,
		now: Date.now,
		pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		run: runDetailedSync,
	},
): Promise<boolean> {
	const deadline = dependencies.now() + timeoutMs;
	for (;;) {
		let remaining = deadline - dependencies.now();
		if (remaining <= 0) return false;
		if (dependencies.busy(cwd)) {
			await dependencies.pause(Math.min(POLL_MS, remaining));
			continue;
		}
		const result = await dependencies.run(cwd, remaining, onSpawn);
		if (result.ok) return true;
		if (!result.stderr.includes(LOCK_COLLISION)) return false;
		remaining = deadline - dependencies.now();
		if (remaining <= 0) return false;
		await dependencies.pause(Math.min(POLL_MS, remaining));
	}
}
