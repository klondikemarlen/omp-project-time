import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";

import { TimeLogLedger } from "../src/time-log/infrastructure/ledger.js";

const interval = {
  sourceKind: "human_active" as const,
  project: "Example",
  repositoryId: "example-repository",
  sourceKey: "contended-recording",
  startAtMs: 1_000,
  endAtMs: 2_000,
};

async function temporaryLedger(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "ledger-contention-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "time-log.sqlite");
  const ledger = new TimeLogLedger(databasePath);
  await ledger.entries();
  return { databasePath, ledger };
}

test("when a concurrent SQLite writer releases its transaction, records the interval once", async (t) => {
  // Arrange
  const { databasePath, ledger } = await temporaryLedger(t);

  // SQLite's native wait uses wall time; a separate thread must release its lock.
  const writer = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const { DatabaseSync } = require('node:sqlite');
     const db = new DatabaseSync(workerData);
     db.exec('BEGIN IMMEDIATE');
     parentPort.once('message', () => setTimeout(() => db.close(), 150));
     parentPort.postMessage('holding');`,
    { eval: true, workerData: databasePath },
  );
  t.after(() => writer.terminate());
  await once(writer, "message");

  // Act
  writer.postMessage("release shortly");
  const entry = await ledger.recordAutomatic(interval);

  // Assert
  assert.deepEqual(await ledger.entries(), [entry]);
});

test("when SQLite contention outlasts the wait, rejects without persisting the interval", async (t) => {
  // Arrange
  const { databasePath, ledger } = await temporaryLedger(t);
  const writer = new DatabaseSync(databasePath);
  writer.exec("BEGIN IMMEDIATE");

  // Act
  try {
    await assert.rejects(ledger.recordAutomatic(interval), /database is locked/i);
  } finally {
    writer.close();
  }

  // Assert
  assert.deepEqual(await ledger.entries(), []);
});
