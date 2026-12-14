import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { TimeLogLedger } from "../src/time-log/infrastructure/ledger.js";
import type { TimeLogEntry } from "../src/time-log/domain/model.js";
import { parseTimeLogEntry } from "../src/time-log/domain/parse-entry.js";
import { createAutomaticTimeLogEntry } from "../src/time-log/domain/create-automatic-entry.js";
import { recordAutomaticTimeLogEntry } from "../src/time-log/domain/record-automatic-entry.js";
import { lock } from "../src/vendor/proper-lockfile.js";

import { SessionStateCoordinator } from "../src/extension/application/session-state-coordinator.js";
import {
  AutomaticTimeLogRecorder,
  type TimeLogAttribution,
} from "../src/time-log/recorder.js";

const minute = 60_000;
const start = Date.UTC(2026, 0, 1);

const execFileAsync = promisify(execFile);

type ExpectedEntry = {
  sourceKind: "human_active" | "agent_turn_elapsed";
  endAtMs: number;
  project: string;
  repositoryId: string;
  repositoryIdentity?: string;
  startAtMs: number;
};

async function withLedger(
  check: (
    ledger: TimeLogLedger,
    databasePath: string,
    legacyJsonPath: string,
  ) => void | Promise<void>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "time-log-test-"));
  const databasePath = path.join(directory, "ledger.sqlite");
  const legacyJsonPath = path.join(directory, "time-log.json");

  try {
    await check(
      new TimeLogLedger(databasePath, legacyJsonPath),
      databasePath,
      legacyJsonPath,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("when managed evidence files are absent, reports zero storage bytes", async () => {
  await withLedger(async (ledger) => {
    // Arrange

    // Act
    const storageBytes = await ledger.storageBytes();

    // Assert
    assert.equal(storageBytes, 0);
  });
});

test(
  "when managed evidence files are present, reports their complete storage footprint",
  async () => {
    await withLedger(async (ledger, databasePath, legacyJsonPath) => {
      // Arrange
      await writeFile(databasePath, "database");
      await writeFile(`${databasePath}-wal`, "wal");
      await writeFile(`${databasePath}-shm`, "shared-memory");
      await writeFile(`${databasePath}-journal`, "journal");
      await writeFile(legacyJsonPath, "legacy");

      // Act
      const storageBytes = await ledger.storageBytes();

      // Assert
      assert.equal(storageBytes, 37);
    });
  },
);

function assertEntries(
  entries: readonly TimeLogEntry[],
  expected: readonly ExpectedEntry[],
) {
  for (const entry of entries) {
    assert.notEqual(entry.id, "");
    assert.ok(Number.isFinite(entry.createdAtMs));
  }

  assert.deepEqual(
    entries.map(
      ({
        id: _id,
        createdAtMs: _createdAtMs,
        workItemAttribution: _workItemAttribution,
        ...entry
      }) => entry,
    ),
    expected,
  );
}

test("when a legacy entry lacks a source kind, rejects the entry", () => {
  // Arrange
  const legacyEntry = {
    id: "legacy-entry",
    project: "Project A",
    repositoryId: "repository-a",
    startAtMs: start,
    endAtMs: start + minute,
    createdAtMs: start,
    timesheet: {
      projectId: "project-a",
      projectName: "Project A",
      categoryId: "development",
      categoryLabel: "Development",
    },
  };

  // Act
  const entry = parseTimeLogEntry(legacyEntry);

  // Assert
  assert.equal(entry, undefined);
});

test("when a legacy JSON backup exists, migrates automatic evidence while retaining the backup", async () => {
  await withLedger(async (ledger, _databasePath, legacyJsonPath) => {
    // Arrange
    const humanEntry = {
      id: "human-entry",
      sourceKind: "human_active" as const,
      project: "Project A",
      repositoryId: "repository-a",
      startAtMs: start,
      endAtMs: start + minute,
      createdAtMs: start,
    };
    const legacyContent = JSON.stringify({
      entries: [
        humanEntry,
        {
          id: "manual-entry",
          sourceKind: "manual_tracked",
          project: "Project A",
          repositoryId: "repository-a",
          startAtMs: start,
          endAtMs: start + minute,
          createdAtMs: start,
          timeZone: "America/New_York",
        },
      ],
      activeManualTimer: {},
    });
    await writeFile(legacyJsonPath, legacyContent);

    // Act
    const migratedEntries = await ledger.entries();

    // Assert
    assertEntries(migratedEntries, [
      {
        sourceKind: "human_active",
        project: "Project A",
        repositoryId: "repository-a",
        startAtMs: start,
        endAtMs: start + minute,
      },
    ]);
    await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "Project B",
      repositoryId: "repository-b",
      sourceKey: "session-b",
      startAtMs: start,
      endAtMs: start + minute,
    });

    assert.equal(await readFile(legacyJsonPath, "utf8"), legacyContent);
  });
});

