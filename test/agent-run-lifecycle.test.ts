import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { parseProjectTimeConfig } from "@/config/project-time-config.js";
import type {
  ExtensionApi,
  ExtensionContext,
  ExtensionOptions,
  InputEvent,
} from "@/extension/types.js";
import { TimeLogLedger } from "@/time-log/infrastructure/ledger.js";

import { ProjectTimeRuntime } from "@/extension/runtime.js";

type EventDetails = Partial<Omit<InputEvent, "type">> & {
  prompt?: string;
  willContinue?: boolean;
};

async function createFixture(t: TestContext, options: ExtensionOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "project-time-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", directory]);
  const databasePath = path.join(directory, "time-log.sqlite");
  const handlers = new Map<
    string,
    (event: never, ctx: ExtensionContext) => Promise<void>
  >();
  const api: ExtensionApi = {
    events: {
      emit() {},
      on() {
        return () => {};
      },
    },
    registerCommand() {},
    appendEntry() {},
    on(event, handler) {
      handlers.set(event, handler);
    },
  };
  const context = (sessionId: string): ExtensionContext => ({
    cwd: directory,
    sessionManager: {
      getSessionId: () => sessionId,
      getHeader: () => null,
      getEntries: () => [],
    },
    ui: {
      notify(message, type) {
        if (type === "error") throw new Error(message);
      },
      setStatus() {},
      theme: { fg: (_color, text) => text },
    },
  });
  new ProjectTimeRuntime(api, {
    timeLogPath: databasePath,
    loadConfig: async () =>
      parseProjectTimeConfig({ "Active Window Minutes": 1 }),
    ...options,
  }).register();
  let nowMs = 1_000_000;
  t.mock.method(Date, "now", () => nowMs);
  return {
    context,
    directory,
    ledger: new TimeLogLedger(databasePath),
    at(timestampMs: number) {
      nowMs = timestampMs;
    },
    async emit(event: string, ctx: ExtensionContext, details?: EventDetails) {
      const handler = handlers.get(event);
      if (handler === undefined) {
        throw new Error(`Missing lifecycle handler: ${event}`);
      }

      await handler({ type: event, ...details } as never, ctx);
    },
  };
}

test("when a tool loop outlasts the human window, evidence covers the complete run", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("multi-turn");

  // Act
  await fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #149.",
  });
  await fixture.emit("before_agent_start", ctx, {
    prompt: "Review issue #149.",
  });
  await fixture.emit("agent_start", ctx);
  fixture.at(1_010_123);
  await fixture.emit("turn_end", ctx);
  fixture.at(1_090_456);
  await fixture.emit("turn_end", ctx);
  fixture.at(1_120_789);
  await fixture.emit("turn_end", ctx);
  await fixture.emit("agent_end", ctx);
  fixture.at(1_500_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  const agentEntries = entries.filter(
    (entry) => entry.sourceKind === "agent_turn_elapsed",
  );
  assert.deepEqual(
    agentEntries.map(({ sessionId, startAtMs, endAtMs }) => ({
      sessionId,
      startAtMs,
      endAtMs,
    })),
    [{ sessionId: "multi-turn", startAtMs: 1_000_000, endAtMs: 1_120_789 }],
  );
  const humanEntries = entries.filter(
    (entry) => entry.sourceKind === "human_active",
  );
  assert.equal(
    humanEntries.reduce(
      (duration, entry) => duration + entry.endAtMs - entry.startAtMs,
      0,
    ),
    60_000,
  );
  // The overlapping sources cover 120789 ms, not the first turn's 10123 ms or their sum.
  assert.equal(
    Math.max(...entries.map((entry) => entry.endAtMs)) -
      Math.min(...entries.map((entry) => entry.startAtMs)),
    120_789,
  );
});

test("when a single-turn run completes, shutdown cannot extend its recorded bounds", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("single-turn");

  // Act
  await fixture.emit("agent_start", ctx);
  fixture.at(1_005_321);
  await fixture.emit("turn_end", ctx);
  await fixture.emit("agent_end", ctx);
  fixture.at(1_100_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries
      .filter((entry) => entry.sourceKind === "agent_turn_elapsed")
      .map(({ startAtMs, endAtMs }) => [startAtMs, endAtMs]),
    [[1_000_000, 1_005_321]],
  );
});

test("when the host announces continuation, the next agent loop retains the original run start", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("continuing");

  // Act
  await fixture.emit("agent_start", ctx);
  fixture.at(1_010_000);
  await fixture.emit("agent_end", ctx, { willContinue: true });
  fixture.at(1_015_000);
  await fixture.emit("agent_start", ctx);
  fixture.at(1_090_123);
  await fixture.emit("agent_end", ctx, { willContinue: false });
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries
      .filter((entry) => entry.sourceKind === "agent_turn_elapsed")
      .map(({ startAtMs, endAtMs }) => [startAtMs, endAtMs]),
    [[1_000_000, 1_090_123]],
  );
});

