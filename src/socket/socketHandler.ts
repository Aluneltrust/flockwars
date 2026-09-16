// ============================================================================
// SOCKET HANDLER — Bond + Hit Ledger protocol
// ============================================================================

import { Server, Socket } from 'socket.io';
import { gameManager, PlayerSlot, GameOverResult, GameState } from '../game/GameManager';
import { matchmakingQueue } from '../game/Matchmaking';
import { getTierByValue, MAX_SHEEP } from '../game/constants';
import { escrowManager, priceService, verifyAndBroadcastTx } from '../wallet/bsvService';
import * as db from '../db/database';
import { socketRateLimiter } from './socketRateLimiter';
import { sessionManager } from './sessionManager';
import { lobbyManager } from '../game/LobbyManager';

function rateCheck(socket: Socket, event: string): boolean {
  if (!socketRateLimiter.check(socket.id, event)) {
    socket.emit('error', { message: 'Too many requests. Slow down.' });
    return false;
  }
  return true;
}

/** Payload shape guard — every handler must pass through this before touching `data` */
function isObj(d: unknown): d is Record<string, any> {
  return typeof d === 'object' && d !== null;
}

function badPayload(socket: Socket): void {
  socket.emit('error', { message: 'Bad payload' });
}

// Events whose payloads must never reach the logs (sheep placements are secret)
const REDACTED_EVENTS = new Set(['player_ready']);

// Track pending session revocations so we can cancel them on reconnect
const pendingRevocations = new Map<string, NodeJS.Timeout>();
const REVOCATION_DELAY_MS = 125_000;

// Per-game countdown ticker — fires every 1s when <= 10s remain on a turn
const countdownTickers = new Map<string, NodeJS.Timeout>();

