import express from 'express';
import cors from 'cors';
import session from 'express-session';
import fetch from 'node-fetch';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), { etag: false, lastModified: false, setHeaders: (res) => res.set('Cache-Control', 'no-store') }));
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'nba-odds-dev-secret-change-in-production',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, maxAge: 24 * 60 * 60 * 1000 },
  })
);

const fetchOptions = {
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Origin': 'https://www.nba.com',
    'Referer': 'https://www.nba.com/',
    'Connection': 'keep-alive',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-site',
  },
};

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Today's scoreboard (live/final scores) + upcoming (next 7 days) from schedule
const NBA_SCHEDULE_URL = 'https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json';
const NBA_SCOREBOARD_URL = 'https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json';
const UPCOMING_DAYS = 7;

function scoreboardGameToEntry(g, dateStr) {
  const awayTeam = g.awayTeam?.teamTricode || 'AWAY';
  const homeTeam = g.homeTeam?.teamTricode || 'HOME';
  return {
    id: g.gameId,
    awayTeam,
    homeTeam,
    startDate: g.gameTimeUTC || dateStr,
    gameStatusText: g.gameStatusText || '',
    awayScore: g.awayTeam?.score,
    homeScore: g.homeTeam?.score,
    url: `https://www.nba.com/game/${awayTeam}-vs-${homeTeam}-${g.gameId}`,
  };
}

app.get('/api/nba/upcoming', async (req, res) => {
  try {
    const now = new Date();
    const cutoff = new Date(now.getTime() + UPCOMING_DAYS * 24 * 60 * 60 * 1000);
    const pastCutoff = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000); // include last 2 days
    const byKey = new Map();

    // 1. Scoreboard for "today" and "yesterday" so we get final scores for recent games
    const datesToFetch = [];
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    datesToFetch.push(today.toISOString().slice(0, 10));
    datesToFetch.push(yesterday.toISOString().slice(0, 10));
    for (const dateStr of datesToFetch) {
      try {
        const sbRes = await fetch(`${NBA_SCOREBOARD_URL}?t=${Date.now()}&gameDate=${dateStr}`, fetchOptions);
        const sb = await sbRes.json();
        const boardDate = sb?.scoreboard?.gameDate || dateStr;
        for (const g of sb?.scoreboard?.games || []) {
          const awayTeam = g.awayTeam?.teamTricode || 'AWAY';
          const homeTeam = g.homeTeam?.teamTricode || 'HOME';
          const key = `${awayTeam}-${homeTeam}`;
          const entry = scoreboardGameToEntry(g, g.gameTimeUTC || boardDate);
          byKey.set(key, entry);
        }
      } catch (e) {
        console.warn('Scoreboard fetch for', dateStr, 'failed:', e.message);
      }
    }

    // 2. Schedule: add future (next 7 days) and recent past (last 2 days) so we have all visible games
    const schedRes = await fetch(NBA_SCHEDULE_URL, fetchOptions);
    const data = await schedRes.json();
    const gameDates = data?.leagueSchedule?.gameDates || [];
    for (const day of gameDates) {
      for (const g of day.games || []) {
        const gameTime = g.gameDateTimeUTC ? new Date(g.gameDateTimeUTC) : null;
        if (!gameTime) continue;
        const isFuture = gameTime >= now && gameTime <= cutoff;
        const isRecentPast = gameTime < now && gameTime >= pastCutoff;
        if (!isFuture && !isRecentPast) continue;
        const awayTeam = g.awayTeam?.teamTricode || 'AWAY';
        const homeTeam = g.homeTeam?.teamTricode || 'HOME';
        const key = `${awayTeam}-${homeTeam}`;
        if (!byKey.has(key)) {
          const et = g.gameEt || g.gameDateTimeEst;
          const startDate = et
            ? et.trim().replace(/Z$/i, '').replace(/[+-]\d{2}:?\d{2}$/, '') + '-04:00'
            : g.gameDateTimeUTC;
          byKey.set(key, {
            id: g.gameId,
            awayTeam,
            homeTeam,
            startDate: startDate || g.gameDateTimeUTC,
            gameStatusText: g.gameStatusText || '',
            url: `https://www.nba.com/game/${awayTeam}-vs-${homeTeam}-${g.gameId}`,
          });
        }
      }
    }

    const games = Array.from(byKey.values()).sort((a, b) => new Date(a.startDate) - new Date(b.startDate));
    res.json({ games });
  } catch (err) {
    console.error('NBA upcoming error:', err.message);
    res.status(500).json({ error: err.message, games: [] });
  }
});

// Live games (in progress, not final)
app.get('/api/nba/live', async (req, res) => {
  try {
    const now = new Date();
    const live = [];
    for (const date of [now, new Date(now.getTime() - 24 * 60 * 60 * 1000)]) {
      const dateStr = date.toISOString().slice(0, 10);
      const sbRes = await fetch(
        `${NBA_SCOREBOARD_URL}?t=${Date.now()}&gameDate=${dateStr}`,
        fetchOptions
      );
      const sb = await sbRes.json();
      for (const g of sb?.scoreboard?.games || []) {
        const startTime = g.gameTimeUTC ? new Date(g.gameTimeUTC) : null;
        const hasStarted = startTime && startTime.getTime() < now.getTime();
        const status = (g.gameStatusText || '').toLowerCase();
        const isFinal = status.includes('final');
        if (hasStarted && !isFinal) {
          live.push({
            awayTeam: g.awayTeam?.teamTricode || 'AWAY',
            homeTeam: g.homeTeam?.teamTricode || 'HOME',
            awayScore: g.awayTeam?.score ?? 0,
            homeScore: g.homeTeam?.score ?? 0,
            gameStatusText: g.gameStatusText || '',
            period: g.period,
            url: `https://www.nba.com/game/${g.awayTeam?.teamTricode || 'AWAY'}-vs-${g.homeTeam?.teamTricode || 'HOME'}-${g.gameId}`,
          });
        }
      }
    }
    res.json({ games: live });
  } catch (err) {
    console.error('NBA live error:', err.message);
    res.status(500).json({ error: err.message, games: [] });
  }
});

// Polymarket NBA tag_id: 745 (from sports metadata - NBA sport has tags "1,745,100639")
const POLYMARKET_NBA_TAG = '745';

// Kalshi API - try demo first (sports may be on production only)
const KALSHI_BASE = 'https://demo-api.kalshi.co/trade-api/v2';

function buildGameWithScores(nbaGame, id, homeTeam, awayTeam, homeOdds, awayOdds, startDate, url, betting = null) {
  const game = {
    id,
    homeTeam,
    awayTeam,
    homeOdds,
    awayOdds,
    startDate,
    url,
    awayScore: nbaGame?.awayTeam?.score,
    homeScore: nbaGame?.homeTeam?.score,
    gameStatusText: nbaGame?.gameStatusText || '',
    period: nbaGame?.period,
  };
  if (betting) Object.assign(game, betting);
  return game;
}

// Parse outcomePrices - Polymarket returns JSON string "[\"0.45\",\"0.55\"]" or "0.45,0.55"
function parseOutcomePrices(val) {
  if (!val) return [0.5, 0.5];
  const s = String(val).trim();
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      return arr.map((p) => parseFloat(p) || 0.5);
    } catch {
      return [0.5, 0.5];
    }
  }
  return s.split(',').map((p) => parseFloat(String(p).trim()) || 0.5);
}

function parseOutcomes(val) {
  if (!val) return [];
  const s = String(val).trim();
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      return arr.map((x) => String(x).trim());
    } catch {
      return [];
    }
  }
  return [];
}

