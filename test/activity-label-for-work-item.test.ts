import assert from "node:assert/strict"
import test from "node:test"

import { activityLabelForWorkItem } from "../src/extension/activity-label-for-work-item.js"

test("a work-item label never copies the repository identity", () => {
  const activity = activityLabelForWorkItem({
    kind: "issue",
    number: 134,
    repository: "github.com/example/internal-repository",
    source: "user_provided",
  })

  assert.equal(activity, "Issue 134")
})

test("a Jira key exceeding the activity limit is not truncated into a different key", () => {
  const activity = activityLabelForWorkItem({
    kind: "jira",
    key: `${"X".repeat(47)}-42`,
    source: "user_provided",
  })

  assert.equal(activity, undefined)
})
