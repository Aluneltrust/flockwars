// ============================================================================
// USE MULTIPLAYER HOOK — Bond + Hit Ledger protocol
// ============================================================================

import { useState, useRef, useCallback, useEffect } from 'react';
import { io, Socket } from 'socket.io-client';
import { BACKEND_URL } from '../constants/gameConstants';
import { soundManager } from '../services/SoundManager';
import { setSessionToken } from '../services/BSVWalletService';

export type GamePhase =
  | 'connect'
  | 'lobby'
  | 'matchmaking'
  | 'funding'      // both players must deposit bond
  | 'placement'    // place sheep
  | 'playing'
  | 'gameover';
export type PlayerRole = 'player1' | 'player2';
export type TurnState = 'player' | 'opponent';

export interface HitLogEntry {
  shooter: PlayerRole;
  row: number;
  col: number;
  result: 'hit' | 'miss';
  satsCharged: number;
  ts: number;
}

export interface GameState {
  gamePhase: GamePhase;
  gameId: string;
  opponentName: string;
  opponentAddress: string;
  myRole: PlayerRole;
  currentTurn: TurnState;
  opponentReady: boolean;
  winner: 'player' | 'opponent' | null;
  myMisses: number;
  opponentMisses: number;
  myHitsReceived: number;
  opponentHitsReceived: number;
  escrowAddress: string;
  hitSats: number;
  bondSats: number;
  hitLog: HitLogEntry[];
  turnSecondsLeft: number | null;
  myFunded: boolean;
  opponentFunded: boolean;
  fundingTimeoutMs: number;
  bsvPrice: number;
}

export interface MultiplayerCallbacks {
  onMatchFound: (data: {
    gameId: string;
    opponent: { username: string; address: string };
    role: PlayerRole;
    escrowAddress: string;
    hitSats: number;
    bondSats: number;
    bsvPrice: number;
    fundingTimeoutMs: number;
    tier: { name: string; hitCents: number };
  }) => void;
  onFundingProgress: (data: { p1Funded: boolean; p2Funded: boolean; self: boolean }) => void;
  onFundingComplete: (data: { currentTurn: PlayerRole; hitSats: number; bondSats: number }) => void;
  onFundingCancelled: (data: { reason: string; p1Funded: boolean; p2Funded: boolean }) => void;
  onOpponentReady: () => void;
  onGameStart: (data: { currentTurn: PlayerRole; hitSats: number; bondSats: number }) => void;
  onShotResult: (data: {
    position: { row: number; col: number };
    result: 'hit' | 'miss';
    satsCharged: number;
    opponentSheepRemaining: number;
    opponentHitsReceived: number;
    logEntry: HitLogEntry;
  }) => void;
  onOpponentShot: (data: {
    position: { row: number; col: number };
    result: 'hit' | 'miss';
    satsCharged: number;
    sheepRemaining: number;
    hitsReceived: number;
    logEntry: HitLogEntry;
  }) => void;
  onTurnChange: (data: {
    currentTurn: PlayerRole;
    p1HitsReceived: number;
    p2HitsReceived: number;
  }) => void;
  onTurnCountdown: (data: { secondsLeft: number; currentTurn: PlayerRole }) => void;
  onGameOver: (data: {
    winner: PlayerRole;
    reason: string;
    forfeited: boolean;
    settleTxid: string;
    bondSats: number;
    hitSats: number;
    p1HitsReceived: number;
    p2HitsReceived: number;
    yourPayout: number;
    breakdown?: { p1Payout: number; p2Payout: number; platformCut: number; fee: number; available: number };
    hitLog: HitLogEntry[];
    message: string;
  }) => void;
  onOpponentDisconnected: (data: { gameOver: boolean; message: string }) => void;
  onError: (data: { message: string }) => void;
  onFundingError: (data: { error: string }) => void;
  onReconnected?: (gameState: any) => void;
}

// ============================================================================
// SESSION STORAGE HELPERS
// ============================================================================

const ACTIVE_GAME_KEY = 'flockwars_active_game';

interface ActiveGameInfo {
  gameId: string;
  address: string;
  role: PlayerRole;
  opponentName: string;
  opponentAddress: string;
  escrowAddress: string;
  hitSats: number;
  bondSats: number;
  stakeTier: number;
  savedAt: number;
  rejoinToken: string; // server-issued secret; address alone is public
}

