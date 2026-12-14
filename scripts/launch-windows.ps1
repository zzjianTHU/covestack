param(
  [int]$Port = 4321,
  [string]$BindHost = "0.0.0.0",
  [switch]$NoOpen
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DaemonEntry = Join-Path $RootDir "packages\daemon\dist\index.js"
$HealthUrl = "http://127.0.0.1:$Port/api/health"
$AppUrl = "http://127.0.0.1:$Port"

function Test-DaemonHealthy {
  try {
    $resp = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 2
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Open-CoveStackWindow([string]$Url) {
  $candidates = @(
    "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles(x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  foreach ($browser in $candidates) {
    if ($browser -and (Test-Path $browser)) {
      Start-Process -FilePath $browser -ArgumentList "--app=$Url", "--new-window"
      return
    }
  }
  Start-Process $Url
}

if (-not (Test-DaemonHealthy)) {
  if (-not (Test-Path $DaemonEntry)) {
    Write-Host "[CoveStack] 未找到编译产物，正在执行 npm run build ..." -ForegroundColor Yellow
    Push-Location $RootDir
    try {
      npm run build
      if ($LASTEXITCODE -ne 0) { throw "npm run build 失败 (exit $LASTEXITCODE)" }
    } finally {
      Pop-Location
    }
  }

  $DataDir = if ($env:COVE_DATA_DIR) { $env:COVE_DATA_DIR } else { Join-Path $env:USERPROFILE ".coveworker" }
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  $LogOut = Join-Path $DataDir "daemon.out.log"
  $LogErr = Join-Path $DataDir "daemon.err.log"

  $NodeExe = (Get-Command node -ErrorAction Stop).Source
  Start-Process `
    -FilePath $NodeExe `
    -ArgumentList @($DaemonEntry, "--host", $BindHost, "--port", "$Port") `
    -WorkingDirectory $RootDir `
    -WindowStyle Hidden `
    -RedirectStandardOutput $LogOut `
    -RedirectStandardError $LogErr | Out-Null

  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-DaemonHealthy) {
      $ready = $true
      break
    }
  }

  if (-not $ready) {
    Write-Host "[CoveStack] Daemon 启动超时，请查看日志：$LogErr" -ForegroundColor Red
    exit 1
  }
}

Write-Host "[CoveStack] 服务已就绪：$AppUrl (监听 $BindHost`:$Port)" -ForegroundColor Green

if (-not $NoOpen) {
  Open-CoveStackWindow $AppUrl
}
