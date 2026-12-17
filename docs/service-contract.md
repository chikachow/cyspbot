# Service contract

This document is authoritative for the observable behavior implemented by cyspbot.

## Routes

| Route              | Method | Purpose                                                    | Success         |
| ------------------ | ------ | ---------------------------------------------------------- | --------------- |
| `/`                | `GET`  | Identify cyspbot as a bot                                  | `200` HTML      |
| `/token`           | Any    | Forward to the deployment-configured broker Token Endpoint | Broker response |
| `/github/webhooks` | `POST` | Authenticate, classify, and queue GitHub App webhook jobs  | `202` JSON      |

`HEAD /` returns the same status and headers as `GET /` without a response body. Other methods at `/` return an empty `405` response with `Allow: GET, HEAD`. The cyspbot Worker handles exactly `/token` as described below and returns an empty `404` response for every other path, regardless of method. More specific production Worker routes run before the root Worker and own the response within their route patterns. Unsupported methods on `/github/webhooks` return `405` problem details with `Allow: POST`.

## Root page

The `/` response has media type `text/html; charset=utf-8` and is equivalent to the minimal document:

```html
<!doctype html><title>cyspbot</title>
<p>beep, boop. i am a bot.</p>
```

## Webhook request requirements

The receiver requires a configured `GITHUB_APP_ID` containing one or more ASCII
decimal digits and a non-empty string Webhook Secret. The receiver validates
the configured GitHub App ID and the resolved secret before authenticating a
delivery. A missing or malformed GitHub App ID, or a missing, empty, non-string,
or unreadable Webhook Secret, returns `500` without publishing a Webhook Job.

Each delivery requires:

- a primary media type of `application/json` (parameters are allowed);
- a body no larger than `256 KiB`;
- `X-GitHub-Event`;
- `X-GitHub-Delivery`;
- `X-Hub-Signature-256` in GitHub's lowercase `sha256=<64 lowercase hex characters>` form;
- `X-GitHub-Hook-Installation-Target-Type: integration`;
- `X-GitHub-Hook-Installation-Target-ID` equal to `GITHUB_APP_ID`; and
- a syntactically valid JSON body encoded as UTF-8.

The signature is verified over the exact request bytes using `GITHUB_WEBHOOK_SECRET`. The body is parsed only after its target and signature authenticate.

## Webhook responses

Accepted ping deliveries return:

```http
HTTP/1.1 202 Accepted
Content-Type: application/json

{"accepted":true,"event":"ping"}
```

Other accepted events return:

```http
HTTP/1.1 202 Accepted
Content-Type: application/json

{"accepted":true}
```

An authenticated `issue_comment` delivery creates a queue job only when its
`action` is `created` and the trimmed comment body is exactly
`/cyspbot status`. The job contains:

```json
{
  "kind": "github.issue-comment.status-reaction",
  "version": 1,
  "deliveryId": "delivery-123",
  "repository": {
    "owner": "chikachow",
    "name": "cyspbot"
  },
  "commentId": 42
}
```

The receiver waits for the queue write before returning `202`. Authenticated
events that do not classify to this job receive `202` without a queue write.

A version-1 Status Reaction Job contains exactly the fields shown above; its
`repository` contains exactly `owner` and `name`. The shared job parser rejects
extra fields and unsupported job kinds or versions. Webhook payloads allow
additional fields; the receiver consumes only those needed to classify the
delivery and derive the job.

