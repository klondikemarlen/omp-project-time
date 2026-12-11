import { execFileSync } from "node:child_process"

import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses"
import { getBundledModel } from "@oh-my-pi/pi-catalog/models"
import { CODEX_BASE_URL } from "@oh-my-pi/pi-catalog/wire/codex"
import { getCodexClientVersion } from "@oh-my-pi/pi-catalog/wire/codex-version"

import type { ActivityAttempt, ActivityTokenUsage } from "@/activity-usage/usage.js"

const ollamaEndpoint = "http://127.0.0.1:11434"
const ollamaModel = "qwen3:1.7b"
const codexProvider = "openai-codex"
const codexModel = "gpt-6.2-sol"
const codexSelector = `${codexProvider}/${codexModel}`
const codexSetupErrorStatuses = new Set([400, 401, 402, 403, 404, 429])
const codexDiagnosticCodes: Record<string, true> = {
  insufficient_quota: true,
  invalid_api_key: true,
  model_not_found: true,
  model_not_supported: true,
  rate_limit_exceeded: true,
}
const codexDiagnosticParameters: Record<string, true> = {
  client_metadata: true,
  max_output_tokens: true,
  "reasoning.context": true,
  "reasoning.effort": true,
  "text.verbosity": true,
}

export type ActivityField = ActivityAttempt["field"]
export type EvaluationRequest = { instructions: string; prompt: string; field: ActivityField }
export type EvaluationAttempt = {
  outcome: ActivityAttempt["outcome"]
  dispatched: boolean
  text?: string
  usage?: ActivityTokenUsage
  diagnostic?: string
  stopRemaining?: boolean
}
export type EvaluationProvider = {
  provider: string
  model: string
  runtime?: string
  clientVersion?: string
  modelDigest?: string
  complete(request: EvaluationRequest): Promise<EvaluationAttempt>
}
export type ProviderSetup = EvaluationProvider | { unavailable: string }

export const outputLimits = {
  label: { ollamaTokens: 32, codexBytes: 96 },
  narrative: { ollamaTokens: 112, codexBytes: 480 },
}
export const timeoutsMs = { ollama: 15_000, codex: 15_000 }

export async function prepareOllama(): Promise<ProviderSetup> {
  try {
    const { models } = await readOllamaMetadata("/api/tags")
    const installed = models?.find((model) => model.name === ollamaModel)
    if (installed === undefined) return { unavailable: "local_model_not_installed" }

    const { version } = await readOllamaMetadata("/api/version")
    return {
      provider: "ollama",
      model: ollamaModel,
      runtime: version?.match(/^\d+\.\d+\.\d+$/)?.[0],
      modelDigest: installed.digest?.match(/^[\da-f]{64}$/u)?.[0],
      complete: completeOllama,
    }
  } catch {
    return { unavailable: "local_service_unavailable" }
  }
}

export function prepareCodex(): ProviderSetup {
  if (process.env.PI_REQ_DEBUG === "1" || process.env.PI_CODEX_DEBUG) {
    return { unavailable: "request_debug_enabled" }
  }

  const model = getBundledModel<"openai-codex-responses">(codexProvider, codexModel)
  if (model?.api !== "openai-codex-responses" || (model.requestModelId ?? model.id) !== codexModel) {
    return { unavailable: "codex_sdk_model_unavailable" }
  }

  try {
    const listing = runOmp(["models", codexProvider, "--json", "--no-extensions"])
    const { models } = JSON.parse(listing) as { models: { selector: string; thinking?: string[] }[] }
    const listed = models.find((entry) => entry.selector === codexSelector)
    if (!listed?.thinking?.includes("low")) return { unavailable: "configured_codex_model_unavailable" }
  } catch {
    return { unavailable: "codex_catalog_unavailable" }
  }

  let apiKey: string
  let runtime: string | undefined
  try {
    // OMP resolves the configured credential; it stays in child stdout and memory only.
    apiKey = runOmp(["token", codexProvider]).trim()
    if (!apiKey || /\s/u.test(apiKey)) return { unavailable: "codex_auth_unavailable" }

    runtime = runOmp(["--version"]).trim().match(/^omp\/\d+\.\d+\.\d+(?:-[\w.-]+)?$/u)?.[0]
  } catch {
    return { unavailable: "codex_auth_unavailable" }
  }

  const clientVersion = getCodexClientVersion().match(/^\d+\.\d+\.\d+$/u)?.[0]
  return {
    provider: codexProvider,
    model: codexModel,
    runtime,
    clientVersion,
    async complete(request) {
      const signal = AbortSignal.timeout(timeoutsMs.codex)
      const abort = new AbortController()
      let dispatched = false
      let usage: ActivityTokenUsage | undefined
      let diagnostic: string | undefined
      let stopRemaining = false
      let visibleBytes = 0

      try {
        const stream = streamOpenAICodexResponses(model, {
          systemPrompt: [request.instructions],
          messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
        }, {
          apiKey,
          reasoning: "low",
          reasoningSummary: null,
          textVerbosity: "low",
          preferWebsockets: false,
          codexSseMaxAttempts: 1,
          signal: AbortSignal.any([signal, abort.signal]),
          fetch: async (url, options) => {
            // The SDK retries internally. Allow exactly one actual POST per field/example.
            if (dispatched || url !== `${CODEX_BASE_URL}/codex/responses` || options?.method !== "POST") {
              abort.abort()
              throw new Error("Blocked Codex dispatch")
            }
            options.signal?.throwIfAborted()
            dispatched = true

            let response: Response
            try {
              response = await fetch(url, { ...options, redirect: "error" })
            } catch {
              diagnostic = "network_error"
              abort.abort()
              throw new Error("Codex dispatch failed")
            }
            if (!response.ok) {
              diagnostic = await codexHttpDiagnostic(response)
              stopRemaining = codexSetupErrorStatuses.has(response.status)
              // Do not let the SDK persist its automatic HTTP 400/413 request dump.
              abort.abort()
              throw new Error("Codex rejected the evaluation request")
            }
            return response
          },
          onSseEvent: ({ data }) => {
            if (!data.startsWith("{")) return

            const event = JSON.parse(data) as CodexUsageEvent
            const reportedUsage = event.response?.usage
            if (reportedUsage == null) return

            usage = {
              input: reportedUsage.input_tokens,
              output: reportedUsage.output_tokens,
              cacheRead: reportedUsage.input_tokens_details?.cached_tokens,
            }
          },
        })

        for await (const event of stream) {
          if (event.type !== "text_delta") continue

          visibleBytes += Buffer.byteLength(event.delta)
          if (visibleBytes > outputLimits[request.field].codexBytes) {
            diagnostic = "visible_output_limit"
            abort.abort()
          }
        }

        const reply = await stream.result()
        if (signal.aborted) return { outcome: "timeout", dispatched, usage, diagnostic, stopRemaining }
        if (diagnostic || reply.stopReason !== "stop") {
          return { outcome: "error", dispatched, usage, diagnostic: diagnostic ?? "provider_error", stopRemaining }
        }
        let text = ""
        for (const content of reply.content) {
          if (content.type === "text") text += content.text
        }
        if (Buffer.byteLength(text) > outputLimits[request.field].codexBytes) {
          return { outcome: "error", dispatched, usage, diagnostic: "visible_output_limit" }
        }
        return { outcome: "success", dispatched, usage, text }
      } catch {
        return { outcome: signal.aborted ? "timeout" : "error", dispatched, usage, diagnostic, stopRemaining }
      }
    },
  }
}

