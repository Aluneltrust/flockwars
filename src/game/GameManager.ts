// ============================================================================
// GAME MANAGER — Bond + Hit Ledger model
// ============================================================================
// 1. Players deposit one upfront bond at match start (MAX_SHEEP × hitSats)
// 2. During gameplay: zero transactions. Server tracks hits in an in-memory
//    ledger and emits events. Misses are free.
// 3. Game end: one settlement tx distributes escrow based on the ledger.
//    Forfeit / disconnect-timeout → forfeiter gets 0, opponent + platform
//    split the entire escrow.
// ============================================================================

import { v4 as uuidv4 } from 'uuid';
import { randomBytes, timingSafeEqual } from 'crypto';
import {
  MAX_SHEEP,
  StakeTierDef,
  getTierByValue,
  getHitBondSats,
  centsToSats,
  validateSheepPositions,
  isValidCell,
  cellKey,
} from './constants';
import { priceService } from '../wallet/bsvService';
import { persistGame, forgetGame, loadSnapshots } from './persistence';

// ============================================================================
// TYPES
// ============================================================================

export type GamePhase = 'setup' | 'funding' | 'placement' | 'playing' | 'gameover';
export type PlayerSlot = 'player1' | 'player2';
export type GameEndReason =
  | 'all_sheep_sunk'
  | 'disconnect'
  | 'forfeit'
  | 'timeout'
  | 'funding_timeout'
  | 'server_restart'; // restored after a restart and nobody came back: non-forfeit, bonds refunded, hits stand

export interface HitLogEntry {
  shooter: PlayerSlot;
  row: number;
  col: number;
  result: 'hit' | 'miss';
  satsCharged: number; // hitSats for hits, 0 for misses
  ts: number;
}

export interface PlayerState {
  socketId: string;
  address: string;
  username: string;
  sheepPositions: Set<string>;
  sheepReady: boolean;
  shotsReceived: Map<string, 'hit' | 'miss'>;
  sheepRemaining: number;
  shotsFired: number;
  hits: number;   // hits this player LANDED on opponent
  misses: number; // misses this player fired
  hitsReceived: number; // opponent's hits on this player's sheep
  funded: boolean;      // deposited bond
  fundTxid: string | null;
  fundingInFlight: boolean; // a fund_game verification is currently running
  rejoinToken: string;  // secret issued at match time; required to reconnect into this slot
  connected: boolean;
  disconnectedAt: number | null;
}

export interface GameState {
  id: string;
  phase: GamePhase;
  tier: StakeTierDef;
  hitSats: number;            // sats charged per hit
  bondSats: number;           // upfront deposit per player (MAX_SHEEP × hitSats)
  bsvPriceAtStart: number;
  currentTurn: PlayerSlot;
  player1: PlayerState;
  player2: PlayerState;
  hitLog: HitLogEntry[];      // every shot, in order
  // Timing
  createdAt: number;
  fundingStartedAt: number | null;
  fundingTimeoutMs: number;
  startedAt: number | null;
  endedAt: number | null;
  endReason: GameEndReason | null;
  winner: PlayerSlot | null;
  turnStartedAt: number;
  turnTimeoutMs: number;
  pausedTurnRemainingMs: number | null; // turn clock frozen while a player is disconnected
  settleTxid: string | null;            // set once escrow has been paid out (survives restarts)
}

export interface ShotResolution {
  position: { row: number; col: number };
  result: 'hit' | 'miss';
  shooter: PlayerSlot;
  satsCharged: number; // hitSats on hit, 0 on miss
  defenderSheepRemaining: number;
  defenderHitsReceived: number;
  hitLogLen: number;
}

export interface GameOverResult {
  winner: PlayerSlot;
  loser: PlayerSlot;
  reason: GameEndReason;
  forfeited: boolean; // true if loser forfeits entire bond
  bondSats: number;
  hitSats: number;
  p1HitsReceived: number;
  p2HitsReceived: number;
  winnerAddress: string;
  loserAddress: string;
  hitLog: HitLogEntry[];
}

