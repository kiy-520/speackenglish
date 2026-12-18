@echo off
setlocal
title English Speaking Practice - HTTPS tunnel

set PORT=3000
for /f "tokens=2 delims==" %%A in ('findstr /b /c:"PORT=" "%~dp0.env" 2^>nul') do set PORT=%%A
set PORT=%PORT: =%

set CF=%~dp0cloudflared.exe
if not exist "%CF%" (
  for /f "delims=" %%P in ('where cloudflared 2^>nul') do set CF=%%P
)
if not exist "%CF%" (
  echo cloudflared.exe was not found.
  echo Install it once with: winget install Cloudflare.cloudflared
  echo or put cloudflared.exe next to this file.
  pause
  exit /b 1
)

echo Starting HTTPS tunnel for http://localhost:%PORT% ...
echo Wait a few seconds, then open the https://....trycloudflare.com URL on your phone.
echo Keep this window open while practicing. Close it to stop the tunnel.
echo.
"%CF%" tunnel --url http://localhost:%PORT% --http-host-header localhost:%PORT%
pause