test("when a legacy entry is invalid, does not partially import invalid legacy JSON", async () => {
  await withLedger(async (ledger, _databasePath, legacyJsonPath) => {
    // Arrange
    const humanEntry = {
      id: "human-entry",
      sourceKind: "human_active",
      project: "Project A",
      repositoryId: "repository-a",
      startAtMs: start,
      endAtMs: start + minute,
      createdAtMs: start,
    };
    await writeFile(
      legacyJsonPath,
      JSON.stringify({ entries: [humanEntry, { id: "invalid-entry" }] }),
    );

    // Act
    const migration = ledger.entries();

    // Assert
    await assert.rejects(migration, /Time log state is invalid/);
    await writeFile(legacyJsonPath, JSON.stringify({ entries: [humanEntry] }));

    assertEntries(await ledger.entries(), [
      {
        sourceKind: "human_active",
        project: "Project A",
        repositoryId: "repository-a",
        startAtMs: start,
        endAtMs: start + minute,
      },
    ]);
  });
});

test("when an entry uses removed attribution, rejects the entry", () => {
  // Arrange
  const legacyEntry = {
    id: "v5-entry",
    sourceKind: "human_active",
    project: "Project A",
    repositoryId: "repository-a",
    startAtMs: start,
    endAtMs: start + minute,
    createdAtMs: start,
    attribution: {
      projectId: "project-a",
      projectName: "Project A",
      categoryId: "development",
      categoryLabel: "Development",
    },
  };

  // Act
  const entry = parseTimeLogEntry(legacyEntry);

  // Assert
  assert.equal(entry, undefined);
});

test("when a persisted entry has a malformed remote identity, rejects the entry", () => {
  // Arrange
  const repositoryIdentities = [
    "https://github.com/acme/project-a.git",
    "github.com/acme/project-a?token=secret",
    "github.com/acme/project-a%3Ftoken=secret",
    "github.com/../secret",
    ".github.com/acme/project-a",
  ];

  // Act
  const entries = repositoryIdentities.map((repositoryIdentity) =>
    parseTimeLogEntry({
      id: "raw-remote",
      sourceKind: "human_active",
      project: "Project A",
      repositoryId: "repository-a",
      repositoryIdentity,
      startAtMs: start,
      endAtMs: start + minute,
      createdAtMs: start,
    }),
  );

  // Assert
  for (const entry of entries) {
    assert.equal(entry, undefined);
  }
});

test("when entries include legacy evidence, narratives, or work items, reads valid fields and rejects a blank narrative", () => {
  // Arrange
  const entry = {
    id: "entry",
    sourceKind: "human_active" as const,
    project: "Project A",
    repositoryId: "repository-a",
    startAtMs: start,
    endAtMs: start + minute,
    createdAtMs: start,
  };

  const generatedNarrative = {
    text: "Review PR #84, Capture activity narratives for downstream worklogs: verify typed persistence, legacy-log compatibility, and interval-duration access.",
    source: "generated",
  };
  const providedNarrative = {
    text: "Prepared release notes for the activity report.",
    source: "user_provided",
  };
  const workItem = {
    kind: "issue" as const,
    number: 99,
    repository: "github.com/acme/project-time",
    source: "user_provided" as const,
  };

  // Act
  const parsedLegacyEntry = parseTimeLogEntry(entry);
  const parsedGeneratedNarrativeEntry = parseTimeLogEntry({
    ...entry,
    narrative: generatedNarrative,
  });
  const parsedProvidedNarrativeEntry = parseTimeLogEntry({
    ...entry,
    narrative: providedNarrative,
  });
  const parsedWorkItemEntry = parseTimeLogEntry({ ...entry, workItem });
  const parsedBlankNarrativeEntry = parseTimeLogEntry({
    ...entry,
    narrative: { text: " ", source: "user_provided" },
  });

  // Assert
  const unassignedEntry = { ...entry, workItemAttribution: "unassigned" };
  assert.deepEqual(parsedLegacyEntry, unassignedEntry);
  assert.deepEqual(parsedGeneratedNarrativeEntry, {
    ...unassignedEntry,
    narrative: generatedNarrative,
  });
  assert.deepEqual(parsedProvidedNarrativeEntry, {
    ...unassignedEntry,
    narrative: providedNarrative,
  });
  assert.deepEqual(parsedWorkItemEntry, {
    ...entry,
    workItem,
    workItemAttribution: "legacy_unknown",
  });
  assert.equal(parsedBlankNarrativeEntry, undefined);
});

