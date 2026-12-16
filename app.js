let employee = null;
let todayRecord = null;
let viewYear = new Date().getFullYear();
let viewMonth = new Date().getMonth() + 1;
let currentRecords = [];
let modalRecord = null;
let currentDateStr = null;
let allSites = [];

async function init() {
  employee = await requireEmployee();
  if (!employee) return;

  document.getElementById('paid-leave-balance').innerHTML = `残り有給:<span style="color:#dc2626">${employee.paid_leave_balance}</span>日`;

  const { data: sites } = await supabaseClient
    .from('sites')
    .select('*')
    .eq('is_active', true)
    .order('sort_order', { ascending: true, nullsFirst: false })
    .order('id');
  allSites = sites;
  const select = document.getElementById('site-select');
  select.innerHTML = sites.map(s => `<option value="${s.id}">${s.name}</option>`).join('');

  const { data: lastRecord } = await supabaseClient
    .from('time_records')
    .select('site_id')
    .eq('employee_id', employee.id)
    .not('site_id', 'is', null)
    .order('date', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (lastRecord && lastRecord.site_id) {
    select.value = lastRecord.site_id;
  }

  currentDateStr = getJSTDateStr();
  const { data: record } = await supabaseClient
    .from('time_records')
    .select('*, sites(work_start, work_end, break_minutes)')
    .eq('employee_id', employee.id)
    .eq('date', currentDateStr)
    .maybeSingle();
  todayRecord = record;

  updateButton();
  loadHistory();

  updateClock();
  setInterval(updateClock, 1000);

  loadWeather();

  setInterval(refreshTodayStatus, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshTodayStatus();
  });
}

const WEATHER_ICON = {
  0: '☀️', 1: '🌤️', 2: '⛅', 3: '☁️',
  45: '🌫️', 48: '🌫️',
  51: '🌦️', 53: '🌦️', 55: '🌦️',
  61: '🌧️', 63: '🌧️', 65: '🌧️',
  71: '🌨️', 73: '🌨️', 75: '🌨️',
  80: '🌦️', 81: '🌧️', 82: '🌧️',
  95: '⛈️', 96: '⛈️', 99: '⛈️'
};
const WEATHER_LABEL = {
  0: '晴れ', 1: '晴れ', 2: '曇り', 3: '曇り',
  45: '霧', 48: '霧',
  51: '小雨', 53: '雨', 55: '雨',
  61: '雨', 63: '雨', 65: '大雨',
  71: '雪', 73: '雪', 75: '大雪',
  80: 'にわか雨', 81: 'にわか雨', 82: '大雨',
  95: '雷雨', 96: '雷雨', 99: '雷雨'
};

