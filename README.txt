PERFECT STOP CHALLENGE
======================

Live, local-network timing game with separate player and administrator
accounts. Keep the game on a trusted local Wi-Fi network; it uses HTTP and is
not intended to be exposed directly to the public internet.

START
-----
1. Install Node.js 20 or newer.
2. Run `npm install` and then `npm start` in this folder.
3. On the host computer, open http://localhost:8000 and create the administrator
   account during the one-time setup.
4. Sign in to the admin dashboard and create player accounts.
5. Other devices on the same Wi-Fi can open http://HOST-IP:8000 and sign in.

If the existing admin password is unknown, use “Reset admin password on this
computer” on the host's sign-in page. This recovery option is localhost-only.

ADMIN CONTROLS
--------------
Set a whole-second target from 1 to 3,600 seconds, choose Slow (±150 ms),
Medium (±75 ms), or Hard (±25 ms), and control the shared live round.
An administrator can select the next winner. This is announced to players and
the result is marked Host-awarded.

Admin and player passwords must be 4 or 5 characters. Short passwords are
easier to guess, so keep the game on a trusted local network.

The timer measures real elapsed time and displays hundredths of a second
(two digits); the more precise measurement is retained internally. Accounts
and results are stored in data/.

TEST
----
Run `npm test`.
