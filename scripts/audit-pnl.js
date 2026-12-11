#!/usr/bin/env node
// Phase 0 audit: P&L ground-truth from arb-history.json.
// Read-only. Prints a report to stdout. Exits non-zero on unexpected data shape.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_PATH = path.resolve(__dirname, '..', 'arb-history.json');

function loadHistory() {
  const raw = fs.readFileSync(HISTORY_PATH, 'utf8');
  const data = JSON.parse(raw);
  if (!Array.isArray(data)) throw new Error('arb-history.json is not an array');
  return data;
}

function fmtUsd(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '   n/a  ';
  const s = (n >= 0 ? '+' : '') + n.toFixed(2);
  return s.padStart(8);
}

function fmtPct(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '  n/a ';
  return ((n >= 0 ? '+' : '') + (n * 100).toFixed(1) + '%').padStart(7);
}

function ymd(ms) {
  if (!ms) return 'unknown';
  const d = new Date(ms);
  return d.toISOString().slice(0, 10);
}

function realTradesOnly(entries) {
  return entries.filter(e => e.status !== 'simulated');
}

function sum(arr, fn = x => x) {
  return arr.reduce((s, e) => s + (Number(fn(e)) || 0), 0);
}

function groupBy(arr, keyFn) {
  const out = new Map();
  for (const e of arr) {
    const k = keyFn(e);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(e);
  }
  return out;
}

function section(title) {
  console.log('\n' + '═'.repeat(72));
  console.log('  ' + title);
  console.log('═'.repeat(72));
}

function summarizeStatuses(entries) {
  section('Status breakdown');
  const byStatus = groupBy(entries, e => e.status || 'none');
  console.log('  status           count    expected$    stake$ (P+K)');
  console.log('  ' + '─'.repeat(60));
  for (const [status, list] of [...byStatus.entries()].sort()) {
    const expected = sum(list, e => e.netProfitUsd);
    const stakeP = sum(list, e => e.stakePolyUsd);
    const stakeK = sum(list, e => e.stakeKalshiUsd);
    console.log(`  ${status.padEnd(16)} ${String(list.length).padStart(5)}  ${fmtUsd(expected)}   ${fmtUsd(stakeP)} / ${fmtUsd(stakeK)}`);
  }
}

function realizedVsExpectedClosedEarly(entries) {
  section('Closed-early: realized vs. expected P&L');
  const closed = entries.filter(e => e.status === 'closed-early');
  if (closed.length === 0) {
    console.log('  No closed-early entries.');
    return;
  }
  const expectedTotal = sum(closed, e => e.netProfitUsd);
  const realizedTotal = sum(closed, e => e.actualProfitUsd);
  const deltaTotal = realizedTotal - expectedTotal;
  const winners = closed.filter(e => Number(e.actualProfitUsd) > 0).length;
  const losers = closed.filter(e => Number(e.actualProfitUsd) < 0).length;
  const breakeven = closed.length - winners - losers;
  console.log(`  count:               ${closed.length}`);
  console.log(`  winners:             ${winners}`);
  console.log(`  losers:              ${losers}`);
  console.log(`  breakeven:           ${breakeven}`);
  console.log(`  expected P&L total:  ${fmtUsd(expectedTotal)}`);
  console.log(`  realized P&L total:  ${fmtUsd(realizedTotal)}`);
  console.log(`  delta (real-exp):    ${fmtUsd(deltaTotal)}   (${deltaTotal < 0 ? 'BLEEDING vs. plan' : 'better than plan'})`);
  console.log(`  avg expected/trade:  ${fmtUsd(expectedTotal / closed.length)}`);
  console.log(`  avg realized/trade:  ${fmtUsd(realizedTotal / closed.length)}`);

  // Worst 5 and best 5
  const sorted = [...closed].sort((a, b) => (a.actualProfitUsd || 0) - (b.actualProfitUsd || 0));
  const fmtRow = e => `    ${ymd(e.placedAt)}  ${e.gameKey.padEnd(8)} exp=${fmtUsd(e.netProfitUsd)} real=${fmtUsd(e.actualProfitUsd)} delta=${fmtUsd((e.actualProfitUsd || 0) - (e.netProfitUsd || 0))}`;
  console.log('\n  Worst 5:');
  sorted.slice(0, 5).forEach(e => console.log(fmtRow(e)));
  console.log('\n  Best 5:');
  sorted.slice(-5).reverse().forEach(e => console.log(fmtRow(e)));
}

