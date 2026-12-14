# omp-project-time

OMP plugin that records verifiable, local project-work intervals.

## Intent

OMP exposes model and tool activity but does not retain a provider-neutral log of the work it observes. Project Time records two independent evidence streams:

- `human_active`: prompt-driven collaboration intervals. It is useful context, never a billable-hours claim.
- `agent_turn_elapsed`: elapsed time for an observed top-level agent run, including its model/tool turns and announced continuations. It is separate evidence and is never added to another source automatically.

Canonical requirements live in [`spec/project-time.yml`](spec/project-time.yml).

Maintainer reference material is in the [Project Time knowledge base](docs/README.md).

## Behavior

- Only top-level sessions are tracked. Subagents and artifacts do not produce entries.
- An ordinary interactive prompt starts or renews `Active Window Minutes` when OMP reports the submission. Queuing is a human interaction even if you later withdraw the prompt. Delivery does not renew the window, so waiting in the queue beyond it adds no human time. RPC input, extension-generated messages, and refreshes do not open human windows.
- Automatic entries include their source kind, top-level session, sanitized project label, one-way repository hash, interval bounds, and a coarse activity label, but never a working-directory path. When `origin` resolves, entries also retain a normalized lowercase `host/path` repository identity without a protocol, credential, raw URL, or local filesystem path.
- Passive tracking never calls a local or remote model. A resolved work item supplies the activity label (for example `Issue 134`, `PR 84`, or `APP-42`). Without one, the activity is unspecified. New prompts do not generate narratives; previously recorded narratives remain readable.
- Concurrent repositories retain their full independent automatic intervals. Totals can exceed the OMP-active union; that is recorded evidence, not an error.
- Prompt activity does not claim literal desk time or billable duration. Project Time has no manual timer and never writes external time-entry data.
- AI intervals start at `agent_start` and close on terminal `agent_end`, not the first `turn_end`. Cancellation closes on its observed terminal event; shutdown or a completed session switch closes an unfinished interval at that boundary. Missing terminal observations are unknown, not extrapolated to export time. Versions before 9.4.2 can omit later turns; upgrading does not repair historical evidence or certify elapsed time as productive or billable.
- The status is a keyed OMP hook-status line such as `5m 12s (dev)`. OMP owns its placement and layout.
- The shared `pi.events` bus provides transient, read-only snapshots for the current top-level session and sanitized project. It includes separate lifetime and local-day human-active and agent-turn totals, local midnight, and the existing sanitized activity label when available. Totals are independently overlap-unioned within each source and bounded at observation time; local-day values use the local calendar boundary, including DST, and refresh while the selected session is idle. Unavailable evidence omits duration fields; snapshots add no persisted evidence or paths.
- A Worklog presentation request hides Project Time's duplicate status for that session. Collection remains in Project Time, and its standalone status returns when Worklog releases presentation.

The plugin writes its standalone status through `ctx.ui.setStatus(...)` and emits live snapshots on OMP's shared `pi.events` bus. OMP renders each extension status in its own keyed line; placement is controlled by OMP's status layout and segment registry.

## Defaults

- `Active Window Minutes`: `5`
- `Refresh Interval Seconds`: `15`
- `Status Label`: `dev`

`Refresh Interval Seconds` controls status display cadence, not interval length.

### Migrate to Version 8.2

On first ledger access, version 8.2 validates and imports `time-log.json` into SQLite. The original JSON file remains untouched as a rollback backup; invalid JSON remains untouched and is not partially imported. Restart OMP after upgrading so older plugin processes do not keep appending to the backup.

### Migrate to version 6

Version 6 keeps the three scalar settings, removes JSON repository attribution, and resets the incompatible local Project Time ledger on first startup. Then remove every retired setting:

```bash
omp plugin config delete omp-project-time activeWindowMinutes
omp plugin config delete omp-project-time refreshIntervalSeconds
omp plugin config delete omp-project-time label
omp plugin config delete omp-project-time repositoryBilling
omp plugin config delete omp-project-time "Repository Attribution"
```

## Install

From GitHub:

