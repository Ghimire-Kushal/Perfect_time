#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
if [ ! -f .env ]; then
  printf '%s\n' "Create .env from .env.example and set ADMIN_PASSWORD and SESSION_SECRET first."
  exit 1
fi
printf '%s\n' "Player: http://localhost:8000/" "Admin: http://localhost:8000/admin" "For other devices, use this computer's LAN IP and port 8000."
exec npm start