async function loadWeather() {
  const widget = document.getElementById('weather-widget');
  if (!widget) return;

  const pos = await getPosition();
  if (!pos) return;

  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${pos.lat}&longitude=${pos.lng}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_mean&timezone=Asia%2FTokyo`;
    const res = await fetch(url);
    const data = await res.json();
    if (!data.daily) return;

    const code = data.daily.weather_code[0];
    const icon = WEATHER_ICON[code] || '';
    const label = WEATHER_LABEL[code] || '';
    const maxTemp = Math.round(data.daily.temperature_2m_max[0]);
    const minTemp = Math.round(data.daily.temperature_2m_min[0]);
    const precipProb = data.daily.precipitation_probability_mean ? data.daily.precipitation_probability_mean[0] : null;

    widget.innerHTML = `
      <div>${icon} ${label}</div>
      <div>最高<span style="color:#dc2626">${maxTemp}℃</span> / 最低<span style="color:#2563eb">${minTemp}℃</span></div>
      ${precipProb != null ? `<div>降水確率${precipProb}%</div>` : ''}
    `;
  } catch (e) {
    console.error('天気の取得に失敗しました', e);
  }
}

function updateClock() {
  const el = document.getElementById('current-time');
  if (!el) return;
  el.textContent = new Date().toLocaleString('ja-JP', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
}

// 他のタブ・端末で先に打刻されている可能性があるため、画面を見るたびに(定期実行・タブ復帰時)
// サーバーの最新状態を必ず取り直してボタン表示に反映する
async function refreshTodayStatus() {
  if (!employee) return;
  const today = getJSTDateStr();
  currentDateStr = today;

  const { data: record } = await supabaseClient
    .from('time_records')
    .select('*, sites(work_start, work_end, break_minutes)')
    .eq('employee_id', employee.id)
    .eq('date', today)
    .maybeSingle();
  todayRecord = record;
  updateButton();
  loadHistory();
}

function updateButton() {
  const btn = document.getElementById('action-btn');
  const status = document.getElementById('status');
  const siteSelect = document.getElementById('site-select');
  btn.disabled = false;
  btn.style.display = 'block';
  if (!todayRecord) {
    siteSelect.disabled = false;
    btn.textContent = '出勤';
    btn.onclick = clockIn;
    status.textContent = '本日はまだ打刻していません';
  } else if (!todayRecord.clock_out) {
    siteSelect.disabled = true;
    btn.textContent = '退勤';
    btn.onclick = clockOut;
    const workStart = todayRecord.sites ? todayRecord.sites.work_start : null;
    const workEnd = todayRecord.sites ? todayRecord.sites.work_end : null;
    const workBreak = todayRecord.sites ? todayRecord.sites.break_minutes : null;
    const metrics = computeDayMetrics(todayRecord.date, todayRecord.clock_in, null, workStart, workEnd, workBreak);
    status.textContent = '出勤時刻: ' + formatTimeJa(metrics.adjustedIn);
  } else {
    siteSelect.disabled = true;
    btn.style.display = 'none';
    const workStart = todayRecord.sites ? todayRecord.sites.work_start : null;
    const workEnd = todayRecord.sites ? todayRecord.sites.work_end : null;
    const workBreak = todayRecord.sites ? todayRecord.sites.break_minutes : null;
    const metrics = computeDayMetrics(todayRecord.date, todayRecord.clock_in, todayRecord.clock_out, workStart, workEnd, workBreak);
    status.textContent = '本日の勤務は完了しました\n出勤: ' + formatTimeJa(metrics.adjustedIn) + ' / 退勤: ' + formatTimeJa(metrics.adjustedOut);
  }
}

function changeMonth(diff) {
  viewMonth += diff;
  if (viewMonth > 12) { viewMonth = 1; viewYear++; }
  if (viewMonth < 1) { viewMonth = 12; viewYear--; }
  loadHistory();
}

function formatDateJa(dateStr) {
  const [, m, d] = dateStr.split('-').map(Number);
  return `${m}月${d}日`;
}

// 指定した期間の、部署の休日の判定と、承認済みの有給・出張・特別休暇の一覧を取得する
async function fetchLeaveCalendar(startDate, endDate) {
  const { data: schedules } = await supabaseClient
    .from('schedules')
    .select('date, end_date, type, leave_request_id')
    .eq('employee_id', employee.id)
    .lte('date', endDate)
    .or(`end_date.gte.${startDate},end_date.is.null`)
    .in('type', ['paid_leave', 'business_trip']);

  // 経理部は全国の祝日、それ以外(土木部)は会社の休業期間を休みにする
  let isDeptHoliday;
  if (employee.department === 'accounting') {
    const { data: holidays } = await supabaseClient
      .from('holidays')
      .select('date')
      .gte('date', startDate)
      .lte('date', endDate);
    const holidaySet = new Set((holidays || []).map(h => h.date));
    isDeptHoliday = d => holidaySet.has(d);
  } else {
    const { data: companyHolidays } = await supabaseClient
      .from('company_holidays')
      .select('start_date, end_date')
      .lte('start_date', endDate)
      .gte('end_date', startDate);
    isDeptHoliday = d => (companyHolidays || []).some(ch => ch.start_date <= d && ch.end_date >= d);
  }

  const { data: specialLeaveRequests } = await supabaseClient
    .from('special_leave_requests')
    .select('date, status')
    .eq('employee_id', employee.id)
    .gte('date', startDate)
    .lte('date', endDate)
    .order('created_at', { ascending: true });
  const specialLeaveStatusByDate = {};
  (specialLeaveRequests || []).forEach(s => { specialLeaveStatusByDate[s.date] = s.status; });

  // 承認済みの有給・出張・特別休暇の一覧(半休の判定に、申請の日数と日ごとの区分を使う)
  const leaveRequestIds = (schedules || []).map(s => s.leave_request_id).filter(Boolean);
  const leaveRequestById = {};
  if (leaveRequestIds.length > 0) {
    const { data: lrs } = await supabaseClient.from('leave_requests').select('id, days, day_details').in('id', leaveRequestIds);
    (lrs || []).forEach(l => { leaveRequestById[l.id] = l; });
  }
  const leaves = (schedules || []).map(s => {
    const lr = leaveRequestById[s.leave_request_id] || {};
    return { type: s.type, start: s.date, end: s.end_date || s.date, days: lr.days, dayDetails: lr.day_details };
  });
  Object.entries(specialLeaveStatusByDate).forEach(([date, st]) => {
    if (st === 'approved') leaves.push({ type: 'special', start: date, end: date });
  });

  return { leaves, isDeptHoliday, specialLeaveStatusByDate };
}

// 期間内(startDate〜cutoff)の出勤すべき日のうち、打刻が無い日(missingDates)と、承認済みの休暇で埋まっている日(leaveDays)を返す
function classifyNoRecordDays(startDate, cutoff, calendar, existingDates) {
  const missingDates = [];
  const leaveDays = [];
  if (startDate > cutoff) return { missingDates, leaveDays };
  for (let d = new Date(startDate + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= cutoff; d.setUTCDate(d.getUTCDate() + 1)) {
    const dateStr = d.toISOString().slice(0, 10);
    const weekday = d.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    if (calendar.isDeptHoliday(dateStr)) continue;
    if (existingDates.has(dateStr)) continue;
    const leaveInfo = leaveInfoForDate(dateStr, calendar.leaves, null);
    if (leaveInfo) {
      leaveDays.push({ date: dateStr, label: leaveLabelWithCredit(leaveInfo) });
      continue;
    }
    missingDates.push(dateStr);
  }
  return { missingDates, leaveDays };
}

// アラートで調べ始める日の下限(これより前は旧システムの期間)
const ALERT_EARLIEST_DATE = '2026-11-01';

// 打刻漏れのアラートは、下の履歴の表示月に関係なく、常に前月と当月の分を調べる
async function loadMissingPunchAlert() {
  const todayStr = getJSTDateStr();
  const [y, m] = todayStr.split('-').map(Number);
  let startDate = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10); // 前月の1日
  if (startDate < ALERT_EARLIEST_DATE) startDate = ALERT_EARLIEST_DATE;
  if (employee.hire_date && startDate < employee.hire_date) startDate = employee.hire_date;

  const { data: records, error } = await supabaseClient
    .from('time_records')
    .select('date, clock_in, clock_out')
    .eq('employee_id', employee.id)
    .gte('date', startDate)
    .lte('date', todayStr);
  if (error) { console.error(error); return; }

  const calendar = await fetchLeaveCalendar(startDate, todayStr);
  const { missingDates } = classifyNoRecordDays(startDate, todayStr, calendar, new Set(records.map(r => r.date)));
  renderMissingPunchAlert(missingDates, records, todayStr, calendar.leaves);
}

// 打刻漏れを、メニューの近くに日付ごとに一覧表示する
function renderMissingPunchAlert(missingDates, records, todayStr, leaves) {
  const el = document.getElementById('missing-punch-alert');
  if (!el) return;

  const issues = missingDates.map(dateStr => ({ date: dateStr, text: `${formatDateJa(dateStr)}の出勤打刻がされていません` }));
  records.forEach(r => {
    // 承認済みの有給・出張・特別休暇の日(半休を含む)は、退勤の押し忘れでもアラートに出さない
    if (r.clock_in && !r.clock_out && r.date < todayStr && !leaveInfoForDate(r.date, leaves, null)) {
      issues.push({ date: r.date, text: `${formatDateJa(r.date)}の退勤打刻がされていません` });
    }
  });
  issues.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

  // 日付の新しい直近3件だけ表示し、残りは「その他○件」にまとめる(画面が埋まらないように)
  const MAX_SHOWN = 3;
  const shown = issues.slice(-MAX_SHOWN);
  const restCount = issues.length - shown.length;
  el.innerHTML = shown.map(i => `<div>⚠ ${i.text}</div>`).join('')
    + (restCount > 0 ? `<div>⚠ その他${restCount}件</div>` : '');
}

async function loadHistory() {
  const monthStr = String(viewMonth).padStart(2, '0');
  document.getElementById('month-label').textContent = `${viewYear}年${viewMonth}月`;

  const startDate = `${viewYear}-${monthStr}-01`;
  const lastDay = new Date(viewYear, viewMonth, 0).getDate();
  const endDate = `${viewYear}-${monthStr}-${String(lastDay).padStart(2, '0')}`;

  const { data: records, error } = await supabaseClient
    .from('time_records')
    .select('*, sites(name, work_start, work_end, break_minutes), correction_requests(id, status)')
    .eq('employee_id', employee.id)
    .gte('date', startDate)
    .lte('date', endDate)
    .order('date', { ascending: true });

  if (error) { console.error(error); return; }
  currentRecords = records;

  const { data: missingRequests } = await supabaseClient
    .from('missing_record_requests')
    .select('date, status')
    .eq('employee_id', employee.id)
    .gte('date', startDate)
    .lte('date', endDate)
    .order('created_at', { ascending: true });
  const missingStatusByDate = {};
  (missingRequests || []).forEach(m => { missingStatusByDate[m.date] = m.status; });

  const calendar = await fetchLeaveCalendar(startDate, endDate);
  const { leaves, specialLeaveStatusByDate } = calendar;

  const existingDates = new Set(records.map(r => r.date));
  const todayStr = getJSTDateStr();
  const cutoff = endDate < todayStr ? endDate : todayStr;

  // leaveDays: 打刻は無いが承認済みの有給・出張・特別休暇で埋まっている日
  const { missingDates, leaveDays } = classifyNoRecordDays(startDate, cutoff, calendar, existingDates);

  // アラートは表示中の月に関係なく、前月と当月の分(打刻や申請の後にも更新されるよう、ここから呼ぶ)
  loadMissingPunchAlert();

  const tbody = document.getElementById('history-body');
  if (records.length === 0 && missingDates.length === 0 && leaveDays.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6">記録がありません</td></tr>';
    document.getElementById('overtime-summary').innerHTML = '';
    return;
  }

  let totalOvertimeMinutes = 0;

  const existingRows = records.map(r => {
    const workStart = r.sites ? r.sites.work_start : null;
    const workEnd = r.sites ? r.sites.work_end : null;
    const workBreak = r.sites ? r.sites.break_minutes : null;
    const leaveInfo = leaveInfoForDate(r.date, leaves, r.clock_in);
    const metrics = computeDayMetrics(r.date, r.clock_in, r.clock_out, workStart, workEnd, workBreak, leaveInfo ? leaveInfo.half : null);

    let inTime = timeCellHtml(r.clock_in ? new Date(r.clock_in) : null, metrics.adjustedIn);
    let outTime = timeCellHtml(r.clock_out ? new Date(r.clock_out) : null, metrics.adjustedOut);
    let workTime = metrics.workMinutes != null ? formatMinutesJa(metrics.workMinutes) : '-';

    // 承認済みの有給・出張・特別休暇の日:半休は午前休を出勤欄、午後休を退勤欄に、それ以外は勤務時間の下に青字で表示
    if (leaveInfo) {
      if (leaveInfo.half === 'am') inTime += leaveLabelHtml(leaveInfo.label);
      else if (leaveInfo.half === 'pm') outTime = (r.clock_out ? outTime : '') + leaveLabelHtml(leaveInfo.label);
      else {
        // 出張で、退勤が無く勤務時間を計算できない日は、所定の時間(8時間)に補正する
        let label = leaveInfo.label;
        if (leaveInfo.creditMinutes && metrics.workMinutes == null && !isWeekendDate(r.date)) {
          workTime = formatMinutesJa(leaveInfo.creditMinutes);
          label = leaveLabelWithCredit(leaveInfo);
        }
        workTime += leaveLabelHtml(label);
      }
    }

    if (metrics.workMinutes != null) totalOvertimeMinutes += metrics.overtimeMinutes;

    const siteName = r.sites ? r.sites.name : '-';

    let actionCell = `<button class="small" onclick="openModal(${r.id})">申請</button>`;
    if (r.correction_requests && r.correction_requests.length > 0) {
      const latest = r.correction_requests[r.correction_requests.length - 1];
      const labelMap = { pending: '申請中', approved: '承認済', rejected: '却下' };
      const classMap = { pending: 'status-pending', approved: 'status-approved', rejected: 'status-rejected' };
      actionCell = `<span class="${classMap[latest.status]}">${labelMap[latest.status]}</span>`;
      if (latest.status === 'rejected') {
        actionCell += ` <button class="small" onclick="openModal(${r.id})">再申請</button>`;
      } else if (latest.status === 'pending') {
        actionCell += ` <button class="small" style="background:#dc2626" onclick="cancelCorrectionRequest(${latest.id})">取り消し</button>`;
      } else if (latest.status === 'approved') {
        actionCell += ` <button class="small" onclick="openModal(${r.id})">修正申請</button>`;
      }
    }

    return { date: r.date, html: `<tr><td>${r.date}</td><td>${siteName}</td><td>${inTime}</td><td>${outTime}</td><td>${workTime}</td><td>${actionCell}</td></tr>` };
  });

  const missingRows = missingDates.map(dateStr => {
    const status = missingStatusByDate[dateStr];
    const specialStatus = specialLeaveStatusByDate[dateStr];
    let actionCell;
    if (specialStatus === 'pending') {
      actionCell = `<span class="status-pending">特別休暇申請中</span>`;
    } else if (specialStatus === 'rejected') {
      actionCell = `<span class="status-rejected">特別休暇却下</span> <button class="small" onclick="openSpecialModal('${dateStr}')">再申請</button>`;
    } else if (status === 'pending') {
      actionCell = `<span class="status-pending">申請中</span>`;
    } else if (status === 'rejected') {
      actionCell = `<span class="status-rejected">却下</span> <button class="small" onclick="openMissingModal('${dateStr}')">再申請</button>`;
    } else {
      actionCell = `<button class="small" onclick="openMissingModal('${dateStr}')">記録を追加申請</button> <button class="small" style="background:#9ca3af" onclick="openSpecialModal('${dateStr}')">特別休暇として申請</button>`;
    }
    return { date: dateStr, html: `<tr><td>${dateStr}</td><td>-</td><td>-</td><td>-</td><td>記録なし</td><td>${actionCell}</td></tr>` };
  });

  const leaveRows = leaveDays.map(l => ({
    date: l.date,
    html: `<tr><td>${l.date}</td><td>-</td><td>-</td><td>-</td><td style="color:#2563eb">${l.label}</td><td>-</td></tr>`
  }));

  const allRows = existingRows.concat(missingRows, leaveRows).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  tbody.innerHTML = allRows.map(r => r.html).join('');

  const overtimeHours = Math.floor(totalOvertimeMinutes / 60);
  const overtimeMins = totalOvertimeMinutes % 60;
  document.getElementById('overtime-summary').innerHTML = `今月の残業:<span style="color:#dc2626">${overtimeHours}</span>時間<span style="color:#dc2626">${overtimeMins}</span>分`;
}

function openSpecialModal(dateStr) {
  document.getElementById('special-modal-date').textContent = `${dateStr}を特別休暇として申請します(打刻は不要になります)`;
  document.getElementById('special-modal-bg').dataset.date = dateStr;
  document.getElementById('special-reason').value = '';
  document.getElementById('special-modal-bg').style.display = 'flex';
}

function closeSpecialModal() {
  document.getElementById('special-modal-bg').style.display = 'none';
}

async function submitSpecialLeave() {
  if (!(await ensureSession())) return;

  const dateStr = document.getElementById('special-modal-bg').dataset.date;
  const reason = document.getElementById('special-reason').value.trim();
  if (!reason) { alert('理由を入力してください'); return; }

  const { error } = await supabaseClient.from('special_leave_requests').insert({
    employee_id: employee.id,
    date: dateStr,
    reason: reason
  });
  if (error) { alert('エラー: ' + error.message); return; }
  closeSpecialModal();
  loadHistory();
}

function openMissingModal(dateStr) {
  document.getElementById('missing-modal-date').textContent = dateStr;
  document.getElementById('missing-modal-bg').dataset.date = dateStr;

  const select = document.getElementById('missing-site-select');
  select.innerHTML = allSites.map(s => `<option value="${s.id}">${s.name}</option>`).join('');

  document.getElementById('missing-clock-in').value = '';
  document.getElementById('missing-clock-out').value = '';
  document.getElementById('missing-modal-bg').style.display = 'flex';
}

function closeMissingModal() {
  document.getElementById('missing-modal-bg').style.display = 'none';
}

async function submitMissingRequest() {
  if (!(await ensureSession())) return;

  const dateStr = document.getElementById('missing-modal-bg').dataset.date;
  const siteId = document.getElementById('missing-site-select').value;
  const clockIn = document.getElementById('missing-clock-in').value;
  const clockOut = document.getElementById('missing-clock-out').value;

  if (!clockIn) { alert('出勤時刻を入力してください'); return; }
  // まだ来ていない時刻(未来)では申請できない
  if (isFutureJst(dateStr, clockIn) || (clockOut && isFutureJst(dateStr, clockOut))) {
    alert('まだその時刻になっていません。現在より後の時刻は申請できません。');
    return;
  }
  // 退勤は出勤より後の時刻でなければならない
  if (clockOut && clockOut <= clockIn) {
    alert('退勤時刻は、出勤時刻より後の時刻を入力してください。');
    return;
  }

  const { error } = await supabaseClient.from('missing_record_requests').insert({
    employee_id: employee.id,
    date: dateStr,
    site_id: siteId,
    requested_clock_in: clockIn + ':00',
    requested_clock_out: clockOut ? clockOut + ':00' : null
  });

  if (error) { alert('エラー: ' + error.message); return; }
  closeMissingModal();
  loadHistory();
}

function openModal(recordId) {
  modalRecord = currentRecords.find(r => r.id === recordId);
  document.getElementById('modal-date').textContent = modalRecord.date;

  const reqSiteSelect = document.getElementById('req-site-select');
  reqSiteSelect.innerHTML = allSites.map(s => `<option value="${s.id}">${s.name}</option>`).join('');
  if (modalRecord.site_id) reqSiteSelect.value = modalRecord.site_id;

  const originalIn = modalRecord.clock_in ? new Date(modalRecord.clock_in).toTimeString().slice(0,5) : '';
  const originalOut = modalRecord.clock_out ? new Date(modalRecord.clock_out).toTimeString().slice(0,5) : '';

  document.getElementById('req-clock-in').value = originalIn;
  document.getElementById('req-clock-out').value = originalOut;
  document.getElementById('req-clock-out-label').textContent = modalRecord.clock_out
    ? '退勤時刻'
    : '退勤時刻(まだ退勤前なら空欄でも申請できます)';

  // 退勤が打刻されていない記録には、退勤は退勤の欄に入れるよう案内を出す
  document.getElementById('modal-no-out-note').style.display = modalRecord.clock_out ? 'none' : '';
  if (!modalRecord.clock_out && modalRecord.date < getJSTDateStr()) {
    document.getElementById('req-clock-out-label').textContent = '退勤時刻(必須)';
  }

  const modalBg = document.getElementById('modal-bg');
  modalBg.dataset.originalIn = originalIn;
  modalBg.dataset.originalOut = originalOut;

  modalBg.style.display = 'flex';
}

function closeModal() {
  document.getElementById('modal-bg').style.display = 'none';
}

async function submitCorrection() {
  if (!(await ensureSession())) return;

  const inVal = document.getElementById('req-clock-in').value;
  const outVal = document.getElementById('req-clock-out').value;
  const siteId = document.getElementById('req-site-select').value;

  // 退勤を空欄にできるのは、今日の分で、まだ退勤していない記録だけ(過去の日は退勤が必要)
  const isOngoing = !modalRecord.clock_out && modalRecord.date >= getJSTDateStr();

  if (!inVal) {
    alert('出勤時刻を入力してください');
    return;
  }
  if (!isOngoing && !outVal) {
    alert(modalRecord.clock_out
      ? '出勤時刻・退勤時刻の両方を入力してください'
      : '退勤時刻を入力してください。退勤の打刻が無い場合は、「退勤時刻」の欄に入れてください。');
    return;
  }
  // まだ来ていない時刻(未来)では申請できない
  if (isFutureJst(modalRecord.date, inVal) || (outVal && isFutureJst(modalRecord.date, outVal))) {
    alert('まだその時刻になっていません。現在より後の時刻は申請できません。');
    return;
  }
  // 退勤は出勤より後の時刻でなければならない
  if (outVal && outVal <= inVal) {
    alert('退勤時刻は、出勤時刻より後の時刻を入力してください。');
    return;
  }

  // 退勤が無い記録で、出勤時刻を打刻と違う時刻に変えるときは確認する(退勤を出勤欄に入れてしまう間違いの防止)
  const originalIn = document.getElementById('modal-bg').dataset.originalIn;
  if (!modalRecord.clock_out && originalIn && inVal !== originalIn) {
    if (!confirm(`出勤時刻を ${originalIn} から ${inVal} に変更する申請です。\n退勤時刻を追加したい場合は、出勤ではなく「退勤時刻」の欄に入れてください。\nこのまま申請しますか?`)) return;
  }

  const requestedIn = inVal ? `${modalRecord.date}T${inVal}:00+09:00` : null;
  const requestedOut = outVal ? `${modalRecord.date}T${outVal}:00+09:00` : null;

  const { error } = await supabaseClient.from('correction_requests').insert({
    time_record_id: modalRecord.id,
    employee_id: employee.id,
    requested_clock_in: requestedIn,
    requested_clock_out: requestedOut,
    requested_site_id: siteId
  });

  if (error) { alert('エラー: ' + error.message); return; }
  closeModal();
  loadHistory();
}

async function cancelCorrectionRequest(id) {
  if (!(await ensureSession())) return;
  if (!confirm('この申請を取り消しますか？')) return;

  const { error } = await supabaseClient.from('correction_requests').delete().eq('id', id);
  if (error) { alert('エラー: ' + error.message); return; }
  loadHistory();
}

async function submitDeletionRequest() {
  if (!(await ensureSession())) return;

  if (!confirm('この日の打刻記録を削除してほしいと申請します。よろしいですか？')) return;

  const { error } = await supabaseClient.from('correction_requests').insert({
    time_record_id: modalRecord.id,
    employee_id: employee.id,
    is_deletion: true
  });

  if (error) { alert('エラー: ' + error.message); return; }
  closeModal();
  loadHistory();
}

function getPosition() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve(null)
    );
  });
}

// 緯度経度から市町村始まりの住所文字列を作る(取得できなければnull)
async function reverseGeocode(lat, lng) {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&accept-language=ja`);
    const data = await res.json();
    const addr = data && data.address;
    if (!addr) return null;

    const municipality = addr.city || addr.town || addr.village || addr.county || '';
    const parts = [
      municipality,
      addr.suburb || addr.neighbourhood || '',
      addr.road || '',
      addr.house_number || ''
    ].filter(Boolean);
    return parts.length > 0 ? parts.join('') : null;
  } catch (e) {
    console.error('住所の取得に失敗しました', e);
    return null;
  }
}

