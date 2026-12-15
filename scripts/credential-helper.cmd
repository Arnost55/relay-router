@echo off
rem Wrapper so Claude Desktop can execute the credential helper directly on Windows.
setlocal
bun "%~dp0credential-helper.ts" %*
exit /b %ERRORLEVEL%
