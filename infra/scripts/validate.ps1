# MangaVault Lite - validación previa al despliegue (Windows). NO despliega ni crea recursos.
#   powershell -ExecutionPolicy Bypass -File infra\scripts\validate.ps1
# 'Continue': en PowerShell 5.1, con 'Stop' cualquier aviso que sam/node escriban en stderr aborta el paso.
$ErrorActionPreference = 'Continue'
$env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'; $env:SAM_CLI_TELEMETRY = '0'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
foreach ($d in @("$env:ProgramFiles\Amazon\AWSCLIV2", "$env:ProgramFiles\Amazon\AWSSAMCLI\bin") + @(Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python3*", "$env:ProgramFiles\Python3*" -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object { $_.FullName; "$($_.FullName)\Scripts" })) {
  if ((Test-Path $d) -and (($env:Path -split ';') -notcontains $d)) { $env:Path = "$d;$env:Path" }
}
$py = (Get-Command python -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike '*\WindowsApps\*' } | Select-Object -First 1).Source
if (-not $py) { Write-Host "No encuentro Python real (sólo el atajo de Microsoft Store). Ejecuta check-tools.ps1." -ForegroundColor Red; exit 1 }
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $root
$fail = 0
function Step($title, [scriptblock]$block) {
  Write-Host "`n== $title" -ForegroundColor Cyan
  try { $global:LASTEXITCODE = 0; & $block; if ($LASTEXITCODE -ne 0) { throw "código $LASTEXITCODE" }; Write-Host "OK" -ForegroundColor Green }
  catch { Write-Host "FALLO: $_" -ForegroundColor Red; $script:fail++ }
}
Step 'Plantilla: sam validate --lint (us-east-1)' { Push-Location infra; try { sam validate --lint --region us-east-1 } finally { Pop-Location } }
Step 'Plantilla: 76 comprobaciones propias'        { & $py infra\validate_template.py }
Step 'Backend con S3 y Cognito simulados'          { Push-Location backend; try { node --test (Get-ChildItem test\*.test.mjs).FullName } finally { Pop-Location } }
Step 'Unitarias del navegador'                     { node --test (Get-ChildItem tests\unit\*.test.mjs).FullName }
Step 'Dependencias innecesarias'                   { & $py tests\check_dependencies.py }
if ($fail -eq 0) { Write-Host "`nValidación completa: listo para pedir la autorización de despliegue." -ForegroundColor Green; exit 0 }
Write-Host "`n$fail paso(s) fallaron. No desplegar." -ForegroundColor Red; exit 1
