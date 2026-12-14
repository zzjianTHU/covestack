param(
  [string]$InstallDir = "",
  [string]$Branch = "main",
  [string]$RepoUrl = "https://github.com/zzjianTHU/covestack.git",
  [int]$Port = 4321,
  [switch]$LocalOnly,
  [switch]$BuildTauri,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "=== CoveStack Windows 一键安装与启动 ===" -ForegroundColor Cyan

function Ensure-Command([string]$Name, [string]$WingetId, [string]$DownloadHint) {
  if (Get-Command $Name -ErrorAction SilentlyContinue) {
    return
  }
  Write-Host "[CoveStack] 未检测到 $Name，尝试通过 winget 自动安装..." -ForegroundColor Yellow
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install --id $WingetId --exact --accept-source-agreements --accept-package-agreements
    # Refresh PATH from registry for current session
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = "$machinePath;$userPath"
  }
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "未找到 $Name。请先手动安装（$DownloadHint），重新打开 PowerShell 后再执行本脚本。"
  }
}

Ensure-Command -Name "git" -WingetId "Git.Git" -DownloadHint "https://git-scm.com/download/win"
Ensure-Command -Name "node" -WingetId "OpenJS.NodeJS.LTS" -DownloadHint "https://nodejs.org (需 Node 20+)"

$nodeVersionRaw = (node -v).Trim()
$nodeMajor = [int]($nodeVersionRaw -replace '^v(\d+).*$', '$1')
if ($nodeMajor -lt 20) {
  throw "当前 Node 版本为 $nodeVersionRaw，CoveStack 需要 Node.js 20 或以上版本。"
}
Write-Host "[CoveStack] 环境检查通过：Node $nodeVersionRaw · $(git --version)" -ForegroundColor Green

# Resolve install directory: reuse current repo if executed inside CoveStack repo, else %USERPROFILE%\CoveStack
if (-not $InstallDir) {
  if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot "..\packages\daemon\package.json"))) {
    $InstallDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
  } elseif (Test-Path (Join-Path (Get-Location) "packages\daemon\package.json")) {
    $InstallDir = (Get-Location).Path
  } else {
    $InstallDir = Join-Path $env:USERPROFILE "CoveStack"
  }
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "[CoveStack] 检测到已有仓库，拉取最新代码 ($Branch)..." -ForegroundColor Cyan
  Push-Location $InstallDir
  try {
    git fetch origin $Branch
    git checkout $Branch
    git pull --ff-only origin $Branch
  } finally {
    Pop-Location
  }
} else {
  Write-Host "[CoveStack] 正在克隆仓库到 $InstallDir ..." -ForegroundColor Cyan
  git clone --branch $Branch --single-branch $RepoUrl $InstallDir
  if ($LASTEXITCODE -ne 0) { throw "git clone 失败 (exit $LASTEXITCODE)" }
}

Push-Location $InstallDir
try {
  Write-Host "[CoveStack] 安装依赖 (npm install)..." -ForegroundColor Cyan
  npm install
  if ($LASTEXITCODE -ne 0) { throw "npm install 失败 (exit $LASTEXITCODE)" }

  Write-Host "[CoveStack] 构建共享层、中继、Daemon 与前端界面 (npm run build)..." -ForegroundColor Cyan
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build 失败 (exit $LASTEXITCODE)" }

  if ($BuildTauri) {
    Write-Host "[CoveStack] 构建原生 Tauri 桌面安装包 (npm run tauri:build)..." -ForegroundColor Cyan
    npm run tauri:build
    if ($LASTEXITCODE -ne 0) { throw "npm run tauri:build 失败 (exit $LASTEXITCODE)" }
  }
} finally {
  Pop-Location
}

# Create Desktop & Start Menu shortcuts (zero-console app window launch)
$LaunchScript = Join-Path $InstallDir "scripts\launch-windows.ps1"
$BindHost = if ($LocalOnly) { "127.0.0.1" } else { "0.0.0.0" }
$LaunchArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$LaunchScript`" -Port $Port -BindHost $BindHost"

try {
  $WshShell = New-Object -ComObject WScript.Shell
  $DesktopLink = Join-Path ([Environment]::GetFolderPath("Desktop")) "CoveStack.lnk"
  $StartMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
  $StartMenuLink = Join-Path $StartMenuDir "CoveStack.lnk"

  foreach ($lnkPath in @($DesktopLink, $StartMenuLink)) {
    $sc = $WshShell.CreateShortcut($lnkPath)
    $sc.TargetPath = "powershell.exe"
    $sc.Arguments = $LaunchArgs
    $sc.WorkingDirectory = $InstallDir
    $sc.Description = "CoveStack 多 CLI 编排与跨机算力协同工作台"
    $icoPath = Join-Path $InstallDir "src-tauri\icons\icon.ico"
    if (Test-Path $icoPath) {
      $sc.IconLocation = $icoPath
    }
    $sc.Save()
  }
  Write-Host "[CoveStack] 已创建桌面与开始菜单快捷方式：CoveStack" -ForegroundColor Green
} catch {
  Write-Host "[CoveStack] 创建快捷方式跳过（不影响直接启动）：$_" -ForegroundColor Yellow
}

# Optional Windows Firewall private-network allow rule for LAN / Tailscale direct sharing
if (-not $LocalOnly) {
  $isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($isAdmin) {
    try {
      $ruleName = "CoveStack LAN ($Port)"
      if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port -Profile Private -Action Allow | Out-Null
        Write-Host "[CoveStack] 已放行私有局域网端口 $Port，支持 Mac 局域网/Tailscale 秒连。" -ForegroundColor Green
      }
    } catch {
      Write-Host "[CoveStack] 防火墙规则配置跳过：$_" -ForegroundColor Yellow
    }
  } else {
    Write-Host "[提示] 若另一台电脑经局域网直连被 Windows 防火墙拦截，可在管理员 PowerShell 运行：" -ForegroundColor Yellow
    Write-Host "       New-NetFirewallRule -DisplayName 'CoveStack LAN' -Direction Inbound -Protocol TCP -LocalPort $Port -Profile Private -Action Allow" -ForegroundColor DarkGray
  }
}

Write-Host ""
Write-Host "[CoveStack] 安装完成！双击桌面 CoveStack 图标即可随时启动。" -ForegroundColor Green

if (-not $NoLaunch) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $LaunchScript -Port $Port -BindHost $BindHost
}