// ============================================================================
// GAME MANAGER
// ============================================================================

export class GameManager {
  private games = new Map<string, GameState>();
  private playerToGame = new Map<string, string>();
  private turnTimers = new Map<string, NodeJS.Timeout>();
  private fundingTimers = new Map<string, NodeJS.Timeout>();
  private disconnectTimers = new Map<string, NodeJS.Timeout>();
  // Games restored after a restart: slots that have not reconnected since
  private awaitingSinceRestore = new Map<string, Set<PlayerSlot>>();

  readonly TURN_TIMEOUT_MS = 60_000;          // 60s per turn
  readonly FUNDING_TIMEOUT_MS = 180_000;      // 3 min to fund bond
  readonly RECONNECT_GRACE_MS = 120_000;      // 2 min reconnect

  // Socket-layer callbacks
  onTurnTimeout: ((gameId: string, winner: PlayerSlot, loser: PlayerSlot) => void) | null = null;
  onFundingTimeout: ((gameId: string) => void) | null = null;
  onDisconnectTimeout: ((gameId: string, winner: PlayerSlot, loser: PlayerSlot) => void) | null = null;
  onRestoreAbandoned: ((gameId: string) => void) | null = null;

  /** Snapshot the game to the DB (fire-and-forget). */
  private persist(game: GameState): void {
    const remaining = game.pausedTurnRemainingMs ?? this.turnRemainingMs(game);
    persistGame(game, remaining);
  }

  // ==========================================================================
  // CREATE GAME — starts in 'funding' phase
  // ==========================================================================

  async createGame(
    p1Sid: string, p1Addr: string, p1Name: string,
    p2Sid: string, p2Addr: string, p2Name: string,
    tierValue: number,
  ): Promise<GameState | null> {
    const tier = getTierByValue(tierValue);
    if (!tier) return null;

    const bsvPrice = await priceService.getPrice();
    const hitSats = centsToSats(tier.hitCents, bsvPrice);
    const bondSats = getHitBondSats(tier, bsvPrice);
    const gameId = uuidv4();

    const mkPlayer = (sid: string, addr: string, name: string): PlayerState => ({
      socketId: sid, address: addr, username: name,
      sheepPositions: new Set(), sheepReady: false,
      shotsReceived: new Map(), sheepRemaining: MAX_SHEEP,
      shotsFired: 0, hits: 0, misses: 0, hitsReceived: 0,
      funded: false, fundTxid: null, fundingInFlight: false,
      rejoinToken: randomBytes(24).toString('hex'),
      connected: true, disconnectedAt: null,
    });

    const game: GameState = {
      id: gameId, phase: 'funding', tier,
      hitSats, bondSats, bsvPriceAtStart: bsvPrice,
      currentTurn: Math.random() < 0.5 ? 'player1' : 'player2',
      player1: mkPlayer(p1Sid, p1Addr, p1Name),
      player2: mkPlayer(p2Sid, p2Addr, p2Name),
      hitLog: [],
      createdAt: Date.now(),
      fundingStartedAt: Date.now(),
      fundingTimeoutMs: this.FUNDING_TIMEOUT_MS,
      startedAt: null, endedAt: null,
      endReason: null, winner: null,
      turnStartedAt: 0, turnTimeoutMs: this.TURN_TIMEOUT_MS,
      pausedTurnRemainingMs: null,
      settleTxid: null,
    };

    this.games.set(gameId, game);
    this.playerToGame.set(p1Sid, gameId);
    this.playerToGame.set(p2Sid, gameId);
    this.startFundingTimer(game);
    this.persist(game);
    return game;
  }

  // ==========================================================================
  // FUNDING — both players must deposit their bond before the game starts
  // ==========================================================================

