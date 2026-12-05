# Contributing to MangaVault Lite

Thanks for your interest! This is a small project maintained by one person, so focused,
well-tested contributions are the most helpful.

## Ground rules

- Be respectful — see the [Code of Conduct](CODE_OF_CONDUCT.md).
- **Never commit real PDFs, manga or any copyrighted content.** Tests use synthetic PDFs generated
  by `tests/fixtures/*.py`.
- **Never commit secrets** (AWS keys, tokens, real `app-config.json` values, account IDs, emails).
- Security issues go through [SECURITY.md](SECURITY.md), not public issues.

## Getting started

```bash
git clone https://github.com/AndrxsMurillo/MangaVault-Lite.git
cd MangaVault-Lite
node tests/mock-aws/server.mjs 8090     # app + simulated AWS at http://127.0.0.1:8090
```

No AWS account is needed for development: the mock server runs the real backend code against
in-memory fakes of Cognito and S3.

## Before opening a pull request

Run at least the fast suites (same as CI):

```bash
node --test tests/unit/*.test.mjs
(cd backend && node --test test/*.test.mjs)
python3 infra/validate_template.py      # needs PyYAML
python3 tests/check_dependencies.py
python3 tests/compat/check_compat.py
```

If you change UI behavior, also run the browser suites (`bash tests/run_all.sh`; needs Playwright,
Pillow, reportlab and Google Chrome) and mention the results in the PR.

## Style

- Frontend: vanilla ES modules, no framework, no build step, no new runtime dependencies without
  discussion (`tests/check_dependencies.py` will flag unused code and assets).
- Keep the browser target in mind: the app must start on Chromium 80+
  (`tests/compat/check_compat.py`).
- New code and comments in English are welcome; existing comments are in Spanish.
- Small, focused commits with descriptive messages.

## Pull request process

1. Open an issue first for non-trivial changes so we can agree on the approach.
2. Fork, create a branch (`feature/...` or `fix/...`), make your change with tests.
3. Fill in the PR template; CI must pass.
4. By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
