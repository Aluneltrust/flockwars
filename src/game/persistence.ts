// ============================================================================
// GAME PERSISTENCE — snapshot live games to Postgres so a server restart
// (deploy, crash) does not strand in-flight games and their escrow.
//
// Every state change in GameManager calls persistGame(); removeGame() calls
// forgetGame(). On boot, GameManager.restoreFromDb() reloads the snapshots.
// Writes are fire-and-forget: a DB hiccup is logged, never blocks gameplay.
// ============================================================================

import type { GameState, PlayerState } from './GameManager';
import * as db from '../db/database';

/** Plain-JSON form of a game. Sets/Maps become arrays; socket ids are dropped. */
type PlayerSnapshot = Omit<PlayerState, 'sheepPositions' | 'shotsReceived'> & {
  sheepPositions: string[];
  shotsReceived: [string, 'hit' | 'miss'][];
};

export type GameSnapshot = Omit<GameState, 'player1' | 'player2'> & {
  player1: PlayerSnapshot;
  player2: PlayerSnapshot;
  turnRemainingMs: number; // clock remaining when saved (used to freeze the turn on restore)
  savedAt: number;
};

function snapshotPlayer(p: PlayerState): PlayerSnapshot {
  return {
    ...p,
    socketId: '',          // meaningless after a restart
    connected: false,
    disconnectedAt: null,
    fundingInFlight: false,
    sheepPositions: [...p.sheepPositions],
    shotsReceived: [...p.shotsReceived.entries()],
  };
}

function restorePlayer(s: PlayerSnapshot): PlayerState {
  return {
    ...s,
    socketId: '',
    connected: false,
    disconnectedAt: null,
    fundingInFlight: false,
    sheepPositions: new Set<string>(s.sheepPositions || []),
    shotsReceived: new Map<string, 'hit' | 'miss'>(s.shotsReceived || []),
  };
}

export function serializeGame(game: GameState, turnRemainingMs: number): GameSnapshot {
  return {
    ...game,
    player1: snapshotPlayer(game.player1),
    player2: snapshotPlayer(game.player2),
    turnRemainingMs,
    savedAt: Date.now(),
  };
}

export function deserializeGame(s: GameSnapshot): { game: GameState; turnRemainingMs: number } {
  const { turnRemainingMs, savedAt: _savedAt, player1, player2, ...rest } = s;
  const game: GameState = {
    ...rest,
    player1: restorePlayer(player1),
    player2: restorePlayer(player2),
  };
  return {
    game,
    turnRemainingMs: typeof turnRemainingMs === 'number' ? turnRemainingMs : game.turnTimeoutMs,
  };
}

/** Save (upsert) a game's snapshot. Never throws. */
export function persistGame(game: GameState, turnRemainingMs: number): void {
  db.saveLiveGame(game.id, serializeGame(game, turnRemainingMs)).catch((err) => {
    console.error(`⚠️  Could not persist game ${game.id.slice(0, 8)}:`, err?.message || err);
  });
}

/** Delete a game's snapshot. Never throws. */
export function forgetGame(gameId: string): void {
  db.deleteLiveGame(gameId).catch((err) => {
    console.error(`⚠️  Could not delete snapshot ${gameId.slice(0, 8)}:`, err?.message || err);
  });
}

/** Load every snapshot. Malformed rows are logged and skipped. */
export async function loadSnapshots(): Promise<{ game: GameState; turnRemainingMs: number }[]> {
  const rows = await db.loadLiveGames();
  const out: { game: GameState; turnRemainingMs: number }[] = [];
  for (const row of rows) {
    try {
      const snap = (typeof row.state === 'string' ? JSON.parse(row.state) : row.state) as GameSnapshot;
      if (!snap || snap.id !== row.id || !snap.player1 || !snap.player2) throw new Error('shape mismatch');
      out.push(deserializeGame(snap));
    } catch (err: any) {
      console.error(`⚠️  Skipping unreadable snapshot ${row.id}:`, err?.message || err);
    }
  }
  return out;
}
