'use strict';

const $ = (sel, root = document) => root.querySelector(sel);

function loadUnit() {
  try {
    const u = localStorage.getItem('journal-unit');
    if (u === 'USDT' || u === 'USD' || u === '%') return u;
  } catch { /* sem storage */ }
  return 'USDT';
}

const state = {
  trades: [],
  prices: { spot: {}, futures: {} },
  live: false,
  authed: false,
  editing: null,
  unit: loadUnit(),
  chartScope: 'all',
  symbols: { spot: null, futures: null },
};

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    showLogin();
    throw new Error('Sessão terminada. Inicia sessão outra vez.');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || 'Erro inesperado.');
  return data;
}

/* PURE-START (sem acesso ao DOM) ------------------------------------ */

/* ------------------------------------------------------------------ */
/* Cálculos                                                            */
/* ------------------------------------------------------------------ */

function livePrice(t) {
  const map = state.prices[t.market] || {};
  return map[t.symbol] ?? null;
}

const marginOf = (t) => t.size_usdt / (t.leverage || 1);

// Resultado de uma trade. Fechada: usa o preço de saída. Aberta: usa o preço atual.
function calcTrade(t) {
  const closed = t.exit_price != null;
  const px = closed ? t.exit_price : livePrice(t);
  if (px == null) return { closed, px: null, pnl: null, pct: null };
  const dir = t.side === 'long' ? 1 : -1;
  const gross = (dir * (px - t.entry_price) / t.entry_price) * t.size_usdt;
  const pnl = gross - (t.fees || 0);
  return { closed, px, pnl, pct: (pnl / marginOf(t)) * 100 };
}

function summarize(trades) {
  const s = { realized: 0, unrealized: 0, open: 0, closed: 0, wins: 0, marginClosed: 0, marginOpen: 0 };
  for (const t of trades) {
    const c = calcTrade(t);
    if (c.closed) {
      s.closed += 1;
      s.realized += c.pnl;
      s.marginClosed += marginOf(t);
      if (c.pnl > 0) s.wins += 1;
    } else {
      s.open += 1;
      if (c.pnl != null) {
        s.unrealized += c.pnl;
        s.marginOpen += marginOf(t);
      }
    }
  }
  s.total = s.realized + s.unrealized;
  s.margin = s.marginClosed + s.marginOpen;
  s.winRate = s.closed ? (s.wins / s.closed) * 100 : null;
  s.roi = s.margin ? (s.total / s.margin) * 100 : null;
  s.realizedPct = s.marginClosed ? (s.realized / s.marginClosed) * 100 : null;
  s.unrealizedPct = s.marginOpen ? (s.unrealized / s.marginOpen) * 100 : null;
  return s;
}

/* ------------------------------------------------------------------ */
/* Formatação e unidade (USDT / USD / %)                               */
/* ------------------------------------------------------------------ */

const nf0 = new Intl.NumberFormat('pt-PT', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('pt-PT', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function signed(v, fmt, dec = 2, prefix = '') {
  if (v == null || !Number.isFinite(v)) return '—';
  const f = 10 ** dec;
  const r = Math.round(v * f) / f;
  const sign = r > 0 ? '+' : r < 0 ? '−' : '';
  return sign + prefix + fmt.format(Math.abs(r));
}
const fmtMoney = (v) => signed(v, nf2, 2);
const fmtUsdSigned = (v) => signed(v, nf2, 2, '$');
const fmtPct = (v) => (v == null || !Number.isFinite(v) ? '—' : signed(v, nf1, 1) + '%');
const fmtUsd = (v) => nf2.format(v);

// Valor principal e secundário conforme a unidade escolhida.
function showVal(pnl, pct) {
  if (state.unit === '%') return fmtPct(pct);
  if (state.unit === 'USD') return fmtUsdSigned(pnl);
  return fmtMoney(pnl);
}
function showAlt(pnl, pct) {
  return state.unit === '%' ? `${fmtMoney(pnl)} USDT` : fmtPct(pct);
}
const unitName = () => (state.unit === 'USD' ? 'USD' : 'USDT');
const sizeText = (v) => (state.unit === 'USD' ? '$' + fmtUsd(v) : fmtUsd(v));

function fmtPrice(p) {
  if (p == null) return '—';
  const d = p >= 1000 ? 2 : p >= 1 ? 4 : p >= 0.01 ? 6 : 8;
  return p.toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: d });
}

