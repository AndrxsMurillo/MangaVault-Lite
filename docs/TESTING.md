# Testing

No test contacts AWS. Cloud services are simulated by `tests/mock-aws/server.mjs` (Cognito, S3
with SigV4 verification) and by in-memory fakes in `backend/testing/`.

| Suite | Command | Count (v4.7.1) | Requirements |
|---|---|---|---|
| Frontend unit | `node --test tests/unit/*.test.mjs` | 30 | Node 20+ |
| Backend (S3/Cognito fakes, JWT, SigV4) | `cd backend && node --test test/*.test.mjs` | 36 | Node 20+ |
| SAM template static validation | `python3 infra/validate_template.py` | 77 checks | Python 3 + PyYAML |
| Unused code / assets / dependencies | `python3 tests/check_dependencies.py` | 28 checks | Python 3 |
| Browser compatibility (static) | `python3 tests/compat/check_compat.py` | — | Python 3 |
| E2E library (50/100/200 MB, SHA-256, quota, delete, session, mobile) | `python3 tests/e2e/run_lite.py` | 24 | Playwright, Pillow, reportlab, Chrome |
| E2E sign-in (SRP, refresh, revoke, lockout, temp password, rollback) | `python3 tests/e2e/run_auth.py` | 16 | same + optional `MV_BASELINE_V46` |
| E2E per-service failures and retry | `python3 tests/e2e/run_failures.py` | 14 | same |
| Runtime compatibility (PDF.js with/without WASM) | `python3 tests/compat/run_compat.py` | 3 | same |
| Visual & accessibility (contrast, keyboard, 6 widths, reduced motion) | `python3 tests/visual/checks.py` | 14 | same |

Run everything with `bash tests/run_all.sh`. Results are written to `tests/results/` and summarized
in `RESULTADOS_PRUEBAS.md` (both git-ignored).

```bash
pip install playwright pillow reportlab pyyaml
python3 -m playwright install chrome   # or have Google Chrome installed
```

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request: frontend unit tests, backend tests,
template validation, dependency check and static compatibility check. The browser E2E suites are
not run in CI yet (see the roadmap).

## Not covered by automated tests

- `backend/src/adapters/aws.mjs` against real AWS (exercised only by a real deployment).
- `sam validate --lint`, `sam build`, `sam deploy` (need AWS SAM CLI and an account).
- Sign-in against real Cognito (the SRP implementation is checked against an independent
  reference, `tests/srp/reference_pycognito.py`, and the mock).
