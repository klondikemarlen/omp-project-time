import { MAX_ACTIVITY_LENGTH } from "@/time-log/domain/activity.js"
import type { WorkItem } from "@/time-log/domain/work-item.js"

export function activityLabelForWorkItem(workItem: WorkItem | undefined): string | undefined {
  if (workItem === undefined) return undefined

  if (workItem.kind === "jira") {
    if (workItem.key.length > MAX_ACTIVITY_LENGTH) return undefined
    if (!/^[A-Z][A-Z0-9]+-[1-9]\d*$/u.test(workItem.key)) return undefined

    return workItem.key
  }

  if (!Number.isSafeInteger(workItem.number) || workItem.number <= 0) return undefined

  if (workItem.kind === "issue") return `Issue ${workItem.number}`

  return `PR ${workItem.number}`
}

export default activityLabelForWorkItem