// Normalize a Polymarket CLOB token ID to digits-only (handles stringified JSON array or stray quotes/brackets)
function normalizePolyTokenId(val) {
  if (val == null) return '';
  if (Array.isArray(val)) return normalizePolyTokenId(val[0]);
  let s = String(val).trim();
  try {
    if (s.startsWith('[')) {
      const arr = JSON.parse(s);
      return Array.isArray(arr) && arr[0] != null ? normalizePolyTokenId(arr[0]) : s.replace(/\D/g, '');
    }
  } catch (_) {}
  return s.replace(/\D/g, '') || s;
}

// Extract [awayToken, homeToken] from market or event; Gamma API can use clobTokenIds, tokens, or one token per market in multi-outcome events
function parseMarketTokenIds(market, event, awayTeam, homeTeam) {
  let tokenIds = market?.clobTokenIds ?? market?.tokens;
  if (typeof tokenIds === 'string') {
    try {
      if (tokenIds.trim().startsWith('[')) tokenIds = JSON.parse(tokenIds);
      else tokenIds = tokenIds.split(',').map((s) => s.trim()).filter(Boolean);
    } catch (_) {
      tokenIds = tokenIds.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  if (Array.isArray(tokenIds) && tokenIds.length >= 2) {
    return [normalizePolyTokenId(tokenIds[0]), normalizePolyTokenId(tokenIds[1])].filter(Boolean);
  }
  const markets = event?.markets || [];
  let awayToken = null;
  let homeToken = null;
  for (const m of markets) {
    const title = (m.groupItemTitle || m.question || m.title || '').toLowerCase();
    if (/spread|total|over|under|points|margin|o\/u/i.test(title)) continue;
    const ids = m?.clobTokenIds ?? m?.tokens;
    let arr = Array.isArray(ids) ? ids : [];
    if (typeof ids === 'string') {
      try {
        arr = ids.trim().startsWith('[') ? JSON.parse(ids) : ids.split(',').map((s) => s.trim()).filter(Boolean);
      } catch (_) {
        arr = ids.split(',').map((s) => s.trim()).filter(Boolean);
      }
    }
    if (arr.length === 0) continue;
    const firstToken = normalizePolyTokenId(arr[0]);
    if (!firstToken) continue;
    const titleUpper = (m.groupItemTitle || m.question || m.title || '').toUpperCase();
    if (titleUpper.includes(String(awayTeam).toUpperCase()) && !titleUpper.includes(String(homeTeam).toUpperCase())) awayToken = firstToken;
    else if (titleUpper.includes(String(homeTeam).toUpperCase()) && !titleUpper.includes(String(awayTeam).toUpperCase())) homeToken = firstToken;
    else if (!awayToken) awayToken = firstToken;
    else if (!homeToken) homeToken = firstToken;
    if (awayToken && homeToken) return [awayToken, homeToken];
  }
  return [];
}

// Pick the moneyline market (who wins), not spread or total
function findMoneylineMarket(markets) {
  const skip = /spread|total|over|under|points|margin|o\/u|by\s+\d+\.?\d*\s*points?/i;
  for (const m of markets || []) {
    const title = (m.groupItemTitle || m.question || m.title || '').toLowerCase();
    if (skip.test(title)) continue;
    if ((m.outcomePrices || m.outcome_prices) && (title.includes('win') || title.includes('moneyline') || title.includes(' vs ') || (m.outcomes && !skip.test(String(m.outcomes))))) return m;
  }
  return markets?.find((m) => m.outcomePrices || m.outcome_prices) || markets?.[0];
}

// Map outcome labels to away/home price using event.teams and slug (away = first in slug, home = second)
function mapPricesToAwayHome(prices, outcomes, event, awayAbbr, homeAbbr) {
  if (!prices?.length || prices.length < 2) return { awayOdds: 0.5, homeOdds: 0.5 };
  const away = String(awayAbbr).toUpperCase();
  const home = String(homeAbbr).toUpperCase();
  const teams = event?.teams || [];
  const teamToSide = new Map();
  if (teams.length >= 1) {
    const t0 = teams[0];
    if (t0?.abbreviation) teamToSide.set(String(t0.abbreviation).toUpperCase(), 'away');
    if (t0?.name) teamToSide.set(String(t0.name).trim().toLowerCase(), 'away');
  }
  if (teams.length >= 2) {
    const t1 = teams[1];
    if (t1?.abbreviation) teamToSide.set(String(t1.abbreviation).toUpperCase(), 'home');
    if (t1?.name) teamToSide.set(String(t1.name).trim().toLowerCase(), 'home');
  }
  if (teams.length < 2) {
    teamToSide.set(away, 'away');
    teamToSide.set(home, 'home');
  }

  let awayPrice = 0.5;
  let homePrice = 0.5;
  for (let i = 0; i < outcomes.length && i < prices.length; i++) {
    const label = String(outcomes[i] || '').trim();
    const p = parseFloat(prices[i]) || 0.5;
    const side = teamToSide.get(label.toLowerCase()) || teamToSide.get(label.toUpperCase()) || (label.toUpperCase() === away ? 'away' : label.toUpperCase() === home ? 'home' : null);
    if (side === 'away') awayPrice = p;
    else if (side === 'home') homePrice = p;
    else if (i === 0) awayPrice = p;
    else if (i === 1) homePrice = p;
  }
  if (outcomes.length < 2 && prices.length >= 2) {
    awayPrice = prices[0];
    homePrice = prices[1];
  }
  return { awayOdds: awayPrice, homeOdds: homePrice };
}

// Build a Polymarket game from Gamma API event (for tag-based fetch when no today games)
function buildPolyGameFromEvent(event) {
  const market = findMoneylineMarket(event.markets);
  if (!market) return null;
  const pricesRaw = market?.outcomePrices ?? market?.outcome_prices;
  const prices = parseOutcomePrices(pricesRaw);
  const outcomes = parseOutcomes(market?.outcomes ?? market?.outcome);
  const slug = event.slug || event.id || '';
  const slugMatch = slug.match(/nba-(\w+)-(\w+)-/);
  let awayTeam = (slugMatch && slugMatch[1] ? slugMatch[1].toUpperCase() : null) || event.teams?.[0]?.abbreviation || event.teams?.[0]?.name?.slice(0, 3)?.toUpperCase() || 'AWAY';
  let homeTeam = (slugMatch && slugMatch[2] ? slugMatch[2].toUpperCase() : null) || event.teams?.[1]?.abbreviation || event.teams?.[1]?.name?.slice(0, 3)?.toUpperCase() || 'HOME';
  const title = event.title || market?.question || '';
  const vsMatch = title.match(/(.+?)\s+vs\.?\s+(.+)/i);
  if (vsMatch) {
    awayTeam = String(vsMatch[1]).trim().slice(0, 3).toUpperCase() || awayTeam;
    homeTeam = String(vsMatch[2]).trim().slice(0, 3).toUpperCase() || homeTeam;
  }
  const { awayOdds, homeOdds } = mapPricesToAwayHome(prices, outcomes, event, awayTeam, homeTeam);
  const tokenIdArr = parseMarketTokenIds(market, event, awayTeam, homeTeam);
  const tickSize = market?.minimum_tick_size ?? market?.tickSize ?? '0.01';
  const negRisk = Boolean(market?.neg_risk ?? market?.negRisk);
  const betting =
    tokenIdArr.length >= 2
      ? { tokenIdAway: tokenIdArr[0], tokenIdHome: tokenIdArr[1], tickSize: String(tickSize), negRisk }
      : null;
  const game = {
    id: event.id || slug,
    homeTeam,
    awayTeam,
    homeOdds: Math.round(homeOdds * 100) / 100,
    awayOdds: Math.round(awayOdds * 100) / 100,
    startDate: event.startDate || event.start_date,
    url: `https://polymarket.com/event/${slug}`,
    label: 'Moneyline',
    awayScore: undefined,
    homeScore: undefined,
    gameStatusText: '',
  };
  if (betting) Object.assign(game, betting);
  return game;
}

// Fetch NBA game odds from Polymarket - always include tag-based events so Poly column fills for all matchups
app.get('/api/polymarket', async (req, res) => {
  try {
    const byKey = new Map(); // key = AWAY-HOME (e.g. ORL-ATL)

    // 1. Always fetch active NBA events from Gamma by tag (so every upcoming matchup has Poly odds)
    const tagRes = await fetch(
      `https://gamma-api.polymarket.com/events?tag_id=${POLYMARKET_NBA_TAG}&active=true&closed=false&limit=50&order=start_date&ascending=true`,
      fetchOptions
    );
    const tagEvents = await tagRes.json();
    const eventList = Array.isArray(tagEvents) ? tagEvents : [];
    for (const event of eventList) {
      if (!event?.markets?.length) continue;
      const game = buildPolyGameFromEvent(event);
      if (game) {
        const key = `${String(game.awayTeam).toUpperCase()}-${String(game.homeTeam).toUpperCase()}`;
        byKey.set(key, game);
      }
    }

    // 2. If today's scoreboard has games, overlay slug-fetched data (scores + slug-specific odds)
    const scoreboardRes = await fetch(
      `https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json?t=${Date.now()}`,
      fetchOptions
    );
    const scoreboard = await scoreboardRes.json();
    const nbaGames = scoreboard?.scoreboard?.games || [];
    const dateStr = scoreboard?.scoreboard?.gameDate || new Date().toISOString().slice(0, 10);

    if (nbaGames.length > 0) {
      await Promise.all(
        nbaGames.map(async (g, i) => {
          const away = (g.awayTeam?.teamTricode || 'AWAY').toUpperCase();
          const home = (g.homeTeam?.teamTricode || 'HOME').toUpperCase();
          const key = `${away}-${home}`;
          const slug = `nba-${away.toLowerCase()}-${home.toLowerCase()}-${dateStr}`;
          try {
            const eventRes = await fetch(
              `https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(slug)}`,
              fetchOptions
            );
            const events = await eventRes.json();
            const event = Array.isArray(events) ? events[0] : events;
            if (event?.markets?.length) {
              const market = findMoneylineMarket(event.markets);
              const pricesRaw = market?.outcomePrices ?? market?.outcome_prices;
              const prices = parseOutcomePrices(pricesRaw);
              const outcomes = parseOutcomes(market?.outcomes ?? market?.outcome);
              const { awayOdds, homeOdds } = mapPricesToAwayHome(prices, outcomes, event, away, home);
              const tokenIdArr = parseMarketTokenIds(market, event, away, home);
              const tickSize = market?.minimum_tick_size ?? market?.tickSize ?? '0.01';
              const negRisk = Boolean(market?.neg_risk ?? market?.negRisk);
              const betting =
                tokenIdArr.length >= 2
                  ? { tokenIdAway: tokenIdArr[0], tokenIdHome: tokenIdArr[1], tickSize: String(tickSize), negRisk }
                  : null;
              const built = buildGameWithScores(g, event.id || slug, home, away, Math.round(homeOdds * 100) / 100, Math.round(awayOdds * 100) / 100, event.startDate || g?.gameTimeUTC, `https://polymarket.com/event/${slug}`, betting);
              built.label = 'Moneyline';
              byKey.set(key, built);
            } else {
              const fallback = buildGameWithScores(g, slug, home, away, 0.5, 0.5, event?.startDate || g?.gameTimeUTC, `https://polymarket.com/sports/nba/${slug}`);
              if (!byKey.has(key)) byKey.set(key, fallback);
            }
          } catch (e) {
            const fallback = buildGameWithScores(g, slug, home, away, 0.5, 0.5, g?.gameTimeUTC, `https://polymarket.com/sports/nba/${slug}`);
            if (!byKey.has(key)) byKey.set(key, fallback);
          }
        })
      );
    }

    const games = Array.from(byKey.values()).sort((a, b) => new Date(a.startDate || 0) - new Date(b.startDate || 0));
    res.json({ games });
  } catch (error) {
    console.error('Polymarket API error:', error.message);
    res.status(500).json({ error: 'Failed to fetch Polymarket data', games: [] });
  }
});

// Kalshi elections API has NBA Spread (and Total) - no auth required
const KALSHI_ELECTIONS = 'https://api.elections.kalshi.com/trade-api/v2';
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// Parse "DEN at LAL (Mar 14)" or "GSW at NYK (Mar 15)" -> away, home (can be full city names)
function parseKalshiSubtitle(sub) {
  const m = (sub || '').match(/([A-Za-z]+)\s+at\s+([A-Za-z]+)\s+\(/);
  return m ? { away: m[1].toUpperCase(), home: m[2].toUpperCase() } : null;
}

// Event ticker is KXNBAGAME-26MAR15PORPHI (YYMMMDD + away 3 + home 3). Use this so keys match NBA tricodes (POR-PHI).
function parseKalshiEventTicker(eventTicker) {
  const suffix = (eventTicker || '').split('-')[1] || '';
  if (suffix.length < 13) return null; // YYMMMDD = 7, then 6 for teams
  const teamPart = suffix.slice(7);
  if (teamPart.length < 6) return null;
  return { away: teamPart.slice(0, 3), home: teamPart.slice(3, 6) };
}

// Build Kalshi event_ticker for NBA game: KXNBAGAME-26MAR15GSWNYK (YYMMMDD away home)
// Use game date in Eastern so late-night games (e.g. 10pm ET) use the correct calendar day
function kalshiEventTicker(awayTeam, homeTeam, gameDateStr) {
  const d = gameDateStr ? new Date(gameDateStr) : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: '2-digit', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  const yy = get('year');
  const mon = MONTHS[parseInt(get('month'), 10) - 1] || 'JAN';
  const dd = get('day');
  const away = (awayTeam || '').toUpperCase().replace(/\s+/g, '');
  const home = (homeTeam || '').toUpperCase().replace(/\s+/g, '');
  return `KXNBAGAME-${yy}${mon}${dd}${away}${home}`;
}

function kalshiGameFromEventAndMarkets(event, markets, startDate) {
  const teams = parseKalshiSubtitle(event?.sub_title);
  if (!teams && !(event?.event_ticker)) return null;
  const away = teams?.away || (event?.event_ticker || '').replace(/.*\d{2}[A-Z]{3}\d{2}/, '').slice(0, 3) || 'AWAY';
  const home = teams?.home || 'HOME';
  if (markets.length < 2) return null;
  const marketFor = (code) => markets.find((m) => (m.ticker || '').endsWith('-' + code));
  const homeM = marketFor(home);
  const awayM = marketFor(away);
  if (!homeM || !awayM) return null;
  const homeProb = parseFloat(homeM.yes_bid_dollars ?? homeM.last_price_dollars ?? 0.5);
  const awayProb = parseFloat(awayM.yes_bid_dollars ?? awayM.last_price_dollars ?? 0.5);
  return {
    id: event.event_ticker,
    awayTeam: away,
    homeTeam: home,
    homeOdds: homeProb,
    awayOdds: awayProb,
    startDate: startDate || event.last_updated_ts,
    url: `https://kalshi.com/markets/${event.event_ticker}`,
    label: 'Moneyline',
    marketTickerHome: homeM.ticker,
    marketTickerAway: awayM.ticker,
    marketTicker: homeM.ticker,
  };
}

// Fetch NBA game odds from Kalshi (Game line / moneyline: who wins, percentage odds like the app)
app.get('/api/kalshi', async (req, res) => {
  try {
    const eventsRes = await fetch(
      `${KALSHI_ELECTIONS}/events?status=open&series_ticker=KXNBAGAME&limit=50`,
      fetchOptions
    );
    const { events = [] } = await eventsRes.json();

    const gamesByKey = new Map();
    for (const event of events) {
      let teams = parseKalshiEventTicker(event.event_ticker);
      if (!teams) teams = parseKalshiSubtitle(event.sub_title);
      if (!teams) continue;

      const marketsRes = await fetch(
        `${KALSHI_ELECTIONS}/markets?event_ticker=${encodeURIComponent(event.event_ticker)}&status=open`,
        fetchOptions
      );
      const { markets = [] } = await marketsRes.json();
      if (markets.length < 2) continue;

      const marketFor = (code) => markets.find((m) => (m.ticker || '').toUpperCase().endsWith('-' + code));
      const homeM = marketFor(teams.home);
      const awayM = marketFor(teams.away);
      if (!homeM || !awayM) continue;

      const homeProb = parseFloat(homeM.yes_bid_dollars ?? homeM.last_price_dollars ?? 0.5);
      const awayProb = parseFloat(awayM.yes_bid_dollars ?? awayM.last_price_dollars ?? 0.5);

      const key = `${teams.away}-${teams.home}`;
      gamesByKey.set(key, {
        id: event.event_ticker,
        awayTeam: teams.away,
        homeTeam: teams.home,
        homeOdds: homeProb,
        awayOdds: awayProb,
        startDate: event.last_updated_ts,
        url: `https://kalshi.com/markets/${event.event_ticker}`,
        label: 'Moneyline',
        marketTickerHome: homeM.ticker,
        marketTickerAway: awayM.ticker,
        marketTicker: homeM.ticker,
      });
    }

    // Fallback 1: today's and yesterday's scoreboard games
    try {
      const today = new Date();
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      for (const date of [today, yesterday]) {
        const dateStr = date.toISOString().slice(0, 10);
        const sbRes = await fetch(
          `${NBA_SCOREBOARD_URL}?t=${Date.now()}&gameDate=${dateStr}`,
          fetchOptions
        );
        const sb = await sbRes.json();
        for (const g of sb?.scoreboard?.games || []) {
          const away = g.awayTeam?.teamTricode || 'AWAY';
          const home = g.homeTeam?.teamTricode || 'HOME';
          const key = `${away}-${home}`;
          if (gamesByKey.has(key)) continue;
          const ticker = kalshiEventTicker(away, home, g.gameTimeUTC || dateStr);
          const evRes = await fetch(
            `${KALSHI_ELECTIONS}/events/${encodeURIComponent(ticker)}?with_nested_markets=true`,
            fetchOptions
          );
          if (!evRes.ok) continue;
          const evData = await evRes.json().catch(() => ({}));
          const eventObj = evData.event || evData;
          const markets = evData.markets || eventObj.markets || [];
          const game = kalshiGameFromEventAndMarkets(
            eventObj,
            markets,
            g.gameTimeUTC || eventObj?.last_updated_ts
          );
          if (game) gamesByKey.set(key, game);
        }
      }
    } catch (fallbackErr) {
      console.warn('Kalshi scoreboard fallback error:', fallbackErr.message);
    }

    // Fallback 2: all games from NBA schedule (next 7 days + last 5 days) in parallel so every game gets a Kalshi lookup
    try {
      const now = new Date();
      const cutoff = new Date(now.getTime() + UPCOMING_DAYS * 24 * 60 * 60 * 1000);
      const pastCutoff = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
      const schedRes = await fetch(NBA_SCHEDULE_URL, fetchOptions);
      const schedData = await schedRes.json();
      const toFetch = [];
      for (const day of schedData?.leagueSchedule?.gameDates || []) {
        for (const g of day.games || []) {
          const gameTime = g.gameDateTimeUTC ? new Date(g.gameDateTimeUTC) : null;
          if (!gameTime) continue;
          const isFuture = gameTime >= now && gameTime <= cutoff;
          const isRecentPast = gameTime < now && gameTime >= pastCutoff;
          if (!isFuture && !isRecentPast) continue;
          const away = g.awayTeam?.teamTricode || 'AWAY';
          const home = g.homeTeam?.teamTricode || 'HOME';
          const key = `${away}-${home}`;
          if (gamesByKey.has(key)) continue;
          const ticker = kalshiEventTicker(away, home, g.gameDateTimeUTC);
          toFetch.push({ key, ticker, startDate: g.gameDateTimeUTC });
        }
      }
      const BATCH = 8;
      for (let i = 0; i < toFetch.length; i += BATCH) {
        const batch = toFetch.slice(i, i + BATCH);
        const results = await Promise.allSettled(
          batch.map(({ ticker }) =>
            fetch(`${KALSHI_ELECTIONS}/events/${encodeURIComponent(ticker)}?with_nested_markets=true`, fetchOptions)
          )
        );
        for (let j = 0; j < batch.length; j++) {
          const { key, startDate } = batch[j];
          const res = results[j];
          if (res.status !== 'fulfilled' || !res.value.ok) continue;
          const evData = await res.value.json().catch(() => ({}));
          const eventObj = evData.event || evData;
          const markets = evData.markets || eventObj.markets || [];
          const game = kalshiGameFromEventAndMarkets(eventObj, markets, startDate || eventObj?.last_updated_ts);
          if (game) gamesByKey.set(key, game);
        }
      }
    } catch (scheduleFallbackErr) {
      console.warn('Kalshi schedule fallback error:', scheduleFallbackErr.message);
    }

    const games = Array.from(gamesByKey.values()).sort(
      (a, b) => new Date(a.startDate || 0) - new Date(b.startDate || 0)
    );

    res.json({ games });
  } catch (error) {
    console.error('Kalshi API error:', error.message);
    res.status(500).json({
      error: 'Kalshi API error - ' + error.message,
      games: [],
    });
  }
});

// ---------- Arbitrage (design: docs/ARBITRAGE_DESIGN.md) ----------
const ARB_MIN_PROFIT_USD = Number(process.env.ARB_MIN_PROFIT_USD) || 0.5;
const ARB_MAX_STAKE_USD = Number(process.env.ARB_MAX_STAKE_USD) || 20;
const ARB_MAX_STAKE_PER_ARB_USD = Number(process.env.ARB_MAX_STAKE_PER_ARB_USD) || ARB_MAX_STAKE_USD; // cap per arb so you can place multiple
const ARB_RESERVE_POLY_USD = Number(process.env.ARB_RESERVE_POLY_USD) || 20;
const ARB_RESERVE_KAL_USD = Number(process.env.ARB_RESERVE_KAL_USD) || 20;
const KALSHI_TAKER_FEE = 0.07; // 0.07 * C * P * (1-P) per contract

function gameKey(away, home) {
  return `${String(away).toUpperCase()}-${String(home).toUpperCase()}`;
}

function detectArbOpportunities(polyGames, kalshiGames, balances) {
  const opportunities = [];
  const byKey = new Map();
  for (const g of kalshiGames) byKey.set(gameKey(g.awayTeam, g.homeTeam), g);
  const availPoly = balances?.polymarket?.balanceUsdc != null ? Math.max(0, balances.polymarket.balanceUsdc - ARB_RESERVE_POLY_USD) : ARB_MAX_STAKE_USD;
  const availKal = balances?.kalshi?.balanceCents != null ? Math.max(0, (balances.kalshi.balanceCents / 100) - ARB_RESERVE_KAL_USD) : ARB_MAX_STAKE_USD;

  for (const poly of polyGames) {
    const key = gameKey(poly.awayTeam, poly.homeTeam);
    const kal = byKey.get(key);
    if (!kal || !poly.tokenIdHome || !poly.tokenIdAway) continue;

    const p_H_poly = Math.max(0.01, Math.min(0.99, Number(poly.homeOdds) || 0.5));
    const p_A_poly = Math.max(0.01, Math.min(0.99, Number(poly.awayOdds) || 0.5));
    const p_H_kal = Math.max(0.01, Math.min(0.99, Number(kal.homeOdds) || 0.5));
    const p_A_kal = Math.max(0.01, Math.min(0.99, Number(kal.awayOdds) || 0.5));

    // Strategy 1: Home on Poly, Away on Kalshi. Arb if p_H_poly + p_A_kal < 1
    const sum1 = p_H_poly + p_A_kal;
    if (sum1 < 1) {
      const idealStake = Math.min(ARB_MAX_STAKE_USD, ARB_MAX_STAKE_PER_ARB_USD);
      let x = Math.min(idealStake, availPoly, (availKal * p_H_poly) / p_A_kal);
      x = Math.max(0, Math.min(x, ARB_MAX_STAKE_PER_ARB_USD));
      const y = (x * p_A_kal) / p_H_poly;
      if (y > availKal) continue;
      const K = x / p_H_poly;
      const C = x + y;
      const contractsKal = Math.floor((y * 100) / Math.round(p_A_kal * 100));
      const feeKal = KALSHI_TAKER_FEE * contractsKal * p_A_kal * (1 - p_A_kal);
      const netProfit = K - C - feeKal;
      if (netProfit >= ARB_MIN_PROFIT_USD) {
        opportunities.push({
          gameKey: key,
          awayTeam: poly.awayTeam,
          homeTeam: poly.homeTeam,
          strategy: 1,
          strategyLabel: `Home (${poly.homeTeam}) on Poly, Away (${poly.awayTeam}) on Kalshi`,
          stakePolyUsd: Math.round(x * 100) / 100,
          stakeKalshiUsd: Math.round(y * 100) / 100,
          polyPrice: p_H_poly,
          kalshiPrice: p_A_kal,
          polyTokenId: poly.tokenIdHome,
          polySide: 'BUY',
          kalshiTicker: kal.marketTickerAway,
          kalshiSide: 'yes',
          kalshiYesPriceCents: Math.round(p_A_kal * 100),
          kalshiCount: contractsKal,
          netProfitUsd: Math.round(netProfit * 100) / 100,
          feeUsd: Math.round(feeKal * 100) / 100,
          polyTickSize: poly.tickSize || '0.01',
          polyNegRisk: Boolean(poly.negRisk),
        });
      }
    }

    // Strategy 2: Away on Poly, Home on Kalshi. Arb if p_A_poly + p_H_kal < 1
    const sum2 = p_A_poly + p_H_kal;
    if (sum2 < 1) {
      const idealStake = Math.min(ARB_MAX_STAKE_USD, ARB_MAX_STAKE_PER_ARB_USD);
      let x = Math.min(idealStake, availPoly, (availKal * p_A_poly) / p_H_kal);
      x = Math.max(0, Math.min(x, ARB_MAX_STAKE_PER_ARB_USD));
      const y = (x * p_H_kal) / p_A_poly;
      if (y > availKal) continue;
      const K = x / p_A_poly;
      const C = x + y;
      const contractsKal = Math.floor((y * 100) / Math.round(p_H_kal * 100));
      const feeKal = KALSHI_TAKER_FEE * contractsKal * p_H_kal * (1 - p_H_kal);
      const netProfit = K - C - feeKal;
      if (netProfit >= ARB_MIN_PROFIT_USD) {
        opportunities.push({
          gameKey: key,
          awayTeam: poly.awayTeam,
          homeTeam: poly.homeTeam,
          strategy: 2,
          strategyLabel: `Away (${poly.awayTeam}) on Poly, Home (${poly.homeTeam}) on Kalshi`,
          stakePolyUsd: Math.round(x * 100) / 100,
          stakeKalshiUsd: Math.round(y * 100) / 100,
          polyPrice: p_A_poly,
          kalshiPrice: p_H_kal,
          polyTokenId: poly.tokenIdAway,
          polySide: 'BUY',
          kalshiTicker: kal.marketTickerHome,
          kalshiSide: 'yes',
          kalshiYesPriceCents: Math.round(p_H_kal * 100),
          kalshiCount: contractsKal,
          netProfitUsd: Math.round(netProfit * 100) / 100,
          feeUsd: Math.round(feeKal * 100) / 100,
          polyTickSize: poly.tickSize || '0.01',
          polyNegRisk: Boolean(poly.negRisk),
        });
      }
    }
  }
  return opportunities;
}

app.get('/api/arb/opportunities', async (req, res) => {
  try {
    const base = `${req.protocol}://${req.get('host')}`;
    const cookie = req.headers.cookie || '';
    const [polyRes, kalshiRes, balancesRes] = await Promise.all([
      fetch(`${base}/api/polymarket`, { headers: { cookie } }),
      fetch(`${base}/api/kalshi`, { headers: { cookie } }),
      req.session?.polyCreds || req.session?.kalshiCreds ? fetch(`${base}/api/balances`, { headers: { cookie } }) : Promise.resolve(null),
    ]);
    const polyData = await polyRes.json().catch(() => ({ games: [] }));
    const kalshiData = await kalshiRes.json().catch(() => ({ games: [] }));
    let balances = null;
    if (balancesRes && balancesRes.ok) balances = await balancesRes.json().catch(() => null);
    const polyGames = polyData.games || [];
    const kalshiGames = kalshiData.games || [];
    const opportunities = detectArbOpportunities(polyGames, kalshiGames, balances);
    res.json({ opportunities, config: { minProfitUsd: ARB_MIN_PROFIT_USD, maxStakeUsd: ARB_MAX_STAKE_USD, maxStakePerArbUsd: ARB_MAX_STAKE_PER_ARB_USD } });
  } catch (err) {
    console.error('Arb opportunities error:', err.message);
    res.status(500).json({ error: err.message, opportunities: [] });
  }
});

app.post('/api/arb/execute', async (req, res) => {
  const credsPoly = req.session?.polyCreds;
  const credsKal = req.session?.kalshiCreds;
  if (!credsPoly || !credsKal) {
    return res.status(401).json({ error: 'Sign in to both Polymarket and Kalshi to place arb' });
  }
  const opp = req.body;
  if (!opp || !opp.gameKey || !opp.polyTokenId || !opp.kalshiTicker) {
    return res.status(400).json({ error: 'Invalid opportunity: need gameKey, polyTokenId, kalshiTicker, stakePolyUsd, kalshiCount, etc.' });
  }

  const stakePoly = Number(opp.stakePolyUsd) || 0;
  const polyPrice = Number(opp.polyPrice) || 0.5;
  const polySize = Math.max(1, Math.floor(stakePoly / Math.max(0.01, polyPrice)));

  try {
    const base = `${req.protocol}://${req.get('host')}`;
    const cookie = req.headers.cookie || '';

    const polyOrderRes = await fetch(`${base}/api/polymarket/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        tokenId: opp.polyTokenId,
        side: opp.polySide || 'BUY',
        price: polyPrice,
        size: polySize,
        tickSize: opp.polyTickSize || '0.01',
        negRisk: opp.polyNegRisk || false,
      }),
    });
    const polyResult = await polyOrderRes.json().catch(() => ({}));
    if (!polyOrderRes.ok) {
      return res.status(polyOrderRes.status).json({ error: polyResult.error || 'Polymarket order failed' });
    }

    const kalshiOrderRes = await fetch(`${base}/api/kalshi/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        ticker: opp.kalshiTicker,
        side: opp.kalshiSide || 'yes',
        count: Math.max(1, Number(opp.kalshiCount) || 1),
        yes_price: Math.min(99, Math.max(1, Number(opp.kalshiYesPriceCents) || 50)),
        client_order_id: crypto.randomUUID(),
      }),
    });
    const kalshiResult = await kalshiOrderRes.json().catch(() => ({}));
    if (!kalshiOrderRes.ok) {
      return res.status(kalshiOrderRes.status).json({
        error: 'Kalshi order failed after Poly leg filled. Cancel the Poly order or hedge on Kalshi. ' + (kalshiResult.error || ''),
        leg1Done: true,
        polyResult,
      });
    }

    res.json({ ok: true, poly: polyResult, kalshi: kalshiResult });
  } catch (err) {
    console.error('Arb execute error:', err);
    res.status(500).json({ error: err.message || 'Arb execute failed' });
  }
});

