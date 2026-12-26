# HIT & SHIFT online

## Run locally (Node 18.11+)
    npm install
    npm start          # or: npm run dev
Open http://localhost:8080 in two browser windows, side by side (hidden tabs are throttled).

## Verify
1. Window A: enter a nickname, Create Room, Copy code.
2. Window B: enter the code, Join Room. Both lobbies list both players.
3. A (host): set Bots to 0. B: Start as Car. A: Start Match.
4. B drives into A. Both see the HIT feed, A becomes a car and the round ends.
5. A: Rematch. Both get a fresh countdown with cooldowns reset.
6. Join from a third window mid-round: it shows the spectator badge and plays next round.
7. Restart the server: clients show an error and return to the home screen.
8. Close the host window: the other player becomes host; the old seat is removed after 10 s.

## Rules choices
Each player picks their own role; the host sets bots (0-5; at least 1 when solo).
There is one starting car: a random player who chose Car, otherwise a bot (or a random player with no bots).
A round ends if departures leave no car or no human. Reloading a page loses its reconnect token.

## Deploy
Simplest: deploy the whole folder to Render, Railway or Fly.io (`npm install`, `npm start`, `PORT` is read).
Rooms live in memory, so run exactly ONE instance. Restarts drop rooms, and sleeping free tiers add a cold start.

Split hosting:
1. Deploy the server as above, with `ALLOWED_ORIGIN=https://your-site.example` (scheme and host only).
2. Set `SERVER_URL` in client/net.js to `wss://your-server.example`.
3. Publish `client/` and `shared/` together (keep them as siblings) to GitHub Pages, Vercel or Cloudflare Pages; open `/client/`.

Cloudflare Durable Objects: one object per room code scales well and places a room near its creator, but it
means porting server/index.js off `node:http` and `ws` to the Workers WebSocket API. A running 30 Hz
timer also prevents hibernation, so active rooms are billed for duration.