  /**
   * Mark a player as funded. Returns whether both players are now funded.
   * Verification of the actual tx (correct amount → correct escrow address)
   * happens in the socket handler via verifyAndBroadcastTx before this is called.
   */
  markFunded(socketId: string, txid: string): {
    success: boolean;
    error?: string;
    bothFunded?: boolean;
    game?: GameState;
  } {
    const game = this.getGameBySocket(socketId);
    if (!game) return { success: false, error: 'Not in a game' };
    if (game.phase !== 'funding') return { success: false, error: 'Not in funding phase' };

    const slot = this.getSlot(game, socketId);
    if (!slot) return { success: false, error: 'Not a player' };

    const player = game[slot];
    if (player.funded) return { success: false, error: 'Already funded' };

    player.funded = true;
    player.fundTxid = txid;

    const bothFunded = game.player1.funded && game.player2.funded;
    if (bothFunded) {
      game.phase = 'placement';
      this.clearFundingTimer(game.id);
    }

    this.persist(game);
    return { success: true, bothFunded, game };
  }

  private startFundingTimer(game: GameState, ms: number = game.fundingTimeoutMs): void {
    this.clearFundingTimer(game.id);
    const timer = setTimeout(() => {
      const g = this.games.get(game.id);
      if (!g || g.phase !== 'funding') return;
      this.onFundingTimeout?.(g.id);
    }, ms);
    this.fundingTimers.set(game.id, timer);
  }

  private clearFundingTimer(gameId: string): void {
    const t = this.fundingTimers.get(gameId);
    if (t) { clearTimeout(t); this.fundingTimers.delete(gameId); }
  }

  // ==========================================================================
  // SHEEP PLACEMENT
  // ==========================================================================

  submitSheepPositions(
    socketId: string,
    positions: { row: number; col: number }[],
  ): { success: boolean; error?: string; bothReady?: boolean } {
    const game = this.getGameBySocket(socketId);
    if (!game) return { success: false, error: 'Not in a game' };
    if (game.phase !== 'placement') return { success: false, error: 'Not in placement phase' };

    const slot = this.getSlot(game, socketId);
    if (!slot) return { success: false, error: 'Not a player' };

    const player = game[slot];
    if (player.sheepReady) return { success: false, error: 'Already submitted' };

    const v = validateSheepPositions(positions);
    if (!v.valid) return { success: false, error: v.error };

    player.sheepPositions = new Set(positions.map(p => cellKey(p.row, p.col)));
    player.sheepReady = true;
    player.sheepRemaining = MAX_SHEEP;

    const bothReady = game.player1.sheepReady && game.player2.sheepReady;
    if (bothReady) {
      game.phase = 'playing';
      game.startedAt = Date.now();
      game.turnStartedAt = Date.now();
      this.startTurnTimer(game);
    }

    this.persist(game);
    return { success: true, bothReady };
  }

  // ==========================================================================
  // FIRE SHOT — immediate resolution. No pending txs, no payment_required.
  // ==========================================================================

