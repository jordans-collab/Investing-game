'use strict';
/*
 * Our Investing — Jordan & Jordan Moore's retirement plan.
 * Floor + Engine: the Floor is a 3-fund index core inside Roth IRAs
 * (Alpaca); the Engine is a defined-risk trading sleeve. The bot finds
 * plays, this app shows the plan and the plays, and both players say
 * yes before anything trades.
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
const zlib = require('zlib');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SYNC_SECRET = process.env.SYNC_SECRET || '';

// ---- Web Push (real phone notifications) ------------------------------------
// VAPID keys live ONLY in env vars — never in the repo. Without them the
// in-app bell still works; push just stays off. The web-push package does
// the RFC 8291 payload encryption; a failed push must never block or
// break the action that caused the notification.
let webpush = null;
try { webpush = require('web-push'); } catch { webpush = null; }
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:investing-game@localhost';
const PUSH_ENABLED = !!(webpush && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (PUSH_ENABLED) {
  try { webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY); }
  catch (e) { console.error('VAPID setup failed — push disabled:', e.message); }
}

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
const NOTIFICATIONS_FILE = path.join(DATA_DIR, 'notifications.json');
const PUSH_SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');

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
if (!fs.existsSync(NOTIFICATIONS_FILE)) writeJson(NOTIFICATIONS_FILE, []);
if (!fs.existsSync(PUSH_SUBS_FILE)) writeJson(PUSH_SUBS_FILE, []);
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

// ---- player notifications: the bell + real phone pushes --------------------
// When one player acts, the OTHER player hears about it — a bell entry
// inside the app, and a Web Push to their phones if they've turned
// notifications on. A notification is a side effect only: creating one
// must never block or break the action that caused it, so everything in
// this section fails soft.
const NOTIF_CAP_PER_PLAYER = 100;
const RISK_LABELS_SERVER = { steady: 'Steady', balanced: 'Balanced', fences: 'Swing for the fences' };
function otherPlayer(name) { return PLAYERS.find(n => n !== name) || null; }
function bookLabel(book) { return book === 'live' ? 'LIVE' : 'PAPER'; }
function playName(p) { return (p && (p.title || p.instrument)) || 'a play'; }
function positionName(pos) {
  if (!pos) return 'a play';
  const bits = [pos.underlying || pos.occ_symbol || ''];
  if (pos.strike !== undefined && pos.strike !== null) bits.push('$' + pos.strike);
  if (pos.type) bits.push(String(pos.type));
  else if (pos.asset_type && pos.asset_type !== 'option') bits.push(String(pos.asset_type));
  return bits.filter(Boolean).join(' ') || 'a play';
}
function loadNotifications() { return readJson(NOTIFICATIONS_FILE, []); }

function loadPushSubs() { return readJson(PUSH_SUBS_FILE, []); }
function savePushSubs(list) { writeJson(PUSH_SUBS_FILE, list); }
function removePushSub(endpoint) {
  const list = loadPushSubs();
  const next = list.filter(s => s.endpoint !== endpoint);
  if (next.length !== list.length) savePushSubs(next);
}
// Fire-and-forget delivery to the player's subscribed devices, with the
// same words as the bell entry. Dead subscriptions (the push service
// answers 404/410) remove themselves.
function sendPush(recipient, text, book) {
  if (!PUSH_ENABLED) return;
  try {
    const subs = loadPushSubs().filter(s => s.player === recipient);
    if (!subs.length) return;
    const payload = JSON.stringify({ title: 'Our Investing', body: String(text || ''), book: book || 'paper' });
    for (const s of subs) {
      webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload).catch(err => {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) removePushSub(s.endpoint);
      });
    }
  } catch { /* push is a bonus — the bell entry is already saved */ }
}

