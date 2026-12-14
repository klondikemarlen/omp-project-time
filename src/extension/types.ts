import type { ProjectTimeConfig } from "@/config/project-time-config.js"
import type { GitContextResolver } from "@/infrastructure/git-context.js"

export type SessionHeaderLike = {
  parentSession?: unknown
}
export type SessionEntryLike = {
  type?: unknown
  customType?: unknown
  data?: unknown
}

export type SessionManagerLike = {
  getSessionId(): string
  getHeader(): SessionHeaderLike | null
  getEntries(): SessionEntryLike[]
  getSessionName?: () => string
  getBranch?: () => SessionEntryLike[]
}

export type ThemeLike = {
  fg(color: string, text: string): string
}

export type UiLike = {
  notify(message: string, type?: "info" | "warning" | "error"): void
  setWidget?(key: string, content: readonly string[] | undefined): void
  setStatus(key: string, text: string | undefined): void
  theme: ThemeLike
}

export type ExtensionContext = {
  cwd: string
  ui: UiLike
  sessionManager: SessionManagerLike
}

export type CommandCompletion = {
  value: string
  label: string
  description?: string
}

export type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void>

export type InputEvent = {
  type: "input"
  source: "interactive" | "rpc" | "extension"
  text: string
  images?: readonly unknown[]
}

export type InputHandler = (event: InputEvent, ctx: ExtensionContext) => Promise<void>

export type BeforeAgentStartHandler = (
  event: { prompt: string },
  ctx: ExtensionContext,
) => Promise<void>

export type SessionHandler = (
  event: { reason?: string },
  ctx: ExtensionContext,
) => Promise<void>

type TurnHandler<Type extends "turn_start" | "turn_end"> = (
  event: { type: Type },
  ctx: ExtensionContext,
) => Promise<void>

export type AgentRunHandler = (
  event: { type: "agent_start" | "agent_end"; willContinue?: boolean },
  ctx: ExtensionContext,
) => Promise<void>

export const PROJECT_TIME_LIVE_REQUEST_EVENT = "omp-project-time:live-request"
export const PROJECT_TIME_LIVE_EVENT = "omp-project-time:live"

export type ProjectTimeLiveRequest = {
  sessionId: string
  presentation?: "worklog"
}

export type ProjectTimeLiveSnapshot = {
  version: 1
  sessionId: string
  project?: string
  humanMilliseconds?: number
  agentMilliseconds?: number
  todayHumanMilliseconds?: number
  todayAgentMilliseconds?: number
  dayStartAtMs?: number
  activity?: string
  humanActive: boolean
  agentActive: boolean
  observedAtMs: number
}

type ExtensionEventBus = {
  emit(channel: string, data: unknown): void
  on(channel: string, handler: (data: unknown) => void): () => void
}

export type ExtensionApi = {
  events: ExtensionEventBus
  pi?: { settings?: Record<string, unknown> }
  registerCommand(
    name: string,
    options: {
      description?: string
      getArgumentCompletions?: (argumentPrefix: string) => CommandCompletion[] | null
      handler: CommandHandler
    },
  ): void
  on(event: "session_start", handler: SessionHandler): void
  on(event: "session_switch", handler: SessionHandler): void
  on(event: "input", handler: InputHandler): void
  on(event: "before_agent_start", handler: BeforeAgentStartHandler): void
  on(event: "turn_start", handler: TurnHandler<"turn_start">): void
  on(event: "turn_end", handler: TurnHandler<"turn_end">): void
  on(event: "agent_start", handler: AgentRunHandler): void
  on(event: "agent_end", handler: AgentRunHandler): void
  on(event: "session_shutdown", handler: SessionHandler): void
  appendEntry(customType: string, data?: unknown): void
}

export type ConfigLoader = (cwd: string) => Promise<ProjectTimeConfig>

export type ExtensionOptions = {
  loadConfig?: ConfigLoader
  now?: () => Date
  prepareLocalData?: () => Promise<void>
  timeLogPath?: string
  gitContextResolver?: Pick<GitContextResolver, "resolve">
}
