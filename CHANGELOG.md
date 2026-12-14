# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Passive time tracking no longer spends model tokens or generates worklog narratives. Resolved work items supply activity labels; existing evidence remains readable.

### Added

- Inspect recorded enrichment attempts and provider-reported tokens with `project-time usage` or `/project-time usage`.

### Fixed

- Queued prompts count toward human activity at submission, not delivery. Withdrawing a queued prompt no longer hides that interaction, automated messages do not start human windows, and queued deliveries no longer erase the agent's elapsed time.
- Recording waits for a brief SQLite write lock instead of immediately dropping the attempt. Longer contention still reports an error.
- Losing the time-log lock now reports an error for the affected operation instead of terminating the OMP session.

## [9.7.0] - 2026-10-28

### Added

- Include local-day human-active and agent-turn durations, local midnight, idle rollover refresh, and the existing activity label in live snapshots while preserving separate lifetime totals.

## [9.6.0] - 2026-10-28

### Added

- Provide transient, current-session and current-project live snapshots with separate human-active and agent-turn totals for downstream presentation.
- Let Worklog own the selected session's status presentation without changing Project Time collection or persistence.

## [9.5.0] - 2026-10-20

### Added

- Snapshot observed branch or detached HEAD and opaque worktree identity on both evidence streams, with explicit provenance and no persisted worktree path.
- Retain structured Jira references from prompts or branches and optional verified GitHub PR associations, with bounded cached lookup and explicit-prompt precedence.

### Fixed

- Segment both clocks when observed Git/work-item context changes; do not carry prior tickets across unrelated branches or rewrite earlier context.
- Keep local repository identity shared across worktrees without an origin, while preserving their distinct worktree identities.
- Keep delayed callbacks attached to their recorded run owner when OMP replaces the selected session; never copy the old session's activity into fresh session history.
- Preserve terminal AI intervals while the host unwinds a completed prompt; discard canceled queued prompts instead of assigning them to a replacement session.

## [9.4.2] - 2026-10-20

### Fixed

- Preserve AI elapsed evidence across the complete top-level model/tool loop and announced continuations, instead of closing it at the first turn.
- Close unfinished runs once at observed cancellation, shutdown, or session-switch boundaries independently of the human-active window; never extrapolate missing terminal observations or backfill historical evidence.

## [9.4.1] - 2026-10-19

### Fixed

- Make project autocomplete and prune dry runs reflect pending legacy evidence after a failed import, without importing or changing evidence files during preview.
- Reject malformed or conflicting pending imports during prune dry runs instead of reporting an empty safe result; never reimport a completed migration's retained backup.

### Changed

- Document migration recovery states, the Node/Bun runtime boundary, and the evidence needed to justify replacing TypeScript.
- Correct the agent-guidance project name and add focused persistence-verification guidance.

## [9.4.0] - 2026-10-06

### Added

- Show the managed local evidence-store footprint in interactive statistics and as exact `localStorageBytes` in the `project-time stats` JSON report.

## [9.3.0] - 2026-10-06

### Added

- Add source-separated local evidence statistics to the interactive `stats` view and the `project-time stats` JSON command.
- Add explicit `project-time prune --before YYYY-MM-DD [--dry-run]` lifecycle management for completed local evidence intervals.

## [9.2.0] - 2026-08-20

### Added

- Add completed date filters for today, yesterday, exact local dates, and inclusive local date ranges to Project Time evidence previews.

### Changed

- Show filtered human and agent evidence totals with readable first/last interval summaries.

## [9.1.1] - 2026-08-20

### Fixed

- Replace the editable evidence editor with a bounded read-only OMP widget; complete JSON remains available through the `project-time` binary.

## [9.1.0] - 2026-08-20

### Added

- Add the `project-time` binary for complete raw evidence JSON on standard output.

### Fixed

- Open complete raw evidence snapshots in OMP's scrollable editor so large exports do not inflate chat history.