const tone = (v) => (v > 0.004 ? 'gain' : v < -0.004 ? 'loss' : '');

const fmtDay = (iso) =>
  new Date(iso).toLocaleDateString('pt-PT', { day: '2-digit', month: 'short' }).replace('.', '');

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/* ------------------------------------------------------------------ */
/* Dados e desenho dos gráficos (SVG sem bibliotecas)                  */
/* ------------------------------------------------------------------ */

// Evolução do resultado acumulado: começa a 0, sobe/desce a cada trade fechada
// e termina "agora" com o resultado em aberto, ao preço atual.
function equitySeries(trades) {
  if (!trades.length) return [];
  const now = Date.now();
  const rows = trades.map((t) => ({ t, c: calcTrade(t), m: marginOf(t) }));
  const closed = rows
    .filter((r) => r.c.closed)
    .map((r) => ({ ...r, time: new Date(r.t.closed_at).getTime() }))
    .sort((a, b) => a.time - b.time);
  const open = rows.filter((r) => !r.c.closed && r.c.pnl != null);
  const start = Math.min(...trades.map((t) => new Date(t.opened_at).getTime()));

  const pts = [{ time: start, pnl: 0, pct: 0, label: 'Início' }];
  let cum = 0;
  let cm = 0;
  for (const r of closed) {
    cum += r.c.pnl;
    cm += r.m;
    pts.push({ time: Math.max(r.time, start), pnl: cum, pct: cm ? (cum / cm) * 100 : 0, label: r.t.symbol });
  }
  if (open.length) {
    const u = open.reduce((a, r) => a + r.c.pnl, 0);
    const om = open.reduce((a, r) => a + r.m, 0);
    const tot = cum + u;
    const mm = cm + om;
    const last = pts[pts.length - 1].time;
    pts.push({ time: Math.max(now, last), pnl: tot, pct: mm ? (tot / mm) * 100 : 0, label: 'Agora', live: true });
  }
  return pts;
}

// Uma barra por trade (as 40 mais recentes): fechadas por data de saída, abertas no fim.
function barItems(trades) {
  const now = Date.now();
  return trades
    .map((t) => {
      const c = calcTrade(t);
      return { t, c, time: c.closed ? new Date(t.closed_at).getTime() : now };
    })
    .filter((x) => x.c.pnl != null)
    .sort((a, b) => a.time - b.time)
    .slice(-40)
    .map((x) => {
      const lev = x.t.market === 'futures' ? ` ${x.t.side} ${nf1.format(x.t.leverage).replace(',0', '')}x` : '';
      const status = x.c.closed ? '' : ' (aberta)';
      return {
        label: x.t.symbol.replace(/(USDT|USDC)$/, ''),
        title: `${x.t.symbol}${lev}${status}: ${fmtMoney(x.c.pnl)} USDT (${fmtPct(x.c.pct)})`,
        v: state.unit === '%' ? x.c.pct : x.c.pnl,
        open: !x.c.closed,
      };
    });
}

function axisFmt(v) {
  const abs = Math.abs(v);
  let t;
  if (abs >= 1000) t = nf1.format(abs / 1000).replace(',0', '') + 'k';
  else if (abs >= 100) t = nf0.format(abs);
  else if (abs >= 10) t = nf1.format(abs).replace(',0', '');
  else t = nf2.format(abs);
  const prefix = state.unit === 'USD' ? '$' : '';
  const suffix = state.unit === '%' ? '%' : '';
  return (v < -1e-9 ? '−' : '') + prefix + t + suffix;
}

function yScale(values, H, T, B) {
  let lo = Math.min(0, ...values);
  let hi = Math.max(0, ...values);
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.1;
  hi += pad;
  lo -= pad;
  const y = (v) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  return { lo, hi, y };
}