// Combined endpoint - fetches both and tries to match games
app.get('/api/odds', async (req, res) => {
  try {
    const [polyRes, kalshiRes] = await Promise.allSettled([
      fetch(`https://gamma-api.polymarket.com/events?tag_id=${POLYMARKET_NBA_TAG}&active=true&closed=false&limit=50&order=start_date&ascending=true`),
      fetch(`${KALSHI_BASE}/events?status=open&limit=100`),
    ]);

    const polyEvents = polyRes.status === 'fulfilled' ? await polyRes.value.json() : [];
    const kalshiData = kalshiRes.status === 'fulfilled' ? await kalshiRes.value.json() : { events: [] };

    const polymarketGames = [];
    for (const event of polyEvents) {
      if (!event.markets?.length) continue;
      const m = event.markets.find((m) => m.outcomePrices) || event.markets[0];
      const prices = (m?.outcomePrices || '0.5,0.5').split(',').map(Number);
      const teams = event.teams || [];
      const title = event.title || m?.question || '';
      let away = teams[0]?.name || teams[0]?.abbreviation || 'Away';
      let home = teams[1]?.name || teams[1]?.abbreviation || 'Home';
      const vsMatch = title.match(/(.+?)\s+vs\.?\s+(.+)/i) || event.slug?.match(/nba-(\w+)-(\w+)-/);
      if (vsMatch) {
        away = vsMatch[1]?.trim() || away;
        home = vsMatch[2]?.trim() || home;
      }
      polymarketGames.push({
        id: `pm-${event.id}`,
        homeTeam: home,
        awayTeam: away,
        homeOdds: Math.round((prices[1] || 0.5) * 100) / 100,
        awayOdds: Math.round((prices[0] || 0.5) * 100) / 100,
        startDate: event.startDate || event.start_date,
        slug: event.slug,
        url: `https://polymarket.com/event/${event.slug || event.id}`,
      });
    }

    res.json({
      polymarket: polymarketGames,
      kalshi: [],
      note: 'Kalshi sports markets require API access. Add your API key to fetch Kalshi data.',
    });
  } catch (error) {
    res.status(500).json({ error: error.message, polymarket: [], kalshi: [] });
  }
});

