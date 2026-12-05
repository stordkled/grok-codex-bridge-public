@echo off
setlocal
if not defined BRIDGE_NODE (
  where node >nul 2>&1
  if not errorlevel 1 (
    set "BRIDGE_NODE=node"
  ) else if exist "%ProgramFiles%\nodejs\node.exe" (
    set "BRIDGE_NODE=%ProgramFiles%\nodejs\node.exe"
  ) else (
    echo Node.js was not found. Install Node.js, or set BRIDGE_NODE to the path of node.exe. 1>&2
    exit /b 1
  )
)
"%BRIDGE_NODE%" "%~dp0bin\bridge.mjs" %*
exit /b %errorlevel%