function gridLines(lo, hi, y, W, L, R) {
  let out = '';
  for (let i = 0; i <= 3; i++) {
    const v = lo + ((hi - lo) * i) / 3;
    const yy = y(v).toFixed(1);
    out += `<line class="ch-grid" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/>`;
    out += `<text x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${axisFmt(v)}</text>`;
  }
  return out;
}

function lineChart(points, W) {
  if (points.length < 2) return '';
  const H = 220, L = 58, R = 14, T = 14, B = 26;
  const val = (p) => (state.unit === '%' ? p.pct : p.pnl);
  const { lo, hi, y } = yScale(points.map(val), H, T, B);

  const t0 = points[0].time;
  let t1 = points[points.length - 1].time;
  if (t1 <= t0) t1 = t0 + 864e5;
  const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);

  const pts = points.map((p) => [x(p.time), y(val(p))]);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  const y0 = y(0).toFixed(1);
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)} ${y0} L${pts[0][0].toFixed(1)} ${y0} Z`;
  const cls = val(points[points.length - 1]) >= 0 ? 'up' : 'down';

  const dots = points
    .map((p, i) => {
      const tip = `${p.label}: ${showVal(p.pnl, p.pct)}`;
      return `<circle class="ch-dot${p.live ? ' live' : ''}" cx="${pts[i][0].toFixed(1)}" cy="${pts[i][1].toFixed(1)}" r="${p.live ? 5 : 3.5}"><title>${esc(tip)}</title></circle>`;
    })
    .join('');

  return `<svg class="chart ${cls}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Evolução do resultado acumulado">
    ${gridLines(lo, hi, y, W, L, R)}
    <line class="ch-zero" x1="${L}" x2="${W - R}" y1="${y0}" y2="${y0}"/>
    <path class="ch-area" d="${area}"/>
    <path class="ch-line" d="${line}"/>
    ${dots}
    <text x="${L}" y="${H - 6}" text-anchor="start">${fmtDay(t0)}</text>
    <text x="${W - R}" y="${H - 6}" text-anchor="end">${fmtDay(t1)}</text>
  </svg>`;
}

function barChart(items, W) {
  if (!items.length) return '';
  const H = 200, L = 58, R = 14, T = 12, B = 24;
  const { lo, hi, y } = yScale(items.map((i) => i.v), H, T, B);
  const n = items.length;
  const step = (W - L - R) / n;
  const bw = Math.max(2, Math.min(34, step * 0.7));
  const y0 = y(0);

  const bars = items
    .map((it, i) => {
      const cx = L + step * (i + 0.5);
      const yy = y(it.v);
      const top = Math.min(yy, y0);
      const h = Math.max(1, Math.abs(yy - y0));
      const cls = `bar ${it.v >= 0 ? 'up' : 'down'}${it.open ? ' open' : ''}`;
      return `<rect class="${cls}" x="${(cx - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}"><title>${esc(it.title)}</title></rect>`;
    })
    .join('');

  const labels =
    n <= 14 && step >= 34
      ? items
          .map((it, i) => `<text x="${(L + step * (i + 0.5)).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(it.label.slice(0, 5))}</text>`)
          .join('')
      : '';

  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Resultado por trade">
    ${gridLines(lo, hi, y, W, L, R)}
    <line class="ch-zero" x1="${L}" x2="${W - R}" y1="${y0.toFixed(1)}" y2="${y0.toFixed(1)}"/>
    ${bars}
    ${labels}
  </svg>`;
}

/* PURE-END ----------------------------------------------------------- */

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */

function setHtml(el, html) {
  if (el._html !== html) {
    el.innerHTML = html;
    el._html = html;
  }
}

function renderUnit() {
  document.querySelectorAll('[data-unit]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.unit === state.unit));
  });
}

function renderHero(all, spot, futures) {
  const s = summarize(all);
  const sp = summarize(spot);
  const fu = summarize(futures);
  const has = all.length > 0;
  const totalText = has ? showVal(s.total, s.roi) : state.unit === '%' ? '0,0%' : state.unit === 'USD' ? '$0,00' : '0,00';
  const sub =
    state.unit === '%'
      ? `${has ? fmtMoney(s.total) : '0,00'} USDT`
      : `${unitName()}${s.roi == null ? '' : ' · ' + fmtPct(s.roi) + ' sobre a margem'}`;

  setHtml(
    $('#hero'),
    `<div class="in">
      <div class="hero-top">
        <div class="cell">
          <span class="lbl">Trades</span>
          <p class="val">${all.length}</p>
          <p class="sub">${plural(s.open, 'aberta', 'abertas')}, ${plural(s.closed, 'fechada', 'fechadas')}</p>
        </div>
        <div class="cell c-total">
          <span class="lbl">Resultado total</span>
          <p class="dots ${has ? tone(s.total) : ''}">${esc(totalText)}</p>
          <p class="sub">${esc(sub)}</p>
        </div>
      </div>
      <div class="hero-bottom">
        <div class="cell"><span class="lbl">Spot</span><p class="val ${tone(sp.total)}">${showVal(sp.total, sp.roi)}</p></div>
        <div class="cell"><span class="lbl">Futuros</span><p class="val ${tone(fu.total)}">${showVal(fu.total, fu.roi)}</p></div>
        <div class="cell"><span class="lbl">Realizado</span><p class="val ${tone(s.realized)}">${showVal(s.realized, s.realizedPct)}</p><p class="sub">Acerto ${s.winRate == null ? '—' : nf1.format(s.winRate) + '%'}</p></div>
        <div class="cell"><span class="lbl">Em aberto</span><p class="val ${tone(s.unrealized)}">${showVal(s.unrealized, s.unrealizedPct)}</p></div>
      </div>
    </div>`
  );
}

function renderCharts(depth = 0) {
  const el = $('#sec-charts');
  const scope = state.chartScope;
  const trades = scope === 'all' ? state.trades : state.trades.filter((t) => t.market === scope);
  // largura real de um bloco (a coluna lateral é estreita, o telemóvel também)
  const probe = el.querySelector('.chart-block');
  const avail = probe ? probe.clientWidth : 0;
  const W = Math.max(240, Math.floor((avail || el.clientWidth || 360) - 44));

  const eq = lineChart(equitySeries(trades), W);
  const bars = barChart(barItems(trades), W);
  const empty = '<p class="empty">Ainda não há dados para este gráfico. Regista uma trade para começares.</p>';
  const btn = (k, label) => `<button type="button" data-scope="${k}" aria-pressed="${scope === k}">${label}</button>`;
  const what = state.unit === '%' ? 'retorno sobre a margem, %' : `resultado acumulado, ${unitName()}`;

  setHtml(
    el,
    `<div class="in">
      <div class="charts-head">
        <h2>Gráficos</h2>
        <div class="seg" role="group" aria-label="Âmbito do gráfico">
          ${btn('all', 'Total')}${btn('spot', 'Spot')}${btn('futures', 'Futuros')}
        </div>
      </div>
      <div class="chart-body">
        <div class="chart-block">
          <span class="lbl">Portfolio (${what})</span>
          ${eq || empty}
        </div>
        <div class="chart-block">
          <span class="lbl">Resultado por trade (${state.unit === '%' ? '%' : unitName()})</span>
          ${bars || empty}
        </div>
      </div>
    </div>`
  );

  // se a largura real for diferente da usada (1.º desenho, outro layout), redesenha uma vez
  if (depth < 1) {
    const now = el.querySelector('.chart-block');
    if (now && Math.abs(now.clientWidth - 44 - W) > 6) renderCharts(depth + 1);
  }
}

function rowHtml(t) {
  const c = calcTrade(t);
  const tag =
    t.market === 'futures'
      ? `<span class="pos ${t.side}">${t.side === 'long' ? 'Long' : 'Short'}<i>${nf1.format(t.leverage).replace(',0', '')}x</i></span>`
      : '';
  const note = t.notes ? `<span class="note">${esc(t.notes)}</span>` : '';

  let priceLabel;
  let priceCell;
  if (c.closed) {
    priceLabel = 'Saída';
    priceCell = fmtPrice(t.exit_price);
  } else {
    priceLabel = 'Atual';
    priceCell = c.px != null ? fmtPrice(c.px) : '<span class="muted">sem preço</span>';
  }

  const dates = c.closed
    ? `${fmtDay(t.opened_at)} – ${fmtDay(t.closed_at)}`
    : `${fmtDay(t.opened_at)} · <span class="badge-open">Aberta</span>`;

  const res =
    c.pnl == null
      ? '<span class="muted">—</span>'
      : `<span class="res ${tone(c.pnl)}">${showVal(c.pnl, c.pct)}<small>${showAlt(c.pnl, c.pct)}</small></span>`;

  const actions = `
    <div class="row-actions">
      ${c.closed ? '' : `<button class="btn small" data-act="close" data-id="${t.id}">Fechar</button>`}
      <button class="btn small" data-act="edit" data-id="${t.id}">Editar</button>
    </div>`;

  return `
    <tr>
      <td class="cell-sym"><span class="sym">${esc(t.symbol)}</span>${tag}${note}</td>
      <td class="num" data-label="Tamanho"><span class="stk"><span class="v">${sizeText(t.size_usdt)}</span><small>Entrada ${fmtPrice(t.entry_price)}</small></span></td>
      <td class="num" data-label="${priceLabel}"><span class="stk"><span class="v">${priceCell}</span><small>${dates}</small></span></td>
      <td class="num cell-res" data-label="Resultado">${res}</td>
      <td class="cell-act">${actions}</td>
    </tr>`;
}

function renderMarket(el, title, trades, emptyText) {
  const s = summarize(trades);
  const sorted = [...trades].sort((a, b) => {
    const ao = a.exit_price == null ? 0 : 1;
    const bo = b.exit_price == null ? 0 : 1;
    if (ao !== bo) return ao - bo; // abertas primeiro
    return new Date(b.opened_at) - new Date(a.opened_at);
  });

  const body = sorted.length
    ? `<table>
        <thead><tr>
          <th>Moeda</th><th class="num">Tamanho (${unitName()}) / Entrada</th>
          <th class="num">Atual / Saída</th><th class="num">Resultado (${state.unit})</th><th></th>
        </tr></thead>
        <tbody>${sorted.map(rowHtml).join('')}</tbody>
      </table>`
    : `<p class="empty">${emptyText}</p>`;

  const head = trades.length ? showVal(s.total, s.roi) : state.unit === '%' ? '0,0%' : state.unit === 'USD' ? '$0,00' : '0,00';
  const suffix = state.unit === 'USDT' ? ' USDT' : '';

  setHtml(
    el,
    `<div class="in">
      <div class="market-head">
        <h2>${title}</h2>
        <span class="pnl ${tone(s.total)}">${head}${suffix}</span>
        <p class="counts">
          <span>${plural(s.open, 'aberta', 'abertas')}</span>
          <span>${plural(s.closed, 'fechada', 'fechadas')}</span>
          <span>Realizado ${showVal(s.realized, s.realizedPct)}</span>
        </p>
      </div>
      ${body}
    </div>`
  );
}

function renderStatus() {
  const el = $('#status');
  const hasOpen = state.trades.some((t) => t.exit_price == null);
  let cls = '';
  let text = 'Sem trades abertas';
  if (hasOpen) {
    cls = state.live ? 'live' : 'down';
    text = state.live ? 'Preços ao vivo' : 'Sem ligação aos preços';
  }
  el.className = `status ${cls}`;
  el.innerHTML = `<span>${text}</span>`;
}

function render() {
  const spot = state.trades.filter((t) => t.market === 'spot');
  const futures = state.trades.filter((t) => t.market === 'futures');
  renderUnit();
  renderHero(state.trades, spot, futures);
  renderCharts();
  renderMarket($('#sec-spot'), 'Spot', spot, 'Ainda não há trades de spot. Usa “Nova trade” para registar a primeira.');
  renderMarket($('#sec-futures'), 'Futuros', futures, 'Ainda não há trades de futuros. Usa “Nova trade” para registar a primeira.');
  renderStatus();
}

// Unidade e âmbito dos gráficos
document.addEventListener('click', (e) => {
  const u = e.target.closest('[data-unit]');
  if (u) {
    state.unit = u.dataset.unit;
    try { localStorage.setItem('journal-unit', state.unit); } catch { /* sem storage */ }
    render();
    return;
  }
  const sc = e.target.closest('[data-scope]');
  if (sc) {
    state.chartScope = sc.dataset.scope;
    render();
  }
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.authed && render(), 150);
});

/* ------------------------------------------------------------------ */
/* Preços ao vivo                                                      */
/* ------------------------------------------------------------------ */

let polling = false;

async function pollPrices() {
  if (polling || !state.authed) return;
  const open = state.trades.filter((t) => t.exit_price == null);
  if (!open.length) {
    state.live = false;
    renderStatus();
    return;
  }
  polling = true;
  try {
    const uniq = (market) => [...new Set(open.filter((t) => t.market === market).map((t) => t.symbol))];
    const q = new URLSearchParams();
    const spot = uniq('spot');
    const fut = uniq('futures');
    if (spot.length) q.set('spot', spot.join(','));
    if (fut.length) q.set('futures', fut.join(','));
    const d = await api(`/api/prices?${q}`);
    state.prices.spot = { ...state.prices.spot, ...d.spot };
    state.prices.futures = { ...state.prices.futures, ...d.futures };
    state.live = !!d.ok;
  } catch {
    state.live = false;
  } finally {
    polling = false;
  }
  render();
}

setInterval(() => {
  if (!document.hidden) pollPrices();
}, 3000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollPrices();
});

/* ------------------------------------------------------------------ */
/* Sessão                                                              */
/* ------------------------------------------------------------------ */

function showLogin() {
  state.authed = false;
  $('#app').hidden = true;
  $('#login').hidden = false;
  if ($('#dlg').open) $('#dlg').close();
}

async function showApp() {
  state.authed = true;
  $('#login').hidden = true;
  $('#app').hidden = false;
  state.trades = await api('/api/trades');
  render();
  pollPrices();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const err = $('#login-error');
  err.textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: f.user.value, password: f.password.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Não foi possível entrar.');
    f.password.value = '';
    await showApp();
  } catch (ex) {
    err.textContent = ex.message;
  }
});

$('#btn-logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
  state.trades = [];
  showLogin();
});

/* ------------------------------------------------------------------ */
/* Formulário de trade                                                 */
/* ------------------------------------------------------------------ */

const dlg = $('#dlg');
const form = $('#trade-form');
let entryTouched = false;

const toLocalInput = (d) => {
  const x = new Date(d);
  const pad = (n) => String(n).padStart(2, '0');
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(x.getHours())}:${pad(x.getMinutes())}`;
};
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);
const cleanSymbol = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function syncMarketFields() {
  const futures = form.market.value === 'futures';
  form.querySelectorAll('.only-futures').forEach((el) => {
    el.hidden = !futures;
  });
}

