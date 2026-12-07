import type { ToolDef } from './registry';
import { getKey, loadSettings } from '../config';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

async function http(url: string, init: RequestInit = {}, timeoutMs = 12000): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: ctl.signal, headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9,bn;q=0.8', ...(init.headers ?? {}) } }); }
  finally { clearTimeout(t); }
}

export function decodeEntities(s: string) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

export function htmlToText(html: string) {
  const title = decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '');
  let body = html.replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ');
  body = decodeEntities(body).replace(/[ \t\r]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  return { title, text: body };
}

export function parseDuckDuckGo(html: string) {
  const out: { title: string; url: string; snippet: string }[] = [];
  const links = [...html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
  links.forEach((m, i) => {
    if (out.length >= 10) return;
    let url = decodeEntities(m[1]);
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (url.startsWith('//')) url = 'https:' + url;
    if (/duckduckgo\.com\/y\.js/.test(url)) return; // ads
    const seg = html.slice(m.index! + m[0].length, links[i + 1]?.index ?? html.length);
    const sn = seg.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/);
    const strip = (x: string) => decodeEntities(x.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    out.push({ url, title: strip(m[2]), snippet: strip(sn?.[1] ?? '') });
  });
  return out;
}

/** DuckDuckGo Lite results page. */
export function parseDuckDuckGoLite(html: string) {
  const out: { title: string; url: string; snippet: string }[] = [];
  const links = [...html.matchAll(/<a[^>]+href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/g)];
  const strip = (x: string) => decodeEntities(x.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  links.forEach((m, i) => {
    let url = decodeEntities(m[1]);
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (url.startsWith('//')) url = 'https:' + url;
    if (/duckduckgo\.com\/y\.js|bing\.com\/aclick/.test(url)) return;
    const seg = html.slice(m.index! + m[0].length, links[i + 1]?.index ?? html.length);
    const sn = seg.match(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/);
    out.push({ url, title: strip(m[2]), snippet: strip(sn?.[1] ?? '') });
  });
  return out.slice(0, 10);
}

/** Bing results page (fallback). Decodes bing.com/ck/a redirect links. */
export function parseBing(html: string) {
  const out: { title: string; url: string; snippet: string }[] = [];
  const strip = (x: string) => decodeEntities(x.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  for (const block of html.split(/<li class="b_algo"/).slice(1)) {
    const a = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    let url = decodeEntities(a[1]);
    const u = url.match(/[?&]u=a1([^&]+)/);
    if (u) { try { url = Buffer.from(u[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch { /* keep */ } }
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    if (/^https?:\/\//.test(url)) out.push({ url, title: strip(a[2]), snippet: strip(p?.[1] ?? '').replace(/^Web\s*/, '') });
    if (out.length >= 10) break;
  }
  return out;
}

const CRYPTO: Record<string, string> = { btc: 'bitcoin', bitcoin: 'bitcoin', eth: 'ethereum', ethereum: 'ethereum', sol: 'solana', solana: 'solana', bnb: 'binancecoin', xrp: 'ripple', ada: 'cardano', doge: 'dogecoin', dogecoin: 'dogecoin', ton: 'the-open-network', usdt: 'tether', trx: 'tron', dot: 'polkadot', matic: 'matic-network', ltc: 'litecoin', avax: 'avalanche-2', link: 'chainlink' };
const FIAT = /^(usd|eur|gbp|bdt|inr|jpy|cny|aud|cad|sgd|aed|sar|myr|chf|krw|pkr|npr|lkr|thb|idr|try|rub|brl|zar|nzd|hkd|sek|nok)$/i;

export const webTools: ToolDef[] = [
  {
    name: 'web_search', domain: 'web', description: 'Search the live web. Returns titles, snippets and source URLs (cited in the HUD). Use for any current or factual question you are not sure about.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 10, default: 6 } }, required: ['query'] },
    tier: 1, describe: (a: any) => `Web search "${a.query}"`,
    examples: ['Search the web for the latest Ollama release', 'Who won the match yesterday?', 'ajker khobor ki?'],
    run: async (a: any, ctx) => {
      let results: { title: string; url: string; snippet: string }[] = [];
      const brave = getKey('BRAVE_API_KEY');
      if (brave) {
        const r = await http(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(a.query)}&count=${a.count}`, { headers: { 'X-Subscription-Token': brave, Accept: 'application/json' } });
        if (r.ok) results = ((await r.json()) as any).web?.results?.map((x: any) => ({ title: x.title, url: x.url, snippet: (x.description ?? '').replace(/<[^>]+>/g, '') })) ?? [];
      }
      // Keyless fallback chain — each engine is tried until one returns results.
      const engines: [string, () => Promise<typeof results>][] = [
        ['duckduckgo', async () => parseDuckDuckGo(await (await http('https://html.duckduckgo.com/html/', { method: 'POST', body: new URLSearchParams({ q: a.query, kl: 'wt-wt' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).text())],
        ['duckduckgo-lite', async () => parseDuckDuckGoLite(await (await http(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(a.query)}`)).text())],
        ['bing', async () => parseBing(await (await http(`https://www.bing.com/search?q=${encodeURIComponent(a.query)}&setlang=en`, { headers: { Accept: 'text/html' } })).text())],
      ];
      for (const [, run] of engines) {
        if (results.length) break;
        try { results = await run(); } catch { /* try next engine */ }
      }
      results = results.slice(0, a.count);
      if (!results.length) return { ok: false, summary: 'The search returned no results (network blocked or rate-limited).' };
      const citations = results.map((r) => ({ title: r.title, url: r.url }));
      ctx.cite(citations);
      return { ok: true, citations, data: results, summary: results.map((r, i) => `[${i + 1}] ${r.title} — ${r.snippet} (${r.url})`).join('\n') };
    },
  },
  {
    name: 'read_webpage', domain: 'web', description: 'Fetch a web page and return its readable text (optionally summarised). Cite the URL.',
    parameters: { type: 'object', properties: { url: { type: 'string' }, summarize: { type: 'boolean', default: true }, focus: { type: 'string', description: 'What to look for on the page' } }, required: ['url'] },
    tier: 1, describe: (a: any) => `Read ${a.url}`,
    examples: ['Summarize https://ollama.com/blog', 'Read this article and give me the key points'],
    run: async (a: any, ctx) => {
      const url = /^https?:\/\//.test(a.url) ? a.url : 'https://' + a.url;
      const r = await http(url, {}, 20000);
      if (!r.ok) return { ok: false, summary: `HTTP ${r.status} fetching ${url}` };
      const ct = r.headers.get('content-type') ?? '';
      const raw = await r.text();
      const { title, text } = /html/.test(ct) ? htmlToText(raw) : { title: url, text: raw };
      ctx.cite([{ title: title || url, url }]);
      const clipped = text.slice(0, 12000);
      if (a.summarize && ctx.llm && clipped.length > 1500) {
        try {
          const s = await ctx.llm(`Summarise this web page in 5-8 concise bullet points${a.focus ? `, focusing on: ${a.focus}` : ''}. Page title: ${title}\n\n${clipped}`);
          return { ok: true, citations: [{ title, url }], summary: `${title} (${url}):\n${s}` };
        } catch { /* fall through to raw text */ }
      }
      return { ok: true, citations: [{ title, url }], summary: `${title} (${url}):\n${clipped.slice(0, 5000)}` };
    },
  },
  {
    name: 'weather', domain: 'web', description: 'Real-time weather and 3-day forecast for a city (Open-Meteo, no API key).',
    parameters: { type: 'object', properties: { location: { type: 'string' } } },
    tier: 1, describe: (a: any) => `Weather for ${a.location ?? 'home'}`,
    examples: ["What's the weather in Dhaka?", 'Will it rain tomorrow?', 'ajke weather kemon?', 'আজকের আবহাওয়া কেমন?'],
    run: async (a: any, ctx) => {
      const loc = a.location || loadSettings().location || 'Dhaka';
      const g: any = await (await http(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(loc)}&count=1&language=en`)).json();
      const p = g.results?.[0];
      if (!p) return { ok: false, summary: `I couldn't find a place called ${loc}.` };
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,precipitation&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&forecast_days=3&timezone=auto`;
      const w: any = await (await http(url)).json();
      const codes: Record<number, string> = { 0: 'clear', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'fog', 51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 80: 'rain showers', 81: 'rain showers', 82: 'violent showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'severe thunderstorm' };
      const c = w.current;
      const days = (w.daily?.time ?? []).map((d: string, i: number) => `${d}: ${codes[w.daily.weather_code[i]] ?? '?'}, ${w.daily.temperature_2m_min[i]}–${w.daily.temperature_2m_max[i]}°C, rain ${w.daily.precipitation_probability_max[i]}%`).join('; ');
      ctx.cite([{ title: 'Open-Meteo forecast', url: `https://open-meteo.com/en/docs#latitude=${p.latitude}&longitude=${p.longitude}` }]);
      return { ok: true, data: w, summary: `${p.name}, ${p.country}: now ${c.temperature_2m}°C (feels ${c.apparent_temperature}°C), ${codes[c.weather_code] ?? 'n/a'}, humidity ${c.relative_humidity_2m}%, wind ${c.wind_speed_10m} km/h. Forecast — ${days}.` };
    },
  },
  {
    name: 'market_rates', domain: 'web', description: 'Live crypto prices (CoinGecko), currency exchange rates, and stock quotes (Stooq). symbols e.g. ["btc","eth"], ["usd:bdt"], ["aapl","msft"].',
    parameters: { type: 'object', properties: { symbols: { type: 'array', items: { type: 'string' }, minItems: 1 }, vs: { type: 'string', default: 'usd' } }, required: ['symbols'] },
    tier: 1, describe: (a: any) => `Market rates for ${a.symbols.join(', ')}`,
    examples: ["What's the Bitcoin price?", 'USD to BDT rate', 'Apple stock price', 'dollar er rate koto?'],
    run: async (a: any, ctx) => {
      const out: string[] = [];
      const cites: { title: string; url: string }[] = [];
      const vs = String(a.vs).toLowerCase();
      for (const raw of a.symbols as string[]) {
        const s = raw.toLowerCase().trim().replace(/\s+to\s+/, ':').replace('/', ':');
        try {
          if (s.includes(':') || FIAT.test(s)) {
            const [base, quote] = s.includes(':') ? s.split(':') : [s, s === 'usd' ? 'bdt' : 'usd'];
            const j: any = await (await http(`https://open.er-api.com/v6/latest/${base.toUpperCase()}`)).json();
            const rate = j.rates?.[quote.toUpperCase()];
            out.push(rate ? `1 ${base.toUpperCase()} = ${rate} ${quote.toUpperCase()} (updated ${j.time_last_update_utc?.slice(0, 16)})` : `No rate for ${base}/${quote}`);
            cites.push({ title: 'ExchangeRate-API', url: 'https://www.exchangerate-api.com' });
          } else if (CRYPTO[s] || s.length > 5) {
            let id = CRYPTO[s];
            if (!id) { const sr: any = await (await http(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(s)}`)).json(); id = sr.coins?.[0]?.id; }
            if (!id) { out.push(`Unknown symbol ${raw}`); continue; }
            const j: any = await (await http(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=${vs}&include_24hr_change=true`)).json();
            const v = j[id];
            out.push(v ? `${id}: ${v[vs]?.toLocaleString()} ${vs.toUpperCase()} (${(v[vs + '_24h_change'] ?? 0).toFixed(2)}% 24h)` : `No price for ${raw}`);
            cites.push({ title: `CoinGecko — ${id}`, url: `https://www.coingecko.com/en/coins/${id}` });
          } else {
            const sym = s.includes('.') ? s : s + '.us';
            const csv = await (await http(`https://stooq.com/q/l/?s=${sym}&f=sd2t2ohlcv&h&e=csv`)).text();
            const row = csv.trim().split('\n')[1]?.split(',');
            out.push(row && row[6] !== 'N/D' ? `${row[0].toUpperCase()}: close ${row[6]} (open ${row[3]}, high ${row[4]}, low ${row[5]}) on ${row[1]} ${row[2]}` : `No quote for ${raw}`);
            cites.push({ title: `Stooq — ${sym}`, url: `https://stooq.com/q/?s=${sym}` });
          }
        } catch (e: any) { out.push(`${raw}: lookup failed (${e.message})`); }
      }
      ctx.cite(cites);
      return { ok: true, citations: cites, summary: out.join('. ') };
    },
  },
];