function slippageClosedEarly(entries) {
  section('Closed-early: exit-price slippage');
  const closed = entries.filter(e => e.status === 'closed-early' && e.exitPolyPrice != null && e.exitKalshiCents != null);
  if (closed.length === 0) {
    console.log('  No closed-early entries with exit prices recorded.');
    return;
  }
  // For a strategy where you HOLD until prob >= 1, exit poly and exit kalshi sum should be >= 1.
  // Actual exit sum tells you how profitable the exit was.
  const exitSums = closed.map(e => (Number(e.exitPolyPrice) || 0) + (Number(e.exitKalshiCents) || 0) / 100);
  const entrySums = closed.map(e => (Number(e.polyPrice) || 0) + (Number(e.kalshiYesPriceCents) || 0) / 100);
  const avgExit = exitSums.reduce((a, b) => a + b, 0) / closed.length;
  const avgEntry = entrySums.reduce((a, b) => a + b, 0) / closed.length;
  console.log(`  avg entry prob sum:  ${avgEntry.toFixed(4)}   (below 1.0 = edge at entry)`);
  console.log(`  avg exit  prob sum:  ${avgExit.toFixed(4)}   (above 1.0 = profitable exit)`);
  console.log(`  avg spread captured: ${(avgExit - avgEntry).toFixed(4)}`);
  const belowOne = exitSums.filter(s => s < 1.0).length;
  console.log(`  exits below 1.0:     ${belowOne} / ${closed.length}  (these exited at a loss on price alone)`);
}

function byStrategy(entries) {
  section('By strategy label (closed-early only, realized P&L)');
  const closed = entries.filter(e => e.status === 'closed-early');
  const byLabel = groupBy(closed, e => e.strategyLabel || 'unknown');
  const rows = [...byLabel.entries()].map(([label, list]) => ({
    label,
    n: list.length,
    expected: sum(list, e => e.netProfitUsd),
    realized: sum(list, e => e.actualProfitUsd),
  }));
  rows.sort((a, b) => b.realized - a.realized);
  console.log('  label'.padEnd(56) + 'n   expected   realized');
  console.log('  ' + '─'.repeat(84));
  for (const r of rows) {
    console.log(`  ${r.label.slice(0, 54).padEnd(54)} ${String(r.n).padStart(3)}  ${fmtUsd(r.expected)}   ${fmtUsd(r.realized)}`);
  }
}

function byDay(entries) {
  section('By day (closed-early only)');
  const closed = entries.filter(e => e.status === 'closed-early');
  const byDate = groupBy(closed, e => ymd(e.placedAt));
  const rows = [...byDate.entries()].map(([date, list]) => ({
    date,
    n: list.length,
    expected: sum(list, e => e.netProfitUsd),
    realized: sum(list, e => e.actualProfitUsd),
  }));
  rows.sort((a, b) => a.date.localeCompare(b.date));
  console.log('  date          n   expected   realized   delta');
  console.log('  ' + '─'.repeat(54));
  let cumRealized = 0;
  for (const r of rows) {
    cumRealized += r.realized;
    console.log(`  ${r.date}  ${String(r.n).padStart(3)}  ${fmtUsd(r.expected)}   ${fmtUsd(r.realized)}   ${fmtUsd(r.realized - r.expected)}   (cum ${fmtUsd(cumRealized)})`);
  }
}

function unresolved(entries) {
  section('Unresolved / visibility gaps');
  const placed = entries.filter(e => e.status === 'placed');
  const soldEarly = entries.filter(e => e.status === 'sold-early');
  const settled = entries.filter(e => e.status === 'settled');

  const now = Date.now();
  const stalePlaced = placed.filter(e => now - (e.placedAt || 0) > 24 * 60 * 60 * 1000);

  console.log(`  status=placed:     ${placed.length}   (still open per history — of these, ${stalePlaced.length} are >24h old → likely orphaned or never updated)`);
  console.log(`  status=sold-early: ${soldEarly.length}   (no exit prices recorded → realized P&L UNKNOWN from history)`);
  console.log(`  status=settled:    ${settled.length}   (no outcome or payout recorded → realized P&L UNKNOWN from history)`);

  const settledStakeTotal = sum(settled, e => e.stakePolyUsd) + sum(settled, e => e.stakeKalshiUsd);
  const soldEarlyStakeTotal = sum(soldEarly, e => e.stakePolyUsd) + sum(soldEarly, e => e.stakeKalshiUsd);
  console.log(`\n  Total stake in unmeasurable outcomes:`);
  console.log(`    settled:    ${fmtUsd(settledStakeTotal)}   (expected ${fmtUsd(sum(settled, e => e.netProfitUsd))})`);
  console.log(`    sold-early: ${fmtUsd(soldEarlyStakeTotal)}  (expected ${fmtUsd(sum(soldEarly, e => e.netProfitUsd))})`);

  if (stalePlaced.length) {
    console.log('\n  Stale "placed" entries (>24h, likely orphaned):');
    for (const e of stalePlaced.slice(0, 10)) {
      console.log(`    ${ymd(e.placedAt)}  ${e.gameKey.padEnd(8)}  id=${e.id.slice(0, 8)}  expected=${fmtUsd(e.netProfitUsd)}`);
    }
    if (stalePlaced.length > 10) console.log(`    ... and ${stalePlaced.length - 10} more`);
  }
}

