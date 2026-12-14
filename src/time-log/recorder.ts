import { errorMessage } from "@/utils/error-message.js";
import { createAutomaticTimeLogEntry } from "@/time-log/domain/create-automatic-entry.js";
import { TimeLogLedger } from "@/time-log/infrastructure/ledger.js";
import type {
  AutomaticTimeLogInput,
  TimeLogEntry,
} from "@/time-log/domain/model.js";
import type { ProjectTimeState } from "@/time-log/domain/state.js";
import type { ActivityNarrative } from "@/time-log/domain/narrative.js";
import type {
  WorkItem,
  WorkItemAttribution,
} from "@/time-log/domain/work-item.js";
import { workItemKey } from "@/time-log/domain/work-item.js";
import {
  gitContextKey,
  type GitContext,
} from "@/time-log/domain/git-context.js";
import {
  resolveGitRepository,
  type GitRepository,
} from "@/infrastructure/git-repository.js";

type Settlement = {
  cwd: string;
  nowMs: number;
  sessionId: string;
  stateBeforeSettlement: ProjectTimeState;
  settledState: ProjectTimeState;
};

export type TimeLogAttribution = {
  activity?: string;
  narrative?: ActivityNarrative;
  workItem?: WorkItem;
  workItemAttribution?: WorkItemAttribution;
  gitContext?: GitContext;
};

type RepositoryLookup = Promise<GitRepository | undefined>;

type HumanAnchor = {
  repository: RepositoryLookup;
  startAtMs: number;
};

type AgentInterval = {
  attribution?: TimeLogAttribution;
  repository: RepositoryLookup;
  startAtMs: number;
};

type ErrorNotifier = (message: string) => void;
export type OpenAgentInterval = {
  project: string;
  startAtMs: number;
};

export class AutomaticTimeLogRecorder {
  private lastErrorMessage: string | undefined;
  private readonly ledger: TimeLogLedger;
  private readonly repositoryLookups = new Map<string, RepositoryLookup>();
  private readonly sessionActivities = new Map<string, SessionActivity>();

  constructor(databasePath?: string, legacyJsonPath?: string) {
    this.ledger = new TimeLogLedger(databasePath, legacyJsonPath);
  }

  recordHumanPromptStart(sessionId: string, cwd: string, startAtMs: number): void {
    this.sessionActivityFor(sessionId).humanAnchor = {
      repository: this.repositoryFor(cwd),
      startAtMs,
    };
  }

  recordHumanRepository(sessionId: string, cwd: string): void {
    const anchor = this.sessionActivities.get(sessionId)?.humanAnchor;
    if (anchor === undefined) return;

    anchor.repository = this.repositoryFor(cwd);
  }

  recordSettlement(settlement: Settlement, notifyError: ErrorNotifier): void {
    const { stateBeforeSettlement, settledState } = settlement;
    if (
      stateBeforeSettlement.activeStartAtMs === undefined ||
      stateBeforeSettlement.activeUntilMs === undefined ||
      settledState.activeMilliseconds <= stateBeforeSettlement.activeMilliseconds
    ) {
      return;
    }

    const activity = this.sessionActivityFor(settlement.sessionId);
    const sourceStartedAtMs =
      activity.humanAnchor?.startAtMs ?? stateBeforeSettlement.activeStartAtMs;
    const repository =
      activity.humanAnchor?.repository ?? this.repositoryFor(settlement.cwd);
    this.enqueue(
      activity,
      () => this.humanEntry(settlement, repository, sourceStartedAtMs),
      notifyError,
    );
  }

  agentAttributionFor(sessionId: string): TimeLogAttribution | undefined {
    return this.sessionActivities.get(sessionId)?.agentAttribution;
  }

  recordAgentStart(
    sessionId: string,
    cwd: string,
    startAtMs: number,
    options?: { continuation?: boolean },
  ): void {
    const activity = this.sessionActivityFor(sessionId);
    if (options?.continuation === true && activity.agentInterval !== undefined) {
      return;
    }

    activity.agentInterval = {
      attribution: activity.agentAttribution,
      repository: this.repositoryFor(cwd),
      startAtMs,
    };
  }