  fireShot(
    socketId: string,
    row: number,
    col: number,
  ): { success: boolean; error?: string; resolution?: ShotResolution; gameOver?: boolean; winner?: PlayerSlot } {
    const game = this.getGameBySocket(socketId);
    if (!game) return { success: false, error: 'Not in a game' };
    if (game.phase !== 'playing') return { success: false, error: 'Game not active' };

    const slot = this.getSlot(game, socketId);
    if (!slot) return { success: false, error: 'Not a player' };
    if (game.currentTurn !== slot) return { success: false, error: 'Not your turn' };
    if (!isValidCell(row, col)) return { success: false, error: 'Invalid cell' };

    const key = cellKey(row, col);
    const shooter = game[slot];
    const defSlot = this.opponentSlot(slot);
    const defender = game[defSlot];

    if (defender.shotsReceived.has(key)) {
      return { success: false, error: 'Already shot there' };
    }

    const isHit = defender.sheepPositions.has(key);
    const satsCharged = isHit ? game.hitSats : 0;

    // Apply immediately
    if (isHit) {
      defender.shotsReceived.set(key, 'hit');
      defender.sheepRemaining--;
      defender.hitsReceived++;
      shooter.hits++;
    } else {
      defender.shotsReceived.set(key, 'miss');
      shooter.misses++;
    }
    shooter.shotsFired++;

    // Append to hit log
    const entry: HitLogEntry = {
      shooter: slot, row, col,
      result: isHit ? 'hit' : 'miss',
      satsCharged, ts: Date.now(),
    };
    game.hitLog.push(entry);

    // Check game over
    let gameOver = false;
    let winner: PlayerSlot | undefined;
    if (defender.sheepRemaining <= 0) {
      gameOver = true;
      winner = slot;
      this.endGame(game, slot, 'all_sheep_sunk');
    } else {
      game.currentTurn = defSlot;
      game.turnStartedAt = Date.now();
      if (defender.connected) {
        this.startTurnTimer(game);
      } else {
        // Defender is in their reconnect grace: hand them the turn with a frozen full clock
        this.clearTurnTimer(game.id);
        game.pausedTurnRemainingMs = game.turnTimeoutMs;
      }
    }

    if (!gameOver) this.persist(game); // endGame() already persisted the final state

    const resolution: ShotResolution = {
      position: { row, col },
      result: isHit ? 'hit' : 'miss',
      shooter: slot,
      satsCharged,
      defenderSheepRemaining: defender.sheepRemaining,
      defenderHitsReceived: defender.hitsReceived,
      hitLogLen: game.hitLog.length,
    };

    return { success: true, resolution, gameOver, winner };
  }

  // ==========================================================================
  // END GAME & RESULT BUILDER
  // ==========================================================================

  endGame(game: GameState, winner: PlayerSlot, reason: GameEndReason): GameOverResult {
    game.phase = 'gameover';
    game.endedAt = Date.now();
    game.endReason = reason;
    game.winner = winner;
    this.clearTurnTimer(game.id);
    this.clearFundingTimer(game.id);
    this.clearDisconnectTimer(game.id, 'player1');
    this.clearDisconnectTimer(game.id, 'player2');
    this.awaitingSinceRestore.delete(game.id);
    this.persist(game);

    const loser = this.opponentSlot(winner);
    const forfeited =
      reason === 'forfeit' ||
      reason === 'disconnect' ||
      reason === 'funding_timeout';

    return {
      winner, loser, reason, forfeited,
      bondSats: game.bondSats,
      hitSats: game.hitSats,
      p1HitsReceived: game.player1.hitsReceived,
      p2HitsReceived: game.player2.hitsReceived,
      winnerAddress: game[winner].address,
      loserAddress: game[loser].address,
      hitLog: game.hitLog.slice(),
    };
  }

  forfeit(socketId: string): { gameId: string; result: GameOverResult } | null {
    const game = this.getGameBySocket(socketId);
    if (!game || game.phase === 'gameover') return null;
    const slot = this.getSlot(game, socketId);
    if (!slot) return null;
    const winner = this.opponentSlot(slot);
    const result = this.endGame(game, winner, 'forfeit');
    return { gameId: game.id, result };
  }

  // ==========================================================================
  // DISCONNECT / RECONNECT
  // ==========================================================================

  handleDisconnect(socketId: string): {
    gameId: string; slot: PlayerSlot;
    graceStarted: boolean; immediateResult: GameOverResult | null;
  } | null {
    const game = this.getGameBySocket(socketId);
    if (!game || game.phase === 'gameover') return null;
    const slot = this.getSlot(game, socketId);
    if (!slot) return null;

    game[slot].connected = false;
    game[slot].disconnectedAt = Date.now();
    const winner = this.opponentSlot(slot);

    // Freeze the turn clock so a reconnect resumes with the remaining time (not a fresh 60s)
    if (game.phase === 'playing' && game.pausedTurnRemainingMs === null) {
      game.pausedTurnRemainingMs = this.turnRemainingMs(game);
    }
    this.clearTurnTimer(game.id);

    const timerKey = `${game.id}:${slot}`;
    this.clearDisconnectTimer(game.id, slot);
    const timer = setTimeout(() => {
      const g = this.games.get(game.id);
      if (!g || g.phase === 'gameover') return;
      if (!g[slot].connected) {
        // Socket layer ends + settles the game (calling endGame here first made the callback bail out)
        this.onDisconnectTimeout?.(game.id, winner, slot);
      }
    }, this.RECONNECT_GRACE_MS);

    this.disconnectTimers.set(timerKey, timer);
    this.persist(game);
    return { gameId: game.id, slot, graceStarted: true, immediateResult: null };
  }

