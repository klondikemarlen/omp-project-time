import assert from "node:assert/strict";
import fileSystem, { mkdir, mkdtemp, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import type { LockOptions } from "proper-lockfile";

import type { AutomaticTimeLogInput, TimeLogEntry } from "@/time-log/domain/model.js";

import { TimeLogLedger } from "@/time-log/infrastructure/ledger.js";

const minute = 60_000;
const start = Date.UTC(2026, 0, 1);

type ReleaseLock = (callback: (error?: NodeJS.ErrnoException) => void) => void;
type Lockfile = {
  lock(
    filePath: string,
    options: LockOptions,
    acquired: (error: null, release: ReleaseLock) => void,
  ): void;
};

// The public promise API delegates to this callback-based dependency at call time.
const properLockfile: Lockfile = createRequire(import.meta.url)(
  "proper-lockfile/lib/lockfile",
);

async function createLedgerFixture(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "ledger-lock-loss-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const databasePath = path.join(directory, "ledger.sqlite");
  const legacyJsonPath = path.join(directory, "time-log.json");
  const ledger = new TimeLogLedger(databasePath, legacyJsonPath);
  return { ledger, databasePath, legacyJsonPath };
}

function mockLockAcquisition(t: TestContext, lock: Lockfile["lock"]) {
  return t.mock.method(properLockfile, "lock", lock);
}

const releaseCompromisedLock: ReleaseLock = (callback) => {
  callback(
    Object.assign(new Error("Lock is already released"), { code: "ERELEASED" }),
  );
};

const releaseHealthyLock: ReleaseLock = (callback) => {
  callback();
};

test("when the database lock goes stale, rejects the write and preserves the successor lock", async (t) => {
  // Arrange
  const { ledger, databasePath, legacyJsonPath } = await createLedgerFixture(t);
  await writeFile(legacyJsonPath, JSON.stringify({ entries: [] }));
  const successorLockPath = `${databasePath}.lock`;
  // Stand in for the next owner's lock without touching a real lock.
  await mkdir(successorLockPath);
  const staleLockError = Object.assign(
    new Error("Unable to update lock within the stale threshold"),
    { code: "ECOMPROMISED" },
  );
  let reportDatabaseLockLoss: LockOptions["onCompromised"];
  const acquireLockMock = mockLockAcquisition(t, (filePath, options, acquired) => {
    if (filePath === databasePath) {
      reportDatabaseLockLoss = options.onCompromised;
      acquired(null, releaseCompromisedLock);
      return;
    }

    const onDatabaseLockCompromised = reportDatabaseLockLoss;
    assert.ok(onDatabaseLockCompromised);
    assert.doesNotThrow(() => onDatabaseLockCompromised(staleLockError));
    acquired(null, releaseHealthyLock);
  });
  const input: AutomaticTimeLogInput = {
    sourceKind: "human_active",
    project: "Project A",
    repositoryId: "repository-a",
    sourceKey: "stale-database-lock",
    startAtMs: start,
    endAtMs: start + minute,
  };

  // Act
  const recording = ledger.recordAutomatic(input);

  // Assert
  await assert.rejects(recording, {
    cause: staleLockError,
    code: "ECOMPROMISED",
    message: /lock.*ledger\.sqlite/i,
  });
  await assert.rejects(stat(databasePath), { code: "ENOENT" });
  assert.ok((await stat(successorLockPath)).isDirectory());

  acquireLockMock.mock.restore();
  await rmdir(successorLockPath);
  const recoveredEntry = await ledger.recordAutomatic(input);
  assert.deepEqual(await ledger.entries(), [recoveredEntry]);
});

test("when the legacy lock goes missing during migration, rejects without importing or recording", async (t) => {
  // Arrange
  const { ledger, databasePath, legacyJsonPath } = await createLedgerFixture(t);
  const legacyEntry: TimeLogEntry = {
    id: "legacy-before-lock-loss",
    sourceKind: "human_active",
    project: "Project A",
    repositoryId: "repository-a",
    startAtMs: start,
    endAtMs: start + minute,
    createdAtMs: start,
  };
  await writeFile(legacyJsonPath, JSON.stringify({ entries: [legacyEntry] }));
  const missingLockError = Object.assign(
    new Error(
      `ENOENT: no such file or directory, stat '${legacyJsonPath}.lock'`,
    ),
    { code: "ECOMPROMISED", path: `${legacyJsonPath}.lock`, syscall: "stat" },
  );
  let reportLegacyLockLoss: LockOptions["onCompromised"];
  const acquireLockMock = mockLockAcquisition(t, (filePath, options, acquired) => {
    if (filePath === legacyJsonPath) {
      reportLegacyLockLoss = options.onCompromised;
      acquired(null, releaseCompromisedLock);
      return;
    }

    acquired(null, releaseHealthyLock);
  });
  const readFileBeforeMock = fileSystem.readFile;
  const readFileMock = t.mock.method(
    fileSystem,
    "readFile",
    async (filePath: string, encoding: "utf8") => {
      const content = await readFileBeforeMock(filePath, encoding);
      if (filePath === legacyJsonPath) {
        const onLegacyLockCompromised = reportLegacyLockLoss;
        assert.ok(onLegacyLockCompromised);
        assert.doesNotThrow(() => onLegacyLockCompromised(missingLockError));
      }

      return content;
    },
  );
  syncBuiltinESMExports();
  const input: AutomaticTimeLogInput = {
    sourceKind: "human_active",
    project: "Project B",
    repositoryId: "repository-b",
    sourceKey: "missing-legacy-lock",
    startAtMs: start,
    endAtMs: start + minute,
  };

  // Act
  const recording = ledger.recordAutomatic(input);

  // Assert
  try {
    await assert.rejects(recording, {
      cause: missingLockError,
      code: "ECOMPROMISED",
      message: /lock.*time-log\.json/i,
    });
  } finally {
    readFileMock.mock.restore();
    syncBuiltinESMExports();
  }

  acquireLockMock.mock.restore();
  // A different legacy entry proves the failed read did not mark migration complete.
  const replacementLegacyEntry = {
    ...legacyEntry,
    id: "legacy-after-lock-loss",
  };
  await writeFile(
    legacyJsonPath,
    JSON.stringify({ entries: [replacementLegacyEntry] }),
  );
  const recoveredEntry = await ledger.recordAutomatic({
    ...input,
    sourceKey: "after-lock-recovery",
  });
  const reopenedLedger = new TimeLogLedger(databasePath, legacyJsonPath);
  const entries = await reopenedLedger.entries();
  assert.deepEqual(
    entries.map((entry) => entry.id),
    [replacementLegacyEntry.id, recoveredEntry.id],
  );
});
