import { closeSync, lstatSync, mkdirSync, openSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { isEnoent } from "@/utils/is-enoent.js"

export type ActivityField = "label" | "narrative"
export type ActivityAttemptOutcome = "success" | "error" | "timeout"
export type ActivityTokenKind = "input" | "output" | "cacheRead" | "cacheWrite"
export type ActivityTokenUsage = Partial<
  Record<ActivityTokenKind, number | null>
>

export type ActivityAttempt = {
  field: ActivityField
  provider: string
  model: string
  outcome: ActivityAttemptOutcome
  usage?: ActivityTokenUsage | null
}

export type ActivityTokenSummary = {
  reportedTotal: number | null
  reportedAttempts: number
  unknownAttempts: number
}

export type ActivityUsageGroup = {
  field: ActivityField
  provider: string
  model: string
  attempts: number
  outcomes: Record<ActivityAttemptOutcome, number>
  tokens: Record<ActivityTokenKind, ActivityTokenSummary>
}

export type ActivityUsageReport = {
  format: "omp-project-time/activity-usage"
  version: 1
  totalAttempts: number
  groups: ActivityUsageGroup[]
}

type SqliteStatement = {
  all(): unknown[]
  get(): Record<string, unknown> | null | undefined
  run(...parameters: (string | number | null)[]): unknown
}

type SqliteDatabase = {
  close(): void
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
}

type ActivityUsageTotals = {
  field: ActivityField
  provider: string
  model: string
  attempts: number
  successes: number
  errors: number
  timeouts: number
  inputTotal: number | null
  inputReported: number
  outputTotal: number | null
  outputReported: number
  cacheReadTotal: number | null
  cacheReadReported: number
  cacheWriteTotal: number | null
  cacheWriteReported: number
}

const DATABASE_NAME = "activity-usage.sqlite"
const DATABASE_VERSION = 1
const PROVIDER_IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/
const MODEL_IDENTIFIER =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}(?::[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})?$/
const CREDENTIAL_PREFIX =
  /^(?:sk-|gh[a-z]_|github_pat_|xox[a-z]-|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)/
const require = createRequire(import.meta.url)

export function readActivityUsage(dataRoot: string): ActivityUsageReport {
  const report: ActivityUsageReport = {
    format: "omp-project-time/activity-usage",
    version: 1,
    totalAttempts: 0,
    groups: [],
  }
  const databasePath = path.join(dataRoot, DATABASE_NAME)

  try {
    requirePrivateFile(databasePath)
  } catch (error) {
    if (isEnoent(error)) return report
    throw error
  }
  requirePrivateDirectory(dataRoot)

  return withDatabase(databasePath, "read", (database) => {
    // A concurrent first writer may have created the file but not committed yet.
    if (databaseVersion(database) === 0) return report

    const totals = database.prepare(`
      SELECT field, provider, model, COUNT(*) AS attempts,
        COUNT(*) FILTER (WHERE outcome = 'success') AS successes,
        COUNT(*) FILTER (WHERE outcome = 'error') AS errors,
        COUNT(*) FILTER (WHERE outcome = 'timeout') AS timeouts,
        SUM(input) AS inputTotal, COUNT(input) AS inputReported,
        SUM(output) AS outputTotal, COUNT(output) AS outputReported,
        SUM(cache_read) AS cacheReadTotal, COUNT(cache_read) AS cacheReadReported,
        SUM(cache_write) AS cacheWriteTotal, COUNT(cache_write) AS cacheWriteReported
      FROM activity_attempts
      GROUP BY field, provider, model
      ORDER BY field, provider, model
    `).all() as ActivityUsageTotals[]

    for (const group of totals) {
      report.totalAttempts += group.attempts
      report.groups.push({
        field: group.field,
        provider: group.provider,
        model: group.model,
        attempts: group.attempts,
        outcomes: {
          success: group.successes,
          error: group.errors,
          timeout: group.timeouts,
        },
        tokens: {
          input: summarizeTokens(
            group.inputTotal,
            group.inputReported,
            group.attempts,
          ),
          output: summarizeTokens(
            group.outputTotal,
            group.outputReported,
            group.attempts,
          ),
          cacheRead: summarizeTokens(
            group.cacheReadTotal,
            group.cacheReadReported,
            group.attempts,
          ),
          cacheWrite: summarizeTokens(
            group.cacheWriteTotal,
            group.cacheWriteReported,
            group.attempts,
          ),
        },
      })
    }

    return report
  })
}

