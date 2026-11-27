@echo off
rem Unregister automatic start. The manager that is running now keeps running until you close it or restart Windows.
set "F=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ServiceManager.vbs"
if exist "%F%" (del "%F%" && echo OK - automatic start removed.) else (echo Automatic start was not registered.)
pause
