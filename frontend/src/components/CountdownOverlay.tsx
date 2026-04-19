// ============================================================================
// COUNTDOWN OVERLAY — big center digit during the last 10 seconds of turn
// Only visible on the active player's screen.
// ============================================================================

import React, { useEffect, useState } from 'react';

interface CountdownOverlayProps {
  secondsLeft: number | null;
}

export default function CountdownOverlay({ secondsLeft }: CountdownOverlayProps) {
  const [bumpKey, setBumpKey] = useState(0);

  useEffect(() => {
    if (secondsLeft !== null) setBumpKey(k => k + 1);
  }, [secondsLeft]);

  if (secondsLeft === null || secondsLeft <= 0 || secondsLeft > 10) return null;

  const danger = secondsLeft <= 3;
  const color = danger ? '#ef4444' : '#f59e0b';
  const glow = danger ? '0 0 60px rgba(239, 68, 68, 0.55)' : '0 0 42px rgba(245, 158, 11, 0.45)';

  return (
    <div style={{
      position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 60,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <div
        key={bumpKey}
        style={{
          fontSize: 'clamp(120px, 22vw, 280px)',
          fontWeight: 900,
          fontFamily: 'ui-monospace, "JetBrains Mono", monospace',
          color,
          textShadow: glow,
          WebkitTextStroke: `2px ${danger ? '#7f1d1d' : '#78350f'}`,
          lineHeight: 1,
          animation: 'countdown-pop 0.95s ease-out',
          userSelect: 'none',
        }}
      >
        {secondsLeft}
      </div>
      <style>{`
        @keyframes countdown-pop {
          0%   { transform: scale(0.4); opacity: 0; }
          30%  { transform: scale(1.2); opacity: 1; }
          60%  { transform: scale(1); }
          100% { transform: scale(1); opacity: 0.9; }
        }
      `}</style>
    </div>
  );
}
