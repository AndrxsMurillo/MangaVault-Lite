# Architecture

MangaVault Lite has one purpose: **store, organize and download PDFs privately** for a single
owner, at the lowest possible AWS cost and operational effort.

## Components

| Component | Where | Responsibility |
|---|---|---|
| SPA | `index.html`, `js/`, `css/` | UI, sign-in, hashing, cover rendering, direct S3 transfers |
| Auth client | `js/auth/` | Cognito SRP sign-in, refresh, revoke; tokens kept in memory only |
| Cover service | `js/services/covers.js` | PDF.js renders page → JPEG; remote PDFs read by HTTP ranges (64 KB chunks) |
| Hash worker | `js/workers/hashWorker.js` | SHA-256 in 4 MB chunks off the main thread |
| API | `backend/src/handler.mjs` | Lambda function URL; CORS restricted to the CloudFront origin |
| JWT verification | `backend/src/auth/jwt.mjs` | RS256 only; checks `iss`, `token_use=access`, `client_id`, `exp/iat/nbf`, `sub`, `owner` group |
| Library service | `backend/src/core/service.mjs` | Quota reservation, presigning, upload verification, state updates |
| State store | `backend/src/core/state.mjs` | `state/<sub>.json` in S3, updated with conditional writes (ETag CAS) |
| SigV4 presigner | `backend/src/core/sigv4.mjs` | Presigned URLs (tested against AWS's documented example vectors) |
| AWS adapter | `backend/src/adapters/aws.mjs` | Thin wrapper over `@aws-sdk/client-s3` (only part not covered by tests) |
| Infrastructure | `infra/template.yaml` | Cognito, Lambda + URL, 2 S3 buckets, CloudFront + OAC, Logs, Budgets |

## S3 layout (library bucket)

```
state/<sub>.json        library metadata + quota usage for one owner
staging/<sub>/...       uploads in progress (lifecycle: expire after 1 day)
library/<sub>/...       verified PDFs and cover JPEGs
```

## Upload sequence

```mermaid
sequenceDiagram
  participant B as Browser
  participant L as Lambda API
  participant S as S3 (library)
  B->>B: SHA-256 in Web Worker, cover from page 1 (PDF.js)
  B->>L: POST upload intent (size, sha256, name) + Bearer JWT
  L->>S: read state/<sub>.json, reserve quota (conditional write)
  L-->>B: presigned PUT (bound to size + SHA-256) to staging/
  B->>S: PUT file directly
  B->>L: complete upload
  L->>S: verify size, checksum, PDF signature; move to library/; update state
  L-->>B: updated library
```

Downloads use a presigned GET valid for 5 minutes with `Content-Disposition: attachment`, so the
original file name is preserved.

## Why no database and why keep Lambda

- **No DynamoDB:** a single owner's metadata fits comfortably in one JSON object. S3 conditional
  writes give safe concurrent updates, and it removes a service from the bill and the template.
- **Lambda stays:** the browser must never hold credentials that can write anywhere in the bucket.
  Lambda is the trust boundary that verifies the JWT, enforces the quota and issues narrowly scoped
  presigned URLs. It stays within the always-free Lambda allowance for this workload.

## Cost guardrails

Server-side 5 GB quota · optional reserved concurrency · 5-minute download URLs · `staging/`
expiry · no versioning · 14-day log retention · AWS Budgets alerts on **gross** cost (credits
excluded, so alerts still fire on accounts with promotional credits).

## Browser support

The app starts on Chromium 80+. Automatic covers need PDF.js 6, i.e. Chromium 119+
(`Promise.withResolvers`); on older browsers everything else keeps working.