/* ---------- Lista de moedas (vem da API da MEXC) ---------- */

const PINNED = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'SUIUSDT'];
const symInput = form.symbol;
const symList = $('#sym-list');
let symMatches = [];
let symActive = -1;

async function loadSymbols(market) {
  const cached = state.symbols[market];
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.list;
  try {
    const d = await api(`/api/symbols?market=${market}`);
    if (d.symbols && d.symbols.length) state.symbols[market] = { at: Date.now(), list: d.symbols };
    return d.symbols || [];
  } catch {
    return cached ? cached.list : [];
  }
}

function filterSymbols(list, query) {
  const q = cleanSymbol(query);
  if (!q) {
    const byName = new Map(list.map((i) => [i.s, i]));
    const pinned = PINNED.map((s) => byName.get(s)).filter(Boolean);
    const rest = list.filter((i) => !PINNED.includes(i.s));
    return [...pinned, ...rest].slice(0, 40);
  }
  const starts = [];
  const includes = [];
  for (const it of list) {
    const base = it.s.replace(/USDT$/, '');
    if (base.startsWith(q)) starts.push(it);
    else if (it.s.includes(q)) includes.push(it);
  }
  return [...starts, ...includes].slice(0, 40);
}

function paintSymbolList() {
  if (!symMatches.length) {
    const loaded = state.symbols[form.market.value];
    symList.innerHTML = `<li class="none">${loaded ? 'Nenhuma moeda encontrada.' : 'A carregar a lista…'}</li>`;
  } else {
    symList.innerHTML = symMatches
      .map((it, i) => {
        const base = esc(it.s.replace(/USDT$/, ''));
        return `<li role="option" data-sym="${esc(it.s)}" aria-selected="${i === symActive}"><span><b>${base}</b><small> / USDT</small></span><small>${fmtPrice(it.p)}</small></li>`;
      })
      .join('');
  }
  symList.hidden = false;
  symInput.setAttribute('aria-expanded', 'true');
}