test("when attention has only partly settled, limits the automatic human interval to the settled duration", () => {
  // Arrange
  const options: Parameters<typeof createAutomaticTimeLogEntry>[0] = {
    nowMs: 6 * minute,
    repository: {
      project: "Project A",
      repositoryId: "repository-a",
      repositoryIdentity: "github.com/acme/project-a",
    },
    sessionId: "session-a",
    sourceStartedAtMs: 0,
    stateBeforeSettlement: {
      promptCount: 1,
      activeMilliseconds: 0,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
      lastPromptAtMs: 0,
    },
    settledState: {
      promptCount: 1,
      activeMilliseconds: minute,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
      lastSettledAtMs: 5 * minute,
      lastPromptAtMs: 0,
    },
  };

  // Act
  const entry = createAutomaticTimeLogEntry(options);

  // Assert
  assert.deepEqual(entry, {
    sourceKind: "human_active",
    project: "Project A",
    repositoryId: "repository-a",
    repositoryIdentity: "github.com/acme/project-a",
    sessionId: "session-a",
    workItemAttribution: "unassigned",
    sourceKey: "session-a:repository-a:0:0:unassigned:::",
    startAtMs: 4 * minute,
    endAtMs: 5 * minute,
  });
});

test("when an activity label changes, starts the automatic human interval at the label change", () => {
  // Arrange
  const options: Parameters<typeof createAutomaticTimeLogEntry>[0] = {
    nowMs: 4 * minute,
    repository: { project: "Project A", repositoryId: "repository-a" },
    sessionId: "session-a",
    sourceStartedAtMs: 0,
    activity: "Code Review",
    narrative: {
      text: "Review PR #84, Capture activity narratives for downstream worklogs: verify typed persistence, legacy-log compatibility, and interval-duration access.",
      source: "generated",
    },
    activityStartedAtMs: 2 * minute,
    stateBeforeSettlement: {
      promptCount: 1,
      activeMilliseconds: 0,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
    },
    settledState: {
      promptCount: 1,
      activeMilliseconds: 4 * minute,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
      lastSettledAtMs: 4 * minute,
    },
  };

  // Act
  const entry = createAutomaticTimeLogEntry(options);

  // Assert
  assert.deepEqual(entry, {
    sourceKind: "human_active",
    project: "Project A",
    repositoryId: "repository-a",
    sessionId: "session-a",
    activity: "Code Review",
    narrative: {
      text: "Review PR #84, Capture activity narratives for downstream worklogs: verify typed persistence, legacy-log compatibility, and interval-duration access.",
      source: "generated",
    },
    workItemAttribution: "unassigned",
    sourceKey: "session-a:repository-a:0:120000:unassigned:::",
    startAtMs: 2 * minute,
    endAtMs: 4 * minute,
  });
});

test("when an activity label is added and then cleared, keeps the three intervals separate", () => {
  // Arrange
  const createEntry = (
    activeMilliseconds: number,
    nowMs: number,
    activity: string | undefined,
    activityStartedAtMs: number,
  ) =>
    createAutomaticTimeLogEntry({
      nowMs,
      repository: { project: "Project A", repositoryId: "repository-a" },
      sessionId: "session-a",
      sourceStartedAtMs: 0,
      activity,
      activityStartedAtMs,
      stateBeforeSettlement: {
        promptCount: 1,
        activeMilliseconds,
        activeStartAtMs: 0,
        activeUntilMs: 5 * minute,
      },
      settledState: {
        promptCount: 1,
        activeMilliseconds: nowMs,
        activeStartAtMs: 0,
        activeUntilMs: 5 * minute,
        lastSettledAtMs: nowMs,
      },
    });
  const inputs = [
    createEntry(0, 2 * minute, undefined, 0),
    createEntry(2 * minute, 3 * minute, "Code Review", 2 * minute),
    createEntry(3 * minute, 4 * minute, undefined, 3 * minute),
  ];
  const entries: TimeLogEntry[] = [];

  // Act
  for (const input of inputs) {
    assert.ok(input);
    recordAutomaticTimeLogEntry(entries, input, start);
  }

  // Assert
  assert.deepEqual(
    entries.map(({ activity, startAtMs, endAtMs }) => ({
      ...(activity === undefined ? {} : { activity }),
      startAtMs,
      endAtMs,
    })),
    [
      { startAtMs: 0, endAtMs: 2 * minute },
      { activity: "Code Review", startAtMs: 2 * minute, endAtMs: 3 * minute },
      { startAtMs: 3 * minute, endAtMs: 4 * minute },
    ],
  );
});

