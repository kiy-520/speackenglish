@echo off
setlocal
title English Speaking Practice - LAN setup (admin)
net session >nul 2>&1
if not "%errorlevel%"=="0" (
  echo Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -WorkingDirectory '%~dp0' -Verb RunAs"
  exit /b
)

set PORT=3000
for /f "tokens=2 delims==" %%A in ('findstr /b /c:"PORT=" "%~dp0.env" 2^>nul') do set PORT=%%A
set PORT=%PORT: =%

echo.
echo Allowing the local server to listen on all interfaces (port %PORT%)...
netsh http delete urlacl url=http://+:%PORT%/ >nul 2>&1
netsh http add urlacl url=http://+:%PORT%/ user=Everyone
if errorlevel 1 (
  echo Failed to add the URL reservation.
  pause
  exit /b 1
)

echo.
echo Allowing inbound TCP port %PORT% through Windows Firewall...
netsh advfirewall firewall delete rule name="English Speaking Practice" >nul 2>&1
netsh advfirewall firewall add rule name="English Speaking Practice" dir=in action=allow protocol=TCP localport=%PORT%
if errorlevel 1 (
  echo Failed to add the firewall rule.
  pause
  exit /b 1
)

echo.
echo Done. You can now close this window and double-click start-lan.cmd.
pause
