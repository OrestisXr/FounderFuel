// storage.js — login, logout and progress saving with Supabase.
// Needs, in this order, before it: supabase-js, then config.js (your project URL + publishable key).
//   <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js"></script>
//   <script src="config.js"></script>
//   <script src="storage.js"></script>

const IS_RECOVERY = /type=recovery/.test(location.hash + location.search); // opened from a password-reset email
const CFG = window.KINITRO || window.KINITRO_CONFIG || { url: '', key: '' };
let sb = null;
try { sb = supabase.createClient(CFG.url, CFG.key); } catch (e) { console.error('Supabase is not configured:', e); }
let SESSION = null;
let authMode = 'up';
let LASTREM = null; // set by the reminder job on the server; kept so saving never erases it
let FROM_SAVED = false;

// ---- product-usage events and error reports (first-party, only for logged-in users) ----
const TRK = { n: 0, err: 0 };
function track(name, props) {
  if (!sb || !SESSION || TRK.n > 300) return;
  TRK.n++;
  try { sb.from('events').insert({ user_id: SESSION.user.id, name, props: props || {} }).then(() => {}, () => {}); } catch (e) {}
}
window.addEventListener('error', (e) => { if (TRK.err++ < 5) track('error', { msg: String(e.message || '').slice(0, 200), src: String(e.filename || '').split('/').pop(), line: e.lineno }); });
window.addEventListener('unhandledrejection', (e) => { if (TRK.err++ < 5) track('error', { msg: String((e.reason && e.reason.message) || e.reason || '').slice(0, 200), kind: 'promise' }); });

const FF = {
  async load() {
    if (!sb || !SESSION) return null;
    const { data, error } = await sb.from('progress').select('data').eq('user_id', SESSION.user.id).maybeSingle();
    if (error) throw error;
    return data ? data.data : null;
  },
  async save(state) {
    if (!sb || !SESSION) return;
    const { error } = await sb.from('progress').upsert({
      user_id: SESSION.user.id,
      data: state,
      updated_at: new Date().toISOString(),
    });
    if (error) throw error;
  },
};

// A copy is also kept in this browser, so a failed sync never makes you retype your idea here.
const LS_KEY = () => 'kinitro_progress_' + (SESSION ? SESSION.user.id : '');
const saveLocal = (state) => { try { localStorage.setItem(LS_KEY(), JSON.stringify(state)); } catch (e) {} };
const loadLocal = () => { try { return JSON.parse(localStorage.getItem(LS_KEY())); } catch (e) { return null; } };

// ---- what gets saved ----
function snapshot() {
  const vx = S.validate.k.find((x) => x.id === 'st_vx');
  return {
    profile: { n: P.n, c: P.c, idea: P.idea, cm: P.cm, m: P.m, b: P.b, t: P.t || '', cur: P.cur || 'EUR' },
    done: [...DONE],
    fc: FC,
    vx: vx ? vx.t : null,
    trial: TRIAL,
    my: MY,
    notes: NOTES,
    del: DEL,
    conv: CONV,
    hist: HIST,
    remind: REMIND,
    lastReminder: LASTREM,
  };
}

function hydrate(s) {
  if (!s || !s.profile) return false;
  P = s.profile;
  setCur(P.cur || 'EUR');
  DONE.clear();
  (s.done || []).forEach((id) => DONE.add(id));
  FC = s.fc || null;
  MY = s.my || {};
  NOTES = s.notes || {};
  DEL = s.del || {};
  CONV = s.conv || [];
  REMIND = !!s.remind;
  LASTREM = s.lastReminder || null;
  HIST = Object.assign({ swot: [], market: [], roast: [] }, s.hist || {});
  histAll();
  TRIAL = s.trial || new Date().toISOString(); // accounts from before trials get their 2 weeks from now
  S.validate.k = S.validate.k.filter((x) => x.id !== 'st_vx');
  if (s.vx) {
    S.validate.k.splice(1, 0, T('st_vx', s.vx, 'From your roast. Get evidence for this before spending money.', 25));
  }
  return true;
}

