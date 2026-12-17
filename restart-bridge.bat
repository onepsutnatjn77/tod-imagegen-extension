@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "STUDIO_ROOT=%~dp0..\.."
for %%I in ("%STUDIO_ROOT%") do set "STUDIO_ROOT=%%~fI"
set "START_PS1=%STUDIO_ROOT%\scripts\start-image-bridge.ps1"
set "PID_FILE=%STUDIO_ROOT%\logs\studio-bridge.pid"
set "BRIDGE_PY=%~dp0bridge.py"

echo ==========================================
echo   TodBotAgent ImageGen Bridge - Restart
echo ==========================================

if not exist "%~dp0bridge-config.json" (
  echo [LOI] Khong tim thay bridge-config.json.
  goto :end
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$pidFile = '%PID_FILE%';" ^
  "$bridgePy = '%BRIDGE_PY%';" ^
  "if (Test-Path -LiteralPath $pidFile) {" ^
  "  $oldPid = [int](Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1);" ^
  "  if ($oldPid -gt 0) {" ^
  "    $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $oldPid) -ErrorAction SilentlyContinue;" ^
  "    if ($proc -and $proc.CommandLine -like '*bridge.py*') {" ^
  "      Write-Host ('Dang dung bridge cu (PID ' + $oldPid + ')...');" ^
  "      Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue;" ^
  "      Start-Sleep -Milliseconds 500;" ^
  "    }" ^
  "  }" ^
  "}" ^
  "$listeners = Get-NetTCPConnection -LocalPort 5683 -State Listen -ErrorAction SilentlyContinue;" ^
  "foreach ($conn in $listeners) {" ^
  "  $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $conn.OwningProcess) -ErrorAction SilentlyContinue;" ^
  "  if ($p -and $p.CommandLine -like '*bridge.py*') {" ^
  "    Write-Host ('Dang dung bridge cu tren cong 5683 (PID ' + $conn.OwningProcess + ')...');" ^
  "    Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue;" ^
  "    Start-Sleep -Milliseconds 500;" ^
  "  }" ^
  "}" ^
  "if (Test-Path -LiteralPath '%START_PS1%') {" ^
  "  & '%START_PS1%';" ^
  "} else {" ^
  "  Start-Process -FilePath 'python.exe' -ArgumentList ('\"' + $bridgePy + '\"') -WorkingDirectory '%~dp0' -WindowStyle Hidden | Out-Null;" ^
  "}" ^
  "Start-Sleep -Milliseconds 600;" ^
  "$ok = $false;" ^
  "for ($i = 0; $i -lt 10; $i++) {" ^
  "  try {" ^
  "    $h = Invoke-RestMethod -Uri 'http://127.0.0.1:5683/health' -TimeoutSec 2;" ^
  "    if ($h.status -eq 'online') {" ^
  "      Write-Host ('[OK] Bridge dang chay tai http://127.0.0.1:5683');" ^
  "      Write-Host ('     worker_connected=' + $h.worker_connected + ' | dev_mode_connected=' + $h.dev_mode_connected);" ^
  "      $ok = $true; break;" ^
  "    }" ^
  "  } catch {}" ^
  "  Start-Sleep -Milliseconds 400;" ^
  "}" ^
  "if (-not $ok) { throw 'Bridge khong phan hoi tren cong 5683.' }"

if errorlevel 1 (
  echo [LOI] Khoi dong bridge that bai. Xem log trong "%STUDIO_ROOT%\logs\todbot-bridge.stderr.log"
)

:end
if /I not "%~1"=="--no-pause" pause
