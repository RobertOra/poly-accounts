// Kalshi, read-only. The pages don't ask Kalshi themselves: a read-only key is given once to the relay, which keeps that
// account's data up to date and hands out a token. Pages (and links) carry only the token and download the finished data.
// summary() below is what computes it; the relay runs this same file for that (see kalshi-worker/deploy.sh).
// Shared by the poly-accounts phone page, the Chrome extension's accounts page and the relay (keep the copies identical).
// An account: { id, nick, feed: token, keyId?, pem? (only where the key was entered), subNames: { n: name }, hiddenSubs: [n] }.
var KalshiClient = (() => {
  const RELAY = 'https://kalshi-accounts.robu-ora.workers.dev/k';
  const keys = new Map();

  const pemToDer = pem => {
    const b64 = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  };
  // the private key for signing, and the public half (the relay checks it before giving out a saved answer)
  function signingKey(acct) {
    if (!keys.has(acct.pem)) keys.set(acct.pem, (async () => {
      const key = await crypto.subtle.importKey('pkcs8', pemToDer(acct.pem), { name: 'Ed25519' }, true, ['sign']);
      return { key, pub: (await crypto.subtle.exportKey('jwk', key)).x };
    })());
    return keys.get(acct.pem);
  }
  // Only a few requests wait on the relay at a time; lower subaccounts go first, so the cards fill in one by one.
  const gate = max => {
    let busy = 0; const waiting = [];
    return async (rank, job) => {
      if (busy >= max) await new Promise(go => { waiting.push({ rank, go }); waiting.sort((a, b) => a.rank - b.rank); });
      else busy++;
      try { return await job(); }
      finally { const n = waiting.shift(); if (n) n.go(); else busy--; }
    };
  };
  const accountGate = gate(3), publicGate = gate(4);
  const oldest = {};   // key id -> when the oldest current data (balances, positions, orders) was fetched from Kalshi
  async function get(acct, path, query = '') {
    const signed = acct && path.includes('/portfolio/');
    return (signed ? accountGate : publicGate)(Number(query.match(/subaccount=(\d+)/)?.[1] || 0), async () => {
      const deadline = Date.now() + 360000;
      for (;;) {
        const headers = {};
        if (signed) {   // signed fresh on every try: the timestamp must be current
          const ts = String(Date.now()), { key, pub } = await signingKey(acct);
          const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(ts + 'GET' + path));
          headers['KALSHI-ACCESS-KEY'] = acct.keyId;
          headers['KALSHI-ACCESS-TIMESTAMP'] = ts;
          headers['KALSHI-ACCESS-SIGNATURE'] = btoa(String.fromCharCode(...new Uint8Array(sig)));
          headers['X-Public-Key'] = pub;
        }
        const r = await fetch(RELAY + path + query, { headers, cache: 'no-store', signal: AbortSignal.timeout(20000) });   // a hung request must not stall the whole page
        if (r.status === 429 && Date.now() < deadline) {   // the shared queue is full: wait the time the relay says
          await new Promise(done => setTimeout(done, (Number(r.headers.get('Retry-After')) || 3) * 1000));
          continue;
        }
        if (r.status === 401) throw Object.assign(new Error('Kalshi did not accept this API key'), { auth: true });
        if (!r.ok) throw new Error(`Kalshi ${r.status}`);
        if (signed && /\/(balances|positions|orders)$/.test(path) && !query.includes('event_ticker')) {
          const at = Date.now() - (Number(r.headers.get('X-Data-Age')) || 0) * 1000;
          oldest[acct.keyId] = Math.min(oldest[acct.keyId] ?? at, at);
        }
        return r.json();
      }
    });
  }
  async function pages(acct, path, field, params, max = 5) {
    const out = [];
    let cursor = '';
    for (let i = 0; i < max; i++) {
      const j = await get(acct, path, `?${params ? params + '&' : ''}limit=200${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
      out.push(...(j[field] || []));
      cursor = j.cursor || '';
      if (!cursor) break;
    }
    return out;
  }
  // Kalshi timestamps can carry 4-6 fractional digits (e.g. 04:30:44.55987Z); Safari can't parse those, Chrome can.
  // Trim to milliseconds first so dates (and charts) work everywhere. Returns seconds.
  const parseTime = t => Date.parse(String(t || '').replace(/\.(\d+)/, (m, f) => '.' + (f + '00').slice(0, 3))) / 1000;
  // Kalshi returns legacy cents fields and newer *_dollars / *_fp strings; read whichever is present.
  const num = (o, keys, cents = []) => {
    for (const k of keys) if (o[k] != null && o[k] !== '') return Number(o[k]);
    for (const k of cents) if (o[k] != null && o[k] !== '') return Number(o[k]) / 100;
    return 0;
  };
  const marketCache = new Map();
  // Market lookups go out a few at a time: a card can need 100+ of them, and firing them all at once got some refused (429),
  // which used to leave the raw ticker as the title. A failed lookup is retried and never cached.
  let busy = 0; const waiting = [];
  const slot = async () => { if (busy >= 8) await new Promise(r => waiting.push(r)); busy++; };
  const free = () => { busy--; const n = waiting.shift(); if (n) n(); };
  // Markets are asked for in batches: every ticker wanted within the same moment goes in one request (up to 100).
  // Combo markets only come back from a batch of their own (mve_filter=only); anything a batch misses is asked for alone.
  let wanted = new Map();   // ticker -> the callbacks waiting for it
  const one = async ticker => {
    for (let i = 0; i < 4; i++) {
      await slot();
      try { return (await get(null, `/trade-api/v2/markets/${encodeURIComponent(ticker)}`)).market || {}; }
      catch (e) { if (/ 404$/.test(e.message)) break; await new Promise(r => setTimeout(r, 500 * (i + 1) + Math.random() * 400)); }
      finally { free(); }
    }
    return {};
  };
  const batch = async (tickers, combo) => {
    for (let i = 0; i < 3; i++) {
      try { return (await get(null, '/trade-api/v2/markets', `?limit=1000${combo ? '&mve_filter=only' : ''}&tickers=${tickers.map(encodeURIComponent).join(',')}`)).markets || []; }
      catch { await new Promise(r => setTimeout(r, 700 * (i + 1))); }
    }
    return [];
  };
  const flush = () => {
    const asked = wanted; wanted = new Map();
    for (const combo of [false, true]) {
      const all = [...asked.keys()].filter(t => t.startsWith('KXMVE') === combo).sort();   // sorted: two devices ask the same thing, so the relay can share it
      for (let i = 0; i < all.length; i += 100) {
        const part = all.slice(i, i + 100);
        batch(part, combo).then(found => {
          const got = new Map(found.map(m => [m.ticker, m]));
          for (const t of part) {
            const answer = got.has(t) ? Promise.resolve(got.get(t)) : one(t);
            answer.then(m => { if (!m.title) marketCache.delete(t); asked.get(t)(m); });
          }
        });
      }
    }
  };
  const market = ticker => {
    if (!marketCache.has(ticker)) {
      marketCache.set(ticker, new Promise(done => { if (!wanted.size) setTimeout(flush, 50); wanted.set(ticker, done); }));
      setTimeout(() => marketCache.delete(ticker), 60000);
    }
    return marketCache.get(ticker);
  };
  // Names never change, so remember them on this device: a lookup that fails later still shows the real name.
  const names = (() => { try { return JSON.parse(localStorage.getItem('kalshiNames') || '{}'); } catch { return {}; } })();
  const remember = (t, m) => {
    if (!m.title || names[t]?.t === m.title) return;
    names[t] = { t: m.title, e: m.event_ticker || '' };
    try { const k = Object.keys(names); if (k.length > 1500) k.slice(0, k.length - 1500).forEach(x => delete names[x]); localStorage.setItem('kalshiNames', JSON.stringify(names)); } catch {}
  };
  // kalshi.com/events/<EVENT_TICKER> redirects to the full market page (checked in Chrome).
  const link = m => (m && m.event_ticker ? `https://kalshi.com/events/${encodeURIComponent(m.event_ticker)}` : '');
  const yesPrice = m => {
    const bid = num(m, ['yes_bid_dollars'], ['yes_bid']), ask = num(m, ['yes_ask_dollars'], ['yes_ask']), last = num(m, ['last_price_dollars'], ['last_price']);
    return bid > 0 && ask > 0 ? (bid + ask) / 2 : last;
  };

  // Profit made by each fill that closed (part of) a position, against the average price paid, after fees. A market is
  // left out when its fills don't add up to what is held or was settled: then some buy is missing from the history.
  function saleProfits(fills, id, posRaw, setRaw) {
    const byTicker = new Map(), out = new Map();
    for (const f of [...fills].reverse()) (byTicker.get(f.ticker) || byTicker.set(f.ticker, []).get(f.ticker)).push(f);
    for (const [ticker, list] of byTicker) {
      let pos = 0, avg = 0, paid = 0;   // Yes contracts held (negative: No), their average Yes price, fees paid to get them
      const made = [];
      for (const f of list.sort((a, b) => parseTime(a.created_time) - parseTime(b.created_time))) {
        const d = num(f, ['count_fp', 'count']) * (String(f.outcome_side || f.side).toLowerCase() === 'no' ? -1 : 1);
        const price = num(f, ['yes_price_dollars'], ['yes_price']), fee = num(f, ['fee_cost_dollars', 'fee_cost']);
        if (!d) continue;
        if (!pos || Math.sign(pos) === Math.sign(d)) { avg = (pos * avg + d * price) / (pos + d); pos += d; paid += fee; continue; }
        const k = Math.min(Math.abs(d), Math.abs(pos)), share = paid * k / Math.abs(pos);
        made.push({ f, pnl: k * (price - avg) * Math.sign(pos) - share - fee * k / Math.abs(d) });
        paid -= share;
        if (Math.abs(d) > k) { avg = price; paid = fee * (Math.abs(d) - k) / Math.abs(d); }
        pos = Math.abs(pos + d) < 1e-9 ? 0 : pos + d;
      }
      const held = posRaw.find(p => p.ticker === ticker), done = setRaw.find(s => s.ticker === ticker);
      const expected = held ? num(held, ['position_fp', 'position'])
        : done ? num(done, ['yes_count_fp', 'yes_count']) - num(done, ['no_count_fp', 'no_count']) : 0;
      if (made.length && Math.abs(pos - expected) < 0.01) for (const m of made) out.set(id(m.f), m.pnl);
    }
    return out;
  }

  async function subaccount(acct, n, cash) {
    const q = `subaccount=${n}`;
    const [posRaw, history, setRaw, ordersRaw, newest] = await Promise.all([
      pages(acct, '/trade-api/v2/portfolio/positions', 'market_positions', q),
      pages(acct, '/trade-api/v2/portfolio/fills', 'fills', q, 10),   // all of them: closed trades are dated by their fills
      pages(acct, '/trade-api/v2/portfolio/settlements', 'settlements', q),
      pages(acct, '/trade-api/v2/portfolio/orders', 'orders', q + '&status=resting', 2),
      get(acct, '/trade-api/v2/portfolio/fills', `?${q}&limit=50`).then(j => j.fills || []),
    ]);
    // the history is reused for a few minutes; the newest 50 fills are fresher, so lay them on top
    const id = f => f.fill_id || f.trade_id || JSON.stringify(f);
    const seen = new Set(newest.map(id));
    const fillsAll = [...newest, ...history.filter(f => !seen.has(id(f)))];
    const positions = (await Promise.all(posRaw.map(async p => {
      const count = num(p, ['position_fp', 'position']);
      if (!count) return null;
      const m = await market(p.ticker); remember(p.ticker, m);
      const side = count > 0 ? 'Yes' : 'No', shares = Math.abs(count);
      const yp = yesPrice(m), price = side === 'Yes' ? yp : 1 - yp;
      const cost = num(p, ['market_exposure_dollars'], ['market_exposure']), value = shares * price;
      return { ticker: p.ticker, url: link(m), title: m.title || names[p.ticker]?.t || p.ticker, subtitle: side === 'Yes' ? (m.yes_sub_title || '') : (m.no_sub_title || ''),
        side, shares, avg: shares ? cost / shares : null, price, value, cost, pnl: value - cost, pct: cost ? ((value - cost) / cost) * 100 : null };
    }))).filter(Boolean).sort((a, b) => b.value - a.value);
    const fillsRaw = fillsAll.slice(0, 50);   // newest first; enough for the activity list
    const titles = {}, urls = {};
    // Wait at most 4 s for names: the rest keep loading in the background and show on the next refresh, so names never hold up the page.
    const nameJobs = [...new Set([...ordersRaw, ...fillsRaw, ...setRaw].map(x => x.ticker))].slice(0, 150).map(async t => {
      let c = names[t];
      if (!c) { const m = await market(t); remember(t, m); c = names[t] || {}; }
      titles[t] = c.t || t; urls[t] = c.e ? link({ event_ticker: c.e }) : '';
    });
    await Promise.race([new Promise(r => setTimeout(r, typeof NAME_WAIT === 'number' ? NAME_WAIT : 4000)), Promise.all(nameJobs)]);
    // Kalshi's "sell Yes" while holding no Yes is really "buy No" (outcome_side says which contracts you end up with).
    // Show orders by that outcome at its own price; only orders that open a position tie up cash.
    const orders = ordersRaw.map(o => {
      const side = (o.side || 'yes').toLowerCase() === 'no' ? 'No' : 'Yes';
      const outcome = (o.outcome_side || o.side || 'yes').toLowerCase() === 'no' ? 'No' : 'Yes';
      const sell = (o.action || 'buy').toLowerCase() === 'sell';
      const opens = !sell || outcome !== side;
      const price = outcome === 'Yes' ? num(o, ['yes_price_dollars'], ['yes_price']) : num(o, ['no_price_dollars'], ['no_price']);
      const remaining = num(o, ['remaining_count_fp', 'remaining_count']);
      return { ticker: o.ticker, url: urls[o.ticker] || '', title: titles[o.ticker] || o.ticker, side: opens ? outcome : side, action: opens ? 'Buy' : 'Sell',
        price: opens ? price : (side === 'Yes' ? num(o, ['yes_price_dollars'], ['yes_price']) : num(o, ['no_price_dollars'], ['no_price'])),
        remaining, cash: opens ? remaining * price : 0, ts: parseTime(o.created_time) };
    }).sort((a, b) => b.ts - a.ts);
    const profits = saleProfits(fillsAll, id, posRaw, setRaw);
    const fills = fillsRaw.map(f => {
      const side = (f.side || 'yes').toLowerCase() === 'no' ? 'No' : 'Yes';
      const outcome = (f.outcome_side || f.side || 'yes').toLowerCase() === 'no' ? 'No' : 'Yes';
      const sell = (f.action || 'buy').toLowerCase() === 'sell', opens = !sell || outcome !== side;   // same reading as orders
      const shown = opens ? outcome : side;
      const price = shown === 'Yes' ? num(f, ['yes_price_dollars'], ['yes_price']) : num(f, ['no_price_dollars'], ['no_price']);
      const count = num(f, ['count_fp', 'count']);
      return { type: opens ? 'Bought' : 'Sold', ticker: f.ticker, url: urls[f.ticker] || '', title: titles[f.ticker] || f.ticker,
        side: shown, count, price, usd: count * price, ts: parseTime(f.created_time), ...(profits.has(id(f)) ? { pnl: profits.get(id(f)) } : {}) };
    });
    // P&L per settled market = what the contracts were worth at settlement − cost − fees.
    // Not Kalshi's "revenue": when the bot held both Yes and No, the pairs are paid out by netting
    // (each pair is worth $1 regardless of the result), so revenue can show $0 for a position that paid $300.
    const settlements = setRaw.map(s => {
      const cost = num(s, ['yes_total_cost_dollars'], ['yes_total_cost']) + num(s, ['no_total_cost_dollars'], ['no_total_cost']);
      const fees = num(s, ['fee_cost_dollars', 'fee_cost']);
      const yesN = num(s, ['yes_count_fp', 'yes_count']), noN = num(s, ['no_count_fp', 'no_count']);
      const result = String(s.market_result || '').toLowerCase();
      const v = result === 'yes' ? 1 : result === 'no' ? 0 : num(s, ['value_dollars'], ['value']);   // value of one Yes at settlement
      const revenue = result === 'yes' || result === 'no' || s.value != null ? yesN * v + noN * (1 - v) : num(s, ['revenue_dollars'], ['revenue']);
      return { ticker: s.ticker, url: urls[s.ticker] || '', title: titles[s.ticker] || s.ticker, result: s.market_result, revenue, cost, pnl: revenue - cost - fees,
        ts: parseTime(s.settled_time) };
    });
    // Trades closed before settlement (sold, not held to the result): Kalshi's own realized P&L and fees per market,
    // dated when that market was last traded. Settled markets drop out of /positions, so nothing is counted twice.
    // Each market's realized P&L is spread over the sales that closed it (by contracts), each fee is dated by its own fill;
    // the position record's last_updated time is only a fallback (Kalshi touches it for other reasons too).
    const closed = [];
    for (const p of posRaw) {
      const realized = num(p, ['realized_pnl_dollars'], ['realized_pnl']), fees = num(p, ['fees_paid_dollars'], ['fees_paid']);
      const fs = fillsAll.filter(f => f.ticker === p.ticker), fallback = parseTime(p.last_updated_ts);
      const closes = fs.filter(f => (f.action || '').toLowerCase() === 'sell' && (f.outcome_side || f.side || '').toLowerCase() === (f.side || '').toLowerCase());
      const n = closes.reduce((t, f) => t + num(f, ['count_fp', 'count']), 0);
      if (Math.abs(realized) >= 0.005) {
        if (n > 0) for (const f of closes) closed.push({ ticker: p.ticker, pnl: (realized * num(f, ['count_fp', 'count'])) / n, ts: parseTime(f.created_time) });
        else closed.push({ ticker: p.ticker, pnl: realized, ts: fallback });
      }
      let paid = 0;
      for (const f of fs) { const fee = num(f, ['fee_cost_dollars', 'fee_cost']); if (fee) { paid += fee; closed.push({ ticker: p.ticker, pnl: -fee, ts: parseTime(f.created_time) }); } }
      if (Math.abs(fees - paid) >= 0.005) closed.push({ ticker: p.ticker, pnl: -(fees - paid), ts: fallback });
    }
    // Sales in markets that have since settled count when they were made; the settlement keeps only the rest.
    for (const x of settlements) {
      if (posRaw.some(p => p.ticker === x.ticker)) continue;
      for (const f of fillsAll) {
        if (f.ticker !== x.ticker || !profits.has(id(f))) continue;
        closed.push({ ticker: x.ticker, pnl: profits.get(id(f)), ts: parseTime(f.created_time) });
        x.pnl -= profits.get(id(f));
        x.sold = true;
      }
      if (x.sold && Math.abs(x.pnl) < 0.005) x.empty = true;   // everything had been sold: nothing left to report
    }
    return { n, nick: acct.nick, accountId: acct.id, cash, positions, orders: ordersRaw.length, orderList: orders, fills, settlements, closed,
      // every fill as [time, dollars traded] (count x the price of the contract that traded): feeds the card's Volume and trades line
      fillPts: fillsAll.map(f => { const no = (f.side || 'yes').toLowerCase() === 'no'; return [parseTime(f.created_time), num(f, ['count_fp', 'count']) * (no ? num(f, ['no_price_dollars'], ['no_price']) : num(f, ['yes_price_dollars'], ['yes_price']))]; }),
      fillsOldest: fillsAll.length ? parseTime(fillsAll[fillsAll.length - 1].created_time) : 0,
      fillsCut: fillsAll.length > fillsRaw.length, fillsHidden: fillsAll.length - fillsRaw.length, fillsCapped: fillsAll.length >= 2000, fillsFrom: fills.length ? fills[fills.length - 1].ts : 0 };   // fills beyond the newest 50 aren't loaded
  }

  // Liquidity incentive rewards: Kalshi pays them to the account (they land in Sub 0), naming the event.
  // Credit each to the subaccount whose orders were in that event (most orders wins; Sub 0 if none).
  // Matches are remembered on the device, so later refreshes only look at new rewards.
  const ATTR_KEY = 'kalshiRewardAttr2';   // v2: earlier matches could wrongly fall back to Sub 0 (order history was cut off)
  const loadAttr = () => {
    try {
      const a = JSON.parse(localStorage.getItem(ATTR_KEY) || 'null');
      if (a) return a;
      const old = JSON.parse(localStorage.getItem('kalshiRewardAttr') || '{}');   // keep v1's real matches, drop its Sub 0 fallbacks
      return Object.fromEntries(Object.entries(old).filter(([, n]) => n !== 0));
    } catch { return {}; }
  };
  const saveAttr = a => { try { localStorage.setItem(ATTR_KEY, JSON.stringify(a)); } catch {} };
  async function rewards(acct, subNums) {
    const credits = (await pages(acct, '/trade-api/v2/portfolio/credit_history', 'credits', '', 10))
      .filter(c => c.type === 'incentive' && c.status === 'applied')
      .map(c => ({ id: c.credit_id, amount: Number(c.amount_dollars) || 0, ts: parseTime(c.created_time), event: (String(c.reason || '').match(/event\s+([A-Za-z0-9._-]+)/) || [])[1] || '' }));
    const attr = loadAttr(), pre = acct.keyId + ':';
    const todo = credits.filter(c => attr[pre + c.id] == null);
    if (todo.length) {
      const tickers = {};
      if (subNums.length > 1) {
        // only the orders in the rewarded events (Kalshi filters by up to 100 events), so a busy bot's history can't crowd them out
        const events = [...new Set(todo.map(c => c.event).filter(Boolean))];
        const chunks = []; for (let i = 0; i < events.length; i += 100) chunks.push(events.slice(i, i + 100));
        await Promise.all(subNums.map(async n => {
          tickers[n] = [];
          for (const ch of chunks) {
            const os = await pages(acct, '/trade-api/v2/portfolio/orders', 'orders', `subaccount=${n}&event_ticker=${encodeURIComponent(ch.join(','))}`, 10).catch(() => []);
            tickers[n].push(...os.map(o => o.ticker || ''));
          }
        }));
      }
      const unmatched = [];
      for (const c of todo) {
        let best = null, most = 0;
        for (const n of subNums) {
          const k = (tickers[n] || []).filter(t => c.event && (t === c.event || t.startsWith(c.event + '-'))).length;
          if (k > most) { best = n; most = k; }
        }
        if (best == null) unmatched.push(c); else attr[pre + c.id] = best;
      }
      // Kalshi drops cancelled orders from its history after a while, so older rewards may match nothing.
      // Those go to the subaccount that earns most of the matched rewards (the farming bot), else Sub 0.
      if (unmatched.length) {
        const earned = {};
        for (const c of credits) { const n = attr[pre + c.id]; if (n != null) earned[n] = (earned[n] || 0) + c.amount; }
        const top = Object.entries(earned).sort((a, b) => b[1] - a[1])[0];
        for (const c of unmatched) attr[pre + c.id] = top ? +top[0] : 0;
      }
      saveAttr(attr);
    }
    const bySub = {};
    for (const c of credits) (bySub[attr[pre + c.id]] ||= []).push([c.ts, c.amount, c.event]);
    return bySub;
  }

  // every subaccount of one Kalshi account, each reported separately; onSub is called as each one is ready
  async function summary(acct, onSub) {
    delete oldest[acct.keyId];
    const cash = await balances(acct);
    const nums = [...cash.keys()].sort((a, b) => a - b);
    const rw = rewards(acct, nums).catch(() => ({}));
    return Promise.all(nums.map(async n => {
      const s = await subaccount(acct, n, cash.get(n));
      s.rewards = ((await rw)[n] || []).sort((a, b) => a[0] - b[0]);   // [ts, amount, event]
      onSub?.(s);
      return s;
    }));
  }
  async function balances(acct) {
    const bal = await get(acct, '/trade-api/v2/portfolio/subaccounts/balances');
    const cash = new Map();
    for (const b of bal.subaccount_balances || []) cash.set(b.subaccount_number, (cash.get(b.subaccount_number) || 0) + Number(b.balance || 0));
    if (!cash.size) cash.set(0, num(await get(acct, '/trade-api/v2/portfolio/balance'), ['balance_dollars'], ['balance']));
    return cash;
  }

  const keyBody = pem => String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  async function feedCall(method, path, body) {
    const r = await fetch(RELAY + '/feed' + path, { method, cache: 'no-store', signal: AbortSignal.timeout(20000),
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    if (r.status === 401) throw Object.assign(new Error('Kalshi did not accept this API key'), { auth: true });
    if (r.status === 404) throw Object.assign(new Error('this link is no longer active'), { gone: true });
    if (!r.ok) throw new Error('the relay said ' + r.status);
    return r.json();
  }
  // hand the relay this account's key (once) so it can keep the data up to date
  async function share(acct) {
    if (!acct.feed && acct.pem) acct.feed = (await feedCall('POST', '', { keyId: acct.keyId, key: keyBody(acct.pem) })).token;
    return acct.feed;
  }
  // make the relay forget the key and stop updating (only possible where the key is)
  async function unshare(acct) {
    if (acct.feed && acct.pem) await feedCall('DELETE', '/' + acct.feed, { keyId: acct.keyId, key: keyBody(acct.pem) });
  }

  // Loads every account into `state` { byAcct, subs, error }. onUpdate is called when data changes, onShared after a key
  // was handed to the relay (the account now has a token to save).
  function load(state, getAccts, onUpdate, force, onShared) {
    const accts = getAccts();
    if (!accts.length) { state.subs = null; state.byAcct = {}; return Promise.resolve(); }
    if (state.running) return force ? state.running.then(() => load(state, getAccts, onUpdate, true, onShared)) : state.running;
    if (!force && state.loadedAt && Date.now() - state.loadedAt < 55000) return Promise.resolve();
    state.running = (async () => {
      const errs = [], times = [];
      let pending = false;
      await Promise.all(accts.map(async a => {
        try {
          if (!a.feed) { await share(a); onShared?.(); }
          let j;
          try { j = await feedCall('GET', '/' + a.feed); }
          catch (e) {   // the relay no longer has this feed: where the key is known, hand it over again
            if (!e.gone || !a.pem) throw e;
            delete a.feed; await share(a); onShared?.(); j = await feedCall('GET', '/' + a.feed);
          }
          if (j.error) errs.push(`${a.nick || 'account'}: ${j.error}`);
          if (j.pending) { pending = true; return; }
          state.byAcct[a.id] = j.subs.map(s => ({ ...s, nick: a.nick, accountId: a.id }));
          times.push(j.asOf);
          if (a.hideAll) { a.hiddenSubs = j.subs.map(s => s.n); delete a.hideAll; }
        } catch (e) { errs.push(`${a.nick || 'account'}: ${e.auth ? 'key not accepted' : e.gone ? e.message : "didn't load"}`); }
      }));
      state.subs = getAccts().flatMap(a => state.byAcct[a.id] || []);
      state.error = errs.length ? 'Kalshi ' + errs.join(', ') : null;
      state.pending = pending;
      state.asOf = times.length ? Math.min(...times) : 0;
      if (!errs.length && !pending) state.loadedAt = Date.now();
      if (pending) setTimeout(() => load(state, getAccts, onUpdate, false, onShared), 15000);   // the first copy isn't ready yet: look again soon
    })().finally(() => { state.running = null; onUpdate(); });
    return state.running;
  }
  // header note about delayed data (Kalshi's, and Polymarket resting orders where the page has them)
  const status = (state, orders) => {
    const min = state.asOf ? Math.floor((Date.now() - state.asOf) / 60000) : 0;
    if (min >= 6) return `Kalshi data is ${min} min old: updates have stopped${state.error ? ' (' + state.error + ')' : ''}`;
    if (state.error) return state.error;
    if (state.pending) return 'Fetching the latest Kalshi data, about a minute';
    if (!state.asOf && state.running) return 'Loading Kalshi…';
    return state.asOf || orders ? 'Data can be up to 5 min old' : '';
  };

  // validate a pasted key before saving it: must parse and be accepted by Kalshi; this also starts its updates
  async function check(acct) {
    if (!/^[0-9a-f-]{20,}$/i.test(acct.keyId || '')) throw new Error('That API key ID looks wrong.');
    try { await signingKey(acct); } catch { keys.delete(acct.pem); throw new Error("That private key couldn't be read. Paste the whole key, including the BEGIN/END lines."); }
    const j = await feedCall('POST', '', { keyId: acct.keyId, key: keyBody(acct.pem) });
    acct.feed = j.token;
    return j.subaccounts;
  }

  // links: [{ n: nick, k: keyId, p: private key body }] as base64url JSON
  const b64url = s => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = s => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));
  const toLink = accts => b64url(JSON.stringify(accts.map(a => ({ n: a.nick,
    ...(a.feed ? { f: a.feed } : { k: a.keyId, p: keyBody(a.pem) }),   // the key only until the relay has given a token
    ...(a.subNames && Object.keys(a.subNames).length ? { s: a.subNames } : {}), ...(a.hiddenSubs?.length ? { h: a.hiddenSubs } : {}) }))));
  const fromLink = s => JSON.parse(unb64url(s)).filter(a => a.f || (a.k && a.p)).map(a => ({
    id: 'k' + Math.random().toString(36).slice(2, 9), nick: a.n || '', ...(a.f ? { feed: a.f } : { keyId: a.k, pem: `-----BEGIN PRIVATE KEY-----\n${a.p}\n-----END PRIVATE KEY-----` }),
    subNames: a.s || {}, hiddenSubs: a.h || [],
  }));
  // is it the same Kalshi account? (by token, or by key id where only the key is known)
  const sameAcct = (a, b) => !!((a.feed && a.feed === b.feed) || (a.keyId && a.keyId === b.keyId));
  // The part of a link right after # lists the cards in order, a leading "-" meaning hidden:
  //   alwayshedging,kalshi,-degenindebt            usernames (or wallet addresses); "kalshi" = all subaccounts of the first key
  //   in &kalshi= ("kalshi2" the second), together and in number order. Split or reordered, each is named: kalshi.1, kalshi2.0
  //   "all" = the All accounts card. Defaults are left out: a visible "all" at the front, visible "kalshi" words at the end.
  // Card keys are 'total', 'p:<wallet>', 'k:<account id>:<sub>', and 'g:<account id>' for a whole account.
  const groupOf = key => key.replace(/^k:(.+):\d+$/, 'g:$1');
  // keys in the saved order; new ones go to the end, except All accounts which starts at the front
  const sortKeys = (keys, saved) => {
    const pos = new Map(saved.map((k, i) => [k, i]));
    const rank = (k, i) => pos.get(k) ?? pos.get(groupOf(k)) ?? (k === 'total' ? -1 : 1e6 + i);
    return keys.map((k, i) => [k, rank(k, i)]).sort((a, b) => a[1] - b[1]).map(x => x[0]);
  };
  // an account's card keys: every subaccount once loaded; before that, what the saved order and hidden list name
  const acctKeys = (acct, subs, saved, loaded) => {
    const mine = subs.filter(s => s.accountId === acct.id).map(s => `k:${acct.id}:${s.n}`);
    if (loaded && mine.length) return mine;
    if (saved.includes('g:' + acct.id)) return ['g:' + acct.id];
    const named = [...new Set([...saved.filter(k => k.startsWith(`k:${acct.id}:`)), ...(acct.hiddenSubs || []).map(n => `k:${acct.id}:${n}`)])];
    return named.length ? named : ['g:' + acct.id];
  };
  const toList = (keys, hidden, accts, nameOf, complete) => {
    let list = keys.slice();
    for (const a of accts) {   // one word for the account when its visible cards sit together, in number order
      const mine = k => k.startsWith(`k:${a.id}:`);
      if (!complete(a.id) || !list.some(mine)) continue;
      const shown = list.filter(k => mine(k) && !hidden(k));
      const rest = shown.length ? list.filter(k => !mine(k) || !hidden(k)) : list;
      const group = shown.length ? shown : rest.filter(mine), start = rest.indexOf(group[0]);
      const together = group.every((k, i) => rest[start + i] === k && (!i || +k.split(':')[2] > +group[i - 1].split(':')[2]));
      if (together) list = rest.map(k => (k === group[0] ? 'g:' + a.id : k)).filter(k => !mine(k));
    }
    const at = k => accts.findIndex(a => a.id === k.split(':')[1]), word = i => 'kalshi' + (i ? i + 1 : '');
    const out = list.filter(k => !/^[gk]:/.test(k) || at(k) >= 0);
    for (let want = accts.length - 1; want >= 0 && out.length; want--) {
      const last = out[out.length - 1];
      if (!last.startsWith('g:') || at(last) !== want || hidden(last)) break;
      out.pop();
    }
    if (out[0] === 'total' && !hidden('total')) out.shift();
    const text = k => k === 'total' ? 'all' : k.startsWith('g:') ? word(at(k)) : k.startsWith('k:') ? `${word(at(k))}.${k.split(':')[2]}` : nameOf(k.slice(2));
    return out.map(k => (hidden(k) ? '-' : '') + text(k)).join(',');
  };
  // -> [{ hidden, total } | { hidden, group (1 = first key) } | { hidden, k, n } | { hidden, name }]
  const fromList = hash => {
    const raw = decodeURIComponent(String(hash || '').replace(/^[^#]*#/, '')).split('&')[0];
    if (/^(import|k|kalshi|poly|view)=/.test(raw)) return [];
    return raw.split(',').map(x => x.trim()).filter(Boolean).map(x => {
      const hidden = x.startsWith('-'), t = x.replace(/^-/, '').replace(/^@/, '');
      const m = t.match(/^(?:kalshi(\d*)|k(\d+))\.(\d+)$/i), g = t.match(/^kalshi(\d*)$/i);
      return t === 'all' ? { hidden, total: true } : g ? { hidden, group: +g[1] || 1 } : m ? { hidden, k: +(m[1] || m[2]) || 1, n: +m[3] } : { hidden, name: t };
    });
  };
  // A username goes into a link only once Polymarket's search is seen to find that account by it; otherwise the wallet does.
  // (The search can return nothing for a full username that exists, yet find it without the last letter.)
  const userOk = new Map(), checks = new Map();   // wallet -> username that works (or null) / the check in progress
  const checkName = (wallet, name) => {
    if (!checks.has(wallet)) checks.set(wallet, (async () => {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name || '') || /^(-|0x|(all|kalshi\d*(\.\d+)?|k\d+\.\d+)$)/i.test(name)) { userOk.set(wallet, null); return; }
      const finds = async (text, limit) => {
        const r = await fetch(`https://gamma-api.polymarket.com/public-search?q=${encodeURIComponent(text)}&search_profiles=true&limit_per_type=${limit}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error('search');
        return ((await r.json()).profiles || []).some(p => (p.proxyWallet || '').toLowerCase() === wallet && (p.name || '').toLowerCase() === name.toLowerCase());
      };
      try { userOk.set(wallet, (await finds(name, 6)) || (name.length > 3 && await finds(name.slice(0, -1), 20)) ? name : null); }
      catch { checks.delete(wallet); }   // couldn't ask: use the wallet for now and ask again later
    })());
    return checks.get(wallet);
  };
  const nameChecked = wallet => userOk.has(wallet);
  const linkName = wallet => userOk.get(wallet) || wallet;
  // &view= is how older links carried order and hidden accounts; still read, no longer written
  const fromView = (s, accts) => {
    const v = JSON.parse(unb64url(s));
    return { hidden: v.h || [], totalHidden: !!v.t, order: (v.o || []).map(key => {
      const m = key.match(/^k:(.+):(\d+)$/), a = m && accts.find(x => x.keyId.slice(0, 8) === m[1]);
      return a ? `k:${a.id}:${m[2]}` : key;
    }) };
  };
  // card label for a subaccount: its own name if renamed, else "Nick · Sub n"
  const subLabel = (acct, n) => acct?.subNames?.[n] || `${acct?.nick || 'Kalshi'} · Sub ${n}${n === 0 ? ' (primary)' : ''}`;
  // "Kalshi · Main · sub 1", or "Kalshi · sub 1" when the account has no nickname
  const subCaption = (acct, n) => `Kalshi${acct?.nick ? ' · ' + acct.nick : ''} · sub ${n}${n === 0 ? ' (primary)' : ''}`;
  const isHidden = (acct, n) => !!(acct?.hideAll || acct?.hiddenSubs?.includes(n));
  // is the whole group hidden? (hideAll: a link said "-kalshi" before the subaccounts were known)
  const groupHidden = (acct, subs) => { const mine = subs.filter(s => s.accountId === acct?.id); return !!(acct?.hideAll || (mine.length && mine.every(s => isHidden(acct, s.n)))); };
  const newId = () => 'k' + Math.random().toString(36).slice(2, 9);

  return { summary, load, status, check, share, unshare, sameAcct, toLink, groupOf, sortKeys, acctKeys, toList, fromList, checkName, nameChecked, linkName, groupHidden, fromView, fromLink, newId, subLabel, subCaption, isHidden };
})();
