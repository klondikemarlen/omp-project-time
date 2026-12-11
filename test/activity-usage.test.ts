import assert from "node:assert/strict"
import { execFile as execFileCallback } from "node:child_process"
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { TestContext } from "node:test"
import { promisify } from "node:util"

import { readActivityUsage, recordActivityAttempt } from "../src/activity-usage/usage.js"
import type { ActivityAttempt } from "../src/activity-usage/usage.js"

const execFile = promisify(execFileCallback)
const remoteLabelAttempt = {
  field: "label",
  provider: "openai-codex",
  model: "gpt-6.2-sol",
  outcome: "success",
} satisfies ActivityAttempt

async function temporaryDataRoot(context: TestContext) {
  const dataRoot = await mkdtemp(path.join(tmpdir(), "project-time-activity-usage-"))
  context.after(() => rm(dataRoot, { recursive: true, force: true }))
  return dataRoot
}

test("when no attempts have been recorded, reading usage does not create a store", async (context) => {
  // Arrange
  const dataRoot = path.join(await temporaryDataRoot(context), "unused")

  // Act
  const report = readActivityUsage(dataRoot)

  // Assert
  assert.deepEqual(report, {
    format: "omp-project-time/activity-usage",
    version: 1,
    totalAttempts: 0,
    groups: [],
  })
  await assert.rejects(stat(dataRoot), { code: "ENOENT" })
})

test("when fields and routes report different usage, counts each attempt and distinguishes zero from unknown", async (context) => {
  // Arrange
  const dataRoot = await temporaryDataRoot(context)
  recordActivityAttempt(dataRoot, {
    ...remoteLabelAttempt,
    outcome: "error",
    usage: { input: 7, output: 0, cacheRead: 6 },
  })
  recordActivityAttempt(dataRoot, {
    ...remoteLabelAttempt,
    usage: { input: 10, output: 4, cacheWrite: 0 },
  })
  recordActivityAttempt(dataRoot, { ...remoteLabelAttempt, outcome: "timeout" })
  recordActivityAttempt(dataRoot, {
    ...remoteLabelAttempt,
    field: "narrative",
    usage: { output: 34 },
  })
  recordActivityAttempt(dataRoot, {
    ...remoteLabelAttempt,
    provider: "ollama",
    model: "qwen3:1.7b",
    usage: { input: 9 },
  })

  // Act
  const report = readActivityUsage(dataRoot)

  // Assert
  assert.equal(report.totalAttempts, 5)
  const [localLabel, remoteLabel, remoteNarrative] = report.groups
  assert.deepEqual(localLabel, {
    field: "label",
    provider: "ollama",
    model: "qwen3:1.7b",
    attempts: 1,
    outcomes: { success: 1, error: 0, timeout: 0 },
    tokens: {
      input: { reportedTotal: 9, reportedAttempts: 1, unknownAttempts: 0 },
      output: { reportedTotal: null, reportedAttempts: 0, unknownAttempts: 1 },
      cacheRead: { reportedTotal: null, reportedAttempts: 0, unknownAttempts: 1 },
      cacheWrite: { reportedTotal: null, reportedAttempts: 0, unknownAttempts: 1 },
    },
  })
  assert.deepEqual(remoteLabel, {
    field: "label",
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    attempts: 3,
    outcomes: { success: 1, error: 1, timeout: 1 },
    tokens: {
      input: { reportedTotal: 17, reportedAttempts: 2, unknownAttempts: 1 },
      output: { reportedTotal: 4, reportedAttempts: 2, unknownAttempts: 1 },
      cacheRead: { reportedTotal: 6, reportedAttempts: 1, unknownAttempts: 2 },
      cacheWrite: { reportedTotal: 0, reportedAttempts: 1, unknownAttempts: 2 },
    },
  })
  assert.equal(remoteNarrative.field, "narrative")
  assert.equal(remoteNarrative.attempts, 1)
  assert.equal(remoteNarrative.tokens.output.reportedTotal, 34)
})

