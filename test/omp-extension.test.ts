import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseProjectTimeConfig } from "../src/config/project-time-config.js";
import type { ExtensionApi, ExtensionContext } from "../src/extension/types.js";
import { TimeLogLedger } from "../src/time-log/infrastructure/ledger.js";

import ompProjectTimeExtension from "../src/omp-extension.js";

const tinyModel = {
  provider: "ollama",
  id: "tiny-test-model",
};
const remoteModel = {
  provider: "openai",
  id: "remote-test-model",
};

const unavailableProviders = [
  {
    scenario: "no local model is available",
    localModel: undefined,
    getApiKey: async () => undefined,
  },
  {
    scenario: "the local provider rejects",
    localModel: tinyModel,
    getApiKey: async () => {
      throw new Error("Local provider unavailable");
    },
  },
  {
    scenario: "the local provider never responds",
    localModel: tinyModel,
    getApiKey: () => new Promise<never>(() => {}),
  },
];

for (const provider of unavailableProviders) {
  test(`when ${provider.scenario}, tracks labeled intervals without consulting providers`, async (t) => {
    // Arrange
    let nowMs = 1_000_000;
    t.mock.method(Date, "now", () => nowMs);
    const directory = await mkdtemp(path.join(tmpdir(), "project-time-passive-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", directory]);
    const timeLogPath = path.join(directory, "time-log.sqlite");
    const handlers = new Map<
      string,
      (event: never, ctx: ExtensionContext) => Promise<void>
    >();
    const pi: ExtensionApi = {
      events: {
        emit() {},
        on() {
          return () => {};
        },
      },
      registerCommand() {},
      on(event, handler) {
        handlers.set(event, handler);
      },
      appendEntry() {},
    };
    const getApiKey = t.mock.fn(provider.getApiKey);
    const currentModel = t.mock.fn(() => remoteModel);
    const resolveModel = t.mock.fn(() => provider.localModel);
    const providerHost = {
      model: provider.localModel,
      models: {
        current: currentModel,
        resolve: resolveModel,
      },
      modelRegistry: {
        getApiKey,
      },
    };
    const context: ExtensionContext = {
      ...providerHost,
      cwd: directory,
      ui: {
        notify() {},
        setStatus() {},
        theme: {
          fg(_color, text) {
            return text;
          },
        },
      },
      sessionManager: {
        getSessionId: () => "session",
        getHeader: () => null,
        getEntries: () => [],
      },
    };
    ompProjectTimeExtension(pi, {
      loadConfig: async () => parseProjectTimeConfig(),
      timeLogPath,
    });
    const input = handlers.get("input");
    const beforeAgentStart = handlers.get("before_agent_start");
    const agentStart = handlers.get("agent_start");
    const sessionShutdown = handlers.get("session_shutdown");
    assert.ok(input);
    assert.ok(beforeAgentStart);
    assert.ok(agentStart);
    assert.ok(sessionShutdown);

    // Act
    const text = "Fix issue #27 using /synthetic/private/plan.txt.";
    await input({ type: "input", source: "interactive", text } as never, context);
    nowMs = 1_003_000;
    await beforeAgentStart({ type: "before_agent_start", prompt: text } as never, context);
    nowMs = 1_005_000;
    await agentStart({ type: "agent_start" } as never, context);
    nowMs = 1_035_000;
    await sessionShutdown({} as never, context);

    // Assert
    const entries = await new TimeLogLedger(timeLogPath).entries();
    assert.deepEqual(
      entries
        .map(({ sourceKind, startAtMs, endAtMs, activity, narrative }) => ({
          sourceKind,
          startAtMs,
          endAtMs,
          activity,
          narrative,
        }))
        .sort((first, second) => first.startAtMs - second.startAtMs),
      [
        {
          sourceKind: "human_active",
          startAtMs: 1_000_000,
          endAtMs: 1_035_000,
          activity: "Issue 27",
          narrative: undefined,
        },
        {
          sourceKind: "agent_turn_elapsed",
          startAtMs: 1_005_000,
          endAtMs: 1_035_000,
          activity: "Issue 27",
          narrative: undefined,
        },
      ],
    );
    assert.equal(currentModel.mock.callCount(), 0);
    assert.equal(resolveModel.mock.callCount(), 0);
    assert.equal(getApiKey.mock.callCount(), 0);
  });
}
