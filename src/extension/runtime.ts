import path from "node:path";

import { readActivityUsage } from "@/activity-usage/usage.js";
import { activityUsageText } from "@/activity-usage/activity-usage-text.js";
import { parseProjectTimeConfig } from "@/config/project-time-config.js";
import { errorMessage } from "@/utils/error-message.js";
import { MS_PER_SECOND } from "@/utils/time-constants.js";
import { loadProjectTimeConfig } from "@/config/loader/load-project-time-config.js";
import type { ProjectTimeConfig } from "@/config/project-time-config.js";
import { resolveGitRepository } from "@/infrastructure/git-repository.js";
import { GitContextResolver } from "@/infrastructure/git-context.js";
import { activityLabelForWorkItem } from "@/extension/activity-label-for-work-item.js";
import { isTopLevelSession } from "@/extension/session-classification.js";
import {
  defaultProjectTimeDataRoot,
  prepareProjectTimeDataRoot,
} from "@/extension/local-data-root.js";
import {
  SessionStateCoordinator,
  type SessionUpdate,
} from "@/extension/application/session-state-coordinator.js";
import {
  AutomaticTimeLogRecorder,
  type TimeLogAttribution,
} from "@/time-log/recorder.js";
import {
  resolveWorkItemAssociation,
  workItemKey,
  type WorkItemAssociation,
} from "@/time-log/domain/work-item.js";
import { gitContextKey } from "@/time-log/domain/git-context.js";
import type { TimeLogEntry } from "@/time-log/domain/model.js";
import type { ProjectTimeState } from "@/time-log/domain/state.js";
import { LiveSnapshotCoordinator } from "@/extension/live-snapshot-coordinator.js";
import type { SelectedSessionContext } from "@/extension/live-snapshot-coordinator.js";
import {
  clearStatus,
  dashboardText,
  projectDashboardText,
  statisticsText,
} from "@/extension/status-presenter.js";
import type {
  ConfigLoader,
  ExtensionApi,
  ExtensionContext,
  ExtensionOptions,
  InputEvent,
  SessionEntryLike,
} from "@/extension/types.js";

type RefreshTimer = NodeJS.Timeout;

type RuntimeState = {
  activeSessionId?: string;
  refreshTimer?: RefreshTimer;
};

type SessionObservation = {
  context: ExtensionContext;
  sessionId: string;
  cwd: string;
  entries: readonly SessionEntryLike[];
  atMs: number;
};

type SelectedSession = SelectedSessionContext & {
  observation: SessionObservation;
};

type GitAttribution = Pick<
  TimeLogAttribution,
  "gitContext" | "workItem" | "workItemAttribution"
>;

const PROJECT_TIME_COMMANDS = [
  {
    value: "entries",
    label: "entries",
    description: "Export versioned raw Project Time evidence",
  },
  {
    value: "stats",
    label: "stats",
    description: "Inspect local Project Time evidence volume",
  },
  {
    value: "usage",
    label: "usage",
    description: "Inspect activity enrichment attempts and reported tokens",
  },
] as const;

const PROJECT_OPTION = {
  value: "--project",
  label: "--project",
  description: "View an exact local Project Time project",
};
const EVIDENCE_PREVIEW_ENTRY_LIMIT = 3;
const PROJECT_TIME_EVIDENCE_WIDGET = "project-time-evidence";
const DATE_FILTER_PATTERN =
  /^(today|yesterday|\d{4}-\d{2}-\d{2})(?:\.\.(today|yesterday|\d{4}-\d{2}-\d{2}))?$/i;

type EvidenceDateRange = {
  display: string;
  endAtMs: number;
  startAtMs: number;
};

function localDateText(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}

function localTimeText(timestampMs: number): string {
  const date = new Date(timestampMs);
  return [date.getHours(), date.getMinutes()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function resolveEvidenceDate(value: string, now: Date): Date {
  const alias = value.toLowerCase();
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (alias === "today") return date;
  if (alias === "yesterday") {
    date.setDate(date.getDate() - 1);
    return date;
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    throw new Error("Date must be today, yesterday, or YYYY-MM-DD.");
  }
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const parsed = new Date(year, month - 1, day);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    throw new Error("Date must be a valid local YYYY-MM-DD date.");
  }
  return parsed;
}

function parseEvidenceDateRange(value: string, now: Date): EvidenceDateRange {
  const [fromText, toText] = value.split("..");
  const from = resolveEvidenceDate(fromText ?? "", now);
  const to = resolveEvidenceDate(toText ?? fromText ?? "", now);
  if (to < from) {
    throw new Error("Date ranges must end on or after their start date.");
  }
  return {
    display: `${localDateText(from)}${toText === undefined ? "" : `..${localDateText(to)}`}`,
    startAtMs: from.getTime(),
    endAtMs: new Date(
      to.getFullYear(),
      to.getMonth(),
      to.getDate() + 1,
    ).getTime(),
  };
}

function evidenceDateCompletions(now: Date) {
  const today = localDateText(now);
  const yesterday = localDateText(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1),
  );
  return [
    { value: "today", label: "today", description: "Local calendar day" },
    {
      value: "yesterday",
      label: "yesterday",
      description: "Previous local calendar day",
    },
    {
      value: today,
      label: "YYYY-MM-DD",
      description: "Today's local date; edit as needed",
    },
    {
      value: `${yesterday}..${today}`,
      label: "YYYY-MM-DD..YYYY-MM-DD",
      description: "Inclusive local date range; edit both endpoints",
    },
  ];
}

