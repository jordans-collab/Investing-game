'use strict';
/*
 * Investing Game — private two-player board for Jordan & Jordan Moore.
 * Wraps the Alpaca paper-trading challenge bot: the bot plays, this app
 * shows the board and records each player's UP/DOWN pick on every position.
 *
 * Data lives in DATA_DIR (JSON files), same pattern as the bot and the
 * Rental Manager app. The bot pushes state via POST /api/sync.
 *
 * Sign-in: exactly two player accounts (Jordan, Jordan Moore). No password
 * is seeded anywhere — on first run each player sets their own from the
 * login page. Passwords are stored only as scrypt hashes with per-user
 * salts in DATA_DIR/users.json; sessions are random tokens in
 * DATA_DIR/sessions.json behind an httpOnly cookie, so a signed-in
 * browser stays signed in across server restarts.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SYNC_SECRET = process.env.SYNC_SECRET || '';

const PLAYERS = ['Jordan', 'Jordan Moore'];
const RUNG_FRACTIONS = [0.40, 0.80, 1.50, 2.50]; // of start_cash, mirrors bot.py
const SESSION_COOKIE = 'ig_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MIN_PASSWORD_LEN = 6;

app.use(express.json({ limit: '1mb' }));

fs.mkdirSync(DATA_DIR, { recursive: true });
const GAME_FILE = path.join(DATA_DIR, 'game.json');
const PICKS_FILE = path.join(DATA_DIR, 'picks.json');
const PROPOSALS_FILE = path.join(DATA_DIR, 'proposals.json');
const HUNTS_FILE = path.join(DATA_DIR, 'hunts.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
function parseTradeLines(text) {
  return String(text || '')
    .split('\n')
    .map(s => s.replace(/^-\s*/, '').trim())
    .filter(Boolean);
}

// ---- two books: paper (the rehearsal) and live (real money) ------------------
// Each book keeps its own game state + trade log in its own file. The
// board's PAPER ⇄ LIVE toggle just picks which book it renders; picks
// and proposals carry their book too, so nothing leaks across.
const BOOKS = ['paper', 'live'];
function gameFile(book) { return path.join(DATA_DIR, `game-${book}.json`); }
function seedStore(book) {
  const stateFile = book === 'live' ? 'state-live.json' : 'state.json';
  const tradesFile = book === 'live' ? 'trades-live.md' : 'trades.md';
  const seedState = readJson(path.join(__dirname, 'seed', stateFile), null);
  let seedTrades = [];
  try {
    seedTrades = parseTradeLines(fs.readFileSync(path.join(__dirname, 'seed', tradesFile), 'utf8'));
  } catch { /* no seed trades */ }
  return { game: seedState, trades: seedTrades, synced_at: null, seeded_at: new Date().toISOString() };
}
// Migration: before books, everything lived in game.json — that WAS the
// paper book. It becomes game-paper.json untouched.
if (!fs.existsSync(gameFile('paper')) && fs.existsSync(GAME_FILE)) {
  fs.copyFileSync(GAME_FILE, gameFile('paper'));
}
for (const book of BOOKS) {
  if (!fs.existsSync(gameFile(book))) writeJson(gameFile(book), seedStore(book));
}
function loadStore(book) { return readJson(gameFile(book), {}); }
function validBook(v) { return BOOKS.includes(v) ? v : null; }
if (!fs.existsSync(PICKS_FILE)) writeJson(PICKS_FILE, []);
if (!fs.existsSync(PROPOSALS_FILE)) writeJson(PROPOSALS_FILE, []);
if (!fs.existsSync(HUNTS_FILE)) writeJson(HUNTS_FILE, []);
// Accounts start with NO password set — each player sets their own on
// first sign-in. Nothing password-shaped ever lives in the repo or seed.
if (!fs.existsSync(USERS_FILE)) {
  const users = {};
  for (const name of PLAYERS) users[name] = null;
  writeJson(USERS_FILE, users);
}
if (!fs.existsSync(SESSIONS_FILE)) writeJson(SESSIONS_FILE, {});

// ---- passwords (scrypt + per-user salt, Node built-in crypto only) --------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const candidate = crypto.scryptSync(password, record.salt, 64);
  const stored = Buffer.from(record.hash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}
