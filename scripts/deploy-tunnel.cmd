@echo off
rem Deploys the Fund Tracker and puts it online through a Cloudflare tunnel. See deploy-tunnel.ps1.
rem Runs the PowerShell script even where scripts are blocked by default; arguments are passed on.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy-tunnel.ps1" %*
if errorlevel 1 pause
