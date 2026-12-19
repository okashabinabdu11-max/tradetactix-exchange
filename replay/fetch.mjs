// Fetches candle history for the strategy replay. Writes replay/data/*.json.
import { writeFileSync, mkdirSync } from 'node:fs';
mkdirSync('replay/data', { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = { 'User-Agent': 'tradetactix-replay' };
const iso = (s) => new Date(s * 1000).toISOString();

async function coinbase(gran, days) {
  const out = new Map();
  const end = Math.floor(Date.now() / 1000);
  for (let e = end; e > end - days * 86400; e -= gran * 300) {
    const s = e - gran * 300;
    const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${gran}&start=${iso(s)}&end=${iso(e)}`;
    for (let a = 0; a < 4; a++) {
      const r = await fetch(url, { headers: UA });
      if (r.ok) { for (const [t, l, h, o, c] of await r.json()) out.set(t, { t: iso(t), o, h, l, c }); break; }
      await sleep(1500);
    }
    await sleep(350);
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
}
async function site(interval) {
  const r = await fetch(`https://tradetactix-exchange.vercel.app/api/chart-data?symbol=XAU/USD&interval=${interval}`, { headers: UA });
  const b = await r.json();
  if (!Array.isArray(b.candles)) throw new Error(`gold ${interval}: ${JSON.stringify(b).slice(0, 200)}`);
  return b.candles;
}
const save = (n, d) => { writeFileSync(`replay/data/${n}.json`, JSON.stringify(d)); console.log(n, d.length, d[0]?.t, d.at(-1)?.t); };
save('btc_5min', await coinbase(300, 24));
save('btc_1h', await coinbase(3600, 60));
for (const tf of ['5min', '1h', '4h']) { try { save(`xau_${tf}`, await site(tf)); } catch (e) { console.error(String(e)); } await sleep(1000); }
