#!/usr/bin/env bash
# Ejecuta TODAS las pruebas de MangaVault Lite y guarda los resultados en tests/results/.
# Nada de este script contacta con AWS: la nube se simula en local (tests/mock-aws).
# Uso: bash tests/run_all.sh
# Requisitos: Node 20+, Python 3 con playwright, Pillow, reportlab y PyYAML, y Google Chrome.
set -u
cd "$(dirname "$0")/.."
OUT=tests/results
mkdir -p "$OUT"
status=0

echo "== Unitarias del navegador (Node)"
node --test tests/unit/*.test.mjs > "$OUT/unit.tap" 2>&1 || status=1
grep -E "^# (tests|pass|fail)" "$OUT/unit.tap"

echo "== Backend con S3 y Cognito simulados (Node)"
(cd backend && node --test test/*.test.mjs) > "$OUT/backend.tap" 2>&1 || status=1
grep -E "^# (tests|pass|fail)" "$OUT/backend.tap"

echo "== Plantilla AWS SAM (validación estática, sin desplegar)"
python3 infra/validate_template.py > "$OUT/infra.txt" 2>&1 || status=1
tail -1 "$OUT/infra.txt"

echo "== Dependencias innecesarias"
python3 tests/check_dependencies.py > "$OUT/dependencias.txt" 2>&1 || status=1
tail -1 "$OUT/dependencias.txt"

echo "== E2E en Chrome contra la nube simulada (50/100/200 MB, SHA-256, cuota, borrado, sesión, móvil)"
python3 tests/e2e/run_lite.py > "$OUT/e2e_lite.log" 2>&1 || status=1
cp tests/e2e/last_lite_results.txt "$OUT/e2e_lite.txt" 2>/dev/null
cp tests/e2e/last_lite_metrics.json "$OUT/e2e_lite_metrics.json" 2>/dev/null
tail -1 "$OUT/e2e_lite.log"

echo "== E2E Fase 7.1: inicio de sesión integrado (SRP, renovación, revocación, bloqueo, temporal, red, almacenamiento, datos, reversión)"
python3 tests/e2e/run_auth.py > "$OUT/e2e_auth.log" 2>&1 || status=1
cp tests/e2e/last_auth_results.txt "$OUT/e2e_auth.txt" 2>/dev/null
tail -1 "$OUT/e2e_auth.log"

echo "== v4.7.1: fallos por servicio (Cognito, Lambda, S3, CloudFront: rechazo y cuelgue, «Reintentar»)"
python3 tests/e2e/run_failures.py > "$OUT/e2e_failures.log" 2>&1 || status=1
cp tests/e2e/last_failures_results.txt "$OUT/e2e_failures.txt" 2>/dev/null
tail -1 "$OUT/e2e_failures.log"

echo "== v4.7.1: compatibilidad con Chromium antiguo (revisión estática) y PDF.js con/sin WebAssembly"
python3 tests/compat/check_compat.py > "$OUT/compat_static.txt" 2>&1 || status=1
tail -1 "$OUT/compat_static.txt"
python3 tests/compat/run_compat.py > "$OUT/compat_runtime.log" 2>&1 || status=1
cp tests/compat/last_compat_results.txt "$OUT/compat_runtime.txt" 2>/dev/null
tail -1 "$OUT/compat_runtime.log"

echo "== Visuales y accesibilidad (contraste, teclado, 6 anchos, movimiento, recursos locales)"
python3 tests/visual/checks.py > "$OUT/visual.txt" 2>&1 || status=1
tail -1 "$OUT/visual.txt"

echo "== Entorno"
{ node --version; python3 --version; google-chrome --version 2>/dev/null || chromium --version 2>/dev/null; uname -sr; date -u +%FT%TZ; } > "$OUT/entorno.txt"
cat "$OUT/entorno.txt"

python3 tests/make_report.py && echo "Informe: RESULTADOS_PRUEBAS.md"
exit $status
