const supabaseUrl = 'https://clymwlhxnkpwukuoblga.supabase.co';
const supabaseKey = 'sb_publishable_npAygzNwa6ERwIRUpHabHA_Djm_BFNu';
const supabaseClient = window.supabase.createClient(supabaseUrl, supabaseKey);

// 連打防止:ボタンを押した瞬間に一旦無効化する(一覧系のボタンは再描画で自然に解除される)。
// 通信遅延などで解除が来ないケースに備え、念のため一定時間後にも自動で戻す。
document.addEventListener('click', function (e) {
  const btn = e.target.closest('button');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  setTimeout(() => { btn.disabled = false; }, 1500);
}, true);

// 全画面オーバーレイ+スピナー。時間のかかる処理(位置情報取得など)の間、
// 押した実感が無い・連打してしまうのを防ぐために使う。
function showLoadingOverlay() {
  let el = document.getElementById('loading-overlay');
  if (!el) {
    el = document.createElement('div');
    el.id = 'loading-overlay';
    el.innerHTML = '<div class="spinner"></div>';
    document.body.appendChild(el);
  }
  el.classList.add('active');
}

function hideLoadingOverlay() {
  const el = document.getElementById('loading-overlay');
  if (el) el.classList.remove('active');
}

async function login() {
  const email = document.getElementById('email').value;
  const password = document.getElementById('password').value;
  const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
  if (error) {
    document.getElementById('login-error').textContent = 'ログインできませんでした';
    return;
  }
  init();
}

async function logout() {
  await supabaseClient.auth.signOut();
  location.reload();
}

// セッションが有効か確認する。切れていればログイン画面に戻す。
async function ensureSession() {
  const { data: { user } } = await supabaseClient.auth.getUser();
  if (!user) {
    alert('ログインが切れました。もう一度ログインしてください。');
    location.reload();
    return false;
  }
  return true;
}

// ログイン確認 + 自分の従業員情報を取得する共通処理。
// 未ログインならログイン画面を表示してnullを返す。
async function requireEmployee() {
  const { data: { user } } = await supabaseClient.auth.getUser();
  if (!user) {
    document.getElementById('login-box').style.display = 'block';
    return null;
  }

  const { data: emp } = await supabaseClient
    .from('employees')
    .select('*')
    .eq('auth_user_id', user.id)
    .single();

  if (!emp.is_active) {
    await supabaseClient.auth.signOut();
    document.getElementById('login-box').style.display = 'block';
    document.getElementById('login-error').textContent = 'アカウントが無効化されています。管理者にお問い合わせください。';
    return null;
  }

  // 伊豆倉の従業員ではない人(協力会社など)は、回覧だけを使う。ほかの画面を開いても回覧に移す
  const circOnly = emp.is_izukura === false;
  if (circOnly && !location.pathname.endsWith('circulation.html')) {
    location.replace('circulation.html');
    return null;
  }

  document.getElementById('login-box').style.display = 'none';
  document.getElementById('main-box').style.display = 'block';
  document.getElementById('welcome').textContent = emp.name + ' さん';
  if (circOnly) {
    document.querySelectorAll('.nav-link').forEach(a => { if (a.getAttribute('href') !== 'circulation.html') a.style.display = 'none'; });
  }

  const adminLink = document.getElementById('nav-admin-link');
  if (adminLink) adminLink.style.display = emp.is_admin ? 'inline-block' : 'none';

  // 回覧のメニューは、ログインできた人全員に出す
  const circLink = document.getElementById('nav-circ-link');
  if (circLink) circLink.style.display = 'inline-block';

  return emp;
}
// 秒・ミリ秒を切り捨てた現在時刻のISO文字列を返す(打刻の記録に秒は不要なため)
function nowMinuteIso() {
  const d = new Date();
  d.setSeconds(0, 0);
  return d.toISOString();
}

// 日本時間での「今日の日付」を文字列で返す(UTCではなくJSTで計算する)
function getJSTDateStr() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

