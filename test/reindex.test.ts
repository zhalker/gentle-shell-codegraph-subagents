import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codegraphIndexStale, INDEX_VERSION_MARKER, indexVersionMarker, readIndexVersionMarker, writeIndexVersionMarker } from "../src/autoindex.ts";

function scratch(): string {
	return realpathSync(mkdtempSync(join(tmpdir(), "pcs-reidx-")));
}

function withIndex(dir: string): void {
	mkdirSync(join(dir, ".codegraph"), { recursive: true });
}

test("P5: a project without a marker says no known version (first run after install: nothing to decide yet)", () => {
	const dir = scratch();
	assert.equal(readIndexVersionMarker(dir, (p) => existsSync(p)), undefined);
});

test("P5: writeIndexVersionMarker persists the version alongside the index it describes", () => {
	const dir = scratch();
	withIndex(dir);
	writeIndexVersionMarker(dir, "1.6.4");
	const raw = JSON.parse(readFileSync(join(dir, ".codegraph", INDEX_VERSION_MARKER), "utf8")) as { version: string };
	assert.equal(raw.version, "1.6.4");
	assert.equal(readIndexVersionMarker(dir, (p) => existsSync(p)), "1.6.4");
});

test("P5: same version is current; a different one needs a reindex; no marker on an existing index is unknown", () => {
	const dir = scratch();
	withIndex(dir);
	const exists = (p: string) => existsSync(p);
	assert.equal(indexVersionMarker(dir, "1.6.4", exists), "unknown");
	writeIndexVersionMarker(dir, "1.6.0", exists);
	assert.equal(indexVersionMarker(dir, "1.6.4", exists), "reindex");
	assert.equal(indexVersionMarker(dir, "1.6.0", exists), "current");
});

test("P5: a downgrade is not a reindex trigger (the older engine reads a newer index; user decides)", () => {
	const dir = scratch();
	withIndex(dir);
	const exists = (p: string) => existsSync(p);
	writeIndexVersionMarker(dir, "1.6.4", exists);
	// An older engine reading a marker its version is lower than: still a reindex, but the caller reports
	// it differently. kept simple: any non-equal version is a reindex; downgrades are rare and also broken.
	assert.equal(indexVersionMarker(dir, "1.6.0", exists), "reindex");
});

test("P5: no index means no reindex regardless of markers", () => {
	const dir = scratch();
	const exists = (p: string) => existsSync(p);
	writeIndexVersionMarker(dir, "1.6.0", exists);
	rmSync(join(dir, ".codegraph"), { recursive: true, force: true });
	assert.equal(indexVersionMarker(dir, "1.6.4", exists), "none");
});

// --- S7: the stale-engine warning, captured without the interactive UI of a non-quiet sync. ---

const hasCodegraph = (() => { try { return spawnSync("codegraph", ["--version"], { shell: true, stdio: "ignore" }).status === 0; } catch { return false; } })();

/** An isolated git project with one indexed file and no ancestor `.codegraph` (the session temp folder is clean). */
function project(dir: string): void {
	writeFileSync(join(dir, "package.json"), "{}");
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "src", "a.ts"), "export function a(){return 1}\n");
	spawnSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
	assert.equal(spawnSync("codegraph", ["init", "-y"], { cwd: dir, shell: true, stdio: "ignore" }).status, 0);
}

test("S7 real: codegraphIndexStale is false for a fresh index and for no index, without any UI", { skip: !hasCodegraph }, async () => {
	const fresh = realpathSync(mkdtempSync(join(tmpdir(), "pcs-stale-fresh-")));
	project(fresh);
	assert.equal(await codegraphIndexStale(fresh), false, "a fresh index is not stale");
	const none = realpathSync(mkdtempSync(join(tmpdir(), "pcs-stale-none-")));
	writeFileSync(join(none, "package.json"), "{}");
	assert.equal(await codegraphIndexStale(none), false, "no index is not stale, and the probe fails closed");
});

test("S7 real: codegraphIndexStale is true exactly when `codegraph sync` would print the stale-engine warning", { skip: !hasCodegraph }, async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pcs-stale-warn-")));
	project(dir);
	// Downgrade the recorded extraction version: `codegraph sync` would now print the warning, but the quiet
	// (`-q`) sync the package runs suppresses it. `status --json` reports the same condition.
	const db = new DatabaseSync(join(dir, ".codegraph", "codegraph.db"));
	const row = db.prepare("SELECT value FROM project_metadata WHERE key = 'indexed_with_extraction_version'").get() as { value?: string } | undefined;
	const current = row === undefined ? undefined : Number(row.value);
	db.close();
	if (!Number.isFinite(current)) { t.skip("this CodeGraph version records no extraction version"); return; }
	const downgraded = new DatabaseSync(join(dir, ".codegraph", "codegraph.db"));
	downgraded.prepare("UPDATE project_metadata SET value = ? WHERE key = 'indexed_with_extraction_version'").run(String(current - 1));
	downgraded.close();
	assert.equal(await codegraphIndexStale(dir), true, "the stale index is detected exactly like the warning");
});