function loadUsers() { return readJson(USERS_FILE, {}); }

// ---- sessions (server-side, persisted in the data dir) ---------------------
function loadSessions() {
  const all = readJson(SESSIONS_FILE, {});
  const now = Date.now();
  let pruned = false;
  for (const [token, s] of Object.entries(all)) {
    if (!s || typeof s.expires_at !== 'number' || s.expires_at <= now) { delete all[token]; pruned = true; }
  }
  if (pruned) writeJson(SESSIONS_FILE, all);
  return all;
}
function createSession(player) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = loadSessions();
  sessions[token] = { player, created_at: Date.now(), expires_at: Date.now() + SESSION_TTL_MS };
  writeJson(SESSIONS_FILE, sessions);
  return token;
}
function destroySession(token) {
  if (!token) return;
  const sessions = loadSessions();
  if (sessions[token]) { delete sessions[token]; writeJson(SESSIONS_FILE, sessions); }
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}
function sessionPlayer(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const s = loadSessions()[token];
  return s && PLAYERS.includes(s.player) ? s.player : null;
}
function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}
// Pages bounce to /login; API calls get a plain 401.
function requireAuth(req, res, next) {
  const player = sessionPlayer(req);
  if (!player) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'not signed in' });
    return res.redirect('/login');
  }
  req.player = player;
  next();
}

// ---- pick settlement -------------------------------------------------------
// A pick settles when its position leaves the open list in a synced state.
// The outcome (did the position make money?) is read ONLY from facts in the
// sync payload: the bot state's `closed` entries, or a SELL/CLOSE trade-log
// line carrying a dollar figure. No facts -> "awaiting_result", never a guess.
function positionOutcome(game, trades, pick) {
  const closed = (game && game.closed) || [];
  const c = closed.find(e => e && (e.id === pick.position_id || e.occ_symbol === pick.occ_symbol));
  if (c) {
    if (typeof c.pnl === 'number') return { outcome: c.pnl >= 0 ? 'up' : 'down', detail: `closed P&L $${c.pnl.toFixed(2)}` };
    if (typeof c.profit === 'number') return { outcome: c.profit >= 0 ? 'up' : 'down', detail: `closed profit $${c.profit.toFixed(2)}` };
    if (typeof c.proceeds === 'number' && typeof c.cost === 'number') {
      return { outcome: c.proceeds >= c.cost ? 'up' : 'down', detail: `sold for $${c.proceeds.toFixed(2)} vs $${c.cost.toFixed(2)} cost` };
    }
    if (typeof c.exit_price === 'number' && typeof pick.entry_price === 'number') {
      return { outcome: c.exit_price >= pick.entry_price ? 'up' : 'down', detail: `exited @ ${c.exit_price} vs entry ${pick.entry_price}` };
    }
  }
  for (const line of trades || []) {
    if (!line.includes(pick.occ_symbol)) continue;
    if (!/\b(SELL|SOLD|CLOSE|CLOSED)\b/i.test(line)) continue;
    const eq = line.match(/=\s*\$?([\d,]+\.?\d*)/);
    if (eq && typeof pick.cost === 'number') {
      const proceeds = parseFloat(eq[1].replace(/,/g, ''));
      if (Number.isFinite(proceeds)) {
        return { outcome: proceeds >= pick.cost ? 'up' : 'down', detail: `trade log: sold for $${proceeds.toFixed(2)} vs $${pick.cost.toFixed(2)} cost` };
      }
    }
    const signed = line.match(/([+-])\s*\$([\d,]+\.?\d*)/);
    if (signed) return { outcome: signed[1] === '+' ? 'up' : 'down', detail: `trade log P&L ${signed[1]}$${signed[2]}` };
    return null; // the log says it closed but gives no numbers — don't invent any
  }
  return null;
}

