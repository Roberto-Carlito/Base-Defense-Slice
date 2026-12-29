import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  CAMERA_DEFAULT_ZOOM,
  DASH_COOLDOWN,
  DEPLOYABLE_CONFIG,
  DIRECTOR_CAST_CONFIG,
  FIXED_DT,
  MUMEI_CONFIG,
  SWORD_TIERS,
  TOTAL_WAVES,
  type ClientCommand,
  type ClientWireMessage,
  type DeployableKind,
  type DirectorCastKind,
  type HeroId,
  type MatchSnapshot,
  type MatchState,
  type PlayerRole,
  type ServerWireMessage,
} from '../shared/contracts.js';
import {
  addDefender,
  cloneMatchSnapshot,
  createMatch,
  enqueueCommand,
  setDirectorMode,
  stepMatch,
  validateBuildPlacement,
} from '../sim/engine.js';
import { InputController, type JoystickVisualState } from './input.js';
import { isCompactViewport } from './layout.js';
import { GameRenderer, type RenderOverlayState } from './renderer.js';

interface SavedSession {
  roomCode: string;
  reconnectToken: string;
  role: PlayerRole;
  heroId?: HeroId;
  name: string;
  adminKey?: string;
}

interface HudDigest {
  phase: MatchSnapshot['phase'];
  wave: number;
  winner: MatchSnapshot['winner'];
  downed: boolean;
  deployableCount: number;
  dashOnCd: boolean;
  swingOnCd: boolean;
  ultCharge: number;
  ultWindup: boolean;
  block: number;
  intercept: boolean;
  flaw: boolean;
  cruelSunRoll: number;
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

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function App(): React.ReactElement {
  const existing = loadSession();

  // Lobby form state
  const [nameInput, setNameInput] = useState(existing?.name ?? 'Mumei');
  const [roomInput, setRoomInput] = useState(existing?.roomCode ?? '');
  const [roleInput, setRoleInput] = useState<PlayerRole>(existing?.role ?? 'DEFENDER');
  const [heroInput, setHeroInput] = useState<HeroId>(existing?.heroId ?? 'mumei');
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
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );

  // Direct DOM refs so joystick drags and button presses trigger ZERO React re-renders
  const joyPadRef = useRef<HTMLDivElement | null>(null);
  const joyKnobRef = useRef<HTMLDivElement | null>(null);
  const swingBtnRef = useRef<HTMLButtonElement | null>(null);
  const dashBtnRef = useRef<HTMLButtonElement | null>(null);
  const ultBtnRef = useRef<HTMLButtonElement | null>(null);
  const heroIdRef = useRef<HeroId>(existing?.heroId ?? 'mumei');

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
  const snapshotRef = useRef<MatchSnapshot | null>(null);
  const lastHudDigestRef = useRef<HudDigest | null>(null);
  const prevWaveRef = useRef<number | null>(null);
  const prevOwnedDeployablesRef = useRef(0);
  const lastBuildKeepOpenRef = useRef(false);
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

  const applyJoystickVisual = (joy: JoystickVisualState): void => {
    const pad = joyPadRef.current;
    const knob = joyKnobRef.current;
    if (pad) {
      pad.style.borderColor = joy.active ? 'rgba(56, 189, 248, 0.9)' : 'rgba(148, 163, 184, 0.38)';
      pad.style.background = joy.active ? 'rgba(15, 23, 42, 0.52)' : 'rgba(15, 23, 42, 0.28)';
    }
    if (knob) {
      knob.style.transform = `translate3d(${joy.offsetX}px, ${joy.offsetY}px, 0)`;
      knob.style.background = joy.active ? 'rgba(56, 189, 248, 0.9)' : 'rgba(56, 189, 248, 0.45)';
    }
  };

  const setButtonPressed = (el: HTMLButtonElement | null, pressed: boolean): void => {
    if (!el) return;
    el.style.transform = pressed ? 'scale(0.93)' : 'scale(1)';
    el.style.filter = pressed ? 'brightness(1.22)' : 'none';
  };

  const clearBuildMode = (): void => {
    overlayRef.current.selectedBuild = null;
    overlayRef.current.pointerActive = false;
    setSelectedBuild((prev) => (prev === null ? prev : null));
  };

  const stopLocalLoop = (): void => {
    if (localLoopRef.current !== null) {
      window.clearInterval(localLoopRef.current);
      localLoopRef.current = null;
    }
    localMatchRef.current = null;
  };

  const computeDigest = (snap: MatchSnapshot): HudDigest => {
    const localId = overlayRef.current.localEntityId;
    const localDef = localId ? snap.defenders.find((d) => d.id === localId) : undefined;
    let cruelSunRoll = 0;
    for (let i = snap.events.length - 1; i >= 0; i--) {
      const ev = snap.events[i];
      if (ev.kind === 'CRUEL_SUN_RESULT' && (!localId || ev.actorId === localId)) {
        cruelSunRoll = ev.roll;
        break;
      }
    }
    return {
      phase: snap.phase,
      wave: snap.wave,
      winner: snap.winner,
      downed: Boolean(localDef?.downed),
      deployableCount: snap.deployables.length,
      dashOnCd: Boolean(localDef && localDef.dashCooldown > 0),
      swingOnCd: Boolean(localDef && localDef.attackCooldown > 0),
      ultCharge: localDef?.ultCharge ?? 0,
      ultWindup: Boolean(localDef && localDef.ultWindupTimer > 0),
      block: Math.ceil(localDef?.block ?? 0),
      intercept: Boolean(localDef && localDef.interceptTimer > 0),
      flaw: Boolean(localDef && localDef.flawStumbleTimer > 0),
      cruelSunRoll,
    };
  };