  handleReconnect(socketId: string, gameId: string, address: string, rejoinToken: string): {
    success: boolean; game?: GameState; slot?: PlayerSlot; error?: string;
  } {
    const game = this.games.get(gameId);
    if (!game) return { success: false, error: 'Game not found' };
    if (game.phase === 'gameover') return { success: false, error: 'Game already ended' };

    let slot: PlayerSlot | null = null;
    if (game.player1.address === address) slot = 'player1';
    else if (game.player2.address === address) slot = 'player2';
    if (!slot) return { success: false, error: 'Not in this game' };

    // Address alone is public (the opponent knows it) — require the per-slot secret
    const expected = Buffer.from(game[slot].rejoinToken, 'utf8');
    const given = Buffer.from(typeof rejoinToken === 'string' ? rejoinToken : '', 'utf8');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      return { success: false, error: 'Invalid rejoin token' };
    }

    this.clearDisconnectTimer(gameId, slot);

    const oldSocketId = game[slot].socketId;
    if (oldSocketId !== socketId && this.playerToGame.get(oldSocketId) === gameId) {
      this.playerToGame.delete(oldSocketId);
    }

    game[slot].connected = true;
    game[slot].disconnectedAt = null;
    game[slot].socketId = socketId;
    this.playerToGame.set(socketId, gameId);
    this.awaitingSinceRestore.get(gameId)?.delete(slot);

    // Resume the frozen turn clock with the time that was left, not a fresh turn.
    // Only once both players are present — after a restart the opponent may still be away.
    const opp = this.opponentSlot(slot);
    if (game.phase === 'playing' && game.pausedTurnRemainingMs !== null && game[opp].connected) {
      const remaining = Math.max(1_000, game.pausedTurnRemainingMs);
      game.pausedTurnRemainingMs = null;
      game.turnStartedAt = Date.now() - (game.turnTimeoutMs - remaining);
      this.startTurnTimer(game, remaining);
    }