function settlePicks(book) {
  const store = loadStore(book);
  const game = store.game || {};
  const trades = store.trades || [];
  const picks = readJson(PICKS_FILE, []);
  const openIds = new Set(((game.positions) || []).map(p => p.id));
  let changed = false;
  for (const pick of picks) {
    if ((pick.book || 'paper') !== book) continue; // a pick settles inside its own book
    if (pick.status === 'settled') continue;
    if (openIds.has(pick.position_id)) {
      if (pick.status !== 'open') { pick.status = 'open'; changed = true; }
      continue;
    }
    const res = positionOutcome(game, trades, pick);
    if (res) {
      pick.status = 'settled';
      pick.result = (pick.pick === 'UP') === (res.outcome === 'up') ? 'win' : 'loss';
      pick.settled_detail = res.detail;
      pick.settled_at = new Date().toISOString();
    } else if (pick.status !== 'awaiting_result') {
      pick.status = 'awaiting_result';
    }
    changed = true;
  }
  if (changed) writeJson(PICKS_FILE, picks);
  return picks;
}

function scoreboard(picks) {
  const board = {};
  for (const name of PLAYERS) board[name] = { wins: 0, losses: 0, open: 0, awaiting: 0 };
  for (const p of picks) {
    const b = board[p.player];
    if (!b) continue;
    if (p.status === 'settled') { if (p.result === 'win') b.wins++; else b.losses++; }
    else if (p.status === 'awaiting_result') b.awaiting++;
    else b.open++;
  }
  return board;
}