function notify(recipient, actor, book, text) {
  try {
    if (!PLAYERS.includes(recipient) || recipient === actor) return; // never notify yourself
    const bk = validBook(book) || 'paper';
    const list = loadNotifications();
    list.push({
      id: 'notif-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
      to: recipient,
      from: actor || null,
      book: bk,
      text: String(text || ''),
      created_at: new Date().toISOString(),
      read: false,
    });
    // Keep only the newest NOTIF_CAP_PER_PLAYER entries per player.
    const kept = {};
    const trimmed = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const n = list[i];
      kept[n.to] = (kept[n.to] || 0) + 1;
      if (kept[n.to] <= NOTIF_CAP_PER_PLAYER) trimmed.push(n);
    }
    trimmed.reverse();
    writeJson(NOTIFICATIONS_FILE, trimmed);
    sendPush(recipient, text, bk);
  } catch { /* a notification must never break the action behind it */ }
}
function notifyOther(actor, book, text) {
  const other = otherPlayer(actor);
  if (other) notify(other, actor, book, text);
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

// ---- retirement plan: Floor + Engine -------------------------------------
// The plan Jordan ordered Dec 2, 2026. Target $4,000,000 by age 65.
// Contributions: 20% of household income every week; $100/week is the
// starting line and the lean-month floor — it grows with income by rule.
// The $100K kickstart is PLANNED money, shown as planned until it lands.
// The Roths are NOT open yet (Jordan opens his, Jordan Moore opens hers
// at Alpaca) — the plan works without them and says so plainly.
// Nothing here moves money. Contributions and sweeps are records only.
const RETIREMENT_FILE = path.join(DATA_DIR, 'retirement.json');
const RETIREMENT_DEFAULTS = {
  target: 4000000,
  target_age: 65,
  current_age: 39,
  weekly_floor: 100,
  contribution_pct: 0.20,
  household_income_annual: null, // Jordan sets it; null => weekly buy = floor
  weekly_amount: 100,            // this week's buy, from the rule or edited
  kickstart: { amount: 100000, status: 'planned', note: 'Landing in a few months' },
  floor_allocation: { us: 70, intl: 20, bonds: 10 },
  roth: { provider: 'Alpaca', connected: false, accounts: { Jordan: 'not connected', 'Jordan Moore': 'not connected' } },
  contributions: [], // { id, date, amount, note, by }
  sweeps: [],        // { id, date, amount, note, by } — a record only, never a money move
};
function loadRetirement() {
  const saved = readJson(RETIREMENT_FILE, null);
  if (!saved) { writeJson(RETIREMENT_FILE, RETIREMENT_DEFAULTS); return JSON.parse(JSON.stringify(RETIREMENT_DEFAULTS)); }
  // Fill in any fields a fresh default gains later, without touching
  // what Jordan already set.
  const merged = { ...JSON.parse(JSON.stringify(RETIREMENT_DEFAULTS)), ...saved };
  merged.kickstart = { ...RETIREMENT_DEFAULTS.kickstart, ...(saved.kickstart || {}) };
  merged.floor_allocation = { ...RETIREMENT_DEFAULTS.floor_allocation, ...(saved.floor_allocation || {}) };
  merged.roth = { ...RETIREMENT_DEFAULTS.roth, ...(saved.roth || {}) };
  merged.roth.accounts = { ...RETIREMENT_DEFAULTS.roth.accounts, ...((saved.roth || {}).accounts || {}) };
  if (!Array.isArray(merged.contributions)) merged.contributions = [];
  if (!Array.isArray(merged.sweeps)) merged.sweeps = [];
  return merged;
}
function saveRetirement(plan) { writeJson(RETIREMENT_FILE, plan); }
function weeklyFromRule(plan) {
  if (typeof plan.household_income_annual === 'number' && plan.household_income_annual > 0) {
    return Math.max(plan.weekly_floor, Math.round(plan.contribution_pct * plan.household_income_annual / 52));
  }
  return plan.weekly_floor;
}
// Pace math — the same figures Jordan was shown Dec 2, computed here
// from the stored plan so the dashboard never hard-codes a number:
//   years to 65, lump grows at r, weekly buys grow ~8%/yr as income grows.
// Projections are shown at 8% (Floor only) and 9% (blended with the
// Engine). "On track" is judged on the 9% blend. Nothing here is a
// promise — the assumptions are printed next to the numbers.
function fvLump(amount, years, r) { return amount * Math.pow(1 + r, years); }
function fvGrowingWeekly(w0, years, r, growth) {
  const w = r / 52;
  let total = 0;
  for (let yr = 0; yr < years; yr++) {
    const wk = w0 * Math.pow(1 + growth, yr);
    total += wk * (((Math.pow(1 + w, 52) - 1) / w)) * Math.pow(1 + w, 52 * (years - yr - 1));
  }
  return total;
}
function pace(plan, whatWeHave) {
  const years = Math.max(1, (plan.target_age || 65) - (plan.current_age || 39));
  const growth = 0.08; // weekly buy grows ~8%/yr as income grows
  const lump = plan.kickstart && plan.kickstart.status === 'received' ? plan.kickstart.amount : 0;
  const lumpPlanned = plan.kickstart && plan.kickstart.status === 'planned' ? plan.kickstart.amount : 0;
  const lumpForProjection = lump + lumpPlanned; // the plan counts the kickstart once it is planned
  const w0 = plan.weekly_amount || plan.weekly_floor;
  const projected8 = fvLump(lumpForProjection, years, 0.08) + fvGrowingWeekly(w0, years, 0.08, growth);
  const projected9 = fvLump(lumpForProjection, years, 0.09) + fvGrowingWeekly(w0, years, 0.09, growth);
  // Weekly buy the plan needs to reach, at the 9% blend, if the buy
  // keeps growing ~8%/yr with income.
  const neededWeekly = Math.ceil(
    (plan.target - fvLump(lumpForProjection, years, 0.09)) / fvGrowingWeekly(1, years, 0.09, growth));
  return {
    years,
    what_we_have: whatWeHave,
    target: plan.target,
    target_age: plan.target_age,
    kickstart_planned: lumpPlanned,
    kickstart_received: lump,
    weekly_now: w0,
    weekly_rule: weeklyFromRule(plan),
    projected_at_8: Math.round(projected8),
    projected_at_9: Math.round(projected9),
    needed_weekly: neededWeekly,
    status: projected9 >= plan.target ? 'on track' : 'behind',
    assumptions: 'Weekly buys grow about 8% a year as income grows. 8% = the Floor on its own; 9% = blended with the Engine. The $100K kickstart is counted once it is planned.',
  };
}
// The Engine's rolling-year record, read ONLY from facts in the live
// book: closed entries with a realized P&L in the last 365 days.
// No closed entries yet -> nulls, and the UI says the record starts
// with the first finished play. Never a guess, never a projection.
function engineRecord() {
  const store = loadStore('live');
  const game = store.game || {};
  const closed = (game.closed || []).filter(c => c && typeof c.pnl === 'number');
  const cutoff = Date.now() - 365 * 24 * 60 * 60 * 1000;
  const year = closed.filter(c => {
    const t = Date.parse(c.closed_at || c.date || c.exited_at || '') || 0;
    return t >= cutoff;
  });
  const wins = year.filter(c => c.pnl >= 0).length;
  const losses = year.filter(c => c.pnl < 0).length;
  const pnl = year.reduce((s, c) => s + c.pnl, 0);
  return {
    finished_plays_12mo: year.length,
    wins,
    losses,
    pnl_12mo: Math.round(pnl * 100) / 100,
    has_record: year.length > 0,
  };
}
// What we have, in real money only: the live trading book's total
// (cash + money in open plays, the same total the Engine section
// shows) plus any kickstart money that has actually landed. The Floor
// is $0 until a Roth connects. Practice money is never counted here.
function whatWeHave() {
  const plan = loadRetirement();
  const store = loadStore('live');
  const g = store.game || {};
  const inPlay = (g.positions || []).reduce((s, p) => s + (p.cost || 0), 0);
  const liveTotal = (g.cash || 0) + inPlay;
  const kickstartIn = plan.kickstart && plan.kickstart.status === 'received' ? plan.kickstart.amount : 0;
  return { live_total: Math.round(liveTotal * 100) / 100, floor_value: 0, kickstart_in: kickstartIn, total: Math.round((liveTotal + kickstartIn) * 100) / 100 };
}

// The plan, the pace and the Engine's record — one call for the dashboard.
app.get('/api/retirement', requireAuth, (req, res) => {
  const plan = loadRetirement();
  const have = whatWeHave();
  res.json({
    plan,
    pace: pace(plan, have.total),
    have,
    engine: engineRecord(),
    me: req.player,
    players: PLAYERS,
  });
});

// The week's settings. Jordan edits the income and the week's buy;
// the buy can never drop below the $100 floor.
app.post('/api/retirement/settings', requireAuth, (req, res) => {
  const plan = loadRetirement();
  const b = req.body || {};
  if (b.household_income_annual !== undefined) {
    if (b.household_income_annual === null) plan.household_income_annual = null;
    else if (typeof b.household_income_annual === 'number' && b.household_income_annual >= 0) {
      plan.household_income_annual = Math.round(b.household_income_annual);
    } else return res.status(400).json({ error: 'household_income_annual must be a number, or null to clear it' });
  }
  if (b.weekly_amount !== undefined) {
    if (typeof b.weekly_amount !== 'number' || !isFinite(b.weekly_amount) || b.weekly_amount < plan.weekly_floor) {
      return res.status(400).json({ error: `weekly_amount must be at least the $${plan.weekly_floor} floor` });
    }
    plan.weekly_amount = Math.round(b.weekly_amount);
  }
  if (b.kickstart_status !== undefined) {
    if (!['planned', 'received'].includes(b.kickstart_status)) {
      return res.status(400).json({ error: 'kickstart_status must be "planned" or "received"' });
    }
    plan.kickstart.status = b.kickstart_status;
  }
  if (b.kickstart_amount !== undefined) {
    if (typeof b.kickstart_amount !== 'number' || b.kickstart_amount < 0) {
      return res.status(400).json({ error: 'kickstart_amount must be a number' });
    }
    plan.kickstart.amount = Math.round(b.kickstart_amount);
  }
  saveRetirement(plan);
  const have = whatWeHave();
  res.json({ ok: true, plan, pace: pace(plan, have.total), have });
});

// Record a weekly contribution — a record only. No money moves here;
// the money moves in Alpaca, and this is the diary of it.
app.post('/api/retirement/contribution', requireAuth, (req, res) => {
  const plan = loadRetirement();
  const b = req.body || {};
  if (typeof b.amount !== 'number' || !isFinite(b.amount) || b.amount <= 0) {
    return res.status(400).json({ error: 'amount must be a positive number' });
  }
  plan.contributions.push({
    id: 'contrib-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
    date: (b.date && /^\d{4}-\d{2}-\d{2}$/.test(b.date)) ? b.date : new Date().toISOString().slice(0, 10),
    amount: Math.round(b.amount * 100) / 100,
    note: String(b.note || ''),
    by: req.player,
  });
  saveRetirement(plan);
  res.json({ ok: true, contributions: plan.contributions });
});

// Record a monthly Engine → Floor sweep — a record only, never a money
// move. The sweep itself happens in Alpaca; this is the diary of it.
app.post('/api/retirement/sweep', requireAuth, (req, res) => {
  const plan = loadRetirement();
  const b = req.body || {};
  if (typeof b.amount !== 'number' || !isFinite(b.amount) || b.amount <= 0) {
    return res.status(400).json({ error: 'amount must be a positive number' });
  }
  plan.sweeps.push({
    id: 'sweep-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
    date: (b.date && /^\d{4}-\d{2}-\d{2}$/.test(b.date)) ? b.date : new Date().toISOString().slice(0, 10),
    amount: Math.round(b.amount * 100) / 100,
    note: String(b.note || ''),
    by: req.player,
  });
  saveRetirement(plan);
  res.json({ ok: true, sweeps: plan.sweeps });
});


// The HTML shell must NEVER come from a phone's cache: sendFile's default
// (public, max-age=0 + ETag) let iOS home-screen apps keep showing a
// pre-makeover board after a deploy (Dec 1). no-store forces a fresh
// shell on every open.
const NO_STORE = 'no-cache, no-store, must-revalidate';
app.get('/login', (req, res) => {
  if (sessionPlayer(req)) return res.redirect('/');
  res.set('Cache-Control', NO_STORE);
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/', requireAuth, (req, res) => {
  res.set('Cache-Control', NO_STORE);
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

// ---- board routes (signed-in players only) ------------------------------------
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
  const prevPick = existing ? existing.pick : null;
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
  // A new call (or a changed mind) tells the other player — same call
  // tapped twice doesn't.
  if (pick !== prevPick) {
    const words = pick === 'UP' ? 'called UP · makes money' : 'called DOWN · loses money';
    notifyOther(player, book, `${player} ${words} on ${positionName(pos)} · ${bookLabel(book)}`);
  }
  const bookPicks = picks.filter(p => (p.book || 'paper') === book);
  res.json({ ok: true, book, picks: bookPicks, scoreboard: scoreboard(bookPicks) });
});

// ---- notification + push endpoints (signed-in players only) -----------------
app.get('/api/notifications', requireAuth, (req, res) => {
  const mine = loadNotifications().filter(n => n.to === req.player);
  res.json({
    notifications: mine.slice().reverse(), // newest first
    unread: mine.filter(n => !n.read).length,
    me: req.player,
  });
});

// Opening the bell list marks everything read.
app.post('/api/notifications/read', requireAuth, (req, res) => {
  const list = loadNotifications();
  let changed = false;
  for (const n of list) {
    if (n.to === req.player && !n.read) { n.read = true; changed = true; }
  }
  if (changed) writeJson(NOTIFICATIONS_FILE, list);
  res.json({ ok: true, unread: 0 });
});

// The VAPID public key is public by design — the browser needs it to
// subscribe. 503 while the server has no keys yet: the board explains.
app.get('/api/push/vapid-public-key', requireAuth, (req, res) => {
  if (!PUSH_ENABLED) return res.status(503).json({ error: 'push is not switched on at the server yet' });
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// A subscription is stored under whoever is signed in — the request
// never names a player, and a spoofed one is ignored.
app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const sub = (req.body && (req.body.subscription || req.body)) || {};
  const endpoint = sub.endpoint;
  const keys = sub.keys || {};
  if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(endpoint) ||
      typeof keys.p256dh !== 'string' || !keys.p256dh || typeof keys.auth !== 'string' || !keys.auth) {
    return res.status(400).json({ error: 'a push subscription with endpoint + keys.p256dh + keys.auth is required' });
  }
  const list = loadPushSubs().filter(s => s.endpoint !== endpoint); // one row per device endpoint
  list.push({ player: req.player, endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, created_at: new Date().toISOString() });
  savePushSubs(list);
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint !== 'string' || !endpoint) return res.status(400).json({ error: 'endpoint is required' });
  savePushSubs(loadPushSubs().filter(s => !(s.endpoint === endpoint && s.player === req.player)));
  res.json({ ok: true });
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
    // Optional "plain breakdown" fields (bot-supplied; display only):
    // the play in beginner words — what it is, what it costs, the most
    // that can be lost, and exactly when Merlin sells it. Absent on
    // older proposals; the card then falls back to its plain form.
    what_it_is: String(b.what_it_is || ''),
    cost_dollars: typeof b.cost_dollars === 'number' ? b.cost_dollars : null,
    max_loss_dollars: typeof b.max_loss_dollars === 'number' ? b.max_loss_dollars : null,
    sell_if_drops: String(b.sell_if_drops || ''),
    sell_if_rises: String(b.sell_if_rises || ''),
    sell_by: String(b.sell_by || ''),
    honest_take: String(b.honest_take || ''),
    gear: b.gear === 'scalp' ? 'scalp' : null,
    risk: ['steady', 'balanced', 'fences'].includes(b.risk) ? b.risk : null,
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

// The bot asks what is already live in the inbox before it files:
// every proposal whose status is not final (pending / ready /
// released), both books. Same key as the other bot doors. This list
// is the ground truth the bot dedupes against — its local ledger can
// miss proposals filed before the ledger existed, so the ledger alone
// can never prove a contract is unfiled.
app.get('/api/proposals/pending', (req, res) => {
  if (!requireSyncSecret(req, res)) return;
  const live = refreshProposals()
    .filter(p => ['pending', 'ready', 'released'].includes(p.status))
    .map(p => ({ id: p.id, book: p.book, instrument: p.instrument,
                 status: p.status, title: p.title, mode: p.mode,
                 gear: p.gear || null, est_cost: p.est_cost,
                 expires_at: p.expires_at }));
  res.json({ proposals: live });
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
  const hadMyYes = (p.approvals || []).includes(req.player);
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
  // Tell the other player what just happened (a repeat YES from the
  // same player changes nothing, so it says nothing).
  if (action === 'approve' && !hadMyYes) {
    notifyOther(req.player, p.book, p.status === 'ready'
      ? `${req.player} tapped YES on ${playName(p)} · ${bookLabel(p.book)} — both yeses are in! It just needs the magic tap.`
      : `${req.player} tapped YES on ${playName(p)} · ${bookLabel(p.book)} — still needs your yes`);
  } else if (action === 'deny') {
    notifyOther(req.player, p.book, `${req.player} said NO to ${playName(p)} · ${bookLabel(p.book)} — that play is dead`);
  } else if (action === 'release') {
    notifyOther(req.player, p.book, `${req.player} released ${playName(p)} · ${bookLabel(p.book)} — it's going in`);
  }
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
  notifyOther(req.player, book, `${req.player} started a hunt: ${RISK_LABELS_SERVER[risk] || risk} · ${bookLabel(book)}`);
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
  // The hunt's answer goes to the player who did NOT start it.
  const audience = otherPlayer(hunt.requested_by);
  if (audience) {
    if (status === 'found') {
      let name = 'a new play';
      if (hunt.proposal_id) {
        const prop = refreshProposals().find(x => x.id === hunt.proposal_id);
        if (prop) name = playName(prop);
      }
      notify(audience, hunt.requested_by, hunt.book, `The hunt found one: ${name} · ${bookLabel(hunt.book)} — it's in your inbox`);
    } else {
      const noteText = (hunt.result_note || 'nothing passed the filters').trim();
      const short = noteText.length > 140 ? noteText.slice(0, 137).trimEnd() + '…' : noteText;
      notify(audience, hunt.requested_by, hunt.book, `The hunt stood down: ${short} · ${bookLabel(hunt.book)}`);
    }
  }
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

// ---- PWA shell: manifest, service worker, icons -----------------------------
// Apple only allows Web Push for a site added to the Home Screen, so the
// app must be installable: manifest + service worker + icons. The icons
// are generated in memory with stdlib zlib (green chart bars on near-
// black, the app's branding) so no binary files ever enter the repo.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function makeIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const setPx = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
  };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) setPx(x, y, 17, 17, 17); // near-black
  // Four green bars climbing left → right, like a chart going up.
  const base = Math.round(size * 0.80);
  const barW = Math.round(size * 0.13);
  const gap = Math.round(size * 0.065);
  const heights = [0.24, 0.40, 0.58, 0.78];
  let x = Math.round(size * 0.13);
  for (const hf of heights) {
    const top = base - Math.round(size * hf);
    for (let bx = x; bx < x + barW; bx++) for (let by = top; by < base; by++) setPx(bx, by, 22, 163, 74);
    x += barW + gap;
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const iconCache = {};
function iconPng(size) {
  if (!iconCache[size]) iconCache[size] = makeIconPng(size);
  return iconCache[size];
}
app.get('/icons/icon-192.png', (req, res) => res.type('png').send(iconPng(192)));
app.get('/icons/icon-512.png', (req, res) => res.type('png').send(iconPng(512)));
app.get('/icons/apple-touch-icon.png', (req, res) => res.type('png').send(iconPng(180)));
app.get('/apple-touch-icon.png', (req, res) => res.type('png').send(iconPng(180)));

const MANIFEST = {
  name: 'Our Investing',
  short_name: 'Our Investing',
  description: "Jordan & Jordan Moore's retirement plan — Floor + Engine investing, both players approve every play.",
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: '#ffffff',
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  ],
};
app.get('/manifest.webmanifest', (req, res) => {
  res.set('Content-Type', 'application/manifest+json').send(JSON.stringify(MANIFEST, null, 2));
});
app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript').set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});

app.listen(PORT, () => {
  console.log(`Our Investing board on port ${PORT} (data: ${DATA_DIR})`);
});