function fillForm() {
  $('o-name').value = P.n;
  $('o-country').value = P.c;
  $('o-commit').value = P.cm;
  $('o-market').value = P.m;
  $('o-type').value = P.t || '';
  $('o-cur').value = P.cur || 'EUR';
  $('o-idea').value = P.idea;
  BV = P.b;
  document.querySelectorAll('.bo').forEach((o) =>
    o.classList.toggle('sel', o.dataset.v === P.b)
  );
}

// ---- saving: debounced after every change, immediate after profile changes ----
let saveTimer;
async function saveNow() {
  if (!SESSION || !P.n) return;
  clearTimeout(saveTimer);
  const state = snapshot();
  saveLocal(state);
  try { await FF.save(state); }
  catch (e) { console.error(e); toast('Could not save to your account: ' + (e.message || 'unknown error')); }
}
function scheduleSave() {
  if (!SESSION || !P.n) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 500);
}
const _refresh = refresh;
refresh = function () { _refresh(); scheduleSave(); };
const _startApp = startApp;
startApp = function () {
  if (!FROM_SAVED) REMIND = true; // new profiles start with reminders on; they can switch them off in Edit profile
  _startApp();
  if (!GUEST) { if (!TRIAL) TRIAL = new Date().toISOString(); guestUI(); saveNow(); if (!FROM_SAVED) track('onboarding_done', { country: P.c, type: P.t || '' }); }
};

// light-weight usage events
const _tog = tog;
tog = function (id) { const had = DONE.has(id); _tog(id); if (!had && DONE.has(id)) track('task_done', { id }); };
const _openStep = openStep;
openStep = function (i) { _openStep(i); track('step_open', { id: STEPS[i] && STEPS[i].id }); };
let LASTV = '';
const _go = go;
go = function (p) { _go(p); if (p !== LASTV) { LASTV = p; track('view', { p }); } };
const _claimFC = claimFC;
claimFC = function () { const had = !!FC; _claimFC.apply(this, arguments); if (!had && FC) track('first_customer'); };

// ---- screens: home -> auth -> onboarding -> app ----
function renderAuth() {
  const up = authMode === 'up';
  $('au-title').textContent = up ? 'Create your account' : 'Welcome back';
  $('au-sub').textContent = up ? 'So your progress, XP and badges are saved.' : 'Log in to continue your journey.';
  $('au-go').textContent = up ? 'Create account' : 'Log in';
  $('au-altq').textContent = up ? 'Already have an account?' : 'New here?';
  $('au-alt').textContent = up ? 'Log in' : 'Create an account';
  $('au-err').textContent = '';
  $('au-msg').textContent = '';
  $('au-forgot').style.display = up ? 'none' : 'block';
  $('au-consent').style.display = up ? 'block' : 'none';
}
function openAuth(mode) { authMode = mode; renderAuth(); show('auth'); }

show = function (x) {
  if (x === 'land') { preview(); return; }
  if (x === 'ob' && !SESSION) { authMode = 'up'; renderAuth(); x = 'auth'; }
  ['auth', 'ob', 'app', 'reset'].forEach((s) => {
    const el = document.getElementById('s-' + s);
    if (el) el.classList.toggle('on', s === x);
  });
};