// ---- pages ------------------------------------------------------------------
app.get('/login', (req, res) => {
  if (sessionPlayer(req)) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---- auth routes -------------------------------------------------------------
// What the login page needs: who exists, who still has to set a password,
// and (if a cookie came along) who is already signed in.
app.get('/api/auth/status', (req, res) => {
  const users = loadUsers();
  res.json({
    me: sessionPlayer(req),
    players: PLAYERS.map(name => ({ name, has_password: !!(users[name] && users[name].hash) })),
  });
});

// First run only: an account with no password set can claim one here.
// The moment it has one, this door closes for that account for good.
app.post('/api/auth/setup', (req, res) => {
  const { player, password } = req.body || {};
  if (!PLAYERS.includes(player)) return res.status(400).json({ error: `player must be one of: ${PLAYERS.join(', ')}` });
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN) {
    return res.status(400).json({ error: `password must be at least ${MIN_PASSWORD_LEN} characters` });
  }
  const users = loadUsers();
  if (users[player] && users[player].hash) return res.status(409).json({ error: 'password already set for this player — sign in instead' });
  users[player] = { ...hashPassword(password), set_at: new Date().toISOString() };
  writeJson(USERS_FILE, users);
  setSessionCookie(res, createSession(player));
  res.json({ ok: true, player });
});

app.post('/api/auth/login', (req, res) => {
  const { player, password } = req.body || {};
  if (!PLAYERS.includes(player)) return res.status(400).json({ error: `player must be one of: ${PLAYERS.join(', ')}` });
  const users = loadUsers();
  if (!users[player] || !users[player].hash) return res.status(409).json({ error: 'no password set yet for this player — set one first' });
  if (typeof password !== 'string' || !verifyPassword(password, users[player])) {
    return res.status(401).json({ error: 'wrong password' });
  }
  setSessionCookie(res, createSession(player));
  res.json({ ok: true, player });
});

app.post('/api/auth/logout', (req, res) => {
  destroySession(parseCookies(req)[SESSION_COOKIE]);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (typeof new_password !== 'string' || new_password.length < MIN_PASSWORD_LEN) {
    return res.status(400).json({ error: `new password must be at least ${MIN_PASSWORD_LEN} characters` });
  }
  const users = loadUsers();
  if (typeof current_password !== 'string' || !verifyPassword(current_password, users[req.player])) {
    return res.status(401).json({ error: 'current password is wrong' });
  }
  users[req.player] = { ...hashPassword(new_password), set_at: new Date().toISOString() };
  writeJson(USERS_FILE, users);
  res.json({ ok: true });
});

// ---- game routes (signed-in players only) ------------------------------------
app.get('/api/state', requireAuth, (req, res) => {
  const book = validBook(req.query.book) || 'paper';
  const store = loadStore(book);
  const picks = settlePicks(book).filter(p => (p.book || 'paper') === book);
  const hunts = readJson(HUNTS_FILE, []).filter(h => (h.book || 'paper') === book);
  const game = store.game || {};
  const start = typeof game.start_cash === 'number' ? game.start_cash : 30000;
  res.json({
    book,
    game,
    trades: store.trades || [],
    synced_at: store.synced_at || null,
    seeded_at: store.seeded_at || null,
    players: PLAYERS,
    me: req.player,
    rungs: RUNG_FRACTIONS.map(f => Math.round(f * start)),
    picks,
    hunts,
    scoreboard: scoreboard(picks),
  });
});

// A pick belongs to whoever is signed in — the request never names a player.
app.post('/api/picks', requireAuth, (req, res) => {
  const player = req.player;
  const { position_id, pick } = req.body || {};
  const book = validBook(req.body && req.body.book) || 'paper';
  if (!['UP', 'DOWN'].includes(pick)) return res.status(400).json({ error: 'pick must be UP or DOWN' });
  const store = loadStore(book);
  const pos = (((store.game || {}).positions) || []).find(p => p.id === position_id);
  if (!pos) return res.status(404).json({ error: 'position is not open in the ' + book + ' book' });
  const picks = readJson(PICKS_FILE, []);
  const existing = picks.find(p => p.player === player && p.position_id === position_id && (p.book || 'paper') === book && p.status !== 'settled');
  if (existing) {
    existing.pick = pick;
    existing.updated_at = new Date().toISOString();
  } else {
    picks.push({
      id: 'pick-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
      book,
      position_id,
      occ_symbol: pos.occ_symbol,
      underlying: pos.underlying,
      player,
      pick,
      entry_price: pos.entry_price,
      cost: pos.cost,
      created_at: new Date().toISOString(),
      status: 'open',
      result: null,
    });
  }
  writeJson(PICKS_FILE, picks);
  const bookPicks = picks.filter(p => (p.book || 'paper') === book);
  res.json({ ok: true, book, picks: bookPicks, scoreboard: scoreboard(bookPicks) });
});

// ---- proposals: the bot asks, both players decide, one tap releases --------
// Jordan's rule: the bot makes an informed proposal and may only trade
// after permission HERE — and permission is a flow, not a vote count:
//   pending  — waiting for both yeses (a YES here is NOT the UP/DOWN pick)
//   ready    — BOTH players said yes; still not released. Either player
//              may tap "Work your magic" to send the play to the bot.
//   released — the magic tap happened; the ONLY state the bot trades on.
// A NO from either player kills the proposal at ANY point before release
// (including at ready). The deadline applies while pending OR ready —
// silence is a no. Released / denied / expired are final.
const PROPOSAL_FINAL = ['released', 'denied', 'expired'];
function loadProposals() { return readJson(PROPOSALS_FILE, []); }
function proposalStatus(p) {
  if (p.status && PROPOSAL_FINAL.includes(p.status)) return p.status; // final is final
  let s;
  if (p.denied_by) s = 'denied';
  else if (p.released_by) s = 'released';
  else if (p.expires_at && Date.now() > Date.parse(p.expires_at)) s = 'expired';
  else if (PLAYERS.every(n => (p.approvals || []).includes(n))) s = 'ready';
  else s = 'pending';
  p.status = s;
  if (PROPOSAL_FINAL.includes(s) && !p.decided_at) p.decided_at = new Date().toISOString();
  return s;
}
function refreshProposals() {
  const list = loadProposals();
  const before = JSON.stringify(list);
  for (const p of list) proposalStatus(p);
  if (JSON.stringify(list) !== before) writeJson(PROPOSALS_FILE, list);
  return list;
}
function publicProposal(p) { return { ...p, status: proposalStatus(p) }; }

// The bot's doors share one key: the x-sync-secret header.
function requireSyncSecret(req, res) {
  if (!SYNC_SECRET) { res.status(503).json({ error: 'SYNC_SECRET is not set on the server' }); return false; }
  if (req.get('x-sync-secret') !== SYNC_SECRET) { res.status(401).json({ error: 'bad sync secret' }); return false; }
  return true;
}

// The bot files a proposed play. A duplicate id changes nothing — the
// first filing stands and is returned as-is.
app.post('/api/proposals', (req, res) => {
  if (!requireSyncSecret(req, res)) return;
  const b = req.body || {};
  if (typeof b.id !== 'string' || !b.id.trim()) return res.status(400).json({ error: 'body.id is required' });
  const book = b.book === undefined ? 'paper' : b.book;
  if (!['paper', 'live'].includes(book)) return res.status(400).json({ error: 'book must be "paper" or "live"' });
  const list = refreshProposals();
  const existing = list.find(p => p.id === b.id);
  if (existing) return res.json({ ok: true, existing: true, proposal: publicProposal(existing) });
  const p = {
    id: b.id,
    book,
    title: String(b.title || ''),
    instrument: String(b.instrument || ''),
    mode: b.mode === 'day' ? 'day' : 'swing',
    rung: typeof b.rung === 'number' ? b.rung : null,
    est_cost: typeof b.est_cost === 'number' ? b.est_cost : null,
    max_loss: typeof b.max_loss === 'number' ? b.max_loss : null,
    reason: String(b.reason || ''),
    origin: String(b.origin || ''),
    // Optional brokerage-style display fields for the card's stock-page
    // header (bot-supplied; display only — never used by any decision).
    spot: typeof b.spot === 'number' ? b.spot : null,
    day_change_pct: typeof b.day_change_pct === 'number' ? b.day_change_pct : null,
    price_history: Array.isArray(b.price_history)
      ? b.price_history.filter(n => typeof n === 'number' && isFinite(n)).slice(-90)
      : null,
    underlying_name: String(b.underlying_name || ''),
    exits: String(b.exits || ''),
    expires_at: b.expires_at || null,
    approvals: [],
    denied_by: null,
    released_by: null,
    released_at: null,
    status: 'pending',
    received_at: new Date().toISOString(),
    decided_at: null,
  };
  list.push(p);
  writeJson(PROPOSALS_FILE, list);
  res.json({ ok: true, proposal: publicProposal(p) });
});

// The bot polls this before trading. It executes ONLY on "released" —
// both yeses alone ("ready") are not enough; a player must tap the
// "Work your magic" button to send the play.
app.get('/api/proposals/:id/decision', (req, res) => {
  if (!requireSyncSecret(req, res)) return;
  const p = refreshProposals().find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'no such proposal' });
  res.json({ id: p.id, status: p.status, approvals: p.approvals || [], denied_by: p.denied_by || null, released_by: p.released_by || null });
});