## [9.0.0] - 2026-08-19

### Removed

- Remove derived report allocation, coverage, summary, and history views. Project Time now exposes raw evidence through `entries` and keeps only the live status/dashboard.
- Remove first-access deletion of legacy local tracking data.

## [8.2.1] - 2026-08-06

### Fixed

- Generate automatic labels with their recorded repository context and omit process-only or mismatched results.

## [8.2.0] - 2026-08-06

### Changed

- Store automatic evidence in an owner-only SQLite ledger, transactionally importing valid legacy JSON evidence while retaining the JSON file as a rollback backup.
- Require Node.js 22.13 or newer for development and test tooling; OMP continues to host the plugin with Bun.

## [8.1.1] - 2026-08-06

### Fixed

- Bound optional activity generation so a slow narrative cannot time out OMP prompt handling or prevent evidence updates.

## [8.1.0] - 2026-08-05

### Added

- Publish `omp-project-time/evidence` v1 raw-evidence snapshots through `report json entries`, including stable task-association provenance and interval segmentation.

## [8.0.0] - 2026-08-05

### Removed

- Remove manual timers, manual evidence, and billable-hours review from Project Time; v7.7 manual state is ignored while automatic evidence remains readable.

## [7.7.0] - 2026-08-04

### Added

- Add cross-process non-overlapping manual time tracking with explicit start and stop commands, local-midnight daily review, and separate manual evidence reports.

## [7.6.2] - 2026-07-23

### Fixed

- Keep `--project` completion scoped to valid Project Time views and quote persisted project names containing spaces.
- Accept exact nonblank persisted project labels after `--project`, including quoted multi-word names.

## [7.6.1] - 2026-07-22

### Fixed

- Remove `@oh-my-pi/pi-coding-agent` from runtime dependencies and generation wiring to eliminate its transitive vulnerability chain.
- Resolve activity and narrative model usage through a shared helper before invoking `@oh-my-pi/pi-ai` completion.

## [7.6.0] - 2026-07-22

### Added

- Show per-project local-day human-active coverage, overlap, span, and inactive-gap diagnostics for downstream reconciliation.

## [7.5.1] - 2026-07-22

### Fixed

- Keep `--project` out of the root command menu while completing it after valid Project Time views.

## [7.5.0] - 2026-07-21

### Added

- View exact local Project Time projects from any repository with a final `--project NAME` selector while preserving concurrent report allocation.

## [7.4.0] - 2026-07-21

### Added

- Record source-marked GitHub issue and pull-request work items with raw intervals, retaining the active item across unrelated prompts.

## [7.3.0] - 2026-07-21

### Added

- Show each stored narrative beneath its recent human-active and agent-turn history interval.

## [7.2.1] - 2026-07-21

### Fixed

- Resolve the active OMP session model when lifecycle events omit it, so generated activity narratives persist with recorded intervals.

## [7.2.0] - 2026-07-21

### Added

- Record detailed generated narratives with source, interval bounds, and duration while preserving compact status labels for downstream worklog aggregation.

## [7.1.1] - 2026-07-20

### Fixed

- Retain the previous generated activity label when a title result is unavailable or invalid, and use `General Work` for a first-turn fallback.

## [7.1.0] - 2026-07-20

### Added

- Preserve an optional normalized remote `host/path` repository identity for downstream mapping without recording a protocol, credential, raw URL, or local path.

## [7.0.0] - 2026-07-18

### Added

- Generate a privacy-limited coarse activity label from each top-level user prompt with OMP's title model.

### Removed

- Remove manual `/project-time activity` labels and clearing.

## [6.1.0] - 2026-07-18

### Added

- Add explicit, coarse activity labels for recorded intervals through `/project-time activity`.

### Changed

- Make project-time reports concise by default; reserve JSON output for `/project-time report json`.

## [6.0.0] - 2026-07-17

### Removed

- Remove JSON repository attribution from plugin settings, recorded entries, and reports.

