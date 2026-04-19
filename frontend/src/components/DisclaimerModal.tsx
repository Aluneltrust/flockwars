// ============================================================================
// DISCLAIMER MODAL — shown once on first entry. Play at own risk, start small.
// ============================================================================

import React, { useEffect } from 'react';
import { AlertTriangle, ShieldAlert, Coins, X } from 'lucide-react';

interface DisclaimerModalProps {
  onAcknowledge: () => void;
}

const LOCAL_KEY = 'flockwars_disclaimer_ack_v1';

export function hasAcknowledgedDisclaimer(): boolean {
  try { return localStorage.getItem(LOCAL_KEY) === '1'; }
  catch { return false; }
}

export function markDisclaimerAcknowledged(): void {
  try { localStorage.setItem(LOCAL_KEY, '1'); } catch { /* noop */ }
}

export default function DisclaimerModal({ onAcknowledge }: DisclaimerModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { /* do nothing - must acknowledge */ } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const accept = () => {
    markDisclaimerAcknowledged();
    onAcknowledge();
  };

  return (
    <div style={styles.root}>
      <div style={styles.card}>
        <div style={styles.header}>
          <AlertTriangle size={22} />
          <h2 style={styles.title}>Play at Your Own Risk</h2>
        </div>

        <div style={styles.body}>
          <Item icon={<Coins size={16} />} text={
            <>
              Flock Wars is played with <strong>real BSV</strong>. Bonds deposited into
              the game escrow can be lost based on game outcome.
            </>
          } />
          <Item icon={<ShieldAlert size={16} />} text={
            <>
              Forfeiting, disconnecting beyond the 2-minute grace period, or letting
              the funding deadline expire means losing the <strong>entire bond</strong>.
            </>
          } />
          <Item icon={<AlertTriangle size={16} />} text={
            <>
              <strong>Start with the smallest stakes</strong> (Penny or Nickel tier) until
              you're comfortable with the mechanics. Only play with amounts you can
              afford to lose.
            </>
          } />
        </div>

        <p style={styles.legalLine}>
          By playing, you accept the platform Terms of Service and Privacy Policy.
          No warranties on uptime, fairness, or payout timing.
        </p>

        <button onClick={accept} style={styles.btn}>
          I Understand — Let Me Play
        </button>
      </div>
    </div>
  );
}

function Item({ icon, text }: { icon: React.ReactNode; text: React.ReactNode }) {
  return (
    <div style={styles.item}>
      <span style={styles.itemIcon}>{icon}</span>
      <span style={styles.itemText}>{text}</span>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  root: {
    position: 'fixed', inset: 0, zIndex: 200,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'rgba(0, 0, 0, 0.8)', backdropFilter: 'blur(10px)',
    padding: 16,
  },
  card: {
    width: '100%', maxWidth: 440,
    background: 'linear-gradient(160deg, #15100a 0%, #0a0705 100%)',
    borderRadius: 16,
    border: '1px solid rgba(245, 158, 11, 0.35)',
    boxShadow: '0 20px 60px rgba(0,0,0,0.6)',
    padding: 24,
    color: '#fde68a',
  },
  header: {
    display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16,
  },
  title: {
    margin: 0, fontSize: 16, letterSpacing: '0.22em', textTransform: 'uppercase',
    background: 'linear-gradient(to bottom, #fde68a, #f59e0b)',
    WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent',
  },
  body: { display: 'flex', flexDirection: 'column', gap: 12, marginBottom: 16 },
  item: {
    display: 'flex', gap: 10, padding: '10px 12px',
    background: 'rgba(0,0,0,0.3)',
    border: '1px solid rgba(255,255,255,0.05)', borderRadius: 10,
  },
  itemIcon: {
    color: '#fbbf24', flexShrink: 0, marginTop: 1,
  },
  itemText: {
    fontSize: 12, lineHeight: 1.6, color: '#d4d4d8',
  },
  legalLine: {
    fontSize: 10, color: '#71717a', textAlign: 'center', margin: '14px 0',
    lineHeight: 1.5,
  },
  btn: {
    width: '100%', padding: '12px 20px', borderRadius: 10,
    background: 'linear-gradient(to bottom, #fbbf24, #d97706)',
    color: '#1c1917', fontSize: 13, fontWeight: 700,
    letterSpacing: '0.15em', textTransform: 'uppercase',
    cursor: 'pointer', border: 'none',
  },
};
