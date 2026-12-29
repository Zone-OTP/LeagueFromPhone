# LoL Phone Remote

Accept the queue pop and do the champion draft from your phone.

The app runs on your gaming PC. It talks to the League client through the client's own local API (the LCU API, the one the client uses for itself). Your phone opens a web page on your Wi-Fi.

## What it does

- See the queue pop and accept or decline it from the phone. A beep and a vibration tell you it popped. A small Sound button turns the beep off.
- See your team, their positions, and the picks and bans.
- See every champion with a picture and a name, and search them.
- Tap a champion to choose it, then lock it in. Ban with the same buttons. If you tap before your turn, the app sets it as a hover, so your team sees the champion you want. The lock button comes when your turn starts.
- Accept or decline lane swap, champion swap and pick order swap requests. A new request shows in a big card above the draft, with a beep and a buzz. A request you send shows as "waiting" with a Cancel button. Each teammate has buttons: Lane asks for a lane swap, Pick asks for a champion swap, and Order (in the planning step) asks to swap pick order. In the planning step each teammate also shows their pick place ("1st pick", "2nd pick", ...).
- Pick and ban faster with lane tabs above the champion list: All, Top, Jungle, Mid, Bot, Support. Each tab shows a count. In a lane tab the champions of that main lane come first. The tab of your own lane has a dot. Banned champions are hidden. ARAM has no lane tabs.
- Work with invites and lobbies from the phone: an Invites button with a count shows friend invites (Join / No), Invite friends opens your friend list, and Mode opens the list of game modes from the client. A mode change leaves the old lobby first, asks you to confirm, stops a running search, and is refused during a draft. A party size that the mode does not allow is refused before the call.
- Change your summoner spells. The list follows the mode: ARAM and ARAM: Mayhem get Mark and Clarity, and lose Teleport and Smite. Mayhem also loses Exhaust.
- Switch your rune page, take one of the client's recommended pages for your champion and lane with one tap, or build a full rune page on the phone (trees, keystone, runes, stat shards). The rune card hides in ARAM: Mayhem, because that mode has no runes.
- ARAM and ARAM: Mayhem: the game gives you 2 or 3 champion cards (a third card is rare).
  They show as big cards; tap one to take it, and your old card goes to the bench for your team.
  There are no rerolls in ARAM since patch 25.13 (the Champion Cards system).
- See the party in the lobby: every member's name, level, icon, who is the leader, and who is ready.
- Press **Find match** from the phone to start the queue, and **Cancel search** to stop it. Only the party leader can start it.
- Ban and lock in from the phone. Tap a champion, then tap **Ban X** or **Lock in X**. Banned champions are grey and cannot be tapped.
- See the enemy team and the bans of both teams.

## Run it on your PC

### Option A: the .exe (no install)

Copy `dist/LeaguePhoneRemote.exe` to the PC and double-click it. It is one file for 64-bit Windows 10 or 11. It needs no Node.js and no npm.

A black window opens. It shows a QR code made of text blocks and the address under it, for example `http://192.168.1.20:3001`. Point the phone camera at the QR code. The phone opens the page. Keep the window open while you play. Close it to stop the app.

Below the address, the window tells you the state of the client. It prints a small block of lines, and only again when something changes:

```
League client: connected
Account: YourName#EUW
Mode: ARAM
Phase: champion select (BAN_PICK)
Your champion: Ahri
Bench: open, so you can swap your champion
Queue pop: waiting for your answer
```

If the client is closed or not logged in, it says `League client: not found`.

The window also says when a page opens, and from where. A line that starts with `this PC browser` is a browser on the PC, not your phone.

### Debug

Set `DEBUG=1` to see every call the app makes to the League client, and every button the phone sends:

```powershell
$env:DEBUG="1"
.\LeaguePhoneRemote.exe
```

Each line starts with the time and looks like `10:22:31 client GET /lol-champ-select/v1/session -> 200`. A status of 404 is normal when that screen is not open.

During the bans of a real draft, the client sometimes answers 404 for the draft itself. The app does not need that answer: the client also streams the draft as an event, and the app uses that. The window then prints a line like `Draft BAN_PICK (from event) · my cell 1 · my action ban #1`. If a ban or a lock in fails, send me that line and the `FAILED` line under it.

The app finds the League client by itself. It looks for the lockfile on every drive, so a game on drive D or E works too. If it still cannot find the client, set the path before you start it:

```powershell
$env:LCU_LOCKFILE="C:\Riot Games\League of Legends\lockfile"
.\LeaguePhoneRemote.exe
```

### Option B: from the source

Needs Node.js 20 or newer.

```bash
npm install
npm start
```

The app prints the same QR code and address. The phone must be on the same Wi-Fi as the PC.

### Build the .exe again

```bash
npm run exe
```

It writes `dist/LeaguePhoneRemote.exe`. The page files go inside the file.

The lane tabs use a small table in `data/lanes.json`. It comes from the CommunityDragon champion statistics file (play rate per lane and champion). Make it again after a game patch, on a PC with internet:

```bash
node scripts/build-lanes.mjs
```

The main lane is the lane with the highest play rate in that file. Lanes that are played too little are not in the file, so a champion can have fewer lanes than in the game. Thanks to CommunityDragon for the data.

If the app cannot find the client, set the lockfile path:

```bash
# Windows PowerShell
$env:LCU_LOCKFILE="C:\Riot Games\League of Legends\lockfile"; npm start
```

Port: set `PORT=3001` to change it.

## Test without the game

```bash
# once, to make a test certificate
mkdir -p /tmp/lol-mock && openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
  -keyout /tmp/lol-mock/key.pem -out /tmp/lol-mock/cert.pem -subj "/CN=127.0.0.1"

npm run mock
LCU_LOCKFILE=/tmp/lol-mock/lockfile npm start
```

The fake client makes a normal draft. Set `MOCK_MODE` to test the other modes:

```bash
MOCK_MODE=aram npm run mock      # ARAM: 2 champion cards, Mark and Clarity
MOCK_MODE=aram MOCK_CARDS=3 npm run mock  # ARAM with the rare third card
MOCK_MODE=mayhem npm run mock    # ARAM: Mayhem: no runes, no Exhaust
```

The fake client is strict: a path it does not know answers `404`, a wrong body answers
`400`. A mistake in the app shows up as a failed test, not as a pass.

A draft has 20 turns: 10 bans, then 10 picks. `MOCK_STEP` picks the turn (0-9 bans,
10-19 picks). Turn 10 is the first pick, and your team picks first:

```bash
MOCK_STEP=13 npm run mock        # your team is on its 2nd pick turn
MOCK_SIDE=red npm run mock       # the enemy team picks first
MOCK_PHASE=planning npm run mock # the planning step, before the bans
MOCK_LOBBY_ONLY=1 npm run mock   # lobby only: invites, friends, mode list, no draft
```

The fake client also has the other side of a swap. For example, to accept your pick order swap as the teammate:

```bash
curl -k -X POST https://127.0.0.1:4099/mock/remote-swap -d '{"kind":"order","op":"accept","id":42}' -H 'Content-Type: application/json'
```

Move the draft on while it runs (the turn timer starts again each time):

```bash
curl -k -X POST https://127.0.0.1:4099/mock/phase -d '{"step":14}' -H 'Content-Type: application/json'
curl -k -X POST https://127.0.0.1:4099/mock/phase -d '{"next":true}' -H 'Content-Type: application/json'
```

## Warning

Riot does not officially support third-party apps that use the League client API. Every tool of this kind carries a small risk of account action. This tool only presses buttons you could press yourself, but you use it at your own risk.
