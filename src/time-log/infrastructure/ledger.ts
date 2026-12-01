import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { lock } from "@/vendor/proper-lockfile.js";
import {
  automaticTimeLogEntryId,
  recordAutomaticTimeLogEntry,
} from "@/time-log/domain/record-automatic-entry.js";
import { parseTimeLogEntry } from "@/time-log/domain/parse-entry.js";
import { parseTimeLogState } from "@/time-log/infrastructure/state-mapper.js";
import type {
  AutomaticTimeLogInput,
  TimeLogEntry,
} from "@/time-log/domain/model.js";
export type {
  AutomaticTimeLogInput,
  TimeLogEntry,
} from "@/time-log/domain/model.js";

export type TimeLogPruneResult = {
  deletedEntryCount: number;
  matchingEntryCount: number;
  retainedEntryCount: number;
};

const SCHEMA_VERSION = "1";
const LEGACY_JSON_MIGRATION = "legacy_json_migration";

type SqliteRow = Record<string, unknown>;

type SqliteStatement = {
  all(...parameters: unknown[]): SqliteRow[];
  get(...parameters: unknown[]): SqliteRow | null | undefined;
  run(...parameters: unknown[]): unknown;
};

type SqliteDatabase = {
  close(): void;
  exec(sql: string): void;
  prepare?(sql: string): SqliteStatement;
  query?(sql: string): SqliteStatement;
};

type SqliteDatabaseConstructor = new (filePath: string) => SqliteDatabase;

function openSqliteDatabase(filePath: string): SqliteDatabase {
  const require = createRequire(import.meta.url);
  const sqliteModule =
    "Bun" in globalThis
      ? (require("bun:sqlite") as {
          Database: SqliteDatabaseConstructor;
        })
      : (require("node:sqlite") as {
          DatabaseSync: SqliteDatabaseConstructor;
        });

  return "DatabaseSync" in sqliteModule
    ? new sqliteModule.DatabaseSync(filePath)
    : new sqliteModule.Database(filePath);
}

function statement(database: SqliteDatabase, sql: string): SqliteStatement {
  if (database.query !== undefined) return database.query(sql);
  if (database.prepare !== undefined) return database.prepare(sql);
  throw new Error("SQLite database does not support prepared statements.");
}

