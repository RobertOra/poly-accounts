// Polymarket resting orders, read with a READ-ONLY key (it can't place or cancel orders).
// Shared by the poly-accounts phone page and the Chrome extension's accounts page (keep the two copies identical).
// A key record, stored per Polymarket wallet: { base: the account's login address, key: the read-only key }.
// load(record, wallet) -> the 20 newest orders [{ title, icon, slug, action, outcome, price, remaining, cash, ts }], newest first, plus .total / .totalCash / .capped.
var PolyOrders = (() => {
  const CLOB = 'https://clob.polymarket.com', GAMMA = 'https://gamma-api.polymarket.com';
  const markets = new Map();   // condition id -> { title, icon, slug }

  async function lookup(ids) {
    const need = ids.filter(id => id && !markets.has(id));
    for (let i = 0; i < need.length; i += 20) {
      const part = need.slice(i, i + 20);
      try {
        const r = await fetch(`${GAMMA}/markets?limit=${part.length}&${part.map(c => 'condition_ids=' + c).join('&')}`, { signal: AbortSignal.timeout(20000) });
        if (r.ok) for (const m of await r.json()) markets.set(m.conditionId, { title: m.question, icon: m.icon || m.image || '', slug: m.events?.[0]?.slug || m.slug || '' });
      } catch {}
    }
  }

  const toSec = t => {
    if (t == null || t === '') return 0;
    const n = Number(t);
    if (Number.isFinite(n)) return n > 1e12 ? n / 1000 : n;
    return (Date.parse(t) || 0) / 1000;
  };

  // Walks every page (about 500 orders each) but keeps only a running total (count and cash tied up) and the 20 newest orders.
  // An account can have 10,000+ resting orders: listing and naming them all would be slow and useless.
  // Result: the 20 newest, newest first, with .total (all orders), .totalCash (cash tied up by buy orders) and .capped (stopped early).
  const KEEP = 20, MAX_PAGES = 200;
  // known: market names already looked up, kept by the caller. The relay may only make so many requests at a time, so it reads
  // in steps: with pages set, load() stops after that many and returns { more }, which goes back in as `from` to carry on.
  async function load(rec, wallet, known, { pages = Infinity, from } = {}) {
    for (const [id, m] of Object.entries(known || {})) markets.set(id, m);
    const me = wallet ? wallet.toLowerCase() : '';
    let { top = [], total = 0, totalCash = 0, cursor = '', done = 0 } = from || {}, capped = false;
    for (let i = 0; ; i++, done++) {                  // keep paging until the cursor is empty, even past empty pages
      if (done >= MAX_PAGES) { capped = true; break; }
      if (i >= pages) return { more: { top, total, totalCash, cursor, done } };
      const r = await fetch(`${CLOB}/data/wallet-open-orders${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`,
        { headers: { POLY_READONLY_API_KEY: rec.key, POLY_ADDRESS: rec.base }, cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (r.status === 401 || r.status === 403) { const e = new Error('key not accepted'); e.auth = true; throw e; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      for (const o of j.data || []) {
        if (me && String(o.maker_address).toLowerCase() !== me) continue;
        const remaining = Math.max(0, (+o.original_size || 0) - (+o.size_matched || 0));
        total++;
        if (o.side === 'BUY') totalCash += remaining * (+o.price || 0);   // only buy orders tie up cash
        top.push({ o, ts: toSec(o.created_at) });
      }
      top.sort((a, b) => b.ts - a.ts); top = top.slice(0, KEEP);
      cursor = j.next_cursor || '';
      if (!cursor || cursor === 'LTE=') break;
    }
    await lookup([...new Set(top.map(x => x.o.market))]);
    if (known) for (const { o } of top) if (markets.has(o.market)) known[o.market] = markets.get(o.market);
    const rows = top.map(({ o, ts }) => {
      const m = markets.get(o.market) || {};
      const price = +o.price || 0, remaining = Math.max(0, (+o.original_size || 0) - (+o.size_matched || 0)), buy = o.side === 'BUY';
      return { title: m.title || 'Polymarket market', icon: m.icon || '', slug: m.slug || '', action: buy ? 'Buy' : 'Sell', outcome: o.outcome || '',
        price, remaining, cash: buy ? remaining * price : 0, ts };
    });
    rows.total = total; rows.totalCash = totalCash; rows.capped = capped;
    return rows;
  }

  // ---- the relay: pages get resting orders from it (delayed), and a ready copy of each account's public data (to show at once)
  const RELAY = 'https://kalshi-accounts.robu-ora.workers.dev/k';
  async function call(path, body) {
    const r = await fetch(RELAY + path, { cache: 'no-store', signal: AbortSignal.timeout(20000),
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    if (r.status === 401) throw Object.assign(new Error('key not accepted'), { auth: true });
    if (r.status === 404) throw Object.assign(new Error('gone'), { gone: true });
    if (!r.ok) throw new Error('relay ' + r.status);
    return r.json();
  }
  // hand the relay a wallet's read-only key (once); rec gets a token
  async function share(rec, wallet) {
    if (!rec.token && rec.key) rec.token = (await call('/orders', { wallet, base: rec.base, key: rec.key })).token;
    return rec.token;
  }
  // the relay's copy of the resting orders, in the same shape load() gives; null while the first one is being made
  async function fromRelay(rec, wallet, onShared) {
    if (!rec.token) { await share(rec, wallet); onShared?.(); }
    let j;
    try { j = await call('/orders/' + rec.token); }
    catch (e) { if (!e.gone || !rec.key) throw e; delete rec.token; await share(rec, wallet); onShared?.(); j = await call('/orders/' + rec.token); }
    if (j.error) throw Object.assign(new Error(j.error), { auth: true });
    if (j.pending) return null;
    return Object.assign(j.rows, { total: j.total, totalCash: j.totalCash, capped: j.capped });
  }

  // links: [[wallet, token], ...] as base64url JSON (older links: [wallet, base, key])
  const b64url = s => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = s => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const ADDR = /^0x[0-9a-f]{40}$/i;
  const toLink = keys => b64url(JSON.stringify(Object.entries(keys || {}).filter(([, r]) => r?.token || (r?.key && r.base)).map(([w, r]) => (r.token ? [w, r.token] : [w, r.base, r.key]))));
  const fromLink = s => {
    const out = {};
    for (const x of JSON.parse(unb64url(s)) || []) {
      if (!Array.isArray(x) || !ADDR.test(x[0])) continue;
      if (x.length === 2 && /^[A-Za-z0-9_-]{22}$/.test(x[1])) out[x[0].toLowerCase()] = { token: x[1] };
      else if (ADDR.test(x[1]) && typeof x[2] === 'string' && x[2]) out[x[0].toLowerCase()] = { base: x[1].toLowerCase(), key: x[2] };
    }
    return out;
  };

  return { load, share, fromRelay, toLink, fromLink };
})();
