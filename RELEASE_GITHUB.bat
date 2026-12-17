@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================================
echo   Phat hanh TodBotAgent Extension + Bridge len GitHub
echo   Repo: onepsutnatjn77/tod-imagegen-extension
echo ============================================================
echo.
set /p VER=Nhap phien ban moi (de trong = giu nguyen manifest.json): 
set /p TITLE=Nhap tieu de ban cap nhat (de trong = mac dinh): 
set /p NOTES=Nhap ghi chu thay doi (de trong = mac dinh): 

set ARGS=
if not "%VER%"=="" set ARGS=%ARGS% --version "%VER%"
if not "%TITLE%"=="" set ARGS=%ARGS% --title "%TITLE%"
if not "%NOTES%"=="" set ARGS=%ARGS% --notes "%NOTES%"

echo.
echo Dang dong goi va upload tu dong len GitHub Releases...
if exist "D:\affinity-dev\ai-manager-venv\Scripts\python.exe" (
    "D:\affinity-dev\ai-manager-venv\Scripts\python.exe" release_github.py %ARGS%
) else (
    python release_github.py %ARGS%
)
echo.
pause