// ---------- Auth & place-order (sign in to bet) ----------

app.get('/api/auth/status', (req, res) => {
  res.json({
    polymarket: Boolean(req.session?.polyCreds),
    kalshi: Boolean(req.session?.kalshiCreds),
  });
});

// Balances (when signed in)
app.get('/api/balances', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const result = { polymarket: null, kalshi: null };
  if (req.session?.polyCreds) {
    try {
      const { ClobClient, AssetType } = await import('@polymarket/clob-client');
      const { Wallet } = await import('ethers');
      const creds = req.session.polyCreds;
      const wallet = new Wallet(creds.privateKey);
      const apiCreds = {
        key: String(creds.apiKey ?? '').trim(),
        secret: String(creds.secret ?? '').trim(),
        passphrase: String(creds.passphrase ?? '').trim(),
      };
      let balanceUsdc = 0;
      let allowanceUsdc = 0;
      // Polymarket uses signature_type: 0=EOA, 1=Email/Magic, 2=Browser proxy. Try all if first returns 0.
      for (const sigType of [0, 1, 2]) {
        const client = new ClobClient(
          'https://clob.polymarket.com',
          137,
          wallet,
          apiCreds,
          sigType,
          wallet.address
        );
        const bal = await client.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
        const balanceWei = BigInt(bal?.balance ?? 0);
        const allowanceWei = BigInt(bal?.allowance ?? 0);
        const usdc = Number(balanceWei) / 1e6;
        const allowUsdc = Number(allowanceWei) / 1e6;
        if (usdc > 0) {
          balanceUsdc = usdc;
          allowanceUsdc = allowUsdc;
          break;
        }
      }
      // Also fetch the on-chain wallet USDC balance on Polygon via raw JSON-RPC
      let walletBalanceUsdc = null;
      const POLYGON_USDC_ADDR = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
      const POLYGON_RPCS = [
        'https://polygon-rpc.com',
        'https://rpc.ankr.com/polygon',
        'https://polygon.llamarpc.com',
      ];
      // balanceOf(address) selector = 0x70a08231, padded address
      const callData = '0x70a08231' + wallet.address.toLowerCase().replace('0x', '').padStart(64, '0');
      for (const rpc of POLYGON_RPCS) {
        try {
          const rpcRes = await fetch(rpc, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: POLYGON_USDC_ADDR, data: callData }, 'latest'] }),
            signal: AbortSignal.timeout(5000),
          });
          const rpcData = await rpcRes.json();
          if (rpcData.result && rpcData.result !== '0x') {
            walletBalanceUsdc = parseInt(rpcData.result, 16) / 1e6;
            break;
          }
        } catch (walletErr) {
          console.error(`Polygon wallet balance error (${rpc}):`, walletErr.message);
        }
      }

      const needAllowance = balanceUsdc > 0 && allowanceUsdc < balanceUsdc;
      result.polymarket = {
        balanceUsdc,
        allowanceUsdc,
        walletAddress: wallet.address,
        ...(walletBalanceUsdc != null && { walletBalanceUsdc }),
        ...(balanceUsdc === 0 && { hint: `Balance is $0. Send USDC (Polygon) to ${wallet.address}, or create an API key from the wallet that has the funds.` }),
        ...(needAllowance && { hint: 'Enable USDC for trading: click Enable USDC and confirm both popups, or use the manual Polygonscan links.' }),
      };
    } catch (err) {
      console.error('Polymarket balance error:', err.message);
      result.polymarket = { error: err.message };
    }
  }
  if (req.session?.kalshiCreds) {
    try {
      const creds = req.session.kalshiCreds;
      const path = '/trade-api/v2/portfolio/balance';
      const baseUrl = process.env.KALSHI_API_BASE || 'https://api.elections.kalshi.com';
      const fullUrl = `${baseUrl}${path}`;
      const timestamp = String(Date.now());
      const signature = kalshiSign(creds.privateKey, timestamp, 'GET', path);
      const balRes = await fetch(fullUrl, {
        method: 'GET',
        headers: {
          'KALSHI-ACCESS-KEY': creds.apiKeyId,
          'KALSHI-ACCESS-TIMESTAMP': timestamp,
          'KALSHI-ACCESS-SIGNATURE': signature,
        },
      });
      const data = await balRes.json().catch(() => ({}));
      if (balRes.ok && data.balance != null) {
        result.kalshi = {
          balanceCents: data.balance,
          portfolioValueCents: data.portfolio_value ?? data.balance,
        };
      } else {
        const errMsg =
          (typeof data.error === 'string' ? data.error : null) ||
          data.error?.message ||
          data.message ||
          (balRes.status === 401 ? 'Invalid or wrong API key. Using Kalshi demo? Set KALSHI_API_BASE=https://demo-api.kalshi.co and restart the server.' : null) ||
          `Failed to fetch balance (${balRes.status})`;
        result.kalshi = { error: errMsg };
      }
    } catch (err) {
      console.error('Kalshi balance error:', err.message);
      result.kalshi = { error: err.message };
    }
  }
  res.json(result);
});

