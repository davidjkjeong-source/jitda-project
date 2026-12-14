@echo off
cd /d "%~dp0"
setlocal
set "PORT=3152"
set "TEST_DIR="
set "PUBLIC_ORIGIN="
set "BIND_HOST=127.0.0.1"
set "NODE=node.exe"
set "RT="
if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\selected-framework" set /p RT=<"%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\selected-framework"
if exist "%RT%\dependencies\node\bin\node.exe" set "NODE=%RT%\dependencies\node\bin\node.exe"
"%NODE%" server.cjs --open
if "%ERRORLEVEL%"=="98" (
  set "PORT=3153"
  "%NODE%" server.cjs --open
)
pause