```bash
omp plugin install github:klondikemarlen/omp-project-time
```

For local development:

```bash
git clone https://github.com/klondikemarlen/omp-project-time.git
cd omp-project-time
npm install
omp plugin install /absolute/path/to/omp-project-time
```

OMP symlinks local installs and watches them for changes. Restart OMP or run `/reload-plugins`, then run `/project-time` to confirm the extension loaded.

## Commands

```text
/project-time
/project-time entries [today|yesterday|YYYY-MM-DD|FROM..TO] [--project NAME]
/project-time stats [--project NAME]
/project-time usage
/project-time entries today --project wrap
/project-time entries 2026-08-19..2026-08-20
/project-time --project wrap
project-time entries [--project NAME]
project-time stats [--project NAME]
project-time usage
project-time prune --before YYYY-MM-DD [--dry-run]
```

`/project-time` shows the current project and active interval status. In interactive OMP, `entries` shows a read-only, bounded widget with local-date filtered human and agent evidence totals plus first and last retained intervals, rather than adding raw JSON to chat history. `stats` shows all local or one exact project's entry count, source-separated observed durations, retained range, and the total managed local-storage footprint.

`entries` accepts `today`, `yesterday`, one local `YYYY-MM-DD` date, or an inclusive `FROM..TO` local date range before an optional exact `--project NAME`. OMP completes each date form.

The installed `project-time entries [--project NAME]` binary writes the complete, unfiltered JSON snapshot to standard output. `project-time stats [--project NAME]` writes a versioned `omp-project-time/statistics` v1 report with totals, source-separated observed durations, time bounds, per-project summaries, and exact `localStorageBytes`. That storage count covers the SQLite ledger, its present journal/WAL/SHM sidecars, and the retained legacy JSON backup. It is always the complete local store, including when `--project NAME` selects evidence; bytes are not attributable to one project. Observed durations remain separate evidence and can overlap; they are never billable totals.

`project-time prune --before YYYY-MM-DD [--dry-run]` removes entries that ended at or before the beginning of the specified local date. Intervals crossing that boundary remain intact. `--dry-run` reports the matching, deleted, and retained counts without deleting evidence; omit it only after reviewing the result. Pruning is irreversible and has no archive or undo command.

`--project NAME` selects an exact persisted Project Time project label. It may follow the live dashboard, `entries`, or `stats`, for example `/project-time entries today --project wrap`. Quote labels containing spaces, such as `/project-time entries today --project "Ice Fog Analytics"`. Type `--project ` after a valid OMP view to complete stored project labels.

`project-time usage` reads the local activity-enrichment counters as versioned JSON; `/project-time usage` displays them in OMP. Both are global, read-only, and make no model calls. Each operation and model reports attempts, outcomes, and reported input, output, cache-read, and cache-write tokens. Missing counters mean **unknown**, not zero. An empty report means no recorded attempts, not zero historical spend. These counters are separate from the time ledger and exclude the main OMP conversation.

## Local data

The owner-only SQLite ledger is:

```text
~/.omp/project-time/time-log.sqlite
```

On its first access, version 8.2 validates and transactionally imports a valid `~/.omp/project-time/time-log.json` ledger. The original JSON remains untouched as a rollback backup. Invalid JSON is left untouched and is never partially imported. Restart OMP after upgrading so older plugin processes do not append to the backup.

SQLite stores each automatic evidence entry separately, so recording no longer rewrites the complete ledger. A cross-window lock keeps record-and-update operations safe.

`stats` counts the SQLite ledger, its optional `-journal`, `-wal`, and `-shm` sidecars, and the retained legacy JSON backup when each is present. The interactive view renders a compact KB, MB, GB, or TB value and the exact byte count. It is inspection-only: it neither deletes data nor changes retention.

Entries may include `narrative: { text, source }` alongside `activity`, `startAtMs`, and `endAtMs`. `source` is either `generated` or `user_provided`; omitted `narrative` means no description was captured. Project Time deliberately preserves each detailed interval narrative without aggregation or summarization so downstream worklog tools can deduplicate and summarize with the original interval and duration available for review.

### Evidence snapshot v1

