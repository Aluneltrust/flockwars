// ============================================================================
// FUNDING SCREEN — shown after match, before sheep placement
// Each player deposits their bond (MAX_SHEEP × hitSats) to the game escrow.
// Zero gameplay signatures after this.
// ============================================================================

import React, { useState, useEffect, useCallback } from 'react';
import { Coins, Shield, CheckCircle2, Hourglass, AlertTriangle } from 'lucide-react';

interface FundingScreenProps {
  opponentName: string;
  escrowAddress: string;
  bondSats: number;
  hitSats: number;
  bsvPrice: number;
  myFunded: boolean;
  opponentFunded: boolean;
  fundingTimeoutMs: number;
  bondStartedAt: number; // timestamp when funding phase began
  /** Called when the player clicks "Deposit Bond". Parent builds + signs + submits the tx. */
  onRequestDeposit: () => Promise<void>;
  onCancel: () => void;
  errorMessage?: string;
}

export default function FundingScreen({
  opponentName,
  escrowAddress,
  bondSats,
  hitSats,
  bsvPrice,
  myFunded,
  opponentFunded,
  fundingTimeoutMs,
  bondStartedAt,
  onRequestDeposit,
  onCancel,
  errorMessage,
}: FundingScreenProps) {
  const [sending, setSending] = useState(false);
  const [errorAtSend, setErrorAtSend] = useState<string | undefined>(undefined);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const elapsed = now - bondStartedAt;
  const remainingMs = Math.max(0, fundingTimeoutMs - elapsed);
  const remainingSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;

  const bondUsd = bondSats > 0 && bsvPrice > 0
    ? (bondSats / 100_000_000) * bsvPrice
    : 0;

  const handleFund = useCallback(async () => {
    setError('');
    setErrorAtSend(errorMessage);
    setSending(true);
    try {
      await onRequestDeposit();
      // onRequestDeposit resolves as soon as the tx is handed to the server, before
      // the server has verified it. Stay disabled until myFunded flips or an error
      // arrives — a second click here would broadcast a second bond.
    } catch (e: any) {
      setError(e?.message || 'Failed to sign bond tx');
      setSending(false);
    }
  }, [onRequestDeposit, errorMessage]);

  // A server-side error that arrived after this attempt started re-enables the button;
  // the timer is a safety net in case nothing ever comes back.
  const isSending = sending && !(errorMessage && errorMessage !== errorAtSend);
  useEffect(() => {
    if (!sending) return;
    const t = setTimeout(() => setSending(false), 30_000);
    return () => clearTimeout(t);
  }, [sending]);

  return (
    <div className="funding-screen" style={styles.root}>
      <div style={styles.card}>
        <div style={styles.header}>
          <Shield size={22} />
          <h2 style={styles.title}>Deposit Bond</h2>
        </div>

        <p style={styles.subtitle}>
          Matched with <strong>{opponentName}</strong>. Both players must deposit
          a bond before the game begins.
        </p>

        <div style={styles.amountBox}>
          <Coins size={18} style={{ opacity: 0.75, marginRight: 6 }} />
          <span style={styles.amountSats}>{bondSats.toLocaleString()} sats</span>
          {bondUsd > 0 && <span style={styles.amountUsd}>≈ ${bondUsd.toFixed(2)}</span>}
        </div>
        <p style={styles.small}>
          Bond = 10 × hit amount ({hitSats.toLocaleString()} sats per hit). Unused
          bond is refunded at game end. Forfeit = entire bond lost.
        </p>

        <div style={styles.statusRow}>
          <StatusPill label="You" funded={myFunded} />
          <StatusPill label={opponentName} funded={opponentFunded} />
        </div>

        <div style={styles.timer}>
          <Hourglass size={14} style={{ marginRight: 4 }} />
          {remainingMs > 0 ? (
            <>Funding deadline: <strong>{mins}:{secs.toString().padStart(2, '0')}</strong></>
          ) : (
            <>Deadline expired — game will be cancelled</>
          )}
        </div>

        {(error || errorMessage) && (
          <div style={styles.error}>
            <AlertTriangle size={14} style={{ marginRight: 4 }} />
            {error || errorMessage}
          </div>
        )}

        <div style={styles.actions}>
          {!myFunded ? (
            <button
              onClick={handleFund}
              disabled={isSending || remainingMs <= 0}
              style={{
                ...styles.btnPrimary,
                ...(isSending || remainingMs <= 0 ? styles.btnDisabled : {}),
              }}
            >
              {isSending ? 'Submitting…' : 'Deposit Bond'}
            </button>
          ) : (
            <div style={styles.waitingBox}>
              <CheckCircle2 size={16} style={{ color: '#22c55e', marginRight: 6 }} />
              Your bond is in. Waiting for {opponentName}...
            </div>
          )}
          <button onClick={onCancel} style={styles.btnGhost}>
            Cancel Match
          </button>
        </div>

        <div style={styles.escrowInfo}>
          <div style={styles.escrowLabel}>Game Escrow</div>
          <code style={styles.escrowAddr}>{escrowAddress}</code>
        </div>
      </div>
    </div>
  );
}