// My orders (open orders + recent) for dashboard
app.get('/api/my-orders', async (req, res) => {
  const result = { polymarket: { orders: [], error: null }, kalshi: { orders: [], error: null } };
  if (req.session?.polyCreds) {
    try {
      const { ClobClient } = await import('@polymarket/clob-client');
      const { Wallet } = await import('ethers');
      const creds = req.session.polyCreds;
      const wallet = new Wallet(creds.privateKey);
      const apiCreds = {
        key: String(creds.apiKey ?? '').trim(),
        secret: String(creds.secret ?? '').trim(),
        passphrase: String(creds.passphrase ?? '').trim(),
      };
      const client = new ClobClient('https://clob.polymarket.com', 137, wallet, apiCreds, 0, wallet.address);
      const raw = await client.getOpenOrders({}, true);
      const orders = Array.isArray(raw) ? raw : [];
      result.polymarket.orders = orders.map((o) => ({
        id: o.id,
        asset_id: o.asset_id,
        market: o.market,
        side: o.side,
        outcome: o.outcome,
        price: o.price,
        original_size: o.original_size,
        size_matched: o.size_matched,
        status: o.status,
        created_at: o.created_at,
      }));
    } catch (err) {
      console.error('Polymarket my-orders error:', err.message);
      result.polymarket.error = err.message;
    }
  }
  if (req.session?.kalshiCreds) {
    try {
      const creds = req.session.kalshiCreds;
      const path = '/trade-api/v2/portfolio/orders';
      const baseUrl = process.env.KALSHI_API_BASE || 'https://api.elections.kalshi.com';
      const fullUrl = `${baseUrl}${path}?limit=50`;
      const timestamp = String(Date.now());
      const signature = kalshiSign(creds.privateKey, timestamp, 'GET', path);
      const ordRes = await fetch(fullUrl, {
        method: 'GET',
        headers: {
          'KALSHI-ACCESS-KEY': creds.apiKeyId,
          'KALSHI-ACCESS-TIMESTAMP': timestamp,
          'KALSHI-ACCESS-SIGNATURE': signature,
        },
      });
      const data = await ordRes.json().catch(() => ({}));
      if (ordRes.ok && Array.isArray(data.orders)) {
        result.kalshi.orders = data.orders;
      } else if (ordRes.ok && data.order) {
        result.kalshi.orders = [data.order];
      } else if (!ordRes.ok) {
        result.kalshi.error = data.error?.message || data.message || `Failed (${ordRes.status})`;
      }
    } catch (err) {
      console.error('Kalshi my-orders error:', err.message);
      result.kalshi.error = err.message;
    }
  }
  res.json(result);
});