function formatEvidenceDuration(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`;
}

function evidencePreviewLines(
  entries: readonly TimeLogEntry[],
  project: string | undefined,
  dateRange: EvidenceDateRange | undefined,
): string[] {
  const selectedEntries = entries
    .filter((entry) => project === undefined || entry.project === project)
    .map((entry) => ({
      entry,
      startAtMs: Math.max(entry.startAtMs, dateRange?.startAtMs ?? -Infinity),
      endAtMs: Math.min(entry.endAtMs, dateRange?.endAtMs ?? Infinity),
    }))
    .filter(({ startAtMs, endAtMs }) => startAtMs < endAtMs)
    .sort((left, right) => left.startAtMs - right.startAtMs);
  const command =
    project === undefined
      ? "project-time entries"
      : `project-time entries --project ${JSON.stringify(project)}`;
  const visibleEntries =
    selectedEntries.length <= EVIDENCE_PREVIEW_ENTRY_LIMIT
      ? selectedEntries
      : [...selectedEntries.slice(0, 2), ...selectedEntries.slice(-1)];
  const hiddenEntries = selectedEntries.length - visibleEntries.length;
  const sourceDurations = selectedEntries.reduce(
    (durations, { endAtMs, entry, startAtMs }) => {
      durations[entry.sourceKind] += endAtMs - startAtMs;
      return durations;
    },
    { human_active: 0, agent_turn_elapsed: 0 },
  );
  const entryLines = visibleEntries.map(({ endAtMs, entry, startAtMs }) => {
    const source = entry.sourceKind === "human_active" ? "Human" : "Agent";
    return `${localTimeText(startAtMs)}–${localTimeText(endAtMs)} · ${source} · ${entry.project} · ${entry.activity ?? "Unlabelled"}`;
  });

  return [
    "Project Time evidence",
    `Period: ${dateRange?.display ?? "all local dates"}${project === undefined ? "" : ` · ${project}`}`,
    `Entries: ${selectedEntries.length} · Human ${formatEvidenceDuration(sourceDurations.human_active)} · Agent ${formatEvidenceDuration(sourceDurations.agent_turn_elapsed)}`,
    "",
    ...entryLines.slice(0, 2),
    ...(hiddenEntries === 0 ? [] : [`… ${hiddenEntries} entries hidden`]),
    ...entryLines.slice(2),
    "",
    `Complete JSON (all dates): ${command}`,
    "/project-time clears this preview",
  ];
}

function supportsProjectOption(tokens: readonly string[]): boolean {
  return (
    tokens.length === 0 ||
    (tokens[0] === "stats" && tokens.length === 1) ||
    (tokens[0] === "entries" &&
      (tokens.length === 1 ||
        (tokens.length === 2 && DATE_FILTER_PATTERN.test(tokens[1] ?? ""))))
  );
}

function isInteractivePrompt(event: InputEvent): boolean {
  if (event.source !== "interactive") return false;

  const text = event.text.trim();
  if (text === "") return (event.images?.length ?? 0) > 0;

  // The input hook runs before command dispatch and does not expose the command registry.
  if (/^\/[^/\s:]+(?=[:\s]|$)/.test(text)) {
    return /^\/skill:[^/\s:]+(?:\s|$)/.test(text);
  }
  if (text.startsWith("!")) return false;
  if (/^\${1,2}[ \t\n\r]/.test(text)) return false;

  return !/^\?(?!\?)\s*\S/.test(text);
}

function promptAttribution(
  association: WorkItemAssociation,
  current: TimeLogAttribution | undefined,
  git: GitAttribution,
): TimeLogAttribution {
  let { workItem, workItemAttribution } = association;
  if (workItemAttribution === "unassigned") {
    if (
      current?.workItem?.source === "user_provided" &&
      gitContextKey(current.gitContext) === gitContextKey(git.gitContext)
    ) {
      workItem = current.workItem;
      workItemAttribution = "carried_forward";
    } else {
      workItem = git.workItem;
      workItemAttribution = git.workItemAttribution ?? "unassigned";
    }
  }

  return {
    activity: activityLabelForWorkItem(workItem),
    workItem,
    workItemAttribution,
    gitContext: git.gitContext,
  };
}

function attributionChanged(
  current: TimeLogAttribution,
  next: TimeLogAttribution,
): boolean {
  return (
    current.activity !== next.activity ||
    current.narrative !== next.narrative ||
    workItemKey(current.workItem) !== workItemKey(next.workItem) ||
    current.workItemAttribution !== next.workItemAttribution ||
    gitContextKey(current.gitContext) !== gitContextKey(next.gitContext)
  );
}

function refreshedAttribution(
  current: TimeLogAttribution | undefined,
  git: GitAttribution,
): TimeLogAttribution {
  if (current === undefined) {
    return {
      ...git,
      activity: activityLabelForWorkItem(git.workItem),
      workItemAttribution: git.workItemAttribution ?? "unassigned",
    };
  }

  const contextChanged =
    gitContextKey(current.gitContext) !== gitContextKey(git.gitContext);
  if (
    !contextChanged &&
    current.workItemAttribution !== "unassigned" &&
    current.workItem?.source !== "active_branch" &&
    current.workItem?.source !== "linked_pull_request"
  ) {
    return current;
  }

  const resetActivity =
    workItemKey(current.workItem) !== workItemKey(git.workItem) ||
    (contextChanged && current.gitContext !== undefined);

  if (resetActivity) {
    return {
      ...git,
      activity: activityLabelForWorkItem(git.workItem),
      workItemAttribution: git.workItemAttribution ?? "unassigned",
    };
  }

  return {
    ...git,
    activity: current.activity,
    narrative: current.narrative,
    workItemAttribution: git.workItemAttribution ?? "unassigned",
  };
}

export class ProjectTimeRuntime {
  private readonly pi: ExtensionApi;
  private readonly loadConfig: ConfigLoader;
  private readonly sessionStateCoordinator: SessionStateCoordinator;
  private readonly timeLogRecorder: AutomaticTimeLogRecorder;
  private readonly gitContextResolver: Pick<GitContextResolver, "resolve">;
  private readonly usageDataRoot: string;
  private readonly usesDefaultDataRoot: boolean;
  private readonly prepareLocalData: () => Promise<void>;
  private readonly now: () => Date;
  private localDataPreparation: Promise<void> | undefined;
  private readonly runtimeState: RuntimeState = {};
  // Git lookups can outlive a later hook; apply observations in callback order.
  private observations: Promise<unknown> = Promise.resolve();
  private selectedContext?: SelectedSession;
  private readonly liveSnapshotCoordinator: LiveSnapshotCoordinator;
  // Preparation can be cancelled. Apply only to an observed start, not to the open run.
  private pendingAgentPrompt?: {
    sessionId: string;
    association: WorkItemAssociation;
  };
  private runningAgentSession?: {
    sessionId: string;
    willContinue: boolean;
  };

  private static refreshIntervalMs(config: ProjectTimeConfig): number {
    return config.refreshIntervalSeconds * MS_PER_SECOND;
  }

  private static readonly defaultRefreshIntervalMs =
    ProjectTimeRuntime.refreshIntervalMs(parseProjectTimeConfig());

  private projectTimeArgumentCompletions(argumentPrefix: string) {
    const prefix = argumentPrefix.trimStart();
    const tokens = prefix.trim() === "" ? [] : prefix.trim().split(/\s+/);
    const projectOptionIndex = tokens.indexOf("--project");
    if (projectOptionIndex !== -1) {
      const baseTokens = tokens.slice(0, projectOptionIndex);
      if (!supportsProjectOption(baseTokens)) return null;
      const valueStart = prefix.indexOf("--project") + "--project".length;
      const entered = prefix.slice(valueStart);
      if (/\s--/.test(entered)) return null;
      if (!prefix.endsWith(" ") && entered.trim() === "") return null;

      const current = entered.trim().replace(/^['"]/, "");
      const base = prefix.slice(0, valueStart).trimEnd();
      return this.timeLogRecorder
        .projectNames()
        .filter((project) =>
          project.toLowerCase().startsWith(current.toLowerCase()),
        )
        .map((project) => ({
          value: `${base} ${/^[^\s"'\\]+$/.test(project) ? project : JSON.stringify(project)}`,
          label: project,
          description: "Local Project Time project",
        }));
    }

    if (tokens.length === 0) return [...PROJECT_TIME_COMMANDS];
    if (tokens.length === 1 && !prefix.endsWith(" ")) {
      const choices = tokens[0]?.startsWith("--")
        ? [PROJECT_OPTION]
        : PROJECT_TIME_COMMANDS;
      return choices.filter(({ value }) =>
        value.startsWith(tokens[0]?.toLowerCase() ?? ""),
      );
    }

    if (
      tokens[0] === "entries" &&
      (tokens.length === 1 ||
        (tokens.length === 2 &&
          !prefix.endsWith(" ") &&
          !tokens[1]?.startsWith("--")))
    ) {
      const partial = tokens.length === 1 ? "" : (tokens[1] ?? "");
      const choices = evidenceDateCompletions(this.now())
        .filter(({ value }) => value.startsWith(partial.toLowerCase()))
        .map((choice) => ({ ...choice, value: `entries ${choice.value}` }));
      if (tokens.length === 1) {
        choices.push({ ...PROJECT_OPTION, value: "entries --project" });
      }
      return choices;
    }

    const currentIsFlagPrefix =
      !prefix.endsWith(" ") && tokens.at(-1)?.startsWith("--");
    const commandTokens = currentIsFlagPrefix ? tokens.slice(0, -1) : tokens;
    if (
      supportsProjectOption(commandTokens) &&
      (prefix.endsWith(" ") || currentIsFlagPrefix)
    ) {
      const value = currentIsFlagPrefix
        ? `${prefix.slice(0, -(tokens.at(-1)?.length ?? 0))}${PROJECT_OPTION.value}`
        : `${prefix}${PROJECT_OPTION.value}`;
      return [{ ...PROJECT_OPTION, value }];
    }

    return null;
  }

  constructor(pi: ExtensionApi, options: ExtensionOptions = {}) {
    this.pi = pi;
    this.loadConfig = options.loadConfig ?? loadProjectTimeConfig;
    const dataRoot = defaultProjectTimeDataRoot();
    this.usageDataRoot = options.timeLogPath === undefined
      ? dataRoot
      : path.dirname(options.timeLogPath);
    this.now = options.now ?? (() => new Date());
    this.gitContextResolver =
      options.gitContextResolver ?? new GitContextResolver();
    this.usesDefaultDataRoot =
      options.prepareLocalData !== undefined ||
      options.timeLogPath === undefined;
    this.timeLogRecorder = new AutomaticTimeLogRecorder(
      options.timeLogPath ?? path.join(dataRoot, "time-log.sqlite"),
      options.timeLogPath === undefined
        ? path.join(dataRoot, "time-log.json")
        : undefined,
    );
    this.sessionStateCoordinator = new SessionStateCoordinator(
      this.timeLogRecorder,
      (sessionId, customType, data) => {
        const selected = this.selectedContext;
        if (
          selected !== undefined &&
          this.isCurrentSession(selected.context, sessionId)
        ) {
          this.pi.appendEntry(customType, data);
        }
      },
    );
    this.liveSnapshotCoordinator = new LiveSnapshotCoordinator({
      events: this.pi.events,
      timeLogRecorder: this.timeLogRecorder,
      sessionStateCoordinator: this.sessionStateCoordinator,
      selectedContext: () => this.selectedContext,
      isCurrentSession: (context, sessionId) =>
        this.isCurrentSession(context, sessionId),
      observeInOrder: <T>(observe: () => Promise<T>) =>
        this.observeInOrder(observe),
      activateSession: (context, nowMs, sessionId) =>
        this.activateSession(context, nowMs, sessionId),
    });
    this.prepareLocalData =
      options.prepareLocalData ?? prepareProjectTimeDataRoot;
  }

  register(): void {
    this.liveSnapshotCoordinator.register();

    this.scheduleNextRefresh();

    this.pi.registerCommand("project-time", {
      description: "Inspect Project Time status, evidence, and enrichment usage",
      getArgumentCompletions: (prefix) =>
        this.projectTimeArgumentCompletions(prefix),
      handler: async (args, ctx) => {
        const nowMs = Date.now();
        if (this.selectedContext === undefined) {
          this.observeCurrentSession(ctx, nowMs);
        }
        await this.observeInOrder(async () => {
          if (!(await this.localDataReady(ctx))) return;

          await this.showCurrentStatus(args, ctx, nowMs);
        });
      },
    });

    this.pi.on("session_start", (_event, ctx) => this.observeSelection(ctx));
    this.pi.on("session_switch", (_event, ctx) => this.observeSelection(ctx));

    this.pi.on("input", async (event, ctx) => {
      const atMs = Date.now();
      if (!isInteractivePrompt(event)) return;

      const observation = this.observeCurrentSession(ctx, atMs);
      if (observation === undefined) return;

      const association = resolveWorkItemAssociation(event.text);
      await this.observeSessionEvent(observation, () =>
        this.recordInteractiveInput(observation, association),
      );
    });

    this.pi.on("before_agent_start", async (event, ctx) => {
      const atMs = Date.now();
      const observation = this.observeCurrentSession(ctx, atMs);
      if (observation === undefined) return;

      const association = resolveWorkItemAssociation(event.prompt);
      await this.observeInOrder(async () => {
        this.pendingAgentPrompt = {
          sessionId: observation.sessionId,
          association,
        };
      });
    });

    this.pi.on("agent_start", async (_event, ctx) => {
      const observation = this.observeCurrentSession(ctx, Date.now());
      if (observation === undefined) return;

      await this.observeSessionEvent(observation, () =>
        this.startAgentRun(observation),
      );
    });

    this.pi.on("turn_start", async (_event, ctx) => {
      const observation = this.observeCurrentSession(ctx, Date.now());
      if (observation === undefined) return;

      await this.observeSessionEvent(observation, async () => {
        const { sessionId } = observation;
        if (this.runningAgentSession?.sessionId !== sessionId) return;

        const association = this.takeAgentPrompt(sessionId);
        if (association === undefined) return;

        await this.settleObservedSession(observation, association);
      });
    });

    this.pi.on("turn_end", async (_event, ctx) => {
      const observation = this.observeRunBoundary(ctx, Date.now());
      if (observation === undefined) return;

      await this.observeSessionEvent(observation, async () => {
        if (this.runningAgentSession?.sessionId !== observation.sessionId) return;

        await this.settleObservedSession(observation);
      });
    });

    this.pi.on("agent_end", async (event, ctx) => {
      const observation = this.observeRunBoundary(ctx, Date.now());
      if (observation === undefined) return;

      const willContinue = event.willContinue === true;
      await this.observeSessionEvent(observation, async () => {
        const run = this.runningAgentSession;
        if (run?.sessionId !== observation.sessionId) return;

        if (willContinue) {
          run.willContinue = true;
          await this.liveSnapshotCoordinator.publish(ctx, run.sessionId, Date.now());
          return;
        }

        await this.finishAgentRun(observation);
        await this.settleObservedSession(observation);
      });
    });

    this.pi.on("session_shutdown", async (_event, ctx) => {
      const observation = this.observeRunBoundary(ctx, Date.now());
      if (observation === undefined) return;

      const selected = this.selectedContext;
      try {
        await this.observeSessionEvent(observation, () => this.closeSession(observation));
      } finally {
        if (selected === this.selectedContext && selected !== undefined) {
          this.liveSnapshotCoordinator.releaseSession(observation.sessionId);
          selected.active = false;
        }
      }
    });
  }

  private observeInOrder<T>(observe: () => Promise<T>): Promise<T> {
    const next = this.observations.then(observe, observe);
    this.observations = next;
    return next;
  }

  private async localDataReady(ctx: ExtensionContext): Promise<boolean> {
    if (!this.usesDefaultDataRoot) return true;

    try {
      this.localDataPreparation ??= this.prepareLocalData();
      await this.localDataPreparation;
      return true;
    } catch (error) {
      ctx.ui.notify(errorMessage(error), "error");
      return false;
    }
  }

  private captureSession(
    ctx: ExtensionContext,
    atMs: number,
  ): SessionObservation | undefined {
    if (!isTopLevelSession(ctx.sessionManager)) return undefined;

    const sessionId = ctx.sessionManager.getSessionId();
    let entries: SessionEntryLike[];
    try {
      entries = ctx.sessionManager.getEntries();
    } catch {
      this.liveSnapshotCoordinator.emitUnavailable(sessionId, atMs, undefined, ctx);
      return undefined;
    }

    return {
      context: ctx,
      sessionId,
      cwd: ctx.cwd,
      entries,
      atMs,
    };
  }

  private observeCurrentSession(
    ctx: ExtensionContext,
    atMs: number,
  ): SessionObservation | undefined {
    const selected = this.selectedContext;
    if (selected !== undefined && !this.isCurrentSession(ctx, selected.sessionId)) {
      return undefined;
    }

    const observation = this.captureSession(ctx, atMs);
    if (observation === undefined) return undefined;

    if (selected === undefined) {
      this.selectSession(observation);
    } else {
      selected.context = ctx;
      selected.observation = observation;
    }
    return observation;
  }

  private observeRunBoundary(ctx: ExtensionContext, atMs: number): SessionObservation | undefined {
    const selected = this.selectedContext;
    // OMP can rebind the manager before emitting the old session's terminal callbacks.
    if (
      selected?.active &&
      selected.context.sessionManager === ctx.sessionManager &&
      selected.sessionId !== ctx.sessionManager.getSessionId()
    ) {
      return { ...selected.observation, atMs };
    }

    return this.observeCurrentSession(ctx, atMs);
  }

  private selectSession(observation: SessionObservation): void {
    this.liveSnapshotCoordinator.selectSession(observation.sessionId);
    this.selectedContext = {
      active: true,
      context: observation.context,
      sessionId: observation.sessionId,
      observation,
    };
  }

  private async observeSelection(ctx: ExtensionContext): Promise<void> {
    const observation = this.captureSession(ctx, Date.now());
    if (observation === undefined) return;

    const previous = this.selectedContext;
    this.selectSession(observation);
    await this.observeSessionEvent(observation, async () => {
      if (previous?.active === true && previous.sessionId !== observation.sessionId) {
        await this.closeSession({
          ...previous.observation,
          atMs: observation.atMs,
        });
      }
      await this.settleObservedSession(observation);
    });
  }

  private observeSessionEvent(
    observation: SessionObservation,
    observe: () => Promise<void>,
  ): Promise<void> {
    return this.observeInOrder(async () => {
      const { context, sessionId, atMs } = observation;
      if (!(await this.localDataReady(context))) {
        this.liveSnapshotCoordinator.emitUnavailable(sessionId, atMs, undefined, context);
        return;
      }
      try {
        await observe();
      } catch {
        this.liveSnapshotCoordinator.emitUnavailable(sessionId, Date.now(), undefined, context);
      }
    });
  }

  private isCurrentSession(
    ctx: ExtensionContext,
    sessionId: string,
  ): boolean {
    const selected = this.selectedContext;
    return (
      selected !== undefined &&
      selected.active &&
      selected.sessionId === sessionId &&
      ctx.sessionManager === selected.context.sessionManager &&
      ctx.sessionManager.getSessionId() === sessionId
    );
  }

  private async showCurrentStatus(
    args: string,
    ctx: ExtensionContext,
    nowMs: number,
  ): Promise<void> {
    if (!isTopLevelSession(ctx.sessionManager)) {
      ctx.ui.notify(
        "Project Time is only tracked for top-level sessions.",
        "info",
      );
      return;
    }

    ctx.ui.setWidget?.(PROJECT_TIME_EVIDENCE_WIDGET, undefined);
    let parsed: ProjectTimeCommand;
    try {
      parsed = parseProjectTimeCommand(args, this.now());
    } catch (error) {
      ctx.ui.notify(
        `Project Time command error: ${errorMessage(error)}`,
        "error",
      );
      return;
    }

    const { command, dateRange, project } = parsed;
    if (command === "usage") {
      if (project !== undefined) {
        ctx.ui.notify("Activity usage is global; omit --project.", "error");
        return;
      }
      try {
        ctx.ui.notify(activityUsageText(readActivityUsage(this.usageDataRoot)), "info");
      } catch (error) {
        ctx.ui.notify(`Project Time usage error: ${errorMessage(error)}`, "error");
      }
      return;
    }

    if (command !== "" && command !== "entries" && command !== "stats") {
      ctx.ui.notify(
        "Unknown Project Time command. Use entries, stats, or usage.",
        "error",
      );
      return;
    }

    if (command === "entries") {
      await this.showEntries(ctx, project, dateRange);
      return;
    }

    if (command === "stats") {
      await this.showStatistics(ctx, project);
      return;
    }

    if (project !== undefined) {
      await this.showProjectView(ctx, project);
      return;
    }

    const config = await this.loadConfigForStatus(ctx);
    if (config === undefined) return;

    const observation = this.captureSession(ctx, nowMs);
    if (observation === undefined) return;

    const sessionName = ctx.sessionManager.getSessionName?.();
    const git = await this.resolveGitAttribution(observation.cwd);
    this.observeAgentAttribution(observation, git);
    const settledState = await this.settleHumanGitContext(observation, config, git);
    const currentProject = (await resolveGitRepository(observation.cwd))?.project;
    ctx.ui.notify(
      dashboardText(settledState, config, currentProject, sessionName),
      "info",
    );
  }

  private async showEntries(
    ctx: ExtensionContext,
    project: string | undefined,
    dateRange: EvidenceDateRange | undefined,
  ): Promise<void> {
    try {
      const entries = await this.timeLogRecorder.entries();
      const preview = evidencePreviewLines(entries, project, dateRange);
      if (ctx.ui.setWidget === undefined) {
        ctx.ui.notify(preview.join("\n"), "info");
        return;
      }
      ctx.ui.setWidget(PROJECT_TIME_EVIDENCE_WIDGET, preview);
    } catch (error) {
      ctx.ui.notify(
        `Project Time entries error: ${errorMessage(error)}`,
        "error",
      );
    }
  }

  private async showStatistics(
    ctx: ExtensionContext,
    project: string | undefined,
  ): Promise<void> {
    try {
      const entries = await this.timeLogRecorder.entries();
      const localStorageBytes = await this.timeLogRecorder.storageBytes();
      ctx.ui.notify(
        statisticsText(entries, project, localStorageBytes),
        "info",
      );
    } catch (error) {
      ctx.ui.notify(
        `Project Time statistics error: ${errorMessage(error)}`,
        "error",
      );
    }
  }

  private async showProjectView(
    ctx: ExtensionContext,
    project: string,
  ): Promise<void> {
    try {
      const entries = await this.timeLogRecorder.entries();
      const projectEntries = entries.filter(
        (entry) => entry.project === project,
      );
      ctx.ui.notify(projectDashboardText(project, projectEntries), "info");
    } catch (error) {
      ctx.ui.notify(
        `Project Time dashboard error: ${errorMessage(error)}`,
        "error",
      );
    }
  }

  private async activateSession(
    ctx: ExtensionContext,
    nowMs: number,
    sessionId: string,
  ): Promise<void> {
    if (!this.isCurrentSession(ctx, sessionId)) return;

    const observation = this.captureSession(ctx, nowMs);
    if (observation === undefined) return;

    await this.settleObservedSession(observation);
  }

  private async recordInteractiveInput(
    observation: SessionObservation,
    association: WorkItemAssociation,
  ): Promise<void> {
    const { context, sessionId, cwd, entries } = observation;
    const config = await this.loadConfigForStatus(context, cwd);
    if (config === undefined) {
      this.showUnavailable(observation);
      return;
    }

    const update = this.sessionUpdate(observation, config);
    const git = await this.resolveGitAttribution(update.cwd);
    this.observeAgentAttribution(observation, git);

    const current = this.sessionStateCoordinator.stateFor(sessionId, entries);
    const next = promptAttribution(association, current, git);
    if (attributionChanged(current, next)) {
      await this.setHumanAttribution(update, next);
    }
    const state = await this.sessionStateCoordinator.recordPrompt(update);
    await this.publishObservedState(observation, state, config);
  }

  private async startAgentRun(observation: SessionObservation): Promise<void> {
    const { sessionId, cwd, atMs } = observation;
    const current = this.runningAgentSession;
    const continuation = current?.sessionId === sessionId && current.willContinue;
    this.runningAgentSession = {
      sessionId,
      willContinue: false,
    };
    this.timeLogRecorder.recordAgentStart(sessionId, cwd, atMs, { continuation });
    await this.settleObservedSession(observation, this.takeAgentPrompt(sessionId));
  }

  private takeAgentPrompt(sessionId: string): WorkItemAssociation | undefined {
    const prompt = this.pendingAgentPrompt;
    if (prompt?.sessionId !== sessionId) return undefined;

    this.pendingAgentPrompt = undefined;
    return prompt.association;
  }

  private observeAgentAttribution(
    observation: SessionObservation,
    git: GitAttribution,
    association?: WorkItemAssociation,
  ): void {
    const { context, sessionId, cwd, atMs } = observation;
    const current = this.timeLogRecorder.agentAttributionFor(sessionId);
    if (
      current === undefined &&
      this.runningAgentSession?.sessionId !== sessionId
    ) {
      return;
    }

    let next: TimeLogAttribution;
    if (association === undefined) {
      next = refreshedAttribution(current, git);
    } else {
      next = promptAttribution(association, current, git);
    }
    if (next === current) return;

    this.timeLogRecorder.recordAgentActivity(sessionId, cwd, atMs, next, (message) =>
      context.ui.notify(`Project Time log error: ${message}`, "error"),
    );
  }

  private async resolveGitAttribution(cwd: string): Promise<GitAttribution> {
    const repository = await this.timeLogRecorder.repositoryFor(cwd);
    return this.gitContextResolver.resolve(cwd, repository);
  }

  private sessionUpdate(
    observation: SessionObservation,
    config: ProjectTimeConfig,
  ): SessionUpdate {
    return {
      config,
      cwd: observation.cwd,
      entries: observation.entries,
      nowMs: observation.atMs,
      sessionId: observation.sessionId,
      notifyTimeLogError: (message) =>
        observation.context.ui.notify(`Project Time log error: ${message}`, "error"),
    };
  }

  private setHumanAttribution(
    update: SessionUpdate,
    next: TimeLogAttribution,
  ): Promise<ProjectTimeState> {
    return this.sessionStateCoordinator.setActivity(
      update,
      next.activity,
      next.narrative,
      next.workItem,
      next.workItemAttribution,
      next.gitContext,
    );
  }

  private settleHumanGitContext(
    observation: SessionObservation,
    config: ProjectTimeConfig,
    git: GitAttribution,
  ): Promise<ProjectTimeState> {
    const update = this.sessionUpdate(observation, config);
    const current = this.sessionStateCoordinator.stateFor(update.sessionId, update.entries);
    const next = refreshedAttribution(current, git);
    if (attributionChanged(current, next)) {
      return this.setHumanAttribution(update, next);
    }

    return this.sessionStateCoordinator.settle(update);
  }

  private async settleObservedSession(
    observation: SessionObservation,
    deliveredPrompt?: WorkItemAssociation,
  ): Promise<void> {
    const { context, cwd } = observation;
    const git = await this.resolveGitAttribution(cwd);
    this.observeAgentAttribution(observation, git, deliveredPrompt);

    const config = await this.loadConfigForStatus(context, cwd);
    if (config === undefined) {
      this.showUnavailable(observation);
      return;
    }

    const state = await this.settleHumanGitContext(observation, config, git);
    await this.publishObservedState(observation, state, config);
  }

  private showUnavailable(observation: SessionObservation): void {
    const { context, sessionId, atMs } = observation;
    if (!this.isCurrentSession(context, sessionId)) return;

    this.clearActiveStatus(context);
    this.liveSnapshotCoordinator.emitUnavailable(sessionId, atMs, undefined, context);
  }

  private async publishObservedState(
    observation: SessionObservation,
    state: ProjectTimeState,
    config: ProjectTimeConfig,
  ): Promise<void> {
    const { context, sessionId } = observation;
    if (!this.isCurrentSession(context, sessionId)) return;

    this.rememberActiveSession(sessionId, state);
    this.liveSnapshotCoordinator.renderStatus(context, sessionId, state, config);
    await this.liveSnapshotCoordinator.publish(context, sessionId, Date.now());
  }

  private async finishAgentRun(observation: SessionObservation): Promise<void> {
    const { context, sessionId, atMs } = observation;
    if (this.pendingAgentPrompt?.sessionId === sessionId) {
      this.pendingAgentPrompt = undefined;
    }
    if (this.runningAgentSession?.sessionId !== sessionId) return;

    this.runningAgentSession = undefined;
    this.timeLogRecorder.recordAgentTurnEnd(sessionId, atMs, (message) =>
      context.ui.notify(`Project Time log error: ${message}`, "error"),
    );
    await this.timeLogRecorder.drain(sessionId, (message) =>
      context.ui.notify(`Project Time log error: ${message}`, "error"),
    );
  }

  private async closeSession(observation: SessionObservation): Promise<void> {
    const { context, sessionId } = observation;
    try {
      await this.finishAgentRun(observation);
      await this.settleObservedSession(observation);
    } finally {
      await this.sessionStateCoordinator.flush(sessionId, (message) =>
        context.ui.notify(`Project Time log error: ${message}`, "error"),
      );
      if (this.isCurrentSession(context, sessionId)) {
        this.clearActiveStatus(context);
      } else if (this.runtimeState.activeSessionId === sessionId) {
        this.runtimeState.activeSessionId = undefined;
      }
    }
  }

  private async refreshActiveStatus(nowMs: number): Promise<number> {
    const selected = this.selectedContext;
    if (selected === undefined) return ProjectTimeRuntime.defaultRefreshIntervalMs;

    const { context, sessionId } = selected;
    if (!this.isCurrentSession(context, sessionId)) {
      return ProjectTimeRuntime.defaultRefreshIntervalMs;
    }
    if (
      this.runtimeState.activeSessionId !== sessionId &&
      this.runningAgentSession?.sessionId !== sessionId
    ) {
      await this.liveSnapshotCoordinator.publish(context, sessionId, nowMs);
      return ProjectTimeRuntime.defaultRefreshIntervalMs;
    }

    const observation = this.captureSession(context, nowMs);
    if (observation === undefined) return ProjectTimeRuntime.defaultRefreshIntervalMs;

    const config = await this.loadConfigForStatus(context, observation.cwd);
    if (config === undefined) {
      this.showUnavailable(observation);
      return ProjectTimeRuntime.defaultRefreshIntervalMs;
    }

    const git = await this.resolveGitAttribution(observation.cwd);
    this.observeAgentAttribution(observation, git);
    const state = await this.settleHumanGitContext(observation, config, git);
    await this.publishObservedState(observation, state, config);
    return ProjectTimeRuntime.refreshIntervalMs(config);
  }

  private scheduleNextRefresh(
    waitMs = ProjectTimeRuntime.defaultRefreshIntervalMs,
  ): void {
    clearTimeout(this.runtimeState.refreshTimer);

    const timer = setTimeout(async () => {
      this.runtimeState.refreshTimer = undefined;
      const nowMs = Date.now();
      const selected = this.selectedContext;
      try {
        const nextWaitMs = await this.observeInOrder(async () => {
          if (selected !== this.selectedContext) {
            return ProjectTimeRuntime.defaultRefreshIntervalMs;
          }

          return this.refreshActiveStatus(nowMs);
        });
        this.scheduleNextRefresh(nextWaitMs);
      } catch (error) {
        this.reportUnexpectedRefreshError(error);
        this.scheduleNextRefresh();
      }
    }, waitMs);

    timer.unref?.();
    this.runtimeState.refreshTimer = timer;
  }

  private reportUnexpectedRefreshError(error: unknown): void {
    const selected = this.selectedContext;
    if (selected === undefined) return;

    const { context, sessionId } = selected;
    if (!this.isCurrentSession(context, sessionId)) return;

    context.ui.notify(
      `Project Time refresh error: ${errorMessage(error)}`,
      "error",
    );
    this.liveSnapshotCoordinator.emitUnavailable(sessionId, Date.now(), undefined, context);
    this.clearActiveStatus(context);
  }

  private async loadConfigForStatus(
    ctx: ExtensionContext,
    cwd = ctx.cwd,
  ): Promise<ProjectTimeConfig | undefined> {
    try {
      return await this.loadConfig(cwd);
    } catch (error) {
      ctx.ui.notify(
        `Project Time config error: ${errorMessage(error)}`,
        "error",
      );
      return undefined;
    }
  }

  private rememberActiveSession(sessionId: string, state: ProjectTimeState): void {
    if (state.activeUntilMs === undefined) {
      this.runtimeState.activeSessionId = undefined;
      return;
    }

    this.runtimeState.activeSessionId = sessionId;
  }

  private clearActiveStatus(ctx: ExtensionContext): void {
    clearStatus(ctx);
    this.runtimeState.activeSessionId = undefined;
  }
}

