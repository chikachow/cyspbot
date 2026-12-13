import { describe, expect, it, vi } from "vitest";

import type { GitHubIssueCommentStatusReactionJob } from "@cyspbot/github-webhook-jobs";
import type { GitHubReactionDependencies } from "../src/github/reactions.ts";
import { createGitHubWebhookProcessorWorker } from "../src/worker.ts";
import type { TokenExchangeEnvironment } from "@cyspbot/token-exchange";

const job: GitHubIssueCommentStatusReactionJob = {
  commentId: 42,
  deliveryId: "delivery-123",
  kind: "github.issue-comment.status-reaction",
  repository: {
    name: "cyspbot",
    owner: "chikachow",
  },
  version: 1,
};

describe("cyspbot-github-webhook-processor", () => {
  it("uses the same encoded repository for the requested permissions and eyes reaction", async () => {
    const broker = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => void>();
    const env = createTokenExchangeEnvironment({ onBrokerRequest: broker });
    const fetch = vi.fn<GitHubReactionDependencies["fetch"]>(
      async () => new Response(null, { status: 201 }),
    );
    const message = createMessage({ ...job, repository: { owner: "café", name: "%2e" } });

    await invokeQueue(createGitHubWebhookProcessorWorker({ fetch }), [message], env);

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(broker).toHaveBeenCalledOnce();
    const [input, init] = broker.mock.calls[0]!;
    const form = new URLSearchParams(await new Request(input, init).text());
    expect(form.get("resource")).toBe("https://api.github.com/repos/caf%C3%A9/%252e");
    expect(form.get("scope")).toBe("issues:write pull_requests:write");

    expect(fetch).toHaveBeenCalledOnce();
    const reaction = new Request(...fetch.mock.calls[0]!);
    expect(reaction.url).toBe(
      "https://api.github.com/repos/caf%C3%A9/%252e/issues/comments/42/reactions",
    );
    expect(reaction.method).toBe("POST");
    expect(reaction.headers.get("authorization")).toBe("Bearer ghs_test_token");
    expect(reaction.headers.get("user-agent")).toBe("cyspbot-github-webhook-processor");
    await expect(reaction.json()).resolves.toEqual({ content: "eyes" });
  });

  it("preserves the validated repository and comment while Workload Identity Token issuance is pending", async () => {
    const issuing = Promise.withResolvers<void>();
    const issued = Promise.withResolvers<{ token: string }>();
    const incoming = { ...job, repository: { ...job.repository } };
    const message = createMessage(incoming);
    const brokerRequest = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => void>();
    const fetch = vi.fn<GitHubReactionDependencies["fetch"]>(
      async () => new Response(null, { status: 201 }),
    );
    const processing = invokeQueue(
      createGitHubWebhookProcessorWorker({ fetch }),
      [message],
      createTokenExchangeEnvironment({
        issuer: {
          issueToken: () => {
            issuing.resolve();
            return issued.promise;
          },
        },
        onBrokerRequest: brokerRequest,
      }),
    );
    await issuing.promise;
    incoming.commentId = 99;
    incoming.repository.owner = "changed-owner";
    incoming.repository.name = "changed-repository";
    expect(message.ack).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(brokerRequest).not.toHaveBeenCalled();
    issued.resolve({ token: "eyJ.test.workload.identity" });
    await processing;
    const requestBody = brokerRequest.mock.calls[0]?.[1]?.body;
    if (!(requestBody instanceof URLSearchParams))
      throw new TypeError("expected token request body");
    expect(requestBody.get("resource")).toBe("https://api.github.com/repos/chikachow/cyspbot");
    const reactionUrl = fetch.mock.calls[0]?.[0];
    if (!(reactionUrl instanceof URL)) throw new TypeError("expected reaction URL");
    expect(reactionUrl.href).toBe(
      "https://api.github.com/repos/chikachow/cyspbot/issues/comments/42/reactions",
    );
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  describe.each([200, 201])("GitHub %i", (status) => {
    it.each([
      ["rejects", () => Promise.reject(new Error("transport cancellation failed"))],
      ["stalls", () => new Promise<void>(() => undefined)],
    ] as const)("acknowledges even when body cancellation %s", async (_name, cancelBody) => {
      const cancel = vi.fn(cancelBody);
      const worker = createGitHubWebhookProcessorWorker({
        fetch: async () => new Response(new ReadableStream({ cancel }), { status }),
      });
      const message = createMessage(job);

      await invokeQueue(worker, [message], createTokenExchangeEnvironment());

      expect(cancel).toHaveBeenCalledOnce();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
    });
  });

  it.each([301, 302, 307, 308])("repeats the reaction POST after GitHub %s", async (status) => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const fetch = vi
      .fn<GitHubReactionDependencies["fetch"]>()
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), {
          status,
          headers: { location: "/repositories/123/issues/comments/42/reactions" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const message = createMessage(job);

    await invokeQueue(
      createGitHubWebhookProcessorWorker({ fetch }),
      [message],
      createTokenExchangeEnvironment(),
    );

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new Request(fetch.mock.calls[1]?.[0] ?? "https://unexpected.example").url).toBe(
      "https://api.github.com/repositories/123/issues/comments/42/reactions",
    );
    expect(fetch.mock.calls[1]?.[1]).toEqual(fetch.mock.calls[0]?.[1]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      redirect: "manual",
      body: JSON.stringify({ content: "eyes" }),
    });
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(
      "Bearer ghs_test_token",
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  describe.each([0, 3])("after %s permitted redirects", (redirects) => {
    it.each([
      [301, "https://elsewhere.example/reactions"],
      [302, "http://api.github.com/reactions"],
      [307, "https://user@api.github.com/reactions"],
      [307, "https://:password@api.github.com/reactions"],
      [308, "https://api.github.com:444/reactions"],
      [302, undefined],
      [303, "https://api.github.com/reactions"],
    ] as const)(
      "does not send credentials to a rejected %s redirect %s",
      async (status, location) => {
        const fetch = vi.fn<GitHubReactionDependencies["fetch"]>();
        for (let index = 0; index < redirects; index += 1) {
          fetch.mockResolvedValueOnce(
            new Response(null, { status: 301, headers: { location: "/permitted" } }),
          );
        }
        fetch.mockResolvedValueOnce(
          new Response(null, { status, headers: location === undefined ? {} : { location } }),
        );
        const message = createMessage(job);
        await invokeQueue(
          createGitHubWebhookProcessorWorker({ fetch }),
          [message],
          createTokenExchangeEnvironment(),
        );
        expect(fetch).toHaveBeenCalledTimes(redirects + 1);
        expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
        expect(message.ack).not.toHaveBeenCalled();
        expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      },
    );
  });

  it.each([301, 302, 307, 308])("retries an unparseable GitHub %s redirect", async (status) => {
    const location = "https://user:private-password@[invalid";
    const fetch = vi.fn<GitHubReactionDependencies["fetch"]>(
      async () =>
        new Response(null, {
          status,
          headers: { location, "retry-after": "120", "x-github-request-id": "REDIRECT" },
        }),
    );
    const message = { ...createMessage(job), attempts: 3 };
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await invokeQueue(
        createGitHubWebhookProcessorWorker({ fetch }),
        [message],
        createTokenExchangeEnvironment(),
      );
      expect(fetch).toHaveBeenCalledOnce();
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 120 });
      expect(consoleWarn).toHaveBeenCalledWith(
        "github_webhook_job_retrying",
        expect.objectContaining({
          status,
          github: {
            redirectFailure: "invalid_location",
            requestId: "REDIRECT",
            retryAfter: "120",
          },
        }),
      );
      expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain("private-password");
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it("completes a reaction after exactly three GitHub redirects", async () => {
    const fetch = vi.fn<GitHubReactionDependencies["fetch"]>();
    for (let index = 0; index < 3; index += 1) {
      fetch.mockResolvedValueOnce(
        new Response(null, { status: 301, headers: { location: `/redirect-${index}` } }),
      );
    }
    fetch.mockResolvedValueOnce(new Response(null, { status: 201 }));
    const message = createMessage(job);
    await invokeQueue(
      createGitHubWebhookProcessorWorker({ fetch }),
      [message],
      createTokenExchangeEnvironment(),
    );
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it.each([
    ["/loop", "too_many_redirects"],
    ["", "too_many_redirects"],
    ["https://[invalid", "invalid_location"],
  ] as const)("retries a fourth redirect to %s with backoff", async (location, redirectFailure) => {
    const fetch = vi.fn<GitHubReactionDependencies["fetch"]>();
    for (let index = 0; index < 3; index += 1) {
      fetch.mockResolvedValueOnce(
        new Response(null, { status: 301, headers: { location: "/permitted" } }),
      );
    }
    fetch.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location } }));
    const message = { ...createMessage(job), attempts: 3 };
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await invokeQueue(
        createGitHubWebhookProcessorWorker({ fetch }),
        [message],
        createTokenExchangeEnvironment(),
      );
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 240 });
      expect(consoleWarn).toHaveBeenCalledWith(
        "github_webhook_job_retrying",
        expect.objectContaining({ status: 301, github: { redirectFailure } }),
      );
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it.each([
    [503, { "retry-after": "120" }, 120],
    [403, {}, 60],
    [400, {}, 60],
    [422, { "retry-after": "600" }, 600],
    // The one-second diagnostic budget elapses before the reset delay is calculated.
    [429, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893457800" }, 1799],
  ] as const)("bounds stalled GitHub %s diagnostics", async (status, headers, delaySeconds) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const reading = Promise.withResolvers<void>();
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          bodyController = controller;
          controller.enqueue(new TextEncoder().encode('{"message":"unavailable"}'));
        },
        pull() {
          reading.resolve();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const message = createMessage(job);
    const processing = invokeQueue(
      createGitHubWebhookProcessorWorker({
        fetch: async () =>
          new Response(body, {
            status,
            headers: { ...headers, "x-github-request-id": "STALLED" },
          }),
      }),
      [message],
      createTokenExchangeEnvironment(),
    );

    try {
      await reading.promise;
      await vi.advanceTimersByTimeAsync(900);
      bodyController?.enqueue(new TextEncoder().encode(" "));
      await vi.advanceTimersByTimeAsync(99);
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(cancel).toHaveBeenCalledOnce();
      expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds });
      expect(message.ack).not.toHaveBeenCalled();
      expect(consoleWarn.mock.calls).toEqual([
        [
          "github_webhook_job_retrying",
          expect.objectContaining({
            github: expect.objectContaining({ bodyReadTimedOut: true, requestId: "STALLED" }),
            status,
          }),
        ],
      ]);
      await processing;
      expect(body.locked).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      if (cancel.mock.calls.length === 0) bodyController?.close();
      await processing;
      consoleWarn.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    ...[301, 400, 401, 403, 404, 408, 422, 429, 500, 503].map((status) => ({
      brokerStatus: status,
      name: "OAuth error",
    })),
    { name: "HTML", brokerStatus: 404, brokerBody: "<html>Not found</html>" },
    { name: "malformed JSON", brokerStatus: 404, brokerBody: "{" },
    { name: "missing error code", brokerStatus: 404, brokerBody: "{}" },
    { name: "empty body", brokerStatus: 404, brokerBody: "" },
    { name: "oversized body", brokerStatus: 404, brokerBody: "x".repeat(64 * 1024 + 1) },
    { name: "invalid success", brokerStatus: 200, brokerBody: "{}" },
  ])("retries broker $brokerStatus ($name) without calling GitHub", async (fixture) => {
    const fetch = vi.fn<GitHubReactionDependencies["fetch"]>();
    const message = createMessage(job);
    await invokeQueue(
      createGitHubWebhookProcessorWorker({ fetch }),
      [message],
      createTokenExchangeEnvironment(fixture),
    );
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledExactlyOnceWith();
    expect(fetch).not.toHaveBeenCalled();
  });

  const dependencyError = Object.assign(new Error("private failure details"), {
    name: "private credential",
  });
  it.each([
    ["issuer", dependencyError],
    ["issuer", "private issuer failure"],
    ["broker", dependencyError],
    ["github", dependencyError],
  ] as const)(
    "retries %s failure %# without logging dependency details",
    async (source, failure) => {
      const fail = async () => {
        throw failure;
      };
      const env = { ...createTokenExchangeEnvironment() };
      if (source === "issuer") env.WORKLOAD_IDENTITY_ISSUER = { issueToken: fail };
      if (source === "broker") env.GITHUB_APP_TOKEN_BROKER.fetch = fail;
      const fetch = vi.fn(
        source === "github" ? fail : async () => new Response(null, { status: 201 }),
      );
      const message = { ...createMessage(job), attempts: 4 };
      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await invokeQueue(createGitHubWebhookProcessorWorker({ fetch }), [message], env);
        expect(consoleWarn).toHaveBeenCalledExactlyOnceWith("github_webhook_job_retrying", {
          error: "unexpected_error",
          attempts: 4,
          deliveryId: "delivery-123",
          queue: "cyspbot-github-webhook-jobs",
          messageId: "message-123",
        });
        expect(message.retry).toHaveBeenCalledExactlyOnceWith();
        expect(message.ack).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(source === "github" ? 1 : 0);
      } finally {
        consoleWarn.mockRestore();
      }
    },
  );

  it.each([202, 204, 400, 401, 403, 404, 422])(
    "retries unsuccessful GitHub %s responses with backoff",
    async (status) => {
      const fetch = vi.fn<GitHubReactionDependencies["fetch"]>(
        async () => new Response(null, { status }),
      );
      const message = { ...createMessage(job), attempts: 3 };
      await invokeQueue(
        createGitHubWebhookProcessorWorker({ fetch }),
        [message],
        createTokenExchangeEnvironment(),
      );
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 240 });
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("logs bounded GitHub response details while retrying", async () => {
    const worker = createGitHubWebhookProcessorWorker({
      fetch: async () =>
        new Response(
          JSON.stringify({
            documentation_url:
              "https://docs.github.com/rest/reactions/reactions#create-reaction-for-an-issue-comment",
            message: "Resource not accessible by integration",
            private_detail: "do not log this",
            status: "403",
          }),
          {
            headers: {
              "x-accepted-github-permissions": "issues=write",
              "x-github-request-id": "ABC123",
              "x-ratelimit-remaining": "4997",
            },
            status: 403,
          },
        ),
    });
    const message = createMessage(job);

    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await invokeQueue(worker, [message], createTokenExchangeEnvironment());

      expect(consoleWarn).toHaveBeenCalledWith(
        "github_webhook_job_retrying",
        expect.objectContaining({
          github: {
            acceptedPermissions: "issues=write",
            documentationUrl:
              "https://docs.github.com/rest/reactions/reactions#create-reaction-for-an-issue-comment",
            message: "Resource not accessible by integration",
            rateLimitRemaining: "4997",
            requestId: "ABC123",
          },
        }),
      );
      expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain("do not log this");
    } finally {
      consoleWarn.mockRestore();
    }

    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
  });

  it.each([
    ["a non-object", "[]", {}],
    ["an object without diagnostic fields", "{}", {}],
    ["malformed JSON", "{", {}],
    ["a 16 KiB body", '{"message":"ok"}'.padEnd(16 * 1024), { message: "ok" }],
    ["an oversized body", '{"message":"ok"}'.padEnd(16 * 1024 + 1), { bodyReadFailed: true }],
    [
      "an unreadable body",
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("body unavailable"));
        },
      }),
      { bodyReadFailed: true },
    ],
    [
      "a long message",
      JSON.stringify({ message: "m".repeat(1025) }),
      { message: "m".repeat(1024) },
    ],
  ] as const)(
    "keeps header diagnostics and retry timing for %s",
    async (_name, body, diagnostics) => {
      const worker = createGitHubWebhookProcessorWorker({
        fetch: async () =>
          new Response(body, {
            headers: { "x-github-request-id": "HEADERS_ONLY", "retry-after": "123" },
            status: 403,
          }),
      });
      const message = createMessage(job);
      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await invokeQueue(worker, [message], createTokenExchangeEnvironment());
        expect(consoleWarn).toHaveBeenCalledExactlyOnceWith(
          "github_webhook_job_retrying",
          expect.objectContaining({
            error: "GitHubReactionError",
            github: { requestId: "HEADERS_ONLY", retryAfter: "123", ...diagnostics },
            status: 403,
          }),
        );
        expect(message.ack).not.toHaveBeenCalled();
        expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 123 });
      } finally {
        consoleWarn.mockRestore();
      }
    },
  );

  it("retries a secondary rate limit with primary quota remaining", async () => {
    const message = createMessage(job);
    await invokeQueue(
      createGitHubWebhookProcessorWorker({
        fetch: async () =>
          Response.json(
            {
              message:
                "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
            },
            {
              status: 403,
              headers: { "x-ratelimit-remaining": "4999" },
            },
          ),
      }),
      [message],
      createTokenExchangeEnvironment(),
    );
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
  });

  it.each([
    ["retry-after", { "retry-after": "3600" }, 3600],
    ["primary reset", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893457800" }, 1800],
    [
      "longer primary reset",
      { "retry-after": "120", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893457800" },
      1800,
    ],
    [
      "longer retry-after",
      { "retry-after": "3600", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893457800" },
      3600,
    ],
    ["maximum queue delay", { "retry-after": "172800" }, 86400],
    ["zero delay", { "retry-after": "0" }, 60],
    ["valid hint below backoff", { "retry-after": "90" }, 90],
    ["valid hint beyond the diagnostic log limit", { "retry-after": "90".padStart(1026, "0") }, 90],
    [
      "valid reset despite malformed retry-after",
      { "retry-after": "-1", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893457800" },
      1800,
    ],
    ["invalid delay", { "retry-after": "1e3" }, 240],
    ["negative delay", { "retry-after": "-1" }, 240],
    ["fractional delay", { "retry-after": "1.5" }, 240],
    ["overflow delay", { "retry-after": "999999999999999999999" }, 240],
    ["past reset", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }, 60],
    [
      "valid retry-after despite malformed reset",
      { "retry-after": "120", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1e10" },
      120,
    ],
    ["missing reset", { "x-ratelimit-remaining": "0" }, 240],
    [
      "reset with available quota",
      { "x-ratelimit-remaining": "1", "x-ratelimit-reset": "1893457800" },
      240,
    ],
  ] as const)("respects %s", async (_name, headers, delaySeconds) => {
    vi.useFakeTimers();
    // On attempt three the 240s fallback is distinct from a valid hint's 60s floor.
    vi.setSystemTime(new Date("2030-01-01T00:00:00.750Z"));
    try {
      const message = { ...createMessage(job), attempts: 3 };
      await invokeQueue(
        createGitHubWebhookProcessorWorker({
          fetch: async () => new Response(null, { status: 429, headers }),
        }),
        [message],
        createTokenExchangeEnvironment(),
      );
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("continues a batch after retrying a failed job", async () => {
    const fetch = vi
      .fn<GitHubReactionDependencies["fetch"]>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const failed = createMessage(job);
    const completed = createMessage({ ...job, commentId: 43 });
    await invokeQueue(
      createGitHubWebhookProcessorWorker({ fetch }),
      [failed, completed],
      createTokenExchangeEnvironment(),
    );
    expect(failed.ack).not.toHaveBeenCalled();
    expect(failed.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(completed.ack).toHaveBeenCalledOnce();
    expect(completed.retry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [4, 480],
    [11, 61440],
    [12, 86400],
  ])("bounds backoff without hints on attempt %i", async (attempts, delaySeconds) => {
    const message = { ...createMessage(job), attempts };
    await invokeQueue(
      createGitHubWebhookProcessorWorker({
        fetch: async () => new Response(null, { status: 503 }),
      }),
      [message],
      createTokenExchangeEnvironment(),
    );
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds });
  });

  it.each([
    ["invalid_scope", "invalid_scope"],
    ["ghs_private_token", "unrecognized_error"],
  ])("logs safe broker diagnostics for %s", async (brokerError, oauthErrorCode) => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const message = createMessage({ ...job, deliveryId: "d".repeat(200) });
    try {
      await invokeQueue(
        createGitHubWebhookProcessorWorker({
          fetch: async () => {
            throw new Error("GitHub must not be called");
          },
        }),
        [message],
        createTokenExchangeEnvironment({ brokerStatus: 400, brokerError }),
      );
      expect(consoleWarn).toHaveBeenCalledExactlyOnceWith(
        "github_webhook_job_retrying",
        expect.objectContaining({ deliveryId: "d".repeat(128), oauthErrorCode, status: 400 }),
      );
      expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain("private broker description");
      expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain("ghs_private_token");
    } finally {
      consoleWarn.mockRestore();
    }
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledExactlyOnceWith();
  });

  it.each(["broker", "GitHub"] as const)(
    "still requests a retry for a %s failure on the final configured attempt",
    async (failure) => {
      const fetch = vi.fn<GitHubReactionDependencies["fetch"]>(
        async () => new Response(null, { status: 404 }),
      );
      const message = { ...createMessage(job), attempts: 6 };
      await invokeQueue(
        createGitHubWebhookProcessorWorker({ fetch }),
        [message],
        createTokenExchangeEnvironment({ brokerStatus: failure === "broker" ? 403 : 200 }),
      );

      expect(message.ack).not.toHaveBeenCalled();
      if (failure === "broker") {
        expect(message.retry).toHaveBeenCalledExactlyOnceWith();
        expect(fetch).not.toHaveBeenCalled();
      } else {
        expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 1920 });
        expect(fetch).toHaveBeenCalledOnce();
      }
    },
  );

  it("requests fresh credentials when a failed job succeeds on its next delivery", async () => {
    const issuer = {
      issueToken: vi
        .fn()
        .mockResolvedValueOnce({ token: "eyJ.first.identity" })
        .mockResolvedValueOnce({ token: "eyJ.second.identity" }),
    };
    const env = createTokenExchangeEnvironment({ issuer });
    let exchanges = 0;
    const broker = vi.fn<typeof env.GITHUB_APP_TOKEN_BROKER.fetch>(async () =>
      Response.json({
        access_token: `ghs_attempt_${++exchanges}`,
        expires_in: 300,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
      }),
    );
    const retryEnv = { ...env, GITHUB_APP_TOKEN_BROKER: { fetch: broker } };
    const fetch = vi
      .fn<GitHubReactionDependencies["fetch"]>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const worker = createGitHubWebhookProcessorWorker({ fetch });
    const failed = createMessage(job);
    const recovered = { ...createMessage(job), attempts: 2 };

    await invokeQueue(worker, [failed], retryEnv);
    await invokeQueue(worker, [recovered], retryEnv);

    expect(failed.ack).not.toHaveBeenCalled();
    expect(failed.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(recovered.ack).toHaveBeenCalledOnce();
    expect(recovered.retry).not.toHaveBeenCalled();
    expect(issuer.issueToken).toHaveBeenCalledTimes(2);
    expect(broker).toHaveBeenCalledTimes(2);
    expect(
      broker.mock.calls.map(([, init]) =>
        new URLSearchParams(init?.body as URLSearchParams).get("subject_token"),
      ),
    ).toEqual(["eyJ.first.identity", "eyJ.second.identity"]);
    expect(
      fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
    ).toEqual(["Bearer ghs_attempt_1", "Bearer ghs_attempt_2"]);
  });

  it("acknowledges invalid jobs without calling GitHub", async () => {
    let githubCalls = 0;
    const worker = createGitHubWebhookProcessorWorker({
      fetch: async () => {
        githubCalls += 1;
        return new Response(null, { status: 201 });
      },
    });
    const message = createMessage({ ...job, unexpected: true });
    const issuer = { issueToken: vi.fn() };
    const brokerRequest = vi.fn();

    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await invokeQueue(
        worker,
        [message],
        createTokenExchangeEnvironment({ issuer, onBrokerRequest: brokerRequest }),
      );
    } finally {
      consoleWarn.mockRestore();
    }

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(githubCalls).toBe(0);
    expect(issuer.issueToken).not.toHaveBeenCalled();
    expect(brokerRequest).not.toHaveBeenCalled();
  });
});

interface TestMessage {
  readonly attempts: number;
  readonly body: unknown;
  readonly id: string;
  readonly ack: ReturnType<typeof vi.fn>;
  readonly retry: ReturnType<typeof vi.fn>;
}

function createMessage(body: unknown): TestMessage {
  return {
    ack: vi.fn(),
    attempts: 1,
    body,
    id: "message-123",
    retry: vi.fn(),
  };
}

async function invokeQueue(
  worker: ExportedHandler<GitHubWebhookProcessorEnv, unknown>,
  messages: TestMessage[],
  env: TokenExchangeEnvironment,
): Promise<void> {
  if (worker.queue === undefined) {
    throw new Error("expected a queue handler");
  }

  await worker.queue(
    {
      messages,
      queue: "cyspbot-github-webhook-jobs",
    } as unknown as MessageBatch<unknown>,
    env as GitHubWebhookProcessorEnv,
    {} as ExecutionContext,
  );
}

function createTokenExchangeEnvironment(
  options: {
    brokerStatus?: number;
    brokerError?: string;
    brokerBody?: string;
    issuer?: { issueToken(audience: string): Promise<unknown> };
    onBrokerRequest?: (input: RequestInfo | URL, init: RequestInit | undefined) => void;
  } = {},
): TokenExchangeEnvironment {
  return {
    GITHUB_APP_TOKEN_BROKER: {
      fetch(input, init) {
        options.onBrokerRequest?.(input, init);
        return Promise.resolve(
          new Response(
            options.brokerBody ??
              JSON.stringify(
                options.brokerStatus === undefined || options.brokerStatus === 200
                  ? {
                      access_token: "ghs_test_token",
                      expires_in: 300,
                      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                      scope: "issues:write pull_requests:write",
                      token_type: "Bearer",
                    }
                  : {
                      error: options.brokerError ?? "token_exchange_failed",
                      error_description: "private broker description",
                    },
              ),
            {
              headers: { "content-type": "application/json" },
              status: options.brokerStatus ?? 200,
            },
          ),
        );
      },
    },
    GITHUB_APP_TOKEN_BROKER_TOKEN_ENDPOINT: "https://broker.example/token",
    WORKLOAD_IDENTITY_ISSUER: options.issuer ?? {
      issueToken: async () => ({ token: "eyJ.test.workload.identity" }),
    },
    WORKLOAD_IDENTITY_TOKEN_AUDIENCE: "https://cyspbot.example",
  };
}
