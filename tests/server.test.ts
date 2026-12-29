import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ClientWireMessage, ServerWireMessage } from '../src/shared/contracts.js';
import { createGameServer, type GameServerHandle } from '../src/server/index.js';

function openClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextMessageOfType<T extends ServerWireMessage['type']>(
  ws: WebSocket,
  type: T,
): Promise<Extract<ServerWireMessage, { type: T }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 4000);
    const handler = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(String(raw)) as ServerWireMessage;
      if (msg.type === type) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(msg as Extract<ServerWireMessage, { type: T }>);
      }
    };
    ws.on('message', handler);
  });
}

function send(ws: WebSocket, msg: ClientWireMessage): void {
  ws.send(JSON.stringify(msg));
}

describe('WebSocket Server Room & Reconnect Protocol', () => {
  let server: GameServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('Disconnect and reconnect with reconnectToken preserves Scrap, combo, and entity ID', async () => {
    server = createGameServer({ enableLoop: false });
    const port = await server.start(0);

    // 1. Initial join as DEFENDER
    const ws1 = await openClient(port);
    const joined1Promise = nextMessageOfType(ws1, 'JOINED');
    send(ws1, { type: 'JOIN_ROOM', roomCode: 'TEST', name: 'SirReconn', role: 'DEFENDER' });
    const joined1 = await joined1Promise;

    expect(joined1.roomCode).toBe('TEST');
    expect(joined1.role).toBe('DEFENDER');
    expect(joined1.reconnectToken).toBeTruthy();

    // Mutate Scrap & combo in room state to simulate mid-match progress
    const room = server.rooms.get('TEST')!;
    const def = room.state.defenders.find((d) => d.id === joined1.entityId)!;
    def.scrap = 185;
    def.combo = 27;
    def.swordTier = 2;

    // 2. Disconnect socket
    const closed = new Promise<void>((resolve) => ws1.once('close', () => resolve()));
    ws1.close();
    await closed;

    // Wait a brief tick for server close handler
    await new Promise((r) => setTimeout(r, 40));
    expect(def.connected).toBe(false);
    expect(def.scrap).toBe(185);
    expect(def.combo).toBe(27);

    // 3. Reconnect with reconnectToken on a brand-new WebSocket
    const ws2 = await openClient(port);
    const joined2Promise = nextMessageOfType(ws2, 'JOINED');
    send(ws2, {
      type: 'JOIN_ROOM',
      roomCode: 'TEST',
      name: 'SirReconn',
      role: 'DEFENDER',
      reconnectToken: joined1.reconnectToken,
    });
    const joined2 = await joined2Promise;

    expect(joined2.entityId).toBe(joined1.entityId);
    expect(joined2.reconnectToken).toBe(joined1.reconnectToken);
    const restored = joined2.snapshot.defenders.find((d) => d.id === joined1.entityId)!;
    expect(restored).toBeDefined();
    expect(restored.connected).toBe(true);
    expect(restored.scrap).toBe(185);
    expect(restored.combo).toBe(27);
    expect(restored.swordTier).toBe(2);

    ws2.close();
  });

  it('Admin swap hook (role: DIRECTOR) flips director.mode to HUMAN and validates DIR_CAST', async () => {
    server = createGameServer({ enableLoop: false, adminKey: 'secret-key' });
    const port = await server.start(0);

    // Wrong admin key is rejected
    const wsBad = await openClient(port);
    const errPromise = nextMessageOfType(wsBad, 'ERROR');
    send(wsBad, { type: 'JOIN_ROOM', roomCode: 'DIR1', role: 'DIRECTOR', adminKey: 'wrong' });
    const err = await errPromise;
    expect(err.code).toBe('UNAUTHORIZED_DIRECTOR');
    wsBad.close();

    // Valid admin key joins as HUMAN Director
    const wsDir = await openClient(port);
    const joinPromise = nextMessageOfType(wsDir, 'JOINED');
    send(wsDir, { type: 'JOIN_ROOM', roomCode: 'DIR1', role: 'DIRECTOR', adminKey: 'secret-key' });
    const joined = await joinPromise;

    expect(joined.role).toBe('DIRECTOR');
    expect(joined.snapshot.director.mode).toBe('HUMAN');

    // Switch room into SIEGE and cast SINGLE outside exclusion zone via WebSocket CMD
    const room = server.rooms.get('DIR1')!;
    room.state.phase = 'SIEGE';
    room.state.phaseTimer = 100;

    send(wsDir, {
      type: 'CMD',
      command: {
        type: 'DIR_CAST',
        actorId: 'spoofed_id', // Server must overwrite with authoritative entityId
        cast: 'SINGLE',
        x: 34,
        y: 16,
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    server.stepAllRooms();

    expect(room.state.telegraphs).toHaveLength(1);
    expect(room.state.telegraphs[0].kind).toBe('SINGLE');
    wsDir.close();
  });

  it('Mumei join sets 120 Max HP, preserves heroId & ultCharge on reconnect, and accepts DEF_ULT', async () => {
    server = createGameServer({ enableLoop: false });
    const port = await server.start(0);

    const ws1 = await openClient(port);
    const joined1Promise = nextMessageOfType(ws1, 'JOINED');
    send(ws1, { type: 'JOIN_ROOM', roomCode: 'MUM1', name: 'Mumei', role: 'DEFENDER', heroId: 'mumei' });
    const joined1 = await joined1Promise;

    expect(joined1.heroId).toBe('mumei');
    const room = server.rooms.get('MUM1')!;
    const def = room.state.defenders.find((d) => d.id === joined1.entityId)!;
    expect(def.heroId).toBe('mumei');
    expect(def.maxHp).toBe(120);
    expect(def.ultMaxCharge).toBe(12);

    def.scrap = 140;
    def.ultCharge = 12;

    const closed = new Promise<void>((resolve) => ws1.once('close', () => resolve()));
    ws1.close();
    await closed;
    await new Promise((r) => setTimeout(r, 40));

    const ws2 = await openClient(port);
    const joined2Promise = nextMessageOfType(ws2, 'JOINED');
    send(ws2, {
      type: 'JOIN_ROOM',
      roomCode: 'MUM1',
      name: 'Mumei',
      role: 'DEFENDER',
      heroId: 'knight', // Reconnect must preserve original heroId
      reconnectToken: joined1.reconnectToken,
    });
    const joined2 = await joined2Promise;

    expect(joined2.entityId).toBe(joined1.entityId);
    expect(joined2.heroId).toBe('mumei');
    const restored = joined2.snapshot.defenders.find((d) => d.id === joined1.entityId)!;
    expect(restored.heroId).toBe('mumei');
    expect(restored.scrap).toBe(140);
    expect(restored.ultCharge).toBe(12);

    // Send DEF_ULT with spoofed actorId -> server rewrites actorId and starts 0.45s wind-up
    send(ws2, {
      type: 'CMD',
      command: { type: 'DEF_ULT', actorId: 'spoofed', targetX: def.x + 2, targetY: def.y },
    });
    await new Promise((r) => setTimeout(r, 40));
    server.stepAllRooms();

    expect(def.ultCharge).toBe(0);
    expect(def.ultWindupTimer).toBeGreaterThan(0);

    ws2.close();
  });
});
