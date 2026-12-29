import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  FIXED_DT,
  SNAPSHOT_INTERVAL_TICKS,
  type ClientCommand,
  type ClientWireMessage,
  type HeroId,
  type MatchState,
  type PlayerRole,
  type ServerWireMessage,
} from '../shared/contracts.js';
import {
  addDefender,
  createMatch,
  enqueueCommand,
  setDirectorMode,
  stepMatch,
  toMatchSnapshot,
} from '../sim/engine.js';

export interface SessionRecord {
  reconnectToken: string;
  entityId: string;
  role: PlayerRole;
  heroId: HeroId;
  name: string;
  ws: WebSocket | null;
  connected: boolean;
  lastSeenAt: number;
}

export interface RoomInstance {
  code: string;
  state: MatchState;
  sessions: Map<string, SessionRecord>; // keyed by reconnectToken
  sockets: Map<WebSocket, SessionRecord>;
  tickCounter: number;
  lastActivityAt: number;
}

export interface GameServerOptions {
  port?: number;
  adminKey?: string;
  staticDir?: string;
  enableLoop?: boolean;
}

export interface GameServerHandle {
  app: express.Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  rooms: Map<string, RoomInstance>;
  stepAllRooms: () => void;
  start: (port?: number) => Promise<number>;
  close: () => Promise<void>;
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(existing: Map<string, RoomInstance>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += ROOM_ALPHABET[crypto.randomInt(0, ROOM_ALPHABET.length)];
    }
    if (!existing.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function generateToken(): string {
  return crypto.randomBytes(16).toString('hex');
}

function sendWire(ws: WebSocket | null, msg: ServerWireMessage): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(msg));
}

