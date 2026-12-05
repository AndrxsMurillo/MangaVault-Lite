# MangaVault Lite

> A lightweight cloud-based digital manga and PDF library management system powered by AWS.

![Node](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=nodedotjs&logoColor=white)
![AWS SAM](https://img.shields.io/badge/IaC-AWS%20SAM-FF9900?logo=amazonaws&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Version](https://img.shields.io/badge/version-4.7.1--lite-6d4aff)

MangaVault Lite is a **private, single-owner** web app to upload, organize, search and download
your own PDF files (manga volumes, comics or any PDF), stored in your own AWS account.

It is a static single-page app (vanilla JavaScript ES modules, no framework) plus a small AWS Lambda
API. PDFs never pass through Lambda: the browser uploads and downloads them directly to and from a
private S3 bucket using short-lived presigned URLs.

> **Content notice:** MangaVault Lite is a storage tool. It does not include, link to or
> distribute any manga or copyrighted content. Only upload files you have the right to store.

---

## Table of contents

- [Why](#why) · [Features](#features) · [Tech stack](#tech-stack) · [Architecture](#architecture)
- [Run locally (no AWS)](#run-locally-no-aws) · [Tests](#tests) · [Deploy to AWS](#deploy-to-aws)
- [Costs](#estimated-costs) · [Security](#security) · [Limitations](#current-limitations)
- [Screenshots](#screenshots) · [Roadmap](#roadmap) · [Contributing](#contributing) · [License](#license)

## Why

Keeping a personal PDF collection across devices usually means either a generic cloud drive (no
notion of series/volumes, no covers, no "next unread volume") or a heavy self-hosted server.
MangaVault Lite sits in between: a minimal, serverless library that costs cents per month on AWS,
with no database and no always-on server.

## Features

Everything below is **implemented and covered by automated tests** (see [Tests](#tests)).

**Library**
- Automatic covers generated in the browser from the first page of each PDF (PDF.js, read by HTTP
  range requests, so large files are never fully loaded in memory). Any page can be chosen as cover.
- Organization by series and volume, inferred from the file name and editable.
- Instant search (accent- and case-insensitive, `/` shortcut).
- Read / unread status per volume (single or bulk), last-download date, per-series progress ring.
- Series status: Complete / Ongoing / Paused, with filter; "Missing volumes" hint.
- "Continue reading" row and a "Next volume" button that downloads the first unread volume.

**Files**
- Single and multiple upload (button or drag & drop) with progress and retry.
- Duplicate detection by SHA-256 (computed in a Web Worker in 4 MB chunks, verified server-side).
- Direct download of the original PDF with its original file name.
- Single and bulk deletion (permanent).
- Storage indicator and a **5 GB quota enforced by the server**.

**Session & resilience**
- Private sign-in with Amazon Cognito (no public sign-up). Integrated username/password form using
  Cognito SRP (implemented with `BigInt` + WebCrypto, no dependencies), with the Cognito hosted page
  as fallback. Optional TOTP MFA (`RequireMfa` parameter, **on by default**).
- Tokens kept in memory only; token revocation on sign-out; automatic sign-out after 15 minutes of
  inactivity across tabs (with a 60 s warning, never interrupting an upload).
- Every network operation has a timeout; errors say which service failed (sign-in, API, storage or
  site) and offer "Retry".
- Responsive dark UI (desktop, tablet, mobile); runs on Chromium 80+ (covers need Chromium 119+).

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | HTML, CSS, vanilla JavaScript (ES modules), Web Workers, WebCrypto |
| PDF rendering | [PDF.js](https://github.com/mozilla/pdf.js) 6.2.108 (vendored, Apache-2.0) |
| Backend | Node.js 24 on AWS Lambda (function URL), `@aws-sdk/client-s3` |
| Auth | Amazon Cognito user pool (Lite tier), JWT (RS256) verified in Lambda |
| Storage | Amazon S3 (private, encrypted, Block Public Access) |
| Delivery | Amazon CloudFront with Origin Access Control and security headers |
| Infrastructure as code | AWS SAM / CloudFormation (`infra/template.yaml`) |
| Cost guardrails | AWS Budgets alerts, server-side quota, reserved concurrency |
| Testing | `node:test`, Python + Playwright (Chrome), local AWS mock server |

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (static SPA, no persistent data)"]
    UI["UI · library · uploads"]
    AUTH["Auth (Cognito SRP)<br/>tokens in memory"]
    PDF["PDF.js<br/>cover rendering"]
    HASH["Web Worker<br/>SHA-256"]
  end
  CF["CloudFront<br/>(OAC, security headers)"]
  SITE[("S3 site bucket<br/>private")]
  COG["Amazon Cognito<br/>user pool · group 'owner'"]
  API["Lambda function URL<br/>verifies JWT · quota · presigns"]
  LIB[("S3 library bucket<br/>private · SSE · TLS only")]
  BUD["AWS Budgets<br/>alerts only"]

  UI -->|HTTPS| CF --> SITE
  AUTH -->|SRP / refresh / revoke| COG
  UI -->|Bearer JWT| API
  API -->|JWKS| COG
  API -->|state/&lt;sub&gt;.json, presigned URLs| LIB
  UI -->|PUT / GET with presigned URL| LIB
```

- **No database.** Each owner's library (metadata + quota) is one JSON object in S3
  (`state/<sub>.json`), updated with S3 conditional writes (compare-and-swap).
- **Upload flow:** browser hashes the file → API reserves quota and returns a presigned PUT bound to
  size and SHA-256 → browser uploads to `staging/` → API verifies size, hash and PDF signature and
  moves it to `library/`. `staging/` objects expire after 1 day.
- **Download flow:** API returns a presigned GET (5 min) with `Content-Disposition: attachment`.

More detail: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Repository layout

```
index.html, css/, js/        Frontend (ES modules, no build step)
assets/                      Logo, icons, fonts (OFL)
vendor/pdfjs/                PDF.js subset (Apache-2.0, unmodified)
backend/                     Lambda API (src/), tests (test/) and in-memory fakes (testing/)
infra/                       SAM template, samconfig, deploy/teardown scripts, static validator
tests/                       Unit, E2E (Playwright), compatibility, visual/a11y checks, AWS mock
docs/                        Architecture, deployment, costs, testing, screenshots
```

## Run locally (no AWS)

Requirements: **Node.js 20+**. No `npm install` is needed to run the app against the mock.

```bash
git clone https://github.com/AndrxsMurillo/MangaVault-Lite.git
cd MangaVault-Lite
node tests/mock-aws/server.mjs 8090      # → http://127.0.0.1:8090
```

The mock server serves the app, a simulated Cognito, the **real backend code** and a simulated
private S3 on a single origin, all in memory. Fictitious test users (mock only):

| User | Password | Role |
|---|---|---|
| `owner` | `Clave-De-Prueba-1` | authorized |
| `otra` | `Clave-De-Prueba-2` | another account |
| `intruso` | `Clave-De-Prueba-3` | not in the `owner` group |

Synthetic test PDFs can be generated with `python3 tests/fixtures/generate_fixtures.py`
(requires `reportlab`). The UI is currently in Spanish (see [Limitations](#current-limitations)).

## Tests

| Suite | Command | Needs |
|---|---|---|
| Frontend unit tests | `node --test tests/unit/*.test.mjs` | Node 20+ |
| Backend tests (S3/Cognito fakes) | `cd backend && node --test test/*.test.mjs` | Node 20+ |
| SAM template static validation | `python3 infra/validate_template.py` | Python 3, PyYAML |
| Unused code / dependency check | `python3 tests/check_dependencies.py` | Python 3 |
| Browser compatibility (static) | `python3 tests/compat/check_compat.py` | Python 3 |
| Everything, incl. E2E in Chrome | `bash tests/run_all.sh` | + Playwright, Pillow, reportlab, Google Chrome |

No test contacts AWS. The E2E suites generate synthetic 50/100/200 MB PDFs in `/tmp/mv_large`.
The rollback test (`run_auth.py`) runs only when a v4.6.0 copy is provided via `MV_BASELINE_V46`;
otherwise it is reported as skipped. GitHub Actions runs the Node and Python static suites on every
push and pull request (`.github/workflows/ci.yml`).

## Deploy to AWS

> ⚠️ Deploying creates billable resources. Read [`docs/COSTS.md`](docs/COSTS.md) first.

Prerequisites: an AWS account, **AWS CLI v2 ≥ 2.32** signed in with temporary credentials
(`aws login --profile <profile>`; never root, never long-lived access keys), **AWS SAM CLI**,
Node.js 20+, Python 3 with PyYAML, and Git Bash on Windows.

```bash
export MANGAVAULT_DESPLIEGUE_AUTORIZADO=si      # explicit opt-in required by the script
bash infra/scripts/deploy.sh <aws-profile> us-east-1 <cognito-domain-prefix> <alert-email>
```

The script refuses the root account, shows the target account and asks you to type `desplegar`,
runs tests, builds and deploys the stack (CloudFormation asks to confirm the change set), publishes
the site, generates `app-config.json` (public values only) and creates the owner user.
Full step-by-step guide, smoke tests and **teardown** (`infra/scripts/teardown.sh`):
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

### AWS configuration (`infra/template.yaml` parameters)

| Parameter | Default | Meaning |
|---|---|---|
| `RequireMfa` | `true` | TOTP MFA for sign-in |
| `StorageLimitBytes` | 5 GB | Server-side quota per owner |
| `MonthlyBudgetUsd` | 5 | Budget used for alert thresholds |
| `ReservedConcurrency` | 0 (= no reservation) | Set to 5 once your account's Lambda quota allows it |
| `LogRetentionDays` | 14 | CloudWatch Logs retention |
| `CognitoDomainPrefix`, `AlertEmail` | — | Supplied by `deploy.sh` |

## Estimated costs

AWS prices checked on 2 Dec 2026 for us-east-1, single owner, taxes excluded
(details and sources in [`docs/COSTS.md`](docs/COSTS.md)):

| Scenario | Stored | Monthly activity | Estimate |
|---|---|---|---|
| Minimal | 1 GB | 20 uploads, 20 downloads | ≈ 0.03 USD/month |
| Full library | 5 GB | 50 uploads, 100 downloads | ≈ 0.12 USD/month |
| Heavy | 5 GB | 150 GB downloaded | ≈ 4.63 USD/month |

Lambda, Cognito (≤ 10,000 MAU), CloudFront and 100 GB/month of data transfer fall within AWS's
always-free allowances. **AWS Budgets only alerts; it does not stop spending.**

## Security

- Private buckets with Block Public Access, SSE-S3 encryption and a TLS-only policy; site served
  through CloudFront Origin Access Control.
- No public sign-up (`AllowAdminCreateUserOnly`), 14+ character passwords, optional TOTP MFA.
- Lambda verifies every request's access token: RS256 only, issuer, `token_use`, client ID, expiry,
  `owner` group membership.
- Presigned URLs are short-lived and bound to size and SHA-256; server re-verifies every upload.
- No secrets in the repository: `app-config.json` contains only public identifiers and is generated
  at deploy time. The template validator fails if keys or secrets appear in the template.
- The Lambda function URL is public (auth is done in code). Rejected requests are cheap but billable;
  see the cost risks in [`docs/COSTS.md`](docs/COSTS.md).

Report vulnerabilities privately as described in [`SECURITY.md`](SECURITY.md).

## Current limitations

- **UI, code comments and error messages are in Spanish.** English docs only for now.
- Single owner per deployment (one Cognito group `owner`); no sharing between users.
- No in-app PDF reader: files are downloaded and opened in your own reader.
- No S3 versioning: deletions are permanent. Keep your own backups.
- `backend/src/adapters/aws.mjs` (the thin AWS SDK adapter) is only exercised against real AWS,
  not by the automated tests, which use fakes.
- JPEG 2000 covers need WebAssembly; without it those PDFs simply show no cover.
- No WAF in front of the public Lambda URL.

## Screenshots

All screenshots use synthetic test PDFs and the local mock server.

| Sign-in | Library | Series |
|---|---|---|
| ![Sign-in](docs/screenshots/login_1366.png) | ![Library](docs/screenshots/lite_04_biblioteca.png) | ![Series](docs/screenshots/lite_06_manga.png) |

| Upload | Search | Mobile |
|---|---|---|
| ![Upload](docs/screenshots/lite_03_subida_multiple.png) | ![Search](docs/screenshots/lite_08_busqueda.png) | ![Mobile](docs/screenshots/lite_movil_biblioteca.png) |

## Roadmap

Planned (not implemented yet):

- [ ] English UI (i18n) with Spanish kept as a second language
- [ ] GitHub Actions job for the Playwright E2E suites
- [ ] Optional WAF / rate limiting in front of the API
- [ ] Optional S3 versioning or "trash" for recoverable deletes
- [ ] Translate code comments to English

## Contributing

Contributions are welcome. Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and the
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). Use the issue templates for bugs and feature requests.

## License

[MIT](LICENSE) © 2026 Andres Murillo.
Third-party components keep their own licenses: PDF.js (Apache-2.0, `vendor/pdfjs/LICENSE`),
DM Sans and Montserrat fonts (SIL OFL 1.1, `assets/fonts/`), PDF.js standard fonts and codecs
(licenses in `vendor/pdfjs/`).
