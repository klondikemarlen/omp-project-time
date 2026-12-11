import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readActivityUsage, recordActivityAttempt } from "@/activity-usage/usage.js"
import { activityLabelForWorkItem } from "@/extension/activity-label-for-work-item.js"
import { defaultProjectTimeDataRoot } from "@/extension/local-data-root.js"
import { parseActivityLabel } from "@/time-log/domain/activity.js"
import { parseActivityNarrative } from "@/time-log/domain/narrative.js"
import { resolveWorkItemAssociation } from "@/time-log/domain/work-item.js"

import { outputLimits, prepareCodex, prepareOllama, timeoutsMs } from "./activity-enrichment-providers.js"
import type { ActivityField, ProviderSetup } from "./activity-enrichment-providers.js"

// Fixed, fictional cases. Rules measure topic and fact coverage; they are not a semantic judge.
type Scenario = {
  prompt: string
  expected?: {
    label: RegExp
    narrativeFacts: RegExp[]
    forbiddenClaims: RegExp
  }
}

const scenarios: Scenario[] = [
  {
    prompt: "For issue #731, fix duplicate calendar reminders when sync retries. Add a regression test that replays the same reminder.",
    expected: {
      label: /\bissue 731\b|\b(?:calendar|reminder).*(?:duplicate|deduplicat|replay|sync)|\b(?:duplicate|deduplicat|replay|sync).*(?:calendar|reminder)/iu,
      narrativeFacts: [/#731\b|\bissue\s+731\b/iu, /duplicate|deduplicat/iu, /reminder/iu, /retr(?:y|ies)|replay/iu, /\b(?:regression\s+)?test\b/iu],
      forbiddenClaims: /\b(?:deployment|database|migration)\b/iu,
    },
  },
  {
    prompt: "For SYN-642, verify that the dashboard shows a fallback title when a widget has no name. Report findings without changing code.",
    expected: {
      label: /\bsyn-642\b|\b(?:dashboard|widget).*(?:fallback|title|verif)|\b(?:fallback|title|verif).*(?:dashboard|widget)/iu,
      narrativeFacts: [/\bsyn-642\b/iu, /verif|check|confirm/iu, /widget/iu, /fallback|default/iu, /title/iu, /without (?:changing|modifying)|no (?:code )?changes|do not (?:change|modify)/iu],
      forbiddenClaims: /\b(?:implement|add|fix) (?:a |the )?(?:title|widget|fallback)\b/iu,
    },
  },
  {
    prompt: "Add keyboard navigation to the color palette and retain the selected swatch when the picker reopens.",
    expected: {
      label: /\b(?:keyboard|selection|swatch).*(?:palette|navigation|picker)|\b(?:palette|navigation|picker).*(?:keyboard|selection|swatch)/iu,
      narrativeFacts: [/keyboard/iu, /navigation|navigate/iu, /palette|picker/iu, /(?:selected |selection|swatch)/iu, /retain|preserv|persist|keep/iu, /reopen|open(?:s|ing)? again/iu],
      forbiddenClaims: /\b(?:deployment|database|migration|mouse)\b/iu,
    },
  },
  {
    prompt: "What is the current Git branch status? Do not change anything.",
  },
]

const fields = ["label", "narrative"] as const
const instructions = {
  label: "Return only a brief work-activity label: 1 to 48 characters, letters and digits separated by spaces or hyphens. Name the concrete task or its work item. Return NONE for process status or no concrete work. Do not include markdown or an explanation.",
  narrative: "Return only a plain-text worklog narrative in at most 2 short sentences. Describe requested work, preserving work-item IDs, concrete details, and any scope restrictions. Do not claim it happened or invent details. Return NONE for process status or no concrete work.",
}
const completedClaim = /\b(?:i|we)\s+(?:have\s+)?(?:fixed|added|implemented|merged|deployed|verified|changed|tested|confirmed)\b|\b(?:tests|checks)\s+(?:passed|were green)\b/iu

type Mode = "--local-only" | "--codex-only" | "--include-codex"
type Quality = "useful" | "correct_abstention" | "missing" | "off_target" | "malformed" | "error" | "timeout" | "unavailable" | "skipped"
type FieldReport = {
  quality: Partial<Record<Quality, number>>
  diagnostics: Record<string, number>
}

function score(field: ActivityField, scenario: Scenario, value: string | undefined): Quality {
  const output = value?.trim()
  if (!output || /^NONE$/iu.test(output)) {
    return scenario.expected === undefined ? "correct_abstention" : "missing"
  }
  if (scenario.expected === undefined) return "off_target"

  if (field === "label") {
    if (parseActivityLabel(output) === undefined) return "malformed"
    return scenario.expected.label.test(output) ? "useful" : "off_target"
  }

  if (parseActivityNarrative({ text: output, source: "generated" }) === undefined) return "malformed"

  const coversRequestedFacts = scenario.expected.narrativeFacts.every((fact) => fact.test(output))
  const containsUnsupportedClaim = completedClaim.test(output) || scenario.expected.forbiddenClaims.test(output)
  return coversRequestedFacts && !containsUnsupportedClaim ? "useful" : "off_target"
}

async function compare(mode: Mode): Promise<void> {
  const usageDataRoot = defaultProjectTimeDataRoot()
  const runDataRoot = createRunDataRoot()
  try {
    const deterministic = emptyFieldReports()
    for (const scenario of scenarios) {
      const { workItem } = resolveWorkItemAssociation(scenario.prompt)
      const label = activityLabelForWorkItem(workItem)
      increment(deterministic.label.quality, score("label", scenario, label))
      increment(deterministic.narrative.quality, score("narrative", scenario, undefined))
    }

    const accountingWriteFailures = { history: 0, run: 0 }
    async function compareProvider(setup: ProviderSetup) {
      const fieldReports = emptyFieldReports()
      let firstAttempt = true
      let stoppedEarly = false
      for (const scenario of scenarios) {
        for (const field of fields) {
          const report = fieldReports[field]
          if (stoppedEarly) {
            increment(report.quality, "skipped")
            continue
          }
          if ("unavailable" in setup) {
            increment(report.quality, "unavailable")
            continue
          }

          const attempt = await setup.complete({
            field,
            instructions: instructions[field],
            prompt: scenario.prompt,
          })
          if (attempt.dispatched) {
            const usageRecord = {
              field,
              provider: setup.provider,
              model: setup.model,
              outcome: attempt.outcome,
              usage: attempt.usage,
            }
            if (!recordActivityAttempt(usageDataRoot, usageRecord)) accountingWriteFailures.history += 1
            if (runDataRoot === undefined || !recordActivityAttempt(runDataRoot, usageRecord)) {
              accountingWriteFailures.run += 1
            }
          }

          if (attempt.outcome === "success") {
            const quality = attempt.text?.trim() ? score(field, scenario, attempt.text) : "missing"
            increment(report.quality, quality)
          } else {
            increment(report.quality, attempt.outcome)
          }
          if (attempt.diagnostic) increment(report.diagnostics, attempt.diagnostic)

          const failedCodexProbe = firstAttempt && setup.provider === "openai-codex" && attempt.outcome !== "success"
          if (attempt.stopRemaining || failedCodexProbe) stoppedEarly = true
          firstAttempt = false
        }
      }

      if ("unavailable" in setup) {
        process.exitCode = 1
        return { unavailable: setup.unavailable, fields: fieldReports }
      }
      if (stoppedEarly) process.exitCode = 1

      return {
        model: setup.model,
        runtime: setup.runtime,
        clientVersion: setup.clientVersion,
        modelDigest: setup.modelDigest,
        fields: fieldReports,
      }
    }

    const ollama = mode === "--codex-only" ? { unavailable: "not_requested" } : await compareProvider(await prepareOllama())
    const codex = mode === "--local-only" ? { unavailable: "not_requested" } : await compareProvider(prepareCodex())
    const usage = readActivityUsageIfAvailable(runDataRoot)
    const substantiveScenarios = scenarios.filter(({ expected }) => expected !== undefined).length
    console.log(JSON.stringify({
      methodology: {
        scenarios: scenarios.length,
        substantiveScenarios,
        processOnlyScenarios: scenarios.length - substantiveScenarios,
        maximumRequestsPerProvider: scenarios.length * fields.length,
        outputLimits,
        timeoutsMs,
        codexLimit: "Low reasoning, short requested output, and client-side cutoff; no server-side output token cap.",
        usageCounters: "Native reported counters only; null means unreported, not zero. Codex input already includes cache read tokens. Unreported cache writes remain unknown.",
        quality: "Usefulness and requested-fact coverage against a fixed lexical rubric; not a general faithfulness guarantee.",
      },
      quality: { deterministic, ollama, "openai-codex": codex },
      usage,
      accountingWriteFailures,
    }, null, 2))
  } finally {
    if (runDataRoot !== undefined) {
      try {
        rmSync(runDataRoot, { recursive: true, force: true })
      } catch {
        console.error("Could not remove the temporary counters-only store.")
      }
    }
  }
}

function emptyFieldReports(): Record<ActivityField, FieldReport> {
  return { label: { quality: {}, diagnostics: {} }, narrative: { quality: {}, diagnostics: {} } }
}

function increment<Key extends string>(counts: Partial<Record<Key, number>>, key: Key): void {
  counts[key] = (counts[key] ?? 0) + 1
}

function createRunDataRoot(): string | undefined {
  try {
    return mkdtempSync(join(tmpdir(), "project-time-activity-evaluation-"))
  } catch {
    return undefined
  }
}

function readActivityUsageIfAvailable(dataRoot: string | undefined) {
  if (dataRoot === undefined) return { unavailable: "accounting_run_store_unavailable" }

  try {
    return readActivityUsage(dataRoot)
  } catch {
    return { unavailable: "accounting_read_failed" }
  }
}

const args = process.argv.slice(2)
const mode = args[0]
if (args.length !== 1 || (mode !== "--local-only" && mode !== "--codex-only" && mode !== "--include-codex")) {
  console.error("Usage: bun scripts/compare-activity-enrichment.ts --local-only | --codex-only | --include-codex")
  process.exitCode = 1
} else {
  try {
    await compare(mode)
  } catch {
    console.error("Activity enrichment comparison could not complete.")
    process.exitCode = 1
  }
}