function criticalIncidents(entries) {
  section('Critical incidents (where fire-sale recovery likely fired)');
  // Heuristic: closed-early where actualProfitUsd is much worse than expected AND below -1.
  // These are the cases that are MOST LIKELY to have hit the hardcoded 0.01 sell-back or 0.99 buyback recovery paths.
  const closed = entries.filter(e => e.status === 'closed-early');
  const bad = closed.filter(e => {
    const delta = (Number(e.actualProfitUsd) || 0) - (Number(e.netProfitUsd) || 0);
    return delta < -1 || (Number(e.actualProfitUsd) || 0) < -1;
  });
  if (bad.length === 0) {
    console.log('  None found (no closed-early trades lost >$1 relative to plan).');
    return;
  }
  console.log(`  Found ${bad.length} suspicious exits.  Sum of loss: ${fmtUsd(sum(bad, e => (Number(e.actualProfitUsd) || 0) - (Number(e.netProfitUsd) || 0)))}`);
  console.log('  These are candidates for the hardcoded $0.01 / $0.99 recovery paths causing bleed.\n');
  console.log('  date          game      expected   realized   delta    exitPoly  exitKalC');
  console.log('  ' + '─'.repeat(70));
  bad.sort((a, b) => ((a.actualProfitUsd || 0) - (a.netProfitUsd || 0)) - ((b.actualProfitUsd || 0) - (b.netProfitUsd || 0)));
  for (const e of bad.slice(0, 20)) {
    const delta = (Number(e.actualProfitUsd) || 0) - (Number(e.netProfitUsd) || 0);
    console.log(`  ${ymd(e.placedAt)}  ${e.gameKey.padEnd(8)} ${fmtUsd(e.netProfitUsd)}   ${fmtUsd(e.actualProfitUsd)}  ${fmtUsd(delta)}    ${String(e.exitPolyPrice ?? 'n/a').padStart(5)}     ${String(e.exitKalshiCents ?? 'n/a').padStart(3)}`);
  }
  if (bad.length > 20) console.log(`  ... and ${bad.length - 20} more`);
}

function headline(allEntries, liveEntries) {
  section('Headline');
  // Measurable = any live entry with actualProfitUsd set (closed-early from live
  // exit data, or settled/sold-early/placed reconciled from final scores).
  const measurable = liveEntries.filter(e => Number.isFinite(Number(e.actualProfitUsd)));
  const fromLive = measurable.filter(e => e.status === 'closed-early');
  const fromReconcile = measurable.filter(e => e.status !== 'closed-early');
  const unmeasurable = liveEntries.filter(e => !Number.isFinite(Number(e.actualProfitUsd)));

  const realizedLive = sum(fromLive, e => e.actualProfitUsd);
  const realizedReconciled = sum(fromReconcile, e => e.actualProfitUsd);
  const realizedTotal = realizedLive + realizedReconciled;
  const expectedMeasurable = sum(measurable, e => e.netProfitUsd);

  console.log(`  Total entries in history:          ${allEntries.length}`);
  console.log(`  Simulated (excluded):              ${allEntries.length - liveEntries.length}`);
  console.log(`  Live trades:                       ${liveEntries.length}`);
  console.log('');
  console.log(`  Realized P&L (closed-early live):   ${fmtUsd(realizedLive)}    (${fromLive.length} entries)`);
  console.log(`  Realized P&L (reconciled):          ${fmtUsd(realizedReconciled)}    (${fromReconcile.length} entries)`);
  console.log(`  ─────────────────────────────────────────────`);
  console.log(`  TOTAL realized P&L:                 ${fmtUsd(realizedTotal)}    (${measurable.length} entries)`);
  console.log(`  Expected (same trades, at entry):   ${fmtUsd(expectedMeasurable)}`);
  console.log(`  Gap (realized - expected):          ${fmtUsd(realizedTotal - expectedMeasurable)}`);
  console.log('');
  console.log(`  Unmeasurable entries remaining:     ${unmeasurable.length}`);
}

function main() {
  console.log(`audit-pnl.js  —  source: ${HISTORY_PATH}`);
  const all = loadHistory();
  const live = realTradesOnly(all);
  headline(all, live);
  summarizeStatuses(live);
  realizedVsExpectedClosedEarly(live);
  slippageClosedEarly(live);
  criticalIncidents(live);
  byStrategy(live);
  byDay(live);
  unresolved(live);
  console.log('\n' + '═'.repeat(72));
  console.log('  Done. Note: settled + sold-early P&L requires pulling fill/settlement data');
  console.log('  from Kalshi portfolio + Polymarket data-api. Not in this file.');
  console.log('═'.repeat(72) + '\n');
}

main();
