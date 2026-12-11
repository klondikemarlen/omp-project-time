import type { ActivityUsageReport } from "@/activity-usage/usage.js"

export function activityUsageText(report: ActivityUsageReport): string {
  if (report.totalAttempts === 0) {
    return "No enrichment attempts recorded. Passive time tracking does not call a model."
  }

  const noun = report.totalAttempts === 1 ? "attempt" : "attempts"
  const lines = [`Activity enrichment · ${report.totalAttempts} recorded ${noun}`]
  for (const { field, provider, model, outcomes, tokens } of report.groups) {
    lines.push(`${field} · ${provider}/${model} · ${outcomes.success} ok, ${outcomes.error} errors, ${outcomes.timeout} timeouts`)
    const metrics = Object.entries(tokens).map(([name, metric]) => {
      if (metric.reportedTotal === null) return `${name}: unknown`
      if (metric.unknownAttempts === 0) return `${name}: ${metric.reportedTotal}`
      return `${name}: ${metric.reportedTotal} reported (${metric.unknownAttempts} unknown)`
    })
    lines.push(metrics.join(" · "))
  }
  return lines.join("\n")
}

export default activityUsageText
