@echo off
rem Wrapper so Claude Desktop can execute the credential helper directly on Windows.
setlocal
set "BUN_BIN=%RELAY_BUN_PATH%"
if "%BUN_BIN%"=="" set "BUN_BIN=bun"
"%BUN_BIN%" "%~dp0credential-helper.ts" %*
exit /b %ERRORLEVEL%
