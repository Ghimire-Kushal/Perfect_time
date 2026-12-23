@echo off
cd /d "%~dp0"
if not exist .env (
  echo Create .env from .env.example and set ADMIN_PASSWORD and SESSION_SECRET first.
  pause
  exit /b 1
)
echo Player: http://localhost:8000/
echo Admin:  http://localhost:8000/admin
echo For other devices, use this computer's LAN IP and port 8000.
npm start
pause