### Changed

- Keep the OMP settings UI to the native scalar Active Window Minutes, Refresh Interval Seconds, and Status Label controls.
- Reset incompatible local Project Time ledgers before v6 records new intervals.

## [5.0.1] - 2026-07-17

### Fixed

- Default `Repository Attribution` to `{}` so OMP’s nonblank settings input can clear an existing mapping.

## [5.0.0] - 2026-07-17

### Changed

- Present OMP settings with Title Case, unit-bearing labels and action-oriented descriptions.
- Rename the settings contract to `Active Window Minutes`, `Refresh Interval Seconds`, `Status Label`, and `Repository Attribution`.

### Removed

- Remove the historical `repositoryBilling` setting and `disabled` sentinel; v5 rejects retired lower-camel-case setting names.

## [4.0.1] - 2026-07-17

### Removed

- Remove the unconsumed compacted-ledger artifact, duplicate `independent` report mode, and `/project-time settings` command.

### Changed

- Reject pre-v4 time-log entry shapes instead of carrying unused legacy parsing.

## [4.0.0] - 2026-07-17

### Added

- Record immutable, repository-attributed `human_active` and separate `agent_turn_elapsed` intervals for top-level OMP sessions.
- Add local raw, equal-split, and explicit weighted allocation reports for concurrent work.

### Changed

- Make human-active intervals the default Project Time report source and expose the OMP-active union as a non-desk-time reference.

### Removed

- Remove developer-cost, hourly-rate, billable-policy, client, and external-timesheet behavior.

## [3.4.0] - 2026-07-16

### Added

- Add provider-neutral `/project-time timesheet preview` entries from repository-mapped active time.

### Changed

- Configure repository timesheets with project and billing-category mappings; generated session tasks stay local.

## [3.3.1] - 2026-07-16

### Changed

- Require OMP 17.0.1 or newer so Project Time status remains visible alongside other keyed extension statuses.

## [3.3.0] - 2026-07-16

### Added

- Add `/project-time settings` with local effective paid hourly cost, billable-policy state, and configured rates.

### Fixed

- Load existing shared developer-meter entries after the settings rename.

### Changed

- Rename cost settings around annual gross salary and expected working time; legacy setting values continue to load.
- Replace the default billable-policy `{}` with an explicit `disabled` state and a named structured policy setting.

## [3.2.0] - 2026-07-16

### Added

- Add configurable locale formatting for developer and billable CAD amounts.

## [3.1.0] - 2026-07-16

### Changed

- Keep persisted Project Time values scalar and use a generic tracking-data marker.

## [3.0.0] - 2026-07-16

### Changed

- Present developer and billable costs in CAD while keeping persisted tracking components currency-neutral.
- Reset existing local Project Time tracking data once before recording CAD-only data.

### Removed

- Remove per-client billable currency configuration and persisted currency fields.

## [2.3.2] - 2026-07-15

### Changed

- Share Git repository identity infrastructure between billable-time and automatic project-time logging.

## [2.3.1] - 2026-07-14

### Fixed

- Fall back to `Unlabeled billable work` instead of dynamically loading an unavailable OMP title module.

## [2.3.0] - 2026-07-14

### Added

- Show current-project developer time and billable record history through `/project-time history`.

## [2.2.0] - 2026-07-14

### Added

- Snapshot configured provider-neutral category IDs and labels on billable project records, summaries,
  and previews.

## [2.1.1] - 2026-07-14

### Fixed

- Make `/project-time` visibly report the current project, meter, billable-policy state, and
  available commands instead of relying on a subtle hook-status update.

## [2.1.0] - 2026-07-14

### Added

- Let an opted-in billable client policy target the active Git repository by default, with
  provider-neutral project-name overrides and project facts in local previews.

### Fixed

- Offer documented `/project-time` arguments in OMP and report unsupported arguments clearly.

## [2.0.0] - 2026-07-14

### Changed