function closeSymbolList() {
  symList.hidden = true;
  symInput.setAttribute('aria-expanded', 'false');
  symActive = -1;
}

async function showSymbolList() {
  const market = form.market.value;
  const list = await loadSymbols(market);
  symMatches = filterSymbols(list, symInput.value);
  symActive = symMatches.length ? 0 : -1;
  paintSymbolList();
}

// Mostra o preço atual da moeda escolhida e, numa trade nova, preenche a entrada.
async function applySymbolPrice(fillEntry) {
  const hint = $('#sym-price');
  const market = form.market.value;
  const sym = cleanSymbol(form.symbol.value);
  if (!sym) {
    hint.textContent = '';
    hint.classList.remove('ok');
    return;
  }
  try {
    const d = await api(`/api/prices?${market}=${sym}`);
    const p = d[market][sym];
    if (p == null) {
      hint.textContent = 'Sem preço para este par na MEXC.';
      hint.classList.remove('ok');
      return;
    }
    hint.textContent = `Preço atual: ${fmtPrice(p)} USDT`;
    hint.classList.add('ok');
    if (fillEntry && !state.editing && !entryTouched) form.entry.value = p;
  } catch {
    /* mantém o que estava */
  }
}

function pickSymbol(sym) {
  form.symbol.value = sym;
  closeSymbolList();
  applySymbolPrice(true);
}