document.body.insertAdjacentHTML('beforeend', `
<div id="s-auth" class="scr"><div class="ob">
  <button class="back" onclick="show('land')">← Back</button>
  <div class="h1" id="au-title"></div>
  <div class="sub" id="au-sub"></div>
  <div class="card">
    <div class="f"><label>Email</label><input id="au-email" type="email" autocomplete="email"></div>
    <div class="f"><label>Password</label><div style="position:relative"><input id="au-pass" type="password" autocomplete="current-password" placeholder="At least 8 characters" style="padding-right:64px"><a class="pw-t" onclick="togglePw('au-pass',this)" style="position:absolute;right:12px;top:50%;transform:translateY(-50%);cursor:pointer;font-size:14px;color:var(--cy);user-select:none">Show</a></div></div>
    <div style="text-align:right;margin:-4px 0 10px"><a id="au-forgot" style="color:var(--cy);cursor:pointer;font-size:13px;display:none" onclick="forgotPw()">Forgot password?</a></div>
    <div class="err" id="au-err"></div>
    <div class="mu" id="au-msg" style="color:var(--gr);margin-bottom:8px"></div>
    <button class="btn" id="au-go" onclick="authGo(authMode)"></button>
    <div class="mu" id="au-consent" style="font-size:12px;text-align:center;margin-top:10px">By creating an account you agree to the <a href="/terms.html" target="_blank" style="color:var(--cy)">Terms</a> and the <a href="/privacy.html" target="_blank" style="color:var(--cy)">Privacy Policy</a>.</div>
    <div class="mu" style="text-align:center;margin-top:14px"><span id="au-altq"></span> <a id="au-alt" style="color:var(--cy);cursor:pointer;font-weight:600" onclick="openAuth(authMode==='up'?'in':'up')"></a></div>
  </div>
</div></div>`);
document.body.insertAdjacentHTML('beforeend', `
<div id="s-reset" class="scr"><div class="ob">
  <div class="h1">Choose a new password</div>
  <div class="sub">At least 8 characters.</div>
  <div class="card">
    <div class="f"><label>New password</label><div style="position:relative"><input id="rs-pass" type="password" autocomplete="new-password" style="padding-right:64px"><a class="pw-t" onclick="togglePw('rs-pass',this)" style="position:absolute;right:12px;top:50%;transform:translateY(-50%);cursor:pointer;font-size:14px;color:var(--cy);user-select:none">Show</a></div></div>
    <div class="err" id="rs-err"></div>
    <button class="btn" onclick="saveNewPw()">Save new password</button>
  </div>
</div></div>`);
$('au-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') authGo(authMode); });
renderAuth();

async function authGo(mode) {
  const email = $('au-email').value.trim();
  const password = $('au-pass').value;
  const err = $('au-err');
  err.textContent = '';
  if (!sb) { err.textContent = 'Login is not configured yet (config.js is missing or wrong).'; return; }
  if (!email || password.length < 8) {
    err.textContent = 'Enter your email and a password of at least 8 characters.';
    return;
  }
  const { data, error } =
    mode === 'up'
      ? await sb.auth.signUp({ email, password })
      : await sb.auth.signInWithPassword({ email, password });
  if (error) {
    const m = (error.message || '').toLowerCase();
    err.textContent =
      m.includes('invalid login') ? 'Wrong email or password, or there is no account with this email. New here? Create an account.' :
      m.includes('already registered') ? 'An account with this email already exists. Log in instead.' :
      m.includes('email not confirmed') ? 'Please confirm your email first, then log in.' :
      error.message;
    return;
  }
  if (mode === 'up' && data.user && data.user.identities && data.user.identities.length === 0) {
    err.textContent = 'An account with this email already exists. Log in instead.'; return;
  }
  if (!data.session) { err.textContent = 'Check your email to confirm your account, then log in.'; return; }
  SESSION = data.session;
  $('au-pass').value = '';
  await afterAuth(mode);
  track(mode === 'up' ? 'signup' : 'login');
}

async function forgotPw() {
  const email = $('au-email').value.trim();
  $('au-err').textContent = ''; $('au-msg').textContent = '';
  if (!sb) { $('au-err').textContent = 'Login is not configured yet.'; return; }
  if (!email) { $('au-err').textContent = 'Enter your email above first.'; return; }
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + '/' });
  if (error) { $('au-err').textContent = error.message; return; }
  $('au-msg').textContent = 'If an account exists for this email, we sent a link to reset your password. Check your inbox and spam folder.';
}

