import { describe, expect, it } from "vitest";

import { parseGitHubIssueCommentStatusReactionJob } from "@cyspbot/github-webhook-jobs";

const job = {
  commentId: 42,
  deliveryId: "delivery-123",
  kind: "github.issue-comment.status-reaction",
  repository: { name: "cyspbot", owner: "chikachow" },
  version: 1,
};

describe("GitHub webhook jobs", () => {
  it.each([1, 42, Number.MAX_SAFE_INTEGER])("preserves comment ID %s", (commentId) => {
    const input = { ...job, repository: { ...job.repository }, commentId };
    expect(parseGitHubIssueCommentStatusReactionJob(input)).toEqual({ ...job, commentId });
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "42", null])(
    "rejects invalid comment ID %j",
    (commentId) => {
      expect(parseGitHubIssueCommentStatusReactionJob({ ...job, commentId })).toBeUndefined();
    },
  );

  it.each([
    "",
    ".",
    "..",
    "repo/name",
    "repo\\name",
    "repo?name",
    "repo#name",
    "repo\u0001name",
    "\u001f",
    "\u007f",
    "x".repeat(101),
    "\ud800",
    "\udfff",
  ])("rejects invalid repository part %j in either position", (part) => {
    for (const repository of [
      { owner: part, name: "repo" },
      { owner: "owner", name: part },
    ]) {
      expect(parseGitHubIssueCommentStatusReactionJob({ ...job, repository })).toBeUndefined();
    }
  });

  it.each([
    ".github",
    "...",
    "%2e",
    "caf\u00e9",
    "\ud83d\udc40",
    "repo.name",
    "repo-name",
    "repo_name",
    "x".repeat(100),
  ])("preserves an encodable repository part without normalizing it: %j", (part) => {
    const input = { ...job, repository: { owner: part, name: part } };
    expect(parseGitHubIssueCommentStatusReactionJob(input)).toEqual({
      ...job,
      repository: { owner: part, name: part },
    });
  });

  it("does not substitute a non-enumerable expected property for an extra property", () => {
    const input = { ...job, unexpected: true };
    Object.defineProperty(input, "deliveryId", { enumerable: false });
    expect(parseGitHubIssueCommentStatusReactionJob(input)).toBeUndefined();
  });

  it.each([
    ["an unknown kind", { kind: "github.issue-comment.other" }],
    ["an unknown version", { version: 2 }],
    ["an extra property", { unexpected: true }],
    ["an extra repository property", { repository: { ...job.repository, id: 1 } }],
    ["a missing repository name", { repository: { owner: "owner" } }],
    ["an empty delivery id", { deliveryId: " " }],
  ])("rejects %s", (_name, override) => {
    expect(parseGitHubIssueCommentStatusReactionJob({ ...job, ...override })).toBeUndefined();
  });
});
