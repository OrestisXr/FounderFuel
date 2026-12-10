// api/cron-reminders.js — runs once a day (see vercel.json) and emails people who turned reminders on
// and have been away for a few days. It does nothing until these variables exist in Vercel:
//   CRON_SECRET     any long random text (Vercel sends it with the scheduled call)
//   RESEND_API_KEY  from resend.com
//   REMINDER_FROM   a sender on a domain you verified in Resend, e.g. "Kinitro <hello@yourdomain.com>"
//   SITE_URL        your site address, e.g. https://yourdomain.com

const AWAY_DAYS = 5;
const REPEAT_DAYS = 14;
const MAX_PER_RUN = 50;

const env = (...names) => { for (const n of names) if (process.env[n]) return process.env[n]; return ''; };
const SB_URL = () => env('KINITRO_SUPABASE_URL', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL').replace(/\/+$/, '');
const SB_SERVICE = () => env('KINITRO_SUPABASE_SECRET', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY');
function svcHeaders() {
  const k = SB_SERVICE();
  const h = { apikey: k, 'content-type': 'application/json' };
  if (k.startsWith('eyJ')) h.authorization = 'Bearer ' + k;
  return h;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

module.exports = async function handler(req, res) {
  if (!process.env.CRON_SECRET) return res.status(500).json({ error: 'CRON_SECRET is not set' });
  if (req.headers.authorization !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  if (!process.env.RESEND_API_KEY || !process.env.REMINDER_FROM || !SB_URL() || !SB_SERVICE()) {
    return res.status(200).json({ skipped: 'email is not configured yet' });
  }
  const site = (process.env.SITE_URL || '').replace(/\/+$/, '');
  const cutoff = new Date(Date.now() - AWAY_DAYS * 864e5).toISOString();
  let sent = 0;
  try {
    const r = await fetch(`${SB_URL()}/rest/v1/progress?select=user_id,data,updated_at&updated_at=lt.${encodeURIComponent(cutoff)}&data->>remind=eq.true&limit=200`, { headers: svcHeaders() });
    if (!r.ok) throw new Error('read');
    const rows = await r.json();
    for (const row of rows) {
      if (sent >= MAX_PER_RUN) break;
      const d = row.data || {};
      if (d.fc || !d.profile) continue; // already has a first customer, or no profile
      if (d.lastReminder && Date.now() - new Date(d.lastReminder).getTime() < REPEAT_DAYS * 864e5) continue;
      const u = await fetch(`${SB_URL()}/auth/v1/admin/users/${encodeURIComponent(row.user_id)}`, { headers: svcHeaders() });
      if (!u.ok) continue;
      const email = (await u.json()).email;
      if (!email) continue;
      const days = Math.max(AWAY_DAYS, Math.floor((Date.now() - new Date(row.updated_at).getTime()) / 864e5));
      const name = esc(d.profile.n || 'there');
      const mail = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({
          from: process.env.REMINDER_FROM,
          to: email,
          subject: 'Your next step is waiting',
          html: `<p>Hi ${name},</p><p>It has been ${days} days since you last worked on your idea. One small step today keeps it moving.</p>${site ? `<p><a href="${esc(site)}">Pick up where you left off</a></p>` : ''}<p style="color:#667;font-size:12px">You get this because you turned on reminders. You can turn them off any time in Edit profile.</p>`,
        }),
      });
      if (!mail.ok) { console.error('reminder email failed', mail.status); continue; }
      // remember we sent it (only if nothing changed in the meantime)
      await fetch(`${SB_URL()}/rest/v1/progress?user_id=eq.${encodeURIComponent(row.user_id)}&updated_at=eq.${encodeURIComponent(row.updated_at)}`, {
        method: 'PATCH', headers: svcHeaders(), body: JSON.stringify({ data: { ...d, lastReminder: new Date().toISOString() } }),
      });
      sent++;
    }
    return res.status(200).json({ sent });
  } catch (e) {
    console.error('reminders failed', e.message);
    return res.status(500).json({ error: 'failed' });
  }
};
