// Polymarket resting orders, read with a READ-ONLY key (it can't place or cancel orders).
// Shared by the poly-accounts phone page and the Chrome extension's accounts page (keep the two copies identical).
// A key record, stored per Polymarket wallet: { base: the account's login address, key: the read-only key }.
// load(record, wallet) -> [{ title, icon, slug, action, outcome, price, remaining, cash, ts }], newest first.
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

  async function load(rec, wallet) {
    const all = [];
    let cursor = '';
    for (let i = 0; i < 20; i++) {                  // keep paging until the cursor is empty, even past empty pages
      const r = await fetch(`${CLOB}/data/wallet-open-orders${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`,
        { headers: { POLY_READONLY_API_KEY: rec.key, POLY_ADDRESS: rec.base }, cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (r.status === 401 || r.status === 403) { const e = new Error('key not accepted'); e.auth = true; throw e; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      all.push(...(j.data || []));
      cursor = j.next_cursor || '';
      if (!cursor || cursor === 'LTE=') break;
    }
    const mine = wallet ? all.filter(o => String(o.maker_address).toLowerCase() === wallet.toLowerCase()) : all;
    await lookup([...new Set(mine.map(o => o.market))]);
    return mine.map(o => {
      const m = markets.get(o.market) || {};
      const price = +o.price || 0, remaining = Math.max(0, (+o.original_size || 0) - (+o.size_matched || 0)), buy = o.side === 'BUY';
      return { title: m.title || 'Polymarket market', icon: m.icon || '', slug: m.slug || '', action: buy ? 'Buy' : 'Sell', outcome: o.outcome || '',
        price, remaining, cash: buy ? remaining * price : 0, ts: toSec(o.created_at) };   // only buy orders tie up cash
    }).sort((a, b) => b.ts - a.ts);
  }

  // links: [[wallet, base, key], ...] as base64url JSON
  const b64url = s => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = s => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const ADDR = /^0x[0-9a-f]{40}$/i;
  const toLink = keys => b64url(JSON.stringify(Object.entries(keys || {}).filter(([, r]) => r?.key && r.base).map(([w, r]) => [w, r.base, r.key])));
  const fromLink = s => {
    const out = {};
    for (const x of JSON.parse(unb64url(s)) || []) {
      if (Array.isArray(x) && ADDR.test(x[0]) && ADDR.test(x[1]) && typeof x[2] === 'string' && x[2]) out[x[0].toLowerCase()] = { base: x[1].toLowerCase(), key: x[2] };
    }
    return out;
  };

  return { load, toLink, fromLink };
})();