symInput.addEventListener('input', showSymbolList);
symInput.addEventListener('focus', showSymbolList);
symInput.addEventListener('keydown', (e) => {
  if (symList.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    showSymbolList();
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!symMatches.length) return;
    symActive = (symActive + (e.key === 'ArrowDown' ? 1 : -1) + symMatches.length) % symMatches.length;
    paintSymbolList();
    const el = symList.children[symActive];
    if (el) el.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && !symList.hidden && symActive >= 0 && symMatches[symActive]) {
    e.preventDefault();
    pickSymbol(symMatches[symActive].s);
  } else if (e.key === 'Escape' && !symList.hidden) {
    e.stopPropagation();
    e.preventDefault();
    closeSymbolList();
  }
});
symInput.addEventListener('blur', () => {
  setTimeout(() => {
    closeSymbolList();
    const clean = cleanSymbol(symInput.value);
    if (clean !== symInput.value) symInput.value = clean;
    applySymbolPrice(true);
  }, 250);
});
// mousedown (e não click) para correr antes do blur do campo
symList.addEventListener('mousedown', (e) => {
  const li = e.target.closest('li[data-sym]');
  if (!li) return;
  e.preventDefault();
  pickSymbol(li.dataset.sym);
});

form.entry.addEventListener('input', () => {
  entryTouched = true;
});