// 出退勤時刻を、現場の所定時間(work_start/work_end)を基準に補正する。
// 早出は最大30分、残業は最大1時間まで認め、それを超える分は所定時刻-30分/+1時間で打ち切る。
// 遅刻・早上がりはそのまま(補正しない)。
// 勤務時間は、休憩時間帯のうち実際に勤務時間に入っている分だけを差し引いた実労働時間。
// 休憩時間帯は現場の休憩時間(break_minutes)で決める(事務所60分=昼のみ、土木などの現場90分=10時・昼・15時)。
// 60分・90分以外の現場は、従来どおり休憩時間(分)を固定で引く。
const BREAK_SLOTS_BY_MINUTES = {
  60: [['12:00', '13:00']],
  90: [['10:00', '10:15'], ['12:00', '13:00'], ['15:00', '15:15']]
};

function computeBreakMinutes(dateStr, adjustedIn, adjustedOut, breakMinutes) {
  const slots = BREAK_SLOTS_BY_MINUTES[breakMinutes];
  if (!slots) return breakMinutes || 0;
  let total = 0;
  for (const [s, e] of slots) {
    const slotStart = new Date(dateStr + 'T' + s + ':00+09:00');
    const slotEnd = new Date(dateStr + 'T' + e + ':00+09:00');
    const overlap = Math.min(adjustedOut, slotEnd) - Math.max(adjustedIn, slotStart);
    if (overlap > 0) total += Math.round(overlap / 60000);
  }
  return total;
}

// halfDay: 'pm'(午後休)のときは、退勤を押していなくても、午前の終わり(12:00)までを勤務時間として計算する。
function computeDayMetrics(dateStr, clockIn, clockOut, workStart, workEnd, breakMinutes, halfDay) {
  const startStr = (workStart || '07:00').slice(0, 5);
  const endStr = (workEnd || '17:00').slice(0, 5);
  const scheduledStart = new Date(dateStr + 'T' + startStr + ':00+09:00');
  const scheduledEnd = new Date(dateStr + 'T' + endStr + ':00+09:00');
  const earlyCap = new Date(scheduledStart.getTime() - 30 * 60000);
  const lateCap = new Date(scheduledEnd.getTime() + 60 * 60000);

  let adjustedIn = clockIn ? new Date(clockIn) : null;
  let adjustedOut = clockOut ? new Date(clockOut) : null;

  if (adjustedIn && adjustedIn < earlyCap) adjustedIn = earlyCap;
  if (adjustedOut && adjustedOut > lateCap) adjustedOut = lateCap;
  if (halfDay === 'pm' && adjustedIn && !adjustedOut) adjustedOut = new Date(dateStr + 'T12:00:00+09:00');

  let workMinutes = null;
  let overtimeMinutes = 0;
  let appliedBreakMinutes = 0;
  if (adjustedIn && adjustedOut) {
    const rawMinutes = Math.round((adjustedOut - adjustedIn) / 60000);
    appliedBreakMinutes = computeBreakMinutes(dateStr, adjustedIn, adjustedOut, breakMinutes);
    workMinutes = Math.max(0, rawMinutes - appliedBreakMinutes);
    // 残業は労基法の法定労働時間(1日8時間=480分)を実労働時間が超えた分
    overtimeMinutes = Math.max(0, workMinutes - 480);
  }

  return { adjustedIn, adjustedOut, workMinutes, overtimeMinutes, breakMinutes: appliedBreakMinutes, scheduledStart, scheduledEnd, earlyCap, lateCap };
}

// 指定した日付・時刻(JST, 'HH:MM')が、まだ来ていない(未来)か
function isFutureJst(dateStr, hhmm) {
  return new Date(dateStr + 'T' + String(hhmm).slice(0, 5) + ':00+09:00') > new Date();
}

// 打刻時刻(Date)の、JSTでの0時からの経過分
function jstMinutesOfDay(date) {
  const j = new Date(new Date(date).getTime() + 9 * 60 * 60 * 1000);
  return j.getUTCHours() * 60 + j.getUTCMinutes();
}

