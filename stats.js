// The Stats view of the accounts page: one table comparing every account and their total, a P&L chart and how the accounts
// move together. Each account becomes the same shape:
//   flows    [time, trading P&L, fees, rewards]  changes in P&L as they happened
//   fills    [time, contracts, dollars, P&L if held to the result (before fees), resting order?]
//   events   [key, P&L, time finished]           everything bet on one event counted together; no time while unsettled
//   open     unrealized P&L on positions not yet settled
const Stats = (() => {
  const DATA = 'https://data-api.polymarket.com/v2';
  const RELAY = 'https://kalshi-accounts.robu-ora.workers.dev/k';
  const SECS = { '1d': 86400, '1w': 7 * 86400, '1m': 30 * 86400 };
  const MIN_EVENTS = 20, MIN_DAYS = 14;   // below these a t-stat or Sharpe ratio says nothing, so a dash is shown

  // ---- Polymarket: public data, computed here ----
  async function all(path) {
    const out = [];
    let cursor = '';
    for (let i = 0; i < 100; i++) {
      const url = DATA + path + '&limit=500' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      let r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) { await new Promise(done => setTimeout(done, 2000)); r = await fetch(url, { cache: 'no-store' }); }
      if (!r.ok) throw new Error('Polymarket said ' + r.status);
      const j = await r.json();
      out.push(...(j.data || []));
      if (!j.pagination?.has_more) break;
      cursor = j.pagination.next_cursor;
    }
    return out;
  }
  const secs = t => (typeof t === 'number' ? t : Math.floor(Date.parse(t) / 1000) || 0);
  async function polymarket(wallet) {
    const [pnlRes, closed, open, taker, every, rewards] = await Promise.all([
      fetch(`${DATA}/user-pnl?user=${wallet}&interval=all`, { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error('Polymarket said ' + r.status); return r.json(); }),
      all(`/positions?user=${wallet}&status=CLOSED`), all(`/positions?user=${wallet}`),
      all(`/trades?user=${wallet}&takerOnly=true`), all(`/trades?user=${wallet}&takerOnly=false`),
      all(`/activity?user=${wallet}&type=REWARD`),
    ]);
    return fromPolymarket(pnlRes.data?.points || [], closed, open, taker, every, rewards);
  }
  function fromPolymarket(points, closed, open, taker, every, rewards, now = Date.now() / 1000) {
    // Polymarket's history is cumulative: each point's change since the one before. Total = the same figure as the account's card.
    const paid = rewards.map(a => [secs(a.timestamp), +a.usdc_size || 0]);
    const flows = [];
    let was = [0, 0, 0];
    const push = (ts, p) => {
      const so = paid.reduce((t, [at, x]) => t + (at <= ts ? x : 0), 0);
      const total = (p.economic_pnl ?? p.position_pnl ?? 0) + Math.max(0, so - (p.reward_income || 0));
      const trading = p.trade_pnl ?? (p.position_pnl ?? 0), fees = p.fees ?? 0;
      const is = [trading, fees, total - trading - fees];
      if (is.some((v, i) => Math.abs(v - was[i]) > 1e-9)) flows.push([ts, is[0] - was[0], is[1] - was[1], is[2] - was[2]]);
      was = is;
    };
    for (const p of points) push(p.timestamp, p);
    const last = points[points.length - 1];
    if (last && paid.some(([t]) => t > last.timestamp)) push(now, last);   // paid since the last point
    // what each token ended up (or is now) worth
    const worth = new Map();
    for (const x of [...closed, ...open]) worth.set(x.token_id, x.current_price);
    for (const x of [...closed, ...open]) if (x.opposite_token_id && !worth.has(x.opposite_token_id)) worth.set(x.opposite_token_id, 1 - x.current_price);
    const key = t => [t.transaction_hash, t.token_id, t.size, t.side].join('|');
    const crossed = new Set(taker.map(key));
    const fills = every.filter(t => worth.has(t.token_id)).map(t =>
      [t.timestamp, t.size, t.size * t.price, (worth.get(t.token_id) - t.price) * t.size * (t.side === 'BUY' ? 1 : -1), crossed.has(key(t)) ? 0 : 1]);
    const events = new Map();
    let unrealized = 0;
    for (const [list, isOpen] of [[closed, false], [open, true]]) for (const x of list) {
      const settled = isOpen && x.status === 'REDEEMABLE';
      const end = !isOpen ? secs(x.last_event_at) : settled ? Math.max(secs(x.last_event_at), Math.min(secs(x.end_date) || now, now)) : null;
      const e = events.get(x.event_slug) || { pnl: 0, end: 0 };
      e.pnl += x.total_pnl || 0; e.end = e.end === null || end === null ? null : Math.max(e.end, end);
      events.set(x.event_slug, e);
      if (isOpen && !settled) unrealized += x.unrealized_pnl || 0;
    }
    return { flows, fills, events: [...events].map(([k, e]) => ['pm:' + k, e.pnl, e.end]), open: unrealized };
  }

  // ---- Kalshi: the relay keeps the history (fills, market results, rewards); the math is here ----
  async function kalshiHistory(token) {
    const r = await fetch(`${RELAY}/feed/${token}/stats`, { cache: 'no-store' });
    if (r.status === 404) throw new Error('this link is no longer active');
    if (!r.ok) throw new Error('the relay said ' + r.status);
    return r.json();   // { pending: true } while the first collection runs
  }
  function fromKalshi(history, n, now = Date.now() / 1000) {
    const sub = history.subs.find(s => s.n === n);
    const out = { flows: [], fills: [], events: [], open: 0 };
    if (!sub) return out;
    const events = new Map(), markets = new Map();   // market index -> { pos (signed Yes contracts), avg (Yes price), last }
    const event = (i, pnl, ts) => {
      const k = history.markets[i][1], e = events.get(k) || { pnl: 0, end: 0 };
      e.pnl += pnl; e.end = e.end === null || ts === null ? null : Math.max(e.end, ts); events.set(k, e);
    };
    for (const [ts, i, d, price, fee, taker] of [...sub.fills].sort((a, b) => a[0] - b[0])) {
      const m = markets.get(i) || { pos: 0, avg: 0, last: ts };
      markets.set(i, m);
      m.last = ts;
      const value = history.markets[i][2], mid = history.markets[i][4];
      const worth = value ?? mid;
      out.fills.push([ts, Math.abs(d), d > 0 ? d * price : -d * (1 - price), d * (worth - price), taker ? 0 : 1]);
      let trading = 0;
      if (!m.pos || Math.sign(m.pos) === Math.sign(d)) { m.avg = (m.pos * m.avg + d * price) / (m.pos + d); m.pos += d; }
      else {
        const k = Math.min(Math.abs(d), Math.abs(m.pos));
        trading = k * (price - m.avg) * Math.sign(m.pos);
        const left = m.pos + d;
        if (Math.abs(d) > Math.abs(m.pos)) m.avg = price;
        m.pos = Math.abs(left) < 1e-9 ? 0 : left;
      }
      out.flows.push([ts, trading, -fee, 0]);
      event(i, trading - fee, ts);
    }
    for (const [i, m] of markets) {
      if (!m.pos) continue;
      const [, , value, result, mid] = history.markets[i];
      if (value != null) {
        const ts = Math.max(result || now, m.last), pnl = m.pos * (value - m.avg);
        out.flows.push([ts, pnl, 0, 0]); event(i, pnl, ts);
      } else {
        const pnl = m.pos * (mid - m.avg);
        out.open += pnl; event(i, pnl, null);
      }
    }
    for (const [ts, amount] of sub.rewards) out.flows.push([ts, 0, 0, amount]);
    out.flows.sort((a, b) => a[0] - b[0]);
    out.events = [...events].map(([k, e]) => ['k:' + k, e.pnl, e.end]);
    // Kalshi's flows only hold what's locked in; open positions are added to all-time totals (they have no past values)
    out.openOutsideFlows = true;
    return out;
  }

  // ---- the numbers ----
  const day = ts => { const d = new Date(ts * 1000); return Math.floor((ts - d.getTimezoneOffset() * 60) / 86400); };
  const mean = v => v.reduce((t, x) => t + x, 0) / v.length;
  const sd = v => { const m = mean(v); return Math.sqrt(v.reduce((t, x) => t + (x - m) ** 2, 0) / (v.length - 1)); };
  function combine(list) {
    const events = new Map();
    for (const a of list) for (const [k, pnl, end] of a.events) { const e = events.get(k) || [k, 0, 0]; e[1] += pnl; e[2] = e[2] === null || end === null ? null : Math.max(e[2], end); events.set(k, e); }
    const cat = f => list.flatMap(a => a[f]);
    return {
      flows: cat('flows').sort((a, b) => a[0] - b[0]), fills: cat('fills'), events: [...events.values()],
      open: list.reduce((t, a) => t + a.open, 0),
      openOutsideFlows: list.some(a => a.openOutsideFlows),
      extraOpen: list.reduce((t, a) => t + (a.openOutsideFlows ? a.open : 0), 0),
    };
  }
  // daily P&L from the first day of activity (or of the range) to today, quiet days included
  function daily(a, since, now) {
    if (!a.flows.length) return new Map();
    const first = day(Math.max(since, a.flows[0][0])), out = new Map();
    for (let d = first; d <= day(now); d++) out.set(d, 0);
    for (const [ts, t, f, r] of a.flows) if (ts >= since) out.set(day(ts), (out.get(day(ts)) || 0) + t + f + r);
    return out;
  }
  function compute(a, range, now = Date.now() / 1000) {
    const since = range === 'all' ? 0 : now - SECS[range];
    let trading = 0, fees = 0, rewards = 0, run = 0, peak = 0, drawdown = 0;
    const line = [];
    for (const [ts, t, f, r] of a.flows) {
      if (ts < since) continue;
      trading += t; fees += f; rewards += r;
      run += t + f + r; peak = Math.max(peak, run); drawdown = Math.max(drawdown, peak - run);
      line.push([ts, run]);
    }
    // open positions: Polymarket's history already values them; Kalshi's are added to the all-time figure only
    const outside = range === 'all' ? (a.extraOpen ?? (a.openOutsideFlows ? a.open : 0)) : 0;
    const net = trading + outside + fees + rewards;
    let contracts = 0, dollars = 0, maker = 0, makerN = 0, taker = 0, takerN = 0;
    for (const [ts, n, usd, pnl, rested] of a.fills) {
      if (ts < since) continue;
      contracts += n; dollars += usd;
      if (rested) { maker += pnl; makerN += n; } else { taker += pnl; takerN += n; }
    }
    // all time: every event, open ones at today's prices. Shorter ranges: only events that finished in the range
    const events = a.events.filter(e => range === 'all' || (e[2] !== null && e[2] >= since)).map(e => e[1]);
    const days = [...daily(a, since, now).values()];
    const spread = days.length >= MIN_DAYS ? sd(days) : 0;
    const eventSpread = events.length >= MIN_EVENTS ? sd(events) : 0;
    const edgePnl = trading + outside + fees;
    return {
      net, trading: trading + outside, fees, rewards, open: a.open,
      perContract: contracts ? (edgePnl / contracts) * 100 : null,
      perDollar: dollars ? (edgePnl / dollars) * 100 : null,
      maker: makerN ? (maker / makerN) * 100 : null,
      taker: takerN ? (taker / takerN) * 100 : null,
      makerShare: contracts ? (makerN / contracts) * 100 : null,
      tstat: eventSpread ? (mean(events) / eventSpread) * Math.sqrt(events.length) : null,
      events: events.length,
      best5: events.length ? [...events].sort((x, y) => y - x).slice(0, 5).filter(x => x > 0).reduce((t, x) => t + x, 0) : null,
      sharpe: spread ? (mean(days) / spread) * Math.sqrt(365) : null,
      drawdown: line.length ? -drawdown : null,
      worstDay: days.length ? Math.min(0, ...days) : null,
      line,
    };
  }
  // correlation of two accounts' daily P&L over the days both were running
  function correlation(a, b, range, now = Date.now() / 1000) {
    const since = range === 'all' ? 0 : now - SECS[range];
    const x = daily(a, since, now), y = daily(b, since, now);
    const both = [...x.keys()].filter(d => y.has(d));
    if (both.length < MIN_DAYS) return null;
    const p = both.map(d => x.get(d)), q = both.map(d => y.get(d)), mp = mean(p), mq = mean(q), s = sd(p) * sd(q);
    return s ? p.reduce((t, v, i) => t + (v - mp) * (q[i] - mq), 0) / (p.length - 1) / s : null;
  }

  // ---- the page ----
  const GROUPS = [
    ['Money', [
      ['net', 'Net P&L', 'money', 'Everything: trading, fees and rewards, with open positions at current prices. On Kalshi, open positions count in All only.'],
      ['trading', 'Trading', 'money', 'P&L from buying, selling and settlement, before fees.'],
      ['fees', 'Fees', 'money', 'Trading fees paid.'],
      ['rewards', 'Rewards & rebates', 'money', 'Liquidity rewards, rebates and other payments.'],
      ['open', 'Open positions now', 'money', 'Unrealized P&L on positions not yet settled, whatever the range.'],
    ]],
    ['Edge', [
      ['perContract', 'Per contract', 'cents', 'Trading P&L after fees, per contract traded. Rewards not included.'],
      ['perDollar', 'Per dollar traded', 'pct', 'Trading P&L after fees, as a share of the money traded.'],
      ['maker', 'Resting orders', 'cents', 'Per contract before fees, for fills of your resting orders, held to the result (or today’s price).'],
      ['taker', 'Crossing orders', 'cents', 'The same for orders that took someone else’s resting order.'],
      ['makerShare', 'Share resting', 'share', 'Contracts filled through your resting orders.'],
    ]],
    ['Luck or real', [
      ['tstat', 't-stat', 'num', `Average P&L per event over its noise. Above about 2 is unlikely to be luck. Needs ${MIN_EVENTS} events. Related events make it look better than it is.`],
      ['events', 'Events', 'count', 'Separate events bet on; all bets on one event count once. Under 1D, 1W and 1M, only events that finished.'],
      ['best5', 'Best 5 events', 'money', 'Profit from the five best events. Compare with Trading.'],
      ['sharpe', 'Sharpe', 'num', `Daily P&L average over its noise, per year. Needs ${MIN_DAYS} days, and is rough until there are many more. Kalshi uses settled P&L.`],
    ]],
    ['Risk', [
      ['drawdown', 'Biggest fall', 'money', 'Largest drop in P&L from a high point. Kalshi uses settled P&L.'],
      ['worstDay', 'Worst day', 'money', 'Largest loss in one day.'],
    ]],
  ];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (v, sign = true) => (v <= -0.005 ? '−' : sign && v >= 0.005 ? '+' : '') + Math.abs(v).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: Math.abs(v) >= 1000 ? 0 : 2, minimumFractionDigits: Math.abs(v) >= 1000 ? 0 : 2 });
  const signed = (v, digits) => (v <= -(0.5 / 10 ** digits) ? '−' : v >= 0.5 / 10 ** digits ? '+' : '') + Math.abs(v).toFixed(digits);
  const show = (v, kind) => v == null || !isFinite(v) ? '<i>–</i>'
    : kind === 'money' ? money(v)
    : kind === 'cents' ? signed(v, 2) + '¢'
    : kind === 'pct' ? signed(v, 1) + '%'
    : kind === 'share' ? v.toFixed(0) + '%'
    : kind === 'count' ? v.toLocaleString('en-US')
    : signed(v, 1);
  const tone = (v, kind) => (v == null || kind === 'count' || kind === 'share' || Math.abs(v) < 0.005 ? '' : v > 0 ? 'up' : 'down');
  const COLORS = ['#8a8f98', '#3b82f6', '#f59e0b', '#a855f7', '#14b8a6', '#ec4899', '#84cc16', '#ef4444', '#6366f1', '#06b6d4'];

  function chart(cols, results, now) {
    const lines = results.map((r, i) => ({ name: cols[i].name, color: COLORS[i % COLORS.length], points: r.line })).filter(l => l.points.length);
    if (!lines.length) return '';
    const t0 = Math.min(...lines.map(l => l.points[0][0])), vs = lines.flatMap(l => l.points.map(p => p[1])).concat(0);
    const lo = Math.min(...vs), hi = Math.max(...vs), W = 1000, H = 260;
    const x = t => ((t - t0) / Math.max(1, now - t0)) * W, y = v => H - 6 - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 12);
    const path = l => {   // P&L holds its value until the next change
      let d = `M${x(l.points[0][0]).toFixed(1)} ${y(0).toFixed(1)}`, prev = 0;
      for (const [t, v] of l.points) { d += `H${x(t).toFixed(1)}V${y(v).toFixed(1)}`; prev = v; }
      return d + `H${W}`;
    };
    return `<div class="sbox"><div class="shead">P&amp;L over time</div>
      <div class="slegend">${lines.map(l => `<span><b style="background:${l.color}"></b>${esc(l.name)}</span>`).join('')}</div>
      <div class="splot"><span class="smax">${money(hi, false)}</span><span class="smin">${money(lo, false)}</span>
        <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
          <line x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}" class="szero"/>
          ${lines.map(l => `<path d="${path(l)}" stroke="${l.color}" stroke-width="${l.name === 'Combined' ? 2.5 : 1.5}"/>`).join('')}
        </svg></div></div>`;
  }

  // columns: [{ name, data }] for each account; open: the row whose explanation is showing
  function html(columns, range, open) {
    const now = Date.now() / 1000;
    const cols = columns.length > 1 ? [{ name: 'Combined', data: combine(columns.map(c => c.data)) }, ...columns] : columns;
    const results = cols.map(c => compute(c.data, range, now));
    const table = `<div class="sbox stable"><table><thead><tr><th></th>${cols.map(c => `<th>${esc(c.name)}</th>`).join('')}</tr></thead><tbody>
      ${GROUPS.map(([group, rows]) => `<tr class="sgroup"><th colspan="${cols.length + 1}"><span>${group}</span></th></tr>` + rows.map(([k, label, kind, help]) =>
        `<tr><th><button data-stat="${k}">${label}</button></th>${results.map(r => `<td class="${tone(r[k], kind)}">${show(r[k], kind)}</td>`).join('')}</tr>`
        + (open === k ? `<tr class="shelp"><td colspan="${cols.length + 1}"><span>${esc(help)}</span></td></tr>` : '')).join('')).join('')}
    </tbody></table></div>`;
    let together = '';
    if (columns.length > 1) {
      const pairs = columns.map(a => columns.map(b => (a === b ? 1 : correlation(a.data, b.data, range, now))));
      if (pairs.some((row, i) => row.some((v, j) => i !== j && v != null))) together = `<div class="sbox stable"><div class="shead">Do they move together?</div>
        <table><thead><tr><th></th>${columns.map(c => `<th>${esc(c.name)}</th>`).join('')}</tr></thead><tbody>
        ${columns.map((a, i) => `<tr><th>${esc(a.name)}</th>${pairs[i].map((v, j) => `<td>${i === j ? '<i>·</i>' : v == null ? '<i>–</i>' : signed(v, 2)}</td>`).join('')}</tr>`).join('')}
        </tbody></table><div class="snote">Correlation of daily P&amp;L. Near 0: separate bets. Near +1: they win and lose together.</div></div>`;
    }
    return `<div class="stats-view">${table}<div class="snote">Tap a name for what it means. A dash means there isn’t enough data.</div>${chart(cols, results, now)}${together}</div>`;
  }

  return { polymarket, kalshiHistory, fromPolymarket, fromKalshi, combine, compute, correlation, html };
})();
if (typeof module !== 'undefined') module.exports = Stats;
