@echo off
setlocal DisableDelayedExpansion
if exist "%~dp0runtime\node.exe" goto bundled
where node.exe >nul 2>&1
if errorlevel 1 goto missing
node.exe "%~dp0scripts\setup.mjs" %*
set "result=%errorlevel%"
goto done

:bundled
"%~dp0runtime\node.exe" "%~dp0scripts\setup.mjs" %*
set "result=%errorlevel%"
goto done

:missing
echo Install Node.js 20.10 or later with npm and run Setup again. 1>&2
set "result=1"

:done
if "%~1"=="" pause
exit /b %result%
