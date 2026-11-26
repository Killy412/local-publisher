#!/usr/bin/env bash
# 打包并部署 local-publisher 到 Windows 服务器 comp_test:D:\tools\local-publisher，
# 并通过 Servy Manager (servy-cli.exe) 安装/启动为 Windows 服务。
set -euo pipefail

usage() {
  cat <<'EOF'
用法：./scripts/deploy-comp-test.sh [--with-config] [--port 4173]
  --with-config  用本地 config/targets.json 覆盖服务器上的配置（首次部署会自动写入；后续默认保留服务器现有配置）
  --port <N>     指定监听端口（默认 4173）
  -h, --help     显示帮助
EOF
}

with_config=false
port=4173
while (($#)); do
  case "$1" in
    --with-config) with_config=true ;;
    --port) shift; port="${1:?缺少端口号}" ;;
    -h|--help) usage; exit 0 ;;
    *) printf '未知参数：%s\n' "$1" >&2; exit 1 ;;
  esac
  shift
done

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
HOST_ALIAS="comp_test"
REMOTE_ROOT="D:/tools"
REMOTE_DIR="D:/tools/local-publisher"
SERVICE_NAME="DuzhouPublisher"

for tool in node zip ssh scp iconv base64; do
  command -v "$tool" >/dev/null || { printf '缺少命令：%s\n' "$tool" >&2; exit 1; }
done

printf '==> [1/4] 本地语法校验\n'
node --check "$PROJECT_DIR/src/config.mjs" \
  "$PROJECT_DIR/src/inspector.mjs" \
  "$PROJECT_DIR/src/runner.mjs" \
  "$PROJECT_DIR/src/ssh-manager.mjs" \
  "$PROJECT_DIR/src/server.mjs" \
  "$PROJECT_DIR/src/shims/scp-progress.mjs" \
  "$PROJECT_DIR/public/app.js"

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT
pkg="$work_dir/local-publisher.zip"

printf '==> [2/4] 打包应用文件\n'
(
  cd "$PROJECT_DIR"
  zip -rq -X "$pkg" package.json README.md src public config/targets.json -x '*.DS_Store' '*/.DS_Store'
)
ls -lh "$pkg"

ssh_remote() {
  local ps_script="$1"
  local bootstrap='[Console]::InputEncoding = [Text.Encoding]::UTF8; [Console]::OutputEncoding = [Text.Encoding]::UTF8; try { & ([ScriptBlock]::Create([Console]::In.ReadToEnd())) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }'
  local enc
  enc="$(printf '%s' "$bootstrap" | iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\r\n')"
  printf '%s\n' "$ps_script" | ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$HOST_ALIAS" \
    "powershell.exe -NoProfile -NonInteractive -EncodedCommand $enc"
}

printf '==> [3/4] 上传到 %s:%s\n' "$HOST_ALIAS" "$REMOTE_DIR"
ssh_remote "New-Item -ItemType Directory -Path 'D:\tools' -Force | Out-Null"
staged="$REMOTE_ROOT/.local-publisher-upload.zip"
scp -q -o BatchMode=yes -o ConnectTimeout=10 "$pkg" "$HOST_ALIAS:/$staged"

printf '==> [4/4] 解压并通过 Servy Manager 配置与启动服务 %s\n' "$SERVICE_NAME"
ps_with_config=$([[ "$with_config" == true ]] && echo '$true' || echo '$false')

remote_body=$(cat <<'PS'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$servy = 'C:\Program Files\Servy\servy-cli.exe'
$node = (Get-Command node -ErrorAction Stop).Source
$appDir = 'D:\tools\local-publisher'
$dataDir = Join-Path $appDir 'data'
$stagedZip = 'D:\tools\.local-publisher-upload.zip'
$staging = 'D:\tools\.local-publisher-staging'

if (-not (Test-Path -LiteralPath $servy)) { throw "Servy CLI not found: $servy" }

$svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -ne 'Stopped') {
  Write-Output "Stopping existing service $serviceName..."
  & $servy stop --name $serviceName -q | Out-Null
  Start-Sleep -Seconds 2
}

if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
Expand-Archive -LiteralPath $stagedZip -DestinationPath $staging -Force

$existingConfig = Join-Path $appDir 'config\targets.json'
if ((Test-Path -LiteralPath $existingConfig) -and -not $withConfig) {
  Copy-Item -LiteralPath $existingConfig -Destination (Join-Path $staging 'config\targets.json') -Force
  Write-Output 'Kept existing server config\targets.json'
}

New-Item -ItemType Directory -Path $appDir -Force | Out-Null
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

foreach ($sub in @('src','public','config')) {
  $dst = Join-Path $appDir $sub
  if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Recurse -Force }
  Copy-Item -LiteralPath (Join-Path $staging $sub) -Destination $dst -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $staging 'package.json') -Destination (Join-Path $appDir 'package.json') -Force
Copy-Item -LiteralPath (Join-Path $staging 'README.md') -Destination (Join-Path $appDir 'README.md') -Force

Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $stagedZip -Force -ErrorAction SilentlyContinue

$svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if (-not $svc) {
  Write-Output "Installing Windows service $serviceName via Servy..."
  $installArgs = @(
    'install',
    '--name', $serviceName,
    '--displayName', '发布平台',
    '--description', '发布平台 local-publisher (Node.js)',
    '--path', $node,
    '--startupDir', $appDir,
    '--params', 'src\server.mjs',
    '--startupType', 'Automatic',
    '--envVars', "HOST=0.0.0.0;PORT=$port",
    '--stdout', (Join-Path $dataDir 'stdout.log'),
    '--stderr', (Join-Path $dataDir 'stderr.log'),
    '--enableSizeRotation',
    '--rotationSize', '10',
    '--maxRotations', '5',
    '-q'
  )
  & $servy @installArgs
  if ($LASTEXITCODE -ne 0) { throw "Servy install failed (exit $LASTEXITCODE)" }
}

if ((Get-Service -Name $serviceName).DisplayName -ne '发布平台') { & sc.exe config $serviceName DisplayName= '发布平台' | Out-Null }

Write-Output "Starting service $serviceName..."
& $servy start --name $serviceName -q
if ($LASTEXITCODE -ne 0) { throw "Servy start failed (exit $LASTEXITCODE)" }

$ruleName = "Duzhou Publisher $port"
if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow | Out-Null
  Write-Output "Added firewall rule: TCP $port"
}

$healthy = $false
for ($i = 0; $i -lt 10; $i++) {
  Start-Sleep -Seconds 1
  try {
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 3
    if ($resp.ok) {
      Write-Output ("Health OK: " + ($resp | ConvertTo-Json -Compress))
      $healthy = $true
      break
    }
  } catch {}
}
if (-not $healthy) {
  if (Test-Path (Join-Path $dataDir 'stderr.log')) {
    Write-Output '--- stderr.log ---'
    Get-Content (Join-Path $dataDir 'stderr.log') -Tail 30
  }
  throw 'Health check failed after starting service'
}

$svcNow = Get-Service -Name $serviceName
Write-Output ("Service status: " + $svcNow.Name + ' = ' + $svcNow.Status)
PS
)

ssh_remote "\$serviceName = '$SERVICE_NAME'
\$withConfig = $ps_with_config
\$port = $port
$remote_body"

printf '==> 部署并配置完成！\n'