  recordAgentActivity(
    sessionId: string,
    cwd: string,
    atMs: number,
    attribution: TimeLogAttribution,
    notifyError: ErrorNotifier,
  ): void {
    const activity = this.sessionActivityFor(sessionId);
    const interval = activity.agentInterval;
    activity.agentAttribution = attribution;
    if (interval === undefined) return;

    const repository = this.repositoryFor(cwd);
    if (
      repository === interval.repository &&
      sameAttribution(interval.attribution, attribution)
    ) {
      return;
    }

    if (atMs > interval.startAtMs) {
      this.enqueue(
        activity,
        () => this.agentEntry(sessionId, interval, atMs),
        notifyError,
      );
    }
    activity.agentInterval = {
      attribution,
      repository,
      startAtMs: Math.max(atMs, interval.startAtMs),
    };
  }

  async openAgentInterval(
    sessionId: string,
  ): Promise<OpenAgentInterval | undefined> {
    const interval = this.sessionActivities.get(sessionId)?.agentInterval;
    if (interval === undefined) return undefined;

    const repository = await interval.repository;
    if (repository === undefined) return undefined;

    return {
      project: repository.project,
      startAtMs: interval.startAtMs,
    };
  }

  recordAgentTurnEnd(
    sessionId: string,
    endAtMs: number,
    notifyError: ErrorNotifier,
  ): void {
    const activity = this.sessionActivities.get(sessionId);
    if (activity === undefined || activity.agentInterval === undefined) return;

    const interval = activity.agentInterval;
    activity.agentInterval = undefined;
    this.enqueue(
      activity,
      () => this.agentEntry(sessionId, interval, endAtMs),
      notifyError,
    );
  }

  async drain(sessionId: string, notifyError: ErrorNotifier): Promise<void> {
    const activity = this.sessionActivities.get(sessionId);
    if (activity === undefined) return;

    await activity.flush(
      (entry) => this.ledger.recordAutomatic(entry),
      () => {
        this.lastErrorMessage = undefined;
      },
      (error) => this.reportError(error, notifyError),
    );
  }

  async flush(sessionId: string, notifyError: ErrorNotifier): Promise<void> {
    await this.drain(sessionId, notifyError);
    this.sessionActivities.delete(sessionId);
  }

  async entries(): Promise<TimeLogEntry[]> {
    return this.ledger.entries();
  }

  async entriesForSessionAndProject(
    sessionId: string,
    project: string,
  ): Promise<TimeLogEntry[]> {
    return this.ledger.entriesForSessionAndProject(sessionId, project);
  }

  async storageBytes(): Promise<number> {
    return this.ledger.storageBytes();
  }

  async pruneEntriesEndingAtOrBefore(cutoffAtMs: number, dryRun: boolean) {
    return this.ledger.pruneEntriesEndingAtOrBefore(cutoffAtMs, dryRun);
  }

  projectNames(): string[] {
    return this.ledger.projectNames();
  }

  private enqueue(
    activity: SessionActivity,
    createEntry: () => Promise<AutomaticTimeLogInput | undefined>,
    notifyError: ErrorNotifier,
  ): void {
    activity.enqueue(
      createEntry,
      (entry) => this.ledger.recordAutomatic(entry),
      () => {
        this.lastErrorMessage = undefined;
      },
      (error) => this.reportError(error, notifyError),
    );
  }

  private async humanEntry(
    settlement: Settlement,
    repository: RepositoryLookup,
    sourceStartedAtMs: number,
  ): Promise<AutomaticTimeLogInput | undefined> {
    const resolvedRepository = await repository;
    if (resolvedRepository === undefined) return undefined;

    const stateBeforeSettlement = settlement.stateBeforeSettlement;
    return createAutomaticTimeLogEntry({
      nowMs: settlement.nowMs,
      repository: resolvedRepository,
      sessionId: settlement.sessionId,
      sourceStartedAtMs,
      activity: stateBeforeSettlement.activity,
      narrative: stateBeforeSettlement.narrative,
      workItem: stateBeforeSettlement.workItem,
      gitContext: stateBeforeSettlement.gitContext,
      workItemAttribution: stateBeforeSettlement.workItemAttribution,
      activityStartedAtMs: stateBeforeSettlement.activityStartedAtMs,
      stateBeforeSettlement,
      settledState: settlement.settledState,
    });
  }