test("when work-item provenance changes, segments human evidence", () => {
  // Arrange
  const workItem = {
    kind: "issue" as const,
    number: 117,
    source: "user_provided" as const,
  };
  const options = {
    repository: { project: "Project A", repositoryId: "repository-a" },
    sessionId: "session-a",
    sourceStartedAtMs: 0,
    activity: "Code Review",
    workItem,
  };
  const entries: TimeLogEntry[] = [];

  // Act
  const explicit = createAutomaticTimeLogEntry({
    ...options,
    nowMs: minute,
    workItemAttribution: "explicit_prompt",
    activityStartedAtMs: 0,
    stateBeforeSettlement: {
      promptCount: 1,
      activeMilliseconds: 0,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
    },
    settledState: {
      promptCount: 1,
      activeMilliseconds: minute,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
    },
  });
  const carriedForward = createAutomaticTimeLogEntry({
    ...options,
    nowMs: 2 * minute,
    workItemAttribution: "carried_forward",
    activityStartedAtMs: minute,
    stateBeforeSettlement: {
      promptCount: 2,
      activeMilliseconds: minute,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
    },
    settledState: {
      promptCount: 2,
      activeMilliseconds: 2 * minute,
      activeStartAtMs: 0,
      activeUntilMs: 5 * minute,
    },
  });
  assert.ok(explicit);
  assert.ok(carriedForward);
  recordAutomaticTimeLogEntry(entries, explicit, start);
  recordAutomaticTimeLogEntry(entries, carriedForward, start);

  // Assert
  assert.deepEqual(
    entries.map((entry) => ({
      startAtMs: entry.startAtMs,
      endAtMs: entry.endAtMs,
      workItemAttribution: entry.workItemAttribution,
    })),
    [
      {
        startAtMs: 0,
        endAtMs: minute,
        workItemAttribution: "explicit_prompt",
      },
      {
        startAtMs: minute,
        endAtMs: 2 * minute,
        workItemAttribution: "carried_forward",
      },
    ],
  );
});

test("when an automatic interval extends under the same source key, updates the existing domain entry", () => {
  // Arrange
  const entries: TimeLogEntry[] = [];

  // Act
  const first = recordAutomaticTimeLogEntry(
    entries,
    {
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      sourceKey: "activity-2026-01-01T00:00:00Z",
      startAtMs: start,
      endAtMs: start + minute,
    },
    start,
  );
  const extended = recordAutomaticTimeLogEntry(
    entries,
    {
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey: "activity-2026-01-01T00:00:00Z",
      startAtMs: start + 2 * minute,
      endAtMs: start + 3 * minute,
    },
    start + minute,
  );

  // Assert
  assert.equal(first.changed, true);
  assert.equal(extended.changed, true);
  assert.equal(extended.entry.id, first.entry.id);
  assertEntries(entries, [
    {
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      startAtMs: start,
      endAtMs: start + 3 * minute,
    },
  ]);
});

test("when an automatic interval repeats its source key, suppresses the duplicate and keeps repository identity", async () => {
  await withLedger(async (ledger) => {
    // Arrange
    const sourceKey = "activity-2026-01-01T00:00:00Z";

    // Act
    const first = await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      sourceKey,
      startAtMs: start,
      endAtMs: start + minute,
    });
    const replay = await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey,
      startAtMs: start,
      endAtMs: start + minute,
    });

    // Assert
    assert.equal(replay.id, first.id);
    assertEntries(await ledger.entries(), [
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        repositoryIdentity: "github.com/acme/alpha",
        startAtMs: start,
        endAtMs: start + minute,
      },
    ]);
  });
});