    this.persist(game);
    return { success: true, game, slot };
  }

  /** Record the settlement txid so a restart never re-reports the game as unsettled. */
  markSettled(gameId: string, txid: string): void {
    const game = this.games.get(gameId);
    if (!game) return;
    game.settleTxid = txid;
    this.persist(game);
  }

  // ==========================================================================
  // RESTORE AFTER RESTART
  // ==========================================================================

  /**
   * Reload snapshots written by persist(). Both players of every restored game
   * start as disconnected and get the normal reconnect grace period. If one
   * returns and the other does not, the usual disconnect rule applies. If
   * neither returns, onRestoreAbandoned fires so the socket layer can settle
   * the game as a non-forfeit (bonds refunded, hits stand).
   */
  async restoreFromDb(): Promise<number> {
    let snaps: { game: GameState; turnRemainingMs: number }[];
    try { snaps = await loadSnapshots(); }
    catch (err: any) { console.error('❌ Could not load live games:', err?.message || err); return 0; }

    let restored = 0;
    for (const { game, turnRemainingMs } of snaps) {
      if (game.phase === 'gameover') {
        if (!game.settleTxid) {
          console.error(
            `⚠️  Game ${game.id} ended (${game.endReason}) before settlement completed — ` +
            `escrow may still hold funds; run recover-escrow for this game id`,
          );
        }
        forgetGame(game.id);
        continue;
      }

      this.games.set(game.id, game);

      if (game.phase === 'funding') {
        const elapsed = Date.now() - (game.fundingStartedAt ?? game.createdAt);
        this.startFundingTimer(game, Math.max(10_000, game.fundingTimeoutMs - elapsed));
      } else {
        if (game.phase === 'playing') game.pausedTurnRemainingMs = Math.max(1_000, turnRemainingMs);
        this.awaitingSinceRestore.set(game.id, new Set<PlayerSlot>(['player1', 'player2']));
        this.startRestoreGraceTimer(game, 'player1');
        this.startRestoreGraceTimer(game, 'player2');
      }
      restored++;
      console.log(`♻️  Restored game ${game.id.slice(0, 8)} (${game.phase}) — waiting for players to rejoin`);
    }
    return restored;
  }

  private startRestoreGraceTimer(game: GameState, slot: PlayerSlot): void {
    const key = `${game.id}:${slot}`;
    this.clearDisconnectTimer(game.id, slot);
    const timer = setTimeout(() => {
      const g = this.games.get(game.id);
      if (!g || g.phase === 'gameover' || g[slot].connected) return;
      const other = this.opponentSlot(slot);
      const awaiting = this.awaitingSinceRestore.get(game.id);
      if (awaiting?.has(other) && !g[other].connected) {
        this.onRestoreAbandoned?.(game.id);      // nobody came back
      } else {
        this.onDisconnectTimeout?.(game.id, other, slot); // opponent is back, this slot is not
      }
    }, this.RECONNECT_GRACE_MS);
    this.disconnectTimers.set(key, timer);
  }

  private clearDisconnectTimer(gameId: string, slot: PlayerSlot): void {
    const key = `${gameId}:${slot}`;
    const t = this.disconnectTimers.get(key);
    if (t) { clearTimeout(t); this.disconnectTimers.delete(key); }
  }

  // ==========================================================================
  // TURN TIMER
  // ==========================================================================

  private startTurnTimer(game: GameState, ms: number = game.turnTimeoutMs): void {
    this.clearTurnTimer(game.id);
    const timer = setTimeout(() => {
      if (game.phase !== 'playing') return;
      const loser = game.currentTurn;
      const winner = this.opponentSlot(loser);
      this.endGame(game, winner, 'timeout');
      this.onTurnTimeout?.(game.id, winner, loser);
    }, ms);
    this.turnTimers.set(game.id, timer);
  }

  private clearTurnTimer(gameId: string): void {
    const t = this.turnTimers.get(gameId);
    if (t) { clearTimeout(t); this.turnTimers.delete(gameId); }
  }

  /**
   * Milliseconds remaining in the current turn. Returns 0 if not playing.
   */
  turnRemainingMs(game: GameState): number {
    if (game.phase !== 'playing') return 0;
    const elapsed = Date.now() - game.turnStartedAt;
    return Math.max(0, game.turnTimeoutMs - elapsed);
  }

  // ==========================================================================
  // HELPERS
  // ==========================================================================

  getGame(id: string) { return this.games.get(id); }
  getGameBySocket(sid: string) {
    const id = this.playerToGame.get(sid);
    return id ? this.games.get(id) : undefined;
  }
  getSlot(g: GameState, sid: string): PlayerSlot | null {
    if (g.player1.socketId === sid) return 'player1';
    if (g.player2.socketId === sid) return 'player2';
    return null;
  }
  opponentSlot(s: PlayerSlot): PlayerSlot { return s === 'player1' ? 'player2' : 'player1'; }
  removeGame(id: string) {
    const g = this.games.get(id);
    if (!g) return;
    if (this.playerToGame.get(g.player1.socketId) === id) this.playerToGame.delete(g.player1.socketId);
    if (this.playerToGame.get(g.player2.socketId) === id) this.playerToGame.delete(g.player2.socketId);
    this.clearTurnTimer(id);
    this.clearFundingTimer(id);
    this.clearDisconnectTimer(id, 'player1');
    this.clearDisconnectTimer(id, 'player2');
    this.awaitingSinceRestore.delete(id);
    this.games.delete(id);
    forgetGame(id);
  }
  getActiveCount() { return this.games.size; }
}

export const gameManager = new GameManager();
