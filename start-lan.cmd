@echo off
setlocal
set LAN=1
title English Speaking Practice (LAN)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1"
pause