test("when automatic intervals overlap across repositories, persists both without a summary file", async () => {
  await withLedger(async (ledger, databasePath) => {
    // Arrange
    const summaryPath = `${databasePath}.summary.json`;

    // Act
    await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      sourceKey: "alpha-activity",
      startAtMs: start,
      endAtMs: start + 5 * minute,
    });
    await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/beta",
      repositoryId: "repo-beta",
      sourceKey: "beta-activity",
      startAtMs: start + 2 * minute,
      endAtMs: start + 7 * minute,
    });

    const entries = await ledger.entries();
    const expected: ExpectedEntry[] = [
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        startAtMs: start,
        endAtMs: start + 5 * minute,
      },
      {
        sourceKind: "human_active",
        project: "github.com/acme/beta",
        repositoryId: "repo-beta",
        startAtMs: start + 2 * minute,
        endAtMs: start + 7 * minute,
      },
    ];

    // Assert
    assertEntries(entries, expected);
    await assert.rejects(readFile(summaryPath, "utf8"));
  });
});

test("when automatic evidence has an incomplete identity, invalid metadata, or a non-positive interval, rejects it", async () => {
  await withLedger(async (ledger) => {
    // Arrange
    const inputs = [
      {
        sourceKind: "human_active",
        project: " ",
        repositoryId: "repo-alpha",
        sourceKey: "activity",
        startAtMs: start,
        endAtMs: start + minute,
      },
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        sourceKey: " ",
        startAtMs: start,
        endAtMs: start + minute,
      },
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        sourceKey: "empty-interval",
        startAtMs: start,
        endAtMs: start,
      },
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        sourceKey: "reversed-interval",
        startAtMs: start + minute,
        endAtMs: start,
      },
      {
        sourceKind: "agent_turn_elapsed",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        sourceKey: "invalid-activity",
        activity: "Review #84",
        startAtMs: start,
        endAtMs: start + minute,
      },
      {
        sourceKind: "agent_turn_elapsed",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        repositoryIdentity: "GitHub.com/acme/alpha",
        sourceKey: "invalid-repository-identity",
        startAtMs: start,
        endAtMs: start + minute,
      },
    ] as const;

    // Act
    for (const input of inputs) {
      const recording = ledger.recordAutomatic(input);

      // Assert
      await assert.rejects(recording);
    }

    assertEntries(await ledger.entries(), []);
  });
});

test("when agent evidence carries an activity narrative, persists it with the interval", async () => {
  await withLedger(async (ledger) => {
    // Arrange
    const input: Parameters<typeof ledger.recordAutomatic>[0] = {
      sourceKind: "agent_turn_elapsed",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      sourceKey: "agent-activity",
      activity: "Code Review",
      narrative: {
        text: "Review PR #84: verify detailed worklog narratives remain attached to their source intervals.",
        source: "generated",
      },
      startAtMs: start,
      endAtMs: start + minute,
    };

    // Act
    await ledger.recordAutomatic(input);

    const persisted = (await ledger.entries())[0];

    // Assert
    assert.equal(persisted?.activity, "Code Review");
    assert.deepEqual(persisted?.narrative, {
      text: "Review PR #84: verify detailed worklog narratives remain attached to their source intervals.",
      source: "generated",
    });
    assert.equal(persisted?.endAtMs - (persisted?.startAtMs ?? 0), minute);
  });
});

