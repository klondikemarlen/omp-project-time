# Evidence Pipeline Architecture

## Purpose

The architecture records automatic Project Time evidence without coupling OMP event handling to SQLite details or downstream billing policy.

```mermaid
flowchart LR
  OMP[OMP top-level hooks] --> Runtime[ProjectTimeRuntime]
  Runtime --> Coordinator[SessionStateCoordinator]
  Runtime -->|live snapshot| EventBus[OMP shared pi.events bus]
  EventBus --> Worklog[Worklog presentation]
  Runtime --> Recorder[AutomaticTimeLogRecorder]
  Recorder --> Domain[Automatic entry domain rules]
  Recorder --> Git[Repository identity adapter]
  Recorder --> Ledger[TimeLogLedger]
  Ledger --> SQLite[Owner-only SQLite ledger]
  SQLite --> Views[Status, read-only preview, CLI evidence export]
```

## Ownership and Direction

| Owner                                                    | Responsibility                                                                                                 | Depends on                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `src/index.ts` and `src/omp-extension.ts`                | Public extension entrypoint and hook registration                                              | OMP extension API                                    |
| `src/extension/runtime.ts`                               | Registers OMP hooks, commands, and live snapshots; coordinates status, activity, state, and recorder calls         | Extension interfaces and application/domain services |
| `src/extension/application/session-state-coordinator.ts` | Owns active-window session-state transitions                                                                   | Domain state                                         |
| `src/time-log/recorder.ts`                               | Converts session settlements and agent turns into automatic-entry inputs; serializes per-session activity work | Git adapter, domain entry creation, ledger           |
| `src/time-log/domain/`                                   | Entry shape, validation, source keys, attribution, and interval rules                                          | Scalar utilities only                                |
| `src/time-log/infrastructure/ledger.ts`                  | Locking, SQLite initialization, owner-only permissions, JSON migration, and serialization                      | Domain parsing and Node/Bun SQLite adapter           |
| `src/infrastructure/git-repository.ts`                   | Produces sanitized repository labels and normalized identity                                                   | Git subprocess boundary                              |
| `src/infrastructure/git-context.ts`                      | Samples branch/worktree identity and optional authoritative GitHub PR metadata; bounds and caches lookup failures | Git and `gh` subprocess boundaries                    |
| `src/project-time-cli.ts`                                | Reads the local ledger and writes the public evidence snapshot                                                 | Recorder and snapshot mapper                         |

Dependencies flow from OMP adapters toward domain rules and persistence. The domain does not call OMP, Git, SQLite, or a billing provider.

## Runtime and Language Boundary

OMP loads the compiled ESM extension in Bun. Development tests and the standalone CLI run in Node; the ledger selects the host's built-in SQLite API behind the same statement interface. Source `@/` aliases are rewritten to relative `.js` imports during the build. The [language decision](/docs/decisions/retain-typescript-runtime.md) explains why these shared contracts remain TypeScript rather than introducing a native or subprocess core.

### Agent Run Boundaries

The runtime starts AI evidence at OMP's `agent_start`. Per-turn `turn_end` events settle human-active evidence only. A terminal `agent_end` closes AI evidence; `willContinue: true` retains the open interval across the announced continuation. Run ownership is independent of the expiring human-active status.

Terminal notifications are valid even while OMP is unwinding an in-flight prompt and `isIdle()` is still false. Run ownership and callback timestamps are captured before asynchronous observation work; a later run cannot adopt an already queued terminal callback.

An observed `session_shutdown` or completed `session_switch` closes and flushes an unfinished run exactly once at that boundary; neither proves normal completion or meaningful productivity. A queued submission or delivery does not end a run. A fresh, independent `agent_start` supersedes an unfinished run without inventing its end. A crash loses unclosed AI evidence: reads, restarts, and upgrades never extrapolate it.

### Live Worklog Snapshots

Project Time listens for `omp-project-time:live-request` and publishes `omp-project-time:live` on OMP's shared `pi.events` bus. A request with `{ sessionId, presentation: "worklog" }` acquires presentation ownership and returns a snapshot; a request with only `{ sessionId }` releases ownership. Once a session is selected, requests and releases for a stale session do not change presentation or produce current-session snapshots. Switching sessions releases ownership from the previous selection.

Each available version 1 snapshot identifies the selected top-level session and sanitized current project, with `humanMilliseconds`, `agentMilliseconds`, `humanActive`, `agentActive`, and finite `observedAtMs`. The totals are filtered to that exact session and project, union overlaps separately by source, and clip open or future-ending intervals at observation time. An open agent interval is refreshed independently of the human-active window. Errors or missing project state publish an unavailable snapshot without duration fields, so consumers clear old values instead of displaying stale totals or invented zeroes.

Snapshots are read-only and transient; they neither add ledger entries nor expose filesystem paths. Presentation ownership only suppresses Project Time's own keyed status line. It does not pause collection, and a valid release restores the standalone status for the still-selected session.

### Git Context Observation

