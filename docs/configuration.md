# Configuration

The CodeGraph index policy is driven by three JSON configuration layers, resolved for each project the
package sees. `src/config.ts` supplies the schema, validation, precedence and normalization. Runtime wiring
applies the policy to startup, compaction, explorer prefetch and the `/codegraph` command.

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
| `codegraph.initialization.timeoutMinutes` | How long an initialization, or a full rebuild (startup or compaction), may run before it is considered stuck; a plain sync keeps its own two-minute timeout. A positive integer from `1` to `150119987578`, honored as written, including values above 35791 minutes (Node's single-timer limit of about 24.8 days) | `10` |
| `codegraph.sync.rebuildOnOutdatedEngineWarning` | Rebuild after the stale-engine warning instead of syncing | `true` |

The defaults are exactly the current behavior: enabled, no exclusions, no prompt, ten-minute timeout. The
rebuild-on-outdated-engine warning is enabled by default; set it to `false` to keep the plain sync.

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

The policy is the one layer that may fail closed. A policy file that exists but cannot be read, whose JSON
is malformed, or that parses but holds invalid values, disables the project (`disabledBy: "policy"`) instead
of being trusted, so a broken mandatory policy can never permit initialization it meant to restrict. Only a
genuinely missing policy file (ENOENT) is no policy at all and falls back normally; an empty file counts as
missing. Global and local files are advisory:
a read, parse or validation error there is surfaced in the resolution's `errors` but never blocks startup,
compaction or the prefetch. One exception: the background seeding of a session's sibling worktrees withholds a root
whose resolution carries any error, because it copies an index into that worktree instead of reading it.

## Path normalization

Every exclusion and every project path is compared in one canonical form: symlinks resolved, case folded on
Windows, the trailing separator removed, and a mapped drive (`Y:\...`) unified with the UNC path behind it
(`\\server\share\...`). The same canonicalization the package already uses for roots and daemon records
(`src/paths.ts`). An exclusion therefore matches however the project path reaches the package.

## Validation

An invalid value is reported and ignored, so a lower layer or the default fills that field — except in the
managed policy, where any validation error fails closed (see above), because a typo in a mandatory
restriction must never relax it. `timeoutMinutes`
must be a positive integer no greater than `150119987578`; anything else is reported as
`codegraph.initialization.timeoutMinutes must be a positive integer no greater than 150119987578, got <value>`.
The maximum is `floor((Number.MAX_SAFE_INTEGER - 60000) / 60000)`: the largest timeout whose milliseconds, plus
the init lock's one-minute margin, stay an exact safe integer; a larger value could lose precision or become
infinite once converted. A timeout longer than one Node timer can
hold (above 35791 minutes) is waited out in steps instead of expiring after 1 ms. `enabled`,
`askBeforeFirstIndex` and `rebuildOnOutdatedEngineWarning` must be booleans; `excludedProjects` must be an array of non-empty strings. Unknown keys are ignored so newer fields
do not break older packages. `readConfigFile` distinguishes a missing file (ENOENT) from a present-but-bad
one, and the policy layer turns the latter into a fail-closed disable (see above).

## Gating

`enabled: false` (or a project matched by an exclusion) stops the extension's automatic CodeGraph work for
that project: no session-start sync or init, no compaction sync, no explorer prefetch and no first-prompt
index notice. The gate runs before any process is spawned. A disabled project keeps its index on disk;
disabling never deletes `.codegraph/`.

When `askBeforeFirstIndex` is true and the project has no index, the extension asks for explicit consent
before the first index. Without an interactive session there is no way to ask, so
nothing starts (fail closed). A sync of an already-indexed project never asks, whatever this flag says.

## Commands

- `/codegraph enable` will write `{ "enabled": true }` into the project's local file, re-enabling automatic
  indexing for this project (this overrides a global exclusion, but never a managed policy).
- `/codegraph disable` will write `{ "enabled": false }`, disabling automatic indexing without deleting the
  index.
- `/codegraph status` will report the resolved state for the project: enabled/disabled and the reason, the
  number of excluded projects, whether the first index asks first, the timeout and the rebuild flag, plus any
  advisory errors.

Neither command can override a managed policy: when the policy still disables the project after an `enable`
(policy `enabled: false`, a policy exclusion or an unreadable policy), or still enables it after a `disable`
(policy `enabled: true`), the command saves the preference but reports that the policy wins rather than
claiming success:

- ``saved `enabled: true` locally, but a managed policy still disables CodeGraph for this project.``
- ``saved `enabled: false` locally, but a managed policy still enables CodeGraph for this project.``

## Worktrees

A linked worktree resolves its own config (its own local file, else global, else default). A disabled main
project prevents automatic index/seed in every worktree regardless of the worktree's own config; an enabled
parent hands the decision to the worktree. Background seeding and child sessions withhold a first index when
consent is required (`needs-consent`); a parent session can request explicit consent for its own worktree.

The compaction sync of an already-indexed worktree follows the same inheritance: a disabled or excluded main
project starts no sync and no stale-engine rebuild in the worktree, even when the worktree's own config enables
CodeGraph. Under an enabled main project the worktree's own policy decides, and its rebuild flag and timeout are
the ones used. A config or worktree lookup that fails starts nothing (fail closed).

## File locations

- Global: `<configHome>/codegraph-subagents.json`
- Policy: `<configHome>/codegraph-subagents-policy.json`
- Local: `<project>/.pi/codegraph.json`

`configHome` is resolved the same way gentle-pi resolves it (`resolveConfigHome` in `src/tool-overlay.ts`).
These paths are exported by `src/config.ts` (`defaultConfigPaths`, `localConfigPath`) and read and written by
`src/config-runtime.ts` (`runtimeConfig`, `persistLocalPreference`).

## Scope and limitations

The extension applies the policy to startup, compaction, prefetch and worktree seeding. A session or child in
a linked worktree checks both the main checkout's policy and its own before preparing an index or requesting a
compaction sync; a first index requiring consent is withheld in a child session. The policy does not claim control of an independently
configured CodeGraph MCP server, another tool, or another machine — those writers and readers are outside
this package's coordination.
