// api/delete-account.js — lets a logged-in user delete their own account and data.
// Uses the Supabase secret key, which lives only in Vercel environment variables.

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

async function getUser(token) {
  const keys = [
    process.env.KINITRO_SUPABASE_PUBLISHABLE, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, process.env.SUPABASE_ANON_KEY,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, process.env.SUPABASE_PUBLISHABLE_KEY, SB_SERVICE(),
  ].filter(Boolean);
  for (const k of [...new Set(keys)]) {
    try {
      const r = await fetch(SB_URL() + '/auth/v1/user', { headers: { apikey: k, authorization: 'Bearer ' + token } });
      if (r.ok) { const u = await r.json(); if (u && u.id) return u; }
    } catch (e) { /* try the next key */ }
  }
  return null;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!SB_URL() || !SB_SERVICE()) return res.status(500).json({ error: 'Server is not configured' });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Please log in again.' });
  if (!req.body || req.body.confirm !== 'DELETE') return res.status(400).json({ error: 'Confirmation missing' });

  try {
    const user = await getUser(token);
    if (!user) return res.status(401).json({ error: 'Your session expired. Please log in again.' });
    const id = encodeURIComponent(user.id);

    // data first, then the login itself
    await fetch(`${SB_URL()}/rest/v1/progress?user_id=eq.${id}`, { method: 'DELETE', headers: svcHeaders() });
    await fetch(`${SB_URL()}/rest/v1/ai_usage?user_id=eq.${id}`, { method: 'DELETE', headers: svcHeaders() });
    const del = await fetch(`${SB_URL()}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: svcHeaders() });
    if (!del.ok) return res.status(502).json({ error: 'Could not delete the account. Please try again or contact us.' });
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: 'Request failed' });
  }
};
