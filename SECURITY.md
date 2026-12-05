# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 4.7.x | ✅ |
| < 4.7 | ❌ |

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Use GitHub's private vulnerability reporting: go to the **Security** tab of this repository and
click **Report a vulnerability**. Include:

- affected component (frontend, `backend/`, `infra/template.yaml`, scripts),
- steps to reproduce or a proof of concept against the **local mock** (`tests/mock-aws`),
- impact and any suggested fix.

You can expect an acknowledgement within 7 days. This is a personal project maintained in spare
time, so fixes are best-effort; you will be credited in the changelog unless you prefer otherwise.

**Do not test against deployments you do not own.** Every MangaVault Lite deployment is a private,
single-owner instance in someone's AWS account.

## Security design summary

- No secrets in the repository; `app-config.json` holds only public identifiers generated at deploy time.
- Private S3 buckets (Block Public Access, SSE-S3, TLS-only), CloudFront with Origin Access Control.
- Cognito with public sign-up disabled; TOTP MFA on by default (`RequireMfa`).
- Lambda verifies RS256 access tokens (issuer, client, `token_use`, expiry, `owner` group).
- Short-lived presigned URLs bound to size and SHA-256; server-side verification of every upload.

## Known limitations

- The Lambda function URL is public (`AuthType: NONE`, auth enforced in code). Unauthenticated
  requests are rejected quickly but are still billable; there is no WAF in front of it.
- AWS Budgets alerts do not stop spending.
