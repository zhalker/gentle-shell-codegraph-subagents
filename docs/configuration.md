# Configuration

The CodeGraph index policy is driven by three JSON configuration layers, resolved for each project the
package sees. The resolution lives in `src/config.ts`; the extension wires it into startup, compaction and
the explorer prefetch, and the `/codegraph` command reads and writes it. The schema, precedence and file
locations below are the contract the wiring follows.

## Schema

Every layer uses the same fields. The outside-the-project files nest them under a top-level `codegraph`
object; the project's own file is flat.

```json
{
  "codegraph": {
    "enabled": true,
    "excludedProjects": ["/srv/legacy", "\\\\server\\share\\old"],
    "initialization": {
      "askBeforeFirstIndex": false,
      "timeoutMinutes": 10
    },
    "sync": {
      "rebuildOnOutdatedEngineWarning": true
    }
  }
}
```

A project's local file can be as small as `{ "enabled": false }`.

| Key | Meaning | Default |
| --- | --- | --- |
| `codegraph.enabled` | Whether automatic indexing may run at all | `true` |
| `codegraph.excludedProjects` | Project paths where CodeGraph must not be used, even without an index | `[]` |
| `codegraph.initialization.askBeforeFirstIndex` | Ask the user before the first index of a project | `false` |
| `codegraph.initialization.timeoutMinutes` | How long an initialization may run before it is considered stuck | `10` |
| `codegraph.sync.rebuildOnOutdatedEngineWarning` | Rebuild after the stale-engine warning instead of syncing | `true` |

The defaults are exactly the current behavior: enabled, no exclusions, no prompt, ten-minute timeout. The
rebuild-on-outdated-engine warning is enabled by default; set it to `false` to keep the plain sync.

`timeoutMinutes` bounds the session-start `codegraph init` and the full `codegraph index` rebuild of that
project: when it runs out, the process tree is killed and the start reports the failure. A sync (including the
sync that follows a worktree seed) keeps its own two-minute limit, and a rebuild requested after a compaction
keeps the ten-minute default. A subagent child and a session whose configuration cannot be resolved also use the
default.

## Layers and precedence

Lowest to highest: **default < global < local < policy (managed, mandatory)**.

- **Global** is the user's config outside the project (under gentle-pi's config home).
- **Local** is the project's own config (inside the project), so it prevails over the global one and can
  re-enable a project that the global exclusions cover.
- **Policy** is the optional corporate policy. Its values are mandatory and cannot be overridden: a project
  the policy disables or excludes stays disabled no matter what the local config says.

Exclusions merge a little differently from the scalars because they are a list: the policy list always
applies, and the local list replaces the global list. A project whose canonical path is in the effective
non-policy list is disabled, unless its own local config sets `enabled` explicitly — that local override is
what lets a project opt back in after being excluded globally, and it is the one override the policy refuses.

## Managed policy safety

The policy is the one layer that can fail closed. A policy file that exists but cannot be read, or whose JSON
is malformed, disables the project (`disabledBy: "policy"`) instead of being silently treated as absent, so a
broken mandatory policy can never permit initialization. A genuinely missing policy file (ENOENT) is no
policy at all and falls back normally; an empty file counts as missing. Global and local files are advisory:
a read or parse error there is surfaced in the resolution's `errors` but never blocks.

## Path normalization

Every exclusion and every project path is compared in one canonical form: symlinks resolved, case folded on
Windows, the trailing separator removed, and a mapped drive (`Y:\...`) unified with the UNC path behind it
(`\\server\share\...`). The same canonicalization the package already uses for roots and daemon records
(`src/paths.ts`). An exclusion therefore matches however the project path reaches the package.

## Validation

An invalid value is reported and ignored, so a lower layer or the default fills that field. `timeoutMinutes`
must be a positive integer; `enabled`, `askBeforeFirstIndex` and `rebuildOnOutdatedEngineWarning` must be
booleans; `excludedProjects` must be an array of non-empty strings. Unknown keys are ignored so newer fields
do not break older packages. `readConfigFile` distinguishes a missing file (ENOENT) from a present-but-bad
one, and the policy layer turns the latter into a fail-closed disable (see above).

## Gating

`enabled: false` (or a project matched by an exclusion) stops the extension's automatic CodeGraph work for
that project: no session-start sync or init, no compaction sync, no explorer prefetch and no first-prompt
index notice. The gate runs before any process is spawned. A disabled project keeps its index on disk;
disabling never deletes `.codegraph/`.

When `askBeforeFirstIndex` is true and the project has no index, the extension asks for explicit consent
before the first index. Without an interactive session there is no way to ask, so nothing starts (fail
closed). A sync of an already-indexed project never asks, whatever this flag says.

## Commands

- `/codegraph enable` writes `{ "enabled": true }` into the project's local file, re-enabling automatic
  indexing for this project (this overrides a global exclusion, but never a managed policy).
- `/codegraph disable` writes `{ "enabled": false }`, disabling automatic indexing without deleting the index.
- `/codegraph status` reports the resolved state for the project: enabled/disabled and the reason, the number
  of excluded projects, whether the first index asks first, the timeout and the rebuild flag, plus any
  advisory errors.

A local `enable` cannot override a managed policy: when the policy still disables the project, the command
saves the preference but reports that the policy wins rather than claiming success.

## Worktrees

A linked worktree resolves its own config (its own local file, else global, else default). A disabled main
project prevents automatic index/seed in every worktree regardless of the worktree's own config; an enabled
parent hands the decision to the worktree. When asking before the first index is enabled, the automatic
operation is always withheld (`needs-consent`): being able to ask is not consent, so nothing starts until the
extension obtains an explicit consent.

## File locations

- Global: `<configHome>/codegraph-subagents.json`
- Policy: `<configHome>/codegraph-subagents-policy.json`
- Local: `<project>/.pi/codegraph.json`

`configHome` is resolved the same way gentle-pi resolves it (`resolveConfigHome` in `src/tool-overlay.ts`).
These paths are exported by `src/config.ts` (`defaultConfigPaths`, `localConfigPath`) and read and written by
`src/config-runtime.ts` (`runtimeConfig`, `persistLocalPreference`).

## Scope and limitations

Gating covers the extension-owned startup, compaction and prefetch paths, the commands, and worktree
seeding at session start (`src/session-seed.ts`), which reads the policy per root before any lock, copy or
sync. A subagent child handed its own linked worktree as `workspace_root` still prepares an index for it
through `prepareProject` without consulting this policy; that path is documented in `docs/known-limits.md`.
The policy also does not claim control of an independently configured CodeGraph MCP server, another tool, or
another machine — those writers and readers are outside this package's coordination.