The receiver validates the derived job before publication: comment IDs must be positive safe integers, delivery IDs must be non-empty, and repository parts must be non-empty, at most 100 characters, and contain no path separators, query/fragment delimiters, or control characters. Repository parts must also be well-formed Unicode strings and cannot be `.` or `..`, so URL encoding neither throws nor changes the repository path. Payloads that cannot produce a valid job are acknowledged without a queue write. The receiver does not apply repository authorization filtering. A queue write failure
returns `503 Service Unavailable`. GitHub does not automatically redeliver
failed webhooks. Ingress is best effort until publication succeeds; operators
manually redeliver failed deliveries after resolving the cause. See
[delivery recovery](deployment.md#delivery-recovery).

The processor requests a [GitHub App Installation Access Token](implementation.md#token-exchange-client) with
`issues:write pull_requests:write` for the canonical GitHub Repository Resource and posts the
`eyes` reaction to the comment. GitHub `200` and `201` responses complete the
job. The processor follows at most three `301`, `302`, `307`, or `308` redirects,
preserving the reaction POST, body, and authorization. Redirect destinations must
remain on `https://api.github.com` without URL credentials. A supported redirect
with an unparseable `Location` URL or a chain requiring more than three permitted
redirects retries through the queue. Diagnostics record `redirectFailure` as
`invalid_location` or `too_many_redirects`; the `Location` header is not logged.
Missing `Location`, unsupported redirect statuses, and disallowed destinations
stop the request without following the redirect; the job retries through the queue.
Cancellation of unused response bodies is best effort and does not
delay acknowledgement or cause a retry. Every failure while processing a valid
job retries, including issuer failures, broker denials or malformed responses,
GitHub HTTP errors, and network failures. Only GitHub `200` and `201` complete
a valid job. Invalid queue jobs are acknowledged and rejected before requesting
credentials. The queue uses one-message batches, five
retries, a 60-second default retry delay, and the
`cyspbot-github-webhook-jobs-dlq` dead-letter queue. GitHub HTTP error responses honor numeric
`Retry-After` and exhausted primary-quota `X-RateLimit-Reset` headers, using
the longer wait with a 60-second minimum and Cloudflare's 24-hour maximum.
Without a valid hint, GitHub HTTP error responses use exponential backoff starting at
60 seconds, capped at 24 hours. Transport, issuer, and broker failures use the
queue's 60-second default. Cloudflare transfers jobs that exhaust the retry
budget to the dead-letter queue for operator recovery; the processor does not
acknowledge failed valid jobs or infer exhaustion from their attempt count.

GitHub error-body diagnostics have a one-second total read budget and a 16 KiB
size limit. On timeout the processor cancels the unfinished read, retains status
and header diagnostics, and logs `bodyReadTimedOut: true`. Stream failures and
size-limit failures retain header diagnostics and log `bodyReadFailed: true`.
Error-body contents and read failures affect diagnostics, not whether the job
retries. Available response headers still determine the retry delay.

The processor has no application deadline for Workload Identity Token issuance,
the broker exchange (including its response body), or the GitHub reaction request.
A stalled dependency can therefore hold an attempt until Cloudflare's
[15-minute consumer wall-time limit](https://developers.cloudflare.com/queues/platform/limits/).
The one-second diagnostic-body budget does not bound the whole attempt, and the
queue's retry delay is a wait after failure, not a deadline for detecting it.
This policy does not promise a shorter recovery time or an end-to-end reaction
completion time; queue scheduling and retention also affect recovery.

Rejections use RFC 9457-style problem-details JSON with `type`, `title`, and `status` fields:

| Condition                                                  | Status |
| ---------------------------------------------------------- | -----: |
| Missing or malformed GitHub App ID configuration           |  `500` |
| Missing, empty, or unreadable Webhook Secret configuration |  `500` |
| Non-string Webhook Secret                                  |  `500` |
| Non-JSON media type                                        |  `415` |
| Body exceeds `256 KiB`                                     |  `413` |
| Missing event, delivery, or signature header               |  `400` |
| Target type or target App ID mismatch                      |  `401` |
| Malformed or invalid signature                             |  `401` |
| Authenticated body is not UTF-8 JSON                       |  `400` |
| Malformed `Content-Length` or unreadable request body      |  `400` |
| A matching job cannot be written to the queue              |  `503` |

Repeated delivery IDs are accepted. Queue delivery is at least once, and the
processor treats both successful GitHub reaction response statuses as
completion, so repeated jobs do not require a separate deduplication store.

## Logging and retention

Rejected deliveries may log the delivery ID, event, Cloudflare Ray ID, and response status. Raw request bodies, signature values, and webhook secrets are not logged or retained.

Processor failures log the queue message ID, delivery ID (at most 128 characters), attempt count, status, and bounded GitHub diagnostics or a recognized OAuth error code. Unrecognized broker codes are logged as `unrecognized_error`; broker descriptions and credentials are excluded.

Receiver queue write failures log the delivery ID and event name. The processor
sets the `error` log field to `GitHubReactionError`, `GitHubAppTokenBrokerError`,
or `unexpected_error` according to the failure type. Dependency exception names,
messages, and stacks are excluded from these failure logs.

## Token Endpoint proxy

The cyspbot Worker forwards exactly `/token` to the deployment-owned canonical
`/github/apps/{app_slug}/token` HTTPS URL through the required
`GITHUB_APP_TOKEN_BROKER` HTTP Service Binding.
It preserves the method and request bytes. The configured URL determines the
App path; the Service Binding selects the broker Worker. Both are deployment-owned,
and incoming query parameters cannot change them. Incoming `Host` is discarded. The proxy sets
`x-real-ip` from edge-supplied `CF-Connecting-IP`, or removes it if that header is
absent; other headers are forwarded subject to Cloudflare's subrequest behavior.
The incoming `CF-Connecting-IP` is retained. The broker uses it for admission,
not token authorization, and retains its shared `unknown` bucket when it is
absent. Public ingress must establish trustworthy identity; Service Binding
callers can supply these headers, as described in `SECURITY.md`.
It returns non-3xx broker response status, headers, and bytes unchanged,
including OAuth failures and admission responses. It does not cache responses,
follow or forward redirects, parse tokens, retry requests, or fall back to public fetch. The broker owns request limits,
OIDC verification, policy, GitHub I/O deadlines, and issuance observations.
Endpoint configuration and the binding are used only for `/token`; missing or invalid configuration does not affect the root page or unmatched paths, which make no outbound requests.
Every upstream 3xx response, invalid endpoint configuration, missing or unusable binding, or binding transport failure
before an upstream response is received returns `503` with
`{"error":"temporarily_unavailable"}`, `Cache-Control: no-store`, and
`Pragma: no-cache`; upstream redirect headers and bodies are discarded. `/token/` and other path variants remain unknown routes.

## Token Exchange Client

The internal Token Exchange Client accepts broker response bodies up to `64 KiB`
encoded as valid UTF-8 JSON. It rejects malformed encoding in both success and
error responses. A malformed success response fails token acquisition; a
malformed error response retains the HTTP status and uses `invalid_response` as
the OAuth error code. These failures cause the Webhook Processor to retry the job.
The client requires a non-blank Workload Identity Token before contacting the broker.
It validates consumed broker response fields and ignores unconsumed extensions.