async function saveNewPw() {
  const pw = $('rs-pass').value;
  $('rs-err').textContent = '';
  if (pw.length < 8) { $('rs-err').textContent = 'Use at least 8 characters.'; return; }
  const { error } = await sb.auth.updateUser({ password: pw });
  if (error) { $('rs-err').textContent = error.message; return; }
  $('rs-pass').value = '';
  try { history.replaceState(null, '', location.pathname); } catch (e) {}
  const { data } = await sb.auth.getSession();
  SESSION = data.session;
  toast('Password updated.');
  await afterAuth('in');
}

function exportData() {
  if (!SESSION) return;
  const blob = new Blob([JSON.stringify({ email: SESSION.user.email, exportedAt: new Date().toISOString(), ...snapshot() }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'my-data.json';
  a.click();
  track('data_export');
}

async function deleteAccount() {
  const err = $('del-err');
  err.textContent = '';
  if ($('del-in').value.trim() !== 'DELETE') { err.textContent = 'Type DELETE in capital letters to confirm.'; return; }
  $('del-btn').disabled = true;
  try {
    const { data } = await sb.auth.getSession();
    const r = await fetch('/api/delete-account', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + data.session.access_token },
      body: JSON.stringify({ confirm: 'DELETE' }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Could not delete the account.');
    try { localStorage.removeItem(LS_KEY()); } catch (e) {}
    try { await sb.auth.signOut(); } catch (e) {}
    $('del-in').value = '';
    await doLogout();
    toast('Your account and data were deleted.');
  } catch (e) {
    err.textContent = e.message;
  }
  $('del-btn').disabled = false;
}

async function afterAuth(mode) {
  let saved = null, loadErr = '';
  try { saved = await FF.load(); } catch (e) { console.error(e); loadErr = e.message || 'unknown error'; }
  if (!saved) saved = loadLocal();
  if (hydrate(saved)) {
    SEEN = new Set(PH.map((_, i) => i).filter(phDone)); // no badge toasts for old progress
    fillForm();
    FROM_SAVED = true;
    startApp();
    FROM_SAVED = false;
    go('home'); // returning users land on Home, never on the idea form
  } else {
    if (!loadErr) toast(mode === 'up' ? 'Account created. Now tell us about your idea.' : 'Logged in. This account has no saved idea yet, so tell us about it once.');
    $('ob-err').textContent = loadErr ? 'We could not load your saved progress (' + loadErr + ').' : '';
    show('ob');
  }
}

async function doLogout() {
  if (sb) await sb.auth.signOut();
  SESSION = null; P = {}; FC = null; TRIAL = null; setCur('EUR'); REMIND = false; LASTREM = null; MY = {}; NOTES = {}; DEL = {}; CONV = []; HIST = { swot: [], market: [], roast: [] }; histAll(); DONE.clear(); SEEN = new Set(); BV = '';
  S.validate.k = S.validate.k.filter((x) => x.id !== 'st_vx');
  ['o-name', 'o-idea'].forEach((id) => { $(id).value = ''; });
  $('o-country').value = '';
  document.querySelectorAll('.bo').forEach((o) => o.classList.remove('sel'));
  show('land');
}
$('lo-out').onclick = doLogout;
$('tb-logout').onclick = doLogout;

// returning users skip the landing page
(async () => {
  if (!sb) return;
  const { data } = await sb.auth.getSession();
  SESSION = data.session;
  if (IS_RECOVERY) {
    if (SESSION) show('reset');
    else { openAuth('in'); $('au-err').textContent = 'This reset link expired. Enter your email and request a new one.'; }
    return;
  }
  if (SESSION) await afterAuth();
})();
if (sb) sb.auth.onAuthStateChange((ev, sess) => { if (ev === 'PASSWORD_RECOVERY') { SESSION = sess; show('reset'); } });

function togglePw(id, a) {
  const i = document.getElementById(id), show = i.type === 'password';
  i.type = show ? 'text' : 'password';
  a.textContent = show ? 'Hide' : 'Show';
}
