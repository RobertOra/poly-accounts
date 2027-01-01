// The Stats view of the accounts page: one table comparing every account and their total, then P&L over time, edge by week,
// win rate against price paid and how the accounts move together. Each account becomes the same shape:
//   flows    [time, trading P&L, fees, rewards]         changes in P&L as they happened
//   fills    [time, contracts, dollars]
//   events   [key, P&L, time finished, dollars, contracts]   everything bet on one event together; no time while unsettled
//   bets     [time, price paid, won (0 or 1), contracts] buys on markets that have a result
//   money    [time, dollars]                            paid in (+) and out (-)
//   open     unrealized P&L on positions not yet settled
//   holds    cash plus positions now, to check that the money records are complete
//   cash     [time, dollars]  P&L that stays in the account, where that differs from flows (Kalshi pays rewards into the main account)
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
  async function cashNow(wallet) {
    const r = await fetch('https://polygon-bor-rpc.publicnode.com', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ to: '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB', data: '0x70a08231' + wallet.slice(2).toLowerCase().padStart(64, '0') }, 'latest'] }) });
    const hex = (await r.json()).result;
    return hex ? parseInt(hex, 16) / 1e6 : null;
  }
  async function holdsNow(wallet) {
    try {
      const [cash, value] = await Promise.all([cashNow(wallet), fetch(`${DATA}/value?user=${wallet}`, { cache: 'no-store' }).then(r => r.json())]);
      const positions = (value.data ?? value).value;
      return cash == null || positions == null ? null : cash + positions;
    } catch { return null; }
  }
  async function polymarket(wallet) {
    const [pnlRes, closed, open, every, rewards, moved, holds] = await Promise.all([
      fetch(`${DATA}/user-pnl?user=${wallet}&interval=all`, { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error('Polymarket said ' + r.status); return r.json(); }),
      all(`/positions?user=${wallet}&status=CLOSED`), all(`/positions?user=${wallet}`),
      all(`/trades?user=${wallet}&takerOnly=false`),
      all(`/activity?user=${wallet}&type=REWARD`),
      all(`/activity?user=${wallet}&type=DEPOSIT,WITHDRAWAL&excludeDepositsWithdrawals=false`),
      holdsNow(wallet),
    ]);
    return { ...fromPolymarket(pnlRes.data?.points || [], closed, open, every, rewards, moved), holds };
  }
  function fromPolymarket(points, closed, open, every, rewards, moved, now = Date.now() / 1000) {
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
    const events = new Map(), slug = new Map();
    for (const x of [...closed, ...open]) { slug.set(x.token_id, x.event_slug); if (x.opposite_token_id) slug.set(x.opposite_token_id, x.event_slug); }
    const blank = () => ({ pnl: 0, end: 0, usd: 0, n: 0 });
    const fills = [], bets = [];
    for (const t of every) {
      fills.push([t.timestamp, t.size, t.size * t.price]);
      const k = slug.get(t.token_id), w = worth.get(t.token_id);
      if (k) { const e = events.get(k) || blank(); e.usd += t.size * t.price; e.n += t.size; events.set(k, e); }
      if (t.side === 'BUY' && (w === 0 || w === 1)) bets.push([t.timestamp, t.price, w, t.size]);
    }
    let unrealized = 0;
    for (const [list, isOpen] of [[closed, false], [open, true]]) for (const x of list) {
      const settled = isOpen && x.status === 'REDEEMABLE';
      const end = !isOpen ? secs(x.last_event_at) : settled ? Math.max(secs(x.last_event_at), Math.min(secs(x.end_date) || now, now)) : null;
      const e = events.get(x.event_slug) || blank();
      e.pnl += x.total_pnl || 0; e.end = e.end === null || end === null ? null : Math.max(e.end, end);
      events.set(x.event_slug, e);
      if (isOpen && !settled) unrealized += x.unrealized_pnl || 0;
    }
    return { flows, fills, events: [...events].map(([k, e]) => ['pm:' + k, e.pnl, e.end, e.usd, e.n]), bets, open: unrealized,
      money: moved.map(a => [secs(a.timestamp), (a.type === 'WITHDRAWAL' ? -1 : 1) * (+a.usdc_size || 0)]) };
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
    const out = { flows: [], fills: [], events: [], bets: [], money: [], open: 0 };
    if (!sub) return out;
    const events = new Map(), markets = new Map();   // market index -> { pos (signed Yes contracts), avg (Yes price), last }
    const get = i => { const k = history.markets[i][1]; if (!events.has(k)) events.set(k, { pnl: 0, end: 0, usd: 0, n: 0 }); return events.get(k); };
    const event = (i, pnl, ts) => {
      const e = get(i);
      e.pnl += pnl; e.end = e.end === null || ts === null ? null : Math.max(e.end, ts);
    };
    for (const [ts, i, d, price, fee] of [...sub.fills].sort((a, b) => a[0] - b[0])) {
      const m = markets.get(i) || { pos: 0, avg: 0, last: ts };
      markets.set(i, m);
      m.last = ts;
      const value = history.markets[i][2];
      const usd = d > 0 ? d * price : -d * (1 - price), e = get(i);
      out.fills.push([ts, Math.abs(d), usd]); e.usd += usd; e.n += Math.abs(d);
      // a bet: contracts that add to a position, on a market with a yes-or-no result
      const added = !m.pos || Math.sign(m.pos) === Math.sign(d) ? Math.abs(d) : Math.max(0, Math.abs(d) - Math.abs(m.pos));
      if (added > 1e-9 && (value === 0 || value === 1)) out.bets.push([ts, d > 0 ? price : 1 - price, d > 0 ? value : 1 - value, added]);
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
    out.events = [...events].map(([k, e]) => ['k:' + k, e.pnl, e.end, e.usd, e.n]);
    out.money = sub.money || [];
    out.cash = out.flows.map(f => [f[0], f[1] + f[2]]);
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
    for (const a of list) for (const [k, pnl, end, usd, n] of a.events) {
      const e = events.get(k) || [k, 0, 0, 0, 0];
      e[1] += pnl; e[2] = e[2] === null || end === null ? null : Math.max(e[2], end); e[3] += usd; e[4] += n;
      events.set(k, e);
    }
    const cat = f => list.flatMap(a => a[f]);
    return {
      flows: cat('flows').sort((a, b) => a[0] - b[0]), fills: cat('fills'), events: [...events.values()], bets: cat('bets'), money: cat('money'), cash: list.flatMap(cashOf),
      open: list.reduce((t, a) => t + a.open, 0),
      holds: list.every(a => a.holds != null) ? list.reduce((t, a) => t + a.holds, 0) : null,
      openOutsideFlows: list.some(a => a.openOutsideFlows),
      extraOpen: list.reduce((t, a) => t + (a.openOutsideFlows ? a.open : 0), 0),
    };
  }
  const cashOf = a => a.cash || a.flows.map(f => [f[0], f[1] + f[2] + f[3]]);
  // P&L per dollar over a set of events, with its standard error. Events are the independent units.
  function edgeOf(events) {
    const pnl = events.reduce((t, e) => t + e[1], 0), usd = events.reduce((t, e) => t + e[3], 0), n = events.reduce((t, e) => t + e[4], 0);
    if (!usd) return { n: events.length, perDollar: null, perContract: null, se: null };
    const edge = pnl / usd;
    const se = events.length >= MIN_EVENTS ? Math.sqrt((events.length / (events.length - 1)) * events.reduce((t, e) => t + (e[1] - edge * e[3]) ** 2, 0)) / usd : null;
    const each = n ? pnl / n : null;
    const seEach = each !== null && events.length >= MIN_EVENTS ? Math.sqrt((events.length / (events.length - 1)) * events.reduce((t, e) => t + (e[1] - each * e[4]) ** 2, 0)) / n : null;
    return { n: events.length, perDollar: edge * 100, perContract: each === null ? null : each * 100, se: se ? se * 100 : null, seEach: seEach ? seEach * 100 : null };
  }
  // Time-weighted return, in percent: each gain or loss against the money in the account just before it, chained, so
  // paying money in or out doesn't count as performance. null when the money records are missing or incomplete.
  function twr(a, since, outside) {
    if (!a.money.length || a.holds == null) return null;
    // complete only if paid in, less taken out, plus P&L comes to what is held now: otherwise some transfer went unrecorded
    const cash = cashOf(a), expected = a.money.reduce((t, m) => t + m[1], 0) + cash.reduce((t, c) => t + c[1], 0) + (a.extraOpen ?? (a.openOutsideFlows ? a.open : 0));
    const moved = a.money.reduce((t, m) => t + Math.abs(m[1]), 0);
    if (Math.abs(expected - a.holds) > Math.max(20, 0.03 * moved)) return null;
    // [time, change in the account's money, P&L to measure]; at the same moment P&L is measured before the money moves
    const steps = [...a.money.map(([t, x]) => [t, x, 0]), ...cash.map(([t, x]) => [t, x, 0]), ...a.flows.map(([t, x, f, r]) => [t, 0, x + f + r])]
      .sort((x, y) => x[0] - y[0] || (y[2] !== 0) - (x[2] !== 0));
    let have = 0, factor = 1, counted = false;
    const earn = pnl => { if (have >= 1) { factor *= Math.max(0, 1 + pnl / have); counted = true; } };
    for (const [t, delta, pnl] of steps) {
      if (pnl && t >= since) earn(pnl);
      have += delta;
    }
    if (outside) earn(outside);
    return counted ? (factor - 1) * 100 : null;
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
    let contracts = 0, volume = 0;
    for (const [ts, n, usd] of a.fills) if (ts >= since) { contracts += n; volume += usd; }
    // all time: every event, open ones at today's prices. Shorter ranges: only events that finished in the range
    const edge = edgeOf(a.events.filter(e => range === 'all' || (e[2] !== null && e[2] >= since)));
    const days = [...daily(a, since, now).values()];
    const spread = days.length >= MIN_DAYS ? sd(days) : 0;
    const perDay = spread ? mean(days) / spread : null;
    return {
      net, trading: trading + outside, fees, rewards,
      onCapital: twr(a, since, outside),
      sharpe: perDay === null ? null : perDay * Math.sqrt(365),
      sharpeErr: perDay === null ? null : 1.96 * Math.sqrt((1 + perDay ** 2 / 2) / days.length) * Math.sqrt(365),
      volatility: spread || null,
      drawdown: line.length ? -drawdown : null,
      perDollar: edge.perDollar, perDollarErr: edge.se === null ? null : 1.96 * edge.se, perContract: edge.perContract, perContractErr: edge.seEach ? 1.96 * edge.seEach : null,
      tstat: edge.se ? edge.perDollar / edge.se : null,
      events: edge.n, days: days.length, volume, contracts,
      line,
    };
  }
  const BANDS = [[0, 10], [10, 30], [30, 70], [70, 90], [90, 100]];
  // for each price band: how often bets won, against the average price paid
  function calibration(a, range, now = Date.now() / 1000) {
    const since = range === 'all' ? 0 : now - SECS[range];
    return BANDS.map(([lo, hi]) => {
      let n = 0, won = 0, paid = 0, count = 0;
      for (const [ts, price, w, size] of a.bets) if (ts >= since && price * 100 >= lo && (price * 100 < hi || hi === 100)) { n += size; won += w * size; paid += price * size; count++; }
      return count >= MIN_EVENTS ? { won: (won / n) * 100, paid: (paid / n) * 100 } : null;
    });
  }
  // edge per dollar of the events that finished in each of the last eight weeks
  function weekly(a, now = Date.now() / 1000) {
    return Array.from({ length: 8 }, (_, i) => {
      const from = now - (8 - i) * SECS['1w'], to = from + SECS['1w'];
      const edge = edgeOf(a.events.filter(e => e[2] !== null && e[2] > from && e[2] <= to));
      return edge.n >= MIN_EVENTS ? edge.perDollar : null;
    });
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
    ['Results', [
      ['net', 'Net P&L', 'money', 'Trading, fees and rewards, with open positions at current prices. On Kalshi, open positions count in All only.'],
      ['trading', 'Trading', 'money', 'P&L from buying, selling and settlement, before fees.', null, true],
      ['fees', 'Fees', 'money', 'Trading fees paid.', null, true],
      ['rewards', 'Rewards & rebates', 'money', 'Liquidity rewards, rebates and other payments.', null, true],
      ['onCapital', 'Return on capital', 'pct', 'Time-weighted: each gain or loss measured against the money in the account at that moment, idle cash included, so deposits and withdrawals don’t distort it. Not annualized. A dash means the exchange’s deposit records don’t add up to what the account holds now.'],
    ]],
    ['Risk and return', [
      ['sharpe', 'Sharpe', 'num', `Average daily net P&L over how much it swings, per year, rewards included. The ± is a 95% range: short histories make it wide. Needs ${MIN_DAYS} days. Kalshi uses settled P&L.`, 'sharpeErr'],
      ['volatility', 'Daily swing', 'size', 'Standard deviation of daily net P&L: the size of a typical day’s move away from average.'],
      ['drawdown', 'Max drawdown', 'money', 'Largest drop in P&L from a high point. Kalshi uses settled P&L.'],
    ]],
    ['Edge', [
      ['perDollar', 'Per dollar', 'pct', `Trading P&L after fees, without rewards, as a share of money traded. The ± is a 95% range: if it reaches zero, it could be luck.`, 'perDollarErr'],
      ['perContract', 'Per contract', 'cents', 'The same, per contract, with its 95% range.', 'perContractErr'],
      ['tstat', 't-stat', 'num', `The edge over its uncertainty, with all bets on one event counted as one. Above about 2 is unlikely to be luck. Needs ${MIN_EVENTS} events. Related events make it look better than it is.`],
    ]],
    ['Sample', [
      ['events', 'Events', 'count', 'Separate events behind the edge rows; under 1D, 1W and 1M only those that finished.'],
      ['days', 'Days', 'count', 'Days behind the Sharpe and daily swing.'],
      ['volume', 'Volume', 'size', 'Dollars traded.'],
      ['contracts', 'Contracts', 'count', 'Contracts traded.'],
    ]],
  ];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (v, sign = true) => (v <= -0.005 ? '−' : sign && v >= 0.005 ? '+' : '') + Math.abs(v).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: Math.abs(v) >= 1000 ? 0 : 2, minimumFractionDigits: Math.abs(v) >= 1000 ? 0 : 2 });
  const signed = (v, digits) => (v <= -(0.5 / 10 ** digits) ? '−' : v >= 0.5 / 10 ** digits ? '+' : '') + Math.abs(v).toFixed(digits);
  const show = (v, kind) => v == null || !isFinite(v) ? '<i>–</i>'
    : kind === 'money' ? money(v)
    : kind === 'size' ? money(v, false)
    : kind === 'cents' ? signed(v, 2) + '¢'
    : kind === 'pct' ? signed(v, 1) + '%'
    : kind === 'count' ? Math.round(v).toLocaleString('en-US')
    : signed(v, 1);
  const tone = (v, kind) => (v == null || kind === 'count' || kind === 'size' || Math.abs(v) < 0.005 ? '' : v > 0 ? 'up' : 'down');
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

  const grid = (title, heads, rows, note) => `<div class="sbox stable">${title ? `<div class="shead">${title}</div>` : ''}
    <table><thead><tr><th></th>${heads.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>${note ? `<div class="snote">${note}</div>` : ''}</div>`;
  // columns: [{ name, data }] for each account
  function html(columns, range) {
    const now = Date.now() / 1000;
    const cols = columns.length > 1 ? [{ name: 'Combined', data: combine(columns.map(c => c.data)) }, ...columns] : columns;
    const names = cols.map(c => c.name);
    const results = cols.map(c => compute(c.data, range, now));
    const table = grid('', names, GROUPS.map(([group, rows]) => `<tr class="sgroup"><th colspan="${cols.length + 1}"><span>${group}</span></th></tr>` + rows.map(([k, label, kind, help, err, part]) =>
      `<tr${part ? ' class="spart"' : ''}><th><button data-help="${esc(help)}">${label}</button></th>${results.map(r => `<td class="${tone(r[k], kind)}">${show(r[k], kind)}${err && r[err] != null && r[k] != null ? `<small> ±${r[err].toFixed(kind === 'cents' ? 2 : 1)}</small>` : ''}</td>`).join('')}</tr>`).join('')).join(''));
    const weeks = cols.map(c => weekly(c.data, now));
    const first = Math.min(8, ...weeks.map(w => w.findIndex(v => v !== null)).filter(i => i >= 0));
    const date = i => new Date((now - (8 - i) * SECS['1w']) * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const byWeek = first === 8 ? '' : grid('Edge per dollar by week', names, [...Array(8 - first).keys()].map(j => first + j).map(i =>
      `<tr><th>From ${date(i)}</th>${weeks.map(w => `<td class="${tone(w[i], 'pct')}">${show(w[i], 'pct')}</td>`).join('')}</tr>`).join(''),
      `After fees, on events that finished that week. A dash means fewer than ${MIN_EVENTS}. One week is noisy: look for a trend.`);
    const cal = cols.map(c => calibration(c.data, range, now));
    const byPrice = !cal.some(c => c.some(Boolean)) ? '' : grid('Win rate vs price paid', names, BANDS.map(([lo, hi], i) =>
      `<tr><th>${lo}–${hi}¢</th>${cal.map(c => c[i] ? `<td class="${tone(c[i].won - c[i].paid, 'num')}">${c[i].won.toFixed(0)}%<small> at ${c[i].paid.toFixed(0)}¢</small></td>` : '<td><i>–</i></td>').join('')}</tr>`).join(''),
      '“34% at 31¢” means bets bought at 31¢ on average won 34% of the time. Winning more often than the price is an edge before fees. Buys on settled markets only.');
    let together = '';
    if (columns.length > 1) {
      const pairs = columns.map(a => columns.map(b => (a === b ? 1 : correlation(a.data, b.data, range, now))));
      if (pairs.some((row, i) => row.some((v, j) => i !== j && v != null))) together = grid('Do they move together?', columns.map(c => c.name),
        columns.map((a, i) => `<tr><th>${esc(a.name)}</th>${pairs[i].map((v, j) => `<td>${i === j ? '<i>·</i>' : v == null ? '<i>–</i>' : signed(v, 2)}</td>`).join('')}</tr>`).join(''),
        'Correlation of daily P&amp;L. Near 0: separate bets. Near +1: they win and lose together.');
    }
    return `<div class="stats-view">${table}<div class="snote">Hover or tap a name for what it means. A dash means there isn’t enough data.</div>${chart(cols, results, now)}${byWeek}${byPrice}${together}</div>`;
  }

  return { polymarket, kalshiHistory, fromPolymarket, fromKalshi, combine, compute, correlation, calibration, weekly, html };
})();
if (typeof module !== 'undefined') module.exports = Stats;
