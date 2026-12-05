# MangaVault Lite - comprueba (y opcionalmente instala) las herramientas en Windows.
# No contacta con AWS ni usa credenciales.
#   powershell -ExecutionPolicy Bypass -File infra\scripts\check-tools.ps1            # sólo comprobar
#   powershell -ExecutionPolicy Bypass -File infra\scripts\check-tools.ps1 -Install   # instalar lo que falte (winget)
param([switch]$Install)

$tools = @(
  @{ Name = 'AWS CLI v2';  Cmd = 'aws';    Args = '--version'; Min = [version]'2.32.0'; Winget = 'Amazon.AWSCLI';  Why = 'aws login (credenciales temporales) exige 2.32 o superior' },
  @{ Name = 'AWS SAM CLI'; Cmd = 'sam';    Args = '--version'; Min = [version]'1.140.0'; Winget = 'Amazon.SAM-CLI'; Why = 'sam validate --lint, build y deploy' },
  @{ Name = 'Node.js';     Cmd = 'node';   Args = '--version'; Min = [version]'20.0.0';  Winget = 'OpenJS.NodeJS.LTS'; Why = 'pruebas y generador de app-config.json' },
  @{ Name = 'Python 3';    Cmd = 'python'; Args = '--version'; Min = [version]'3.10.0';  Winget = 'Python.Python.3.12'; Why = 'validador de la plantilla (requiere PyYAML)' },
  @{ Name = 'Git (Git Bash)'; Cmd = 'git'; Args = '--version'; Min = [version]'2.0.0';   Winget = 'Git.Git'; Why = 'ejecutar deploy.sh y teardown.sh' }
)

# Rutas de instalación por defecto que a veces no quedan en PATH (sólo para esta sesión).
foreach ($d in @("$env:ProgramFiles\Amazon\AWSCLIV2", "$env:ProgramFiles\Amazon\AWSSAMCLI\bin") + @(Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python3*", "$env:ProgramFiles\Python3*" -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object { $_.FullName; "$($_.FullName)\Scripts" })) {
  if ((Test-Path $d) -and (($env:Path -split ';') -notcontains $d)) { $env:Path = "$d;$env:Path" }
}

$missing = @()
foreach ($t in $tools) {
  # Ignora el atajo de Microsoft Store (WindowsApps\python.exe), que no es Python real.
  $cmd = Get-Command $t.Cmd -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike '*\WindowsApps\*' } | Select-Object -First 1
  if (-not $cmd) {
    Write-Host ("FALTA    {0,-16} ({1})" -f $t.Name, $t.Why) -ForegroundColor Yellow
    $missing += $t; continue
  }
  try { $out = (& $cmd.Source $t.Args 2>&1 | Out-String) } catch { $out = $null }
  if (-not $out -or $out -match 'corrupt|unreadable|dañad') {
    Write-Host ("DAÑADA   {0,-16} {1} no arranca: repara o reinstala ({2})" -f $t.Name, $cmd.Source, $t.Winget) -ForegroundColor Red
    $missing += $t; continue
  }
  $m = [regex]::Match($out, '(\d+\.\d+\.\d+)')
  if ($m.Success -and ([version]$m.Groups[1].Value -lt $t.Min)) {
    Write-Host ("ANTIGUA  {0,-16} {1} (mínimo {2}: {3})" -f $t.Name, $m.Groups[1].Value, $t.Min, $t.Why) -ForegroundColor Yellow
    $missing += $t
  } else {
    Write-Host ("OK       {0,-16} {1}" -f $t.Name, ($out.Trim() -split "`n")[0]) -ForegroundColor Green
  }
}
$py = Get-Command python -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike '*\WindowsApps\*' } | Select-Object -First 1
if ($py) {
  $env:PYTHONUTF8 = '1'
  & $py.Source -c "import yaml" 2>$null
  if ($LASTEXITCODE -ne 0) { Write-Host "FALTA    PyYAML           (pip install pyyaml)" -ForegroundColor Yellow }
}

if ($missing.Count -eq 0) { Write-Host "`nTodo listo." -ForegroundColor Green; exit 0 }
if (-not $Install) {
  Write-Host "`nPara instalar lo que falta:" -ForegroundColor Cyan
  foreach ($t in $missing) { Write-Host ("  winget install --exact --id {0}" -f $t.Winget) }
  Write-Host "o vuelve a ejecutar este script con -Install. Después cierra y abre la terminal."
  exit 1
}
foreach ($t in $missing) {
  Write-Host ("Instalando {0}..." -f $t.Name) -ForegroundColor Cyan
  winget install --exact --id $t.Winget --accept-package-agreements --accept-source-agreements
}
Write-Host "`nSi 'python' abre Microsoft Store: Configuración > Aplicaciones > Configuración avanzada > Alias de ejecución, y desactiva python.exe y python3.exe."
Write-Host "`nCierra y abre la terminal y ejecuta de nuevo este script para comprobarlo." -ForegroundColor Cyan
