@echo off
title Minecraft bot - leave this window open while you play
cd /d "%~dp0"
set LAST=
if exist last-server.txt set /p LAST=<last-server.txt
echo.
if not "%LAST%"=="" echo Press Enter for the last server: %LAST%
set ADDRESS=%LAST%
set /p ADDRESS=Server address (like play.example.net or 1.2.3.4:25570): 
if "%ADDRESS%"=="" goto end
>last-server.txt echo %ADDRESS%
set HOST=
set PORT=25565
for /f "tokens=1,2 delims=: " %%a in ("%ADDRESS%") do (
  set HOST=%%a
  if not "%%b"=="" set PORT=%%b
)
if "%BOT_AUTH%"=="" set BOT_AUTH=microsoft
echo.
echo The first time, a Microsoft link and a code show up below. Sign in there with your own account.
node --max-old-space-size=2500 src/daemon.js --auth %BOT_AUTH% --name owner --host %HOST% --port %PORT% --play 25599 --control 3090 --memory my-memory --logs my-logs
echo.
echo The bot stopped.
:end
pause
