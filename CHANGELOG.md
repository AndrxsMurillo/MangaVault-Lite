# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions before the first public release were developed privately; their summaries below come
from the internal implementation reports.

## [Unreleased]

### Added
- English documentation (`README.md`, `docs/`), MIT license, contribution and security policies,
  issue/PR templates and a GitHub Actions workflow for the Node and Python static test suites.

### Changed
- `infra/samconfig.toml` no longer overrides `RequireMfa`, so `sam deploy` uses the template
  default (MFA on). `deploy.sh` behavior is unchanged (`REQUIRE_MFA`, default `true`).
- The in-app "AWS free plan ending" banner is disabled by default (`FREE_PLAN.end = null` in
  `js/config.js`); it was specific to the original deployment.
- The v4.6.0 rollback E2E test is reported as skipped when no baseline copy is provided.

## [4.7.1-lite]

### Added
- Timeouts on every operation (API, S3 upload/download, covers, site config, sign-in).
- "Retry" in library loading, downloads, uploads, cover picker, site config and sign-in form.
- Error messages that identify the failing service (Cognito, API, S3 or CloudFront).

### Changed
- Minimum Chromium to start the app lowered from 85 to 80.
- Without WebAssembly, JPEG 2000 PDFs show no cover instead of a blank one.

### Fixed
- A download with S3 unavailable no longer replaces the app with the browser's error page.

## [4.7.0-lite]

### Added
- Integrated sign-in form using Cognito SRP (`js/auth/srp.js`, no dependencies), temporary-password
  flow, refresh via `REFRESH_TOKEN_AUTH` and sign-out with `RevokeToken`.
- Cognito hosted page kept as a fallback sign-in path.

## [4.6.0-lite]

### Changed
- Visual redesign of the main screens.

## [4.5.0-lite]

### Added
- Bundled fonts (DM Sans + Montserrat), blurred cover header, progress ring on covers,
  completion celebration, notices with icons.

## [4.4.0-lite]

### Added
- Missing-volumes hint, series status (Complete / Ongoing / Paused) with filter, choose any page
  as cover.

## [4.3.0-lite]

### Added
- "Continue reading" row, "Read" ribbon, storage usage pill, series header tinted with the cover
  color, decorative sign-in screen.
