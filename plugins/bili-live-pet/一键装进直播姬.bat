@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Install Cyrene Widget into Livehime

echo.
echo   ==========================================
echo     Install Cyrene Widget into Livehime
echo   ==========================================
echo.
echo   This will:
echo     1. Wait for Livehime to exit
echo     2. Add a browser source pointing to the local widget
echo     3. Start Livehime again
echo.
echo   Livehime runs as administrator, so this script
echo   cannot close it for you. When prompted, please
echo   right-click the Livehime tray icon and choose Exit.
echo.

node tools\install-to-livehime.cjs

echo.
pause