- Rename the package, command, settings, status state, local storage, repository, and published spec to Project Time.
- Migrate local billable, time-log, and shared spread-billing data once; stop on destination conflicts instead of merging records.

## [1.2.1] - 2026-07-14

### Fixed

- Generate billable descriptions from the active session branch, excluding abandoned branch context.

## [1.2.0] - 2026-07-14

### Added

- Add private session-description records and a provider-neutral billable preview; no external-system adapter or payload is defined.

## [1.1.0] - 2026-07-14

### Added

- Record separate, client-attributed five-minute attention tokens and exact AI intervals in local billable ledgers.
- Add billable summaries with independent rate and currency snapshots.

### Changed

- Validate ISO 4217 currencies, preserve complete records after interrupted appends, and round billable amounts only for display.

## [1.0.6] - 2026-07-13

### Fixed

- Keep shared billing and repository time-log writes within OMP's handler deadline during cross-window lock contention.

## [1.0.5] - 2026-07-12

### Changed

- Normalize meaningful standalone operations to support matching named and default imports.
- Replace the local inline-status proposal with [OMP issue #1966](https://github.com/can1357/oh-my-pi/issues/1966).

### Fixed

- Describe bundled third-party runtime dependencies at their actual `dist/vendor/` location.

## [1.0.4] - 2026-07-12

### Added

- Add privacy-first background Git repository time tracking with automatic interval and 5/10/15-minute summary artifacts.

### Changed

- Organize automatic repository attention tracking into a focused time-log domain and ship readable ESM modules.
- Format generated JavaScript and separate emitted class members for human-readable package inspection.
- Consolidate one-use billing timing wrappers into their owning operations and runtime.
- Use `@/` source imports while rewriting the published ESM module graph to runtime-safe relative specifiers.

### Fixed

- Bundle the lockfile library and its transitive dependencies for OMP plugin installation.

## [1.0.3] - 2026-07-10

### Fixed

- Bundle plugin runtime dependencies so OMP validates remote GitHub installs without CJS resolution errors.
- Ship required third-party notices and verify the tracked bundle remains current in Continuous Integration.

## [1.0.2] - 2026-07-10

### Added

- Add persisted developer attention metrics and a detailed project-time summary.
- Divide overlapping top-level session cost across the active sessions.

### Changed

- Establish the previous package and repository identity.

### Fixed

- Install lock runtime dependencies when OMP resolves the plugin remotely.

## [1.0.1] - 2026-07-03

### Added

- Add lightweight PR and feature issue templates plus local development workflow docs.

### Fixed

- Make Continuous Integration run the test suite on the pinned Node.js runtime.

## [1.0.0] - 2026-06-29

### Changed

- Mark the canonical developer-cost status contract as stable for v1.
- Keep multi-session spread billing as a planned post-v1 enhancement.

### Added

- Add hook-boundary feature coverage for visible developer-cost accrual across prompts and idle time.
- Guard package metadata so release artifacts keep shipping the canonical feature spec.

## [0.8.0] - 2026-06-26

### Changed

- Scope the 0.8 preview spec to prompt-driven, single-session developer cost tracking.
- Treat multi-session spread billing as a planned later enhancement.

### Fixed

- Replace filesystem-based child-session detection with OMP session header metadata.
- Surface malformed or unreadable plugin config files instead of silently falling back to defaults.
- Restore persisted developer cost from the full session history so branch changes do not hide prior meter state.

### Added

- Package the canonical feature spec with release artifacts.
- Document the supported Node.js and OMP runtime contract.
- Add CI coverage for tests, typecheck, and package contents.

## [0.7.0] - 2026-06-25

### Added

- Add prompt-driven developer-time cost tracking for OMP sessions.
- Add configurable salary, working-hours, active-window, refresh-interval, and label settings.
- Persist precise decimal cost state in session custom entries.
- Add tests for billing math, persisted state parsing, and config reload behavior.
