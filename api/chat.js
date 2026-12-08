// api/chat.js — Vercel serverless function
// Needs login: every request must carry the user's Supabase access token.
// Each user has a monthly quota, counted in Supabase (table ai_usage, see usage.sql).
// The Anthropic key and the Supabase secret key live only in Vercel environment variables.

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const LIMIT_FREE = parseInt(process.env.LIMIT_FREE || '6', 10);
const LIMIT_FOUNDER = parseInt(process.env.LIMIT_FOUNDER || '150', 10);
const TRIAL_DAYS = 14;

const env = (...names) => { for (const n of names) if (process.env[n]) return process.env[n]; return ''; };
// KINITRO_* variables win, so the Supabase project used by the site is always the one checked.
const SB_URL = () => env('KINITRO_SUPABASE_URL', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL').replace(/\/+$/, '');
const SB_ANON = () => env('KINITRO_SUPABASE_PUBLISHABLE', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
const SB_SERVICE = () => env('KINITRO_SUPABASE_SECRET', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY');

function svcHeaders() {
  const k = SB_SERVICE();
  const h = { apikey: k, 'content-type': 'application/json' };
  if (k.startsWith('eyJ')) h.authorization = 'Bearer ' + k; // legacy JWT-style keys only
  return h;
}

// Speed bump per IP (resets on cold start). The real limit is the per-user quota below.
const hits = new Map();
const IP_LIMIT = 30;
const WINDOW_MS = 60 * 60 * 1000;
function isLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > IP_LIMIT;
}

async function getUser(token) {
  // Try every key the project has, so a legacy/new key mismatch cannot lock everyone out.
  const keys = [
    process.env.KINITRO_SUPABASE_PUBLISHABLE, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, process.env.SUPABASE_ANON_KEY,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, process.env.SUPABASE_PUBLISHABLE_KEY, SB_SERVICE(),
  ].filter(Boolean);
  for (const k of [...new Set(keys)]) {
    try {
      const r = await fetch(SB_URL() + '/auth/v1/user', { headers: { apikey: k, authorization: 'Bearer ' + token } });
      if (r.ok) { const u = await r.json(); if (u && u.id) return u; }
      else console.error('auth check failed', r.status, String(k).slice(0, 12));
    } catch (e) { console.error('auth check error', e.message); }
  }
  return null;
}

async function inTrial(userId) {
  const r = await fetch(`${SB_URL()}/rest/v1/progress?user_id=eq.${encodeURIComponent(userId)}&select=data`, {
    headers: svcHeaders(),
  });
  if (!r.ok) return false;
  const rows = await r.json();
  const trial = rows && rows[0] && rows[0].data && rows[0].data.trial;
  if (!trial) return true; // brand-new account that has not saved a profile yet
  const start = new Date(trial).getTime();
  return Number.isFinite(start) && Date.now() < start + TRIAL_DAYS * 864e5;
}

async function bump(userId, limit) {
  const period = new Date().toISOString().slice(0, 7);
  const r = await fetch(SB_URL() + '/rest/v1/rpc/bump_usage', {
    method: 'POST',
    headers: svcHeaders(),
    body: JSON.stringify({ p_user: userId, p_period: period, p_limit: limit }),
  });
  if (!r.ok) throw new Error('usage');
  return r.json(); // new count, or -1 when over the limit
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.ANTHROPIC_KEY) return res.status(500).json({ error: 'Server is not configured' });
  if (!SB_URL() || !SB_ANON() || !SB_SERVICE()) {
    return res.status(500).json({ error: 'Usage limits are not configured on the server' });
  }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (isLimited(ip)) return res.status(429).json({ error: 'Too many requests. Please try again later.' });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Please log in to use the AI.' });

  const { system, user } = req.body || {};
  if (typeof system !== 'string' || typeof user !== 'string' || !user.trim()) {
    return res.status(400).json({ error: 'Bad request' });
  }
  if (system.length > 4000 || user.length > 4000) return res.status(400).json({ error: 'Input too long' });

  let account, limit, used;
  try {
    account = await getUser(token);
    if (!account) return res.status(401).json({ error: 'Your session expired. Please log in again.' });
    limit = (await inTrial(account.id)) ? LIMIT_FOUNDER : LIMIT_FREE;
    used = await bump(account.id, limit);
  } catch (e) {
    return res.status(500).json({ error: 'Could not check your usage. Please try again.' });
  }
  if (used === -1) {
    return res.status(429).json({
      error: `You have used all ${limit} AI requests for this month. They reset at the start of next month.`,
      code: 'limit',
    });
  }

  try {
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2000,
        system,
        messages: [{ role: 'user', content: user }],
      }),
    });
    const data = await upstream.json();
    if (!upstream.ok) {
      return res.status(502).json({ error: (data && data.error && data.error.message) || 'Upstream error' });
    }
    const text = (data.content || []).map((b) => b.text || '').join('\n').trim();
    return res.status(200).json({ text, used, limit });
  } catch (e) {
    return res.status(500).json({ error: 'Request failed' });
  }
};