app.post('/api/auth/polymarket', (req, res) => {
  const { apiKey, secret, passphrase, privateKey } = req.body || {};
  if (!apiKey || !secret || !passphrase || !privateKey) {
    return res.status(400).json({ error: 'Missing apiKey, secret, passphrase, or privateKey' });
  }
  req.session.polyCreds = {
    apiKey: String(apiKey).trim(),
    secret: String(secret).trim(),
    passphrase: String(passphrase).trim(),
    privateKey: String(privateKey).trim(),
  };
  res.json({ ok: true });
});

app.post('/api/auth/kalshi', (req, res) => {
  const { apiKeyId, privateKey } = req.body || {};
  if (!apiKeyId || !privateKey) {
    return res.status(400).json({ error: 'Missing apiKeyId or privateKey' });
  }
  try {
    const normalized = normalizePem(privateKey);
    crypto.createPrivateKey(normalized);
  } catch (err) {
    if (/DECODER|unsupported|PEM|format/i.test(err.message || '')) {
      return res.status(400).json({
        error: 'Invalid private key. Paste the full PEM from Kalshi including -----BEGIN RSA PRIVATE KEY----- and -----END RSA PRIVATE KEY----- each on its own line. If you pasted in one line, try again with the line breaks preserved.',
      });
    }
    return res.status(400).json({ error: err.message || 'Invalid private key' });
  }
  req.session.kalshiCreds = { apiKeyId, privateKey };
  res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
  delete req.session.polyCreds;
  delete req.session.kalshiCreds;
  res.json({ ok: true });
});

