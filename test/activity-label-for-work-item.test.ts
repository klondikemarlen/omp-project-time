import assert from "node:assert/strict"
import test from "node:test"

import type { WorkItem } from "../src/time-log/domain/work-item.js"

import { activityLabelForWorkItem } from "../src/extension/activity-label-for-work-item.js"

test("when a work item includes a repository identity, labels only the issue number", () => {
  // Arrange
  const workItem: WorkItem = {
    kind: "issue",
    number: 134,
    repository: "github.com/example/internal-repository",
    source: "user_provided",
  }

  // Act
  const activity = activityLabelForWorkItem(workItem)

  // Assert
  assert.equal(activity, "Issue 134")
})

test("when a Jira key exceeds the activity limit, omits the label instead of truncating the key", () => {
  // Arrange
  const workItem: WorkItem = {
    kind: "jira",
    key: `${"X".repeat(47)}-42`,
    source: "user_provided",
  }

  // Act
  const activity = activityLabelForWorkItem(workItem)

  // Assert
  assert.equal(activity, undefined)
})
