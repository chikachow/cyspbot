import {
  GitHubAppTokenBrokerError,
  requestGitHubAppInstallationToken,
  type TokenExchangeEnvironment,
} from "@cyspbot/token-exchange";
import { describe, expect, it, vi } from "vitest";

const workloadIdentityAudience = "https://cyspbot.local";
const brokerTokenEndpoint = "https://github-app-token-broker-local/token";
const resource = "https://api.github.com/repos/chikachow/cyspbot";
const scope = "contents:read";
const workloadIdentityToken = "eyJ.test.workload.identity";

describe("cyspbot OAuth Token Exchange Client", () => {
  it.each([200, 400])("rejects malformed UTF-8 in a broker %s response", async (status) => {
    const prefix =
      status === 200
        ? '{"expires_in":300,"issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","access_token":"'
        : '{"error":"';
    const body = new Uint8Array([
      ...new TextEncoder().encode(prefix),
      255,
      ...new TextEncoder().encode('"}'),
    ]);
    const { env } = createEnv({ response: new Response(body, { status }) });
    if (status === 200) {
      await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toThrow(
        "invalid token response",
      );
    } else {
      await expect(
        requestGitHubAppInstallationToken(env, { resource, scope }),
      ).rejects.toMatchObject({
        status: 400,
        oauthErrorCode: "invalid_response",
      });
    }
  });

  it("rejects a generated service binding without the RPC method", async () => {
    const { env, fetch } = createEnv({
      issuer: createGeneratedServiceBinding(),
    });

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toThrow(
      "WORKLOAD_IDENTITY_ISSUER must expose issueToken()",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns a typed installation access token after the OAuth exchange", async () => {
    const { env, issueToken, fetch } = createEnv();

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).resolves.toEqual({
      accessToken: "ghs_test_token",
      expiresIn: 300,
      scope,
    });

    expect(issueToken).toHaveBeenCalledExactlyOnceWith(workloadIdentityAudience);
    expect(issueToken).toHaveBeenCalledBefore(fetch);
    expect(fetch).toHaveBeenCalledOnce();
    const [input, init] = fetch.mock.calls[0]!;
    const request = new Request(input, init);
    expect(request.url).toBe(brokerTokenEndpoint);
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("manual");
    expect(request.headers.get("accept")).toBe("application/json");
    expect(request.headers.get("content-type")).toBe("application/x-www-form-urlencoded");

    const requestBody = new URLSearchParams(await request.text());
    expect(requestBody.size).toBe(6);
    expect(Object.fromEntries(requestBody)).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      resource,
      scope,
      subject_token: workloadIdentityToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
    });
  });

  it.each([
    ["lowercase token type", { token_type: "bearer" }, scope],
    ["uppercase token type", { token_type: "BEARER" }, scope],
    ["mixed case token type", { token_type: "bEaReR" }, scope],
    ["omitted scope", { scope: undefined }, scope],
    ["explicitly changed scope", { scope: "issues:read" }, "issues:read"],
  ] as const)(
    "returns the issued token and scope with %s",
    async (_name, override, expectedScope) => {
      const { env } = createEnv({ response: createBrokerSuccessResponse(override) });
      await expect(requestGitHubAppInstallationToken(env, { resource, scope })).resolves.toEqual({
        accessToken: "ghs_test_token",
        expiresIn: 300,
        scope: expectedScope,
      });
    },
  );

  it("ignores unconsumed issuer and broker extension fields", async () => {
    const { env } = createEnv({
      issuerToken: { token: workloadIdentityToken, extension: { version: 2 } },
      response: createBrokerSuccessResponse({ extension: { version: 2 } }),
    });
    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).resolves.toEqual({
      accessToken: "ghs_test_token",
      expiresIn: 300,
      scope,
    });
  });

  it.each([null, "", " ", 42])("rejects an explicitly invalid issued scope %j", async (value) => {
    const { env } = createEnv({ response: createBrokerSuccessResponse({ scope: value }) });

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toThrow(
      "scope must be a non-empty string",
    );
  });

  it.each([
    ["issued token type", { issued_token_type: "urn:example:token" }, "invalid issued token type"],
    ["token type", { token_type: "DPoP" }, "invalid token type"],
    ["missing token type", { token_type: undefined }, "invalid token type"],
    ["non-string token type", { token_type: 42 }, "invalid token type"],
    [
      "missing access token",
      { access_token: undefined },
      "access_token must be a non-empty string",
    ],
    ["blank access token", { access_token: " " }, "access_token must be a non-empty string"],
    ["zero expiration", { expires_in: 0 }, "invalid expiration"],
    ["negative expiration", { expires_in: -1 }, "invalid expiration"],
    ["string expiration", { expires_in: "300" }, "invalid expiration"],
    ["expiration", { expires_in: 1.5 }, "invalid expiration"],
  ] as const)("rejects a success response with an invalid %s", async (_name, override, message) => {
    const { env } = createEnv({ response: createBrokerSuccessResponse(override) });

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toThrow(
      message,
    );
  });

  it.each([
    ["resource", { resource: "", scope }],
    ["scope", { resource, scope: " " }],
  ] as const)("rejects empty %s before contacting either binding", async (field, request) => {
    const { env, issueToken, fetch } = createEnv();
    await expect(requestGitHubAppInstallationToken(env, request)).rejects.toThrow(
      `${field} must be a non-empty string`,
    );
    expect(issueToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [null, "invalid IssuedToken"],
    ["invalid", "invalid IssuedToken"],
    [{}, "IssuedToken.token must be a non-empty string"],
    [{ token: "" }, "IssuedToken.token must be a non-empty string"],
    [{ token: 42 }, "IssuedToken.token must be a non-empty string"],
  ] as const)(
    "rejects issuer result %j before contacting the broker",
    async (issuerToken, message) => {
      const { env, fetch } = createEnv({ issuerToken });
      await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toThrow(
        message,
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([200, 400])("propagates a broker %i body read failure", async (status) => {
    const failure = new Error("broker stream failed");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(failure);
      },
    });
    const { env } = createEnv({ response: new Response(body, { status }) });

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toBe(failure);
  });

  it("rejects a malformed successful broker response", async () => {
    const { env } = createEnv({ response: new Response("{", { status: 200 }) });

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toThrow(
      "invalid token response",
    );
  });

  it("maps a malformed broker error response to invalid_response", async () => {
    const { env } = createEnv({ response: new Response(null, { status: 400 }) });

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toEqual(
      expect.objectContaining({
        oauthErrorCode: "invalid_response",
        status: 400,
      } satisfies Partial<GitHubAppTokenBrokerError>),
    );
  });

  describe.each([200, 400])("broker HTTP %s response size", (status) => {
    it.each([64 * 1024, 64 * 1024 + 1])("enforces the 64 KiB limit at %s bytes", async (size) => {
      const json =
        status === 200
          ? await createBrokerSuccessResponse().text()
          : JSON.stringify({ error: "invalid_scope" });
      // JSON whitespace keeps both fixtures otherwise valid, isolating the size limit.
      const body = json.padEnd(size, " ");
      expect(new TextEncoder().encode(body)).toHaveLength(size);
      const { env } = createEnv({ response: new Response(body, { status }) });
      const result = requestGitHubAppInstallationToken(env, { resource, scope });

      if (status === 400) {
        await expect(result).rejects.toMatchObject({
          status: 400,
          oauthErrorCode: size === 64 * 1024 ? "invalid_scope" : "invalid_response",
        });
      } else if (size === 64 * 1024) {
        await expect(result).resolves.toEqual({
          accessToken: "ghs_test_token",
          expiresIn: 300,
          scope,
        });
      } else {
        await expect(result).rejects.toThrow("invalid token response");
      }
    });
  });

  it.each([1024, 1025])("bounds the broker error description at %i characters", async (size) => {
    const description = "x".repeat(size);
    const { env } = createEnv({
      response: Response.json(
        { error: "invalid_scope", error_description: description },
        { status: 400 },
      ),
    });
    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toMatchObject(
      {
        status: 400,
        oauthErrorCode: "invalid_scope",
        oauthErrorDescription: size === 1024 ? description : undefined,
      },
    );
  });

  it("throws a typed error for broker OAuth failures", async () => {
    const { env } = createEnv({
      response: new Response(
        JSON.stringify({ error: "invalid_scope", error_description: "scope is not permitted" }),
        { headers: { "content-type": "application/json" }, status: 400 },
      ),
    });

    await expect(requestGitHubAppInstallationToken(env, { resource, scope })).rejects.toEqual(
      expect.objectContaining({
        message: "GitHub App token broker returned 400: invalid_scope",
        name: "GitHubAppTokenBrokerError",
        oauthErrorCode: "invalid_scope",
        oauthErrorDescription: "scope is not permitted",
        status: 400,
      } satisfies Partial<GitHubAppTokenBrokerError>),
    );
  });
});