  const handleIncomingSnapshot = (snap: MatchSnapshot, forceHud: boolean): void => {
    snapshotRef.current = snap;
    rendererRef.current?.pushSnapshot(snap);

    // Multiplayer backstop: auto-exit placement if our owned deployable count increased
    const localId = overlayRef.current.localEntityId;
    if (localId && overlayRef.current.localRole === 'DEFENDER') {
      let owned = 0;
      for (let i = 0; i < snap.deployables.length; i++) {
        if (snap.deployables[i].ownerId === localId) owned++;
      }
      if (owned > prevOwnedDeployablesRef.current && overlayRef.current.selectedBuild && !lastBuildKeepOpenRef.current) {
        clearBuildMode();
      }
      prevOwnedDeployablesRef.current = owned;
    }

    const nextDigest = computeDigest(snap);
    const prevDigest = lastHudDigestRef.current;
    const importantChange =
      !prevDigest ||
      prevDigest.phase !== nextDigest.phase ||
      prevDigest.wave !== nextDigest.wave ||
      prevDigest.winner !== nextDigest.winner ||
      prevDigest.downed !== nextDigest.downed ||
      prevDigest.deployableCount !== nextDigest.deployableCount ||
      (prevDigest.dashOnCd && !nextDigest.dashOnCd) ||
      (prevDigest.swingOnCd && !nextDigest.swingOnCd) ||
      prevDigest.ultCharge !== nextDigest.ultCharge ||
      prevDigest.ultWindup !== nextDigest.ultWindup ||
      prevDigest.block !== nextDigest.block ||
      prevDigest.intercept !== nextDigest.intercept ||
      prevDigest.flaw !== nextDigest.flaw ||
      prevDigest.cruelSunRoll !== nextDigest.cruelSunRoll;

    // Throttle React HUD updates to ~10 Hz (every 2 simulation ticks) while keeping 20 Hz Canvas updates
    if (forceHud || importantChange || snap.tick % 2 === 0) {
      lastHudDigestRef.current = nextDigest;
      setSnapshot(snap);
    }
  };

  const pushLocalSnapshot = (match: MatchState, forceHud = false): void => {
    const snap = cloneMatchSnapshot(match);
    handleIncomingSnapshot(snap, forceHud);
  };

  const startOfflineMatch = (chosenRole: PlayerRole, playerName: string, chosenHero: HeroId = heroIdRef.current): void => {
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
    inputRef.current?.resetAllInputs();
    rendererRef.current?.resetTransientEffects();
    sessionRef.current = null;
    saveSession(null);

    const match = createMatch({
      roomCode: 'LOCAL',
      seed: Math.floor(Math.random() * 0x7fffffff) || 1,
      directorMode: 'AI',
    });

    const localId = chosenRole === 'DIRECTOR' ? 'dir_local' : 'def_local';
    if (chosenRole === 'DIRECTOR') {
      addDefender(match, 'def_bot', 'Dummy', 'knight');
      setDirectorMode(match, 'HUMAN', localId);
    } else {
      addDefender(match, localId, playerName || (chosenHero === 'mumei' ? 'Mumei' : 'Knight'), chosenHero);
    }

    heroIdRef.current = chosenHero;
    localMatchRef.current = match;
    overlayRef.current.localEntityId = localId;
    overlayRef.current.localRole = chosenRole;
    overlayRef.current.isLocalMode = true;
    lastHudDigestRef.current = null;
    prevOwnedDeployablesRef.current = 0;
    prevWaveRef.current = match.wave;

    setErrorMsg(null);
    setRoomCode('LOCAL');
    setEntityId(localId);
    setRole(chosenRole);
    setExitConfirmOpen(false);
    clearBuildMode();
    setInRoom(true);
    setConnStatus('CONNECTED');
    pushLocalSnapshot(match, true);

    // Step simulation at 20 Hz; renderer receives every tick while React HUD updates at ~10 Hz
    localLoopRef.current = window.setInterval(() => {
      const m = localMatchRef.current;
      if (!m) return;
      stepMatch(m, FIXED_DT);
      pushLocalSnapshot(m, false);
    }, Math.round(FIXED_DT * 1000));
  };