function StatusPill({ label, funded }: { label: string; funded: boolean }) {
  return (
    <div style={{
      ...styles.statusPill,
      borderColor: funded ? 'rgba(34, 197, 94, 0.6)' : 'rgba(234, 179, 8, 0.4)',
      background: funded ? 'rgba(34, 197, 94, 0.12)' : 'rgba(234, 179, 8, 0.06)',
      color: funded ? '#86efac' : '#fde68a',
    }}>
      {funded ? <CheckCircle2 size={14} style={{ marginRight: 4 }} /> : <Hourglass size={14} style={{ marginRight: 4 }} />}
      <span>{label}: {funded ? 'Funded' : 'Pending'}</span>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  root: {
    position: 'fixed', inset: 0, zIndex: 50,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'rgba(0,0,0,0.72)', backdropFilter: 'blur(8px)',
    padding: 16,
  },
  card: {
    width: '100%', maxWidth: 460,
    background: 'linear-gradient(160deg, #15100a 0%, #0a0705 100%)',
    borderRadius: 16,
    border: '1px solid rgba(217, 119, 6, 0.35)',
    boxShadow: '0 20px 60px rgba(0,0,0,0.6)',
    padding: 24,
    color: '#fde68a',
  },
  header: {
    display: 'flex', alignItems: 'center', gap: 10,
    marginBottom: 8,
  },
  title: {
    margin: 0,
    fontSize: 18,
    letterSpacing: '0.2em',
    textTransform: 'uppercase',
    background: 'linear-gradient(to bottom, #fde68a, #f59e0b)',
    WebkitBackgroundClip: 'text',
    WebkitTextFillColor: 'transparent',
  },
  subtitle: {
    color: '#d4d4d8', fontSize: 13, margin: '4px 0 18px',
  },
  amountBox: {
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    gap: 10, padding: '14px 16px',
    background: 'rgba(0,0,0,0.35)',
    border: '1px solid rgba(217, 119, 6, 0.2)',
    borderRadius: 12,
    marginBottom: 8,
  },
  amountSats: {
    fontSize: 22, fontWeight: 700, color: '#fde68a',
    fontFamily: 'ui-monospace, monospace',
  },
  amountUsd: {
    fontSize: 12, color: '#a1a1aa', fontWeight: 500, letterSpacing: 1,
  },
  small: {
    color: '#a1a1aa', fontSize: 11, margin: '4px 0 16px', lineHeight: 1.5,
  },
  statusRow: {
    display: 'flex', gap: 8, marginBottom: 12,
  },
  statusPill: {
    flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
    padding: '8px 12px', borderRadius: 10,
    border: '1px solid transparent',
    fontSize: 11, fontWeight: 600, letterSpacing: 1, textTransform: 'uppercase',
  },
  timer: {
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: 11, color: '#a1a1aa', marginBottom: 14,
  },
  error: {
    display: 'flex', alignItems: 'center',
    fontSize: 12, color: '#fb7185',
    background: 'rgba(244, 63, 94, 0.08)',
    border: '1px solid rgba(244, 63, 94, 0.2)',
    padding: '8px 12px', borderRadius: 8, marginBottom: 12,
  },
  actions: {
    display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16,
  },
  btnPrimary: {
    padding: '12px 20px', borderRadius: 10,
    background: 'linear-gradient(to bottom, #fbbf24, #d97706)',
    color: '#1c1917', fontSize: 13, fontWeight: 700,
    letterSpacing: '0.15em', textTransform: 'uppercase',
    cursor: 'pointer', border: 'none',
  },
  btnDisabled: {
    opacity: 0.4, cursor: 'not-allowed',
  },
  btnGhost: {
    padding: '8px 14px', borderRadius: 8, background: 'transparent',
    border: '1px solid rgba(255,255,255,0.1)',
    color: '#a1a1aa', fontSize: 11, fontWeight: 500,
    cursor: 'pointer', letterSpacing: 1, textTransform: 'uppercase',
  },
  waitingBox: {
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    padding: '12px 16px', borderRadius: 10,
    background: 'rgba(34, 197, 94, 0.06)',
    border: '1px solid rgba(34, 197, 94, 0.2)',
    color: '#86efac', fontSize: 12, fontWeight: 600,
  },
  escrowInfo: {
    paddingTop: 12, borderTop: '1px solid rgba(255,255,255,0.06)',
  },
  escrowLabel: {
    fontSize: 9, letterSpacing: 1.5, textTransform: 'uppercase',
    color: '#71717a', marginBottom: 4,
  },
  escrowAddr: {
    display: 'block', fontSize: 10, color: '#a1a1aa',
    fontFamily: 'ui-monospace, monospace', wordBreak: 'break-all',
  },
};
