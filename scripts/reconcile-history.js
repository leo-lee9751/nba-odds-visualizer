#!/usr/bin/env node
// Phase 0.5 reconciliation: retroactively fill in realized P&L on arb-history.json
// entries that have status in {settled, sold-early, placed >1h} but no actualProfitUsd.
//
// Uses scripts/lib/settlement.js (shared with server.js runtime reconciliation).
//
// Usage:
//   node scripts/reconcile-history.js            # dry run, print only
//   node scripts/reconcile-history.js --write    # write back to arb-history.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileEntry } from './lib/settlement.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_PATH = path.resolve(__dirname, '..', 'arb-history.json');
const WRITE = process.argv.includes('--write');

async function main() {
  const history = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
  const now = Date.now();

  const targets = history.filter(e => {
    if (e.status === 'simulated') return false;
    if (e.status === 'closed-early') return false;
    if (Number.isFinite(Number(e.actualProfitUsd))) return false;
    if (e.status === 'placed' && now - (e.placedAt || 0) < 60 * 60 * 1000) return false;
    return true;
  });

  console.log(`Found ${targets.length} unresolved entries to reconcile.\n`);

  const updates = new Map();
  let resolved = 0, unresolved = 0, realizedTotal = 0;

  for (const entry of targets) {
    const tag = `${ymd(entry.placedAt)}  ${entry.gameKey.padEnd(8)}  [${(entry.status || '').padEnd(11)}]`;
    const fields = await reconcileEntry(entry);
    if (!fields) {
      console.log(`${tag}  SKIP (game not final yet or not on schedule)`);
      unresolved++;
      continue;
    }
    const expected = Number(entry.netProfitUsd) || 0;
    realizedTotal += fields.actualProfitUsd;
    console.log(
      `${tag}  expected=${fmt(expected)}  realized=${fmt(fields.actualProfitUsd)}  ` +
      `winner=${fields.winner}  poly${fields.polyWon ? '✓' : '✗'} kal${fields.kalshiWon ? '✓' : '✗'}  ` +
      `${fields.awayScore}-${fields.homeScore}`
    );
    updates.set(entry.id, { ...fields, reconciledBy: 'scripts/reconcile-history.js' });
    resolved++;
  }

  console.log('\n' + '═'.repeat(72));
  console.log(`  Reconciled:     ${resolved} entries`);
  console.log(`  Unresolvable:   ${unresolved} entries`);
  console.log(`  Realized P&L from reconciled entries: ${fmt(realizedTotal)}`);
  console.log('═'.repeat(72));

  if (!WRITE) {
    console.log(`\n(dry run) Re-run with --write to persist ${updates.size} updates to arb-history.json`);
    return;
  }

  for (const e of history) {
    const u = updates.get(e.id);
    if (u) Object.assign(e, u);
  }
  fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2));
  console.log(`\n✓ Wrote ${updates.size} updates to ${HISTORY_PATH}`);
}

function ymd(ms) { return ms ? new Date(ms).toISOString().slice(0, 10) : 'unknown   '; }
function fmt(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '   n/a  ';
  return ((n >= 0 ? '+' : '') + Number(n).toFixed(2)).padStart(7);
}

main().catch(e => { console.error(e); process.exit(1); });
