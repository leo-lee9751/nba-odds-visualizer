// Shared settlement/reconciliation helpers.
// Used by scripts/reconcile-history.js (batch) and server.js (runtime).
//
// Fetches the NBA season schedule (historical + future games with final scores
// once played) and computes realized P&L for arb entries that have settled.

const NBA_SCHEDULE_URL = 'https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json';
const KALSHI_TAKER_FEE = 0.07; // matches server.js:1252

const SCHEDULE_TTL_MS = 30 * 60 * 1000; // 30-min cache
let scheduleIndex = null;
let scheduleFetchedAt = 0;

/**
 * Fetch + cache the NBA schedule, indexed by "{away}-{home}" -> games[].
 * @param {Function} [fetchImpl] - Optional fetch override (use node-fetch in server.js, native in scripts).
 */
export async function loadSchedule(fetchImpl = globalThis.fetch) {
  if (scheduleIndex && Date.now() - scheduleFetchedAt < SCHEDULE_TTL_MS) {
    return scheduleIndex;
  }
  const res = await fetchImpl(NBA_SCHEDULE_URL);
  const j = await res.json();
  const index = new Map();
  for (const day of j?.leagueSchedule?.gameDates || []) {
    for (const g of day.games || []) {
      const away = g.awayTeam?.teamTricode;
      const home = g.homeTeam?.teamTricode;
      if (!away || !home) continue;
      const key = `${away}-${home}`;
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({
        gameId: g.gameId,
        gameDateUtc: g.gameDateTimeUTC ? new Date(g.gameDateTimeUTC).getTime() : null,
        gameStatusText: g.gameStatusText || '',
        awayScore: g.awayTeam?.score,
        homeScore: g.homeTeam?.score,
      });
    }
  }
  scheduleIndex = index;
  scheduleFetchedAt = Date.now();
  return index;
}

/**
 * Find the final score for a game closest to placedAtMs. Returns
 * { found: false, reason } if the game isn't final yet.
 */
export async function findFinalScore(placedAtMs, awayTeam, homeTeam, fetchImpl) {
  const index = await loadSchedule(fetchImpl);
  const games = index.get(`${awayTeam}-${homeTeam}`) || [];
  if (games.length === 0) return { found: false, reason: 'matchup not on schedule' };

  let best = null;
  let bestDelta = Infinity;
  for (const g of games) {
    if (g.gameDateUtc == null) continue;
    const delta = Math.abs(g.gameDateUtc - placedAtMs);
    if (delta < bestDelta) { bestDelta = delta; best = g; }
  }
  if (!best) return { found: false, reason: 'no game with valid date' };
  if (bestDelta > 48 * 60 * 60 * 1000) {
    return { found: false, reason: `closest game is ${(bestDelta / 3600000).toFixed(1)}h away` };
  }
  const status = (best.gameStatusText || '').toLowerCase();
  if (!status.includes('final')) {
    return { found: false, reason: `status: ${best.gameStatusText || 'unknown'}` };
  }
  const awayScore = Number(best.awayScore);
  const homeScore = Number(best.homeScore);
  if (!Number.isFinite(awayScore) || !Number.isFinite(homeScore) || (awayScore === 0 && homeScore === 0)) {
    return { found: false, reason: 'scores missing' };
  }
  return {
    found: true,
    winner: awayScore > homeScore ? 'away' : 'home',
    awayScore, homeScore,
    gameId: best.gameId,
  };
}

/**
 * Parse strategy label to determine which side is on which venue.
 * "Home (TOR) on Poly, Away (MIA) on Kalshi" -> { polySide: 'home', kalshiSide: 'away' }
 */
export function parseStrategyLegs(entry) {
  const label = entry.strategyLabel || '';
  const polyMatch = label.match(/(Home|Away)\s*\(([A-Z]+)\)\s*on\s*Poly/i);
  const kalMatch = label.match(/(Home|Away)\s*\(([A-Z]+)\)\s*on\s*Kalshi/i);
  if (polyMatch && kalMatch) {
    return { polySide: polyMatch[1].toLowerCase(), kalshiSide: kalMatch[1].toLowerCase() };
  }
  // Fallback: strategy=1 -> home on poly; strategy=2 -> away on poly.
  if (entry.strategy === 1) return { polySide: 'home', kalshiSide: 'away' };
  if (entry.strategy === 2) return { polySide: 'away', kalshiSide: 'home' };
  return null;
}

/**
 * Compute realized P&L at settlement, given the winning side.
 * Uses the same Kalshi fee model as the live engine.
 */
export function computeSettledPnL(entry, winner) {
  const legs = parseStrategyLegs(entry);
  if (!legs) return { error: 'cannot parse legs', realizedPnL: null };

  const stakePolyUsd = Number(entry.stakePolyUsd) || 0;
  const stakeKalshiUsd = Number(entry.stakeKalshiUsd) || 0;
  const polyPrice = Number(entry.polyPrice) || 0;
  const kalPrice = (Number(entry.kalshiYesPriceCents) || 0) / 100;

  // Older entries may be missing share/count — derive from stake + price.
  let polyShares = Number(entry.polyShares);
  if (!Number.isFinite(polyShares) || polyShares <= 0) {
    polyShares = polyPrice > 0 ? Math.max(1, Math.floor(stakePolyUsd / Math.max(0.01, polyPrice))) : 0;
  }
  let kalCount = Number(entry.kalshiCount);
  if (!Number.isFinite(kalCount) || kalCount <= 0) {
    kalCount = kalPrice > 0 ? Math.max(1, Math.round(stakeKalshiUsd / kalPrice)) : 0;
  }

  const kalshiEntryFee = KALSHI_TAKER_FEE * kalCount * kalPrice * (1 - kalPrice);

  const polyWon = legs.polySide === winner;
  const kalshiWon = legs.kalshiSide === winner;

  const polyPayoff = polyWon ? polyShares * 1 : 0;
  const kalshiPayoff = kalshiWon ? kalCount * 1 : 0;

  const polyPnL = polyPayoff - stakePolyUsd;
  const kalshiPnL = kalshiPayoff - stakeKalshiUsd - kalshiEntryFee;

  const round2 = n => Math.round(n * 100) / 100;
  return {
    polyWon, kalshiWon,
    polyPnL: round2(polyPnL),
    kalshiPnL: round2(kalshiPnL),
    kalshiEntryFee: round2(kalshiEntryFee),
    realizedPnL: round2(polyPnL + kalshiPnL),
  };
}

/**
 * Given a history entry, try to compute the fields that would be written if
 * the game has settled. Returns null if the game isn't final yet.
 * @returns {Object|null} - fields to merge onto the entry, or null.
 */
export async function reconcileEntry(entry, fetchImpl) {
  const score = await findFinalScore(entry.placedAt, entry.awayTeam, entry.homeTeam, fetchImpl);
  if (!score.found) return null;
  const pnl = computeSettledPnL(entry, score.winner);
  if (pnl.error) return null;
  return {
    reconciledAt: Date.now(),
    winner: score.winner,
    awayScore: score.awayScore,
    homeScore: score.homeScore,
    polyWon: pnl.polyWon,
    kalshiWon: pnl.kalshiWon,
    actualProfitUsd: pnl.realizedPnL,
    reconciledPolyPnL: pnl.polyPnL,
    reconciledKalshiPnL: pnl.kalshiPnL,
    reconciledKalshiFee: pnl.kalshiEntryFee,
  };
}
