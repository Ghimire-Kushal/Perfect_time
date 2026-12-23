PERFECT STOP CHALLENGE
======================

Real-time event game with a projector-friendly player screen and a separate,
password-protected host dashboard. The server persists game sessions, settings,
results, administrative adjustments, and an action log in SQLite.

REQUIREMENTS
------------
- Node.js 20 or newer and npm
- A modern browser for each player/projector and host device
- Devices on the same local network for in-person events

INSTALL AND FIRST RUN
---------------------
1. Extract the application ZIP and open a terminal in its folder.
2. Install dependencies:
       npm install
3. Copy .env.example to .env.
   macOS/Linux: cp .env.example .env
   Windows:     copy .env.example .env
4. Edit .env:
   - Set ADMIN_PASSWORD to a unique password of at least 12 characters.
     The first server start hashes it with scrypt and stores only the hash
     in SQLite. Changing this variable later does not change an existing
     administrator password; reset the database to bootstrap a new one.
   - Set SESSION_SECRET to a random secret of at least 32 characters.
     Example generation (macOS/Linux): openssl rand -hex 32
   - Keep NODE_ENV=development for local events. Set production for HTTPS
     deployments behind a trusted reverse proxy.
5. Start:
       npm start
   Or use start-mac-linux.sh / start-windows.bat after creating .env.
6. Open:
       Player: http://localhost:8000/
       Admin:  http://localhost:8000/admin

The default database is data/perfect-stop.sqlite. It is created automatically.
Back up this database file to preserve event history. Set DB_PATH to move it.
Do not delete the database while the server is running.

PLAYER SCREEN
-------------
The display rounds to hundredths of a second. Measurement uses a monotonic
high-resolution clock and stores the captured stop event as milliseconds,
including fractional milliseconds. Win comparisons use the same rounded
hundredth precision shown to participants. Stop freezes the display locally
before the result is sent to the server. Space, mouse/touch buttons, and the
full-screen button are supported.

The optional participant name is attached to the attempt. The host can start,
stop, and reset rounds remotely. A player can also start, stop, and reset when
player controls are enabled.

HOST DASHBOARD
--------------
Sign in at /admin with the password configured on first boot.
- Change the admin password from the Account Security section in the dashboard.
  The current password is required and the new password must be at least
  12 characters. The database is updated immediately; no server restart needed.
- Choose presets or enter a target from 0.01 to 3600 seconds.
- Set tolerance, Fair or Host-Assisted Mode, and player-control availability.
- Create separate game sessions; the player page follows the active session.
- In Host-Assisted Mode, arm/cancel a bonus for the next stop, award a completed
  result, or correct its official milliseconds. Actual measurements remain
  unchanged and adjustments are separately recorded.
- View result history and the administrative action log.

Fair Mode compares the participant's measured stop with the target and
tolerance. Host awards and official-time corrections are restricted to
Host-Assisted Mode. A corrected official result is evaluated using the same
display precision and round tolerance.

LOCAL NETWORK EVENT SETUP
-------------------------
1. Connect the host computer, player device, and projector to the same trusted
   Wi-Fi or wired network.
2. Start the server on the host computer. It listens on 0.0.0.0 by default.
3. Find the host computer's LAN IPv4 address (for example 192.168.1.25).
4. On the other devices, open http://192.168.1.25:8000/ for the player screen
   and http://192.168.1.25:8000/admin for host controls. Replace the example
   address with the actual LAN address.
5. If devices cannot connect, allow inbound TCP port 8000 on the host firewall
   and confirm the Wi-Fi network does not isolate clients.
6. Project the player page and select Full screen. Keep the host dashboard on a
   separate device. Protect the dashboard password and use a trusted network.

DEPLOYMENT
----------
Install Node.js dependencies on a server, provide the environment variables
from .env.example through the hosting platform's secret manager, and run
`npm start`. Persist and back up the directory containing DB_PATH. Set
NODE_ENV=production behind HTTPS and configure the reverse proxy to preserve
WebSocket upgrades and forward the original protocol. The app trusts one
reverse proxy hop in production; do not expose it directly to the public
internet without a properly configured TLS reverse proxy and firewall.

Use a unique, long SESSION_SECRET, strong admin password, and HTTPS in
production. Admin login is rate-limited, cookies are HTTP-only and SameSite
Strict, all admin HTTP/socket operations require a signed-in session, and
administrative actions are persisted in the audit history.

RENDER DEPLOYMENT
-----------------
The included render.yaml configures a Node web service, health check, and a
1 GB persistent disk for the SQLite game and admin-session databases. Render
requires a paid web service plan for persistent disks; this configuration
uses the Starter plan to preserve event history between deploys and restarts.
The single disk-backed service must remain a single instance.

1. Put the project files in a GitHub repository. Do not upload `.env`,
   `node_modules`, or the `data` directory. The supplied .gitignore excludes
   these local/private files.
2. In Render, choose New > Blueprint and connect the GitHub repository.
3. Render reads render.yaml. During setup, enter a strong ADMIN_PASSWORD of at
   least 12 characters when prompted. SESSION_SECRET is generated by Render.
4. Create the Blueprint and wait for the service deployment to finish.
5. Open the Render service URL for the player screen. Add `/admin` for the
   private host dashboard, then sign in using the password entered during
   setup. Change that password later in the dashboard's Account Security area.
6. Confirm the /health check passes. The Render service URL uses HTTPS and
   supports Socket.IO for remote dashboard updates.

To publish this local folder to GitHub from its root (after creating an empty
GitHub repository), initialize and push a main branch with:
       git init -b main
       git add .
       git commit -m "Prepare Perfect Stop for Render"
       git remote add origin https://github.com/YOUR-USER/YOUR-REPOSITORY.git
       git push -u origin main

Important: Render persistent disks are single-instance and incur a plan/disk
charge. Do not switch this app to a free ephemeral service for a live event
where preserving settings and results matters: its local SQLite files can be
lost on restarts or deploys. Back up the disk-backed database regularly.

TEST
----
Run:
       npm test
The automated checks cover timer rounding/win semantics, password hashing,
admin authentication, authorization boundaries, real-time game actions,
duplicate stops, settings, result adjustments, and bonus wins.

IMPORTANT ACCURACY NOTE
-----------------------
The player's stop measurement is captured locally from the input event's
performance timestamp; server/database/network delays do not change it.
Remote host stops are measured using the server's round start and stop times,
because the host action is delivered over the network. The dashboard identifies
host awards and preserves measured and official results separately.
