@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\deepseek-credential.ps1" -Mode set
pause