function saveActiveGame(info: ActiveGameInfo): void {
  try { localStorage.setItem(ACTIVE_GAME_KEY, JSON.stringify(info)); } catch { /* noop */ }
}

function loadActiveGame(): ActiveGameInfo | null {
  try {
    const raw = localStorage.getItem(ACTIVE_GAME_KEY);
    if (!raw) return null;
    const info: ActiveGameInfo = JSON.parse(raw);
    if (Date.now() - info.savedAt > 30 * 60 * 1000) {
      clearActiveGame();
      return null;
    }
    return info;
  } catch { return null; }
}

function clearActiveGame(): void {
  try { localStorage.removeItem(ACTIVE_GAME_KEY); } catch { /* noop */ }
}

// ============================================================================
// HOOK
// ============================================================================

export const useMultiplayer = (callbacks: MultiplayerCallbacks) => {
  const socketRef = useRef<Socket | null>(null);
  const myRoleRef = useRef<PlayerRole>('player1');
  const addressRef = useRef<string>('');
  // Socket handlers are registered once; read callbacks through a ref so they
  // always see the latest closure instead of the one from the first render.
  const callbacksRef = useRef<MultiplayerCallbacks>(callbacks);
  useEffect(() => { callbacksRef.current = callbacks; });

  const [isConnected, setIsConnected] = useState(false);
  const [gamePhase, setGamePhase] = useState<GamePhase>('connect');
  const [gameId, setGameId] = useState('');
  const [opponentName, setOpponentName] = useState('');
  const [opponentAddress, setOpponentAddress] = useState('');
  const [myRole, setMyRole] = useState<PlayerRole>('player1');
  const [currentTurn, setCurrentTurn] = useState<TurnState>('player');
  const [opponentReady, setOpponentReady] = useState(false);
  const [winner, setWinner] = useState<'player' | 'opponent' | null>(null);
  const [myMisses, setMyMisses] = useState(0);
  const [opponentMisses, setOpponentMisses] = useState(0);
  const [myHitsReceived, setMyHitsReceived] = useState(0);
  const [opponentHitsReceived, setOpponentHitsReceived] = useState(0);
  const [message, setMessage] = useState('');

  const [escrowAddress, setEscrowAddress] = useState('');
  const [hitSats, setHitSats] = useState(0);
  const [bondSats, setBondSats] = useState(0);
  const [bsvPrice, setBsvPrice] = useState(0);
  const [fundingTimeoutMs, setFundingTimeoutMs] = useState(180_000);

  const [myFunded, setMyFunded] = useState(false);
  const [opponentFunded, setOpponentFunded] = useState(false);

  const [hitLog, setHitLog] = useState<HitLogEntry[]>([]);
  const [turnSecondsLeft, setTurnSecondsLeft] = useState<number | null>(null);
  const [isReconnecting, setIsReconnecting] = useState(false);

  // ========================================================================
  // RECONNECT
  // ========================================================================
  const attemptReconnect = useCallback((socket: Socket) => {
    const saved = loadActiveGame();
    if (!saved) return;
    const addr = addressRef.current || saved.address;
    if (!addr || !saved.gameId) return;
    console.log(`🔄 Attempting reconnect to game ${saved.gameId.slice(0, 8)}...`);
    setIsReconnecting(true);
    setMessage('Reconnecting to game...');
    socket.emit('reconnect_game', { gameId: saved.gameId, address: addr, rejoinToken: saved.rejoinToken || '' });
  }, []);

  const connect = useCallback(() => {
    if (socketRef.current) {
      // Never open a second socket for this tab. If socket.io gave up auto-reconnecting, retry it.
      if (!socketRef.current.connected && !socketRef.current.active) socketRef.current.connect();
      return;
    }

    const socket = io(BACKEND_URL, {
      transports: ['websocket', 'polling'],
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: Infinity, // keep trying through a deploy restart (~1 min)
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });

    socket.on('connect', () => {
      console.log('🔌 Connected to server');
      setIsConnected(true);
      const saved = loadActiveGame();
      if (saved && addressRef.current) attemptReconnect(socket);
    });

    socket.on('session_token', ({ token }: { token: string }) => setSessionToken(token));

    socket.on('disconnect', (reason) => {
      console.log(`🔌 Disconnected: ${reason}`);
      setIsConnected(false);
      if (reason === 'io server disconnect') socket.connect();
    });

    // ====================================================================
    // MATCHMAKING
    // ====================================================================
    socket.on('matchmaking_started', ({ tier }) => {
      setMessage(`Searching for ${tier} opponent...`);
      setGamePhase('matchmaking');
    });

    socket.on('matchmaking_cancelled', () => {
      setMessage('');
      setGamePhase('lobby');
    });

    // ====================================================================
    // MATCH FOUND → transition to FUNDING phase
    // ====================================================================
    socket.on('match_found', (data) => {
      const { gameId: gid, opponent, role, escrowAddress: escrow, hitSats: hs, bondSats: bs, bsvPrice: px, fundingTimeoutMs: fto, rejoinToken: rt } = data;
      setGameId(gid);
      setOpponentName(opponent.username);
      setOpponentAddress(opponent.address);
      setMyRole(role);
      myRoleRef.current = role;
      setEscrowAddress(escrow);
      setHitSats(hs);
      setBondSats(bs);
      setBsvPrice(px);
      setFundingTimeoutMs(fto);
      setMyFunded(false);
      setOpponentFunded(false);
      setHitLog([]);
      setMyHitsReceived(0);
      setOpponentHitsReceived(0);
      setMyMisses(0);
      setOpponentMisses(0);
      setWinner(null);
      setGamePhase('funding');
      setMessage(`Matched with ${opponent.username}. Deposit your bond to start.`);

      saveActiveGame({
        gameId: gid,
        address: addressRef.current,
        role,
        opponentName: opponent.username,
        opponentAddress: opponent.address,
        escrowAddress: escrow,
        hitSats: hs,
        bondSats: bs,
        stakeTier: 0,
        savedAt: Date.now(),
        rejoinToken: rt || '',
      });

      callbacksRef.current.onMatchFound(data);
    });

    // ====================================================================
    // FUNDING
    // ====================================================================
    socket.on('funding_progress', (data: { p1Funded: boolean; p2Funded: boolean; self: boolean }) => {
      setMyFunded(myRoleRef.current === 'player1' ? data.p1Funded : data.p2Funded);
      setOpponentFunded(myRoleRef.current === 'player1' ? data.p2Funded : data.p1Funded);
      callbacksRef.current.onFundingProgress(data);
    });

    socket.on('funding_complete', (data) => {
      setGamePhase('placement');
      setMessage('Both players funded — place your sheep!');
      callbacksRef.current.onFundingComplete(data);
    });

    socket.on('funding_cancelled', (data) => {
      setMessage(data.reason || 'Funding cancelled');
      clearActiveGame();
      // Quiet return to the lobby for both players — a cancelled match has no result
      setGamePhase('lobby');
      setGameId('');
      setOpponentName('');
      setOpponentAddress('');
      setWinner(null);
      setMyFunded(false);
      setOpponentFunded(false);
      setEscrowAddress('');
      setHitSats(0);
      setBondSats(0);
      callbacksRef.current.onFundingCancelled(data);
    });

    socket.on('funding_error', (data) => {
      setMessage(`Bond deposit failed: ${data.error}`);
      callbacksRef.current.onFundingError(data);
    });

    // ====================================================================
    // PLACEMENT
    // ====================================================================
    socket.on('opponent_ready', () => {
      setOpponentReady(true);
      setMessage('Opponent is ready! Waiting for you...');
      callbacksRef.current.onOpponentReady();
    });

    socket.on('game_start', (data) => {
      const { currentTurn: turn } = data;
      setGamePhase('playing');
      const isMyTurn = turn === myRoleRef.current;
      setCurrentTurn(isMyTurn ? 'player' : 'opponent');
      setMessage(isMyTurn ? 'Your turn! Fire at will!' : "Opponent's turn...");
      setTurnSecondsLeft(null);
      soundManager.speakRandom('startGame');
      callbacksRef.current.onGameStart(data);
    });

    // ====================================================================
    // SHOT FLOW (zero-tx — resolves immediately)
    // ====================================================================
    socket.on('shot_result', (data) => {
      if (data.result === 'miss') setMyMisses(p => p + 1);
      setOpponentHitsReceived(data.opponentHitsReceived);
      if (data.logEntry) setHitLog(prev => [...prev, data.logEntry]);
      callbacksRef.current.onShotResult(data);
    });

    socket.on('opponent_shot', (data) => {
      if (data.result === 'miss') setOpponentMisses(p => p + 1);
      setMyHitsReceived(data.hitsReceived);
      if (data.logEntry) setHitLog(prev => [...prev, data.logEntry]);
      callbacksRef.current.onOpponentShot(data);
    });

    // ====================================================================
    // TURN CHANGE & COUNTDOWN
    // ====================================================================
    socket.on('turn_change', (data) => {
      const { currentTurn: turn } = data;
      const isMyTurn = turn === myRoleRef.current;
      setCurrentTurn(isMyTurn ? 'player' : 'opponent');
      setMessage(isMyTurn ? 'Your turn!' : "Opponent's turn...");
      setTurnSecondsLeft(null);
      callbacksRef.current.onTurnChange(data);
    });

    socket.on('turn_countdown', (data: { secondsLeft: number; currentTurn: PlayerRole }) => {
      // Only the active player receives ticks
      if (data.currentTurn === myRoleRef.current) {
        setTurnSecondsLeft(data.secondsLeft);
      }
      callbacksRef.current.onTurnCountdown(data);
    });

    // ====================================================================
    // SETTLING & GAME OVER
    // ====================================================================
    socket.on('settling', (data) => setMessage(data.message || 'Settling accounts...'));

    socket.on('game_over', (data) => {
      const playerWon = data.winner === myRoleRef.current;
      setWinner(playerWon ? 'player' : 'opponent');
      setGamePhase('gameover');
      setTurnSecondsLeft(null);
      setMessage(data.message || (playerWon ? 'You won!' : 'You lost!'));
      soundManager.speakPlatform('platformGameEnd');
      clearActiveGame();

      if (playerWon) {
        soundManager.createCoinGain();
        soundManager.speakRandom('victory');
      } else {
        soundManager.createCoinLose();
        soundManager.speakRandom('defeat');
      }

      callbacksRef.current.onGameOver(data);
    });

    // ====================================================================
    // DISCONNECT / RECONNECT
    // ====================================================================
    socket.on('opponent_disconnected', (data) => {
      if (data.gameOver) {
        setWinner('player');
        setGamePhase('gameover');
        clearActiveGame();
        soundManager.speakPlatform('platformGameEnd');
      }
      setMessage(data.message);
      callbacksRef.current.onOpponentDisconnected(data);
    });

    socket.on('opponent_reconnected', () => setMessage('Opponent reconnected!'));

    socket.on('reconnect_result', (data) => {
      setIsReconnecting(false);
      if (data.success) {
        const gs = data.gameState;
        setGameId(gs.gameId);
        setMyRole(gs.role);
        myRoleRef.current = gs.role;
        setOpponentName(gs.opponent.username);
        setOpponentAddress(gs.opponent.address);
        setHitSats(gs.hitSats);
        setBondSats(gs.bondSats);
        setEscrowAddress(gs.escrowAddress || '');
        setMyFunded(gs.role === 'player1' ? gs.p1Funded : gs.p2Funded);
        setOpponentFunded(gs.role === 'player1' ? gs.p2Funded : gs.p1Funded);
        setMyHitsReceived(gs.myHitsReceived || 0);
        setOpponentHitsReceived(gs.opponentHitsReceived || 0);
        setHitLog(gs.hitLog || []);

        const phase: GamePhase =
          gs.phase === 'funding' ? 'funding' :
          gs.phase === 'placement' ? 'placement' :
          gs.phase === 'gameover' ? 'gameover' : 'playing';
        setGamePhase(phase);

        const isMyTurn = gs.currentTurn === gs.role;
        setCurrentTurn(isMyTurn ? 'player' : 'opponent');
        setMessage('Reconnected!');

        saveActiveGame({
          gameId: gs.gameId,
          address: addressRef.current,
          role: gs.role,
          opponentName: gs.opponent.username,
          opponentAddress: gs.opponent.address,
          escrowAddress: gs.escrowAddress || '',
          hitSats: gs.hitSats,
          bondSats: gs.bondSats,
          stakeTier: 0,
          savedAt: Date.now(),
          rejoinToken: gs.rejoinToken || loadActiveGame()?.rejoinToken || '',
        });

        callbacksRef.current.onReconnected?.(gs);
      } else {
        clearActiveGame();
        setMessage(data.error === 'Game not found' ? 'That game no longer exists on the server.' : `Reconnect failed: ${data.error}`);
        setGamePhase('lobby');
      }
    });

    // ====================================================================
    // ERRORS
    // ====================================================================
    socket.on('error', (data) => {
      setMessage(`Error: ${data.message}`);
      callbacksRef.current.onError(data);
    });

    socketRef.current = socket;
  }, [attemptReconnect]);

  // ========================================================================
  // ACTIONS
  // ========================================================================

  const setAddress = useCallback((address: string) => { addressRef.current = address; }, []);

  const findMatch = useCallback((address: string, username: string, stakeTier: number) => {
    if (!username) { setMessage('Please enter a username first!'); return; }
    addressRef.current = address;
    socketRef.current?.emit('find_match', { address, username, stakeTier });
  }, []);

  const cancelMatchmaking = useCallback(() => {
    socketRef.current?.emit('cancel_matchmaking');
    setGamePhase('lobby');
    setMessage('');
  }, []);

  const fundGame = useCallback((rawTxHex: string) => {
    socketRef.current?.emit('fund_game', { rawTxHex });
  }, []);

  const submitSheepPositions = useCallback((positions: { row: number; col: number }[]) => {
    socketRef.current?.emit('player_ready', { positions });
  }, []);

  const fireShot = useCallback((position: { row: number; col: number }) => {
    socketRef.current?.emit('fire_shot', { position });
  }, []);

  const forfeit = useCallback(() => { socketRef.current?.emit('forfeit'); }, []);

  const leaveGame = useCallback(() => {
    socketRef.current?.emit('leave_game');
    clearActiveGame();
  }, []);

  const reconnectGame = useCallback((gameId: string, address: string) => {
    socketRef.current?.emit('reconnect_game', { gameId, address, rejoinToken: loadActiveGame()?.rejoinToken || '' });
  }, []);

  const checkPendingReconnect = useCallback((): boolean => loadActiveGame() !== null, []);

  const triggerReconnect = useCallback((address: string) => {
    addressRef.current = address;
    if (socketRef.current?.connected) attemptReconnect(socketRef.current);
    else setGamePhase('lobby');
  }, [attemptReconnect]);

  const resetGame = useCallback(() => {
    leaveGame();
    clearActiveGame();
    setGamePhase('lobby');
    setGameId('');
    setOpponentName('');
    setOpponentAddress('');
    setCurrentTurn('player');
    setWinner(null);
    setOpponentReady(false);
    setMessage('');
    setMyMisses(0);
    setOpponentMisses(0);
    setMyHitsReceived(0);
    setOpponentHitsReceived(0);
    setEscrowAddress('');
    setHitSats(0);
    setBondSats(0);
    setMyFunded(false);
    setOpponentFunded(false);
    setHitLog([]);
    setTurnSecondsLeft(null);
  }, [leaveGame]);

  const goToLobby = useCallback(() => {
    setGamePhase('lobby');
    setMessage('');
  }, []);

  useEffect(() => {
    return () => { socketRef.current?.disconnect(); };
  }, []);

  return {
    // State
    isConnected,
    gamePhase,
    gameId,
    opponentName,
    opponentAddress,
    socketRef,
    myRole,
    myRoleRef,
    currentTurn,
    opponentReady,
    winner,
    myMisses,
    opponentMisses,
    myHitsReceived,
    opponentHitsReceived,
    message,
    escrowAddress,
    hitSats,
    bondSats,
    bsvPrice,
    fundingTimeoutMs,
    myFunded,
    opponentFunded,
    hitLog,
    turnSecondsLeft,
    isReconnecting,

    // Setters
    setMessage,
    setGamePhase,
    setAddress,

    // Actions
    connect,
    findMatch,
    cancelMatchmaking,
    fundGame,
    submitSheepPositions,
    fireShot,
    forfeit,
    leaveGame,
    reconnectGame,
    resetGame,
    goToLobby,
    checkPendingReconnect,
    triggerReconnect,
  };
};
