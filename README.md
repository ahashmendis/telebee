# Telebee

A Chrome MV3 extension for room chat, camera/mic video chat, and playback synchronization on streaming websites.

## Run

Copy `.env.example` to `.env` and add your ngrok authentication token:

```bash
cp .env.example .env
```

For macOS, double-click `start-server.command`. For Windows, double-click
`start-server.bat`.

### macOS

Double-click `start.command`, or run:

```bash
chmod +x start.command
./start.command
```

### Windows

Double-click `start.bat`, or run PowerShell:

```powershell
.\start.ps1
```

Both launchers check for Node.js and npm, install dependencies, and start the server.

### Start with an internet tunnel

Install ngrok, authenticate it once, then start:

```bash
npm start -- --ngrok
```

The script prints the public `wss://` URL to enter in the client extension.

Free ngrok accounts should leave `TELEBEE_NGROK_URL` blank. A paid reserved
domain can optionally be configured:

```bash
npm start -- --ngrok --ngrok-url=telebee.ngrok-free.dev
```

### Manual start

Start the local signaling server:

   ```bash
   npm install
   npm run server
   ```

2. Open `chrome://extensions`, enable Developer mode, and choose **Load unpacked**.

3. Select this project folder.

4. Open `https://koddo.to/`, click the Telebee extension, and open the side panel.

The room runs in a hidden background page, so you can close the side panel and the
call, sound and playback sync keep going. Shortcuts (change them at
`brave://extensions/shortcuts`):

- `Alt+Shift+T` shows or hides the side panel.
- `Alt+Shift+M` shows or hides the small mini window. Its pin button turns it into an
  always-on-top window that floats over other windows, full-screen apps included.

5. Everyone in the room enters the same room code. Camera/microphone access is optional.
   Enter your name and a room code, then press **Join room** (pasting a 6-character code joins
   immediately). The second person automatically opens the host's current page and starts at the
   synchronized playback position. Rooms hold two people.

## iPad (Orion browser)

Orion's extension support on iPad is in beta and has no side panel, so Telebee shows
its panel *inside the web page* instead:

1. Install the extension in Orion (it accepts Chrome extensions; load it from the Chrome
   Web Store or as an unpacked/packaged build).
2. Open the streaming site. A round **T** button appears in the corner (or tap the
   Telebee toolbar button and choose **Open Telebee**).
3. The panel is the same as on desktop. Drag it by its top strip. The icon next to the
   leave button shrinks it to a small mini player with just the video, mic and camera.
4. Use a public `wss://` server URL (ngrok or Render). `ws://127.0.0.1` can't reach your
   computer from an iPad, and secure pages block plain `ws://`.

Limits to expect on iOS:

- Opening a new page reloads the panel. Telebee rejoins your room automatically, so the
  call blips for a couple of seconds whenever the page changes.
- iOS only starts video or sound after a tap. If a partner's play command doesn't start
  your video, tap play once; if you can't hear them, tap anywhere in the panel.
- Native full-screen video hides the panel. Use the site's page-fullscreen mode if it has one.
- Camera and microphone may ask for permission again on each page load.

## Website (phone, iPad, anything with a browser)

Telebee also runs as a plain website: no extension needed. Someone opens
`https://your-site/r/ROOMCODE`, taps **Join room**, and lands in the same session.

- Paste a link in the bar under the video. **YouTube, Vimeo and direct video files
  (.mp4, .webm, .m3u8)** stay in sync: play, pause, skip and speed.
- **Any other website** (koddo.to and similar) is shown inside the page, but browsers
  don't let one site control another site's player, so it cannot sync automatically.
  Use the sync button for a shared 3-2-1 countdown and press play together. If a site
  refuses to load inside another page, or you need exact sync, one person on a desktop
  can press **Share screen** (tick "Share tab audio" in Chrome) and the other watches
  that stream on any device.
- **Full screen** keeps your partner's video bubble (drag it anywhere), mic, camera,
  sync, chat and screen-share buttons on top of the movie. The buttons fade after a
  few seconds; tap the bottom edge to bring them back. On iPhone, which only allows
  full screen for a video itself, the page fills the screen instead.
- Use the site's own full-screen button on the stage, not the video player's, or the
  bubble and buttons will be hidden behind it.

Run it locally (the same server serves the site and the call signaling):

```bash
npm run web          # builds web-dist/ and starts server.js on port 3001
```

Host it, either way:

1. **One server for everything (simplest).** Deploy this repo to Render, Fly or Railway
   (the Dockerfile and `render.yaml` already build the site). Your site is at the
   server's `https://` address.
2. **Site on Vercel, server elsewhere.** Vercel can't keep WebSocket connections open, so
   keep `server.js` on Render/Fly/Railway and put the site on Vercel: import this repo,
   leave the preset as "Other" (`vercel.json` sets the build), and add the environment
   variable `TELEBEE_SERVER_URL=wss://your-server.example`.

Camera, microphone and screen sharing need `https://` (or `localhost`), and the server
address must start with `wss://` on an https site.

## Notes

- For internet use, deploy `server.js` to a host with a public `https://` domain and set the
  Telebee server field to `wss://YOUR-DOMAIN`.
- For local/LAN use, set the server field to `ws://SERVER-IP:3001`.
- Keep `server.js` running while the extension is used.
- Playback sync looks for the first `<video>` element on the active page.
- Rooms are limited to two people (`TELEBEE_MAX_PEERS`). The first person in is the host; either
  person can press the sync button to take control and push their position to the other.
- For calls across strict networks, set `TURN_URLS`, `TURN_USERNAME` and `TURN_CREDENTIAL` on the
  server (see `.env.example`). The server hands them to clients when they join.
- The client reconnects automatically if the server connection drops.