// その日をカバーしている承認済みの有給・出張・特別休暇を探し、表示用の情報 { label, half } を返す(無ければnull)。
// leaves: [{ type: 'paid_leave' | 'business_trip' | 'special', start, end, days }]
// 半休:有給の日に出勤の打刻がある日は、出勤が12:00より前なら午後休('pm')、12:00以降なら午前休('am')。
//       (有給を取った日に打刻するのは半休だけ、という前提。複数日の申請で0.5日が含まれる場合も、打刻のある日が半休になる)
//       打刻が無く、期間が1日・日数が0.5の有給は、午前か午後か分からないので、label='半休'(half=null)。
// 日ごとの区分(dayDetails: {'YYYY-MM-DD': 'full'|'am'|'pm'})がある申請は、推測せずにその区分を使う(区分に無い日は休暇ではない)。
// 下の打刻時刻からの推測は、区分の無い過去の申請だけに使う。
function leaveInfoForDate(dateStr, leaves, clockIn) {
  const l = (leaves || []).find(x => x.start <= dateStr && x.end >= dateStr && (!x.dayDetails || x.dayDetails[dateStr]));
  if (!l) return null;
  if (l.type === 'paid_leave' && l.dayDetails) {
    const t = l.dayDetails[dateStr];
    if (t === 'am') return { label: '午前休', half: 'am' };
    if (t === 'pm') return { label: '午後休', half: 'pm' };
    return { label: '有給休暇', half: null };
  }
  if (l.type === 'paid_leave') {
    if (clockIn) return jstMinutesOfDay(clockIn) >= 12 * 60 ? { label: '午前休', half: 'am' } : { label: '午後休', half: 'pm' };
    if (Number(l.days) === 0.5 && l.start === l.end) return { label: '半休', half: null };
  }
  const labels = { paid_leave: '有給休暇', business_trip: '出張', special: '特別休暇' };
  const info = { label: labels[l.type] || '休暇', half: null };
  // 出張は、打刻が無い(退勤が無く勤務時間を計算できない場合も含む)日を、所定8時間(期間1日・日数0.5の半日出張は4時間)として扱う
  if (l.type === 'business_trip') info.creditMinutes = (Number(l.days) === 0.5 && l.start === l.end) ? 240 : 480;
  return info;
}

// 出張の補正時間つきのラベル(例: 出張(8時間))。補正の対象でなければ、そのままのラベル
function leaveLabelWithCredit(info) {
  return info.creditMinutes ? `${info.label}(${info.creditMinutes / 60}時間)` : info.label;
}

// 土日か(日付 'YYYY-MM-DD')
function isWeekendDate(dateStr) {
  const wd = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  return wd === 0 || wd === 6;
}

// 有給の日ごとの区分のうち、半休の日を「12/8 午前休、12/9 午後休」の形の文字にする(無ければ空文字)
function halfDaysText(dayDetails) {
  if (!dayDetails) return '';
  const labels = { am: '午前休', pm: '午後休' };
  return Object.keys(dayDetails).sort()
    .filter(d => labels[dayDetails[d]])
    .map(d => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))} ${labels[dayDetails[d]]}`)
    .join('、');
}

function leaveLabelHtml(label) {
  return `<div style="color:#2563eb">${label}</div>`;
}

function formatMinutesJa(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}時間${m}分`;
}

function formatTimeJa(date) {
  if (!date) return '-';
  return date.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
}

// 実際の打刻時刻(黒)と補正後の時刻(赤)を2段で表示するセル用HTML。
// 補正がかかっていない(同じ時刻の)場合は1段のみ表示する。
function timeCellHtml(rawDate, adjustedDate) {
  const raw = formatTimeJa(rawDate);
  const adjusted = formatTimeJa(adjustedDate);
  if (raw === adjusted) return raw;
  return `<div>${raw}</div><div style="color:#dc2626">${adjusted}</div>`;
}