  private async agentEntry(
    sessionId: string,
    interval: AgentInterval,
    endAtMs: number,
  ): Promise<AutomaticTimeLogInput | undefined> {
    if (interval.startAtMs >= endAtMs) return undefined;

    const repository = await interval.repository;
    if (repository === undefined) return undefined;

    const { attribution, startAtMs } = interval;
    const workItemAttribution =
      attribution?.workItemAttribution
      ?? (attribution?.workItem === undefined ? "unassigned" : "legacy_unknown");
    return {
      sourceKind: "agent_turn_elapsed",
      project: repository.project,
      repositoryId: repository.repositoryId,
      ...(repository.repositoryIdentity === undefined
        ? {}
        : { repositoryIdentity: repository.repositoryIdentity }),
      sessionId,
      ...(attribution?.activity === undefined ? {} : { activity: attribution.activity }),
      ...(attribution?.narrative === undefined ? {} : { narrative: attribution.narrative }),
      ...(attribution?.workItem === undefined ? {} : { workItem: attribution.workItem }),
      ...(attribution?.gitContext === undefined ? {} : { gitContext: attribution.gitContext }),
      workItemAttribution,
      sourceKey: `${sessionId}:${repository.repositoryId}:${startAtMs}:agent:${workItemAttribution}:${workItemKey(attribution?.workItem)}:${gitContextKey(attribution?.gitContext)}`,
      startAtMs,
      endAtMs,
    };
  }

  private sessionActivityFor(sessionId: string): SessionActivity {
    const existingActivity = this.sessionActivities.get(sessionId);
    if (existingActivity !== undefined) return existingActivity;

    const activity = new SessionActivity();
    this.sessionActivities.set(sessionId, activity);
    return activity;
  }

  private reportError(error: unknown, notifyError: ErrorNotifier): void {
    const message = errorMessage(error);
    if (this.lastErrorMessage === message) return;

    this.lastErrorMessage = message;
    notifyError(message);
  }

  repositoryFor(cwd: string): RepositoryLookup {
    const cachedRepository = this.repositoryLookups.get(cwd);
    if (cachedRepository !== undefined) return cachedRepository;

    const repository = resolveGitRepository(cwd).catch(() => undefined);
    this.repositoryLookups.set(cwd, repository);
    void repository.then((resolvedRepository) => {
      if (
        resolvedRepository === undefined &&
        this.repositoryLookups.get(cwd) === repository
      ) {
        this.repositoryLookups.delete(cwd);
      }
    });
    return repository;
  }
}

function sameAttribution(
  previous: TimeLogAttribution | undefined,
  next: TimeLogAttribution,
): boolean {
  return (
    previous?.activity === next.activity &&
    previous?.narrative?.text === next.narrative?.text &&
    previous?.narrative?.source === next.narrative?.source &&
    previous?.workItemAttribution === next.workItemAttribution &&
    workItemKey(previous?.workItem) === workItemKey(next.workItem) &&
    gitContextKey(previous?.gitContext) === gitContextKey(next.gitContext)
  );
}

class SessionActivity {
  private readonly pendingEntries = new Map<string, AutomaticTimeLogInput>();
  private writeQueue: Promise<void> = Promise.resolve();

  humanAnchor?: HumanAnchor;
  agentAttribution?: TimeLogAttribution;
  agentInterval?: AgentInterval;

  enqueue(
    createEntry: () => Promise<AutomaticTimeLogInput | undefined>,
    persist: (entry: AutomaticTimeLogInput) => Promise<unknown>,
    onSuccess: () => void,
    onError: (error: unknown) => void,
  ): void {
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        const entry = await createEntry();
        if (entry !== undefined) {
          this.remember(entry);
          await this.persistPendingEntries(persist);
        }
        onSuccess();
      } catch (error) {
        onError(error);
      }
    });
  }

  async flush(
    persist: (entry: AutomaticTimeLogInput) => Promise<unknown>,
    onSuccess: () => void,
    onError: (error: unknown) => void,
  ): Promise<void> {
    await this.writeQueue;

    try {
      await this.persistPendingEntries(persist);
      onSuccess();
    } catch (error) {
      onError(error);
    }
  }

  private remember(entry: AutomaticTimeLogInput): void {
    const previousEntry = this.pendingEntries.get(entry.sourceKey);
    this.pendingEntries.set(
      entry.sourceKey,
      previousEntry === undefined
        ? entry
        : {
            ...entry,
            startAtMs: Math.min(previousEntry.startAtMs, entry.startAtMs),
            endAtMs: Math.max(previousEntry.endAtMs, entry.endAtMs),
          },
    );
  }

  private async persistPendingEntries(
    persist: (entry: AutomaticTimeLogInput) => Promise<unknown>,
  ): Promise<void> {
    for (const [sourceKey, entry] of this.pendingEntries) {
      await persist(entry);
      this.pendingEntries.delete(sourceKey);
    }
  }
}