`/project-time entries` shows a bounded read-only preview for the selected local dates; `project-time entries` writes the complete, untruncated `omp-project-time/evidence` v1 JSON snapshot to standard output. Its read-only object is `{ format, version, entries }`; `entries` contains raw `human_active` and `agent_turn_elapsed` intervals without combining, allocating, or labelling either as billable.

Every entry preserves its stable `id`, source kind, sanitized project and repository identity, interval bounds, creation time, activity, and optional narrative, work item, and `gitContext`. `workItemAttribution` makes the work-item provenance explicit:

- `explicit_prompt`: the prompt named exactly one GitHub issue/PR or Jira ticket.
- `carried_forward`: the prior unambiguous work item remained active in the same Git context.
- `active_branch`: a single Jira ticket was found in the observed branch.
- `linked_pull_request`: authenticated GitHub metadata uniquely matched the branch and its origin repository.
- `unassigned`: no work item is known.
- `ambiguous`: the prompt named multiple work items, so none was guessed.

A submitted work item applies to human evidence. It applies to agent evidence only when the agent starts working on the delivered prompt. An attribution, branch, or worktree transition creates a segment for each affected source without rewriting previous intervals. `entries` remains the v1 evidence contract; valid legacy automatic JSON ledgers still import unchanged.

Billing mapping and copyable review-only drafts belong to [Harvest Worklog](https://github.com/klondikemarlen/harvest-worklog). Project Time never maps evidence to billing targets, calculates billable time, or writes Harvest data.

GitHub references use `workItem: { kind: "issue" | "pull_request", number, repository?, source: "user_provided" | "linked_pull_request" }`. Jira references use `{ kind: "jira", key: "APP-42", source: "user_provided" | "active_branch" }`. An explicit prompt wins over branch inference; prior references carry forward only within the same observed Git context. Ambiguous explicit references remain unassigned.

`gitContext` contains `head: { kind: "branch", name, source: "active_branch" }` or `head: { kind: "detached", source: "active_branch" }`, plus `worktree: { id, source: "local_git" }`. The worktree ID is a stable one-way hash of its canonical Git administrative directory: concurrent worktrees differ without storing their paths. The context is sampled at prompts, turn boundaries, status refreshes, and terminal observations; unavailable context remains absent.

Linked-PR lookup is optional, bounded, and cached for one minute per repository/worktree/branch, including failures. It uses `gh` only for GitHub origins, validates the exact head branch and repository, and never guesses PR numbers from a branch name. Missing `gh`, authentication, or a unique match leaves the PR unassigned; Jira branch context can still be recorded. No raw worktree path, working directory, credentials, raw remote URL, or CLI output is retained.

SQLite migration ignores v7.7 manual timer state and manual entries while preserving valid automatic evidence. Earlier incompatible legacy data is intentionally not imported.

## Development

Development and test tooling require Node.js 22.13 or newer. OMP continues to host the plugin with Bun.

```bash
npm install
npm run lint
npm test
npm run build
npm pack --dry-run
```

Source modules use `@/` imports rooted at `src/`. `tsc-alias` rewrites them to relative `.js` imports in `dist/`, so the published ESM plugin has no unresolved source aliases. OMP hosts it with Bun; Node runs the development and test tooling.

### Compare activity enrichment

From a development checkout, `bun scripts/compare-activity-enrichment.ts --local-only` compares deterministic activity with Ollama `qwen3:1.7b` on fixed synthetic examples. `--include-codex` also sends those examples to OpenAI Codex `gpt-6.2-sol` and can consume remote quota; `--codex-only` skips Ollama. The script uses no session prompts and never enables enrichment in OMP. It prints per-run results and adds actual attempts to `project-time usage`. See the [field-level comparison](docs/qa-scenarios/evidence-contract.md#activity-enrichment-comparison) for measured costs and limits.

## Troubleshooting

- `omp plugin list` should show `omp-project-time`.
- `omp plugin config list omp-project-time` shows current settings.
- Status placement is OMP-managed; Project Time uses a keyed hook status for standalone display and shared events for transient Worklog snapshots.