test("when cancellation emits agent_end after a partial turn, the cancelled run closes once", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("cancelled");

  // Act
  await fixture.emit("agent_start", ctx);
  fixture.at(1_010_000);
  await fixture.emit("turn_end", ctx);
  fixture.at(1_015_678);
  await fixture.emit("agent_end", ctx);
  fixture.at(1_100_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries
      .filter((entry) => entry.sourceKind === "agent_turn_elapsed")
      .map(({ startAtMs, endAtMs }) => [startAtMs, endAtMs]),
    [[1_000_000, 1_015_678]],
  );
});

test("when shutdown observes an unfinished run, it closes at shutdown rather than the last tool turn", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("shutdown");

  // Act
  await fixture.emit("agent_start", ctx);
  fixture.at(1_010_000);
  await fixture.emit("turn_end", ctx);
  fixture.at(1_075_432);
  await fixture.emit("session_shutdown", ctx);
  fixture.at(1_200_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries
      .filter((entry) => entry.sourceKind === "agent_turn_elapsed")
      .map(({ startAtMs, endAtMs }) => [startAtMs, endAtMs]),
    [[1_000_000, 1_075_432]],
  );
});

test("when switching sessions after the human window, the old run cannot leak into the new session", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const previous = fixture.context("previous");
  const next = fixture.context("next");

  // Act
  await fixture.emit("agent_start", previous);
  fixture.at(1_070_000);
  await fixture.emit("turn_end", previous);
  fixture.at(1_080_123);
  await fixture.emit("session_switch", next);
  fixture.at(1_100_000);
  await fixture.emit("agent_start", next);
  fixture.at(1_110_456);
  await fixture.emit("agent_end", next);
  await fixture.emit("session_shutdown", next);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries
      .filter((entry) => entry.sourceKind === "agent_turn_elapsed")
      .map(({ sessionId, startAtMs, endAtMs }) => ({
        sessionId,
        startAtMs,
        endAtMs,
      })),
    [
      { sessionId: "previous", startAtMs: 1_000_000, endAtMs: 1_080_123 },
      { sessionId: "next", startAtMs: 1_100_000, endAtMs: 1_110_456 },
    ],
  );
});

test("when a run has no terminal observation, a later prompt does not invent its end", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("missing-terminal");

  // Act
  await fixture.emit("before_agent_start", ctx, { prompt: "Review issue #401." });
  await fixture.emit("agent_start", ctx);
  fixture.at(1_010_000);
  await fixture.emit("turn_end", ctx);
  fixture.at(1_200_000);
  await fixture.emit("before_agent_start", ctx, { prompt: "Review issue #402." });
  fixture.at(1_200_123);
  await fixture.emit("agent_start", ctx);
  fixture.at(1_205_000);
  await fixture.emit("agent_end", ctx);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries.map(({ sourceKind, activity, startAtMs, endAtMs }) => [sourceKind, activity, startAtMs, endAtMs]),
    [["agent_turn_elapsed", "Issue 402", 1_200_123, 1_205_000]],
  );
});

test("when follow-ups are queued and withdrawn, human and agent intervals keep their own work items", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("queued");

  // Act

  await fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #401.",
  });
  await fixture.emit("before_agent_start", ctx, { prompt: "Review issue #401." });
  fixture.at(1_000_040);
  await fixture.emit("agent_start", ctx);
  fixture.at(1_061_270);
  await fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #402.",
  });
  fixture.at(1_061_490);
  await fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #403.",
  });
  fixture.at(1_061_750);
  await fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #404.",
  });

  fixture.at(1_124_000);
  await fixture.emit("turn_end", ctx);
  fixture.at(1_124_310);
  await fixture.emit("before_agent_start", ctx, { prompt: "Review issue #402." });
  await fixture.emit("turn_start", ctx);
  fixture.at(1_124_380);
  await fixture.emit("turn_end", ctx);
  fixture.at(1_124_390);
  await fixture.emit("before_agent_start", ctx, { prompt: "Review issue #403." });
  await fixture.emit("turn_start", ctx);
  fixture.at(1_130_000);
  await fixture.emit("agent_end", ctx);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries.map(({ sourceKind, activity, startAtMs, endAtMs }) => [sourceKind, activity, startAtMs, endAtMs]),
    [
      ["human_active", "Issue 401", 1_000_000, 1_060_000],
      ["human_active", "Issue 402", 1_061_270, 1_061_490],
      ["human_active", "Issue 403", 1_061_490, 1_061_750],
      ["human_active", "Issue 404", 1_061_750, 1_121_750],
      ["agent_turn_elapsed", "Issue 401", 1_000_040, 1_124_310],
      ["agent_turn_elapsed", "Issue 402", 1_124_310, 1_124_390],
      ["agent_turn_elapsed", "Issue 403", 1_124_390, 1_130_000],
    ],
  );
});