export function recordActivityAttempt(
  dataRoot: string,
  attempt: ActivityAttempt,
): boolean {
  try {
    const { field, provider, model, outcome, usage } = attempt
    if (field !== "label" && field !== "narrative") return false
    if (outcome !== "success" && outcome !== "error" && outcome !== "timeout") return false

    const databasePath = path.join(dataRoot, DATABASE_NAME)
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 })
    requirePrivateDirectory(dataRoot)
    try {
      closeSync(openSync(databasePath, "wx", 0o600))
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST")
      ) {
        throw error
      }
    }
    requirePrivateFile(databasePath)

    withDatabase(databasePath, "write", (database) => {
      if (databaseVersion(database) === 0) {
        database.exec(`
          CREATE TABLE activity_attempts (
            field TEXT NOT NULL CHECK (field IN ('label', 'narrative')),
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            outcome TEXT NOT NULL CHECK (outcome IN ('success', 'error', 'timeout')),
            input INTEGER,
            output INTEGER,
            cache_read INTEGER,
            cache_write INTEGER
          ) STRICT;
          PRAGMA user_version = ${DATABASE_VERSION};
        `)
      }

      database.prepare(`
        INSERT INTO activity_attempts (
          field, provider, model, outcome, input, output, cache_read, cache_write
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        field,
        sanitizedIdentifier(provider, PROVIDER_IDENTIFIER),
        sanitizedIdentifier(model, MODEL_IDENTIFIER),
        outcome,
        reportedTokens(usage?.input),
        reportedTokens(usage?.output),
        reportedTokens(usage?.cacheRead),
        reportedTokens(usage?.cacheWrite),
      )
    })
    return true
  } catch {
    // Usage accounting is optional and must not affect generation.
    return false
  }
}

function requirePrivateDirectory(dataRoot: string): void {
  const directory = statSync(dataRoot)
  const ownerId = process.getuid?.()
  if (
    ownerId !== undefined &&
    (directory.uid !== ownerId || (directory.mode & 0o022) !== 0)
  ) {
    throw new Error(
      "Activity usage requires a data directory writable only by the current user.",
    )
  }
}

function requirePrivateFile(databasePath: string): void {
  const databaseFile = lstatSync(databasePath)
  const ownerId = process.getuid?.()
  if (!databaseFile.isFile() || databaseFile.nlink !== 1) {
    throw new Error("Activity usage requires a regular SQLite file without links.")
  }
  if (
    ownerId !== undefined &&
    (databaseFile.uid !== ownerId || (databaseFile.mode & 0o077) !== 0)
  ) {
    throw new Error("The activity usage database must be private to the current user.")
  }
}

function withDatabase<T>(
  databasePath: string,
  mode: "read" | "write",
  operation: (database: SqliteDatabase) => T,
): T {
  const database = openDatabase(databasePath, mode)
  try {
    database.exec("PRAGMA busy_timeout = 500")
    database.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE")
    const result = operation(database)
    database.exec("COMMIT")
    return result
  } finally {
    database.close()
  }
}

function openDatabase(
  databasePath: string,
  mode: "read" | "write",
): SqliteDatabase {
  const readOnly = mode === "read"
  if ("Bun" in globalThis) {
    const { Database }: {
      Database: new (
        filePath: string,
        options: { readonly: boolean; create: boolean },
      ) => SqliteDatabase
    } = require("bun:sqlite")
    return new Database(databasePath, { readonly: readOnly, create: false })
  }

  const { DatabaseSync }: {
    DatabaseSync: new (filePath: string, options: { readOnly: boolean }) => SqliteDatabase
  } = require("node:sqlite")
  return new DatabaseSync(databasePath, { readOnly })
}

function databaseVersion(database: SqliteDatabase): 0 | typeof DATABASE_VERSION {
  const version = database.prepare("PRAGMA user_version").get()?.user_version
  if (version === DATABASE_VERSION) return version
  if (version === 0 && database.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() == null) {
    return version
  }

  throw new Error("The activity usage database has an unsupported format.")
}

function sanitizedIdentifier(identifier: unknown, format: RegExp): string {
  // Reject entire values; rewriting an invalid identifier can retain raw path or URL segments.
  if (
    typeof identifier !== "string" ||
    !format.test(identifier) ||
    CREDENTIAL_PREFIX.test(identifier)
  ) {
    return "unknown"
  }

  return identifier
}

function reportedTokens(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null
  return value
}

function summarizeTokens(
  reportedTotal: number | null,
  reportedAttempts: number,
  attempts: number,
): ActivityTokenSummary {
  return {
    reportedTotal,
    reportedAttempts,
    unknownAttempts: attempts - reportedAttempts,
  }
}
