import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cyspbotWorker from "../src/index.ts";

const endpoint = "https://broker.example/github/apps/example-app/token";

function invoke(request: Request, env: unknown) {
  const handler = cyspbotWorker.fetch!;
  return handler(
    request as Parameters<typeof handler>[0],
    env as CyspbotEnv,
    {} as ExecutionContext,
  );
}

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
  await expect(response.json()).resolves.toEqual({ error: "temporarily_unavailable" });
}

describe("Token Endpoint proxy", () => {
  const globalFetch = vi.fn();
  const unusedBroker = { fetch: vi.fn() };
  beforeEach(() => {
    vi.stubGlobal("fetch", globalFetch.mockClear());
    unusedBroker.fetch.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["missing broker", { TOKEN_PROXY_ENDPOINT: endpoint }],
    ["missing fetch", { TOKEN_PROXY_ENDPOINT: endpoint, GITHUB_APP_TOKEN_BROKER: {} }],
    [
      "unusable fetch",
      { TOKEN_PROXY_ENDPOINT: endpoint, GITHUB_APP_TOKEN_BROKER: { fetch: "invalid" } },
    ],
    ["missing endpoint", { GITHUB_APP_TOKEN_BROKER: unusedBroker }],
    [
      "invalid endpoint",
      { TOKEN_PROXY_ENDPOINT: "not a URL", GITHUB_APP_TOKEN_BROKER: unusedBroker },
    ],
  ] as const)("isolates a %s from root and fallback", async (_name, env) => {
    for (const [path, method, status] of [
      ["/", "GET", 200],
      ["/", "HEAD", 200],
      ["/", "POST", 405],
      ["/token/", "POST", 404],
      ["/absent", "GET", 404],
    ] as const) {
      const response = await invoke(new Request(`https://vanity.example${path}`, { method }), env);
      expect(response.status).toBe(status);
      if (method === "GET" && path === "/") {
        await expect(response.text()).resolves.toContain("beep, boop");
      } else {
        await expect(response.text()).resolves.toBe("");
      }
    }
    await expectUnavailable(
      await invoke(new Request("https://vanity.example/token", { method: "POST" }), env),
    );
    expect(unusedBroker.fetch).not.toHaveBeenCalled();
  });

  it.each([200, 400, 401, 429, 503])(
    "preserves broker status %i, headers and bytes",
    async (status) => {
      const body = new Uint8Array([0, 255, 38, 61, 43]);
      const brokerBytes = new Uint8Array([128, 0, 13, 10]);
      const response = new Response(brokerBytes, {
        status,
        headers: {
          "cache-control": "no-store",
          pragma: "no-cache",
          "retry-after": "30",
          "www-authenticate": "Bearer",
          location: "https://untrusted.example/",
        },
      });
      const fetch = vi.fn(async (_request: Request) => response);
      const actual = await invoke(
        new Request("https://vanity.example/token?ignored=1", {
          method: "POST",
          body,
          headers: {
            "cf-connecting-ip": "192.0.2.10",
            "x-real-ip": "198.51.100.99",
            host: "untrusted.example",
            "content-type": "application/x-www-form-urlencoded",
          },
        }),
        { GITHUB_APP_TOKEN_BROKER: { fetch }, TOKEN_PROXY_ENDPOINT: endpoint },
      );
      expect(fetch).toHaveBeenCalledOnce();
      const [request] = fetch.mock.calls[0]!;
      expect(request.url).toBe(endpoint);
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("cf-connecting-ip")).toBe("192.0.2.10");
      expect(request.headers.get("x-real-ip")).toBe("192.0.2.10");
      expect(request.headers.has("host")).toBe(false);
      expect(request.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(body);

      expect(actual.status).toBe(status);
      expect(Object.fromEntries(actual.headers)).toEqual({
        "cache-control": "no-store",
        location: "https://untrusted.example/",
        pragma: "no-cache",
        "retry-after": "30",
        "www-authenticate": "Bearer",
      });
      expect(new Uint8Array(await actual.arrayBuffer())).toEqual(brokerBytes);
    },
  );

  it.each([300, 301, 302, 303, 304, 305, 306, 307, 308, 399])(
    "rejects upstream %i without exposing redirect headers or body",
    async (status) => {
      const cancel = vi.fn();
      const body = status === 304 ? null : new ReadableStream({ cancel });
      const fetch = vi.fn(
        async () =>
          new Response(body, {
            status,
            headers: {
              location: "https://untrusted.example/",
              "x-diagnostic": "secret",
              "retry-after": "30",
            },
          }),
      );
      const response = await invoke(
        new Request("https://vanity.example/token", {
          method: "POST",
          body: "subject_token=secret",
        }),
        { GITHUB_APP_TOKEN_BROKER: { fetch }, TOKEN_PROXY_ENDPOINT: endpoint },
      );
      await expectUnavailable(response);
      expect(response.headers.has("location")).toBe(false);
      expect(response.headers.has("x-diagnostic")).toBe(false);
      expect(response.headers.has("retry-after")).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
      if (body !== null) expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      "rejects",
      async () => {
        throw new Error("secret cancellation diagnostic");
      },
    ],
    ["stalls", () => new Promise<void>(() => undefined)],
  ] as const)(
    "returns a sanitized error even if redirect cleanup %s",
    async (_name, cancelBody) => {
      const cancel = vi.fn(cancelBody);
      const response = await invoke(new Request("https://vanity.example/token"), {
        GITHUB_APP_TOKEN_BROKER: {
          fetch: async () => new Response(new ReadableStream({ cancel }), { status: 307 }),
        },
        TOKEN_PROXY_ENDPOINT: endpoint,
      });
      await expectUnavailable(response);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each(["GET", "HEAD", "PUT", "OPTIONS"])(
    "forwards %s for the broker to classify",
    async (method) => {
      const fetch = vi.fn(async (_request: Request) => new Response(null, { status: 400 }));
      const response = await invoke(
        new Request("https://vanity.example/token", {
          method,
          headers: { "x-real-ip": "198.51.100.99" },
        }),
        { GITHUB_APP_TOKEN_BROKER: { fetch }, TOKEN_PROXY_ENDPOINT: endpoint },
      );
      expect(response.status).toBe(400);
      expect(fetch).toHaveBeenCalledOnce();
      const [request] = fetch.mock.calls[0]!;
      expect(request.method).toBe(method);
      expect(request.headers.has("cf-connecting-ip")).toBe(false);
      expect(request.headers.has("x-real-ip")).toBe(false);
    },
  );

  it.each(["/token/", "/tokenized", "/github/apps/example-app/token"])(
    "does not forward %s",
    async (path) => {
      const response = await invoke(new Request(`https://vanity.example${path}`), {
        GITHUB_APP_TOKEN_BROKER: unusedBroker,
        TOKEN_PROXY_ENDPOINT: endpoint,
      });
      expect(response.status).toBe(404);
      expect(unusedBroker.fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    "https://:pass@broker.example/github/apps/a/token",
    "https://user@broker.example/github/apps/a/token",
    "https://broker.example/github/apps/bad--slug/token",
    "http://broker.example/github/apps/a/token",
    "https://broker.example/token",
    `${endpoint}?app=other`,
    `${endpoint}#fragment`,
  ])("rejects invalid deployment endpoint %s before I/O", async (url) => {
    const fetch = vi.fn();
    const response = await invoke(new Request("https://vanity.example/token"), {
      GITHUB_APP_TOKEN_BROKER: { fetch },
      TOKEN_PROXY_ENDPOINT: url,
    });
    await expectUnavailable(response);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sanitizes transport failure without retries", async () => {
    const fetch = vi.fn(async () => {
      throw new Error("secret diagnostic");
    });
    const response = await invoke(
      new Request("https://vanity.example/token", { method: "POST", body: "secret assertion" }),
      {
        GITHUB_APP_TOKEN_BROKER: { fetch },
        TOKEN_PROXY_ENDPOINT: endpoint,
      },
    );
    await expectUnavailable(response);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