type ProjectTimeCommand = {
  command: string;
  dateRange?: EvidenceDateRange;
  project?: string;
  tokens: string[];
};

function parseProjectTimeCommand(args: string, now: Date): ProjectTimeCommand {
  const tokens = parseCommandTokens(args);
  const projectIndexes = tokens
    .map((token, index) => (token === "--project" ? index : -1))
    .filter((index) => index !== -1);
  if (projectIndexes.length > 1) {
    throw new Error("Use --project NAME once at the end of the command.");
  }

  const projectIndex = projectIndexes[0];
  if (
    projectIndex !== undefined &&
    (projectIndex !== tokens.length - 2 || tokens.at(-1)?.trim() === "")
  ) {
    throw new Error("Use --project NAME once at the end of the command.");
  }

  const project = projectIndex === undefined ? undefined : tokens.at(-1);
  const commandTokens =
    projectIndex === undefined ? tokens : tokens.slice(0, -2);
  if (commandTokens[0] === "stats" && commandTokens.length === 1) {
    return { command: "stats", project, tokens: commandTokens };
  }
  if (commandTokens[0] !== "entries") {
    return { command: commandTokens.join(" "), project, tokens: commandTokens };
  }
  if (commandTokens.length === 1) {
    return { command: "entries", project, tokens: commandTokens };
  }
  if (commandTokens.length !== 2) {
    return { command: commandTokens.join(" "), project, tokens: commandTokens };
  }
  return {
    command: "entries",
    dateRange: parseEvidenceDateRange(commandTokens[1] ?? "", now),
    project,
    tokens: commandTokens,
  };
}

function parseCommandTokens(args: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;

  for (const character of args.trim()) {
    if (escaped) {
      token += character;
      escaped = false;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else token += character;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/\s/.test(character)) {
      if (token !== "") {
        tokens.push(token);
        token = "";
      }
    } else {
      token += character;
    }
  }

  if (quote !== undefined || escaped)
    throw new Error("Use closed quoted arguments.");
  if (token !== "") tokens.push(token);
  return tokens;
}