export function createGameServer(options: GameServerOptions = {}): GameServerHandle {
  const adminKey = options.adminKey ?? process.env.ADMIN_KEY ?? '';
  const enableLoop = options.enableLoop ?? true;

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const defaultStaticDir = path.resolve(__dirname, '../../client');
  const staticDir = options.staticDir ?? defaultStaticDir;

  const app = express();
  const rooms = new Map<string, RoomInstance>();

  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      rooms: rooms.size,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  if (fs.existsSync(staticDir)) {
    app.use(express.static(staticDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  function getOrCreateRoom(requestedCode?: string): RoomInstance {
    const normalized = (requestedCode ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    const code = normalized || generateRoomCode(rooms);
    let room = rooms.get(code);
    if (!room) {
      room = {
        code,
        state: createMatch({
          roomCode: code,
          seed: crypto.randomInt(1, 0x7fffffff),
          directorMode: 'AI',
        }),
        sessions: new Map(),
        sockets: new Map(),
        tickCounter: 0,
        lastActivityAt: Date.now(),
      };
      rooms.set(code, room);
    }
    return room;
  }

  function broadcastSnapshot(room: RoomInstance): void {
    const msg: ServerWireMessage = {
      type: 'SNAPSHOT',
      snapshot: toMatchSnapshot(room.state),
    };
    const payload = JSON.stringify(msg);
    for (const [ws] of room.sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  function handleJoinRoom(ws: WebSocket, msg: Extract<ClientWireMessage, { type: 'JOIN_ROOM' }>): void {
    // Detach if socket was previously in a room
    detachSocket(ws);

    const room = getOrCreateRoom(msg.roomCode);
    room.lastActivityAt = Date.now();

    const requestedRole: PlayerRole = msg.role === 'DIRECTOR' ? 'DIRECTOR' : 'DEFENDER';
    const requestedHeroId: HeroId = msg.heroId === 'mumei' ? 'mumei' : 'knight';
    const cleanName =
      (msg.name ?? '').trim().slice(0, 20) ||
      (requestedRole === 'DIRECTOR' ? 'Director' : requestedHeroId === 'mumei' ? 'Mumei' : 'Knight');

    // 1. Reconnect path via reconnectToken
    if (msg.reconnectToken && room.sessions.has(msg.reconnectToken)) {
      const session = room.sessions.get(msg.reconnectToken)!;
      if (session.ws && session.ws !== ws) {
        room.sockets.delete(session.ws);
        try {
          session.ws.close(1000, 'Replaced by reconnected session');
        } catch {
          // ignore
        }
      }
      session.ws = ws;
      session.connected = true;
      session.lastSeenAt = Date.now();
      room.sockets.set(ws, session);

      if (session.role === 'DEFENDER') {
        const def = room.state.defenders.find((d) => d.id === session.entityId);
        if (def) {
          def.connected = true;
        }
      } else if (session.role === 'DIRECTOR') {
        setDirectorMode(room.state, 'HUMAN', session.entityId);
      }

      sendWire(ws, {
        type: 'JOINED',
        roomCode: room.code,
        entityId: session.entityId,
        role: session.role,
        heroId: session.heroId,
        reconnectToken: session.reconnectToken,
        snapshot: toMatchSnapshot(room.state),
      });
      broadcastSnapshot(room);
      return;
    }

    // 2. New DIRECTOR join (guarded by optional ADMIN_KEY)
    if (requestedRole === 'DIRECTOR') {
      if (adminKey && msg.adminKey !== adminKey) {
        sendWire(ws, {
          type: 'ERROR',
          code: 'UNAUTHORIZED_DIRECTOR',
          message: 'Invalid ADMIN_KEY for Director role.',
        });
        return;
      }

      // Check if another active human Director is already connected
      const existingDir = Array.from(room.sessions.values()).find(
        (s) => s.role === 'DIRECTOR' && s.connected,
      );
      if (existingDir) {
        sendWire(ws, {
          type: 'ERROR',
          code: 'DIRECTOR_TAKEN',
          message: 'Another human Director is already controlling this room.',
        });
        return;
      }

      const entityId = `dir_${room.state.nextEntityId++}`;
      const reconnectToken = generateToken();
      const session: SessionRecord = {
        reconnectToken,
        entityId,
        role: 'DIRECTOR',
        heroId: 'knight',
        name: cleanName,
        ws,
        connected: true,
        lastSeenAt: Date.now(),
      };
      room.sessions.set(reconnectToken, session);
      room.sockets.set(ws, session);
      setDirectorMode(room.state, 'HUMAN', entityId);

      sendWire(ws, {
        type: 'JOINED',
        roomCode: room.code,
        entityId,
        role: 'DIRECTOR',
        heroId: 'knight',
        reconnectToken,
        snapshot: toMatchSnapshot(room.state),
      });
      broadcastSnapshot(room);
      return;
    }

    // 3. New DEFENDER join
    const entityId = `def_${room.state.nextEntityId++}`;
    const reconnectToken = generateToken();
    addDefender(room.state, entityId, cleanName, requestedHeroId);

    const session: SessionRecord = {
      reconnectToken,
      entityId,
      role: 'DEFENDER',
      heroId: requestedHeroId,
      name: cleanName,
      ws,
      connected: true,
      lastSeenAt: Date.now(),
    };
    room.sessions.set(reconnectToken, session);
    room.sockets.set(ws, session);

    sendWire(ws, {
      type: 'JOINED',
      roomCode: room.code,
      entityId,
      role: 'DEFENDER',
      heroId: requestedHeroId,
      reconnectToken,
      snapshot: toMatchSnapshot(room.state),
    });
    broadcastSnapshot(room);
  }

  function findRoomBySocket(ws: WebSocket): { room: RoomInstance; session: SessionRecord } | null {
    for (const room of rooms.values()) {
      const session = room.sockets.get(ws);
      if (session) return { room, session };
    }
    return null;
  }

  function detachSocket(ws: WebSocket): void {
    const found = findRoomBySocket(ws);
    if (!found) return;
    const { room, session } = found;
    room.sockets.delete(ws);
    session.ws = null;
    session.connected = false;
    session.lastSeenAt = Date.now();

    if (session.role === 'DEFENDER') {
      const def = room.state.defenders.find((d) => d.id === session.entityId);
      if (def) {
        def.connected = false;
        def.moveX = 0;
        def.moveY = 0;
        def.vx = 0;
        def.vy = 0;
        def.manualAttack = false;
        def.swingRequested = false;
        def.swingBufferTimer = 0;
        def.dashBufferTimer = 0;
        def.bufferedSwingAimAngle = null;
        def.bufferedSwingManualAim = false;
        def.ultWindupTimer = 0;
      }
    } else if (session.role === 'DIRECTOR') {
      if (room.state.director.controllerId === session.entityId) {
        setDirectorMode(room.state, 'AI', null);
      }
    }
    broadcastSnapshot(room);
  }

  function handleCommand(ws: WebSocket, cmd: ClientCommand): void {
    const found = findRoomBySocket(ws);
    if (!found) return;
    const { room, session } = found;
    room.lastActivityAt = Date.now();
    session.lastSeenAt = Date.now();

    // Enforce authoritative actorId and role separation
    if (session.role === 'DIRECTOR') {
      if (cmd.type !== 'DIR_CAST') return;
      enqueueCommand(room.state, {
        ...cmd,
        actorId: session.entityId,
      });
    } else {
      if (cmd.type === 'DIR_CAST') return;
      enqueueCommand(room.state, {
        ...cmd,
        actorId: session.entityId,
      });
    }
  }

  function handleRestart(ws: WebSocket): void {
    const found = findRoomBySocket(ws);
    if (!found) return;
    const { room } = found;

    const fresh = createMatch({
      roomCode: room.code,
      seed: crypto.randomInt(1, 0x7fffffff),
      directorMode: 'AI',
    });

    // Preserve active sessions into the restarted match
    for (const session of room.sessions.values()) {
      if (!session.connected) continue;
      if (session.role === 'DEFENDER') {
        addDefender(fresh, session.entityId, session.name, session.heroId);
      } else if (session.role === 'DIRECTOR') {
        setDirectorMode(fresh, 'HUMAN', session.entityId);
      }
    }

    room.state = fresh;
    room.tickCounter = 0;
    room.lastActivityAt = Date.now();
    broadcastSnapshot(room);
  }

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg: ClientWireMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientWireMessage;
      } catch {
        sendWire(ws, { type: 'ERROR', code: 'BAD_JSON', message: 'Malformed JSON payload.' });
        return;
      }

      if (msg.type === 'PING') {
        sendWire(ws, { type: 'PONG', ts: msg.ts });
        return;
      }
      if (msg.type === 'JOIN_ROOM') {
        handleJoinRoom(ws, msg);
        return;
      }
      if (msg.type === 'CMD') {
        handleCommand(ws, msg.command);
        return;
      }
      if (msg.type === 'RESTART_MATCH') {
        handleRestart(ws);
      }
    });

    ws.on('close', () => {
      detachSocket(ws);
    });

    ws.on('error', () => {
      detachSocket(ws);
    });
  });

  function stepAllRooms(): void {
    const now = Date.now();
    for (const [code, room] of rooms.entries()) {
      // Garbage-collect completely abandoned rooms after 10 minutes
      if (room.sockets.size === 0 && now - room.lastActivityAt > 10 * 60 * 1000) {
        rooms.delete(code);
        continue;
      }

      // Only simulate rooms that have at least one participant (connected or paused with defenders)
      if (room.sockets.size > 0) {
        stepMatch(room.state, FIXED_DT);
        room.tickCounter += 1;
        if (room.tickCounter % SNAPSHOT_INTERVAL_TICKS === 0) {
          broadcastSnapshot(room);
        }
      }
    }
  }

  let loopHandle: ReturnType<typeof setInterval> | null = null;
  if (enableLoop) {
    loopHandle = setInterval(stepAllRooms, Math.round(FIXED_DT * 1000));
  }

  return {
    app,
    httpServer,
    wss,
    rooms,
    stepAllRooms,
    start(port = options.port ?? Number(process.env.PORT || 8080)): Promise<number> {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, () => {
          const addr = httpServer.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve(boundPort);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        if (loopHandle) {
          clearInterval(loopHandle);
          loopHandle = null;
        }
        for (const ws of wss.clients) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        wss.close(() => {
          httpServer.close(() => resolve());
        });
      });
    },
  };
}

// Start standalone server when executed directly
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const server = createGameServer();
  const port = Number(process.env.PORT || 8080);
  server.start(port).then((boundPort) => {
    console.log(`[server] Keep Defense listening on http://0.0.0.0:${boundPort} (ws path /ws)`);
  });
}