async function codexHttpDiagnostic(response: Response): Promise<string> {
  const diagnostic = `http_${response.status}`
  try {
    if (!response.headers.get("content-type")?.startsWith("application/json")) {
      await response.body?.cancel()
      return diagnostic
    }

    const body = await response.json() as { detail?: string; error?: { code?: string; message?: string } }
    const code = body.error?.code
    if (code !== undefined && Object.hasOwn(codexDiagnosticCodes, code)) return `${diagnostic}:${code}`

    const message = body.error?.message ?? body.detail
    if (typeof message !== "string") return diagnostic
    if (/client version|update (?:your )?codex|upgrade (?:your )?codex/iu.test(message)) {
      return `${diagnostic}:client_version`
    }
    const parameter = message.match(/unsupported parameter:\s*['"]?([\w.]+)/iu)?.[1]
    if (parameter !== undefined && Object.hasOwn(codexDiagnosticParameters, parameter)) {
      return `${diagnostic}:unsupported_parameter:${parameter}`
    }
  } catch {
    // Unrecognized error data is never returned or logged.
  }
  return diagnostic
}

async function completeOllama({ instructions, prompt, field }: EvaluationRequest): Promise<EvaluationAttempt> {
  const signal = AbortSignal.timeout(timeoutsMs.ollama)
  try {
    const response = await fetch(`${ollamaEndpoint}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      redirect: "error",
      body: JSON.stringify({
        model: ollamaModel,
        stream: false,
        think: false,
        messages: [{ role: "system", content: instructions }, { role: "user", content: prompt }],
        options: { num_predict: outputLimits[field].ollamaTokens, temperature: 0, seed: 165 },
      }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return { outcome: "error", dispatched: true, diagnostic: `http_${response.status}` }
    }

    const reply = await response.json() as {
      done: boolean
      done_reason?: string
      message?: { content?: string }
      prompt_eval_count?: number
      eval_count?: number
    }
    const usage = { input: reply.prompt_eval_count, output: reply.eval_count }
    if (!reply.done || reply.done_reason === "length") {
      return { outcome: "error", dispatched: true, usage, diagnostic: "incomplete_output" }
    }
    return { outcome: "success", dispatched: true, usage, text: reply.message?.content }
  } catch {
    return { outcome: signal.aborted ? "timeout" : "error", dispatched: true }
  }
}

type CodexUsageEvent = {
  response?: {
    usage?: {
      input_tokens?: number
      output_tokens?: number
      input_tokens_details?: { cached_tokens?: number }
    }
  }
}

async function readOllamaMetadata(path: string): Promise<{
  version?: string
  models?: { name: string; digest?: string }[]
}> {
  const response = await fetch(`${ollamaEndpoint}${path}`, { signal: AbortSignal.timeout(3_000), redirect: "error" })
  if (!response.ok) throw new Error("Ollama metadata unavailable")

  return await response.json()
}

function runOmp(args: string[]): string {
  return execFileSync("omp", args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] })
}