form.market.addEventListener('change', () => {
  syncMarketFields();
  loadSymbols(form.market.value);
  applySymbolPrice(true);
});

// Mantém o preço atual do diálogo a mexer enquanto está aberto.
setInterval(() => {
  if (dlg.open && form.symbol.value && document.activeElement !== symInput) applySymbolPrice(false);
}, 3000);

/* ---------- Abrir / guardar ---------- */

function openDialog(trade = null, { closing = false } = {}) {
  form.reset();
  state.editing = trade;
  entryTouched = !!trade;
  closeSymbolList();
  $('#form-error').textContent = '';
  $('#sym-price').textContent = '';
  $('#dlg-title').textContent = closing ? 'Fechar trade' : trade ? 'Editar trade' : 'Nova trade';
  $('#btn-delete').hidden = !trade;

  if (trade) {
    form.market.value = trade.market;
    form.symbol.value = trade.symbol;
    form.side.value = trade.side;
    form.leverage.value = trade.leverage;
    form.size.value = trade.size_usdt;
    form.fees.value = trade.fees || '';
    form.entry.value = trade.entry_price;
    form.opened.value = toLocalInput(trade.opened_at);
    form.notes.value = trade.notes || '';
    if (trade.exit_price != null) {
      form.exit.value = trade.exit_price;
      form.closed.value = toLocalInput(trade.closed_at);
    }
  } else {
    form.opened.value = toLocalInput(new Date());
  }

  if (closing) {
    const px = livePrice(trade);
    if (px != null) form.exit.value = px;
    form.closed.value = toLocalInput(new Date());
  }

  syncMarketFields();
  loadSymbols(form.market.value);
  if (trade) applySymbolPrice(false);
  dlg.showModal();
  if (closing) form.exit.focus();
}

