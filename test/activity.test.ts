import assert from "node:assert/strict"
import test from "node:test"

import { MAX_ACTIVITY_LENGTH, parseActivityLabel } from "../src/time-log/domain/activity.js"

test("when parsing recorded activities, accepts only concise labels", () => {
  // Arrange
  const nonBmpLetters = "\u{10400}".repeat(MAX_ACTIVITY_LENGTH)
  const labels = [
    "Code Review",
    "release-prep",
    "Review #84",
    "src/report.ts",
    "x".repeat(MAX_ACTIVITY_LENGTH + 1),
    nonBmpLetters,
    `${nonBmpLetters}\u{10400}`,
  ]

  // Act
  const activities = labels.map(parseActivityLabel)

  // Assert
  assert.deepEqual(activities, [
    "Code Review",
    "release-prep",
    undefined,
    undefined,
    undefined,
    nonBmpLetters,
    undefined,
  ])
})
