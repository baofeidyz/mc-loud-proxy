@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "ACTION=%~1"
if "%ACTION%"=="" set "ACTION=start"

where node >nul 2>nul
if errorlevel 1 (
  echo 找不到 Node.js，请先安装：https://nodejs.org/
  echo 安装后重新打开这个窗口。
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %ACTION%

if /i "%ACTION%"=="start" (
  echo.
  echo 设置页：http://127.0.0.1:8787/setup  （端口以 config.json 为准）
  echo.
  echo 按任意键关闭本窗口（服务会继续在后台运行）
  pause >nul
)
endlocal
