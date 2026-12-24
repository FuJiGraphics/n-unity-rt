@echo off
rem unity-rt for PowerShell and cmd. Git Bash runs the unity-rt file next to this one
setlocal
for /f "tokens=1,2 delims=v." %%a in ('node --version 2^>nul') do (
  set major=%%a
  set minor=%%b
)
if not defined major goto old
if %major% lss 22 goto old
if %major% equ 22 if %minor% lss 18 goto old
if not defined UNITY_RT_HOME (set "NODE_COMPILE_CACHE=%USERPROFILE%\.unity-rt\cache") else (set "NODE_COMPILE_CACHE=%UNITY_RT_HOME%\cache")
node "%~dp0rt.ts" %*
exit /b %errorlevel%

:old
echo [rt] Node.js 22.18 or later is required 1>&2
exit /b 1