The runtime samples Git context at prompts, settlements, and refreshes, including while AI work continues beyond the human-active window. Observations are applied in callback order so a slow GitHub response cannot overwrite a newer transition or invert interval bounds. Git context transitions segment both active clocks. Work-item changes apply independently: queuing work for B does not relabel an agent executing A, and delivering B does not relabel the human's latest submission. Queued writes capture repository and context facts from their initiating observation instead of reading later mutable session fields; session-state history is appended only to its currently selected host session.

OMP reuses a mutable session manager across switches, including while old lifecycle callbacks are still being delivered. Agent callbacks therefore use the session ID captured by the recorded run, not the manager's later selection. History writes check the manager's live selected ID at append time, and terminal observations drain queued ledger writes without discarding the human-window snapshot.

For human evidence, `input` with source `interactive` supplies an observation of a submission, not a provider delivery. The callback time is not an exact physical keypress timestamp. The extension captures the observed context before asynchronous processing; if the session changes before application, the stale observation must not be attributed to its replacement. A delivered message alone cannot establish human origin, including when its transcript role is `user`. Historical windows are not reconstructed.

OMP 19.6.1 exposes the submitted text and images at this hook, not the eventual dispatch result. Project Time accepts ordinary prompts, image-only input and `/skill:name` submissions; command-shaped local input is not evidence of model work. A submission can be observed even if another extension later consumes it. Inputs that bypass this hook have no inferred human timestamp.

`GitContextResolver` hashes the canonical worktree administrative directory and stores only the digest. Local worktrees share the repository's common-directory identity while retaining separate worktree identities. Optional GitHub lookup validates both the head branch and origin repository, caches successes and failures for one minute, and never converts an unavailable lookup into guessed PR metadata. The domain owns Jira extraction, provenance, and validation. SQLite's JSON entry storage needs no schema migration for these additive v1 fields.

## Persistence and Migration

The default ledger is `~/.omp/project-time/time-log.sqlite`. The ledger serializes cross-window operations with a file lock, creates the parent directory owner-only, and applies owner-only database permissions. On first access it transactionally imports a valid legacy `time-log.json` file, retaining the original file as a rollback backup. Invalid legacy JSON remains untouched and is not partially imported.

The public `entries` snapshot is intentionally stable across the internal JSON-to-SQLite migration. Consumers receive raw evidence fields rather than SQLite rows.

`TimeLogLedger` owns the managed-file footprint: the SQLite database, present journal/WAL/SHM sidecars, and retained legacy JSON backup. Runtime and CLI statistics consume that global byte count without assigning physical storage to an individual project.

### Migration State and Recovery

The `legacy_json_migration` metadata marker, not the existence of the SQLite file, determines whether the backup has been imported. A failed import can leave a valid empty SQLite schema with no completion marker.

| State | Effective evidence for autocomplete and prune preview | Next importing operation |
| --- | --- | --- |
| No SQLite database | Valid legacy automatic entries, or no entries if the legacy file is absent | Initialize SQLite and transactionally import any valid legacy file |
| SQLite exists, migration unmarked, legacy file present | Validate and preview the pending legacy entries; reject a conflict with existing SQLite entries | Import the same entries and set the marker in one transaction |
| SQLite exists, migration unmarked, legacy file absent | Existing SQLite entries | Continue without importing; do not claim a completed import |
| Migration marked complete | SQLite entries only, even if a backup remains or all imported entries were pruned | Never reimport the retained backup |

Autocomplete and dry-run pruning do not initialize a database, import entries, or rewrite either evidence file. Autocomplete returns no suggestions if the pending input is invalid; prune preview reports the same malformed-input or existing-data conflict as import instead of claiming an empty safe result. A dry run is a snapshot, not a reservation: new evidence recorded before actual pruning can change the counts.

After a failed import, preserve both files and correct the malformed legacy input before retrying. Do not delete SQLite to force recovery: it may already contain evidence. If SQLite already has entries and a legacy import remains pending, automatic merging is intentionally rejected; preserve both sources for explicit operator review. Once migration succeeds, restart older OMP processes so they do not append new evidence to the retained JSON backup.

## Configuration Boundary

Configuration loading validates untrusted plugin configuration before runtime use. The public configuration permits only three scalar settings. Retired repository-billing settings fail explicitly rather than silently changing behavior.

Interactive configuration loads global plugin settings plus working-directory overrides and controls recording and display. The standalone CLI does not load those settings; it inspects or explicitly prunes the home-rooted local ledger. Changing the working directory does not select a different evidence store. An exact `--project NAME` filters persisted evidence, not configuration or storage ownership.

## Sources

- Runtime and command adapters: [`src/extension/runtime.ts`](../../src/extension/runtime.ts), [`src/project-time-cli.ts`](../../src/project-time-cli.ts)
- Recorder and domain: [`src/time-log/recorder.ts`](../../src/time-log/recorder.ts), [`src/time-log/domain/`](../../src/time-log/domain/)
- Ledger: [`src/time-log/infrastructure/ledger.ts`](../../src/time-log/infrastructure/ledger.ts)
- Config parsing: [`src/config/`](../../src/config/)
- Persistence and config tests: [`test/time-log.test.ts`](../../test/time-log.test.ts), [`test/config.test.ts`](../../test/config.test.ts)
- Migration-preview regressions: [/test/ledger-migration-views.test.ts](/test/ledger-migration-views.test.ts)
