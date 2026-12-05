#!/usr/bin/env bash
# =============================================================================================
#  MangaVault Lite - ELIMINAR TODOS los recursos de AWS y detener los gastos.
#
#  BORRA DE FORMA DEFINITIVA los PDF, portadas, la biblioteca y los usuarios en la nube.
#  Descarga antes los PDF que quieras conservar (botón Descargar de cada tomo).
#  Procedimiento completo y comprobaciones manuales: docs/DEPLOYMENT.md (sección 8)
#
#  Uso: bash infra/scripts/teardown.sh <perfil> <region> [nombre-stack=mangavault-lite]
# =============================================================================================
set -euo pipefail
PROFILE="$1"; REGION="$2"; STACK="${3:-mangavault-lite}"
export AWS_PROFILE="$PROFILE" AWS_REGION="$REGION"

aws sts get-caller-identity --output table
read -r -p "Se borrará el stack '${STACK}' en ${REGION} con TODOS sus datos. Escribe 'eliminar ${STACK}': " ok
[ "$ok" = "eliminar ${STACK}" ] || { echo "Cancelado."; exit 1; }

OUTS=$(aws cloudformation describe-stacks --stack-name "$STACK" --output json 2>/dev/null || echo '{}')
get() { echo "$OUTS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));const o=(d.Stacks?.[0]?.Outputs??[]).find(o=>o.OutputKey==='$1');process.stdout.write(o?o.OutputValue:'')"; }
LIB=$(get LibraryBucketName); SITE=$(get SiteBucketName)

empty_bucket() {   # borra objetos, versiones y marcadores (por si alguien activó el versionado)
  local b="$1"; [ -n "$b" ] || return 0
  aws s3api head-bucket --bucket "$b" 2>/dev/null || return 0
  echo "-- vaciando s3://$b"
  aws s3 rm "s3://$b" --recursive --only-show-errors || true
  while :; do
    local batch
    batch=$(aws s3api list-object-versions --bucket "$b" --max-items 1000 --output json \
      --query '{Objects: [Versions[].{Key:Key,VersionId:VersionId}, DeleteMarkers[].{Key:Key,VersionId:VersionId}][] }')
    [ "$(echo "$batch" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(String((d.Objects||[]).filter(Boolean).length))")" = "0" ] && break
    echo "$batch" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));d.Objects=d.Objects.filter(Boolean);d.Quiet=true;process.stdout.write(JSON.stringify(d))" > /tmp/mv-del.json
    aws s3api delete-objects --bucket "$b" --delete file:///tmp/mv-del.json > /dev/null
  done
  aws s3api list-multipart-uploads --bucket "$b" --query 'Uploads[].[Key,UploadId]' --output text 2>/dev/null | \
    while read -r key id; do [ -n "${id:-}" ] && [ "$key" != "None" ] && aws s3api abort-multipart-upload --bucket "$b" --key "$key" --upload-id "$id"; done
}

echo "== 1. Vaciar buckets (CloudFormation no borra buckets con contenido)"
empty_bucket "$LIB"
empty_bucket "$SITE"

echo "== 2. Borrar el stack (Cognito, Lambda, URL, CloudFront, buckets, presupuesto, logs)"
sam delete --stack-name "$STACK" --region "$REGION" --no-prompts
aws cloudformation wait stack-delete-complete --stack-name "$STACK" || true

echo "== 3. Restos que no pertenecen al stack"
# Grupo de registros que Lambda crea si la función se invocó antes de existir el del stack
aws logs delete-log-group --log-group-name "/aws/lambda/${STACK}-api" 2>/dev/null || true
echo "-- Bucket de artefactos de SAM (aws-sam-cli-managed-default): se conserva por si lo usan otros proyectos."
echo "   Para borrarlo también: vacíalo y ejecuta 'sam delete --stack-name aws-sam-cli-managed-default'."

echo "== 4. Verificación (debe salir vacío)"
aws cloudformation describe-stacks --stack-name "$STACK" 2>&1 | grep -q "does not exist" && echo "stack: eliminado" || echo "¡ATENCIÓN! el stack sigue existiendo"
aws s3api list-buckets --query "Buckets[?starts_with(Name, '${STACK}-')].Name" --output text
aws cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='${STACK}-users'].Id" --output text
aws lambda list-functions --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text
aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}" --query 'logGroups[].logGroupName' --output text
aws budgets describe-budgets --account-id "$(aws sts get-caller-identity --query Account --output text)" \
  --query "Budgets[?BudgetName=='${STACK}-mensual'].BudgetName" --output text 2>/dev/null || true
echo "Revisa además en la consola: Billing → Bills (mes en curso) y Cost Explorer en las próximas 24-48 h."