test("when an attempt contains invalid identifiers or counters and extra fields, stores only safe usage data", async (context) => {
  // Arrange
  const dataRoot = await temporaryDataRoot(context)
  const usageDatabasePath = path.join(dataRoot, "activity-usage.sqlite")
  const attempt = {
    ...remoteLabelAttempt,
    provider: "/example/synthetic-private-path",
    model: "sk-synthetic-secret",
    sourcePath: "/example/synthetic-source-path",
    prompt: "synthetic prompt text",
    reply: "synthetic reply text",
    usage: {
      input: -1,
      output: 1.5,
      cacheRead: Number.NaN,
      cacheWrite: Number.MAX_SAFE_INTEGER + 1,
      payload: "synthetic tool payload",
    },
  }

  // Act
  recordActivityAttempt(dataRoot, attempt)
  const [group] = readActivityUsage(dataRoot).groups

  // Assert
  assert.equal(group.provider, "unknown")
  assert.equal(group.model, "unknown")
  for (const token of Object.values(group.tokens)) {
    assert.deepEqual(token, { reportedTotal: null, reportedAttempts: 0, unknownAttempts: 1 })
  }
  const contents = await readFile(usageDatabasePath)
  for (const rejectedValue of [
    attempt.provider,
    attempt.model,
    attempt.sourcePath,
    attempt.prompt,
    attempt.reply,
    attempt.usage.payload,
  ]) {
    assert.equal(contents.includes(rejectedValue), false, `unexpected persisted value: ${rejectedValue}`)
  }
  assert.equal((await stat(usageDatabasePath)).mode & 0o777, 0o600)
})

test("when the usage path links to the evidence ledger, refuses the write without throwing or changing the ledger", async (context) => {
  // Arrange
  const dataRoot = await temporaryDataRoot(context)
  const ledgerPath = path.join(dataRoot, "time-log.sqlite")
  const usageDatabasePath = path.join(dataRoot, "activity-usage.sqlite")
  await writeFile(ledgerPath, "synthetic evidence ledger", { mode: 0o600 })
  await symlink(ledgerPath, usageDatabasePath)

  // Act
  const recorded = recordActivityAttempt(dataRoot, remoteLabelAttempt)

  // Assert
  assert.equal(recorded, false)
  assert.throws(() => readActivityUsage(dataRoot), /regular.*SQLite file/)
  assert.equal(await readFile(ledgerPath, "utf8"), "synthetic evidence ledger")
})

test("when the usage database is unreadable, reports an error rather than an empty tally", async (context) => {
  // Arrange
  const dataRoot = await temporaryDataRoot(context)
  const usageDatabasePath = path.join(dataRoot, "activity-usage.sqlite")
  await writeFile(usageDatabasePath, "not an SQLite database", { mode: 0o600 })

  // Act
  const readReport = () => readActivityUsage(dataRoot)

  // Assert
  assert.throws(readReport, /file is not a database/)
})

test("when processes create and update the store concurrently, retains every billed attempt", async (context) => {
  // Arrange
  const dataRoot = await temporaryDataRoot(context)
  const usageModule = new URL("../src/activity-usage/usage.ts", import.meta.url).href
  const childScript = `
    import { recordActivityAttempt } from ${JSON.stringify(usageModule)};
    const [dataRoot, input] = process.argv.slice(1);
    for (let attempt = 0; attempt < 12; attempt++) {
      const recorded = recordActivityAttempt(dataRoot, {
        field: "label", provider: "ollama", model: "qwen3:1.7b", outcome: "error",
        usage: { input: Number(input) },
      });
      if (!recorded) throw new Error("could not record attempt " + attempt);
    }
  `
  const command = ["--import", "tsx", "--input-type=module", "-e", childScript, dataRoot]

  // Act
  await Promise.all([
    execFile(process.execPath, [...command, "2"]),
    execFile(process.execPath, [...command, "7"]),
  ])
  const report = readActivityUsage(dataRoot)

  // Assert
  assert.equal(report.totalAttempts, 24)
  assert.equal(report.groups[0].outcomes.error, 24)
  assert.deepEqual(report.groups[0].tokens.input, {
    reportedTotal: 108,
    reportedAttempts: 24,
    unknownAttempts: 0,
  })
})
