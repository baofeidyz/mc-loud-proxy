# mcloud-ai-proxy — Windows 启动脚本
# 用法：
#   powershell -ExecutionPolicy Bypass -File start.ps1          启动
#   powershell -ExecutionPolicy Bypass -File start.ps1 stop     停止
#   powershell -ExecutionPolicy Bypass -File start.ps1 status   状态

param([string]$Action = "start")

$ErrorActionPreference = "Stop"
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidFile = Join-Path $Dir ".pid"
$LogFile = Join-Path $Dir "server.log"

# 从 config.json 读端口，读不到用 8787
$Port = 8787
$Cfg = Join-Path $Dir "config.json"
if (Test-Path $Cfg) {
    try {
        $j = Get-Content $Cfg -Raw | ConvertFrom-Json
        if ($j.port) { $Port = [int]$j.port }
    } catch {}
}

function Test-Alive {
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 -UseBasicParsing
        return $r.StatusCode -eq 200
    } catch { return $false }
}

switch ($Action) {
    "stop" {
        if (Test-Path $PidFile) {
            $procId = (Get-Content $PidFile -Raw).Trim()
            try {
                Stop-Process -Id $procId -Force -ErrorAction Stop
                Write-Host "已停止 pid $procId"
            } catch { Write-Host "pid $procId 已不在" }
            Remove-Item $PidFile -ErrorAction SilentlyContinue
        } else {
            Write-Host "没有 pid 文件"
        }
    }
    "status" {
        if (Test-Alive) {
            $pid2 = if (Test-Path $PidFile) { (Get-Content $PidFile -Raw).Trim() } else { "?" }
            Write-Host "运行中 http://127.0.0.1:$Port  pid=$pid2"
            (Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -UseBasicParsing).Content
        } else {
            Write-Host "未运行"
        }
    }
    default {
        if (Test-Alive) { Write-Host "已在运行 http://127.0.0.1:$Port"; exit 0 }
        if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
            Write-Host "找不到 node，请先安装 Node.js 18+：https://nodejs.org/"
            exit 1
        }
        $p = Start-Process -FilePath "node" -ArgumentList "server.mjs" `
            -WorkingDirectory $Dir -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $LogFile -RedirectStandardError "$LogFile.err"
        $p.Id | Out-File -FilePath $PidFile -Encoding ascii -NoNewline

        for ($i = 0; $i -lt 40; $i++) {
            if (Test-Alive) { break }
            Start-Sleep -Milliseconds 500
        }
        if (Test-Alive) {
            Write-Host "已启动 http://127.0.0.1:$Port  pid=$($p.Id)"
            Write-Host "OpenAI 兼容地址: http://127.0.0.1:$Port/v1"
            Write-Host "首次使用可打开 http://127.0.0.1:$Port/setup 粘贴令牌"
        } else {
            Write-Host "启动失败，最近日志："
            if (Test-Path $LogFile) { Get-Content $LogFile -Tail 20 }
            exit 1
        }
    }
}
