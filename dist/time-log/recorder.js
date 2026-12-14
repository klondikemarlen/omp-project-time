import { errorMessage } from "../utils/error-message.js";
import { createAutomaticTimeLogEntry } from "../time-log/domain/create-automatic-entry.js";
import { TimeLogLedger } from "../time-log/infrastructure/ledger.js";
import { workItemKey } from "../time-log/domain/work-item.js";
import { gitContextKey } from "../time-log/domain/git-context.js";
import { resolveGitRepository } from "../infrastructure/git-repository.js";

export class AutomaticTimeLogRecorder {
  lastErrorMessage;

  ledger;

  repositoryLookups = new Map();

  sessionActivities = new Map();

  constructor(databasePath, legacyJsonPath) {
    this.ledger = new TimeLogLedger(databasePath, legacyJsonPath);
  }

  recordHumanPromptStart(sessionId, cwd, startAtMs) {
    this.sessionActivityFor(sessionId).humanAnchor = {
      repository: this.repositoryFor(cwd),
      startAtMs,
    };
  }

  recordHumanRepository(sessionId, cwd) {
    const anchor = this.sessionActivities.get(sessionId)?.humanAnchor;
    if (anchor === undefined) return;
    anchor.repository = this.repositoryFor(cwd);
  }

  recordSettlement(settlement, notifyError) {
    const { stateBeforeSettlement, settledState } = settlement;
    if (
      stateBeforeSettlement.activeStartAtMs === undefined ||
      stateBeforeSettlement.activeUntilMs === undefined ||
      settledState.activeMilliseconds <=
        stateBeforeSettlement.activeMilliseconds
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

  agentAttributionFor(sessionId) {
    return this.sessionActivities.get(sessionId)?.agentAttribution;
  }

  recordAgentStart(sessionId, cwd, startAtMs, options) {
    const activity = this.sessionActivityFor(sessionId);
    if (
      options?.continuation === true &&
      activity.agentInterval !== undefined
    ) {
      return;
    }
    activity.agentInterval = {
      attribution: activity.agentAttribution,
      repository: this.repositoryFor(cwd),
      startAtMs,
    };
  }

  recordAgentActivity(sessionId, cwd, atMs, attribution, notifyError) {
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

  async openAgentInterval(sessionId) {
    const interval = this.sessionActivities.get(sessionId)?.agentInterval;
    if (interval === undefined) return undefined;
    const repository = await interval.repository;
    if (repository === undefined) return undefined;
    return {
      project: repository.project,
      startAtMs: interval.startAtMs,
    };
  }

  recordAgentTurnEnd(sessionId, endAtMs, notifyError) {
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

  async drain(sessionId, notifyError) {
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

  async flush(sessionId, notifyError) {
    await this.drain(sessionId, notifyError);
    this.sessionActivities.delete(sessionId);
  }

  async entries() {
    return this.ledger.entries();
  }

  async entriesForSessionAndProject(sessionId, project) {
    return this.ledger.entriesForSessionAndProject(sessionId, project);
  }

  async storageBytes() {
    return this.ledger.storageBytes();
  }

  async pruneEntriesEndingAtOrBefore(cutoffAtMs, dryRun) {
    return this.ledger.pruneEntriesEndingAtOrBefore(cutoffAtMs, dryRun);
  }

  projectNames() {
    return this.ledger.projectNames();
  }

  enqueue(activity, createEntry, notifyError) {
    activity.enqueue(
      createEntry,
      (entry) => this.ledger.recordAutomatic(entry),
      () => {
        this.lastErrorMessage = undefined;
      },
      (error) => this.reportError(error, notifyError),
    );
  }

  async humanEntry(settlement, repository, sourceStartedAtMs) {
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

  async agentEntry(sessionId, interval, endAtMs) {
    if (interval.startAtMs >= endAtMs) return undefined;
    const repository = await interval.repository;
    if (repository === undefined) return undefined;
    const { attribution, startAtMs } = interval;
    const workItemAttribution =
      attribution?.workItemAttribution ??
      (attribution?.workItem === undefined ? "unassigned" : "legacy_unknown");
    return {
      sourceKind: "agent_turn_elapsed",
      project: repository.project,
      repositoryId: repository.repositoryId,
      ...(repository.repositoryIdentity === undefined
        ? {}
        : { repositoryIdentity: repository.repositoryIdentity }),
      sessionId,
      ...(attribution?.activity === undefined
        ? {}
        : { activity: attribution.activity }),
      ...(attribution?.narrative === undefined
        ? {}
        : { narrative: attribution.narrative }),
      ...(attribution?.workItem === undefined
        ? {}
        : { workItem: attribution.workItem }),
      ...(attribution?.gitContext === undefined
        ? {}
        : { gitContext: attribution.gitContext }),
      workItemAttribution,
      sourceKey: `${sessionId}:${repository.repositoryId}:${startAtMs}:agent:${workItemAttribution}:${workItemKey(attribution?.workItem)}:${gitContextKey(attribution?.gitContext)}`,
      startAtMs,
      endAtMs,
    };
  }

  sessionActivityFor(sessionId) {
    const existingActivity = this.sessionActivities.get(sessionId);
    if (existingActivity !== undefined) return existingActivity;
    const activity = new SessionActivity();
    this.sessionActivities.set(sessionId, activity);
    return activity;
  }

  reportError(error, notifyError) {
    const message = errorMessage(error);
    if (this.lastErrorMessage === message) return;
    this.lastErrorMessage = message;
    notifyError(message);
  }

  repositoryFor(cwd) {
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

function sameAttribution(previous, next) {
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
  pendingEntries = new Map();

  writeQueue = Promise.resolve();

  humanAnchor;

  agentAttribution;

  agentInterval;

  enqueue(createEntry, persist, onSuccess, onError) {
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

  async flush(persist, onSuccess, onError) {
    await this.writeQueue;
    try {
      await this.persistPendingEntries(persist);
      onSuccess();
    } catch (error) {
      onError(error);
    }
  }

  remember(entry) {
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

  async persistPendingEntries(persist) {
    for (const [sourceKey, entry] of this.pendingEntries) {
      await persist(entry);
      this.pendingEntries.delete(sourceKey);
    }
  }
}
