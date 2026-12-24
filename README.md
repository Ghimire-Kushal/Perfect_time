# Perfect Stop Challenge

Live, local-network timing game with separate player and administrator accounts.
The host runs the server; devices on the same trusted Wi-Fi connect in their
browsers.

## Start the game

1. Install Node.js 20 or newer.
2. From this folder, run `npm install`, then `npm start`.
3. On the host computer, open <http://localhost:8000>. On first run, create the
   administrator username and password there. This one-time setup is limited
   to the host computer.
4. Sign in to the admin dashboard and create a username and password for each
   player.
5. Find the host computer's local IP address. Other devices on the same Wi-Fi
   can open `http://HOST-IP:8000` and sign in with their player accounts.

   If the admin account already exists but its password is unknown, open the sign-in
   page on the host computer and choose **Reset admin password on this computer**.
   This recovery option is unavailable to other devices on the network.

The server listens on all network interfaces at port 8000 by default. Keep the
game on a trusted local network; it uses HTTP and is not intended to be exposed
directly to the public internet.

## Admin controls

- Set a whole-second target from 1 to 3,600 seconds, including presets such as
  10 and 15 seconds.
- Choose Slow (±150 ms), Medium (±75 ms), or Hard (±25 ms).
- Start, stop, and reset the shared live round.
- Select a player to receive the next win regardless of their measured stop.
  The selected player is announced in the player screen, and the result is
  explicitly recorded as **Host-awarded**.
- Create player accounts, review results and the admin action history.
- Admin and player passwords must be 4 or 5 characters long. This short-password
  setting is intended only for a trusted local Wi-Fi network; short passwords
  are easier to guess.

The timer measures real elapsed time with the browser's monotonic clock. The
display shows hundredths of a second (two digits), while the game retains the
more precise measurement internally. Results and accounts are stored in `data/`.

## Tests

Run `npm test` to test difficulty/timing rules, whole-second settings, account
roles, live socket authorization, and the visible host-awarded result flow.
