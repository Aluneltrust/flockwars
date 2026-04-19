// ============================================================================
// GAME CONSTANTS — Single source of truth
// ============================================================================

export const MAX_SHEEP = 10;

// ============================================================================
// STAKE TIERS — costs in cents, converted to sats at runtime
// Only hitCents is charged. Misses are free. Each player deposits an upfront
// bond of MAX_SHEEP × hitCents to escrow — this covers their maximum possible
// hit liability. Server debits the bond internally on each hit (no tx).
// ============================================================================

export interface StakeTierDef {
  tier: number;        // ID (1, 5, 10, 25, 50, 100)
  name: string;
  hitCents: number;    // debited from defender's bond on hit
}

export const STAKE_TIERS: StakeTierDef[] = [
  { tier: 1,   name: 'Penny',    hitCents: 1   },
  { tier: 5,   name: 'Nickel',   hitCents: 5   },
  { tier: 10,  name: 'Dime',     hitCents: 10  },
  { tier: 25,  name: 'Quarter',  hitCents: 25  },
  { tier: 50,  name: 'Half',     hitCents: 50  },
  { tier: 100, name: 'Dollar',   hitCents: 100 },
];

export function getTierByValue(tier: number): StakeTierDef | undefined {
  return STAKE_TIERS.find(t => t.tier === tier);
}

// ============================================================================
// PRICE CONVERSION
// ============================================================================

export function centsToSats(cents: number, bsvPriceUsd: number): number {
  if (bsvPriceUsd <= 0) throw new Error('Invalid BSV price');
  const dollars = cents / 100;
  const bsv = dollars / bsvPriceUsd;
  return Math.ceil(bsv * 100_000_000);
}

// ============================================================================
// BOND CALCULATION — worst-case hit liability per player
// ============================================================================

export function getHitBondCents(tier: StakeTierDef): number {
  return MAX_SHEEP * tier.hitCents;
}

export function getHitBondSats(tier: StakeTierDef, bsvPriceUsd: number): number {
  return centsToSats(getHitBondCents(tier), bsvPriceUsd);
}

// Player needs bond + small fee buffer
export function getMinBalanceCents(tier: StakeTierDef): number {
  return Math.ceil(getHitBondCents(tier) * 1.05); // 5% for tx fee
}

export function getMinBalanceSats(tier: StakeTierDef, bsvPriceUsd: number): number {
  return centsToSats(getMinBalanceCents(tier), bsvPriceUsd);
}

// ============================================================================
// ARENA GEOMETRY (Hex grid — 37 cells)
// ============================================================================

export const ARENA_ROWS = [0, 1, 2, 3, 4, 5, 6];
export const ARENA_COLS: Record<number, number[]> = {
  0: [3, 4, 5, 6],
  1: [2, 3, 4, 5, 6],
  2: [1, 2, 3, 4, 5, 6],
  3: [0, 1, 2, 3, 4, 5, 6],
  4: [1, 2, 3, 4, 5, 6],
  5: [2, 3, 4, 5, 6],
  6: [3, 4, 5, 6],
};

export function isValidCell(row: number, col: number): boolean {
  if (row < 0 || row > 6) return false;
  const cols = ARENA_COLS[row];
  return cols !== undefined && cols.includes(col);
}

export const getHexNeighbors = (row: number, col: number): [number, number][] => {
  const isEvenRow = row % 2 === 0;
  if (isEvenRow) {
    return [
      [row - 1, col - 1], [row - 1, col],
      [row, col - 1], [row, col + 1],
      [row + 1, col - 1], [row + 1, col],
    ];
  } else {
    return [
      [row - 1, col], [row - 1, col + 1],
      [row, col - 1], [row, col + 1],
      [row + 1, col], [row + 1, col + 1],
    ];
  }
};

export function cellKey(row: number, col: number): string {
  return `${row}-${col}`;
}

// ============================================================================
// HERD VALIDATION — connected components of sizes [1, 2, 3, 4]
// ============================================================================

export const HERD_SIZES = [1, 2, 3, 4];

export function validateSheepPositions(
  positions: { row: number; col: number }[]
): { valid: boolean; error?: string } {
  if (positions.length !== MAX_SHEEP) {
    return { valid: false, error: `Need ${MAX_SHEEP} sheep, got ${positions.length}` };
  }

  for (const p of positions) {
    if (!isValidCell(p.row, p.col)) {
      return { valid: false, error: `Invalid cell: ${p.row}-${p.col}` };
    }
  }

  const keys = new Set(positions.map(p => cellKey(p.row, p.col)));
  if (keys.size !== positions.length) {
    return { valid: false, error: 'Duplicate positions' };
  }

  return { valid: true };
}
