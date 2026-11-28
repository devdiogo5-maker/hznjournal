'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const { DATABASE_URL, APP_USER, APP_PASSWORD, SESSION_SECRET } = process.env;
const PORT = Number(process.env.PORT) || 3000;

if (!DATABASE_URL || !APP_USER || !APP_PASSWORD || !SESSION_SECRET) {
  console.error('Faltam variáveis de ambiente: DATABASE_URL, APP_USER, APP_PASSWORD, SESSION_SECRET');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

/* ------------------------------------------------------------------ */
/* Sessão (cookie assinado, um só utilizador)                          */
/* ------------------------------------------------------------------ */

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

const sign = (data) =>
  crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');

function makeToken() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_MS })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function validToken(token) {
  if (!token) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(payload));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now();
  } catch {
    return false;
  }
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function setSessionCookie(req, res, token, maxAgeMs) {
  const flags = ['HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (req.secure) flags.push('Secure');
  res.setHeader('Set-Cookie', `session=${token}; ${flags.join('; ')}`);
}

// Limite simples de tentativas de login: 10 por IP em 15 minutos.
const attempts = new Map();
const isBlocked = (ip) => {
  const e = attempts.get(ip);
  return !!e && e.reset > Date.now() && e.count >= 10;
};
const registerFail = (ip) => {
  const now = Date.now();
  let e = attempts.get(ip);
  if (!e || e.reset < now) {
    e = { count: 0, reset: now + 15 * 60 * 1000 };
    attempts.set(ip, e);
  }
  e.count += 1;
};

function requireAuth(req, res, next) {
  if (validToken(getCookie(req, 'session'))) return next();
  res.status(401).json({ error: 'Sessão terminada. Inicia sessão outra vez.' });
}

/* ------------------------------------------------------------------ */
/* Preços da MEXC (API pública, sem chave)                             */
/* ------------------------------------------------------------------ */

const SPOT_URL = 'https://api.mexc.com/api/v3/ticker/price';
const FUTURES_URL = 'https://contract.mexc.com/api/v1/contract/ticker';
const PRICE_TTL_MS = 2500;

const priceCache = { spot: {}, futures: {}, at: 0, ok: false, inflight: null };

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function refreshPrices() {
  if (Date.now() - priceCache.at < PRICE_TTL_MS) return Promise.resolve();
  if (priceCache.inflight) return priceCache.inflight;

  priceCache.inflight = (async () => {
    const [spot, futures] = await Promise.allSettled([fetchJson(SPOT_URL), fetchJson(FUTURES_URL)]);
    let anyOk = false;

    if (spot.status === 'fulfilled' && Array.isArray(spot.value)) {
      const map = {};
      for (const t of spot.value) {
        const p = Number(t.price);
        if (t.symbol && Number.isFinite(p)) map[t.symbol] = p;
      }
      priceCache.spot = map;
      anyOk = true;
    } else {
      console.warn('Preços spot indisponíveis:', spot.reason && spot.reason.message);
    }

    if (futures.status === 'fulfilled' && futures.value && Array.isArray(futures.value.data)) {
      const map = {};
      for (const t of futures.value.data) {
        const p = Number(t.lastPrice);
        // Contratos vêm como "BTC_USDT"; guardamos como "BTCUSDT".
        if (t.symbol && Number.isFinite(p)) map[String(t.symbol).replace(/_/g, '')] = p;
      }
      priceCache.futures = map;
      anyOk = true;
    } else {
      console.warn('Preços futuros indisponíveis:', futures.reason && futures.reason.message);
    }

    priceCache.ok = anyOk;
    priceCache.at = Date.now();
  })().finally(() => {
    priceCache.inflight = null;
  });

  return priceCache.inflight;
}

const parseSymbols = (v) =>
  String(v || '')
    .split(',')
    .map((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .filter(Boolean)
    .slice(0, 100);

/* ------------------------------------------------------------------ */
/* Validação das trades                                                */
/* ------------------------------------------------------------------ */

function bad(message) {
  const e = new Error(message);
  e.status = 400;
  throw e;
}

function parseTrade(b) {
  b = b || {};
  const market = b.market;
  if (market !== 'spot' && market !== 'futures') bad('Mercado inválido.');

  const symbol = String(b.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (symbol.length < 3 || symbol.length > 20) bad('Par inválido. Exemplo: BTCUSDT.');

  const side = market === 'spot' ? 'long' : b.side;
  if (side !== 'long' && side !== 'short') bad('Direção inválida.');

  const size = Number(b.size_usdt);
  if (!Number.isFinite(size) || size <= 0) bad('O tamanho tem de ser maior que zero.');

  const leverage = market === 'spot' ? 1 : Number(b.leverage || 1);
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 1000) bad('Alavancagem inválida.');

  const entry = Number(b.entry_price);
  if (!Number.isFinite(entry) || entry <= 0) bad('O preço de entrada tem de ser maior que zero.');

  let exit = null;
  if (b.exit_price !== null && b.exit_price !== undefined && b.exit_price !== '') {
    exit = Number(b.exit_price);
    if (!Number.isFinite(exit) || exit <= 0) bad('O preço de saída tem de ser maior que zero.');
  }

  const fees = b.fees === undefined || b.fees === null || b.fees === '' ? 0 : Number(b.fees);
  if (!Number.isFinite(fees) || fees < 0) bad('As taxas não podem ser negativas.');

  const openedAt = b.opened_at ? new Date(b.opened_at) : new Date();
  if (Number.isNaN(openedAt.getTime())) bad('Data de entrada inválida.');

  let closedAt = null;
  if (exit !== null) {
    closedAt = b.closed_at ? new Date(b.closed_at) : new Date();
    if (Number.isNaN(closedAt.getTime())) bad('Data de saída inválida.');
  }

  const notes = String(b.notes || '').slice(0, 500);

  return { market, symbol, side, size, leverage, entry, exit, fees, openedAt, closedAt, notes };
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
  next();
});

app.use(express.json({ limit: '50kb' }));

app.get('/health', (req, res) => res.send('ok'));

app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  if (isBlocked(ip)) {
    return res.status(429).json({ error: 'Demasiadas tentativas. Tenta outra vez dentro de 15 minutos.' });
  }
  const { user, password } = req.body || {};
  const okUser = safeEqual(user || '', APP_USER);
  const okPass = safeEqual(password || '', APP_PASSWORD);
  if (!(okUser && okPass)) {
    registerFail(ip);
    return res.status(401).json({ error: 'Utilizador ou password incorretos.' });
  }
  attempts.delete(ip);
  setSessionCookie(req, res, makeToken(), SESSION_MS);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  setSessionCookie(req, res, '', 0);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ ok: true }));