async function withRecorder(
  check: (recorder: AutomaticTimeLogRecorder, cwd: string) => Promise<void>,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "time-log-recorder-test-"));
  try {
    await execFileAsync("git", ["init", "--quiet", cwd]);
    await execFileAsync("git", [
      "-C",
      cwd,
      "remote",
      "add",
      "origin",
      "git@github.com:acme/project-time.git",
    ]);

    const recorder = new AutomaticTimeLogRecorder(path.join(cwd, "ledger.sqlite"));
    await check(recorder, cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function notifyTimeLogError(message: string): never {
  assert.fail(message);
}

test("when human submissions and agent deliveries diverge, records both timelines without crossing attribution", async () => {
  await withRecorder(async (recorder, cwd) => {
    // Arrange
    const coordinator = new SessionStateCoordinator(recorder, () => {});
    const update = {
      config: {
        activeWindowMinutes: 5,
        refreshIntervalSeconds: 15,
        label: "dev",
      },
      cwd,
      entries: [],
      nowMs: start,
      sessionId: "session",
      notifyTimeLogError,
    };
    const reviewNarrative = {
      text: "Review PR #84",
      source: "generated" as const,
    };
    const initialWorkItem = {
      kind: "pull_request" as const,
      number: 84,
      source: "user_provided" as const,
    };
    await coordinator.setActivity(
      update,
      "Code Review",
      reviewNarrative,
      initialWorkItem,
      "explicit_prompt",
    );
    await coordinator.recordPrompt(update);
    recorder.recordAgentStart("session", cwd, start);
    recorder.recordAgentActivity(
      "session",
      cwd,
      start,
      {
        activity: "Code Review",
        narrative: reviewNarrative,
        workItem: initialWorkItem,
        workItemAttribution: "explicit_prompt",
      },
      notifyTimeLogError,
    );

    // Act
    const submission = {
      ...update,
      nowMs: start + minute,
    };
    await coordinator.setActivity(
      submission,
      "Issue",
      undefined,
      {
        kind: "issue",
        number: 99,
        source: "user_provided",
      },
      "explicit_prompt",
    );
    await coordinator.recordPrompt(submission);

    recorder.recordAgentActivity(
      "session",
      cwd,
      start + 2 * minute,
      {
        activity: "Issue",
        workItem: {
          kind: "issue",
          number: 101,
          source: "user_provided",
        },
        workItemAttribution: "explicit_prompt",
      },
      notifyTimeLogError,
    );
    await coordinator.settle({
      ...update,
      nowMs: start + 3 * minute,
    });
    recorder.recordAgentTurnEnd("session", start + 3 * minute, notifyTimeLogError);
    await coordinator.flush("session", notifyTimeLogError);

    // Assert
    const entries = await recorder.entries();
    assert.deepEqual(
      entries.map(({ sourceKind, workItem, narrative, startAtMs, endAtMs }) => [
        sourceKind,
        workItem?.kind === "jira" ? workItem.key : workItem?.number,
        narrative?.text,
        startAtMs,
        endAtMs,
      ]),
      [
        ["human_active", 84, "Review PR #84", start, start + minute],
        ["agent_turn_elapsed", 84, "Review PR #84", start, start + 2 * minute],
        ["human_active", 99, undefined, start + minute, start + 3 * minute],
        ["agent_turn_elapsed", 101, undefined, start + 2 * minute, start + 3 * minute],
      ],
    );
  });
});

test("when agent work has no human observation, splits elapsed evidence at an observed Git transition", async () => {
  await withRecorder(async (recorder, cwd) => {
    // Arrange
    const first: TimeLogAttribution = {
      gitContext: {
        head: {
          kind: "branch",
          name: "main",
          source: "active_branch",
        },
        worktree: {
          id: "1".repeat(64),
          source: "local_git",
        },
      },
    };
    const next: TimeLogAttribution = {
      gitContext: {
        head: {
          kind: "branch",
          name: "release",
          source: "active_branch",
        },
        worktree: {
          id: "1".repeat(64),
          source: "local_git",
        },
      },
    };

    // Act
    recorder.recordAgentStart("session", cwd, start);
    recorder.recordAgentActivity("session", cwd, start, first, notifyTimeLogError);
    recorder.recordAgentActivity("session", cwd, start + minute, next, notifyTimeLogError);
    recorder.recordAgentActivity("session", cwd, start + 2 * minute, next, notifyTimeLogError);
    recorder.recordAgentTurnEnd("session", start + 3 * minute, notifyTimeLogError);
    await recorder.flush("session", notifyTimeLogError);

    // Assert
    const entries = await recorder.entries();
    assert.deepEqual(
      entries.map(({ sourceKind, project, gitContext, startAtMs, endAtMs }) => [
        sourceKind,
        project,
        gitContext?.head.kind === "branch" ? gitContext.head.name : undefined,
        startAtMs,
        endAtMs,
      ]),
      [
        ["agent_turn_elapsed", "project-time", "main", start, start + minute],
        ["agent_turn_elapsed", "project-time", "release", start + minute, start + 3 * minute],
      ],
    );
  });
});

test("when a fresh agent run supersedes an unfinished one, retains only segments with observed ends", async () => {
  await withRecorder(async (recorder, cwd) => {
    // Arrange
    recorder.recordAgentStart("session", cwd, start);
    recorder.recordAgentActivity(
      "session",
      cwd,
      start + minute,
      {
        activity: "Follow-up",
      },
      notifyTimeLogError,
    );

    // Act
    recorder.recordAgentStart("session", cwd, start + 3 * minute);
    recorder.recordAgentTurnEnd("session", start + 4 * minute, notifyTimeLogError);
    await recorder.flush("session", notifyTimeLogError);

    // Assert
    const entries = await recorder.entries();
    assert.deepEqual(
      entries.map(({ sourceKind, startAtMs, endAtMs }) => [sourceKind, startAtMs, endAtMs]),
      [
        ["agent_turn_elapsed", start, start + minute],
        ["agent_turn_elapsed", start + 3 * minute, start + 4 * minute],
      ],
    );
  });
});

test("when a later agent start continues the announced run, keeps the original open bound", async () => {
  await withRecorder(async (recorder, cwd) => {
    // Arrange
    recorder.recordAgentStart("session", cwd, start);

    // Act
    recorder.recordAgentStart("session", cwd, start + minute, {
      continuation: true,
    });
    recorder.recordAgentTurnEnd("session", start + 2 * minute, notifyTimeLogError);
    await recorder.flush("session", notifyTimeLogError);

    // Assert
    const entries = await recorder.entries();
    assert.deepEqual(
      entries.map(({ sourceKind, startAtMs, endAtMs }) => [sourceKind, startAtMs, endAtMs]),
      [["agent_turn_elapsed", start, start + 2 * minute]],
    );
  });
});

test("when a ledger is reopened, preserves automatic intervals and their deduplication keys", async () => {
  await withLedger(async (ledger, databasePath, legacyJsonPath) => {
    // Arrange
    const sourceKey = "persisted-activity";

    // Act
    const entry = await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey,
      startAtMs: start + minute,
      endAtMs: start + 3 * minute,
    });
    const reopenedLedger = new TimeLogLedger(databasePath, legacyJsonPath);
    const replay = await reopenedLedger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey,
      startAtMs: start + minute,
      endAtMs: start + 3 * minute,
    });

    await reopenedLedger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey: "subsequent-activity",
      startAtMs: start + 4 * minute,
      endAtMs: start + 5 * minute,
    });

    // Assert
    assert.equal(replay.id, entry.id);
    assert.equal(
      (await readFile(databasePath)).subarray(0, 16).toString(),
      "SQLite format 3\u0000",
    );
    assertEntries(await reopenedLedger.entries(), [
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        repositoryIdentity: "github.com/acme/alpha",
        startAtMs: start + minute,
        endAtMs: start + 3 * minute,
      },
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        repositoryIdentity: "github.com/acme/alpha",
        startAtMs: start + 4 * minute,
        endAtMs: start + 5 * minute,
      },
    ]);
  });
});