  const sendWire = (msg: ClientWireMessage): void => {
    const localMatch = localMatchRef.current;
    if (localMatch) {
      if (msg.type === 'CMD') {
        enqueueCommand(localMatch, msg.command);
      } else if (msg.type === 'RESTART_MATCH') {
        const chosenHero = heroIdRef.current;
        const fallbackName = chosenHero === 'mumei' ? 'Mumei' : 'Knight';
        startOfflineMatch(overlayRef.current.localRole, nameInput.trim() || fallbackName, chosenHero);
      }
      return;
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (msg.type === 'RESTART_MATCH') {
        inputRef.current?.resetAllInputs();
        clearBuildMode();
        setExitConfirmOpen(false);
        rendererRef.current?.resetTransientEffects();
      }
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
    heroId?: HeroId;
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
        heroId: joinParams.heroId,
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
        const resolvedHero: HeroId = msg.heroId ?? joinParams.heroId ?? 'knight';
        heroIdRef.current = resolvedHero;
        const saved: SavedSession = {
          roomCode: msg.roomCode,
          reconnectToken: msg.reconnectToken,
          role: msg.role,
          heroId: resolvedHero,
          name: joinParams.name,
          adminKey: joinParams.adminKey,
        };
        sessionRef.current = saved;
        saveSession(saved);
        overlayRef.current.localEntityId = msg.entityId;
        overlayRef.current.localRole = msg.role;
        overlayRef.current.isLocalMode = false;
        lastHudDigestRef.current = null;
        prevWaveRef.current = msg.snapshot.wave;
        prevOwnedDeployablesRef.current = msg.snapshot.deployables.filter(
          (d) => d.ownerId === msg.entityId,
        ).length;

        setRoomCode(msg.roomCode);
        setEntityId(msg.entityId);
        setRole(msg.role);
        setExitConfirmOpen(false);
        clearBuildMode();
        setInRoom(true);
        setConnStatus('CONNECTED');
        handleIncomingSnapshot(msg.snapshot, true);
      } else if (msg.type === 'SNAPSHOT') {
        handleIncomingSnapshot(msg.snapshot, true);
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
          heroId: saved.heroId,
          adminKey: saved.adminKey,
          reconnectToken: saved.reconnectToken,
        });
      }, delay);
    };
  };

  // Track viewport width for responsive portrait mobile vs desktop layout
  useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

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
    if (snapshotRef.current) {
      renderer.pushSnapshot(snapshotRef.current);
    }
    renderer.start();

    const input = new InputController(canvasRef.current, renderer, {
      getRole: () => overlayRef.current.localRole,
      getSelectedBuild: () => overlayRef.current.selectedBuild,
      setSelectedBuild: (kind) => {
        overlayRef.current.selectedBuild = kind;
        if (!kind) overlayRef.current.pointerActive = false;
        setSelectedBuild(kind);
      },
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
      onUlt: () => {
        triggerUlt();
      },
      onBuild: (kind, tileX, tileY, keepPlacementOpen) => {
        const actorId = overlayRef.current.localEntityId;
        if (!actorId) return;
        lastBuildKeepOpenRef.current = keepPlacementOpen;

        const stateLike = (localMatchRef.current ?? snapshotRef.current) as MatchState | null;
        const def = stateLike?.defenders.find((d) => d.id === actorId);
        const check = stateLike && def ? validateBuildPlacement(stateLike, def, kind, tileX, tileY) : { ok: false };

        sendCmd({ type: 'BUILD', actorId, kind, tileX, tileY });

        // Auto-exit placement after placing 1 structure unless desktop Shift is held
        if (check.ok && !keepPlacementOpen) {
          clearBuildMode();
        }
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
      onJoystickChange: applyJoystickVisual,
    });
    inputRef.current = input;
    input.attach();

    return () => {
      input.resetAllInputs();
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
    const fallbackName = roleInput === 'DIRECTOR' ? 'Director' : heroInput === 'mumei' ? 'Mumei' : 'Knight';
    connectSocket({
      roomCode: roomInput.trim().toUpperCase() || undefined,
      name: nameInput.trim() || fallbackName,
      role: roleInput,
      heroId: roleInput === 'DEFENDER' ? heroInput : undefined,
      adminKey: roleInput === 'DIRECTOR' ? adminKeyInput.trim() : undefined,
    });
  };

  const handleLeaveRoom = (): void => {
    stopLocalLoop();
    inputRef.current?.resetAllInputs();
    clearBuildMode();
    setExitConfirmOpen(false);
    rendererRef.current?.resetTransientEffects();
    snapshotRef.current = null;
    lastHudDigestRef.current = null;
    prevWaveRef.current = null;
    prevOwnedDeployablesRef.current = 0;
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
    setConnStatus('DISCONNECTED');
  };

  const localDefender =
    snapshot && entityId && role === 'DEFENDER'
      ? snapshot.defenders.find((d) => d.id === entityId) ?? null
      : null;

  // Force-cancel sticky build placement on downed, match end, confirm modal open, or wave change
  useEffect(() => {
    if (!snapshot) return;
    const waveChanged = prevWaveRef.current !== null && prevWaveRef.current !== snapshot.wave;
    prevWaveRef.current = snapshot.wave;
    if (localDefender?.downed || snapshot.phase === 'ENDED' || exitConfirmOpen || waveChanged) {
      clearBuildMode();
    }
  }, [localDefender?.downed, snapshot?.phase, snapshot?.wave, exitConfirmOpen]);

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

  const triggerUlt = (): void => {
    const actorId = overlayRef.current.localEntityId;
    if (!actorId) return;
    sendCmd({ type: 'DEF_ULT', actorId });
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
              placeholder={heroInput === 'mumei' ? 'Mumei' : 'Knight'}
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

          {roleInput === 'DEFENDER' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8' }}>Hero</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  onClick={() => {
                    setHeroInput('mumei');
                    if (nameInput === 'Knight') setNameInput('Mumei');
                  }}
                  style={{
                    ...roleToggleStyle,
                    background: heroInput === 'mumei' ? '#15803d' : '#263144',
                    borderColor: heroInput === 'mumei' ? '#4ade80' : '#334155',
                    fontSize: 11,
                  }}
                >
                  MUMEI (Watermelon)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHeroInput('knight');
                    if (nameInput === 'Mumei') setNameInput('Knight');
                  }}
                  style={{
                    ...roleToggleStyle,
                    background: heroInput === 'knight' ? '#334155' : '#263144',
                    borderColor: heroInput === 'knight' ? '#cbd5e1' : '#334155',
                    fontSize: 11,
                  }}
                >
                  KNIGHT (Classic)
                </button>
              </div>
            </div>
          )}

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
              onClick={() =>
                startOfflineMatch(
                  roleInput,
                  nameInput.trim() || (heroInput === 'mumei' ? 'Mumei' : 'Knight'),
                  heroInput,
                )
              }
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
            <b>Desktop:</b> WASD move · Space dash · Q/E/R Cruel Sun · Click swing · 1/2/3 build
            <br />
            <b>Mobile:</b> Left joystick · Pinch zoom · Right Cruel Sun, Swing, Dash &amp; Build
          </div>
        </form>
      </div>
    );
  }

  const isCompact = isCompactViewport(viewportWidth);
  const isNarrowTop = viewportWidth < 920;
  const keepHpPct = snapshot ? Math.round((snapshot.keep.hp / Math.max(1, snapshot.keep.maxHp)) * 100) : 100;
  const dreadPct = snapshot ? Math.round((snapshot.director.dread / snapshot.director.maxDread) * 100) : 0;

  const isMumei = localDefender?.heroId === 'mumei';
  const swingMaxCd = localDefender
    ? isMumei
      ? localDefender.swingStep === 0
        ? MUMEI_CONFIG.solarCleave.cooldown
        : MUMEI_CONFIG.melonBash.cooldown
      : 1 / SWORD_TIERS[localDefender.swordTier].attacksPerSecond
    : 1 / 2.4;
  const swingCdFrac = localDefender ? clamp01(localDefender.attackCooldown / Math.max(0.05, swingMaxCd)) : 0;
  const dashMaxCd = isMumei ? MUMEI_CONFIG.dashCooldown : DASH_COOLDOWN;
  const dashCdFrac = localDefender ? clamp01(localDefender.dashCooldown / dashMaxCd) : 0;
  const dashOnCd = Boolean(localDefender && localDefender.dashCooldown > 0);
  const shortSwordName = localDefender
    ? SWORD_TIERS[localDefender.swordTier].name.replace(' Sword', '').replace('sword', '')
    : 'Short';
  const mumeiStepLabel = localDefender
    ? localDefender.swingStep === 2
      ? 'SOLAR 3/3'
      : `BASH ${localDefender.swingStep + 1}/3`
    : 'BASH 1/3';
  const ultMax = localDefender && localDefender.ultMaxCharge > 0 ? localDefender.ultMaxCharge : MUMEI_CONFIG.cruelSun.maxKills;
  const ultCharge = localDefender ? Math.min(ultMax, localDefender.ultCharge) : 0;
  const ultPct = Math.round((ultCharge / Math.max(1, ultMax)) * 100);
  const ultReady = Boolean(isMumei && localDefender && !localDefender.downed && ultCharge >= ultMax && localDefender.ultWindupTimer <= 0 && localDefender.flawStumbleTimer <= 0);
  const ultDisabled = Boolean(!localDefender || localDefender.downed || localDefender.ultWindupTimer > 0 || localDefender.flawStumbleTimer > 0 || ultCharge < ultMax);
  const latestCruelSunEvent = (() => {
    if (!snapshot) return null;
    for (let i = snapshot.events.length - 1; i >= 0; i--) {
      const ev = snapshot.events[i];
      if (ev.kind === 'CRUEL_SUN_RESULT' && (!entityId || ev.actorId === entityId)) {
        return ev;
      }
    }
    return null;
  })();

  const renderRoomPill = (
    <div style={{ ...hudPillStyle, pointerEvents: 'auto', padding: isNarrowTop ? '4px 8px' : '6px 10px', gap: isNarrowTop ? 5 : 8, fontSize: isNarrowTop ? 11 : 12 }}>
      <span style={{ fontWeight: 800, color: '#38bdf8' }}>ROOM {roomCode}</span>
      <span style={{ opacity: 0.4 }}>|</span>
      <span style={{ fontWeight: 700 }}>
        W{snapshot?.wave ?? 1}/{TOTAL_WAVES}
      </span>
      <span
        style={{
          padding: '2px 6px',
          borderRadius: 4,
          fontSize: 10,
          fontWeight: 800,
          background: snapshot?.phase === 'SIEGE' ? '#dc2626' : '#0284c7',
        }}
      >
        {snapshot?.phase ?? 'PREP'}
      </span>
      <span style={{ fontFamily: 'monospace', fontSize: isNarrowTop ? 12 : 14, fontWeight: 800 }}>
        {formatTimer(snapshot?.phaseTimer ?? 0)}
      </span>
      {connStatus !== 'CONNECTED' && (
        <span style={{ color: '#fbbf24', fontSize: 10, fontWeight: 700 }}>{connStatus}...</span>
      )}
    </div>
  );

  const renderZoomExitPill = (
    <div style={{ ...hudPillStyle, pointerEvents: 'auto', padding: isNarrowTop ? '4px 8px' : '6px 10px', gap: 6 }}>
      <span style={{ fontSize: 11, color: '#94a3b8', fontFamily: 'monospace' }}>{zoom.toFixed(2)}x</span>
      <button
        type="button"
        onClick={() => setExitConfirmOpen(true)}
        style={{
          background: '#334155',
          color: '#f8fafc',
          border: '1px solid #475569',
          borderRadius: 5,
          padding: '3px 8px',
          fontSize: 10.5,
          fontWeight: 800,
          cursor: 'pointer',
        }}
      >
        EXIT
      </button>
    </div>
  );

  const renderKeepBar = (
    <div style={{ ...hudPillStyle, flex: isNarrowTop ? 1 : undefined, minWidth: 0, padding: isNarrowTop ? '4px 8px' : '6px 10px', gap: 6 }}>
      <span style={{ fontSize: 10, fontWeight: 800, color: '#93c5fd', flexShrink: 0 }}>KEEP</span>
      <div style={{ ...barTrackStyle, flex: isNarrowTop ? 1 : undefined, width: isNarrowTop ? undefined : 82 }}>
        <div
          style={{
            width: `${keepHpPct}%`,
            height: '100%',
            background: keepHpPct <= 30 ? '#ef4444' : '#38bdf8',
          }}
        />
      </div>
      <span style={{ fontFamily: 'monospace', fontSize: 10, flexShrink: 0 }}>
        {Math.ceil(snapshot?.keep.hp ?? 0)}/{snapshot?.keep.maxHp ?? 1000}
      </span>
    </div>
  );

  const renderDreadBar = (
    <div style={{ ...hudPillStyle, flex: isNarrowTop ? 1 : undefined, minWidth: 0, padding: isNarrowTop ? '4px 8px' : '6px 10px', gap: 6 }}>
      <span style={{ fontSize: 10, fontWeight: 800, color: '#d8b4fe', flexShrink: 0 }}>
        DREAD ({snapshot?.director.mode ?? 'AI'})
      </span>
      <div style={{ ...barTrackStyle, flex: isNarrowTop ? 1 : undefined, width: isNarrowTop ? undefined : 82 }}>
        <div style={{ width: `${dreadPct}%`, height: '100%', background: '#a855f7' }} />
      </div>
      <span style={{ fontFamily: 'monospace', fontSize: 10, flexShrink: 0 }}>
        {Math.floor(snapshot?.director.dread ?? 0)}/{snapshot?.director.maxDread ?? 400}
      </span>
    </div>
  );

  const renderPlacementBanner = selectedBuild ? (
    <div
      data-hud-zone="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
        background: 'rgba(15, 23, 42, 0.94)',
        border: '1px solid #38bdf8',
        padding: '5px 8px 5px 10px',
        borderRadius: 8,
        fontSize: 11,
        fontWeight: 700,
        whiteSpace: 'nowrap',
      }}
    >
      <span>Tap map to place {selectedBuild}</span>
      <button
        type="button"
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
          clearBuildMode();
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
  ) : null;

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', touchAction: 'none' }}>
      <canvas ref={canvasRef} style={{ display: 'block', width: '100%', height: '100%', touchAction: 'none' }} />

      {/* TOP HUD BAR (1-row on >=920px desktop, clean 2-row header on narrow/portrait mobile) */}
      <div
        data-hud-zone="true"
        style={{
          position: 'absolute',
          top: 8,
          left: 8,
          right: 8,
          display: 'flex',
          flexDirection: isNarrowTop ? 'column' : 'row',
          alignItems: isNarrowTop ? 'stretch' : 'center',
          justifyContent: 'space-between',
          gap: 6,
          pointerEvents: 'none',
        }}
      >
        {isNarrowTop ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              {renderRoomPill}
              {renderZoomExitPill}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {renderKeepBar}
              {renderDreadBar}
            </div>
          </>
        ) : (
          <>
            {renderRoomPill}
            <div style={{ display: 'flex', gap: 8 }}>
              {renderKeepBar}
              {renderDreadBar}
            </div>
            {renderZoomExitPill}
          </>
        )}
      </div>

      {/* DOWNED STATUS BANNER (positioned cleanly below header) */}
      {localDefender?.downed && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            top: isNarrowTop ? 80 : 54,
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(220, 38, 38, 0.94)',
            border: '1px solid #fca5a5',
            padding: '5px 14px',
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

      {/* LIVE CRUEL SUN D20 CALLOUT PILL */}
      {latestCruelSunEvent && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            top: localDefender?.downed ? (isNarrowTop ? 114 : 88) : isNarrowTop ? 80 : 54,
            left: '50%',
            transform: 'translateX(-50%)',
            background: latestCruelSunEvent.success
              ? 'rgba(180, 83, 9, 0.95)'
              : latestCruelSunEvent.bracket === 'nat1'
                ? 'rgba(127, 29, 29, 0.95)'
                : 'rgba(51, 65, 85, 0.95)',
            border: `1.5px solid ${
              latestCruelSunEvent.success
                ? '#fde047'
                : latestCruelSunEvent.bracket === 'nat1'
                  ? '#fca5a5'
                  : '#94a3b8'
            }`,
            color: '#f8fafc',
            padding: '4px 12px',
            borderRadius: 999,
            fontSize: 11.5,
            fontWeight: 900,
            letterSpacing: 0.4,
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          CRUEL SUN · D20: {latestCruelSunEvent.roll} [{latestCruelSunEvent.bracket.toUpperCase()}]
        </div>
      )}

      {/* COMPACT MOBILE PLACEMENT BANNER (centered safely above controls band) */}
      {isCompact && role === 'DEFENDER' && localDefender && renderPlacementBanner && (
        <div
          style={{
            position: 'absolute',
            bottom: 194,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 5,
          }}
        >
          {renderPlacementBanner}
        </div>
      )}

      {/* ANCHORED BOTTOM-LEFT VIRTUAL JOYSTICK (direct DOM ref updates = zero React re-renders) */}
      {role === 'DEFENDER' && localDefender && (
        <div
          ref={joyPadRef}
          data-hud-zone="true"
          data-control-dock="true"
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
          onLostPointerCapture={(e) => {
            inputRef.current?.lostJoystickCapture(e.pointerId);
          }}
          style={{
            position: 'absolute',
            bottom: isCompact ? 48 : 94,
            left: isCompact ? 8 : 16,
            width: isCompact ? 112 : 120,
            height: isCompact ? 112 : 120,
            borderRadius: '50%',
            border: '2px solid rgba(148, 163, 184, 0.38)',
            background: 'rgba(15, 23, 42, 0.28)',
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
            ref={joyKnobRef}
            style={{
              position: 'absolute',
              width: isCompact ? 44 : 48,
              height: isCompact ? 44 : 48,
              borderRadius: '50%',
              transform: 'translate3d(0px, 0px, 0)',
              background: 'rgba(56, 189, 248, 0.45)',
              border: '2px solid #e0f2fe',
              pointerEvents: 'none',
              willChange: 'transform',
            }}
          />
        </div>
      )}

      {/* DEFENDER STATUS HUD (full-width single bar on compact portrait, bottom-left pills on desktop) */}
      {localDefender && isCompact && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            bottom: 8,
            left: 8,
            right: 8,
            height: 34,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: isMumei ? 4 : 6,
            padding: isMumei ? '0 6px' : '0 8px',
            borderRadius: 8,
            background: 'rgba(15, 23, 42, 0.9)',
            border: '1px solid rgba(148, 163, 184, 0.28)',
            fontSize: isMumei ? 9.5 : 10,
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, flexShrink: 0 }}>
            <span style={{ fontWeight: 800, color: '#86efac' }}>HP</span>
            <div style={{ ...barTrackStyle, width: isMumei ? 32 : 42, height: 8 }}>
              <div
                style={{
                  width: `${Math.round((localDefender.hp / localDefender.maxHp) * 100)}%`,
                  height: '100%',
                  background: localDefender.hp <= 30 ? '#ef4444' : localDefender.hp <= 50 ? '#f59e0b' : '#22c55e',
                }}
              />
            </div>
            <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>
              {Math.ceil(localDefender.hp)}/{localDefender.maxHp}
            </span>
          </div>
          {isMumei ? (
            <>
              <span style={{ color: '#fbbf24', fontWeight: 800, flexShrink: 0 }}>SC {localDefender.scrap}</span>
              <span
                style={{
                  padding: '2px 5px',
                  borderRadius: 4,
                  fontSize: 9,
                  fontWeight: 800,
                  background: localDefender.swingStep === 2 ? '#c2410c' : '#15803d',
                  color: '#f8fafc',
                  flexShrink: 0,
                }}
              >
                {mumeiStepLabel}
              </span>
              {localDefender.block > 0 && (
                <span
                  style={{
                    padding: '2px 5px',
                    borderRadius: 4,
                    fontSize: 9,
                    fontWeight: 800,
                    background: '#0f766e',
                    color: '#ccfbf1',
                    flexShrink: 0,
                  }}
                >
                  BLK {Math.ceil(localDefender.block)}
                </span>
              )}
              {localDefender.interceptTimer > 0 && (
                <span
                  style={{
                    padding: '2px 4px',
                    borderRadius: 4,
                    fontSize: 9,
                    fontWeight: 800,
                    background: '#0369a1',
                    color: '#e0f2fe',
                    flexShrink: 0,
                  }}
                >
                  INT
                </span>
              )}
              {localDefender.flawStumbleTimer > 0 && (
                <span
                  style={{
                    padding: '2px 4px',
                    borderRadius: 4,
                    fontSize: 9,
                    fontWeight: 800,
                    background: '#7e22ce',
                    color: '#f3e8ff',
                    flexShrink: 0,
                  }}
                >
                  FLAW
                </span>
              )}
            </>
          ) : (
            <>
              <span style={{ opacity: 0.35 }}>|</span>
              <span style={{ color: '#fbbf24', fontWeight: 800 }}>SCRAP {localDefender.scrap}</span>
              <span style={{ opacity: 0.35 }}>|</span>
              <span style={{ color: '#f8fafc', fontWeight: 800 }}>COMBO {localDefender.combo}</span>
              <span
                style={{
                  padding: '2px 5px',
                  borderRadius: 4,
                  fontSize: 9.5,
                  fontWeight: 800,
                  background:
                    localDefender.swordTier === 3
                      ? '#ea580c'
                      : localDefender.swordTier === 2
                        ? '#ca8a04'
                        : '#475569',
                }}
              >
                T{localDefender.swordTier} {shortSwordName}
              </span>
            </>
          )}
        </div>
      )}

      {localDefender && !isCompact && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            bottom: 14,
            left: 16,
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
                  background: localDefender.hp <= 30 ? '#ef4444' : localDefender.hp <= 50 ? '#f59e0b' : '#22c55e',
                }}
              />
            </div>
            <span style={{ fontFamily: 'monospace', fontSize: 12 }}>
              {Math.ceil(localDefender.hp)}/{localDefender.maxHp}
            </span>
            {isMumei && localDefender.block > 0 && (
              <span
                style={{
                  padding: '2px 6px',
                  borderRadius: 4,
                  fontSize: 10.5,
                  fontWeight: 800,
                  background: '#0f766e',
                  color: '#ccfbf1',
                }}
              >
                BLK {Math.ceil(localDefender.block)}
              </span>
            )}
          </div>

          <div style={hudPillStyle}>
            <span style={{ color: '#fbbf24', fontWeight: 800 }}>SCRAP {localDefender.scrap}</span>
            <span style={{ opacity: 0.35 }}>|</span>
            {isMumei ? (
              <>
                <span
                  style={{
                    padding: '2px 6px',
                    borderRadius: 4,
                    fontSize: 11,
                    fontWeight: 800,
                    background: localDefender.swingStep === 2 ? '#c2410c' : '#15803d',
                    color: '#f8fafc',
                  }}
                >
                  {mumeiStepLabel}
                </span>
                {localDefender.interceptTimer > 0 && (
                  <span
                    style={{
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontSize: 10.5,
                      fontWeight: 800,
                      background: '#0369a1',
                      color: '#e0f2fe',
                    }}
                  >
                    INT
                  </span>
                )}
                {localDefender.flawStumbleTimer > 0 && (
                  <span
                    style={{
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontSize: 10.5,
                      fontWeight: 800,
                      background: '#7e22ce',
                      color: '#f3e8ff',
                    }}
                  >
                    FLAW
                  </span>
                )}
              </>
            ) : (
              <>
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
              </>
            )}
          </div>
        </div>
      )}

      {/* BOTTOM-RIGHT: DEFENDER ACTION & BUILD DOCK */}
      {role === 'DEFENDER' && localDefender && (
        <div
          data-hud-zone="true"
          data-control-dock="true"
          style={{
            position: 'absolute',
            bottom: isCompact ? 48 : 14,
            right: isCompact ? 8 : 16,
            width: isCompact ? 212 : undefined,
            display: 'flex',
            flexDirection: 'column',
            alignItems: isCompact ? 'stretch' : 'flex-end',
            gap: isCompact ? 6 : 8,
            touchAction: 'none',
          }}
        >
          {!isCompact && renderPlacementBanner}

          {isMumei && (
            <button
              ref={ultBtnRef}
              type="button"
              disabled={ultDisabled}
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                setButtonPressed(ultBtnRef.current, true);
                if (!ultDisabled) {
                  triggerUlt();
                }
              }}
              onPointerUp={(e) => {
                e.stopPropagation();
                setButtonPressed(ultBtnRef.current, false);
              }}
              onPointerCancel={(e) => {
                e.stopPropagation();
                setButtonPressed(ultBtnRef.current, false);
              }}
              onLostPointerCapture={() => {
                setButtonPressed(ultBtnRef.current, false);
              }}
              style={{
                position: 'relative',
                overflow: 'hidden',
                height: 34,
                minWidth: isCompact ? 0 : 180,
                width: isCompact ? '100%' : undefined,
                padding: '0 10px',
                borderRadius: 999,
                border: `2px solid ${ultReady ? '#fbbf24' : '#475569'}`,
                background: ultReady ? '#92400e' : '#1e293b',
                color: ultReady ? '#fef9c3' : '#e2e8f0',
                fontWeight: 900,
                fontSize: isCompact ? 10.5 : 11.5,
                letterSpacing: 0.35,
                cursor: ultDisabled ? 'default' : 'pointer',
                opacity: localDefender.downed ? 0.5 : 1,
                touchAction: 'none',
                transition: 'transform 60ms ease',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  bottom: 0,
                  width: `${ultPct}%`,
                  background: ultReady ? 'rgba(251, 191, 36, 0.35)' : 'rgba(245, 158, 11, 0.25)',
                  pointerEvents: 'none',
                }}
              />
              <span style={{ position: 'relative', zIndex: 1 }}>
                {localDefender.ultWindupTimer > 0
                  ? 'CRUEL SUN...'
                  : ultReady
                    ? `CRUEL SUN READY ${ultCharge}/${ultMax}`
                    : `CRUEL SUN ${ultCharge}/${ultMax}`}
              </span>
            </button>
          )}

          <div style={{ display: 'flex', gap: isCompact ? 6 : 8 }}>
            <button
              ref={swingBtnRef}
              type="button"
              disabled={localDefender.downed}
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                setButtonPressed(swingBtnRef.current, true);
                if (!localDefender.downed) {
                  triggerManualSwing();
                }
              }}
              onPointerUp={(e) => {
                e.stopPropagation();
                setButtonPressed(swingBtnRef.current, false);
              }}
              onPointerCancel={(e) => {
                e.stopPropagation();
                setButtonPressed(swingBtnRef.current, false);
              }}
              onLostPointerCapture={() => {
                setButtonPressed(swingBtnRef.current, false);
              }}
              style={{
                ...actionBtnStyle,
                flex: isCompact ? 1 : undefined,
                minWidth: isCompact ? 0 : 84,
                background: '#334155',
                borderColor: swingCdFrac > 0 ? '#64748b' : '#cbd5e1',
                opacity: localDefender.downed ? 0.5 : 1,
              }}
            >
              {/* Bottom-to-top cooldown sweep */}
              {swingCdFrac > 0 && (
                <div
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: `${Math.round(swingCdFrac * 100)}%`,
                    background: 'rgba(248, 250, 252, 0.24)',
                    pointerEvents: 'none',
                  }}
                />
              )}
              <span style={{ position: 'relative', zIndex: 1 }}>
                {swingCdFrac > 0 ? `SWING ${localDefender.attackCooldown.toFixed(1)}` : 'SWING'}
              </span>
            </button>

            <button
              ref={dashBtnRef}
              type="button"
              disabled={localDefender.downed}
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                setButtonPressed(dashBtnRef.current, true);
                if (!localDefender.downed) {
                  // Always send DEF_DASH even near end of cooldown so 140ms buffer fires cleanly
                  triggerDash();
                }
              }}
              onPointerUp={(e) => {
                e.stopPropagation();
                setButtonPressed(dashBtnRef.current, false);
              }}
              onPointerCancel={(e) => {
                e.stopPropagation();
                setButtonPressed(dashBtnRef.current, false);
              }}
              onLostPointerCapture={() => {
                setButtonPressed(dashBtnRef.current, false);
              }}
              style={{
                ...actionBtnStyle,
                flex: isCompact ? 1 : undefined,
                minWidth: isCompact ? 0 : 88,
                background: dashOnCd ? '#1e293b' : '#0284c7',
                borderColor: dashOnCd ? '#0ea5e9' : '#7dd3fc',
                opacity: localDefender.downed ? 0.5 : dashOnCd ? 0.85 : 1,
              }}
            >
              {/* Bottom-to-top cooldown sweep */}
              {dashCdFrac > 0 && (
                <div
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: `${Math.round(dashCdFrac * 100)}%`,
                    background: 'rgba(56, 189, 248, 0.28)',
                    pointerEvents: 'none',
                  }}
                />
              )}
              <span style={{ position: 'relative', zIndex: 1 }}>
                {dashOnCd ? `DASH ${localDefender.dashCooldown.toFixed(1)}s` : 'DASH'}
              </span>
            </button>
          </div>

          <div style={{ display: 'flex', gap: isCompact ? 4 : 6 }}>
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
                    if (active) {
                      clearBuildMode();
                    } else {
                      overlayRef.current.selectedBuild = kind;
                      setSelectedBuild(kind);
                    }
                  }}
                  style={{
                    ...buildBtnStyle,
                    flex: isCompact ? 1 : undefined,
                    minWidth: isCompact ? 0 : 76,
                    padding: isCompact ? '6px 2px' : '7px 8px',
                    background: active ? '#0f766e' : '#1e293b',
                    borderColor: active ? '#2dd4bf' : canAfford ? '#475569' : '#7f1d1d',
                    opacity: canAfford ? 1 : 0.55,
                  }}
                >
                  <div style={{ fontSize: 9, opacity: 0.7 }}>[{idx + 1}]</div>
                  <div style={{ fontWeight: 800, fontSize: isCompact ? 9 : 11, letterSpacing: isCompact ? -0.2 : 0 }}>
                    {kind}
                  </div>
                  <div style={{ fontSize: isCompact ? 9 : 10, color: '#fbbf24' }}>{cost} Scrap</div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* DIRECTOR DOCK */}
      {role === 'DIRECTOR' && snapshot && (
        <div
          data-hud-zone="true"
          data-control-dock="true"
          style={{
            position: 'absolute',
            bottom: isCompact ? 8 : 14,
            left: isCompact ? 8 : undefined,
            right: isCompact ? 8 : 16,
            display: 'flex',
            flexDirection: 'column',
            alignItems: isCompact ? 'stretch' : 'flex-end',
            gap: 6,
            touchAction: 'none',
          }}
        >
          <div
            style={{
              background: 'rgba(15, 23, 42, 0.9)',
              border: '1px solid #a855f7',
              padding: '4px 10px',
              borderRadius: 6,
              fontSize: 10.5,
              fontWeight: 700,
              textAlign: isCompact ? 'center' : 'left',
            }}
          >
            {snapshot.phase === 'SIEGE'
              ? 'Tap outside dashed Keep ring to cast · WASD pans'
              : 'Director locked during PREP'}
          </div>
          <div style={{ display: 'flex', gap: isCompact ? 4 : 6 }}>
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
                    flex: isCompact ? 1 : undefined,
                    minWidth: isCompact ? 0 : 76,
                    padding: isCompact ? '6px 2px' : '7px 8px',
                    background: active ? '#7e22ce' : '#1e293b',
                    borderColor: active ? '#d8b4fe' : '#475569',
                    opacity: canAfford ? 1 : 0.55,
                  }}
                >
                  <div style={{ fontSize: 9, opacity: 0.7 }}>[{idx + 1}]</div>
                  <div style={{ fontWeight: 800, fontSize: isCompact ? 9 : 11 }}>{cast}</div>
                  <div style={{ fontSize: isCompact ? 9 : 10, color: '#d8b4fe' }}>
                    {onCd ? `${snapshot.director.frenzyCooldown.toFixed(1)}s` : `${cost} Dread`}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* EXIT CONFIRMATION MODAL */}
      {exitConfirmOpen && snapshot?.phase !== 'ENDED' && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            zIndex: 20,
          }}
        >
          <div
            style={{
              background: '#1e293b',
              border: '1px solid #475569',
              borderRadius: 12,
              padding: 22,
              maxWidth: 320,
              width: '100%',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            <div style={{ fontSize: 18, fontWeight: 800 }}>Leave Match?</div>
            <div style={{ fontSize: 12, color: '#94a3b8' }}>
              Your current wave progress in ROOM {roomCode} will be lost.
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
              <button
                type="button"
                onClick={() => setExitConfirmOpen(false)}
                style={{
                  flex: 1,
                  padding: '10px 14px',
                  borderRadius: 8,
                  border: '1px solid #475569',
                  background: '#334155',
                  color: '#f8fafc',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                CANCEL
              </button>
              <button
                type="button"
                onClick={handleLeaveRoom}
                style={{
                  flex: 1,
                  padding: '10px 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: '#ef4444',
                  color: '#ffffff',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                LEAVE
              </button>
            </div>
          </div>
        </div>
      )}

      {/* END OF MATCH OVERLAY */}
      {snapshot?.phase === 'ENDED' && (
        <div
          data-hud-zone="true"
          style={{
            position: 'absolute',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.78)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            zIndex: 25,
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
  background: 'rgba(15, 23, 42, 0.88)',
  border: '1px solid rgba(148, 163, 184, 0.28)',
  fontSize: 12,
  whiteSpace: 'nowrap',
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
  position: 'relative',
  overflow: 'hidden',
  minWidth: 84,
  height: 44,
  padding: '0 10px',
  borderRadius: 10,
  border: '2px solid #38bdf8',
  color: '#f8fafc',
  fontWeight: 800,
  fontSize: 12,
  cursor: 'pointer',
  touchAction: 'none',
  transition: 'transform 60ms ease',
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
  whiteSpace: 'nowrap',
};

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