function isMissingFile(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export class TimeLogLedger {
  private readonly databasePath: string;
  private readonly legacyJsonPath: string | undefined;
  private readonly usesDefaultPath: boolean;

  constructor(databasePath?: string, legacyJsonPath?: string) {
    const dataDirectory = path.join(homedir(), ".omp", "project-time");
    const databasePathWasLegacyJson =
      databasePath?.endsWith(".json") === true &&
      legacyJsonPath === undefined;

    this.databasePath =
      databasePath === undefined
        ? path.join(dataDirectory, "time-log.sqlite")
        : databasePathWasLegacyJson
          ? `${databasePath.slice(0, -".json".length)}.sqlite`
          : databasePath;
    this.legacyJsonPath =
      legacyJsonPath ??
      (databasePathWasLegacyJson
        ? databasePath
        : databasePath === undefined
          ? path.join(dataDirectory, "time-log.json")
          : undefined);
    this.usesDefaultPath = databasePath === undefined;
  }

  async recordAutomatic(input: AutomaticTimeLogInput): Promise<TimeLogEntry> {
    return this.withLock((assertLockOwned) =>
      this.withDatabase(assertLockOwned, (database) => {
        const existing = statement(
          database,
          "SELECT entry_json FROM entries WHERE id = ?",
        ).get(automaticTimeLogEntryId(input.sourceKey));
        const recorded = recordAutomaticTimeLogEntry(
          existing === undefined || existing === null
            ? []
            : [this.parseDatabaseEntry(existing.entry_json)],
          input,
        );

        if (recorded.changed) this.writeEntry(database, recorded.entry);
        return recorded.entry;
      }),
    );
  }

  async entries(): Promise<TimeLogEntry[]> {
    return this.withLock((assertLockOwned) =>
      this.withDatabase(assertLockOwned, (database) =>
        statement(
          database,
          "SELECT entry_json FROM entries ORDER BY rowid",
        )
          .all()
          .map((row) => this.parseDatabaseEntry(row.entry_json)),
      ),
    );
  }

  async entriesForSessionAndProject(
    sessionId: string,
    project: string,
  ): Promise<TimeLogEntry[]> {
    return this.withLock((assertLockOwned) =>
      this.withDatabase(assertLockOwned, (database) =>
        statement(
          database,
          "SELECT entry_json FROM entries WHERE project = ? AND json_extract(entry_json, '$.sessionId') = ? ORDER BY rowid",
        )
          .all(project, sessionId)
          .map((row) => this.parseDatabaseEntry(row.entry_json)),
      ),
    );
  }

  async storageBytes(): Promise<number> {
    return this.withLock(() => this.storageBytesWithoutLock());
  }

  async pruneEntriesEndingAtOrBefore(
    cutoffAtMs: number,
    dryRun: boolean,
  ): Promise<TimeLogPruneResult> {
    if (!Number.isFinite(cutoffAtMs)) {
      throw new Error("Time log prune cutoff must be a finite timestamp.");
    }

    return this.withLock((assertLockOwned) => {
      if (dryRun) {
        const entries = this.readEntriesWithoutMigration();
        const matchingEntries = entries.filter(
          (entry) => entry.endAtMs <= cutoffAtMs,
        );

        return {
          matchingEntryCount: matchingEntries.length,
          deletedEntryCount: 0,
          retainedEntryCount: entries.length,
        };
      }

      return this.withDatabase(assertLockOwned, (database) => {
        const entries = statement(
          database,
          "SELECT entry_json FROM entries ORDER BY rowid",
        )
          .all()
          .map((row) => this.parseDatabaseEntry(row.entry_json));
        const matchingEntries = entries.filter(
          (entry) => entry.endAtMs <= cutoffAtMs,
        );

        if (matchingEntries.length > 0) {
          this.transaction(database, () => {
            for (const entry of matchingEntries) {
              statement(database, "DELETE FROM entries WHERE id = ?").run(
                entry.id,
              );
            }
          });
        }

        return {
          matchingEntryCount: matchingEntries.length,
          deletedEntryCount: matchingEntries.length,
          retainedEntryCount: entries.length - matchingEntries.length,
        };
      });
    });
  }

  projectNames(): string[] {
    try {
      if (!existsSync(this.databasePath)) {
        if (this.legacyJsonPath === undefined) return [];

        const entries = this.readLegacyEntriesSync();
        return [...new Set(entries.map((entry) => entry.project))].sort();
      }

      const database = openSqliteDatabase(this.databasePath);
      try {
        const pendingEntries = this.readPendingLegacyEntries(database);
        if (pendingEntries !== undefined) {
          return [
            ...new Set(pendingEntries.map((entry) => entry.project)),
          ].sort();
        }

        return statement(database, "SELECT DISTINCT project FROM entries")
          .all()
          .map((row) => row.project)
          .filter((project): project is string => typeof project === "string")
          .sort();
      } finally {
        database.close();
      }
    } catch {
      return [];
    }
  }

  private async withLock<T>(
    operation: (assertLockOwned: () => void) => T | Promise<T>,
  ): Promise<T> {
    const parentPath = path.dirname(this.databasePath);
    await mkdir(parentPath, { recursive: true, mode: 0o700 });
    if (this.usesDefaultPath) await chmod(parentPath, 0o700);

    let lockCompromise: Error | undefined;
    const recordLockCompromise = (error: Error): void => {
      lockCompromise ??= error;
    };
    const assertLockOwned = (): void => {
      if (lockCompromise !== undefined) {
        throw lockCompromise;
      }
    };

    const releaseDatabase = await this.acquireLock(
      this.databasePath,
      recordLockCompromise,
    );
    let releaseLegacyJson: (() => Promise<void>) | undefined;
    let outcome: { value: T } | { error: unknown };

    try {
      if (
        this.legacyJsonPath !== undefined &&
        existsSync(this.legacyJsonPath)
      ) {
        releaseLegacyJson = await this.acquireLock(
          this.legacyJsonPath,
          recordLockCompromise,
        );
      }
      assertLockOwned();
      outcome = { value: await operation(assertLockOwned) };
    } catch (error) {
      outcome = { error };
    }

    try {
      await releaseLegacyJson?.();
    } catch (error) {
      if ("value" in outcome) outcome = { error };
    }

    try {
      await releaseDatabase();
    } catch (error) {
      if ("value" in outcome) outcome = { error };
    }

    // After ownership loss, cleanup can report ERELEASED instead of the cause.
    assertLockOwned();
    if ("error" in outcome) {
      throw outcome.error;
    }

    return outcome.value;
  }

  private acquireLock(filePath: string, onCompromised: (error: Error) => void) {
    return lock(filePath, {
      realpath: false,
      stale: 5_000,
      update: 2_500,
      retries: {
        retries: 10,
        factor: 1.5,
        minTimeout: 100,
        maxTimeout: 1_000,
      },
      onCompromised: (cause) => {
        const lockCompromise = Object.assign(
          new Error(
            `Project Time lock compromised (${path.basename(filePath)}): ${cause.message}`,
            { cause },
          ),
          { code: "ECOMPROMISED" },
        );
        onCompromised(lockCompromise);
      },
    });
  }

  private async withDatabase<T>(
    assertLockOwned: () => void,
    operation: (database: SqliteDatabase) => T,
  ): Promise<T> {
    const database = this.openDatabase();

    try {
      // Wait inside SQLite rather than replaying a partially completed ledger operation.
      // Bound the synchronous wait below the file lock's heartbeat interval.
      database.exec("PRAGMA busy_timeout = 750");
      this.initializeDatabase(database);
      await this.migrateLegacyJson(database, assertLockOwned);
      assertLockOwned();
      return operation(database);
    } finally {
      database.close();
    }
  }

  private openDatabase(): SqliteDatabase {
    const database = openSqliteDatabase(this.databasePath);
    chmodSync(this.databasePath, 0o600);
    return database;
  }

  private initializeDatabase(database: SqliteDatabase): void {
    database.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        entry_json TEXT NOT NULL
      );
    `);
    statement(
      database,
      "INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)",
    ).run("schema_version", SCHEMA_VERSION);
  }

  private async migrateLegacyJson(
    database: SqliteDatabase,
    assertLockOwned: () => void,
  ): Promise<void> {
    if (
      this.legacyJsonPath === undefined ||
      this.metadataValue(database, LEGACY_JSON_MIGRATION) !== undefined
    ) {
      return;
    }

    let content: string;
    try {
      content = await readFile(this.legacyJsonPath, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return;
      throw error;
    }

    assertLockOwned();
    const entries = this.parseLegacyEntries(content);
    this.transaction(database, () => {
      this.assertLegacyImportAllowed(database);

      for (const entry of entries) this.writeEntry(database, entry);
      statement(
        database,
        "INSERT INTO metadata (key, value) VALUES (?, ?)",
      ).run(LEGACY_JSON_MIGRATION, "1");
    });
  }

  private assertLegacyImportAllowed(database: SqliteDatabase): void {
    const existing = statement(
      database,
      "SELECT COUNT(*) AS count FROM entries",
    ).get();
    if (existing?.count !== 0) {
      throw new Error(
        "Time log database is already initialized and cannot import legacy state.",
      );
    }
  }

  private transaction(database: SqliteDatabase, operation: () => void): void {
    database.exec("BEGIN IMMEDIATE");
    try {
      operation();
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // The transaction may already be rolled back by SQLite.
      }
      throw error;
    }
  }

  private metadataValue(
    database: SqliteDatabase,
    key: string,
  ): string | undefined {
    const row = statement(
      database,
      "SELECT value FROM metadata WHERE key = ?",
    ).get(key);
    return typeof row?.value === "string" ? row.value : undefined;
  }

  private writeEntry(database: SqliteDatabase, entry: TimeLogEntry): void {
    statement(
      database,
      `
        INSERT INTO entries (id, project, entry_json)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          project = excluded.project,
          entry_json = excluded.entry_json
      `,
    ).run(entry.id, entry.project, JSON.stringify(entry));
  }

  private parseDatabaseEntry(value: unknown): TimeLogEntry {
    if (typeof value !== "string") {
      throw new Error("Time log database entry is unreadable.");
    }

    try {
      const entry = parseTimeLogEntry(JSON.parse(value));
      if (entry !== undefined) return entry;
    } catch {
      // Normalize parsing failures to the public persistence error.
    }
    throw new Error("Time log database entry is invalid.");
  }

  private storageBytesWithoutLock(): number {
    const storagePaths = [
      this.databasePath,
      `${this.databasePath}-journal`,
      `${this.databasePath}-wal`,
      `${this.databasePath}-shm`,
      this.legacyJsonPath,
    ];

    return [...new Set(storagePaths)].reduce((total, storagePath) => {
      if (storagePath === undefined) return total;

      try {
        const file = statSync(storagePath);
        return file.isFile() ? total + file.size : total;
      } catch (error) {
        if (isMissingFile(error)) return total;
        throw error;
      }
    }, 0);
  }

  private readLegacyEntriesSync(): TimeLogEntry[] {
    if (this.legacyJsonPath === undefined) return [];
    return this.parseLegacyEntries(readFileSync(this.legacyJsonPath, "utf8"));
  }

  private parseLegacyEntries(content: string): TimeLogEntry[] {
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      throw new Error("Time log state is unreadable.");
    }

    const state = parseTimeLogState(value);
    if (state === undefined) throw new Error("Time log state is invalid.");

    const ids = new Set<string>();
    for (const entry of state.entries) {
      if (ids.has(entry.id)) {
        throw new Error("Time log state contains duplicate entry IDs.");
      }
      ids.add(entry.id);
    }
    return state.entries;
  }

  private readPendingLegacyEntries(
    database: SqliteDatabase,
  ): TimeLogEntry[] | undefined {
    if (
      this.legacyJsonPath === undefined ||
      this.metadataValue(database, LEGACY_JSON_MIGRATION) !== undefined
    ) {
      return undefined;
    }

    let entries: TimeLogEntry[];
    try {
      entries = this.readLegacyEntriesSync();
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }

    this.assertLegacyImportAllowed(database);
    return entries;
  }

  private readEntriesWithoutMigration(): TimeLogEntry[] {
    if (!existsSync(this.databasePath)) {
      if (
        this.legacyJsonPath === undefined ||
        !existsSync(this.legacyJsonPath)
      ) {
        return [];
      }
      return this.readLegacyEntriesSync();
    }

    const database = openSqliteDatabase(this.databasePath);
    try {
      const pendingEntries = this.readPendingLegacyEntries(database);
      if (pendingEntries !== undefined) return pendingEntries;

      return statement(
        database,
        "SELECT entry_json FROM entries ORDER BY rowid",
      )
        .all()
        .map((row) => this.parseDatabaseEntry(row.entry_json));
    } finally {
      database.close();
    }
  }
}
