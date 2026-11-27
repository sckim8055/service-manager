@echo off
rem Register: start the Service Manager (port 9000) automatically when you log in to Windows. Double-click once.
rem Undo with autostart-off.bat. No administrator rights needed (uses your Startup folder).
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
copy /y "%~dp0autostart-run.vbs" "%STARTUP%\ServiceManager.vbs" >nul || (echo FAILED to copy into Startup folder. & pause & exit /b 1)
echo OK - Service Manager will start at next login.
echo   file: %STARTUP%\ServiceManager.vbs
echo   log : %~dp0logs\_autostart.log
echo Starting it now as well...
wscript "%STARTUP%\ServiceManager.vbs"
pause