app.get(
  '/api/trades',
  requireAuth,
  wrap(async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM trades ORDER BY opened_at DESC, id DESC');
    res.json(rows);
  })
);

app.post(
  '/api/trades',
  requireAuth,
  wrap(async (req, res) => {
    const t = parseTrade(req.body);
    const { rows } = await pool.query(
      `INSERT INTO trades
         (market, symbol, side, size_usdt, leverage, entry_price, exit_price, fees, opened_at, closed_at, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [t.market, t.symbol, t.side, t.size, t.leverage, t.entry, t.exit, t.fees, t.openedAt, t.closedAt, t.notes]
    );
    res.status(201).json(rows[0]);
  })
);

app.put(
  '/api/trades/:id',
  requireAuth,
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) bad('Trade inválida.');
    const t = parseTrade(req.body);
    const { rows } = await pool.query(
      `UPDATE trades SET
         market=$1, symbol=$2, side=$3, size_usdt=$4, leverage=$5, entry_price=$6,
         exit_price=$7, fees=$8, opened_at=$9, closed_at=$10, notes=$11
       WHERE id=$12
       RETURNING *`,
      [t.market, t.symbol, t.side, t.size, t.leverage, t.entry, t.exit, t.fees, t.openedAt, t.closedAt, t.notes, id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Trade não encontrada.' });
    res.json(rows[0]);
  })
);

app.delete(
  '/api/trades/:id',
  requireAuth,
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) bad('Trade inválida.');
    const { rowCount } = await pool.query('DELETE FROM trades WHERE id=$1', [id]);
    if (!rowCount) return res.status(404).json({ error: 'Trade não encontrada.' });
    res.status(204).end();
  })
);

app.get(
  '/api/prices',
  requireAuth,
  wrap(async (req, res) => {
    await refreshPrices();
    const pick = (map, symbols) => {
      const out = {};
      for (const s of symbols) if (map[s] !== undefined) out[s] = map[s];
      return out;
    };
    res.json({
      ok: priceCache.ok,
      at: priceCache.at,
      spot: pick(priceCache.spot, parseSymbols(req.query.spot)),
      futures: pick(priceCache.futures, parseSymbols(req.query.futures)),
    });
  })
);

// Lista de moedas negociáveis (pares em USDT) com o preço atual, para o seletor.
app.get(
  '/api/symbols',
  requireAuth,
  wrap(async (req, res) => {
    const market = req.query.market === 'futures' ? 'futures' : 'spot';
    await refreshPrices();
    const map = priceCache[market];
    const symbols = Object.keys(map)
      .filter((s) => s.endsWith('USDT') && s.length > 4)
      .sort()
      .map((s) => ({ s, p: map[s] }));
    res.json({ ok: priceCache.ok, market, symbols });
  })
);

app.use('/api', (req, res) => res.status(404).json({ error: 'Não encontrado.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Pedido inválido.' });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Erro no servidor.' });
});

/* ------------------------------------------------------------------ */
/* Arranque                                                            */
/* ------------------------------------------------------------------ */

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS trades (
      id          SERIAL PRIMARY KEY,
      market      TEXT NOT NULL CHECK (market IN ('spot','futures')),
      symbol      TEXT NOT NULL,
      side        TEXT NOT NULL CHECK (side IN ('long','short')),
      size_usdt   DOUBLE PRECISION NOT NULL,
      leverage    DOUBLE PRECISION NOT NULL DEFAULT 1,
      entry_price DOUBLE PRECISION NOT NULL,
      exit_price  DOUBLE PRECISION,
      fees        DOUBLE PRECISION NOT NULL DEFAULT 0,
      opened_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      closed_at   TIMESTAMPTZ,
      notes       TEXT NOT NULL DEFAULT '',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

init()
  .then(() => app.listen(PORT, () => console.log(`Journal a correr na porta ${PORT}`)))
  .catch((err) => {
    console.error('Falha ao arrancar:', err);
    process.exit(1);
  });