test("when an extension delivers work, only the agent's attribution changes", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("synthetic");

  // Act

  await fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #401.",
  });
  fixture.at(1_010_000);
  await fixture.emit("before_agent_start", ctx, { prompt: "Review issue #405." });
  await fixture.emit("agent_start", ctx);
  fixture.at(1_035_000);
  await fixture.emit("before_agent_start", ctx, { prompt: "Review issue #406." });
  fixture.at(1_090_000);
  await fixture.emit("agent_end", ctx);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries.map(({ sourceKind, activity, startAtMs, endAtMs }) => [sourceKind, activity, startAtMs, endAtMs]),
    [
      ["human_active", "Issue 401", 1_000_000, 1_060_000],
      ["agent_turn_elapsed", "Issue 405", 1_010_000, 1_090_000],
    ],
  );
});

test("when input is not a top-level interactive prompt, no human interval opens", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("filtered");
  const subagent = fixture.context("subagent");
  subagent.sessionManager.getHeader = () => ({ parentSession: "filtered" });
  await fixture.emit("session_start", ctx);

  // Act
  for (const text of [
    "/exit",
    "/project-time entries",
    "!git status",
    "$ print(1)",
    "? side question",
    " \n ",
  ]) {
    await fixture.emit("input", ctx, { source: "interactive", text });
  }
  await fixture.emit("input", ctx, { source: "interactive", text: "/exit", images: [{}] });
  await fixture.emit("input", ctx, { source: "rpc", text: "Review issue #402." });
  await fixture.emit("input", ctx, { source: "extension", text: "Review issue #403." });
  await fixture.emit("input", subagent, { source: "interactive", text: "Review issue #404." });

  fixture.at(1_100_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  assert.deepEqual(await fixture.ledger.entries(), []);
});

test("when an image-only prompt is submitted but not delivered, its human window is recorded", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("image-only");

  // Act

  await fixture.emit("input", ctx, {
    source: "interactive",
    text: "",
    images: [{}],
  });
  fixture.at(1_100_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries.map(({ sourceKind, startAtMs, endAtMs }) => [sourceKind, startAtMs, endAtMs]),
    [["human_active", 1_000_000, 1_060_000]],
  );
});

test("when a skill or path- or currency-leading prompt is submitted, the human interval keeps its ticket", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("eligible");

  // Act

  await fixture.emit("input", ctx, { source: "interactive", text: "/skill:review issue #401" });
  fixture.at(1_070_000);
  await fixture.emit("input", ctx, { source: "interactive", text: "/src/README.md documents issue #402." });
  fixture.at(1_140_000);
  await fixture.emit("input", ctx, { source: "interactive", text: "$5 covers issue #403." });
  fixture.at(1_240_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries.map(({ sourceKind, activity, startAtMs, endAtMs }) => [sourceKind, activity, startAtMs, endAtMs]),
    [
      ["human_active", "Issue 401", 1_000_000, 1_060_000],
      ["human_active", "Issue 402", 1_070_000, 1_130_000],
      ["human_active", "Issue 403", 1_140_000, 1_200_000],
    ],
  );
});

test("when a session switches during input processing, each submission stays with its original project", async (t) => {
  // Arrange
  const gate = new EventEmitter();
  const loading = once(gate, "loading");
  const release = once(gate, "release");
  const config = parseProjectTimeConfig({ "Active Window Minutes": 1 });
  const fixture = await createFixture(t, {
    async loadConfig() {
      gate.emit("loading");
      await release;
      return config;
    },
  });
  const ctx = fixture.context("previous");
  let sessionId = "previous";
  ctx.sessionManager.getSessionId = () => sessionId;
  const nextDirectory = path.join(fixture.directory, "next");
  execFileSync("git", ["init", "--quiet", nextDirectory]);
  execFileSync("git", [
    "-C",
    fixture.directory,
    "remote",
    "add",
    "origin",
    "https://git.example.invalid/team/previous.git",
  ]);
  execFileSync("git", [
    "-C",
    nextDirectory,
    "remote",
    "add",
    "origin",
    "https://git.example.invalid/team/next.git",
  ]);

  // Act
  const previousInput = fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #401.",
  });
  await loading;
  fixture.at(1_015_000);
  ctx.cwd = nextDirectory;
  sessionId = "next";
  const switchSession = fixture.emit("session_switch", ctx);
  fixture.at(1_020_000);
  const nextInput = fixture.emit("input", ctx, {
    source: "interactive",
    text: "Review issue #402.",
  });
  gate.emit("release");
  await Promise.all([previousInput, switchSession, nextInput]);
  fixture.at(1_100_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  const entries = await fixture.ledger.entries();
  assert.deepEqual(
    entries.map(({ project, sessionId, activity, startAtMs, endAtMs }) => [project, sessionId, activity, startAtMs, endAtMs]),
    [
      ["previous", "previous", "Issue 401", 1_000_000, 1_015_000],
      ["next", "next", "Issue 402", 1_020_000, 1_080_000],
    ],
  );
});

test("when a process resumes without a pending in-memory run, shutdown does not backfill AI time", async (t) => {
  // Arrange
  const fixture = await createFixture(t);
  const ctx = fixture.context("resumed");

  // Act
  await fixture.emit("session_start", ctx);
  fixture.at(1_500_000);
  await fixture.emit("session_shutdown", ctx);

  // Assert
  assert.deepEqual(await fixture.ledger.entries(), []);
});
