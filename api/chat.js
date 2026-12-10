// api/chat.js — Vercel serverless function
// All prompts live here, on the server. The browser only says WHICH task to run and sends
// the founder's own text. The founder's profile is read from the database, not from the browser.
// Needs login. Each user has a monthly quota (table ai_usage, see usage.sql).

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const BRAND = process.env.BRAND_NAME || 'Kinitro';
const LIMIT_FREE = parseInt(process.env.LIMIT_FREE || '6', 10);
const LIMIT_FOUNDER = parseInt(process.env.LIMIT_FOUNDER || '150', 10);
const TRIAL_DAYS = 14;

const env = (...names) => { for (const n of names) if (process.env[n]) return process.env[n]; return ''; };
const SB_URL = () => env('KINITRO_SUPABASE_URL', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL').replace(/\/+$/, '');
const SB_ANON = () => env('KINITRO_SUPABASE_PUBLISHABLE', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
const SB_SERVICE = () => env('KINITRO_SUPABASE_SECRET', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY');

function svcHeaders() {
  const k = SB_SERVICE();
  const h = { apikey: k, 'content-type': 'application/json' };
  if (k.startsWith('eyJ')) h.authorization = 'Bearer ' + k;
  return h;
}

// Speed bump per IP (resets on cold start). The real limit is the per-user quota.
const hits = new Map();
function isLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 30;
}

async function getUser(token) {
  const keys = [
    process.env.KINITRO_SUPABASE_PUBLISHABLE, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, process.env.SUPABASE_ANON_KEY,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, process.env.SUPABASE_PUBLISHABLE_KEY, SB_SERVICE(),
  ].filter(Boolean);
  for (const k of [...new Set(keys)]) {
    try {
      const r = await fetch(SB_URL() + '/auth/v1/user', { headers: { apikey: k, authorization: 'Bearer ' + token } });
      if (r.ok) { const u = await r.json(); if (u && u.id) return u; }
      else console.error('auth check failed', r.status);
    } catch (e) { console.error('auth check error', e.message); }
  }
  return null;
}

async function getProgress(userId) {
  const r = await fetch(`${SB_URL()}/rest/v1/progress?user_id=eq.${encodeURIComponent(userId)}&select=data`, { headers: svcHeaders() });
  if (!r.ok) throw new Error('progress');
  const rows = await r.json();
  return (rows && rows[0] && rows[0].data) || {};
}

function inTrial(data) {
  if (!data.trial) return true; // brand-new account that has not saved yet
  const start = new Date(data.trial).getTime();
  return Number.isFinite(start) && Date.now() < start + TRIAL_DAYS * 864e5;
}

async function bump(userId, limit) {
  const r = await fetch(SB_URL() + '/rest/v1/rpc/bump_usage', {
    method: 'POST', headers: svcHeaders(),
    body: JSON.stringify({ p_user: userId, p_period: new Date().toISOString().slice(0, 7), p_limit: limit }),
  });
  if (!r.ok) throw new Error('usage');
  return r.json(); // new count, or -1 when over the limit
}

// ---------- prompts ----------
const TYPES = { online: 'software or online service', product: 'physical product', local: 'local shop or service', creator: 'content or creator business' };
const CURS = { EUR: '€', USD: '$', GBP: '£', CHF: 'CHF ', PLN: 'zł ', CZK: 'Kč ', RON: 'lei ', SEK: 'kr ', NOK: 'kr ', DKK: 'kr ', TRY: '₺', AED: 'AED ', CAD: 'CA$', AUD: 'A$' };
const cur = (P) => (CURS[P.cur] ? P.cur : 'EUR');
const sym = (P) => CURS[cur(P)];
const bud = (P) => String(P.b || '').replace(/€/g, sym(P));
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const num = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };

const LN = (P) => ` LANGUAGE: Reply in the same language the founder used to write their idea (${P.idea}). If their latest input is in a different language, use that one instead. Keep any JSON keys exactly as specified in English; only the values are in the founder's language.`;
const who = (P) => `Founder: ${P.n}, country: ${P.c}, budget: ${bud(P)}, currency: ${cur(P)} (use it for all amounts), market: ${P.m}, commitment: ${P.cm}, business type: ${TYPES[P.t] || 'not specified'}. Idea: ${P.idea}.`;
const SYS = (P) => `You are ${BRAND}, a brutally honest business advisor for first-time founders. ${who(P)} Be specific to ${P.c}'s economy, culture and legal system. Respect the budget. No bullet points, no markdown, short paragraphs, under 300 words. End with one specific action for this week.` + LN(P);
const JSYS = (P) => `You are ${BRAND}, a brutally honest advisor for first-time founders. Founder context: country ${P.c}, budget ${bud(P)} (currency ${cur(P)}), target market ${P.m}, commitment ${P.cm}. Business type: ${TYPES[P.t] || 'not specified'}. Idea: ${P.idea}. Return ONLY valid JSON, with no markdown and no text outside the JSON.` + LN(P);
const DSYS = (P) => `You are ${BRAND}, an honest advisor for first-time founders. ${who(P)} Write plain text only: no markdown symbols (no #, no **), simple headings on their own line, numbered lines where useful. Never invent statistics, prices or legal facts; say when you are unsure.` + LN(P);

const GUIDE = {
  idea: 'Help me sharpen this idea: restate it in one sentence, name the specific target customer and the problem, and point out the biggest assumption.',
  validate: 'Create a validation plan: who to talk to, where to find them, and 3 specific interview questions that do not pitch the solution.',
  bizmodel: 'Suggest the best revenue model, what to charge, and rough unit economics.',
  setup: 'Give the legal structure, registration steps, taxes and first-30-days checklist for my country. Flag what needs a professional.',
  customers: 'Define the ideal first customer, 5 specific places to find them, and the best channel for my budget.',
  pricing: 'Recommend a specific price range with rough margins and the biggest pricing mistake in this market.',
  launch_a: 'What is the minimum setup I need to take a first payment and deliver? Be specific to my business type.',
  launch_b: 'Give a day-by-day 7-day launch plan with real outreach and a draft first message.',
};
const PERS = {
  investor: 'You are a brutal venture investor. Would you put money into this? Destroy weak assumptions with market reality. Ruthless, specific, under 220 words, no bullet points. End with the one question the founder cannot answer.',
  competitor: 'You are an established competitor in this market. Explain how you would destroy this new entrant and why their advantages are not advantages. Confident, specific, under 220 words, no bullet points. End with what they would need to do to threaten you.',
  friend: "You are the founder's honest best friend. Are they actually being realistic? Funny, blunt, caring, under 220 words, no bullet points. End with one genuine piece of advice.",
};
const DELIV = {
  idea: 'Write a one-page summary of this business idea with these headings, each on its own line: The problem, Who has it, The solution, Why now, Biggest risks, What I will test first. Be concrete and honest, no hype. Where something is unclear, say what the founder still has to find out instead of inventing it.',
  validate: 'Write a script for a 15-minute conversation with a potential customer. Include: a 2-sentence opener that does not pitch, 8 questions about how they deal with the problem today (past behaviour, not hypotheticals), 2 questions about what they have already paid for or tried, a closing question asking who else I should speak to, and 3 mistakes to avoid. Never mention the solution.',
  setup: (P) => `List, in order, the registrations, documents and offices a first-time founder typically needs to legally start this kind of business in ${P.c}. For each: what it is, which type of office or authority handles it, and what to prepare. Do not state exact fees, deadlines or legal thresholds unless you are certain; where unsure, say "check on the official site" and name which official body. End by saying rules change and to confirm with an accountant.`,
  customers: 'Write 3 short first-contact messages (email or DM) to potential first customers for this idea, each under 80 words, each asking for a short conversation or a small commitment, none sounding like a mass blast. Add one line on where to find the first 20 people.',
};

// Appended to prompts that depend on current official facts. The model then searches the web.
const LIVE = (P) => ` LIVE SOURCES: Use web search to check current official facts for ${P.c} (registration steps, fees, VAT or tax thresholds and rates, deadlines, required documents). Prefer official government and tax-authority websites. State a figure only if a source you found supports it, and say which authority it comes from. If you cannot confirm something, write "could not confirm, check [the authority]". Never present a remembered figure as current. Give amounts in the currency the source uses.`;

// Each task returns { system, user, cost } or null when the input is invalid.
const TASKS = {
  guidance: (P, i) => { if (!GUIDE[i.step]) return null; const live = i.step === 'setup' || i.step === 'launch_a'; return { system: SYS(P) + (live ? LIVE(P) : ''), user: GUIDE[i.step], search: live }; },
  roast: (P, i) => PERS[i.persona]
    ? { system: PERS[i.persona] + ` Founder is in ${P.c} with budget ${bud(P)}.` + LN(P), user: `Idea: ${P.idea}\nBiggest assumption: ${str(i.assumption, 400) || 'not given'}` } : null,
  swot: (P, i) => ({
    system: JSYS(P),
    user: `Strengths the founder mentioned: ${str(i.s, 600) || 'none given'}. Worries: ${str(i.w, 600) || 'none given'}. Build a SWOT specific to this founder. Max 4 items per quadrant, each under 25 words. No generic filler: every item must tie to the country, budget, idea or what the founder said. Then 3 concrete actions, each tied to a weakness or threat. JSON shape: {"strengths":[],"weaknesses":[],"opportunities":[],"threats":[],"actions":[]}`,
  }),
  market: (P, i) => ({
    system: JSYS(P),
    user: `${str(i.x, 300) ? 'Focus: ' + str(i.x, 300) + '. ' : ''}Give a QUALITATIVE market overview. Do NOT give market size, growth rates, prices, percentages or any statistics. Only name a real company if you are very confident it exists and is relevant; otherwise describe the type of competitor. Max 4 items per list, each under 25 words. JSON shape: {"segments":[{"name":"","why":""}],"competitors":[{"who":"","note":""}],"saturation":{"level":"low|medium|high","why":""},"trends":[],"verify":["what to check yourself and where to look"]}`,
  }),
  sanity: (P, i) => {
    const p = num(i.p), v = num(i.v), x = num(i.x), s = num(i.s), b = num(i.b);
    if (!(p > 0)) return null;
    return {
      system: SYS(P),
      user: `The founder's own numbers: price ${sym(P)}${p} per sale, cost ${sym(P)}${v} per sale, fixed costs ${sym(P)}${x}/month, expects ${s} sales/month, budget ${sym(P)}${b}. Margin per sale is ${sym(P)}${(p - v).toFixed(2)}${p > v ? ', break-even about ' + Math.ceil(x / (p - v)) + ' sales/month' : ''}. Say honestly whether these assumptions look realistic for this idea in ${P.c}, and name the single weakest assumption. Do not invent market statistics or forecasts. Under 120 words.`,
    };
  },
  deliv: (P, i) => {
    const d = DELIV[i.key];
    const live = i.key === 'setup';
    return d ? { system: DSYS(P) + (live ? LIVE(P) : ''), user: typeof d === 'function' ? d(P) : d, search: live } : null;
  },
  notes: (P, i) => {
    const list = (Array.isArray(i.notes) ? i.notes : []).slice(0, 10)
      .map((n, k) => `${k + 1}) [${str(n && n.w, 60) || 'someone'}] ${str(n && n.t, 350)}`);
    if (list.length < 3) return null;
    return {
      system: DSYS(P) + " Analyse ONLY the founder's conversation notes. Quote their notes when you claim something. Say which problems appear in more than one conversation, what contradicts the idea, whether the idea looks supported, weak or still unclear, and what to ask in the next conversations. If the notes are thin, say so. Do not invent anything that is not in the notes. Under 250 words.",
      user: list.join('\n'),
    };
  },
  paperwork: (P, i) => {
    const q = str(i.q, 300);
    if (!q) return null;
    return {
      system: DSYS(P) + ` You answer practical questions about bureaucracy in ${P.c}: typical delays, slow steps, websites that fail, what to do when staff are unhelpful, how to prepare, workarounds (going early, online vs in person, using an accountant or intermediary). Separate "commonly reported" experience from "confirmed on an official source". Under 250 words.` + LIVE(P),
      user: q,
      search: true,
    };
  },
};

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.ANTHROPIC_KEY) return res.status(500).json({ error: 'Server is not configured' });
  if (!SB_URL() || !SB_ANON() || !SB_SERVICE()) return res.status(500).json({ error: 'Usage limits are not configured on the server' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (isLimited(ip)) return res.status(429).json({ error: 'Too many requests. Please try again later.' });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Please log in to use the AI.' });

  const body = req.body || {};
  const build = TASKS[body.task];
  if (!build) return res.status(400).json({ error: 'Bad request' });

  let account, data;
  try {
    account = await getUser(token);
    if (!account) return res.status(401).json({ error: 'Your session expired. Please log in again.' });
    data = await getProgress(account.id);
  } catch (e) {
    return res.status(500).json({ error: 'Could not check your account. Please try again.' });
  }
  const P = data.profile;
  if (!P || !P.idea || !P.c) return res.status(409).json({ error: 'Please finish setting up your profile first, then try again.' });

  const job = build(P, body.input || {});
  if (!job) return res.status(400).json({ error: 'Bad request' });

  let limit, used;
  try {
    limit = inTrial(data) ? LIMIT_FOUNDER : LIMIT_FREE;
    used = await bump(account.id, limit);
  } catch (e) {
    return res.status(500).json({ error: 'Could not check your usage. Please try again.' });
  }
  if (used === -1) {
    return res.status(429).json({ error: `You have used all ${limit} AI requests for this month. They reset at the start of next month.`, code: 'limit' });
  }

  try {
    const call = (withSearch) => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: withSearch ? 3000 : 2000,
        system: job.system,
        messages: [{ role: 'user', content: job.user }],
        ...(withSearch ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }] } : {}),
      }),
    });
    let upstream = job.search ? await call(true) : await call(false);
    let out = await upstream.json();
    let searchedOk = !!job.search;
    if (!upstream.ok && job.search) {
      // Web search may not be enabled for this Anthropic account. Fall back to a plain answer, flagged as not checked.
      console.error('web search call failed:', upstream.status, out && out.error && out.error.message);
      searchedOk = false;
      upstream = await call(false);
      out = await upstream.json();
    }
    if (!upstream.ok) return res.status(502).json({ error: (out && out.error && out.error.message) || 'Upstream error' });
    const blocks = out.content || [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('').trim();
    const seen = new Set();
    const sources = [];
    const add = (u, t) => { if (u && /^https?:\/\//.test(u) && !seen.has(u) && sources.length < 6) { seen.add(u); sources.push({ url: u, title: String(t || u).slice(0, 120) }); } };
    blocks.forEach((b) => { if (b.type === 'text') (b.citations || []).forEach((c) => add(c.url, c.title)); });
    const searched = blocks.some((b) => b.type === 'server_tool_use');
    if (!sources.length) blocks.forEach((b) => { if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) b.content.slice(0, 4).forEach((r) => add(r.url, r.title)); });
    return res.status(200).json({ text, used, limit, sources, searched: searchedOk && searched, canSearch: !!job.search });
  } catch (e) {
    return res.status(500).json({ error: 'Request failed' });
  }
};