// Players see the whole inbox (both books; the board filters by the
// selected book and flags anything waiting in the other one).
app.get('/api/proposals', requireAuth, (req, res) => {
  res.json({ proposals: refreshProposals().map(publicProposal), me: req.player, players: PLAYERS });
});

// A player acts. The act is recorded under the signed-in name — the
// request never names a player, and spoofed fields are ignored.
//   approve — say yes (while pending or ready)
//   deny    — say no; kills the play any time before release
//   release — the "Work your magic" tap; only from ready (both yeses in)
app.post('/api/proposals/:id/act', requireAuth, (req, res) => {
  const { action } = req.body || {};
  if (!['approve', 'deny', 'release'].includes(action)) return res.status(400).json({ error: 'action must be approve, deny or release' });
  const list = refreshProposals();
  const p = list.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'no such proposal' });
  if (PROPOSAL_FINAL.includes(p.status)) return res.status(409).json({ error: `already ${p.status} — the decision is final` });
  if (action === 'approve') {
    if (!p.approvals.includes(req.player)) p.approvals.push(req.player);
  } else if (action === 'deny') {
    p.denied_by = req.player;
  } else { // release
    if (p.status !== 'ready') return res.status(409).json({ error: 'not ready — both players must say yes first' });
    p.released_by = req.player;
    p.released_at = new Date().toISOString();
  }
  proposalStatus(p);
  writeJson(PROPOSALS_FILE, list);
  res.json({ ok: true, proposal: publicProposal(p), proposals: list.map(publicProposal) });
});

