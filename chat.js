// api/chat.js — Vercel serverless function
// The API key lives only here, as an environment variable. Users never see it.

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';

// Very basic rate limit: 20 requests per hour per IP.
// It resets on cold starts and is per-instance, so treat it as a speed bump,
// not real protection. Real protection comes with login + usage quotas.
const hits = new Map();
const LIMIT = 20;
const WINDOW_MS = 60 * 60 * 1000;

function isLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > LIMIT;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!process.env.ANTHROPIC_KEY) {
    return res.status(500).json({ error: 'Server is not configured' });
  }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (isLimited(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }

  const { system, user } = req.body || {};
  if (typeof system !== 'string' || typeof user !== 'string' || !user.trim()) {
    return res.status(400).json({ error: 'Bad request' });
  }
  if (system.length > 4000 || user.length > 4000) {
    return res.status(400).json({ error: 'Input too long' });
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
        max_tokens: 1000,
        system,
        messages: [{ role: 'user', content: user }],
      }),
    });

    const data = await upstream.json();
    if (!upstream.ok) {
      return res.status(502).json({ error: (data && data.error && data.error.message) || 'Upstream error' });
    }

    const text = (data.content || []).map((b) => b.text || '').join('\n').trim();
    return res.status(200).json({ text });
  } catch (e) {
    return res.status(500).json({ error: 'Request failed' });
  }
};
