# MatchReady privacy

MatchReady tests your own internet connection. Almost everything happens on your computer.

## What stays on your computer
- Every test result and your history.
- Your Wi-Fi name, router details, devices on your network, apps using the internet.
- Screenshots you give the app to read game ping. The image is read and then deleted; only
  the numbers are kept.
- Your ISP account ID and complaint ticket numbers (used only inside your PDF reports).
- Packet captures from "Find my server". The app reads only addresses and timing, never game
  data, and deletes the capture as soon as it has been analysed.

## What is shared (only if "Share anonymous results" is on — you choose at setup)
- A summary of each test: your ISP's network number (ASN), the city you picked, ping/jitter/loss
  per game region, the load-test grade, the score, the hour and weekday.
- Game server addresses the app found, with the region and ping measured to them.
- A random install ID so one person's reports are not counted twice.

Never shared: your IP address, name, email, Wi-Fi name, MAC addresses, exact location or
anything from the game itself.

## The online service
The service runs on Cloudflare. It does not store IP addresses. To stop spam it keeps a
one-way hash of the address mixed with a secret that changes every day, so it cannot be turned
back into your IP. Raw test summaries are deleted after 30 days; only hourly averages are kept.

## Your controls
- Settings › Privacy › "Share anonymous results" turns sharing off at any time.
- Settings › Privacy › "Delete my data" clears your local history and gives the app a new
  install ID, so earlier anonymous results can no longer be linked to you.

## Permissions the app may ask for
- **Location** (macOS, Windows 11): only to read nearby Wi-Fi names and channels for the
  Wi-Fi scan. Your location is not read or stored.
- **Local network** (macOS): to test your router and list devices on your network.
- **Screen recording** (macOS): only when you press "Read from screen".
- **Administrator password**: only for the Advanced "Find my server" capture and Windows
  one-click Internet Sharing.

Questions or problems: use "Report a problem" in the app's About page, or open an issue at
https://github.com/SyedAliAsghar-512/matchready/issues.
