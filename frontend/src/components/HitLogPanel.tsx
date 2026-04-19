// ============================================================================
// HIT LOG PANEL — scrollable feed of all shots: shooter → result → sats
// ============================================================================

import React, { useEffect, useRef } from 'react';
import { HitLogEntry, PlayerRole } from '../hooks/useMultiplayer';
import { Target, CircleDot, X } from 'lucide-react';

interface HitLogPanelProps {
  log: HitLogEntry[];
  myRole: PlayerRole;
  myName: string;
  opponentName: string;
}

export default function HitLogPanel({ log, myRole, myName, opponentName }: HitLogPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to newest entry
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [log.length]);

  return (
    <div style={styles.root}>
      <div style={styles.header}>
        <Target size={12} />
        <span>Hit Log</span>
        <span style={styles.count}>{log.length}</span>
      </div>
      <div ref={scrollRef} style={styles.list}>
        {log.length === 0 ? (
          <div style={styles.empty}>No shots fired yet.</div>
        ) : (
          log.map((e, i) => {
            const isMine = e.shooter === myRole;
            const name = isMine ? myName : opponentName;
            const hit = e.result === 'hit';
            return (
              <div key={i} style={styles.row}>
                <span style={{ ...styles.icon, color: hit ? '#fb7185' : '#a1a1aa' }}>
                  {hit ? <CircleDot size={12} /> : <X size={12} />}
                </span>
                <span style={{ ...styles.shooter, color: isMine ? '#fde68a' : '#a5b4fc' }}>
                  {name || (isMine ? 'You' : 'Opp')}
                </span>
                <span style={styles.pos}>r{e.row}c{e.col}</span>
                <span style={{
                  ...styles.result,
                  color: hit ? '#fb7185' : '#71717a',
                }}>
                  {hit ? 'HIT' : 'miss'}
                </span>
                {hit && (
                  <span style={styles.sats}>
                    {e.satsCharged.toLocaleString()}
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex', flexDirection: 'column',
    width: 260, maxWidth: '100%',
    background: 'rgba(0, 0, 0, 0.6)',
    border: '1px solid rgba(245, 158, 11, 0.2)',
    borderRadius: 10,
    fontSize: 11,
    color: '#d4d4d8',
  },
  header: {
    display: 'flex', alignItems: 'center', gap: 6,
    padding: '8px 10px',
    borderBottom: '1px solid rgba(255,255,255,0.05)',
    color: '#fde68a',
    fontSize: 10, letterSpacing: 1.5, textTransform: 'uppercase',
    fontWeight: 600,
  },
  count: {
    marginLeft: 'auto',
    padding: '2px 6px',
    background: 'rgba(245, 158, 11, 0.1)',
    border: '1px solid rgba(245, 158, 11, 0.3)',
    borderRadius: 6,
    color: '#fbbf24',
    fontSize: 10,
  },
  list: {
    maxHeight: 240, overflowY: 'auto',
    padding: '4px 0',
  },
  empty: {
    padding: '14px 10px', textAlign: 'center', color: '#52525b',
    fontSize: 10, fontStyle: 'italic',
  },
  row: {
    display: 'grid',
    gridTemplateColumns: '18px 1fr auto auto auto',
    alignItems: 'center', gap: 6,
    padding: '4px 10px',
    borderBottom: '1px solid rgba(255,255,255,0.02)',
    fontFamily: 'ui-monospace, monospace',
    fontSize: 10,
  },
  icon: { display: 'flex', alignItems: 'center' },
  shooter: { fontWeight: 600 },
  pos: { color: '#71717a', fontSize: 9 },
  result: { fontWeight: 600, letterSpacing: 0.5 },
  sats: { color: '#fbbf24', fontWeight: 600, fontSize: 10 },
};
