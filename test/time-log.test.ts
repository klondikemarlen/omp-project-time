import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fileSystem, {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import type { LockOptions } from "proper-lockfile";

import { TimeLogLedger } from "../src/time-log/infrastructure/ledger.js";
import type {
  AutomaticTimeLogInput,
  TimeLogEntry,
} from "../src/time-log/domain/model.js";
import { parseTimeLogEntry } from "../src/time-log/domain/parse-entry.js";
import { createAutomaticTimeLogEntry } from "../src/time-log/domain/create-automatic-entry.js";
import { recordAutomaticTimeLogEntry } from "../src/time-log/domain/record-automatic-entry.js";
import { AutomaticTimeLogRecorder } from "../src/time-log/recorder.js";
import { lock } from "../src/vendor/proper-lockfile.js";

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

test("rejects legacy entries without a source kind", () => {
  assert.equal(
    parseTimeLogEntry({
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
    }),
    undefined,
  );
});

test("migrates automatic evidence while retaining the legacy JSON backup", async () => {
  await withLedger(async (ledger, _databasePath, legacyJsonPath) => {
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

    assertEntries(await ledger.entries(), [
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

test("does not partially import invalid legacy JSON", async () => {
  await withLedger(async (ledger, _databasePath, legacyJsonPath) => {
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

    await assert.rejects(ledger.entries(), /Time log state is invalid/);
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

test("rejects entries with removed attribution", () => {
  assert.equal(
    parseTimeLogEntry({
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
    }),
    undefined,
  );
});

test("rejects malformed remote identities in persisted entries", () => {
  for (const repositoryIdentity of [
    "https://github.com/acme/project-a.git",
    "github.com/acme/project-a?token=secret",
    "github.com/acme/project-a%3Ftoken=secret",
    "github.com/../secret",
    ".github.com/acme/project-a",
  ]) {
    assert.equal(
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
      undefined,
    );
  }
});

test("reads legacy entries, typed activity narratives, and work items", () => {
  const entry = {
    id: "entry",
    sourceKind: "human_active" as const,
    project: "Project A",
    repositoryId: "repository-a",
    startAtMs: start,
    endAtMs: start + minute,
    createdAtMs: start,
  };

  const unassignedEntry = { ...entry, workItemAttribution: "unassigned" };
  assert.deepEqual(parseTimeLogEntry(entry), unassignedEntry);
  assert.deepEqual(
    parseTimeLogEntry({
      ...entry,
      narrative: {
        text: "Review PR #84, Capture activity narratives for downstream worklogs: verify typed persistence, legacy-log compatibility, and interval-duration access.",
        source: "generated",
      },
    }),
    {
      ...unassignedEntry,
      narrative: {
        text: "Review PR #84, Capture activity narratives for downstream worklogs: verify typed persistence, legacy-log compatibility, and interval-duration access.",
        source: "generated",
      },
    },
  );
  assert.deepEqual(
    parseTimeLogEntry({
      ...entry,
      narrative: {
        text: "Prepared release notes for the activity report.",
        source: "user_provided",
      },
    }),
    {
      ...unassignedEntry,
      narrative: {
        text: "Prepared release notes for the activity report.",
        source: "user_provided",
      },
    },
  );
  const workItem = {
    kind: "issue" as const,
    number: 99,
    repository: "github.com/acme/project-time",
    source: "user_provided" as const,
  };
  assert.deepEqual(parseTimeLogEntry({ ...entry, workItem }), {
    ...entry,
    workItem,
    workItemAttribution: "legacy_unknown",
  });
  assert.equal(
    parseTimeLogEntry({
      ...entry,
      narrative: { text: " ", source: "user_provided" },
    }),
    undefined,
  );
});

test("limits automatic human intervals to the settled attention duration", () => {
  const entry = createAutomaticTimeLogEntry({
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
  });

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

test("starts an activity-labelled human interval at its label change", () => {
  const entry = createAutomaticTimeLogEntry({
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
  });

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

test("keeps an unlabelled, labelled, then cleared activity separate", () => {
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

  for (const input of inputs) {
    assert.ok(input);
    recordAutomaticTimeLogEntry(entries, input, start);
  }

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

test("segments human evidence when work-item provenance changes", () => {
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

test("extends automatic entries by source key in the domain", () => {
  const entries: TimeLogEntry[] = [];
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

test("suppresses automatic intervals deterministically by source key", async () => {
  await withLedger(async (ledger) => {
    const first = await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      sourceKey: "activity-2026-01-01T00:00:00Z",
      startAtMs: start,
      endAtMs: start + minute,
    });
    const replay = await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey: "activity-2026-01-01T00:00:00Z",
      startAtMs: start,
      endAtMs: start + minute,
    });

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

test("keeps overlapping automatic intervals from separate repositories", async () => {
  await withLedger(async (ledger, databasePath) => {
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

    assertEntries(entries, expected);
    await assert.rejects(readFile(`${databasePath}.summary.json`, "utf8"));
  });
});

test("rejects incomplete automatic identities and non-positive intervals", async () => {
  await withLedger(async (ledger) => {
    for (const input of [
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
    ] as const) {
      await assert.rejects(() => ledger.recordAutomatic(input));
    }

    assertEntries(await ledger.entries(), []);
  });
});

test("persists activity narratives with their agent evidence intervals", async () => {
  await withLedger(async (ledger) => {
    await ledger.recordAutomatic({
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
    });

    const persisted = (await ledger.entries())[0];
    assert.equal(persisted?.activity, "Code Review");
    assert.deepEqual(persisted?.narrative, {
      text: "Review PR #84: verify detailed worklog narratives remain attached to their source intervals.",
      source: "generated",
    });
    assert.equal(persisted?.endAtMs - (persisted?.startAtMs ?? 0), minute);
  });
});

test("persists prompt narratives through the recorder", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "time-log-recorder-test-"),
  );
  const databasePath = path.join(directory, "ledger.sqlite");
  const narrative = {
    text: "Review PR #84: capture detailed activity narratives and verify downstream interval-duration access.",
    source: "generated" as const,
  };
  const workItem = {
    kind: "pull_request" as const,
    number: 84,
    repository: "github.com/acme/project-time",
    source: "user_provided" as const,
  };

  try {
    await execFileAsync("git", ["init", "--quiet", directory]);
    await execFileAsync("git", [
      "-C",
      directory,
      "remote",
      "add",
      "origin",
      "git@github.com:acme/project-time.git",
    ]);

    const recorder = new AutomaticTimeLogRecorder(databasePath);
    recorder.recordPromptStart(
      "session",
      directory,
      start,
      "Code Review",
      narrative,
      workItem,
    );
    recorder.recordAgentStart("session", start);
    const nextWorkItem = {
      kind: "issue" as const,
      number: 99,
      repository: "github.com/acme/project-time",
      source: "user_provided" as const,
    };
    recorder.recordActivityChange(
      "session",
      start + minute,
      "Code Review",
      narrative,
      () => {},
      nextWorkItem,
    );
    recorder.recordSettlement(
      {
        cwd: directory,
        nowMs: start + 2 * minute,
        sessionId: "session",
        stateBeforeSettlement: {
          promptCount: 1,
          activeMilliseconds: 0,
          activeStartAtMs: start,
          activeUntilMs: start + 5 * minute,
          activity: "Code Review",
          narrative,
          activityStartedAtMs: start,
          workItem: nextWorkItem,
        },
        settledState: {
          promptCount: 1,
          activeMilliseconds: minute,
          activeStartAtMs: start,
          activeUntilMs: start + 5 * minute,
          lastSettledAtMs: start + 2 * minute,
          activity: "Code Review",
          narrative,
          activityStartedAtMs: start + minute,
          workItem: nextWorkItem,
        },
      },
      () => {},
    );
    recorder.recordAgentTurnEnd("session", start + 2 * minute, () => {});
    await recorder.flush("session", () => {});

    const entries = await recorder.entries();
    assert.deepEqual(
      entries.map((entry) => entry.sourceKind),
      ["agent_turn_elapsed", "human_active", "agent_turn_elapsed"],
    );
    assert.deepEqual(
      entries.map((entry) => entry.workItem),
      [workItem, nextWorkItem, nextWorkItem],
    );
    assert.deepEqual(
      entries.map((entry) => entry.narrative),
      [narrative, narrative, narrative],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persists automatic intervals and their deduplication keys", async () => {
  await withLedger(async (ledger, databasePath, legacyJsonPath) => {
    const entry = await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey: "persisted-activity",
      startAtMs: start + minute,
      endAtMs: start + 3 * minute,
    });
    const reopenedLedger = new TimeLogLedger(databasePath, legacyJsonPath);
    const replay = await reopenedLedger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey: "persisted-activity",
      startAtMs: start + minute,
      endAtMs: start + 3 * minute,
    });

    assert.equal(replay.id, entry.id);

    await reopenedLedger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      repositoryIdentity: "github.com/acme/alpha",
      sourceKey: "subsequent-activity",
      startAtMs: start + 4 * minute,
      endAtMs: start + 5 * minute,
    });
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

test("writes automatic databases with owner-only permissions", async () => {
  await withLedger(async (ledger, databasePath) => {
    await ledger.recordAutomatic({
      sourceKind: "human_active",
      project: "github.com/acme/alpha",
      repositoryId: "repo-alpha",
      sourceKey: "permission-check",
      startAtMs: start,
      endAtMs: start + minute,
    });

    assert.equal((await stat(databasePath)).mode & 0o777, 0o600);
  });
});

test("waits for another OMP window to release the time log lock", async () => {
  await withLedger(async (ledger, databasePath) => {
    const release = await lock(databasePath, { realpath: false });
    const releaseAfterContention = new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve();
        void release();
      }, 750);
    });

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

    assertEntries(await ledger.entries(), [
      {
        sourceKind: "human_active",
        project: "github.com/acme/alpha",
        repositoryId: "repo-alpha",
        startAtMs: start,
        endAtMs: start + minute,
      },
    ]);
  });
});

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

test("rejects a lost database lock before writing and preserves the successor lock", async (t) => {
  await withLedger(async (ledger, databasePath, legacyJsonPath) => {
    // Arrange
    await writeFile(legacyJsonPath, JSON.stringify({ entries: [] }));
    const successorLockPath = `${databasePath}.lock`;
    // Stand in for the next owner's lock without touching a real lock.
    await mkdir(successorLockPath);
    const staleLockError = Object.assign(
      new Error("Unable to update lock within the stale threshold"),
      { code: "ECOMPROMISED" },
    );
    let reportDatabaseLockLoss: LockOptions["onCompromised"];
    const acquireLockMock = mockLockAcquisition(
      t,
      (filePath, options, acquired) => {
        if (filePath === databasePath) {
          reportDatabaseLockLoss = options.onCompromised;
          acquired(null, releaseCompromisedLock);
          return;
        }

        const onDatabaseLockCompromised = reportDatabaseLockLoss;
        assert.ok(onDatabaseLockCompromised);
        assert.doesNotThrow(() => onDatabaseLockCompromised(staleLockError));
        acquired(null, releaseHealthyLock);
      },
    );
    const input: AutomaticTimeLogInput = {
      sourceKind: "human_active",
      project: "Project A",
      repositoryId: "repository-a",
      sourceKey: "stale-database-lock",
      startAtMs: start,
      endAtMs: start + minute,
    };

    // Act and assert
    await assert.rejects(ledger.recordAutomatic(input), {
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
});

test("rejects a missing legacy lock during migration without importing or recording", async (t) => {
  await withLedger(async (ledger, databasePath, legacyJsonPath) => {
    // Arrange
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
    const acquireLockMock = mockLockAcquisition(
      t,
      (filePath, options, acquired) => {
        if (filePath === legacyJsonPath) {
          reportLegacyLockLoss = options.onCompromised;
          acquired(null, releaseCompromisedLock);
          return;
        }

        acquired(null, releaseHealthyLock);
      },
    );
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

    // Act and assert
    try {
      await assert.rejects(ledger.recordAutomatic(input), {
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
});