// Ask CLOB to update USDC + CTF allowance. Returns both responses (may include transactions for frontend to send via MetaMask).
app.post('/api/polymarket/update-allowance', async (req, res) => {
  const creds = req.session?.polyCreds;
  if (!creds) return res.status(401).json({ error: 'Not signed in to Polymarket' });
  try {
    const { ClobClient, AssetType } = await import('@polymarket/clob-client');
    const { Wallet } = await import('ethers');
    const wallet = new Wallet(String(creds.privateKey).trim());
    const apiCreds = {
      key: String(creds.apiKey ?? '').trim(),
      secret: String(creds.secret ?? '').trim(),
      passphrase: String(creds.passphrase ?? '').trim(),
    };
    const client = new ClobClient('https://clob.polymarket.com', 137, wallet, apiCreds, 0, wallet.address);
    const collateral = await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    const conditional = await client.updateBalanceAllowance({ asset_type: AssetType.CONDITIONAL });
    const needsSigning = collateral?.transaction || conditional?.transaction;
    res.json({
      ok: true,
      data: { collateral, conditional },
      message: needsSigning
        ? 'Sign both transactions in MetaMask (Enable USDC + Enable CTF), then try placing a bet.'
        : 'Both allowances approved. Try placing a bet now.',
    });
  } catch (err) {
    console.error('Polymarket update-allowance error:', err);
    const msg = err?.response?.data?.error || err?.message || 'Update failed';
    res.status(err?.status === 400 ? 400 : 500).json({ error: msg });
  }
});

// Polymarket SDK only supports these tick sizes (ROUNDING_CONFIG keys). Use smallest supported >= market min.
const POLY_SUPPORTED_TICK_SIZES = ['0.0001', '0.001', '0.01', '0.1'];
function polyTickSizeSupported(minTickStr) {
  const min = parseFloat(minTickStr);
  if (!Number.isFinite(min)) return '0.01';
  const found = POLY_SUPPORTED_TICK_SIZES.find((s) => parseFloat(s) >= min);
  return found || '0.1';
}