function createEnv(
  options: {
    issuer?: unknown;
    issuerToken?: unknown;
    response?: Response;
  } = {},
) {
  const issueToken = vi.fn(async (_audience: string) =>
    "issuerToken" in options ? options.issuerToken : { token: workloadIdentityToken },
  );
  const fetch = vi.fn<TokenExchangeEnvironment["GITHUB_APP_TOKEN_BROKER"]["fetch"]>(
    async () => options.response ?? createBrokerSuccessResponse(),
  );
  const env = {
    GITHUB_APP_TOKEN_BROKER: { ...createGeneratedServiceBinding(), fetch },
    GITHUB_APP_TOKEN_BROKER_TOKEN_ENDPOINT: brokerTokenEndpoint,
    WORKLOAD_IDENTITY_ISSUER: options.issuer ?? { ...createGeneratedServiceBinding(), issueToken },
    WORKLOAD_IDENTITY_TOKEN_AUDIENCE: workloadIdentityAudience,
  } satisfies TokenExchangeEnvironment;

  return { env, issueToken, fetch };
}

function createBrokerSuccessResponse(overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      access_token: "ghs_test_token",
      expires_in: 300,
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope,
      token_type: "Bearer",
      ...overrides,
    }),
    { headers: { "content-type": "application/json" }, status: 200 },
  );
}

function createGeneratedServiceBinding() {
  return {
    connect() {
      throw new Error("service binding connect() is not used by this test");
    },
    fetch() {
      return Promise.resolve(new Response(null, { status: 501 }));
    },
  };
}
