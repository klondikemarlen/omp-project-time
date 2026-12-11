# Product Surface and Boundaries

## User Outcome

An OMP user can see the current local Project Time state and export complete raw evidence without sending time, credentials, or billing decisions to an external service.

## Public Surface

| Surface                 | Behavior                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OMP status              | A keyed hook-status line shows the active local interval and configured label. OMP owns placement and layout.                                                                |
| OMP `pi.events`         | Provides current-session, current-project lifetime and local-day source totals, local midnight, and the existing activity label to Worklog without persisting or exposing paths. |
| `/project-time`         | Shows current top-level session state; `--project NAME` selects a persisted local project dashboard.                                                                      |
| `/project-time entries` | Opens a bounded, read-only local-date preview. It supports `today`, `yesterday`, one `YYYY-MM-DD` date, or an inclusive date range followed by an exact `--project NAME`. |
| `/project-time stats`   | Shows concise retained-entry counts, source-separated observed durations, time bounds, and the complete managed local-storage footprint.                                  |
| `project-time entries`  | Writes the complete, unfiltered versioned JSON snapshot to standard output. Its only selector is `--project NAME`.                                                        |
| `project-time stats`    | Writes a versioned statistics report with overall and per-project counts, source-separated observed durations, time bounds, and exact global `localStorageBytes`.         |
| `project-time prune`    | Explicitly deletes completed local entries before a local-day boundary; `--dry-run` reports its impact without deleting evidence.                                         |
| `project-time usage` and `/project-time usage` | Read local enrichment counters by operation, provider and model, independently of the time ledger. |
| Settings                | `Active Window Minutes`, `Refresh Interval Seconds`, and `Status Label` are the only supported plugin settings.                                                           |

The interactive preview clips cross-midnight intervals to its selected local dates and shows human and agent totals separately. Statistics intentionally report the same sources separately. The direct binary intentionally exports the complete persisted snapshot instead of applying interactive date filtering.

The live event snapshot is transient and read-only. Its lifetime and local-day human and agent totals are independently overlap-unioned per source and bounded at observation time; daily totals begin at local calendar midnight, including timezone/DST changes. An unavailable read omits duration fields so consumers can clear previous values.

The storage total includes the SQLite ledger, present journal/WAL/SHM sidecars, and retained legacy JSON backup. It is a physical local-store total, not per-project attribution: `--project NAME` filters evidence only.

## Product Boundaries

### Local evidence, not a clock

Project Time records prompt-driven collaboration and agent-turn elapsed intervals. It does not infer literal desk time, idle-terminal time, or manual timer activity.

### Separate sources, not an aggregate

`human_active` and `agent_turn_elapsed` are distinct observations. Neither source is added to the other or automatically called billable.

### Evidence, not billing

Project Time has no repository-to-client mapping, task mapping, rate, invoice, allocation, or external write capability. Billing mapping and review-only draft creation belong to Harvest Worklog. A user must still review any downstream allocation, especially when concurrent evidence overlaps.

### Local data, not remote session state

The selected dashboard and every export read the local ledger. They do not claim remote live state.

### Shared live snapshots, not persisted exports

The cross-extension snapshot is limited to the selected top-level session and current sanitized project. It is a view of local Project Time evidence, not remote state, and it does not change ledger contents or expose a working-directory path. Lifetime and local-day totals remain separate by source; the daily boundary follows local midnight and refreshes while the selected session is idle. Worklog may own the status presentation while it requests snapshots; Project Time continues collecting evidence and suppresses only its duplicate status line.

### Intentional local retention

Project Time retains evidence until a user explicitly runs `project-time prune --before YYYY-MM-DD`. Pruning deletes intervals that ended at or before local midnight at that date, keeps crossing intervals intact, and does not archive or undo deleted entries. `--dry-run` lets the user inspect matching, deleted, and retained counts first. Automatic retention is not provided.

## Sources

- Product contract: [`README.md`](../../README.md)
- Normative requirements and non-requirements: [`spec/project-time.yml`](../../spec/project-time.yml)
- Interactive command implementation: [`src/extension/runtime.ts`](../../src/extension/runtime.ts)
- Direct export implementation: [`src/project-time-cli.ts`](../../src/project-time-cli.ts)