test("when the ledger creates an automatic database, uses owner-only permissions", async () => {
  await withLedger(async (ledger, databasePath) => {
    // Arrange
    const input: Parameters<typeof ledger.recordAutomatic>[0] = {
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      sourceKey: "permission-check",
      startAtMs: start,
      endAtMs: start + minute,
    };

    // Act
    await ledger.recordAutomatic(input);

    // Assert
    assert.equal((await stat(databasePath)).mode & 0o777, 0o600);
  });
});

test("when another OMP window holds the time log lock, waits for it to release before recording", async () => {
  await withLedger(async (ledger, databasePath) => {
    // Arrange
    const release = await lock(databasePath, { realpath: false });
    const releaseAfterContention = new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve();
        void release();
      }, 750);
    });

    // Act
    try {
      await ledger.recordAutomatic({
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        sourceKey: "contended-lock",
        startAtMs: start,
        endAtMs: start + minute,
      });
    } finally {
      await releaseAfterContention;
    }

    // Assert
    const entries = await ledger.entries();
    assert.deepEqual(
      entries.map(
        ({ id, createdAtMs, workItemAttribution: _workItemAttribution, ...entry }) => ({
          ...entry,
          hasId: id !== "",
          hasFiniteCreatedAtMs: Number.isFinite(createdAtMs),
        }),
      ),
      [
        {
          sourceKind: "human_active",
          project: "github.com/acme/alpha",
          repositoryId: "repo-alpha",
          startAtMs: start,
          endAtMs: start + minute,
          hasId: true,
          hasFiniteCreatedAtMs: true,
        },
      ],
    );
  });
});
