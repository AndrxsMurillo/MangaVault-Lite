#!/usr/bin/env bash
# =============================================================================================
#  MangaVault Lite - despliegue en AWS
#
#  NO EJECUTAR sin la autorización expresa del propietario. Crea recursos que pueden generar
#  costes (ver docs/COSTS.md). Pasos detallados y comprobaciones: docs/DEPLOYMENT.md
#
#  Requisitos: AWS CLI v2 >= 2.32 con sesión iniciada mediante `aws login --profile <perfil>`
#  (credenciales temporales; nunca claves de acceso ni la cuenta raíz), AWS SAM CLI, Node 20+.
#  En Windows: ejecutar desde Git Bash.
#  Uso:
#     export MANGAVAULT_DESPLIEGUE_AUTORIZADO=si          # confirmación explícita
#     export REQUIRE_MFA=false                            # opcional: sólo contraseña (por defecto true)
#     bash infra/scripts/deploy.sh <perfil> us-east-1 <prefijo-dominio-cognito> <correo-alertas>
# =============================================================================================
set -euo pipefail
cd "$(dirname "$0")/../.."

if [ "${MANGAVAULT_DESPLIEGUE_AUTORIZADO:-}" != "si" ]; then
  echo "Despliegue bloqueado: falta la autorización expresa del propietario."
  echo "Lee docs/DEPLOYMENT.md y, si está autorizado, exporta MANGAVAULT_DESPLIEGUE_AUTORIZADO=si"
  exit 2
fi
if [ $# -ne 4 ]; then
  echo "Uso: $0 <perfil-aws> <region> <prefijo-dominio-cognito> <correo-alertas>"; exit 2
fi
PROFILE="$1"; REGION="$2"; DOMAIN_PREFIX="$3"; EMAIL="$4"
STACK="mangavault-lite"
export AWS_PROFILE="$PROFILE" AWS_REGION="$REGION"
ARN=$(aws sts get-caller-identity --query Arn --output text)
case "$ARN" in *":root") echo "Rechazado: estás usando la cuenta raíz. Inicia sesión con el usuario IAM (aws login)."; exit 2;; esac

echo "== 0. Cuenta y región"
aws sts get-caller-identity --output table
read -r -p "¿Es la cuenta correcta y la región ${REGION}? Escribe 'desplegar' para continuar: " ok
[ "$ok" = "desplegar" ] || { echo "Cancelado."; exit 1; }

echo "== 1. Pruebas y validación (sin AWS)"
(cd backend && node --test test/*.test.mjs)   # sin dependencias: usa simuladores
# En Windows, «python3» puede ser el acceso directo de Microsoft Store (WindowsApps): se ignora.
PY=$(which -a python3 python py 2>/dev/null | grep -vi windowsapps | head -1)
[ -n "$PY" ] || { echo "No se encontró Python (instálalo o añádelo al PATH)."; exit 2; }
# En Git Bash, SAM CLI de Windows (sam.cmd) a veces no está en el PATH: se busca en su carpeta.
if ! command -v sam >/dev/null 2>&1; then
  for d in "/c/Program Files/Amazon/AWSSAMCLI/bin" "/c/Program Files (x86)/Amazon/AWSSAMCLI/bin"; do
    [ -f "$d/sam.cmd" ] && sam() { "$d/sam.cmd" "$@"; } && break
  done
fi
"$PY" infra/validate_template.py
(cd infra && sam validate --lint --region "$REGION")

echo "== 2. Construir y desplegar (CloudFormation pedirá confirmar el conjunto de cambios)"
# Valores comunes en infra/samconfig.toml; aquí se añaden los datos del propietario.
(cd infra && sam build && sam deploy --region "$REGION" --stack-name "$STACK" \
  --parameter-overrides "ReservedConcurrency=${RESERVED_CONCURRENCY:-0}" MonthlyBudgetUsd=5 StorageLimitBytes=5368709120 \
    LogRetentionDays=14 "CognitoDomainPrefix=${DOMAIN_PREFIX}" "AlertEmail=${EMAIL}" "RequireMfa=${REQUIRE_MFA:-true}")

echo "== 3. Configuración pública del navegador"
OUTS=$(aws cloudformation describe-stacks --stack-name "$STACK" --output json)
get() { echo "$OUTS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.Stacks[0].Outputs.find(o=>o.OutputKey==='$1').OutputValue)"; }
SITE_BUCKET=$(get SiteBucketName); DIST_ID=$(get DistributionId); SITE_URL=$(get SiteUrl); POOL_ID=$(get UserPoolId)
rm -rf dist && mkdir -p dist
cp -r index.html css js vendor assets dist/
echo "$OUTS" | node infra/scripts/generate-app-config.mjs > dist/app-config.json
cat dist/app-config.json

echo "== 4. Publicar el sitio (bucket privado; sólo CloudFront puede leerlo)"
aws s3 sync dist/ "s3://${SITE_BUCKET}/" --delete --only-show-errors
aws s3 cp dist/index.html "s3://${SITE_BUCKET}/index.html" --cache-control "no-cache" --only-show-errors
aws s3 cp dist/app-config.json "s3://${SITE_BUCKET}/app-config.json" --cache-control "no-cache" --content-type application/json --only-show-errors
# Tipos explícitos para las fuentes (en Windows el tipo deducido por extensión puede variar).
aws s3 cp dist/assets/fonts/ "s3://${SITE_BUCKET}/assets/fonts/" --recursive --exclude "*" --include "*.woff" --content-type font/woff --only-show-errors
aws s3 cp dist/assets/ "s3://${SITE_BUCKET}/assets/" --recursive --exclude "*" --include "*.svg" --exclude "fonts/*" --content-type image/svg+xml --only-show-errors
MSYS_NO_PATHCONV=1 aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/index.html" "/app-config.json" "/js/*" "/css/*" "/assets/*" > /dev/null

echo "== 5. Usuario propietario (el registro público está desactivado)"
EXISTING=$(aws cognito-idp list-users-in-group --user-pool-id "$POOL_ID" --group-name owner --query 'length(Users)' --output text)
if [ "${EXISTING:-0}" != "0" ]; then
  echo "Ya existe el usuario propietario: no se crea otro (actualización)."
  echo; echo "Listo: ${SITE_URL}"; exit 0
fi
read -r -p "Nombre de usuario del propietario: " OWNER
aws cognito-idp admin-create-user --user-pool-id "$POOL_ID" --username "$OWNER" \
  --user-attributes Name=email,Value="$EMAIL" Name=email_verified,Value=true --desired-delivery-mediums EMAIL > /dev/null
aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL_ID" --username "$OWNER" --group-name owner
if [ "${REQUIRE_MFA:-true}" = "true" ]; then
  echo "Se ha enviado una contraseña temporal a ${EMAIL}. En el primer acceso se pedirá cambiarla y configurar la app TOTP."
else
  echo "Se ha enviado una contraseña temporal a ${EMAIL}. En el primer acceso se pedirá cambiarla (MFA desactivado: RequireMfa=false)."
fi

echo
echo "Listo: ${SITE_URL}"
echo "Confirma la suscripción a las alertas de presupuesto en tu correo y sigue las pruebas de humo de docs/DEPLOYMENT.md."
