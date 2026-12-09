@echo off
chcp 65001 >nul
title XingYuan LAN Server
cd /d "%~dp0"

rem ---- 1) Port already listening? Then a server is already running.
rem         Never start a second one (that is what causes EADDRINUSE).
netstat -ano | findstr ":8088" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto :already

set "NODE_EXE="
where node >nul 2>nul && set "NODE_EXE=node"
if not defined NODE_EXE if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\22.22.2-6\node.exe" set "NODE_EXE=%USERPROFILE%\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"
if not defined NODE_EXE if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\current\node.exe" set "NODE_EXE=%USERPROFILE%\.workbuddy\binaries\node\versions\current\node.exe"

if not defined NODE_EXE (
  echo [ERROR] Node.js not found. Install Node.js or keep WorkBuddy installed.
  pause
  exit /b 1
)

echo Starting LAN server on port 8088 ...
echo.
echo   Host  : open http://localhost:8088
echo   Friend: open http://YOUR-LAN-IP:8088  (the address is printed below)
echo.
rem Open the browser 2s later, after the server is listening.
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:8088'"
"%NODE_EXE%" server.js 8088 "%~dp0game.html"
pause
exit /b 0

:already
echo.
echo  [i] A room server is ALREADY running on port 8088.
echo      Opening http://localhost:8088 for you - no need to start another one.
echo      (If the page does not load, some other program is using port 8088.)
echo.
start "" http://localhost:8088
timeout /t 3 >nul
exit /b 0
