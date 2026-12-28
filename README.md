# Base-Defense-Slice

Minimal playable Greybox Vertical Slice for a real-time co-op 3/4 top-down horde defense game (**Keep Defense vs. The Director**).

## Quick Start

```bash
npm install
npm test
npm run build
npm start
```

Open `http://localhost:8080` and choose:
- **PLAY OFFLINE**: Runs the pure `src/sim/` engine directly in the browser (no server needed, great for solo testing).
- **CREATE & PLAY / JOIN ROOM**: Connects to the authoritative Node.js + `ws` multiplayer server (20 Hz fixed simulation loop, 10 Hz snapshots, auto-reconnect via `reconnectToken`).

## Architecture

```
src/
  shared/contracts.ts   # MatchState, ClientCommand, wire protocol, locked constants
  sim/
    engine.ts           # Pure 7-step tick loop (ZERO React, Canvas, or DOM imports)
    directorAi.ts       # Emits standard DIR_CAST commands during SIEGE only
    pathing.ts          # Direct steering + Barricade chewing on sealed paths
  server/index.ts       # Express + ws server (Cloud Run ready, /healthz, ADMIN_KEY hook)
  client/
    main.tsx            # Thin UI shell with Offline & Multiplayer transports
    renderer.ts         # 60 fps 2D Canvas, 3/4 extruded flat shapes, Y-sorted, 0.65x-1.5x zoom
    input.ts            # Mobile virtual joystick + pinch zoom + desktop WASD/Space/mouse
tests/
  sim.test.ts           # Vitest simulation rules verification
  server.test.ts        # Vitest WebSocket reconnect & Director role tests
```

## Controls
- **Desktop**: `WASD` / Arrows move (pan in Director mode) · `Space` dash · Mouse aim & click swing · `1`/`2`/`3` build (`1`-`4` Director casts) · Scroll wheel zoom
- **Mobile**: Left-side virtual joystick · Two-finger pinch zoom · Right-side Dash & Build buttons