// Botões "Preço atual" junto à entrada e à saída.
form.querySelectorAll('[data-fill]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const err = $('#form-error');
    err.textContent = '';
    const market = form.market.value;
    const symbol = cleanSymbol(form.symbol.value);
    if (!symbol) {
      err.textContent = 'Escolhe primeiro a moeda.';
      return;
    }
    try {
      const d = await api(`/api/prices?${market}=${symbol}`);
      const p = d[market][symbol];
      if (p == null) {
        err.textContent = `Sem preço para ${symbol} em ${market === 'spot' ? 'spot' : 'futuros'} na MEXC.`;
        return;
      }
      form[btn.dataset.fill].value = p;
      if (btn.dataset.fill === 'entry') entryTouched = true;
      if (btn.dataset.fill === 'exit' && !form.closed.value) form.closed.value = toLocalInput(new Date());
    } catch (ex) {
      err.textContent = ex.message;
    }
  });
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#form-error');
  err.textContent = '';

  const market = form.market.value;
  const hasExit = form.exit.value !== '';
  const body = {
    market,
    symbol: cleanSymbol(form.symbol.value),
    side: market === 'spot' ? 'long' : form.side.value,
    size_usdt: Number(form.size.value),
    leverage: market === 'spot' ? 1 : Number(form.leverage.value || 1),
    entry_price: Number(form.entry.value),
    exit_price: hasExit ? Number(form.exit.value) : null,
    fees: form.fees.value === '' ? 0 : Number(form.fees.value),
    opened_at: fromLocalInput(form.opened.value),
    closed_at: hasExit ? fromLocalInput(form.closed.value) || new Date().toISOString() : null,
    notes: form.notes.value.trim(),
  };

  try {
    if (state.editing) {
      const saved = await api(`/api/trades/${state.editing.id}`, { method: 'PUT', body });
      state.trades = state.trades.map((t) => (t.id === saved.id ? saved : t));
    } else {
      const saved = await api('/api/trades', { method: 'POST', body });
      state.trades = [saved, ...state.trades];
    }
    dlg.close();
    render();
    pollPrices();
  } catch (ex) {
    err.textContent = ex.message;
  }
});

$('#btn-delete').addEventListener('click', async () => {
  if (!state.editing) return;
  if (!confirm('Apagar esta trade? Não dá para anular.')) return;
  try {
    await api(`/api/trades/${state.editing.id}`, { method: 'DELETE' });
    state.trades = state.trades.filter((t) => t.id !== state.editing.id);
    dlg.close();
    render();
  } catch (ex) {
    $('#form-error').textContent = ex.message;
  }
});

$('#btn-cancel').addEventListener('click', () => dlg.close());
$('#btn-new').addEventListener('click', () => openDialog());

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const trade = state.trades.find((t) => t.id === Number(btn.dataset.id));
  if (!trade) return;
  openDialog(trade, { closing: btn.dataset.act === 'close' });
});

/* ------------------------------------------------------------------ */
/* Arranque                                                            */
/* ------------------------------------------------------------------ */

(async function boot() {
  try {
    const res = await fetch('/api/me', { credentials: 'same-origin' });
    if (res.ok) await showApp();
    else showLogin();
  } catch {
    showLogin();
  }
})();