// Place order on Polymarket (requires session polyCreds)
app.post('/api/polymarket/order', async (req, res) => {
  const creds = req.session?.polyCreds;
  if (!creds) return res.status(401).json({ error: 'Not signed in to Polymarket' });

  const { tokenId, side, price, size: sizeRaw, sizeInDollars } = req.body || {};
  if (!tokenId || !side || price == null) {
    return res.status(400).json({ error: 'Missing tokenId, side, or price' });
  }
  const priceNum = Number(price);
  if (!Number.isFinite(priceNum) || priceNum <= 0 || priceNum >= 1) {
    return res.status(400).json({ error: 'Price must be between 0 and 1' });
  }
  // CLOB size is in shares (outcome tokens), not USD. Optionally accept sizeInDollars and convert.
  let size = sizeRaw != null ? Number(sizeRaw) : NaN;
  if (sizeInDollars != null && Number.isFinite(Number(sizeInDollars))) {
    size = Number(sizeInDollars) / priceNum;
  }
  if (!Number.isFinite(size) || size <= 0) {
    return res.status(400).json({ error: 'Missing or invalid size (shares), or sizeInDollars' });
  }

  try {
    const { ClobClient, Side, OrderType } = await import('@polymarket/clob-client');
    const { Wallet } = await import('ethers');

    const wallet = new Wallet(String(creds.privateKey).trim());
    const apiCreds = {
      key: String(creds.apiKey ?? '').trim(),
      secret: String(creds.secret ?? '').trim(),
      passphrase: String(creds.passphrase ?? '').trim(),
    };

    const tokenIdStr = normalizePolyTokenId(tokenId) || String(tokenId).trim();
    if (!tokenIdStr) return res.status(400).json({ error: 'Invalid or missing token id' });
    const negRisk = Boolean(req.body.negRisk);
    const sideVal = (side || '').toUpperCase() === 'SELL' ? Side.SELL : Side.BUY;
    const userOrder = { tokenID: tokenIdStr, price: priceNum, size: Number(size), side: sideVal };
    const optionsBase = { negRisk };

    let lastErr = null;
    for (const sigType of [0, 1, 2]) {
      const client = new ClobClient(
        'https://clob.polymarket.com',
        137,
        wallet,
        apiCreds,
        sigType,
        wallet.address
      );
      let tickSize = String(req.body.tickSize ?? '0.01');
      try {
        const minTick = await client.getTickSize(tokenIdStr);
        if (minTick != null) tickSize = polyTickSizeSupported(String(minTick));
      } catch (_) {}
      if (!POLY_SUPPORTED_TICK_SIZES.includes(tickSize)) tickSize = polyTickSizeSupported(tickSize);
      const options = { ...optionsBase, tickSize };
      try {
        const response = await client.createAndPostOrder(userOrder, options, OrderType.GTC);
        return res.json(response);
      } catch (err) {
        lastErr = err;
        if (err?.response?.status === 401 || err?.response?.status === 403) continue;
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    const status = err?.response?.status ?? err?.status;
    const body = err?.response?.data;
    console.error('Polymarket order error:', err?.message, 'status:', status, 'body:', body);
    const msg =
      (typeof err === 'object' && err != null && typeof err.error === 'string' && err.error) ||
      (body && typeof body.error === 'string' && body.error) ||
      (body && typeof body.message === 'string' && body.message) ||
      err?.message ||
      'Order failed';
    const isAllowanceError = /not enough balance \/ allowance/i.test(msg);
    let balanceAllowance = null;
    let walletAddress = null;
    if (isAllowanceError) {
      console.log('\n========== NOT ENOUGH BALANCE/ALLOWANCE — checking what CLOB sees ==========');
      if (req.session?.polyCreds) {
        try {
          const { Wallet } = await import('ethers');
          const wallet = new Wallet(String(req.session.polyCreds.privateKey).trim());
          walletAddress = wallet.address;
          console.log('API key wallet address:', walletAddress);
        } catch (e1) {
          console.log('Could not get wallet address:', e1?.message);
        }
        try {
          const { ClobClient, AssetType } = await import('@polymarket/clob-client');
          const { Wallet } = await import('ethers');
          const wallet = new Wallet(String(req.session.polyCreds.privateKey).trim());
          const apiCreds = {
            key: String(req.session.polyCreds.apiKey ?? '').trim(),
            secret: String(req.session.polyCreds.secret ?? '').trim(),
            passphrase: String(req.session.polyCreds.passphrase ?? '').trim(),
          };
          const client = new ClobClient('https://clob.polymarket.com', 137, wallet, apiCreds, 0, wallet.address);
          const bal = await client.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
          const balanceUsdc = Number(BigInt(bal?.balance ?? 0)) / 1e6;
          const allowanceUsdc = Number(BigInt(bal?.allowance ?? 0)) / 1e6;
          balanceAllowance = { balanceUsdc, allowanceUsdc };
          console.log('CLOB balance (USDC):', balanceUsdc);
          console.log('CLOB allowance (USDC):', allowanceUsdc);
          console.log('========== end check ==========\n');
          await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL }).catch(() => {});
          await client.updateBalanceAllowance({ asset_type: AssetType.CONDITIONAL }).catch(() => {});
        } catch (e2) {
          console.log('CLOB balance/allowance fetch failed:', e2?.message);
          console.log('========== end check ==========\n');
        }
      } else {
        console.log('No polyCreds in session.');
        console.log('========== end check ==========\n');
      }
    }
    const fix = isAllowanceError
      ? balanceAllowance
        ? balanceAllowance.balanceUsdc === 0
          ? `Your API key wallet has $0 USDC on Polygon. Send USDC to ${walletAddress || 'your API key address'} on Polygon (e.g. from an exchange or another wallet). Or create an API key from the wallet that already has USDC (run: POLY_PRIVATE_KEY=0x... node scripts/polymarket-create-api-key.js).`
          : `CLOB sees balance: $${balanceAllowance.balanceUsdc.toFixed(2)} USDC, allowance: $${balanceAllowance.allowanceUsdc.toFixed(2)}. If allowance is $0, wait 30s and retry.`
        : `Orders use wallet ${walletAddress || 'from your API key'} — it must hold USDC on Polygon. Send USDC to that address on Polygon, or use an API key from the wallet that has the funds.`
      : undefined;
    res.status(status === 403 ? 403 : status === 401 ? 401 : 500).json({
      error: msg,
      detail: body,
      ...(balanceAllowance && { balanceAllowance }),
      ...(walletAddress && { walletAddress }),
      ...(fix && { fix }),
    });
  }
});

// Normalize PEM: if base64 was pasted as one line, split into 64-char lines so Node can decode it
function normalizePem(pem) {
  if (!pem || typeof pem !== 'string') return pem;
  const trimmed = pem.trim();
  const beginIdx = trimmed.indexOf('-----BEGIN');
  const endIdx = trimmed.indexOf('-----END');
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) return pem;
  const afterBegin = trimmed.indexOf('\n', beginIdx) + 1;
  const body = trimmed.slice(afterBegin, endIdx).replace(/\s+/g, '');
  if (body.length === 0) return pem;
  const header = trimmed.slice(beginIdx, afterBegin);
  const footer = trimmed.slice(endIdx);
  const lines = [];
  for (let i = 0; i < body.length; i += 64) lines.push(body.slice(i, i + 64));
  return header + lines.join('\n') + '\n' + footer;
}

// Kalshi: sign request (timestamp + method + path) with RSA-PSS SHA-256
function kalshiSign(privateKeyPem, timestamp, method, pathStr) {
  const message = timestamp + method + pathStr;
  let key;
  try {
    const normalized = normalizePem(privateKeyPem);
    key = crypto.createPrivateKey(normalized);
  } catch (err) {
    const msg = err.message || '';
    if (/DECODER|unsupported|PEM|format/i.test(msg)) {
      throw new Error('Invalid Kalshi private key. Re-sign in and paste the full PEM including -----BEGIN RSA PRIVATE KEY----- and -----END RSA PRIVATE KEY----- on their own lines.');
    }
    throw err;
  }
  const sig = crypto.sign('RSA-SHA256', Buffer.from(message, 'utf8'), {
    key,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  });
  return sig.toString('base64');
}

// Place order on Kalshi (requires session kalshiCreds)
app.post('/api/kalshi/order', async (req, res) => {
  const creds = req.session?.kalshiCreds;
  if (!creds) return res.status(401).json({ error: 'Not signed in to Kalshi' });

  const { ticker, side, count, yes_price, client_order_id } = req.body || {};
  if (!ticker || !side || count == null) {
    return res.status(400).json({ error: 'Missing ticker, side, or count' });
  }

  const path = '/trade-api/v2/portfolio/orders';
  const baseUrl = process.env.KALSHI_API_BASE || 'https://api.elections.kalshi.com';
  const fullUrl = `${baseUrl}${path}`;
  const timestamp = String(Date.now());
  const signature = kalshiSign(creds.privateKey, timestamp, 'POST', path);

  const body = {
    ticker,
    action: 'buy',
    side: side.toLowerCase() === 'yes' ? 'yes' : 'no',
    count: Number(count),
    type: 'limit',
    yes_price: Math.min(99, Math.max(1, Math.round(Number(yes_price ?? 50)))),
    client_order_id: client_order_id || crypto.randomUUID(),
  };

  try {
    const orderRes = await fetch(fullUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'KALSHI-ACCESS-KEY': creds.apiKeyId,
        'KALSHI-ACCESS-TIMESTAMP': timestamp,
        'KALSHI-ACCESS-SIGNATURE': signature,
      },
      body: JSON.stringify(body),
    });
    const data = await orderRes.json().catch(() => ({}));
    if (!orderRes.ok) {
      const errMsg = typeof data.error === 'string' ? data.error : data.message || (data.error && (data.error.message || JSON.stringify(data.error))) || orderRes.statusText;
      return res.status(orderRes.status).json({ error: errMsg });
    }
    res.json(data);
  } catch (err) {
    console.error('Kalshi order error:', err);
    res.status(500).json({ error: err.message || 'Order failed' });
  }
});

app.listen(PORT, () => {
  console.log(`NBA Odds Visualizer running at http://localhost:${PORT}`);
});
