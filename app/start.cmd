@echo off
cd /d "%~dp0"
setlocal
set "PORT=3152"
set "TEST_DIR="
set "NODE=node.exe"
set "RT="
if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\selected-framework" set /p RT=<"%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\selected-framework"
if exist "%RT%\dependencies\node\bin\node.exe" set "NODE=%RT%\dependencies\node\bin\node.exe"
"%NODE%" server.cjs --open
pause