export function setupSocketHandlers(io: Server): void {

  // ==========================================================================
  // LOBBY BROADCAST
  // ==========================================================================
  let lobbyBroadcastTimer: NodeJS.Timeout | null = null;
  function broadcastLobby(): void {
    if (lobbyBroadcastTimer) return;
    lobbyBroadcastTimer = setTimeout(() => {
      lobbyBroadcastTimer = null;
      const players = lobbyManager.getOnlinePlayers();
      const count = lobbyManager.getOnlineCount();
      io.emit('lobby_update', { players, onlineCount: count });
    }, 500);
  }

  // Challenge expiry callback
  lobbyManager.onChallengeExpired = (challenge) => {
    io.to(challenge.fromSocketId).emit('challenge_expired', {
      challengeId: challenge.id, toUsername: challenge.toUsername,
      message: `Challenge to ${challenge.toUsername} expired`,
    });
    io.to(challenge.toSocketId).emit('challenge_expired', {
      challengeId: challenge.id, fromUsername: challenge.fromUsername,
      message: `Challenge from ${challenge.fromUsername} expired`,
    });
  };

  // ==========================================================================
  // GAME MANAGER CALLBACKS
  // ==========================================================================

  gameManager.onTurnTimeout = async (gameId, winnerSlot, _loserSlot) => {
    const game = gameManager.getGame(gameId);
    if (!game) return;
    stopCountdown(gameId);
    await handleGameEnd(game, gameManager.endGame(game, winnerSlot, 'timeout'));
  };

  /**
   * Cancel a game that never left the funding phase. Whoever funded gets their
   * bond back in full (no platform cut — see handleGameEnd refundOnly).
   */
  async function cancelFunding(game: GameState, reason: string, bySlot?: PlayerSlot): Promise<void> {
    if (game.phase !== 'funding') return;
    const p1Funded = game.player1.funded;
    const p2Funded = game.player2.funded;
    const winnerSlot: PlayerSlot =
      p1Funded && !p2Funded ? 'player1' :
      p2Funded && !p1Funded ? 'player2' :
      'player1'; // tie-break — nobody gets anything anyway in this case
    const result = gameManager.endGame(game, winnerSlot, 'funding_timeout');
    // The player who cancelled gets a first-person message; the other gets the reason
    const msgFor = (slot: PlayerSlot) => (bySlot && slot === bySlot ? 'You cancelled the game' : reason);
    io.to(game.player1.socketId).emit('funding_cancelled', { reason: msgFor('player1'), p1Funded, p2Funded });
    io.to(game.player2.socketId).emit('funding_cancelled', { reason: msgFor('player2'), p1Funded, p2Funded });
    await handleGameEnd(game, result); // refund runs silently — no game_over for a funding cancel
  }

  gameManager.onFundingTimeout = async (gameId) => {
    const game = gameManager.getGame(gameId);
    if (!game) return;
    await cancelFunding(game, 'Funding deadline expired');
  };

  // Restored after a restart and neither player came back within the grace period.
  // Not a forfeit: each side gets their unused bond back, hits already landed stand.
  gameManager.onRestoreAbandoned = async (gameId) => {
    const game = gameManager.getGame(gameId);
    if (!game || game.phase === 'gameover') return;
    stopCountdown(gameId);
    const winnerSlot: PlayerSlot = game.player2.hits > game.player1.hits ? 'player2' : 'player1';
    console.log(`♻️  Game ${gameId.slice(0, 8)}: nobody returned after restart — settling as non-forfeit`);
    await handleGameEnd(game, gameManager.endGame(game, winnerSlot, 'server_restart'));
  };

  gameManager.onDisconnectTimeout = async (gameId, winnerSlot, loserSlot) => {
    const game = gameManager.getGame(gameId);
    if (!game || game.phase === 'gameover') return;
    stopCountdown(gameId);
    const result = gameManager.endGame(game, winnerSlot, 'disconnect');
    io.to(game[winnerSlot].socketId).emit('opponent_disconnected', {
      gameOver: true,
      message: `${game[loserSlot].username} didn't reconnect in time. You win!`,
    });
    await handleGameEnd(game, result);
  };

  // ==========================================================================
  // COUNTDOWN TICKER HELPERS
  // ==========================================================================

  function startCountdown(game: GameState): void {
    stopCountdown(game.id);
    const tick = () => {
      const g = gameManager.getGame(game.id);
      if (!g || g.phase !== 'playing') { stopCountdown(game.id); return; }
      const remainingMs = gameManager.turnRemainingMs(g);
      const secondsLeft = Math.ceil(remainingMs / 1000);
      if (secondsLeft <= 10 && secondsLeft > 0) {
        io.to(g[g.currentTurn].socketId).emit('turn_countdown', {
          secondsLeft,
          currentTurn: g.currentTurn,
        });
      }
      if (secondsLeft <= 0) stopCountdown(game.id);
    };
    const timer = setInterval(tick, 1000);
    countdownTickers.set(game.id, timer);
  }

  function stopCountdown(gameId: string): void {
    const t = countdownTickers.get(gameId);
    if (t) { clearInterval(t); countdownTickers.delete(gameId); }
  }

  // ==========================================================================
  // CONNECTION
  // ==========================================================================

  io.on('connection', (socket: Socket) => {
    console.log(`🔌 ${socket.id} connected`);

    socket.onAny((event, ...args) => {
      const preview = REDACTED_EVENTS.has(event) ? '[redacted]' : JSON.stringify(args).slice(0, 200);
      console.log(`📨 [${socket.id}] ${event}`, preview);
    });

    // Every handler runs inside try/catch — a malformed payload or a failed
    // network call must never take the whole process (and every escrow) down.
    const on = (event: string, handler: (data: any) => void | Promise<void>) => {
      socket.on(event, async (data: any) => {
        try {
          await handler(data);
        } catch (err) {
          console.error(`❌ [${socket.id}] ${event} handler failed:`, err);
          socket.emit('error', { message: 'Server error' });
        }
      });
    };

    // ========================================================================
    // FIND MATCH
    // ========================================================================
    on('find_match', async (data: {
      address: string; username: string; stakeTier: number;
    }) => {
      if (!rateCheck(socket, 'find_match')) return;
      if (!isObj(data)) { badPayload(socket); return; }
      const { address, username, stakeTier } = data;

      const existing = gameManager.getGameBySocket(socket.id);
      if (existing && existing.phase !== 'gameover') { socket.emit('error', { message: 'Already in a game' }); return; }

      const tier = getTierByValue(stakeTier);
      if (!tier) { socket.emit('error', { message: 'Invalid tier' }); return; }
      if (typeof username !== 'string' || !username || username.length > 20) { socket.emit('error', { message: 'Bad username' }); return; }
      if (!/^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(address)) {
        socket.emit('error', { message: 'Invalid BSV address' }); return;
      }

      const clean = username.replace(/[<>&"']/g, '').trim();

      const sessionToken = sessionManager.create(socket.id, address);
      socket.emit('session_token', { token: sessionToken });

      await priceService.getPrice();
      await db.ensurePlayer(address, clean);

      const result = matchmakingQueue.enqueue({
        socketId: socket.id, address, username: clean, stakeTier, queuedAt: Date.now(),
      });

      if (result.matched && result.opponent) {
        const game = await gameManager.createGame(
          result.opponent.socketId, result.opponent.address, result.opponent.username,
          socket.id, address, clean, stakeTier,
        );
        if (!game) { socket.emit('error', { message: 'Game creation failed' }); return; }

        await db.recordGameStart(game.id, stakeTier, result.opponent.address, address);

        lobbyManager.setStatus(result.opponent.socketId, 'in_game');
        lobbyManager.setStatus(socket.id, 'in_game');
        broadcastLobby();

        emitMatchFound(io, game, result.opponent.socketId, 'player1');
        emitMatchFound(io, game, socket.id, 'player2');

        console.log(`🎮 ${result.opponent.username} vs ${clean} @ ${tier.name} (bond ${game.bondSats} sats each)`);
      } else {
        lobbyManager.setStatus(socket.id, 'matchmaking');
        broadcastLobby();
        socket.emit('matchmaking_started', { tier: tier.name });
      }
    });

    on('cancel_matchmaking', () => {
      if (!rateCheck(socket, 'cancel_matchmaking')) return;
      matchmakingQueue.remove(socket.id);
      lobbyManager.setStatus(socket.id, 'idle');
      socket.emit('matchmaking_cancelled');
      broadcastLobby();
    });

    // ========================================================================
    // LOBBY + CHALLENGES
    // ========================================================================

    on('join_lobby', async (data: { address: string; username: string }) => {
      if (!rateCheck(socket, 'join_lobby')) return;
      if (!isObj(data)) return;
      const { address, username } = data;
      if (typeof username !== 'string' || !username || username.length > 20) return;
      if (!address || !/^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(address)) return;

      const clean = username.replace(/[<>&"']/g, '').trim();
      const sessionToken = sessionManager.create(socket.id, address);
      socket.emit('session_token', { token: sessionToken });

      let stats = { gamesWon: 0, gamesPlayed: 0 };
      try {
        const playerStats = await db.getPlayerStats(address);
        if (playerStats) stats = {
          gamesWon: playerStats.games_won || 0,
          gamesPlayed: playerStats.games_played || 0,
        };
      } catch { /* ignore */ }

      lobbyManager.join(socket.id, address, clean, stats);
      broadcastLobby();
    });

    on('get_lobby', () => {
      if (!rateCheck(socket, 'get_lobby')) return;
      const players = lobbyManager.getOnlinePlayers();
      const count = lobbyManager.getOnlineCount();
      socket.emit('lobby_update', { players, onlineCount: count });
    });

    on('challenge_player', (data: { toAddress: string; stakeTier: number }) => {
      if (!rateCheck(socket, 'challenge_player')) return;
      if (!isObj(data) || typeof data.toAddress !== 'string') { badPayload(socket); return; }
      const { toAddress, stakeTier } = data;

      const tier = getTierByValue(stakeTier);
      if (!tier) { socket.emit('error', { message: 'Invalid tier' }); return; }

      const result = lobbyManager.createChallenge(socket.id, toAddress, stakeTier);
      if (!result.success) {
        socket.emit('challenge_error', { error: result.error });
        return;
      }

      const challenge = result.challenge!;
      socket.emit('challenge_sent', {
        challengeId: challenge.id,
        toUsername: challenge.toUsername,
        toAddress: challenge.toAddress,
        stakeTier, tierName: tier.name,
        expiresAt: challenge.expiresAt,
      });

      io.to(challenge.toSocketId).emit('challenge_received', {
        challengeId: challenge.id,
        fromUsername: challenge.fromUsername,
        fromAddress: challenge.fromAddress,
        stakeTier, tierName: tier.name,
        expiresAt: challenge.expiresAt,
      });
    });

    on('accept_challenge', async (data: { challengeId: string }) => {
      if (!rateCheck(socket, 'accept_challenge')) return;
      if (!isObj(data) || typeof data.challengeId !== 'string') { badPayload(socket); return; }
      const existing = gameManager.getGameBySocket(socket.id);
      if (existing && existing.phase !== 'gameover') { socket.emit('challenge_error', { error: 'Already in a game' }); return; }

      const result = lobbyManager.acceptChallenge(data.challengeId, socket.id);
      if (!result.success) {
        socket.emit('challenge_error', { error: result.error });
        return;
      }

      const challenge = result.challenge!;
      const tier = getTierByValue(challenge.stakeTier);
      if (!tier) { socket.emit('error', { message: 'Invalid tier' }); return; }

      const fromPlayer = lobbyManager.getPlayer(challenge.fromSocketId);
      const toPlayer = lobbyManager.getPlayer(challenge.toSocketId);
      if (!fromPlayer || !toPlayer) {
        socket.emit('challenge_error', { error: 'Player left lobby' });
        return;
      }

      const fromToken = sessionManager.create(challenge.fromSocketId, challenge.fromAddress);
      const toToken = sessionManager.create(challenge.toSocketId, challenge.toAddress);
      io.to(challenge.fromSocketId).emit('session_token', { token: fromToken });
      io.to(challenge.toSocketId).emit('session_token', { token: toToken });

      await db.ensurePlayer(challenge.fromAddress, challenge.fromUsername);
      await db.ensurePlayer(challenge.toAddress, challenge.toUsername);

      const game = await gameManager.createGame(
        challenge.fromSocketId, challenge.fromAddress, challenge.fromUsername,
        challenge.toSocketId, challenge.toAddress, challenge.toUsername,
        challenge.stakeTier,
      );
      if (!game) { socket.emit('error', { message: 'Game creation failed' }); return; }

      await db.recordGameStart(game.id, challenge.stakeTier, challenge.fromAddress, challenge.toAddress);

      lobbyManager.setStatus(challenge.fromSocketId, 'in_game');
      lobbyManager.setStatus(challenge.toSocketId, 'in_game');
      broadcastLobby();

      emitMatchFound(io, game, challenge.fromSocketId, 'player1');
      emitMatchFound(io, game, challenge.toSocketId, 'player2');

      console.log(`🎮 Challenge: ${challenge.fromUsername} vs ${challenge.toUsername} @ ${tier.name} (bond ${game.bondSats} sats each)`);
    });

    on('decline_challenge', (data: { challengeId: string }) => {
      if (!rateCheck(socket, 'decline_challenge')) return;
      if (!isObj(data) || typeof data.challengeId !== 'string') return;
      const result = lobbyManager.declineChallenge(data.challengeId, socket.id);
      if (!result.success) return;
      const challenge = result.challenge!;
      io.to(challenge.fromSocketId).emit('challenge_declined', {
        challengeId: challenge.id, byUsername: challenge.toUsername,
        message: `${challenge.toUsername} declined your challenge`,
      });
      socket.emit('challenge_declined_ack', { challengeId: challenge.id });
    });

    on('cancel_challenge', (data: { challengeId: string }) => {
      if (!rateCheck(socket, 'cancel_challenge')) return;
      lobbyManager.cancelChallengesFrom(socket.id);
      socket.emit('challenge_cancelled_ack', { challengeId: isObj(data) ? data.challengeId : undefined });
    });

    // ========================================================================
    // FUND BOND — client sends signed raw tx depositing bond to escrow
    // ========================================================================
    on('fund_game', async (data: { rawTxHex: string }) => {
      if (!rateCheck(socket, 'fund_game')) return;
      if (!isObj(data) || typeof data.rawTxHex !== 'string') { badPayload(socket); return; }
      const game = gameManager.getGameBySocket(socket.id);
      if (!game) { socket.emit('error', { message: 'No active game' }); return; }
      if (game.phase !== 'funding') {
        socket.emit('error', { message: 'Not in funding phase' });
        return;
      }

      const slot = gameManager.getSlot(game, socket.id);
      if (!slot) { socket.emit('error', { message: 'Not a player' }); return; }
      if (game[slot].funded) {
        socket.emit('error', { message: 'Already funded' });
        return;
      }
      // The verify/broadcast below awaits several network calls; a second fund_game
      // arriving meanwhile would pass the `funded` check and broadcast a second bond.
      if (game[slot].fundingInFlight) {
        socket.emit('error', { message: 'Bond deposit already in progress' });
        return;
      }

      const escrowAddr = escrowManager.getGameAddress(game.id);
      game[slot].fundingInFlight = true;
      let v: Awaited<ReturnType<typeof verifyAndBroadcastTx>>;
      try {
        v = await verifyAndBroadcastTx(
          data.rawTxHex, escrowAddr, game.bondSats,
          game.id, game[slot].address,
        );
      } finally {
        game[slot].fundingInFlight = false;
      }
      if (!v.verified) {
        socket.emit('funding_error', { error: v.error || 'Bond verification failed' });
        return;
      }

      const markResult = gameManager.markFunded(socket.id, v.txid);
      if (!markResult.success) {
        socket.emit('funding_error', { error: markResult.error });
        return;
      }

      // Notify both players of progress
      const progressPayload = {
        p1Funded: game.player1.funded,
        p2Funded: game.player2.funded,
        yourSlot: slot,
      };
      socket.emit('funding_progress', { ...progressPayload, txid: v.txid, self: true });
      const oppSocketId = game[gameManager.opponentSlot(slot)].socketId;
      io.to(oppSocketId).emit('funding_progress', {
        ...progressPayload, self: false,
        yourSlot: gameManager.opponentSlot(slot),
        opponentFundedTxid: v.txid,
      });

      if (markResult.bothFunded) {
        const startPayload = {
          currentTurn: game.currentTurn,
          hitSats: game.hitSats,
          bondSats: game.bondSats,
          escrowAddress: escrowAddr,
        };
        io.to(game.player1.socketId).emit('funding_complete', startPayload);
        io.to(game.player2.socketId).emit('funding_complete', startPayload);
        console.log(`💎 Both players funded game ${game.id.slice(0, 8)}... → placement`);
      }
    });

    // ========================================================================
    // PLACEMENT — submit sheep positions
    // ========================================================================
    on('player_ready', (data: { positions: { row: number; col: number }[] }) => {
      if (!rateCheck(socket, 'player_ready')) return;
      if (!isObj(data) || !Array.isArray(data.positions) ||
          !data.positions.every((p: unknown) => isObj(p) && Number.isInteger(p.row) && Number.isInteger(p.col))) {
        badPayload(socket); return;
      }
      const result = gameManager.submitSheepPositions(socket.id, data.positions);
      if (!result.success) { socket.emit('error', { message: result.error }); return; }

      const game = gameManager.getGameBySocket(socket.id)!;
      const slot = gameManager.getSlot(game, socket.id)!;
      const opp = gameManager.opponentSlot(slot);

      io.to(game[opp].socketId).emit('opponent_ready');

      if (result.bothReady) {
        const startData = {
          currentTurn: game.currentTurn,
          hitSats: game.hitSats,
          bondSats: game.bondSats,
        };
        io.to(game.player1.socketId).emit('game_start', startData);
        io.to(game.player2.socketId).emit('game_start', startData);
        startCountdown(game);
        console.log(`⚔️ Game ${game.id.slice(0, 8)} started`);
      }
    });

    // ========================================================================
    // FIRE SHOT — resolves immediately, no per-shot tx
    // ========================================================================
    on('fire_shot', async (data: { position: { row: number; col: number } }) => {
      if (!rateCheck(socket, 'fire_shot')) return;
      if (!isObj(data) || !isObj(data.position) ||
          !Number.isInteger(data.position.row) || !Number.isInteger(data.position.col)) {
        badPayload(socket); return;
      }
      const game = gameManager.getGameBySocket(socket.id);
      if (!game) { socket.emit('error', { message: 'No active game' }); return; }

      const slot = gameManager.getSlot(game, socket.id);
      if (!slot) { socket.emit('error', { message: 'Not a player' }); return; }

      const result = gameManager.fireShot(socket.id, data.position.row, data.position.col);
      if (!result.success) { socket.emit('error', { message: result.error }); return; }

      const res = result.resolution!;
      const oppSlot = gameManager.opponentSlot(slot);

      // Record shot to DB (best-effort, async)
      db.recordShot(
        game.id, slot, game[slot].address,
        res.position.row, res.position.col,
        res.result, res.satsCharged,
      );

      const logEntry = game.hitLog[game.hitLog.length - 1];

      // Notify shooter
      socket.emit('shot_result', {
        position: res.position,
        result: res.result,
        satsCharged: res.satsCharged,
        opponentSheepRemaining: res.defenderSheepRemaining,
        opponentHitsReceived: res.defenderHitsReceived,
        logEntry,
      });

      // Notify defender
      io.to(game[oppSlot].socketId).emit('opponent_shot', {
        position: res.position,
        result: res.result,
        satsCharged: res.satsCharged,
        sheepRemaining: res.defenderSheepRemaining,
        hitsReceived: res.defenderHitsReceived,
        logEntry,
      });

      if (result.gameOver && result.winner) {
        stopCountdown(game.id);
        const endResult = gameManager.endGame(game, result.winner, 'all_sheep_sunk');
        await handleGameEnd(game, endResult);
      } else {
        // Turn change
        const turnPayload = {
          currentTurn: game.currentTurn,
          p1HitsReceived: game.player1.hitsReceived,
          p2HitsReceived: game.player2.hitsReceived,
        };
        io.to(game.player1.socketId).emit('turn_change', turnPayload);
        io.to(game.player2.socketId).emit('turn_change', turnPayload);
        startCountdown(game);
      }
    });

    // ========================================================================
    // FORFEIT / LEAVE
    // ========================================================================
    on('forfeit', async () => {
      if (!rateCheck(socket, 'forfeit')) return;
      const result = gameManager.forfeit(socket.id);
      if (!result) return;
      const game = gameManager.getGame(result.gameId);
      if (!game) return;
      stopCountdown(game.id);
      await handleGameEnd(game, result.result);
    });

    // Leaving during funding cancels the match (funder refunded in full);
    // leaving a live game is a forfeit. (Previously this emitted 'forfeit' TO the
    // client, which has no such listener — the server kept the game alive.)
    on('leave_game', async () => {
      if (!rateCheck(socket, 'leave_game')) return;
      const game = gameManager.getGameBySocket(socket.id);
      if (!game || game.phase === 'gameover') return;
      if (game.phase === 'funding') {
        const slot = gameManager.getSlot(game, socket.id);
        const who = slot ? game[slot].username : 'Opponent';
        await cancelFunding(game, `${who} cancelled the game`, slot || undefined);
        return;
      }
      const result = gameManager.forfeit(socket.id);
      if (!result) return;
      stopCountdown(game.id);
      await handleGameEnd(game, result.result);
    });

    // ========================================================================
    // RECONNECT
    // ========================================================================
    on('reconnect_game', (data: { gameId: string; address: string; rejoinToken: string }) => {
      if (!rateCheck(socket, 'reconnect_game')) return;
      if (!isObj(data) || typeof data.gameId !== 'string' || typeof data.address !== 'string' || typeof data.rejoinToken !== 'string') {
        socket.emit('reconnect_result', { success: false, error: 'Bad payload' });
        return;
      }
      const result = gameManager.handleReconnect(socket.id, data.gameId, data.address, data.rejoinToken);
      if (!result.success) {
        socket.emit('reconnect_result', { success: false, error: result.error });
        return;
      }
      const game = result.game!;
      const slot = result.slot!;
      const opp = gameManager.opponentSlot(slot);

      const revocationKey = `${game.id}:${slot}`;
      const pendingTimer = pendingRevocations.get(revocationKey);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingRevocations.delete(revocationKey);
      }

      const sessionToken = sessionManager.create(socket.id, data.address);
      socket.emit('session_token', { token: sessionToken });

      socket.emit('reconnect_result', {
        success: true,
        gameState: {
          gameId: game.id, phase: game.phase,
          currentTurn: game.currentTurn, role: slot,
          opponent: { username: game[opp].username, address: game[opp].address },
          hitSats: game.hitSats,
          bondSats: game.bondSats,
          p1Funded: game.player1.funded,
          p2Funded: game.player2.funded,
          sheepRemaining: game[slot].sheepRemaining,
          opponentSheepRemaining: game[opp].sheepRemaining,
          myHitsReceived: game[slot].hitsReceived,
          opponentHitsReceived: game[opp].hitsReceived,
          shotsReceived: Object.fromEntries(game[slot].shotsReceived),
          shotsFiredResults: Object.fromEntries(game[opp].shotsReceived),
          hitLog: game.hitLog,
          escrowAddress: escrowManager.getGameAddress(game.id),
          rejoinToken: game[slot].rejoinToken,
        },
      });
      io.to(game[opp].socketId).emit('opponent_reconnected');
      console.log(`🔄 ${game[slot].username} reconnected to game ${game.id.slice(0, 8)}`);
      if (game.phase === 'playing') startCountdown(game);
    });

    // ========================================================================
    // DISCONNECT
    // ========================================================================
    on('disconnect', async () => {
      console.log(`🔌 ${socket.id} disconnected`);
      socketRateLimiter.cleanup(socket.id);
      matchmakingQueue.remove(socket.id);
      lobbyManager.leave(socket.id);
      broadcastLobby();

      const gameResult = gameManager.handleDisconnect(socket.id);

      if (gameResult) {
        const game = gameManager.getGame(gameResult.gameId);
        if (gameResult.graceStarted && game) {
          stopCountdown(game.id);
          const revocationKey = `${gameResult.gameId}:${gameResult.slot}`;
          const timer = setTimeout(() => {
            sessionManager.revokeBySocket(socket.id);
            pendingRevocations.delete(revocationKey);
          }, REVOCATION_DELAY_MS);
          pendingRevocations.set(revocationKey, timer);

          const opp = gameManager.opponentSlot(gameResult.slot);
          io.to(game[opp].socketId).emit('opponent_disconnected', {
            gameOver: false,
            message: `${game[gameResult.slot].username} disconnected. 2 min to reconnect...`,
            graceMs: 120_000,
          });
        } else {
          sessionManager.revokeBySocket(socket.id);
        }
      } else {
        sessionManager.revokeBySocket(socket.id);
      }
    });

    // ========================================================================
    // INFO
    // ========================================================================
    on('get_queue_info', () => {
      if (!rateCheck(socket, 'get_queue_info')) return;
      socket.emit('queue_info', {
        queues: matchmakingQueue.getQueueSizes(),
        activeGames: gameManager.getActiveCount(),
      });
    });

    on('get_leaderboard', async () => {
      if (!rateCheck(socket, 'get_leaderboard')) return;
      try { socket.emit('leaderboard', await db.getLeaderboard()); }
      catch { socket.emit('error', { message: 'Leaderboard failed' }); }
    });
  });

  // ==========================================================================
  // GAME END HANDLER
  // ==========================================================================

  async function handleGameEnd(game: GameState, result: GameOverResult) {
    const winner = game[result.winner];
    const loser = game[result.loser];

    // A funding-phase cancel is not a result: both players were already told via
    // funding_cancelled and sent to the lobby. Settle/refund and record quietly.
    const silent = result.reason === 'funding_timeout';

    if (!silent) {
      io.to(winner.socketId).emit('settling', { message: '💰 Settling accounts...' });
      io.to(loser.socketId).emit('settling', { message: '💰 Settling accounts...' });
    }

    const platformCutPct = Math.min(100, Math.max(0, parseInt(process.env.PLATFORM_CUT_PERCENT || '5') || 5));

    // Settle escrow using new bond-aware math
    let settleTxid = '';
    let breakdown: { p1Payout: number; p2Payout: number; platformCut: number; fee: number; available: number } | undefined;

    // Only settle if at least one player actually funded their bond
    const anyFunded = game.player1.funded || game.player2.funded;
    if (anyFunded) {
      const settleArgs = {
        gameId: game.id,
        p1Address: game.player1.address,
        p2Address: game.player2.address,
        hitSats: result.hitSats,
        p1HitsReceived: result.p1HitsReceived,
        p2HitsReceived: result.p2HitsReceived,
        forfeited: result.forfeited,
        winnerSlot: result.winner,
        platformCutPct,
        maxSheep: MAX_SHEEP,
        // A funding-phase cancel is not a real forfeit: the funder gets their own bond back in full
        refundOnly: result.reason === 'funding_timeout',
      };
      // Retry a few times — the indexer often hasn't seen a seconds-old funding tx yet
      let tx = await escrowManager.settleBondGame(settleArgs);
      for (let attempt = 1; attempt <= 3 && !tx.success; attempt++) {
        console.warn(`⚠️  Settlement attempt ${attempt} failed for ${game.id.slice(0, 8)}: ${tx.error} — retrying in 5s`);
        await new Promise(r => setTimeout(r, 5_000));
        tx = await escrowManager.settleBondGame(settleArgs);
      }
      if (tx.success) {
        settleTxid = tx.txid || '';
        breakdown = tx.breakdown;
        gameManager.markSettled(game.id, settleTxid);
        console.log(`💸 Settled ${game.id.slice(0, 8)}: p1=${tx.breakdown?.p1Payout} p2=${tx.breakdown?.p2Payout} platform=${tx.breakdown?.platformCut}`);
      } else {
        console.error(`❌ SETTLEMENT FAILED for game ${game.id} (funds still at escrow ${escrowManager.getGameAddress(game.id)}) — run recover-escrow: ${tx.error}`);
      }
    } else {
      console.log(`⚠️  Game ${game.id.slice(0, 8)} ended with no funds in escrow — no settlement`);
    }

    const winnerPayout = breakdown
      ? (result.winner === 'player1' ? breakdown.p1Payout : breakdown.p2Payout)
      : 0;
    const loserPayout = breakdown
      ? (result.winner === 'player1' ? breakdown.p2Payout : breakdown.p1Payout)
      : 0;

    // Emit to both players
    const base = {
      winner: result.winner,
      reason: result.reason,
      forfeited: result.forfeited,
      settleTxid,
      bondSats: result.bondSats,
      hitSats: result.hitSats,
      p1HitsReceived: result.p1HitsReceived,
      p2HitsReceived: result.p2HitsReceived,
      breakdown,
      hitLog: result.hitLog,
    };

    if (!silent) {
      io.to(winner.socketId).emit('game_over', {
        ...base, yourPayout: winnerPayout,
        message: winMsg(result.reason, loser.username),
      });
      io.to(loser.socketId).emit('game_over', {
        ...base, yourPayout: loserPayout,
        message: loseMsg(result.reason, winner.username, result.forfeited),
      });
    }

    // Record to DB — skipped when nobody funded, otherwise the tie-break 'winner'
    // would get a win and the other player a loss for a match that never started
    if (anyFunded) try {
      await db.recordGameEnd(
        game.id, result.winnerAddress, result.reason,
        /* pot */ (breakdown?.available || 0),
        winnerPayout, breakdown?.platformCut || 0, settleTxid,
        { hits: game.player1.hits, misses: game.player1.misses, sheepLeft: game.player1.sheepRemaining },
        { hits: game.player2.hits, misses: game.player2.misses, sheepLeft: game.player2.sheepRemaining },
        /* countStats */ result.reason !== 'server_restart', // nobody's record moves for a restart cancel
      );
    } catch (err) { console.error('DB record failed:', err); }

    pendingRevocations.delete(`${game.id}:player1`);
    pendingRevocations.delete(`${game.id}:player2`);

    lobbyManager.setStatus(winner.socketId, 'idle');
    lobbyManager.setStatus(loser.socketId, 'idle');
    broadcastLobby();

    setTimeout(() => gameManager.removeGame(game.id), 60_000);
  }

  // ==========================================================================
  // EVENT PAYLOAD HELPER
  // ==========================================================================
  function emitMatchFound(io: Server, game: GameState, socketId: string, role: PlayerSlot) {
    const oppSlot = role === 'player1' ? 'player2' : 'player1';
    const opp = game[oppSlot];
    io.to(socketId).emit('match_found', {
      gameId: game.id,
      opponent: { username: opp.username, address: opp.address },
      role,
      tier: { name: game.tier.name, hitCents: game.tier.hitCents },
      hitSats: game.hitSats,
      bondSats: game.bondSats,
      escrowAddress: escrowManager.getGameAddress(game.id),
      bsvPrice: game.bsvPriceAtStart,
      fundingTimeoutMs: game.fundingTimeoutMs,
      rejoinToken: game[role].rejoinToken, // only ever sent to the slot's own socket
    });
  }

  function winMsg(reason: string, opp: string): string {
    const m: Record<string, string> = {
      all_sheep_sunk: `You destroyed all of ${opp}'s sheep!`,
      disconnect: `${opp} disconnected. You win!`,
      forfeit: `${opp} forfeited!`,
      timeout: `${opp} ran out of time!`,
      funding_timeout: `${opp} didn't fund in time.`,
      server_restart: `Server restarted and the game was abandoned — unused bonds refunded, hits stand.`,
    };
    return m[reason] || 'You won!';
  }

  function loseMsg(reason: string, opp: string, forfeited: boolean): string {
    if (forfeited) {
      const m: Record<string, string> = {
        forfeit: `You forfeited — entire bond lost.`,
        disconnect: `You didn't reconnect in time — bond forfeited.`,
        funding_timeout: `Funding deadline expired — bond forfeited.`,
      };
      return m[reason] || `Forfeit — bond lost.`;
    }
    const m: Record<string, string> = {
      all_sheep_sunk: `${opp} sunk all your sheep.`,
      timeout: `Time ran out on your turn.`,
      server_restart: `Server restarted and the game was abandoned — unused bonds refunded, hits stand.`,
    };
    return m[reason] || 'You lost!';
  }
}
