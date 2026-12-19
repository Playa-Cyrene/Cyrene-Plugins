@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Cyrene Live Widget - Service

echo.
echo   ==========================================
echo     Cyrene Live2D Widget for Livehime
echo   ==========================================
echo.
echo   Local address:  http://127.0.0.1:8848/
echo.
echo   Keep this window OPEN while streaming.
echo   Press Ctrl+C or close this window to stop.
echo.

node start.cjs

echo.
echo   Service stopped.
pause
