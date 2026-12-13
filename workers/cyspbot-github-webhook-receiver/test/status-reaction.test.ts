import { describe, expect, it } from "vitest";

import { classifyStatusReactionJob } from "../src/github-webhooks/status-reaction.ts";

const matchingPayload = {
  action: "created",
  comment: {
    body: "/cyspbot status",
    id: 42,
  },
  repository: {
    name: "cyspbot",
    owner: {
      login: "chikachow",
    },
  },
};

describe("GitHub status reaction classification", () => {
  it.each([
    [
      "a command with arguments",
      { ...matchingPayload, comment: { body: "/cyspbot status now", id: 42 } },
    ],
    ["a quoted command", { ...matchingPayload, comment: { body: "> /cyspbot status", id: 42 } }],
    ["a non-text comment", { ...matchingPayload, comment: { body: null, id: 42 } }],
    ["a different action", { ...matchingPayload, action: "edited" }],
    ["a different comment", { ...matchingPayload, comment: { body: "/cyspbot help", id: 42 } }],
    ["a missing repository", { ...matchingPayload, repository: null }],
    [
      "a missing repository owner",
      { ...matchingPayload, repository: { name: "cyspbot", owner: null } },
    ],
    [
      "an invalid comment id",
      { ...matchingPayload, comment: { ...matchingPayload.comment, id: 0 } },
    ],
    [
      "an invalid repository owner",
      {
        ...matchingPayload,
        repository: { name: "cyspbot", owner: { login: "" } },
      },
    ],
    [
      "an invalid repository name",
      { ...matchingPayload, repository: { name: "", owner: { login: "chikachow" } } },
    ],
  ])("ignores %s", (_name, payload) => {
    expect(classifyStatusReactionJob("issue_comment", "delivery-123", payload)).toBeUndefined();
  });

  it("ignores a matching payload under a different event", () => {
    expect(classifyStatusReactionJob("issues", "delivery-123", matchingPayload)).toBeUndefined();
  });

  it("does not enqueue an empty delivery id", () => {
    expect(classifyStatusReactionJob("issue_comment", " ", matchingPayload)).toBeUndefined();
  });

  it("projects only job fields from a matching payload with extensions", () => {
    const name = "repo.name";
    const job = classifyStatusReactionJob("issue_comment", "delivery-123", {
      ...matchingPayload,
      installation: { id: 123 },
      comment: { ...matchingPayload.comment, url: "private" },
      repository: { name, owner: { login: "owner", id: 1 }, private: true },
    });
    expect(job).toEqual({
      commentId: 42,
      deliveryId: "delivery-123",
      kind: "github.issue-comment.status-reaction",
      repository: { owner: "owner", name },
      version: 1,
    });
  });
});