// ---- find-a-play hunts: a player asks, the bot goes hunting ----------------
// A player taps a risk flavor on the board and the request waits here
// until the bot reports back. "found" means the bot also filed a normal
// proposal (its origin line says it came from this hunt); "nothing"
// means the brain looked and stood down — reported honestly, with the
// bot's note. One open hunt per book at a time.
const HUNT_RISKS = ['steady', 'balanced', 'fences'];
function loadHunts() { return readJson(HUNTS_FILE, []); }

// A signed-in player files a hunt. Recorded under whoever is signed
// in — the request never names a player.
app.post('/api/hunts', requireAuth, (req, res) => {
  const book = validBook(req.body && req.body.book) || 'paper';
  const risk = req.body && req.body.risk;
  if (!HUNT_RISKS.includes(risk)) {
    return res.status(400).json({ error: `risk must be one of: ${HUNT_RISKS.join(', ')}` });
  }
  const hunts = loadHunts();
  const open = hunts.find(h => h.book === book && h.status === 'hunting');
  if (open) {
    return res.status(409).json({ error: `Merlin is already hunting in the ${book} book — one hunt at a time.`, hunt: open });
  }
  const hunt = {
    id: 'hunt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
    book,
    risk,
    requested_by: req.player,
    requested_at: new Date().toISOString(),
    status: 'hunting',
    result_note: null,
    proposal_id: null,
    resolved_at: null,
  };
  hunts.push(hunt);
  writeJson(HUNTS_FILE, hunts);
  res.json({ ok: true, hunt });
});

// Players see the hunts (the board's panel renders the selected book's).
app.get('/api/hunts', requireAuth, (req, res) => {
  res.json({ hunts: loadHunts(), me: req.player, players: PLAYERS });
});

// The bot asks what's waiting: every open hunt, both books. Same key
// as sync and proposals.
app.get('/api/hunts/pending', (req, res) => {
  if (!requireSyncSecret(req, res)) return;
  res.json({ hunts: loadHunts().filter(h => h.status === 'hunting') });
});

// The bot reports back. "found" = it also filed a proposal
// (proposal_id points at it); "nothing" = it looked and stood down.
// The note is the brain's own words either way. A closed hunt is final.
app.post('/api/hunts/:id/result', (req, res) => {
  if (!requireSyncSecret(req, res)) return;
  const { status, note, proposal_id } = req.body || {};
  if (!['found', 'nothing'].includes(status)) {
    return res.status(400).json({ error: 'status must be "found" or "nothing"' });
  }
  const hunts = loadHunts();
  const hunt = hunts.find(h => h.id === req.params.id);
  if (!hunt) return res.status(404).json({ error: 'no such hunt' });
  if (hunt.status !== 'hunting') return res.status(409).json({ error: `hunt already closed as "${hunt.status}"` });
  hunt.status = status;
  hunt.result_note = typeof note === 'string' ? note : '';
  hunt.proposal_id = typeof proposal_id === 'string' && proposal_id ? proposal_id : null;
  hunt.resolved_at = new Date().toISOString();
  writeJson(HUNTS_FILE, hunts);
  res.json({ ok: true, hunt });
});

// The bot pushes its state.json + trade log here after every move.
// This door is the bot's: shared secret only, no session, unchanged.
app.post('/api/sync', (req, res) => {
  if (!requireSyncSecret(req, res)) return;
  const body = req.body || {};
  const book = body.book === undefined ? 'paper' : validBook(body.book);
  if (!book) return res.status(400).json({ error: 'book must be "paper" or "live"' });
  const state = body.state || body.game;
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return res.status(400).json({ error: 'body.state must be the bot state object' });
  }
  let trades = [];
  if (Array.isArray(body.trades)) trades = body.trades.map(String);
  else if (typeof body.trades_text === 'string') trades = parseTradeLines(body.trades_text);
  else if (typeof body.trades === 'string') trades = parseTradeLines(body.trades);
  writeJson(gameFile(book), { game: state, trades, synced_at: new Date().toISOString() });
  const picks = settlePicks(book);
  res.json({ ok: true, book, positions: (state.positions || []).length, trades: trades.length, picks: picks.length });
});

app.listen(PORT, () => {
  console.log(`Investing Game board on port ${PORT} (data: ${DATA_DIR})`);
});
