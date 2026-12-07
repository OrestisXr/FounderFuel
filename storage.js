// storage.js — login + progress saving with Supabase.
// Load it AFTER the app's own <script>, and after supabase-js:
//   <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js"></script>
//   <script src="storage.js"></script>

const SUPABASE_URL = 'https://vootapinuhxkagmjmyzi.supabase.co.';
const SUPABASE_ANON_KEY = 'sb_publishable_ZHMzKKE5J_fj0shd05UWjw_YbAoS9Dl'; // public by design; Row Level Security protects the data

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
let SESSION = null;

const FF = {
  async load() {
    if (!SESSION) return null;
    const { data, error } = await sb.from('progress').select('data').eq('user_id', SESSION.user.id).maybeSingle();
    if (error) throw error;
    return data ? data.data : null;
  },
  async save(state) {
    if (!SESSION) return;
    const { error } = await sb.from('progress').upsert({
      user_id: SESSION.user.id,
      data: state,
      updated_at: new Date().toISOString(),
    });
    if (error) throw error;
  },
};

// ---- what gets saved ----
function snapshot() {
  const vx = S.validate.k.find((x) => x.id === 'st_vx');
  return {
    profile: { n: P.n, c: P.c, idea: P.idea, cm: P.cm, m: P.m, b: P.b },
    done: [...DONE],
    fc: FC,
    vx: vx ? vx.t : null,
  };
}

function hydrate(s) {
  if (!s || !s.profile) return false;
  P = s.profile;
  DONE.clear();
  (s.done || []).forEach((id) => DONE.add(id));
  FC = s.fc || null;
  S.validate.k = S.validate.k.filter((x) => x.id !== 'st_vx');
  if (s.vx) {
    S.validate.k.splice(1, 0, T('st_vx', s.vx, 'Detected by the roast. Get evidence for this before spending money.', 25));
  }
  return true;
}

function fillForm() {
  $('o-name').value = P.n;
  $('o-country').value = P.c;
  $('o-commit').value = P.cm;
  $('o-market').value = P.m;
  $('o-idea').value = P.idea;
  BV = P.b;
  document.querySelectorAll('.bo').forEach((o) =>
    o.classList.toggle('sel', o.textContent.replace(/\s/g, '') === P.b)
  );
}

// ---- save automatically after every change (debounced) ----
let saveTimer;
function scheduleSave() {
  if (!SESSION || !P.n) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => FF.save(snapshot()).catch(console.error), 800);
}
const _refresh = refresh;
refresh = function () {
  _refresh();
  scheduleSave();
};

// ---- screens: landing -> auth -> onboarding -> app ----
show = function (x) {
  if (x === 'land') { preview(); return; }
  if (x === 'ob' && !SESSION) x = 'auth';
  ['auth', 'ob', 'app'].forEach((s) => {
    const el = document.getElementById('s-' + s);
    if (el) el.classList.toggle('on', s === x);
  });
};

document.body.insertAdjacentHTML('beforeend', `
<div id="s-auth" class="scr"><div class="ob">
  <button class="back" onclick="show('land')">← Back</button>
  <div class="h1">Create your account</div>
  <div class="sub">So your progress, XP and badges are saved.</div>
  <div class="card">
    <div class="f"><label>Email</label><input id="au-email" type="email" autocomplete="email"></div>
    <div class="f"><label>Password</label><input id="au-pass" type="password" autocomplete="current-password" placeholder="At least 8 characters"></div>
    <div class="err" id="au-err"></div>
    <button class="btn" onclick="authGo('up')">Create account</button>
    <button class="btn g" style="margin-top:8px" onclick="authGo('in')">I already have an account</button>
  </div>
</div></div>`);

async function authGo(mode) {
  const email = $('au-email').value.trim();
  const password = $('au-pass').value;
  const err = $('au-err');
  err.textContent = '';
  if (!email || password.length < 8) {
    err.textContent = 'Enter your email and a password of at least 8 characters.';
    return;
  }
  const { data, error } =
    mode === 'up'
      ? await sb.auth.signUp({ email, password })
      : await sb.auth.signInWithPassword({ email, password });
  if (error) { err.textContent = error.message; return; }
  if (!data.session) { err.textContent = 'Check your email to confirm your account, then log in.'; return; }
  SESSION = data.session;
  await afterAuth();
}

async function afterAuth() {
  let saved = null;
  try { saved = await FF.load(); } catch (e) { console.error(e); }
  if (hydrate(saved)) {
    SEEN = new Set(PH.map((_, i) => i).filter(phDone)); // no badge toasts for old progress
    fillForm();
    startApp();
  } else {
    show('ob');
  }
}

// logout icon in the sidebar
document.querySelector('.ti-logout').onclick = async () => {
  await sb.auth.signOut();
  SESSION = null; P = {}; FC = null; DONE.clear(); SEEN = new Set();
  S.validate.k = S.validate.k.filter((x) => x.id !== 'st_vx');
  show('land');
};

// returning users skip the landing page
(async () => {
  const { data } = await sb.auth.getSession();
  SESSION = data.session;
  if (SESSION) await afterAuth();
})();
