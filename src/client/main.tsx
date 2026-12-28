import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  CAMERA_DEFAULT_ZOOM,
  DEPLOYABLE_CONFIG,
  DIRECTOR_CAST_CONFIG,
  FIXED_DT,
  SWORD_TIERS,
  TOTAL_WAVES,
  type ClientCommand,
  type ClientWireMessage,
  type DeployableKind,
  type DirectorCastKind,
  type MatchSnapshot,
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
import { InputController, type JoystickVisualState } from './input.js';
import { GameRenderer, type RenderOverlayState } from './renderer.js';

interface SavedSession {
  roomCode: string;
  reconnectToken: string;
  role: PlayerRole;
  name: string;
  adminKey?: string;
}

const SESSION_KEY = 'keep_defense_session_v1';

function loadSession(): SavedSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as SavedSession) : null;
  } catch {
    return null;
  }
}

function saveSession(session: SavedSession | null): void {
  try {
    if (!session) sessionStorage.removeItem(SESSION_KEY);
    else sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // ignore storage errors
  }
}

function formatTimer(sec: number): string {
  const s = Math.max(0, Math.ceil(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, '0')}`;
}

function getWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

function App(): React.ReactElement {
  const existing = loadSession();

  // Lobby form state
  const [nameInput, setNameInput] = useState(existing?.name ?? 'Knight');
  const [roomInput, setRoomInput] = useState(existing?.roomCode ?? '');
  const [roleInput, setRoleInput] = useState<PlayerRole>(existing?.role ?? 'DEFENDER');
  const [adminKeyInput, setAdminKeyInput] = useState(existing?.adminKey ?? '');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Live session state
  const [inRoom, setInRoom] = useState(Boolean(existing));
  const [connStatus, setConnStatus] = useState<'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'RECONNECTING'>(
    existing ? 'RECONNECTING' : 'DISCONNECTED',
  );
  const [roomCode, setRoomCode] = useState(existing?.roomCode ?? '');
  const [entityId, setEntityId] = useState<string | null>(null);
  const [role, setRole] = useState<PlayerRole>(existing?.role ?? 'DEFENDER');
  const [snapshot, setSnapshot] = useState<MatchSnapshot | null>(null);
  const [zoom, setZoom] = useState(CAMERA_DEFAULT_ZOOM);
  const [selectedBuild, setSelectedBuild] = useState<DeployableKind | null>(null);
  const [selectedCast, setSelectedCast] = useState<DirectorCastKind | null>('SINGLE');
  const [joystick, setJoystick] = useState<JoystickVisualState>({
    active: false,
    offsetX: 0,
    offsetY: 0,
  });

  // Mutable refs for 60 fps canvas loop & WebSocket / local offline transports
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<GameRenderer | null>(null);
  const inputRef = useRef<InputController | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const localMatchRef = useRef<MatchState | null>(null);
  const localLoopRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const backoffRef = useRef(500);
  const sessionRef = useRef<SavedSession | null>(existing);
  const overlayRef = useRef<RenderOverlayState>({
    localEntityId: null,
    localRole: role,
    isLocalMode: false,
    selectedBuild: null,
    selectedCast: 'SINGLE',
    pointerWorldX: 24,
    pointerWorldY: 16,
    pointerActive: false,
  });

  overlayRef.current.localEntityId = entityId;
  overlayRef.current.localRole = role;
  overlayRef.current.isLocalMode = roomCode === 'LOCAL';
  overlayRef.current.selectedBuild = selectedBuild;
  overlayRef.current.selectedCast = selectedCast;

  const stopLocalLoop = (): void => {
    if (localLoopRef.current !== null) {
      window.clearInterval(localLoopRef.current);
      localLoopRef.current = null;
    }
    localMatchRef.current = null;
  };

  const pushLocalSnapshot = (match: MatchState): void => {
    const snap = structuredClone(toMatchSnapshot(match));
    setSnapshot(snap);
    rendererRef.current?.pushSnapshot(snap);
  };

  const startOfflineMatch = (chosenRole: PlayerRole, playerName: string): void => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    stopLocalLoop();
    sessionRef.current = null;
    saveSession(null);

    const match = createMatch({
      roomCode: 'LOCAL',
      seed: Math.floor(Math.random() * 0x7fffffff) || 1,
      directorMode: 'AI',
    });

    const localId = chosenRole === 'DIRECTOR' ? 'dir_local' : 'def_local';
    if (chosenRole === 'DIRECTOR') {
      addDefender(match, 'def_bot', 'Dummy');
      setDirectorMode(match, 'HUMAN', localId);
    } else {
      addDefender(match, localId, playerName || 'Knight');
    }

    localMatchRef.current = match;
    overlayRef.current.isLocalMode = true;

    setErrorMsg(null);
    setRoomCode('LOCAL');
    setEntityId(localId);
    setRole(chosenRole);
    setSelectedBuild(null);
    setInRoom(true);
    setConnStatus('CONNECTED');
    pushLocalSnapshot(match);

    // Push every 20 Hz tick in ROOM LOCAL for instant zero-drift responsiveness
    localLoopRef.current = window.setInterval(() => {
      const m = localMatchRef.current;
      if (!m) return;
      stepMatch(m, FIXED_DT);
      pushLocalSnapshot(m);
    }, Math.round(FIXED_DT * 1000));
  };

  const sendWire = (msg: ClientWireMessage): void => {
    const localMatch = localMatchRef.current;
    if (localMatch) {
      if (msg.type === 'CMD') {
        enqueueCommand(localMatch, msg.command);
      } else if (msg.type === 'RESTART_MATCH') {
        startOfflineMatch(overlayRef.current.localRole, nameInput.trim() || 'Knight');
      }
      return;
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const sendCmd = (command: ClientCommand): void => {
    sendWire({ type: 'CMD', command });
  };

  const connectSocket = (joinParams: {
    roomCode?: string;
    name: string;
    role: PlayerRole;
    adminKey?: string;
    reconnectToken?: string;
  }): void => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }

    setConnStatus(joinParams.reconnectToken ? 'RECONNECTING' : 'CONNECTING');
    setErrorMsg(null);

    const ws = new WebSocket(getWsUrl());
    wsRef.current = ws;

    ws.onopen = () => {
      backoffRef.current = 500;
      const joinMsg: ClientWireMessage = {
        type: 'JOIN_ROOM',
        roomCode: joinParams.roomCode,
        name: joinParams.name,
        role: joinParams.role,
        adminKey: joinParams.adminKey || undefined,
        reconnectToken: joinParams.reconnectToken,
      };
      ws.send(JSON.stringify(joinMsg));
    };

    ws.onmessage = (ev) => {
      let msg: ServerWireMessage;
      try {
        msg = JSON.parse(String(ev.data)) as ServerWireMessage;
      } catch {
        return;
      }

      if (msg.type === 'JOINED') {
        const saved: SavedSession = {
          roomCode: msg.roomCode,
          reconnectToken: msg.reconnectToken,
          role: msg.role,
          name: joinParams.name,
          adminKey: joinParams.adminKey,
        };
        sessionRef.current = saved;
        saveSession(saved);

        setRoomCode(msg.roomCode);
        setEntityId(msg.entityId);
        setRole(msg.role);
        setInRoom(true);
        setConnStatus('CONNECTED');
        setSnapshot(msg.snapshot);
        rendererRef.current?.pushSnapshot(msg.snapshot);
      } else if (msg.type === 'SNAPSHOT') {
        setSnapshot(msg.snapshot);
        rendererRef.current?.pushSnapshot(msg.snapshot);
      } else if (msg.type === 'ERROR') {
        setErrorMsg(msg.message);
        if (msg.code === 'UNAUTHORIZED_DIRECTOR' || msg.code === 'DIRECTOR_TAKEN') {
          setInRoom(false);
          setConnStatus('DISCONNECTED');
          sessionRef.current = null;
          saveSession(null);
        }
      }
    };

    ws.onclose = () => {
      if (!sessionRef.current) {
        setConnStatus('DISCONNECTED');
        return;
      }
      setConnStatus('RECONNECTING');
      const delay = backoffRef.current;
      backoffRef.current = Math.min(4000, backoffRef.current * 2);
      const saved = sessionRef.current;
      reconnectTimerRef.current = window.setTimeout(() => {
        connectSocket({
          roomCode: saved.roomCode,
          name: saved.name,
          role: saved.role,
          adminKey: saved.adminKey,
          reconnectToken: saved.reconnectToken,
        });
      }, delay);
    };
  };

  // Auto-reconnect on mount if sessionStorage has a live session
  useEffect(() => {
    if (existing) {
      connectSocket({
        roomCode: existing.roomCode,
        name: existing.name,
        role: existing.role,
        adminKey: existing.adminKey,
        reconnectToken: existing.reconnectToken,
      });
    }
    return () => {
      stopLocalLoop();
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mount 60 fps Canvas Renderer + Input Controller when in room
  useEffect(() => {
    if (!inRoom || !canvasRef.current) return;

    const renderer = new GameRenderer(canvasRef.current, () => overlayRef.current);
    rendererRef.current = renderer;
    if (snapshot) {
      renderer.pushSnapshot(snapshot);
    }
    renderer.start();

    const input = new InputController(canvasRef.current, renderer, {
      getRole: () => overlayRef.current.localRole,
      getSelectedBuild: () => overlayRef.current.selectedBuild,
      setSelectedBuild: (kind) => setSelectedBuild(kind),
      getSelectedCast: () => overlayRef.current.selectedCast,
      setSelectedCast: (cast) => setSelectedCast(cast),
      onMove: (moveX, moveY) => {
        const actorId = overlayRef.current.localEntityId;
        if (!actorId) return;
        sendCmd({ type: 'DEF_MOVE', actorId, moveX, moveY });
      },
      onDesktopAim: (moveX, moveY, aimAngle, manualAttack) => {
        const actorId = overlayRef.current.localEntityId;
        if (!actorId) return;
        sendCmd({ type: 'MOVE_AIM', actorId, moveX, moveY, aimAngle, manualAim: true, manualAttack });
      },
      onDash: () => {
        const actorId = overlayRef.current.localEntityId;
        if (!actorId) return;
        sendCmd({ type: 'DEF_DASH', actorId });
      },
      onSwing: (aimAngle, manualAim) => {
        const actorId = overlayRef.current.localEntityId;
        if (!actorId) return;
        sendCmd({ type: 'DEF_SWING', actorId, aimAngle, manualAim });
      },
      onBuild: (kind, tileX, tileY) => {
        const actorId = overlayRef.current.localEntityId;
        if (!actorId) return;
        sendCmd({ type: 'BUILD', actorId, kind, tileX, tileY });
      },
      onDirectorCast: (cast, x, y) => {
        const actorId = overlayRef.current.localEntityId;
        if (!actorId) return;
        sendCmd({ type: 'DIR_CAST', actorId, cast, x, y });
      },
      onZoomChange: (z) => setZoom(z),
      onPointerWorldMove: (wx, wy, active) => {
        overlayRef.current.pointerWorldX = wx;
        overlayRef.current.pointerWorldY = wy;
        overlayRef.current.pointerActive = active;
      },
      onJoystickChange: (joy) => setJoystick(joy),
    });
    inputRef.current = input;
    input.attach();

    return () => {
      input.detach();
      inputRef.current = null;
      renderer.stop();
      rendererRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inRoom]);

  const handleJoinSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    sessionRef.current = null;
    saveSession(null);
    connectSocket({
      roomCode: roomInput.trim().toUpperCase() || undefined,
      name: nameInput.trim() || (roleInput === 'DIRECTOR' ? 'Director' : 'Knight'),
      role: roleInput,
      adminKey: roleInput === 'DIRECTOR' ? adminKeyInput.trim() : undefined,
    });
  };

  const handleLeaveRoom = (): void => {
    stopLocalLoop();
    sessionRef.current = null;
    saveSession(null);
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    setInRoom(false);
    setSnapshot(null);
    setEntityId(null);
    setSelectedBuild(null);
    setConnStatus('DISCONNECTED');
  };

  const localDefender =
    snapshot && entityId && role === 'DEFENDER'
      ? snapshot.defenders.find((d) => d.id === entityId) ?? null
      : null;

  const triggerManualSwing = (): void => {
    const actorId = overlayRef.current.localEntityId;
    if (!actorId) return;
    sendCmd({ type: 'DEF_SWING', actorId });
  };

  const triggerDash = (): void => {
    const actorId = overlayRef.current.localEntityId;
    if (!actorId) return;
    sendCmd({ type: 'DEF_DASH', actorId });
  };

  if (!inRoom) {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#111620',
          padding: 16,
        }}
      >
        <form
          onSubmit={handleJoinSubmit}
          style={{
            width: '100%',
            maxWidth: 400,
            background: '#1b2230',
            border: '1px solid #334155',
            borderRadius: 12,
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            boxShadow: '0 20px 50px rgba(0,0,0,0.45)',
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 800, letterSpacing: 0.4 }}>
              KEEP DEFENSE vs. THE DIRECTOR
            </h1>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: '#94a3b8' }}>
              Greybox Vertical Slice · 48×32 Arena · 5 Waves
            </p>
          </div>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: '#cbd5e1' }}>
            Callsign
            <input
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              maxLength={20}
              placeholder="Knight"
              style={inputStyle}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: '#cbd5e1' }}>
            Room Code (leave blank to create new room)
            <input
              value={roomInput}
              onChange={(e) => setRoomInput(e.target.value.toUpperCase())}
              maxLength={8}
              placeholder="e.g. K7P2"
              style={inputStyle}
            />
          </label>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={() => setRoleInput('DEFENDER')}
              style={{
                ...roleToggleStyle,
                background: roleInput === 'DEFENDER' ? '#0284c7' : '#263144',
                borderColor: roleInput === 'DEFENDER' ? '#38bdf8' : '#334155',
              }}
            >
              DEFENDER (Co-op)
            </button>
            <button
              type="button"
              onClick={() => setRoleInput('DIRECTOR')}
              style={{
                ...roleToggleStyle,
                background: roleInput === 'DIRECTOR' ? '#9333ea' : '#263144',
                borderColor: roleInput === 'DIRECTOR' ? '#c084fc' : '#334155',
              }}
            >
              DIRECTOR (Admin)
            </button>
          </div>

          {roleInput === 'DIRECTOR' && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: '#cbd5e1' }}>
              Admin Key (optional unless ADMIN_KEY env is set)
              <input
                type="password"
                value={adminKeyInput}
                onChange={(e) => setAdminKeyInput(e.target.value)}
                placeholder="ADMIN_KEY"
                style={inputStyle}
              />
            </label>
          )}

          {errorMsg && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 8,
                background: 'rgba(239,68,68,0.18)',
                border: '1px solid #ef4444',
                color: '#fecaca',
                fontSize: 12,
              }}
            >
              {errorMsg}
            </div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={() => startOfflineMatch(roleInput, nameInput.trim() || 'Knight')}
              style={{
                flex: 1,
                padding: '12px 14px',
                borderRadius: 8,
                border: '1px solid #34d399',
                background: '#059669',
                color: '#f8fafc',
                fontWeight: 800,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              PLAY OFFLINE
            </button>
            <button
              type="submit"
              disabled={connStatus === 'CONNECTING'}
              style={{
                flex: 1,
                padding: '12px 14px',
                borderRadius: 8,
                border: 'none',
                background: '#38bdf8',
                color: '#0f172a',
                fontWeight: 800,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              {connStatus === 'CONNECTING' ? 'JOINING...' : roomInput.trim() ? 'JOIN ROOM' : 'CREATE & PLAY'}
            </button>
          </div>

          <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.5 }}>
            <b>Desktop:</b> WASD move · Space dash · Mouse aim/click swing · 1/2/3 build · Wheel zoom
            <br />
            <b>Mobile:</b> Left-side virtual joystick · Pinch zoom · Right-side Dash &amp; Build buttons
          </div>
        </form>
      </div>
    );
  }

  const keepHpPct = snapshot ? Math.round((snapshot.keep.hp / Math.max(1, snapshot.keep.maxHp)) * 100) : 100;
  const dreadPct = snapshot ? Math.round((snapshot.director.dread / snapshot.director.maxDread) * 100) : 0;

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden' }}>
      <canvas ref={canvasRef} style={{ display: 'block', width: '100%', height: '100%' }} />

      {/* TOP HUD BAR */}
      <div
        data-hud-zone="true"
        style={{
          position: 'absolute',
          top: 10,
          left: 10,
          right: 10,
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          pointerEvents: 'none',
        }}
      >
        {/* Left: Room & Wave/Timer */}
        <div style={{ ...hudPillStyle, pointerEvents: 'auto' }}>
          <span style={{ fontWeight: 800, color: '#38bdf8' }}>ROOM {roomCode}</span>
          <span style={{ opacity: 0.4 }}>|</span>
          <span style={{ fontWeight: 700 }}>
            W{snapshot?.wave ?? 1}/{TOTAL_WAVES}
          </span>
          <span
            style={{
              padding: '2px 7px',
              borderRadius: 4,
              fontSize: 11,
              fontWeight: 800,
              background: snapshot?.phase === 'SIEGE' ? '#dc2626' : '#0284c7',
            }}
          >
            {snapshot?.phase ?? 'PREP'}
          </span>
          <span style={{ fontFamily: 'monospace', fontSize: 14, fontWeight: 800 }}>
            {formatTimer(snapshot?.phaseTimer ?? 0)}
          </span>
          {connStatus !== 'CONNECTED' && (
            <span style={{ color: '#fbbf24', fontSize: 11, fontWeight: 700 }}>{connStatus}...</span>
          )}
        </div>

        {/* Center: Keep HP + Director Dread Bars */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <div style={hudPillStyle}>
            <span style={{ fontSize: 11, fontWeight: 700, color: '#93c5fd' }}>KEEP</span>
            <div style={barTrackStyle}>
              <div
                style={{
                  width: `${keepHpPct}%`,
                  height: '100%',
                  background: keepHpPct <= 30 ? '#ef4444' : '#38bdf8',
                }}
              />
            </div>
            <span style={{ fontFamily: 'monospace', fontSize: 11 }}>
              {Math.ceil(snapshot?.keep.hp ?? 0)}/{snapshot?.keep.maxHp ?? 1000}
            </span>
          </div>

          <div style={hudPillStyle}>
            <span style={{ fontSize: 11, fontWeight: 700, color: '#d8b4fe' }}>
              DREAD ({snapshot?.director.mode ?? 'AI'})
            </span>
            <div style={barTrackStyle}>
              <div style={{ width: `${dreadPct}%`, height: '100%', background: '#a855f7' }} />
            </div>
            <span style={{ fontFamily: 'monospace', fontSize: 11 }}>
              {Math.floor(snapshot?.director.dread ?? 0)}/{snapshot?.director.maxDread ?? 400}
            </span>
          </div>
        </div>

        {/* Right: Zoom & Leave */}
        <div style={{ ...hudPillStyle, pointerEvents: 'auto' }}>
          <span style={{ fontSize: 11, color: '#94a3b8' }}>{zoom.toFixed(2)}x</span>
          <button
            type="button"
            onClick={handleLeaveRoom}
            style={{
              background: '#334155',
              color: '#f8fafc',
              border: 'none',
              borderRadius: 5,
              padding: '3px 8px',
              fontSize: 11,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            EXIT
          </button>
        </div>
      </div>

      {/* DOWNED STATUS BANNER (positioned top-center so it never collides with anchored joystick) */}
      {localDefender?.downed && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            top: 56,
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(220, 38, 38, 0.92)',
            padding: '6px 14px',
            borderRadius: 8,
            fontSize: 12,
            fontWeight: 800,
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          DOWNED · Respawn {localDefender.respawnTimer.toFixed(1)}s
          {localDefender.reviveProgress > 0
            ? ` · Reviving ${Math.round((localDefender.reviveProgress / 2.5) * 100)}%`
            : ''}
        </div>
      )}

      {/* ANCHORED BOTTOM-LEFT VIRTUAL JOYSTICK (cleanly above HP / SCRAP / COMBO HUD) */}
      {role === 'DEFENDER' && localDefender && (
        <div
          data-hud-zone="true"
          onPointerDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // ignore if synthetic pointer
            }
            const rect = e.currentTarget.getBoundingClientRect();
            inputRef.current?.startJoystick(e.pointerId, e.clientX, e.clientY, rect);
          }}
          onPointerMove={(e) => {
            e.stopPropagation();
            inputRef.current?.moveJoystick(e.pointerId, e.clientX, e.clientY);
          }}
          onPointerUp={(e) => {
            e.stopPropagation();
            inputRef.current?.endJoystick(e.pointerId);
          }}
          onPointerCancel={(e) => {
            e.stopPropagation();
            inputRef.current?.endJoystick(e.pointerId);
          }}
          style={{
            position: 'absolute',
            bottom: 98,
            left: 18,
            width: 124,
            height: 124,
            borderRadius: '50%',
            border: `2px solid ${joystick.active ? 'rgba(56, 189, 248, 0.85)' : 'rgba(148, 163, 184, 0.35)'}`,
            background: joystick.active ? 'rgba(15, 23, 42, 0.48)' : 'rgba(15, 23, 42, 0.28)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            touchAction: 'none',
            cursor: 'grab',
          }}
        >
          {/* Subtle inner 12% deadzone ring */}
          <div
            style={{
              position: 'absolute',
              width: 18,
              height: 18,
              borderRadius: '50%',
              border: '1px dashed rgba(148, 163, 184, 0.35)',
              pointerEvents: 'none',
            }}
          />
          {/* Thumbstick knob */}
          <div
            style={{
              position: 'absolute',
              width: 48,
              height: 48,
              borderRadius: '50%',
              transform: `translate(${joystick.offsetX}px, ${joystick.offsetY}px)`,
              background: joystick.active ? 'rgba(56, 189, 248, 0.85)' : 'rgba(56, 189, 248, 0.45)',
              border: '2px solid #e0f2fe',
              pointerEvents: 'none',
            }}
          />
        </div>
      )}

      {/* BOTTOM-LEFT: DEFENDER STATUS HUD (HP, SCRAP, COMBO, T1-T3 Sword) */}
      {localDefender && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            bottom: 14,
            left: 14,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            pointerEvents: 'none',
          }}
        >
          <div style={hudPillStyle}>
            <span style={{ fontSize: 11, fontWeight: 700, color: '#86efac' }}>HP</span>
            <div style={{ ...barTrackStyle, width: 96 }}>
              <div
                style={{
                  width: `${Math.round((localDefender.hp / localDefender.maxHp) * 100)}%`,
                  height: '100%',
                  background: localDefender.hp <= 30 ? '#ef4444' : '#22c55e',
                }}
              />
            </div>
            <span style={{ fontFamily: 'monospace', fontSize: 12 }}>
              {Math.ceil(localDefender.hp)}/{localDefender.maxHp}
            </span>
          </div>

          <div style={hudPillStyle}>
            <span style={{ color: '#fbbf24', fontWeight: 800 }}>SCRAP {localDefender.scrap}</span>
            <span style={{ opacity: 0.35 }}>|</span>
            <span style={{ color: '#f8fafc', fontWeight: 800 }}>COMBO {localDefender.combo}</span>
            <span
              style={{
                padding: '2px 6px',
                borderRadius: 4,
                fontSize: 11,
                fontWeight: 800,
                background:
                  localDefender.swordTier === 3
                    ? '#ea580c'
                    : localDefender.swordTier === 2
                      ? '#ca8a04'
                      : '#475569',
              }}
            >
              T{localDefender.swordTier} {SWORD_TIERS[localDefender.swordTier].name}
            </span>
          </div>
        </div>
      )}

      {/* BOTTOM-RIGHT: ACTION BUTTONS (DEFENDER OR DIRECTOR) */}
      {role === 'DEFENDER' && localDefender && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            bottom: 14,
            right: 14,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 8,
            touchAction: 'none',
          }}
        >
          {selectedBuild && (
            <div
              data-hud-zone="true"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                background: 'rgba(15, 23, 42, 0.92)',
                border: '1px solid #38bdf8',
                padding: '5px 8px 5px 10px',
                borderRadius: 8,
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              <span>Tap map to place {selectedBuild}</span>
              <button
                type="button"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  setSelectedBuild(null);
                }}
                style={{
                  background: '#ef4444',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: 5,
                  padding: '4px 8px',
                  fontSize: 10,
                  fontWeight: 800,
                  cursor: 'pointer',
                  touchAction: 'none',
                }}
              >
                CANCEL
              </button>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
                triggerManualSwing();
              }}
              style={{ ...actionBtnStyle, background: '#334155', borderColor: '#94a3b8' }}
            >
              SWING
            </button>
            <button
              type="button"
              disabled={localDefender.dashCooldown > 0 || localDefender.downed}
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
                if (localDefender.dashCooldown <= 0 && !localDefender.downed) {
                  triggerDash();
                }
              }}
              style={{
                ...actionBtnStyle,
                background: localDefender.dashCooldown > 0 ? '#1e293b' : '#0284c7',
                borderColor: '#38bdf8',
                opacity: localDefender.dashCooldown > 0 ? 0.6 : 1,
              }}
            >
              {localDefender.dashCooldown > 0 ? `DASH ${localDefender.dashCooldown.toFixed(1)}s` : 'DASH'}
            </button>
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            {(['BARRICADE', 'BARREL', 'TURRET'] as DeployableKind[]).map((kind, idx) => {
              const cost = DEPLOYABLE_CONFIG[kind].cost;
              const active = selectedBuild === kind;
              const canAfford = localDefender.scrap >= cost;
              return (
                <button
                  key={kind}
                  type="button"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    setSelectedBuild(active ? null : kind);
                  }}
                  style={{
                    ...buildBtnStyle,
                    background: active ? '#0f766e' : '#1e293b',
                    borderColor: active ? '#2dd4bf' : canAfford ? '#475569' : '#7f1d1d',
                    opacity: canAfford ? 1 : 0.55,
                  }}
                >
                  <div style={{ fontSize: 10, opacity: 0.7 }}>[{idx + 1}]</div>
                  <div style={{ fontWeight: 800, fontSize: 11 }}>{kind}</div>
                  <div style={{ fontSize: 10, color: '#fbbf24' }}>{cost} Scrap</div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {role === 'DIRECTOR' && snapshot && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            bottom: 14,
            right: 14,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 8,
            touchAction: 'none',
          }}
        >
          <div
            style={{
              background: 'rgba(15, 23, 42, 0.9)',
              border: '1px solid #a855f7',
              padding: '4px 10px',
              borderRadius: 6,
              fontSize: 11,
              fontWeight: 700,
            }}
          >
            {snapshot.phase === 'SIEGE'
              ? 'Click/Tap outside dashed Keep ring to cast · WASD pans camera'
              : 'Director locked during PREP'}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            {(['SINGLE', 'PACK_5', 'HORDE_12', 'FRENZY'] as DirectorCastKind[]).map((cast, idx) => {
              const cost = DIRECTOR_CAST_CONFIG[cast].cost;
              const active = selectedCast === cast;
              const onCd = cast === 'FRENZY' && snapshot.director.frenzyCooldown > 0;
              const canAfford = snapshot.director.dread >= cost && !onCd && snapshot.phase === 'SIEGE';
              return (
                <button
                  key={cast}
                  type="button"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    setSelectedCast(cast);
                  }}
                  style={{
                    ...buildBtnStyle,
                    background: active ? '#7e22ce' : '#1e293b',
                    borderColor: active ? '#d8b4fe' : '#475569',
                    opacity: canAfford ? 1 : 0.55,
                  }}
                >
                  <div style={{ fontSize: 10, opacity: 0.7 }}>[{idx + 1}]</div>
                  <div style={{ fontWeight: 800, fontSize: 11 }}>{cast}</div>
                  <div style={{ fontSize: 10, color: '#d8b4fe' }}>
                    {onCd ? `${snapshot.director.frenzyCooldown.toFixed(1)}s` : `${cost} Dread`}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* END OF MATCH OVERLAY */}
      {snapshot?.phase === 'ENDED' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.78)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
        >
          <div
            style={{
              background: '#1e293b',
              border: `2px solid ${snapshot.winner === 'DEFENDERS' ? '#22c55e' : '#ef4444'}`,
              borderRadius: 14,
              padding: 28,
              maxWidth: 380,
              width: '100%',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            <h2
              style={{
                margin: 0,
                fontSize: 26,
                fontWeight: 900,
                color: snapshot.winner === 'DEFENDERS' ? '#4ade80' : '#f87171',
              }}
            >
              {snapshot.winner === 'DEFENDERS' ? 'DEFENDERS WIN!' : 'DIRECTOR WINS!'}
            </h2>
            <div style={{ fontSize: 13, color: '#cbd5e1' }}>
              Reached Wave {snapshot.wave}/{TOTAL_WAVES} · Keep HP {Math.ceil(snapshot.keep.hp)}/{snapshot.keep.maxHp}
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
              <button
                type="button"
                onClick={() => sendWire({ type: 'RESTART_MATCH' })}
                style={{
                  padding: '10px 18px',
                  borderRadius: 8,
                  border: 'none',
                  background: '#38bdf8',
                  color: '#0f172a',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                PLAY AGAIN
              </button>
              <button
                type="button"
                onClick={handleLeaveRoom}
                style={{
                  padding: '10px 18px',
                  borderRadius: 8,
                  border: '1px solid #475569',
                  background: '#334155',
                  color: '#f8fafc',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                LEAVE
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  padding: '10px 12px',
  borderRadius: 8,
  border: '1px solid #334155',
  background: '#0f172a',
  color: '#f8fafc',
  fontSize: 14,
  outline: 'none',
};

const roleToggleStyle: React.CSSProperties = {
  flex: 1,
  padding: '9px 10px',
  borderRadius: 8,
  border: '1px solid #334155',
  color: '#f8fafc',
  fontWeight: 700,
  fontSize: 12,
  cursor: 'pointer',
};

const hudPillStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 10px',
  borderRadius: 8,
  background: 'rgba(15, 23, 42, 0.86)',
  border: '1px solid rgba(148, 163, 184, 0.25)',
  fontSize: 12,
};

const barTrackStyle: React.CSSProperties = {
  width: 82,
  height: 9,
  borderRadius: 4,
  background: '#0f172a',
  overflow: 'hidden',
  border: '1px solid rgba(148, 163, 184, 0.25)',
};

const actionBtnStyle: React.CSSProperties = {
  minWidth: 74,
  height: 44,
  padding: '0 14px',
  borderRadius: 10,
  border: '2px solid #38bdf8',
  color: '#f8fafc',
  fontWeight: 800,
  fontSize: 12,
  cursor: 'pointer',
  touchAction: 'none',
};

const buildBtnStyle: React.CSSProperties = {
  minWidth: 74,
  padding: '7px 8px',
  borderRadius: 8,
  border: '1.5px solid #475569',
  color: '#f8fafc',
  cursor: 'pointer',
  textAlign: 'center',
  touchAction: 'none',
};

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