async function clockIn() {
  if (!(await ensureSession())) return;

  const btn = document.getElementById('action-btn');
  btn.disabled = true;
  showLoadingOverlay();

  const pos = await getPosition();
  if (!pos) {
    hideLoadingOverlay();
    alert('位置情報が取得できませんでした。位置情報の利用を許可してから、もう一度お試しください。');
    updateButton();
    return;
  }
  const address = await reverseGeocode(pos.lat, pos.lng);

  const siteId = document.getElementById('site-select').value;
  const today = getJSTDateStr();
  const { data, error } = await supabaseClient.from('time_records').insert({
    employee_id: employee.id,
    date: today,
    site_id: siteId,
    clock_in: nowMinuteIso(),
    clock_in_lat: pos.lat,
    clock_in_lng: pos.lng,
    clock_in_address: address
  }).select('*, sites(work_start, work_end, break_minutes)').single();
  hideLoadingOverlay();
  if (error) { alert('エラー: ' + error.message); updateButton(); return; }
  todayRecord = data;
  updateButton();
  loadHistory();
  alert("出勤しました。今日も一日頑張りましょう('ω')ノ");
}

async function clockOut() {
  if (!(await ensureSession())) return;

  const btn = document.getElementById('action-btn');
  btn.disabled = true;
  showLoadingOverlay();

  const pos = await getPosition();
  if (!pos) {
    hideLoadingOverlay();
    alert('位置情報が取得できませんでした。位置情報の利用を許可してから、もう一度お試しください。');
    updateButton();
    return;
  }
  const address = await reverseGeocode(pos.lat, pos.lng);

  const { data, error } = await supabaseClient.from('time_records').update({
    clock_out: nowMinuteIso(),
    clock_out_lat: pos.lat,
    clock_out_lng: pos.lng,
    clock_out_address: address
  }).eq('id', todayRecord.id).select('*, sites(work_start, work_end, break_minutes)').single();
  hideLoadingOverlay();
  if (error) { alert('エラー: ' + error.message); updateButton(); return; }
  todayRecord = data;
  updateButton();
  loadHistory();
  alert('退勤しました。今日も一日お疲れ様でした(｀･ω･´)ゞ');
}

async function changePassword() {
  const pw = document.getElementById('new-password').value;
  const pwConfirm = document.getElementById('new-password-confirm').value;
  const msg = document.getElementById('password-message');

  if (pw.length < 6) {
    msg.style.color = 'red';
    msg.textContent = 'パスワードは6文字以上で入力してください';
    return;
  }
  if (pw !== pwConfirm) {
    msg.style.color = 'red';
    msg.textContent = '確認用パスワードが一致しません';
    return;
  }

  const { error } = await supabaseClient.auth.updateUser({ password: pw });
  if (error) {
    msg.style.color = 'red';
    msg.textContent = 'エラー: ' + error.message;
    return;
  }

  msg.style.color = 'green';
  msg.textContent = 'パスワードを変更しました';
  document.getElementById('new-password').value = '';
  document.getElementById('new-password-confirm').value = '';
}

init();
