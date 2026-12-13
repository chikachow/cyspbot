# Implementation

## Workspace layout

cyspbot is a pnpm workspace with three deployable Cloudflare Workers:

- `workers/cyspbot` publishes `@cyspbot/cyspbot` and Worker `cyspbot`.
- `workers/cyspbot-github-webhook-receiver` publishes `@cyspbot/github-webhook-receiver` and Worker `cyspbot-github-webhook-receiver`.
- `workers/cyspbot-github-webhook-processor` publishes `@cyspbot/github-webhook-processor` and Worker `cyspbot-github-webhook-processor`.

Shared packages:

- `packages/http` provides bounded body reading, request-body handling, strict UTF-8 JSON parsing for webhook deliveries and broker responses, JSON responses, and problem-details responses.
- `packages/token-exchange` provides the internal RFC 8693 Token Exchange Client.
- `packages/github-webhook-jobs` provides the versioned job contract shared by the webhook receiver and processor.

The root `wrangler.jsonc` points at `test/support/root-test-harness.ts`. It supplies common bindings to unit tests and is not a deployable product Worker.

## Root Worker flow

`workers/cyspbot/src/worker.ts` dispatches exactly `/token` to the private
`src/token-proxy.ts` forwarding module and handles the root page and fallback
responses directly. Endpoint configuration is read inside forwarding, keeping
root and fallback handling independent. See the [service contract](service-contract.md#routes)
for route and response behavior.

In production, this Worker is the Custom Domain origin for `/` and `/token`.
The more specific webhook route still selects the independently deployed receiver.
The root page and forwarding handler share source and deployment ownership, so
one Worker avoids an extra publication target and token route. They also share
a credential-bearing runtime; `SECURITY.md` defines that accepted trust boundary.

## Webhook Worker flow

`workers/cyspbot-github-webhook-receiver/src/worker.ts` exposes only `POST /github/webhooks`. It rejects unknown routes and other methods before calling `handleGitHubWebhookRequest`.

`handleGitHubWebhookRequest` owns the HTTP response and privately authenticates the envelope. It:

1. validates the configured GitHub App ID and resolves a string `GITHUB_WEBHOOK_SECRET` from a direct Worker secret or Secrets Store binding through its private secret adapter;
2. requires `application/json` and reads at most `256 KiB`;
3. requires the event, delivery, signature, and installation-target headers;
4. requires the target type `integration` and the configured `GITHUB_APP_ID`;
5. verifies the exact bytes and decoded signature with Web Crypto HMAC-SHA256 verification;
6. decodes the authenticated body as UTF-8 with fatal error handling and parses it as JSON;
7. classifies `issue_comment` deliveries with `action: "created"` and a trimmed comment body exactly equal to `/cyspbot status`;
8. sends the derived version-1 job to `GITHUB_WEBHOOK_JOBS` and waits for the queue write; and
9. returns the acknowledgement shape for ping, matching, or other events.

The receiver sends only a derived job to the queue, using the same job parser as the processor to validate the projected job before publication. The [service contract](service-contract.md#webhook-responses) defines the job fields and HTTP responses.

## Webhook processor flow

`workers/cyspbot-github-webhook-processor` consumes `cyspbot-github-webhook-jobs`. It validates each versioned job with the shared parser, then delegates token acquisition and reaction creation to its private `src/github/reactions.ts` module.

The module follows redirects manually to preserve the reaction POST: [automatic Fetch redirects](https://fetch.spec.whatwg.org/#http-redirect-fetch) can turn a `301` or `302` POST into a GET. Intermediate response bodies are cancelled without awaiting cleanup. The [service contract](service-contract.md#webhook-responses) defines redirect limits, acknowledgement, retries, and diagnostic handling.

After reading error diagnostics, `GitHubReactionError` captures retry hints from the original response headers. The queue handler supplies the attempt count to its `retryDelaySeconds` method, which selects the longer hint or falls back to exponential backoff and applies the queue limits.

## Runtime bindings

- The cyspbot Worker's `TOKEN_PROXY_ENDPOINT`: non-secret Worker variable containing the canonical HTTPS broker App endpoint URL.
- The cyspbot Worker's `GITHUB_APP_TOKEN_BROKER`: required HTTP Service Binding to the broker's default handler. The binding selects the service; the endpoint URL selects the App path.

- `GITHUB_APP_ID`: required non-secret variable used to bind deliveries to the intended GitHub App.
- `GITHUB_WEBHOOK_SECRET`: required Worker secret or Cloudflare Secrets Store binding.
- `GITHUB_WEBHOOK_JOBS`: Queue producer binding used by the webhook receiver for derived status-reaction jobs.
- `cyspbot-github-webhook-processor` consumes `cyspbot-github-webhook-jobs` and sends exhausted jobs to `cyspbot-github-webhook-jobs-dlq`.
- The processor's `WORKLOAD_IDENTITY_ISSUER`: RPC Service Binding to a separately deployed
  `WorkloadIdentityIssuer` entrypoint. Its `issueToken(audience)` operation
  returns an `IssuedToken`; the issuer deployment owns the workload subject
  and signing details. This RPC is a workload-identity interface, not an OAuth
  token endpoint.
- The processor's `WORKLOAD_IDENTITY_TOKEN_AUDIENCE`: non-secret Worker variable containing the
  logical audience requested from the issuer and accepted by the broker.
- The processor's `GITHUB_APP_TOKEN_BROKER`: Service Binding used by the OAuth Client to call
  the broker's existing RFC 8693 Token Endpoint with `fetch`.
- The processor's `GITHUB_APP_TOKEN_BROKER_TOKEN_ENDPOINT`: non-secret Worker variable
  containing the broker's token endpoint URL. It is separate from the logical
  Workload Identity Token audience.

## Token Exchange Client

The internal Token Exchange Client in `packages/token-exchange` first calls the issuer RPC, then posts the
returned short-lived Workload Identity Token as a workload identity assertion
to the configured broker endpoint as the RFC 8693 `subject_token` under the
broker's OIDC ID Token subject-token profile. It requests a GitHub App
Installation Access Token with a canonical GitHub `resource` and explicit permission
`scope`; the broker remains the source of truth for normalization, OIDC ID
Token profile verification, and Token Issuance Policy.

The client reads bounded broker response bytes, decodes UTF-8 with fatal error
handling, and then parses JSON. The [service contract](service-contract.md#token-exchange-client)
defines response limits, malformed-response handling, and extension fields.

On success, the client returns a `GitHubAppInstallationAccessToken`. It accepts
the case-insensitive `Bearer` token type and uses the requested scope when the
broker omits an unchanged scope, following
[RFC 8693 section 2.2.1](https://www.rfc-editor.org/rfc/rfc8693.html#section-2.2.1).
An explicit scope must be a non-empty string and is returned as issued. The
client's GitHub installation-token profile requires a non-empty `access_token`,
`issued_token_type=urn:ietf:params:oauth:token-type:access_token`, and a positive
integer `expires_in`. RFC 8693 defines `expires_in` as recommended.

On an OAuth failure, the client throws a
`GitHubAppTokenBrokerError` containing the HTTP status and OAuth error code and
description. Credential logging restrictions are defined in the
[security boundary](../SECURITY.md#security-boundary).

The client is an internal library operation and is not exposed as an HTTP
route. Production service names, binding resource identifiers, secret-store
references, and Cloudflare Workload Identity properties belong to the separate
deployment repository. Terraform manages production queues, their consumer,
domains, and routes; see [deployment ownership](deployment.md#separate-deployment-pipeline).
The public Worker Wrangler files contain only local-development and dry-run
service targets and values.

## Tests and validation

Tests live in each owning package or Worker’s `test/` directory alongside `src/`. Worker integration tests and their fixtures live under `test/integration/`; helpers shared by tests within a Worker live under its `test/support/`. The root `test/` contains the shared unit harness, its own test, and integration tests spanning multiple Workers. Tests use local source imports for internal seams and package imports for package interfaces and dependencies. Worker package exports expose only their entrypoints.

The root `vitest.config.ts` selects the unit suite, three Worker integration suites, and the built-Worker integration suite, and owns combined coverage. Production TypeScript checks and the Node-import lint restriction apply to `src/`; the root test TypeScript configuration also covers package-local tests and their helpers. CI retains separate validation workflows.

New commits cancel superseded CI runs for the same pull request. Every main push
keeps its own CI run so successful checks can trigger the deployment update.
The workspace's 72-hour minimum release age applies to local dependency resolution
and the daily transitive updater, matching Dependabot's release-age floor.

The unit and individual Worker integration suites run in Workerd through `@cloudflare/vitest-plugin` with Vitest 5. Keep Vitest and its V8 coverage provider on matching versions supported by the published Cloudflare plugin. Vite is an explicit development dependency because Vitest 5 requires it as a peer. The explicit `peer-dependencies:check` gate enforces peer compatibility after resolution; [Contributing](../CONTRIBUTING.md) owns the dependency-update policy. Dependabot groups the Cloudflare test plugin, Wrangler, and Workers types together. Vitest and its coverage provider form a separate group; Vite remains separate. Node declarations stay on Node 24, with major updates reserved for a runtime upgrade. Strict peer validation checks compatibility across these groups. Each Vitest project prohibits focused tests. Each Worker's production TypeScript check uses the runtime types generated from its Wrangler compatibility date and flags.

Coverage uses native V8 collection in Node and plugin-managed Workerd, avoiding
source coverage instrumentation. The Cloudflare plugin configures inspector
compatibility settings for its test runtime. Reports use Istanbul's coverage
model and retain the text and LCOV reporters and Codecov upload. Coverage
explicitly includes package and Worker source files, including unimported files,
and excludes type declarations. No numerical coverage thresholds are configured.

V8 has [documented measurement limitations](https://github.com/AriPerkkio/ast-v8-to-istanbul#limitations):
unexecuted default arguments and statements after a throwing call can appear
covered. Assert defaults and failure-path behavior directly; percentages alone
do not prove execution. When changing providers, compare source inventories and
uncovered locations as well as totals.

The unit project exercises the root response, bounded body reading, request-body size and status handling, signature/target validation through HTTP responses, queue-job classification and processing, token-exchange response mapping, and all Worker factories. Separate Workerd integration projects load each Worker's real Wrangler configuration and entrypoint.

The processor integration project loads the processor Wrangler configuration,
runs a local `WorkloadIdentityIssuer` named-entrypoint fixture through a
Workerd Service Binding, and exercises the queue entrypoint's token exchange.
The test checks the broker request, exact GitHub token use, and queue acknowledgement or retry through Cloudflare message-batch helpers. This validates the local RPC serialization and method contract; it does not test
the separately deployed issuer implementation. The unit project uses
structural fixtures for validation failures.

The `built-workers-integration` project runs in Node and uses Wrangler's
`createTestHarness()` to build and run all three Workers with their production
compatibility dates and flags. It checks the root page, bodyless responses for
HEAD, unsupported methods and unknown paths, and rejection of matching webhooks
with an invalid signature or installation target. It sends signed Webhook
Deliveries through the receiver's configured queue to the processor and exercises
GitHub's success responses for both new and existing reactions.
Local issuer and broker fixtures validate the token exchange; a Node `fetch`
mock validates the GitHub reaction request and blocks other outbound requests.
The queue connection uses the source Wrangler configurations for local testing. This suite
complements the individual processor tests that assert acknowledgement and retry
behavior. The separately launched built Workers run outside Vitest's coverage collection.

Vitest's async-leak diagnostics use Node's `async_hooks`; Workerd does not
implement the hooks used by this detector. To investigate leaked resources in
the Node test harness, run:

```bash
node --run test -- --project built-workers-integration --detectAsyncLeaks
```

This diagnoses resources in the Node test process; it does not detect leaks
inside the Workers. Keep this slower diagnostic mode opt-in.

Choose required checks using [Contributing: Validation scope](../CONTRIBUTING.md#validation-scope).
`vitest.config.ts` owns the test projects and fixtures; `package.json` owns
the validation commands. Keep fixture-backed local integration results distinct
from verification of separately deployed services.

## Token Endpoint forwarding

The private `workers/cyspbot/src/token-proxy.ts` module owns the
[Token Endpoint forwarding contract](service-contract.md#token-endpoint-proxy)
using `env.GITHUB_APP_TOKEN_BROKER.fetch` with a fixed canonical HTTPS URL and
manual redirect handling. It never falls back to global fetch. The webhook
processor retains its separate broker binding and endpoint variable.

Workerd integration tests exercise the HTTP Service Binding, and built-Worker
tests route requests to a local broker Worker fixture while rejecting public
fetches. They check canonical App selection, request bytes, preserved admission
headers, and redirect rejection. They establish transport behavior, not the
origin or authenticity of an edge identity. Production ingress and spoofing
checks remain required; see `SECURITY.md` for the deployment trust requirements.
