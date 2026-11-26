@echo off
rem Service Manager. Double-click to start, then open http://127.0.0.1:9000
rem Closing this window stops only the manager; services it started keep running.
chcp 65001 >nul
cd /d "%~dp0"
set "NODE=%~dp0..\node-v26.13.1-win-x64\node.exe"
if not exist "%NODE%" set "NODE=node"
start "" /min cmd /c "timeout /t 2 >nul & start http://127.0.0.1:9000"
"%NODE%" server.js
pause
