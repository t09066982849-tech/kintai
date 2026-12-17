let employee = null;

async function viewAttachment(path) {
  const { data, error } = await supabaseClient.storage.from('leave-attachments').createSignedUrl(path, 3600);
  if (error || !data) { alert('添付ファイルを開けませんでした: ' + (error ? error.message : '')); return; }
  window.open(data.signedUrl, '_blank');
}

function attachmentButtonsHtml(paths, label) {
  if (!paths || paths.length === 0) return '';
  return paths.map((p, idx) => `<button class="small" onclick="viewAttachment('${p}')">${label}${paths.length > 1 ? (idx + 1) : ''}</button>`).join(' ');
}

function setSummaryHighlight(id, hasItems) {
  const el = document.getElementById(id);
  if (el) el.style.color = hasItems ? '#dc2626' : '';
}

// 役員(社長・常務・伊豆倉鈴雄・大角賢一・佐々木紀康(常務))は個人別の有給管理簿も無く、集計系の対象外
const EXCLUDED_EXECUTIVE_IDS = [6, 7, 8, 9, 10];
// テスト用アカウント(id 33)。集計・Excel出力・打刻状況・打刻エラー一覧から外す(DBには残す)
const TEST_EMPLOYEE_IDS = [33];
const EXCLUDED_FROM_REPORT_IDS = [...EXCLUDED_EXECUTIVE_IDS, ...TEST_EMPLOYEE_IDS];
// 伊豆倉の従業員ではない人(協力会社など。回覧だけ使う)は、勤怠・有給・Excelの対象外(employees.is_izukura = false)
const isIzukuraEmployee = e => e.is_izukura !== false;

async function init() {
  employee = await requireEmployee();
  if (!employee) return;

  if (!employee.is_admin) {
    document.getElementById('main-box').style.display = 'none';
    document.getElementById('login-box').style.display = 'block';
    document.getElementById('login-error').textContent = '管理者権限がありません';
    await supabaseClient.auth.signOut();
    return;
  }

  const now = new Date();
  document.getElementById('export-month').value = now.toISOString().slice(0, 7);
  // 年間集計は、月初に前月分までを出すことが多いので、「何月分まで」の初期値は前月にする
  const [thisYear, thisMonth] = getJSTDateStr().split('-').map(Number);
  const prevMonthDate = new Date(Date.UTC(thisYear, thisMonth - 2, 1));
  document.getElementById('annual-until-month').value = prevMonthDate.toISOString().slice(0, 7);

  loadRequests();
  loadPunchErrors();
  loadSites();
  loadApprovedLeaveRequests();
  loadEmployees();
  loadTodayStatus();
  loadPendingLeaveRequests();
}

const deptLabelStatus = { civil: '土木部', accounting: '経理部' };
const statusLabel = { none: '未出勤', working: '出勤中', done: '退勤済み' };
const statusClass = { none: 'status-rejected', working: 'status-pending', done: 'status-approved' };

async function loadTodayStatus() {
  const today = getJSTDateStr();

  const { data: rawEmployees, error: empError } = await supabaseClient
    .from('employees')
    .select('id, name, department, department_label, is_izukura')
    .eq('is_admin', false)
    .eq('is_active', true)
    .order('name');
  if (empError) { console.error(empError); return; }
  const allEmployees = (rawEmployees || []).filter(e => !EXCLUDED_FROM_REPORT_IDS.includes(e.id) && isIzukuraEmployee(e));

  const { data: records, error } = await supabaseClient
    .from('time_records')
    .select('employee_id, clock_in, clock_out, sites(name, work_start, work_end, break_minutes)')
    .eq('date', today);
  if (error) { console.error(error); return; }

  const recordByEmployee = {};
  (records || []).forEach(r => { recordByEmployee[r.employee_id] = r; });

  // 今日が承認済みの有給・出張・特別休暇の人は、打刻が無くても「未出勤」にしない
  const [schRes, spRes] = await Promise.all([
    supabaseClient.from('schedules').select('employee_id, date, end_date, type').in('type', ['paid_leave', 'business_trip']).lte('date', today).or(`end_date.gte.${today},end_date.is.null`),
    supabaseClient.from('special_leave_requests').select('employee_id').eq('status', 'approved').eq('date', today)
  ]);
  if (schRes.error) console.error(schRes.error);
  if (spRes.error) console.error(spRes.error);
  const leaveLabelByEmployee = {};
  (schRes.data || []).forEach(s => {
    if ((s.end_date || s.date) >= today) leaveLabelByEmployee[s.employee_id] = s.type === 'paid_leave' ? '有給休暇' : '出張';
  });
  (spRes.data || []).forEach(s => { leaveLabelByEmployee[s.employee_id] = '特別休暇'; });

  const tbody = document.getElementById('today-status-body');
  tbody.innerHTML = allEmployees.map(emp => {
    const r = recordByEmployee[emp.id];
    let status = 'none';
    if (r && r.clock_in && !r.clock_out) status = 'working';
    else if (r && r.clock_in && r.clock_out) status = 'done';
    const leaveLabel = !r ? leaveLabelByEmployee[emp.id] : null;
    const statusHtml = leaveLabel
      ? `<span style="color:#2563eb; font-weight:bold">${leaveLabel}</span>`
      : `<span class="${statusClass[status]}">${statusLabel[status]}</span>`;

    const workStart = r && r.sites ? r.sites.work_start : null;
    const workEnd = r && r.sites ? r.sites.work_end : null;
    const workBreak = r && r.sites ? r.sites.break_minutes : null;
    const metrics = r ? computeDayMetrics(today, r.clock_in, r.clock_out, workStart, workEnd, workBreak) : null;

    return `
      <tr>
        <td><button class="small" onclick="showEmployeeDetail(${emp.id}, '${emp.name.replace(/'/g, "\\'")}')">${emp.name}</button></td>
        <td>${emp.department_label || deptLabelStatus[emp.department] || emp.department || ''}</td>
        <td>${r && r.sites ? r.sites.name : '-'}</td>
        <td>${r ? timeCellHtml(r.clock_in ? new Date(r.clock_in) : null, metrics.adjustedIn) : '-'}</td>
        <td>${r ? timeCellHtml(r.clock_out ? new Date(r.clock_out) : null, metrics.adjustedOut) : '-'}</td>
        <td>${statusHtml}</td>
      </tr>
    `;
  }).join('');
}

// 利用者が入力した文字を画面(innerHTML)に出すときの無害化
function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtTime(t) {
  return t ? new Date(t).toLocaleTimeString('ja-JP', {hour:'2-digit', minute:'2-digit'}) : '-';
}

let employeeDetailTarget = null;

function switchEmployeeDetailMonth(monthOffset) {
  if (!employeeDetailTarget) return;
  showEmployeeDetail(employeeDetailTarget.id, employeeDetailTarget.name, monthOffset);
}

// 個人詳細で「打刻なし」を表示し始める日(全員共通。これより前は旧システムの運用のため表示しない)
const DETAIL_MISSING_START_DATE = '2026-11-01';

function dateWithWeekday(dateStr) {
  const wd = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  const color = wd === 0 ? 'color:#dc2626' : wd === 6 ? 'color:#2563eb' : '';
  return `${dateStr}<span style="${color}">(${['日', '月', '火', '水', '木', '金', '土'][wd]})</span>`;
}

// 打刻は無い日のうち、承認済みの有給・出張・特別休暇の日と、出勤すべき日の打刻なし(土日・休日・今日より後は除く)を返す。
// あわせて、その月の承認済みの有給・出張・特別休暇の一覧(leaves)も返す(打刻のある日の半休表示などに使う)。
async function computeLeaveDays(employeeId, startDate, endDate, recordDates) {
  const today = getJSTDateStr();
  const cutoff = endDate < today ? endDate : today;

  const results = await Promise.all([
    supabaseClient.from('employees').select('department, hire_date').eq('id', employeeId).single(),
    supabaseClient.from('schedules').select('date, end_date, type, leave_request_id').eq('employee_id', employeeId).in('type', ['paid_leave', 'business_trip']).lte('date', endDate).or(`end_date.gte.${startDate},end_date.is.null`),
    supabaseClient.from('special_leave_requests').select('date').eq('employee_id', employeeId).eq('status', 'approved').gte('date', startDate).lte('date', endDate),
    supabaseClient.from('holidays').select('date').gte('date', startDate).lte('date', endDate),
    supabaseClient.from('company_holidays').select('start_date, end_date').lte('start_date', endDate).gte('end_date', startDate)
  ]);
  for (const res of results) {
    if (res.error) { console.error(res.error); return { leaveDays: [], leaves: [] }; }
  }
  const [empRes, schRes, spRes, holRes, chRes] = results;

  const isAccounting = empRes.data.department === 'accounting';
  const holidaySet = new Set(holRes.data.map(h => h.date));

  // 半休の判定に使う、申請の日数
  const leaveRequestIds = schRes.data.map(s => s.leave_request_id).filter(Boolean);
  const leaveRequestById = {};
  if (leaveRequestIds.length > 0) {
    const { data: lrs } = await supabaseClient.from('leave_requests').select('id, days, day_details').in('id', leaveRequestIds);
    (lrs || []).forEach(l => { leaveRequestById[l.id] = l; });
  }
  const leaves = schRes.data.map(s => {
    const lr = leaveRequestById[s.leave_request_id] || {};
    return { type: s.type, start: s.date, end: s.end_date || s.date, days: lr.days, dayDetails: lr.day_details };
  });
  spRes.data.forEach(s => leaves.push({ type: 'special', start: s.date, end: s.date }));

  const leaveDays = [];
  if (startDate > cutoff) return { leaveDays, leaves };
  for (let d = new Date(startDate + 'T00:00:00Z'); ; d.setUTCDate(d.getUTCDate() + 1)) {
    const dateStr = d.toISOString().slice(0, 10);
    if (dateStr > cutoff) break;

    const weekday = d.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const isHoliday = isAccounting
      ? holidaySet.has(dateStr)
      : chRes.data.some(ch => ch.start_date <= dateStr && ch.end_date >= dateStr);
    if (isHoliday) continue;
    if (recordDates.has(dateStr)) continue;

    const leaveInfo = leaveInfoForDate(dateStr, leaves, null);
    if (leaveInfo) {
      leaveDays.push({ date: dateStr, label: leaveLabelWithCredit(leaveInfo) });
    } else if (dateStr >= DETAIL_MISSING_START_DATE && !(empRes.data.hire_date && dateStr < empRes.data.hire_date)) {
      // 出勤すべき日なのに打刻も休暇もない日(今日はまだ打刻前の可能性があるので別表示)
      leaveDays.push({ date: dateStr, label: dateStr === today ? '本日未打刻' : '打刻なし', missing: true, isToday: dateStr === today });
    }
  }
  return { leaveDays, leaves };
}

// 「当月」+ 過去11か月分(月名)のボタンを並べ、表示中の月だけ色を付ける(1年分)
function renderEmployeeDetailMonthButtons(activeOffset, todayYear, todayMonth) {
  const buttons = [];
  for (let offset = 0; offset >= -11; offset--) {
    const label = offset === 0 ? '当月' : `${new Date(Date.UTC(todayYear, todayMonth - 1 + offset, 1)).getUTCMonth() + 1}月`;
    const bg = offset === activeOffset ? '' : 'background:#9ca3af';
    buttons.push(`<button class="small" style="${bg}" onclick="switchEmployeeDetailMonth(${offset})">${label}</button>`);
  }
  document.getElementById('employee-detail-month-buttons').innerHTML = buttons.join(' ');
}

// monthOffset: 0=当月、-1=前月 ... -11=11か月前
async function showEmployeeDetail(employeeId, employeeName, monthOffset = 0) {
  employeeDetailTarget = { id: employeeId, name: employeeName };

  const today = getJSTDateStr();
  const [todayYear, todayMonth] = today.split('-').map(Number);
  const targetDate = new Date(Date.UTC(todayYear, todayMonth - 1 + monthOffset, 1));
  const year = targetDate.getUTCFullYear();
  const month = targetDate.getUTCMonth() + 1;
  renderEmployeeDetailMonthButtons(monthOffset, todayYear, todayMonth);
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  const { data: records, error } = await supabaseClient
    .from('time_records')
    .select('date, clock_in, clock_out, clock_in_address, clock_out_address, sites(name, work_start, work_end, break_minutes)')
    .eq('employee_id', employeeId)
    .gte('date', startDate)
    .lte('date', endDate)
    .order('date', { ascending: true });

  document.getElementById('employee-detail-name').textContent = `${employeeName} さん`;
  document.getElementById('employee-detail-month').textContent = `${year}年${month}月`;

  const tbody = document.getElementById('employee-detail-body');
  if (error) {
    tbody.innerHTML = `<tr><td colspan="8">エラー: ${error.message}</td></tr>`;
  } else {
    const { leaveDays, leaves } = await computeLeaveDays(employeeId, startDate, endDate, new Set((records || []).map(r => r.date)));
    if (records.length === 0 && leaveDays.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8">この月の記録がありません</td></tr>';
    } else {
      const recordRows = records.map(r => {
        const workStart = r.sites ? r.sites.work_start : null;
        const workEnd = r.sites ? r.sites.work_end : null;
        const workBreak = r.sites ? r.sites.break_minutes : null;
        const leaveInfo = leaveInfoForDate(r.date, leaves, r.clock_in);
        const metrics = computeDayMetrics(r.date, r.clock_in, r.clock_out, workStart, workEnd, workBreak, leaveInfo ? leaveInfo.half : null);
        let workTime = metrics.workMinutes != null ? formatMinutesJa(metrics.workMinutes) : '-';
        const overtimeTime = metrics.workMinutes != null ? formatMinutesJa(metrics.overtimeMinutes) : '-';
        let inCell = timeCellHtml(r.clock_in ? new Date(r.clock_in) : null, metrics.adjustedIn);
        let outCell = timeCellHtml(r.clock_out ? new Date(r.clock_out) : null, metrics.adjustedOut);
        // 承認済みの有給・出張・特別休暇の日:半休は午前休を出勤欄、午後休を退勤欄に、それ以外は勤務時間の下に青字で表示
        if (leaveInfo) {
          if (leaveInfo.half === 'am') inCell += leaveLabelHtml(leaveInfo.label);
          else if (leaveInfo.half === 'pm') outCell = (r.clock_out ? outCell : '') + leaveLabelHtml(leaveInfo.label);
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
        return { date: r.date, html: `
        <tr>
          <td>${dateWithWeekday(r.date)}</td>
          <td>${r.sites ? r.sites.name : '-'}</td>
          <td>${inCell}</td>
          <td>${outCell}</td>
          <td>${workTime}</td>
          <td>${overtimeTime}</td>
          <td>${r.clock_in_address || '-'}</td>
          <td>${r.clock_out_address || '-'}</td>
        </tr>
      ` };
      });
      const leaveRows = leaveDays.map(l => ({
        date: l.date,
        html: `<tr><td>${dateWithWeekday(l.date)}</td><td colspan="7" style="color:${l.missing ? (l.isToday ? '#6b7280' : '#dc2626') : '#2563eb'}">${l.label}</td></tr>`
      }));
      tbody.innerHTML = recordRows.concat(leaveRows)
        .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
        .map(r => r.html).join('');
    }
  }

  document.getElementById('employee-detail-modal-bg').style.display = 'flex';
}

function closeEmployeeDetail() {
  document.getElementById('employee-detail-modal-bg').style.display = 'none';
}

// 打刻エラー一覧の対象は、有効で管理者ではない従業員のうち、役員・テスト用(id 33)を除く全員(2026-11-02〜)
const PUNCH_CHECK_EXCLUDED_IDS = EXCLUDED_FROM_REPORT_IDS;
// 本格運用開始(11/2)より前からkintaiを使っていた人(嶋木・松浦・佐藤・山崎・平野・川股・新妻)。
// それ以外の人は旧システムで打刻していたため、開始日より前の日は判定しない
const PUNCH_CHECK_PILOT_IDS = [1, 22, 29, 30, 31, 35, 36];
const PUNCH_CHECK_START_DATE = '2026-11-02';
let punchErrorView = 'current';

// 指定月の打刻エラーを洗い出す(今日より前の日だけ対象)。判定は打刻漏れメールと同じ基準。
async function computePunchErrors(year, month) {
  const monthStr = String(month).padStart(2, '0');
  const startDate = `${year}-${monthStr}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${monthStr}-${String(lastDay).padStart(2, '0')}`;
  const today = getJSTDateStr();
  if (startDate >= today) return [];

  const { data: empData, error: empError } = await supabaseClient
    .from('employees')
    .select('id, name, department, hire_date, is_izukura')
    .eq('is_admin', false)
    .eq('is_active', true);
  if (empError) { console.error(empError); return []; }
  const targetEmployees = (empData || []).filter(e => !PUNCH_CHECK_EXCLUDED_IDS.includes(e.id) && isIzukuraEmployee(e));
  const ids = targetEmployees.map(e => e.id);

  const results = await Promise.all([
    Promise.resolve({ data: targetEmployees, error: null }),
    supabaseClient.from('time_records').select('employee_id, date, clock_in, clock_out, sites(work_start, work_end, break_minutes)').in('employee_id', ids).gte('date', startDate).lte('date', endDate),
    supabaseClient.from('schedules').select('employee_id, date, end_date').in('employee_id', ids).in('type', ['paid_leave', 'business_trip']).lte('date', endDate).or(`end_date.gte.${startDate},end_date.is.null`),
    supabaseClient.from('special_leave_requests').select('employee_id, date').in('employee_id', ids).eq('status', 'approved').gte('date', startDate).lte('date', endDate),
    supabaseClient.from('holidays').select('date').gte('date', startDate).lte('date', endDate),
    supabaseClient.from('company_holidays').select('start_date, end_date').lte('start_date', endDate).gte('end_date', startDate)
  ]);
  for (const res of results) {
    if (res.error) { console.error(res.error); return []; }
  }
  const [empRes, recRes, schRes, spRes, holRes, chRes] = results;

  const holidaySet = new Set(holRes.data.map(h => h.date));
  const recordByKey = {};
  recRes.data.forEach(r => { recordByKey[`${r.employee_id}_${r.date}`] = r; });
  const specialKeys = new Set(spRes.data.map(s => `${s.employee_id}_${s.date}`));

  const errors = [];
  empRes.data.forEach(emp => {
    const isAccounting = emp.department === 'accounting';
    for (let d = new Date(startDate + 'T00:00:00Z'); ; d.setUTCDate(d.getUTCDate() + 1)) {
      const dateStr = d.toISOString().slice(0, 10);
      if (dateStr > endDate || dateStr >= today) break;

      const weekday = d.getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      const isHoliday = isAccounting
        ? holidaySet.has(dateStr)
        : chRes.data.some(ch => ch.start_date <= dateStr && ch.end_date >= dateStr);
      if (isHoliday) continue;
      if (emp.hire_date && dateStr < emp.hire_date) continue;
      if (!PUNCH_CHECK_PILOT_IDS.includes(emp.id) && dateStr < PUNCH_CHECK_START_DATE) continue;

      const onLeave = schRes.data.some(s => s.employee_id === emp.id && s.date <= dateStr && (s.end_date || s.date) >= dateStr);
      if (onLeave || specialKeys.has(`${emp.id}_${dateStr}`)) continue;

      const r = recordByKey[`${emp.id}_${dateStr}`];
      let text = null;
      if (!r) {
        text = '出勤打刻なし';
      } else if (r.clock_in && !r.clock_out) {
        text = '退勤打刻なし';
      } else if (r.clock_in && r.clock_out) {
        if (new Date(r.clock_out) <= new Date(r.clock_in)) {
          text = '退勤が出勤以前';
        } else {
          const s = r.sites || {};
          const metrics = computeDayMetrics(dateStr, r.clock_in, r.clock_out, s.work_start, s.work_end, s.break_minutes);
          if (metrics.workMinutes === 0) text = '勤務時間0分';
        }
      }
      if (text) errors.push({ employeeId: emp.id, name: emp.name, date: dateStr, text });
    }
  });

  errors.sort((a, b) => a.employeeId - b.employeeId || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return errors;
}

async function loadPunchErrors(view) {
  if (view) punchErrorView = view;

  const [y, m] = getJSTDateStr().split('-').map(Number);
  const cur = { year: y, month: m };
  const prev = m === 1 ? { year: y - 1, month: 12 } : { year: y, month: m - 1 };

  const [curErrors, prevErrors] = await Promise.all([
    computePunchErrors(cur.year, cur.month),
    computePunchErrors(prev.year, prev.month)
  ]);
  setSummaryHighlight('punch-error-summary', curErrors.length + prevErrors.length > 0);

  const target = punchErrorView === 'prev' ? prev : cur;
  const errors = punchErrorView === 'prev' ? prevErrors : curErrors;
  document.getElementById('punch-error-month').textContent = `${target.year}年${target.month}月`;
  document.getElementById('punch-error-btn-current').style.background = punchErrorView === 'current' ? '' : '#9ca3af';
  document.getElementById('punch-error-btn-prev').style.background = punchErrorView === 'prev' ? '' : '#9ca3af';

  const tbody = document.getElementById('punch-error-body');
  tbody.innerHTML = errors.length === 0
    ? '<tr><td colspan="3">打刻エラーはありません</td></tr>'
    : errors.map(e => `<tr><td>${e.name}</td><td>${e.date}</td><td style="color:#dc2626">${e.text}</td></tr>`).join('');
}

async function loadRequests() {
  const [correctionsRes, missingRes, specialRes] = await Promise.all([
    supabaseClient
      .from('correction_requests')
      .select('*, employees(name), time_records(date, clock_in, clock_out, site_id, sites(name)), requested_site:sites!correction_requests_requested_site_id_fkey(name)')
      .eq('status', 'pending')
      .order('created_at', { ascending: true }),
    supabaseClient
      .from('missing_record_requests')
      .select('*, employees!missing_record_requests_employee_id_fkey(name), sites(name)')
      .eq('status', 'pending')
      .order('created_at', { ascending: true }),
    supabaseClient
      .from('special_leave_requests')
      .select('*, employees!special_leave_requests_employee_id_fkey(name)')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
  ]);

  if (correctionsRes.error) { console.error(correctionsRes.error); return; }
  if (missingRes.error) { console.error(missingRes.error); return; }
  if (specialRes.error) { console.error(specialRes.error); return; }

  const combined = [
    ...correctionsRes.data.map(r => ({ kind: 'correction', createdAt: r.created_at, row: r })),
    ...missingRes.data.map(i => ({ kind: 'missing', createdAt: i.created_at, row: i })),
    ...specialRes.data.map(i => ({ kind: 'special', createdAt: i.created_at, row: i }))
  ].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  setSummaryHighlight('requests-summary', combined.length > 0);

  const tbody = document.getElementById('requests-body');
  if (combined.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9">申請中の項目はありません</td></tr>';
    return;
  }

  tbody.innerHTML = combined.map(entry => {
    if (entry.kind === 'correction') {
      const r = entry.row;
      return `
        <tr>
          <td>${r.employees.name}</td>
          <td>${r.time_records.date}</td>
          <td>${r.time_records.sites ? r.time_records.sites.name : '-'}</td>
          <td>${fmtTime(r.time_records.clock_in)}</td>
          <td>${fmtTime(r.time_records.clock_out)}</td>
          ${r.is_deletion ? `
          <td colspan="3" style="color:#dc2626">削除希望</td>
          ` : `
          <td>${r.requested_site ? r.requested_site.name : '-'}</td>
          <td>${fmtTime(r.requested_clock_in)}</td>
          <td>${fmtTime(r.requested_clock_out)}</td>
          `}
          <td>
            ${r.is_deletion
              ? `<button class="small" style="background:#dc2626" onclick="approveDeletion(${r.id}, ${r.time_record_id})">承認(削除)</button>`
              : `<button class="small" onclick="approve(${r.id}, ${r.time_record_id}, '${r.requested_clock_in || ''}', '${r.requested_clock_out || ''}', ${r.requested_site_id || 'null'})">承認</button>`
            }
            <button class="small" style="background:#9ca3af" onclick="reject(${r.id})">却下</button>
          </td>
        </tr>
      `;
    }

    if (entry.kind === 'special') {
      const i = entry.row;
      return `
        <tr>
          <td>${i.employees ? i.employees.name : ''}</td>
          <td>${i.date}</td>
          <td colspan="6" style="color:#2563eb">特別休暇希望(打刻なし)${i.reason ? `<br><span style="color:#374151">理由:${escapeHtml(i.reason)}</span>` : ''}</td>
          <td>
            <button class="small" onclick="approveSpecialLeave(${i.id})">承認</button>
            <button class="small" style="background:#9ca3af" onclick="rejectSpecialLeave(${i.id})">却下</button>
          </td>
        </tr>
      `;
    }

    const i = entry.row;
    return `
      <tr>
        <td>${i.employees ? i.employees.name : ''}</td>
        <td>${i.date}</td>
        <td>-</td>
        <td>-</td>
        <td>-</td>
        <td>${i.sites ? i.sites.name : ''}</td>
        <td>${i.requested_clock_in ? i.requested_clock_in.slice(0, 5) : ''}</td>
        <td>${i.requested_clock_out ? i.requested_clock_out.slice(0, 5) : '-'}</td>
        <td>
          <button class="small" onclick="approveMissingRequest(${i.id})">承認</button>
          <button class="small" style="background:#9ca3af" onclick="rejectMissingRequest(${i.id})">却下</button>
        </td>
      </tr>
    `;
  }).join('');
}

async function approveSpecialLeave(id) {
  const { error } = await supabaseClient
    .from('special_leave_requests')
    .update({ status: 'approved', reviewed_by: employee.id, reviewed_at: new Date().toISOString() })
    .eq('id', id);
  if (error) { alert('エラー: ' + error.message); return; }
  loadRequests();
}

async function rejectSpecialLeave(id) {
  const { error } = await supabaseClient
    .from('special_leave_requests')
    .update({ status: 'rejected', reviewed_by: employee.id, reviewed_at: new Date().toISOString() })
    .eq('id', id);
  if (error) { alert('エラー: ' + error.message); return; }
  loadRequests();
}

async function approveDeletion(requestId, timeRecordId) {
  if (!confirm('この打刻記録を完全に削除します。よろしいですか？')) return;

  const { error: e1 } = await supabaseClient.from('correction_requests').delete().eq('id', requestId);
  if (e1) { alert('エラー: ' + e1.message); return; }

  const { error: e2 } = await supabaseClient.from('time_records').delete().eq('id', timeRecordId);
  if (e2) { alert('エラー: ' + e2.message); return; }

  loadRequests();
}

async function approve(requestId, timeRecordId, requestedIn, requestedOut, requestedSiteId) {
  // 反映後の出勤・退勤(申請に無い方は今の記録のまま)で、退勤が出勤以前になる場合は承認できない
  {
    const { data: current } = await supabaseClient.from('time_records').select('clock_in, clock_out').eq('id', timeRecordId).single();
    const finalIn = requestedIn || (current && current.clock_in);
    const finalOut = requestedOut || (current && current.clock_out);
    if (finalIn && finalOut && new Date(finalOut) <= new Date(finalIn)) {
      alert('退勤が出勤以前の時刻になるため、承認できません。申請内容を確認してください。');
      return;
    }
  }

  const updates = {};
  if (requestedIn) updates.clock_in = requestedIn;
  if (requestedOut) updates.clock_out = requestedOut;
  if (requestedSiteId) updates.site_id = requestedSiteId;

  const { error: e1 } = await supabaseClient.from('time_records').update(updates).eq('id', timeRecordId);
  if (e1) { alert('エラー: ' + e1.message); return; }

  const { error: e2 } = await supabaseClient.from('correction_requests')
    .update({ status: 'approved', reviewed_at: new Date().toISOString() })
    .eq('id', requestId);
  if (e2) { alert('エラー: ' + e2.message); return; }

  loadRequests();
}

async function reject(requestId) {
  const { error } = await supabaseClient.from('correction_requests')
    .update({ status: 'rejected', reviewed_at: new Date().toISOString() })
    .eq('id', requestId);
  if (error) { alert('エラー: ' + error.message); return; }
  loadRequests();
}

// 並び順は「有効な現場(sort_order順)→無効な現場」。無効化した現場は自動で一番下になる
async function loadSites() {
  const { data: sites, error } = await supabaseClient
    .from('sites')
    .select('*')
    .order('is_active', { ascending: false })
    .order('sort_order', { ascending: true, nullsFirst: false })
    .order('id');
  if (error) { console.error(error); return; }

  const tbody = document.getElementById('sites-body');
  tbody.innerHTML = sites.map(s => `
    <tr data-site-id="${s.id}" ${s.is_active ? 'draggable="true" style="cursor:grab"' : ''}>
      <td>${s.name}</td>
      <td>${(s.work_start || '07:00:00').slice(0, 5)} 〜 ${(s.work_end || '17:00:00').slice(0, 5)}</td>
      <td>${s.is_active ? '<span class="status-approved">有効</span>' : '<span class="status-rejected">無効</span>'}</td>
      <td>
        <button class="small" onclick="editSite(${s.id})">編集</button>
        ${s.is_active
          ? `<button class="small" style="background:#dc2626" onclick="toggleSiteActive(${s.id}, false)">無効化</button>`
          : `<button class="small" onclick="toggleSiteActive(${s.id}, true)">有効化</button>`
        }
        <button class="small" style="background:#9ca3af" onclick="deleteSite(${s.id})">削除</button>
      </td>
    </tr>
  `).join('');

  enableSiteDragAndDrop();
}

// 有効な現場の行をドラッグ&ドロップで並べ替える(無効な現場は動かせず、有効な現場より上にも行かない)
let draggingSiteRow = null;

function enableSiteDragAndDrop() {
  document.querySelectorAll('#sites-body tr[draggable="true"]').forEach(row => {
    row.addEventListener('dragstart', e => {
      draggingSiteRow = row;
      row.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragover', e => {
      if (!draggingSiteRow) return;
      e.preventDefault();
      if (draggingSiteRow === row) return;
      const rect = row.getBoundingClientRect();
      const placeAfter = e.clientY > rect.top + rect.height / 2;
      row.parentNode.insertBefore(draggingSiteRow, placeAfter ? row.nextSibling : row);
    });
    row.addEventListener('drop', e => e.preventDefault());
    row.addEventListener('dragend', e => {
      row.style.opacity = '';
      draggingSiteRow = null;
      if (e.dataTransfer.dropEffect === 'none') { loadSites(); return; }
      saveSiteOrder();
    });
  });
}

async function saveSiteOrder() {
  const rows = Array.from(document.querySelectorAll('#sites-body tr'));
  const results = await Promise.all(rows.map((row, i) =>
    supabaseClient.from('sites').update({ sort_order: i + 1 }).eq('id', Number(row.dataset.siteId)).select()
  ));
  const failed = results.some(r => r.error || !r.data || r.data.length === 0);
  if (failed) alert('並び順の保存に失敗しました。もう一度お試しください。');
  loadSites();
}

let editingSiteId = null;

async function editSite(id) {
  const { data: site, error } = await supabaseClient.from('sites').select('name, work_start, work_end').eq('id', id).single();
  if (error) { alert('エラー: ' + error.message); return; }

  editingSiteId = id;
  document.getElementById('edit-site-name').value = site.name;
  document.getElementById('edit-site-work-start').value = (site.work_start || '07:00:00').slice(0, 5);
  document.getElementById('edit-site-work-end').value = (site.work_end || '17:00:00').slice(0, 5);
  document.getElementById('site-edit-modal-bg').style.display = 'flex';
}

function closeSiteEditModal() {
  document.getElementById('site-edit-modal-bg').style.display = 'none';
  editingSiteId = null;
}

async function saveSiteEdit() {
  const name = document.getElementById('edit-site-name').value.trim();
  const workStart = document.getElementById('edit-site-work-start').value;
  const workEnd = document.getElementById('edit-site-work-end').value;
  if (!name || !workStart || !workEnd) { alert('すべて入力してください'); return; }

  const { error } = await supabaseClient.from('sites')
    .update({ name, work_start: workStart, work_end: workEnd })
    .eq('id', editingSiteId);
  if (error) { alert('エラー: ' + error.message); return; }

  closeSiteEditModal();
  loadSites();
}

async function addSite() {
  const name = document.getElementById('new-site-name').value.trim();
  const workStart = document.getElementById('new-site-work-start').value || '07:00';
  const workEnd = document.getElementById('new-site-work-end').value || '17:00';
  if (!name) return;
  const { error } = await supabaseClient.from('sites').insert({ name, work_start: workStart, work_end: workEnd });
  if (error) { alert('エラー: ' + error.message); return; }
  document.getElementById('new-site-name').value = '';
  document.getElementById('new-site-work-start').value = '07:00';
  document.getElementById('new-site-work-end').value = '17:00';
  loadSites();
}

async function toggleSiteActive(id, makeActive) {
  const label = makeActive ? '有効化' : '無効化';
  if (!confirm(`この現場を${label}します。よろしいですか？`)) return;

  const { error } = await supabaseClient.from('sites').update({ is_active: makeActive }).eq('id', id);
  if (error) { alert('エラー: ' + error.message); return; }
  loadSites();
}

async function deleteSite(id) {
  if (!confirm('削除しますか？(使用履歴があると削除できません。その場合は無効化してください)')) return;
  const { error } = await supabaseClient.from('sites').delete().eq('id', id);
  if (error) {
    if (error.code === '23503') {
      alert('この現場は打刻記録の使用履歴があるため削除できません。代わりに「無効化」を使ってください。');
    } else {
      alert('エラー: ' + error.message);
    }
    return;
  }
  loadSites();
}

function safeSheetName(name, used) {
  let base = name.replace(/[\\/?*\[\]:]/g, '').slice(0, 28);
  let candidate = base;
  let i = 2;
  while (used.has(candidate)) {
    candidate = `${base}(${i})`;
    i++;
  }
  used.add(candidate);
  return candidate;
}

async function exportExcel() {
  const monthVal = document.getElementById('export-month').value;
  if (!monthVal) { alert('月を選んでください'); return; }

  const [year, month] = monthVal.split('-').map(Number);
  const startDate = `${monthVal}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${monthVal}-${String(lastDay).padStart(2, '0')}`;

  const { data: rawEmployees, error: empError } = await supabaseClient
    .from('employees')
    .select('id, name, department, department_label, is_izukura')
    .eq('is_admin', false)
    .order('name');
  const allEmployees = (rawEmployees || []).filter(e => !EXCLUDED_FROM_REPORT_IDS.includes(e.id) && isIzukuraEmployee(e));

  if (empError) { alert('エラー: ' + empError.message); return; }

  const { data: records, error } = await supabaseClient
    .from('time_records')
    .select('*, employees(id, name, department, department_label), sites(name, work_start, work_end, break_minutes)')
    .gte('date', startDate)
    .lte('date', endDate)
    .order('employee_id', { ascending: true })
    .order('date', { ascending: true });

  if (error) { alert('エラー: ' + error.message); return; }

  const { data: holidays } = await supabaseClient
    .from('holidays')
    .select('date')
    .gte('date', startDate)
    .lte('date', endDate);
  const holidaySet = new Set((holidays || []).map(h => h.date));

  const { data: companyHolidays } = await supabaseClient
    .from('company_holidays')
    .select('start_date, end_date');

  const { data: leaveRequests } = await supabaseClient
    .from('leave_requests')
    .select('id, employee_id, type, days, day_details, start_date, end_date')
    .eq('status', 'approved')
    .lte('start_date', endDate)
    .gte('end_date', startDate);

  const { data: specialLeaves } = await supabaseClient
    .from('special_leave_requests')
    .select('employee_id, date')
    .eq('status', 'approved')
    .gte('date', startDate)
    .lte('date', endDate);

  // 従業員ごとの、承認済みの有給・出張・特別休暇の一覧(半休・休暇日の表示に使う)
  const leavesByEmp = {};
  (leaveRequests || []).forEach(lr => {
    (leavesByEmp[lr.employee_id] = leavesByEmp[lr.employee_id] || []).push({ type: lr.type, start: lr.start_date, end: lr.end_date, days: lr.days, dayDetails: lr.day_details });
  });
  (specialLeaves || []).forEach(sl => {
    (leavesByEmp[sl.employee_id] = leavesByEmp[sl.employee_id] || []).push({ type: 'special', start: sl.date, end: sl.date });
  });

  // 打刻漏れ判定と同じ基準:経理部は土日+全国の祝日、それ以外(土木部)は土日+会社休業期間のみ
  function isHolidayFor(dateStr, department) {
    const weekday = new Date(dateStr + 'T00:00:00Z').getUTCDay();
    if (weekday === 0 || weekday === 6) return true;
    if (department === 'accounting') {
      return holidaySet.has(dateStr);
    }
    return (companyHolidays || []).some(ch => ch.start_date <= dateStr && ch.end_date >= dateStr);
  }

  const deptLabelExport = { civil: '土木部', accounting: '経理部' };
  const grouped = {};
  (allEmployees || []).forEach(emp => {
    grouped[emp.id] = {
      name: emp.name, department: emp.department, departmentLabel: emp.department_label, rows: [],
      weekdayDays: 0, holidayDays: 0, workMinutesTotal: 0, overtimeMinutesTotal: 0, breakMinutesTotal: 0
    };
  });

  records.forEach(r => {
    const empId = r.employees ? r.employees.id : 'unknown';
    // 対象の従業員の一覧にいない人(管理者・役員・テスト用など)は、打刻の記録があっても出力しない
    if (!(empId in grouped)) return;
    const empName = r.employees ? r.employees.name : '不明';
    const department = r.employees ? r.employees.department : null;
    const departmentLabel = r.employees ? r.employees.department_label : null;
    if (!grouped[empId]) {
      grouped[empId] = {
        name: empName, department, departmentLabel, rows: [],
        weekdayDays: 0, holidayDays: 0, workMinutesTotal: 0, overtimeMinutesTotal: 0, breakMinutesTotal: 0
      };
    }
    const group = grouped[empId];

    const workStart = r.sites ? r.sites.work_start : null;
    const workEnd = r.sites ? r.sites.work_end : null;
    const workBreak = r.sites ? r.sites.break_minutes : null;
    const leaveInfo = leaveInfoForDate(r.date, leavesByEmp[empId] || [], r.clock_in);
    const metrics = computeDayMetrics(r.date, r.clock_in, r.clock_out, workStart, workEnd, workBreak, leaveInfo ? leaveInfo.half : null);

    const inTime = formatTimeJa(metrics.adjustedIn);
    const outTime = formatTimeJa(metrics.adjustedOut);
    const isHoliday = isHolidayFor(r.date, department);
    // 出張で、退勤が無く勤務時間を計算できない日(土日・休日は除く)は、所定の時間(8時間、半日出張は4時間)に補正する
    const creditMinutes = (metrics.workMinutes == null && leaveInfo && leaveInfo.creditMinutes && !isHoliday) ? leaveInfo.creditMinutes : 0;
    let workTime = '';
    let overtimeTime = '';
    if (metrics.workMinutes != null) {
      workTime = formatMinutesJa(metrics.workMinutes);
      overtimeTime = formatMinutesJa(metrics.overtimeMinutes);
    } else if (creditMinutes) {
      workTime = formatMinutesJa(creditMinutes);
      overtimeTime = formatMinutesJa(0);
    }
    const holidayWork = metrics.workMinutes != null && isHoliday ? '○' : '';

    if (metrics.workMinutes != null) {
      if (isHoliday) group.holidayDays++; else group.weekdayDays++;
      group.workMinutesTotal += metrics.workMinutes;
      group.overtimeMinutesTotal += metrics.overtimeMinutes;
      group.breakMinutesTotal += metrics.breakMinutes;
    } else if (creditMinutes) {
      group.weekdayDays++;
      group.workMinutesTotal += creditMinutes;
    }

    // 半休は、午前休を出勤時刻の欄、午後休を退勤時刻の欄に表示する。有給・出張・特別休暇の日は備考の欄に表示する
    let inCell = inTime;
    let outCell = outTime;
    let remark = '';
    if (leaveInfo) {
      if (leaveInfo.half === 'am') inCell = `${inTime}(${leaveInfo.label})`;
      else if (leaveInfo.half === 'pm') outCell = r.clock_out ? `${outTime}(${leaveInfo.label})` : leaveInfo.label;
      else remark = creditMinutes ? leaveLabelWithCredit(leaveInfo) : leaveInfo.label;
    }

    // 補正無しの時間(補正があった日だけ入れる)。勤務時間は、補正の上限(早出30分・残業1時間)をかけずに計算する
    const rawMetrics = computeDayMetrics(r.date, r.clock_in, r.clock_out, '00:00', '23:59', workBreak, leaveInfo ? leaveInfo.half : null);
    const rawIn = r.clock_in ? formatTimeJa(new Date(r.clock_in)) : '';
    const rawOut = r.clock_out ? formatTimeJa(new Date(r.clock_out)) : '';
    const rawInfo = {
      in: rawIn && rawIn !== inTime ? rawIn : '',
      out: rawOut && rawOut !== outTime ? rawOut : '',
      work: rawMetrics.workMinutes != null && rawMetrics.workMinutes !== metrics.workMinutes ? formatMinutesJa(rawMetrics.workMinutes) : ''
    };

    group.rows.push({
      '日付': r.date,
      '現場': r.sites ? r.sites.name : '',
      '出勤時刻': inCell,
      '退勤時刻': outCell,
      '勤務時間': workTime,
      '残業時間': overtimeTime,
      '休日出勤': holidayWork,
      '備考': remark,
      _raw: rawInfo
    });
  });

  // 打刻の無い日のうち、承認済みの有給・出張・特別休暇の日(土日・休日は除く)も、備考つきの行として入れる
  const recordKeys = new Set(records.map(r => `${r.employees ? r.employees.id : 'unknown'}_${r.date}`));
  Object.entries(grouped).forEach(([empId, group]) => {
    const empLeaves = leavesByEmp[empId] || [];
    if (empLeaves.length > 0) {
      for (let d = new Date(startDate + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const dateStr = d.toISOString().slice(0, 10);
        if (recordKeys.has(`${empId}_${dateStr}`)) continue;
        if (isHolidayFor(dateStr, group.department)) continue;
        const info = leaveInfoForDate(dateStr, empLeaves, null);
        if (!info) continue;
        // 出張で打刻が無い日は、所定の時間(8時間、半日出張は4時間)に補正して、出勤日数と勤務時間に数える
        const credit = info.creditMinutes || 0;
        if (credit) {
          group.weekdayDays++;
          group.workMinutesTotal += credit;
        }
        group.rows.push({
          '日付': dateStr, '現場': '', '出勤時刻': '', '退勤時刻': '',
          '勤務時間': credit ? formatMinutesJa(credit) : '', '残業時間': credit ? formatMinutesJa(0) : '', '休日出勤': '',
          '備考': leaveLabelWithCredit(info)
        });
      }
    }
    group.rows.sort((a, b) => a['日付'] < b['日付'] ? -1 : a['日付'] > b['日付'] ? 1 : 0);
  });

  const leaveDaysByEmployee = {};
  (leaveRequests || []).forEach(lr => {
    if (!leaveDaysByEmployee[lr.employee_id]) leaveDaysByEmployee[lr.employee_id] = { paid_leave: 0, business_trip: 0 };
    leaveDaysByEmployee[lr.employee_id][lr.type] = (leaveDaysByEmployee[lr.employee_id][lr.type] || 0) + Number(lr.days || 0);
  });

  const wb = XLSX.utils.book_new();
  const usedNames = new Set();

  const summaryRows = Object.entries(grouped).map(([empId, group]) => {
    const leave = leaveDaysByEmployee[empId] || {};
    return {
      '氏名': group.name,
      '部署': group.departmentLabel || deptLabelExport[group.department] || group.department || '',
      '平日出勤日数': group.weekdayDays,
      '休日出勤日数': group.holidayDays,
      '有休取得日数': leave.paid_leave || 0,
      '出張日数': leave.business_trip || 0,
      '総勤務時間': formatMinutesJa(group.workMinutesTotal),
      '総残業時間': formatMinutesJa(group.overtimeMinutesTotal),
      '休憩時間合計': formatMinutesJa(group.breakMinutesTotal)
    };
  });
  const summaryWs = XLSX.utils.json_to_sheet(summaryRows);
  summaryWs['!cols'] = [{wch:14},{wch:10},{wch:12},{wch:12},{wch:12},{wch:10},{wch:12},{wch:12},{wch:12}];
  XLSX.utils.book_append_sheet(wb, summaryWs, '全員まとめ');

  const includeDaily = document.getElementById('export-include-daily').checked;
  const includeRaw = document.getElementById('export-include-raw').checked;
  if (includeDaily) {
    Object.values(grouped).forEach(group => {
      // 補正無し時間を含める場合は、出勤時刻・退勤時刻・勤務時間の右隣に、補正無しの列を入れる
      const sheetRows = group.rows.map(row => {
        const { _raw, ...base } = row;
        if (!includeRaw) return base;
        const raw = _raw || {};
        return {
          '日付': base['日付'], '現場': base['現場'],
          '出勤時刻': base['出勤時刻'], '補正無し出勤時間': raw.in || '',
          '退勤時刻': base['退勤時刻'], '補正無し退勤時間': raw.out || '',
          '勤務時間': base['勤務時間'], '補正無し勤務時間': raw.work || '',
          '残業時間': base['残業時間'], '休日出勤': base['休日出勤'], '備考': base['備考']
        };
      });
      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws['!cols'] = includeRaw
        ? [{wch:12},{wch:14},{wch:16},{wch:16},{wch:16},{wch:16},{wch:10},{wch:16},{wch:10},{wch:10},{wch:12}]
        : [{wch:12},{wch:14},{wch:16},{wch:16},{wch:10},{wch:10},{wch:10},{wch:12}];
      const sheetName = safeSheetName(group.name, usedNames);
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
    });
  }

  XLSX.writeFile(wb, `勤怠データ_${monthVal}.xlsx`);
}

// 労基法の一般基準の有給付与表(grant-paid-leave Edge Functionと同じ表)
const ANNUAL_GRANT_TABLE = [10, 11, 12, 14, 16, 18]; // n=0(6ヶ月)〜5(5.5年)、n>=6は毎年20日

function addMonthsUTC(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + months, d));
}

// hire_dateを基準に、rangeStart〜rangeEndの間に付与基準日が来ていればその日数を返す(無ければ0)
function grantedDaysInRange(hireDate, rangeStart, rangeEnd) {
  if (!hireDate) return 0;
  const baseAnniv = addMonthsUTC(hireDate, 6);
  for (let n = 0; n < 60; n++) {
    const anniv = new Date(Date.UTC(baseAnniv.getUTCFullYear() + n, baseAnniv.getUTCMonth(), baseAnniv.getUTCDate()));
    const annivStr = anniv.toISOString().slice(0, 10);
    if (annivStr > rangeEnd) break;
    if (annivStr >= rangeStart) {
      return n < ANNUAL_GRANT_TABLE.length ? ANNUAL_GRANT_TABLE[n] : 20;
    }
  }
  return 0;
}

// 6月始まり12ヶ月分、法定/所定時間外集計・有給休暇取得日数の3シートを出力する。
// Supabaseは1回の問い合わせで返す行数に上限(初期設定1000件)があり、超えた分は黙って切り捨てられる。
// 1000件ずつ続きを取得して、すべての行を集める。buildQuery: 並び順が一意になるよう order を付けたクエリを毎回新しく作る関数。
async function fetchAllRows(buildQuery) {
  const pageSize = 1000;
  const all = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) return { data: null, error };
    all.push(...data);
    if (data.length < pageSize) break;
  }
  return { data: all, error: null };
}

// この月より前は kintai の記録が無い(または使わない)ので、annual_report_rows に入れた旧システムの月合計を使う
const ANNUAL_KINTAI_FROM = '2026-11';

// 年間集計の行(並び順)と、各月の値を組み立てる。
// tableRows: annual_report_rows(startYear以前の年度分)。その年度の行が無ければ、直近の年度の行を、数字を空にして引き継ぐ(carry_over=falseの人は外す)
// untilYm: この月('YYYY-MM')より後の欄は空欄にする
function composeAnnualData({ startYear, months, tableRows, employees, records, leaveRequests, untilYm, rangeEnd, rangeStart }) {
  const baseYear = Math.max(...tableRows.map(r => r.fiscal_year));
  const isSameYear = baseYear === startYear;
  const templateRows = tableRows
    .filter(r => r.fiscal_year === baseYear && (isSameYear || r.carry_over))
    .map(r => isSameYear ? r : { ...r, overtime_hours: {}, leave_days: {}, granted_days: null });

  const empById = {};
  employees.forEach(e => { empById[e.id] = e; });
  const add = (map, id, ym, v) => { map[id] = map[id] || {}; map[id][ym] = (map[id][ym] || 0) + v; };

  const overtimeByEmp = {};
  const hasRecord = new Set();
  records.forEach(r => {
    hasRecord.add(r.employee_id);
    const s = r.sites || {};
    const metrics = computeDayMetrics(r.date, r.clock_in, r.clock_out, s.work_start, s.work_end, s.break_minutes);
    if (metrics.workMinutes != null) add(overtimeByEmp, r.employee_id, r.date.slice(0, 7), metrics.overtimeMinutes / 60);
  });

  const leaveByEmp = {};
  leaveRequests.forEach(lr => {
    if (lr.day_details) {
      Object.entries(lr.day_details).forEach(([date, type]) => add(leaveByEmp, lr.employee_id, date.slice(0, 7), type === 'full' ? 1 : 0.5));
    } else {
      add(leaveByEmp, lr.employee_id, lr.start_date.slice(0, 7), Number(lr.days || 0));
    }
  });

  // 表に無い従業員(新入社員など)は、丸谷の欄の上に足す
  const listed = new Set(templateRows.map(r => r.employee_id).filter(id => id != null));
  const newRows = employees
    .filter(e => !listed.has(e.id) && !e.is_admin && !EXCLUDED_FROM_REPORT_IDS.includes(e.id) && isIzukuraEmployee(e) && (e.is_active || hasRecord.has(e.id)))
    .filter(e => !e.hire_date || (e.hire_date <= rangeEnd && e.hire_date.slice(0, 7) <= untilYm))
    .map(e => ({ name: e.name, employee_id: e.id, overtime_hours: {}, leave_days: {}, granted_days: null }));
  const buildList = orderKey => {
    const list = templateRows.filter(r => r[orderKey] != null).sort((a, b) => a[orderKey] - b[orderKey]);
    const at = list.findIndex(r => r.employee_id == null && r.name.startsWith('丸谷'));
    list.splice(at === -1 ? list.length : at, 0, ...newRows);
    // 引き継いだ年度では、新入社員を足す前の並び順をそのまま使う
    return list;
  };

  const round2 = n => Math.round(n * 100) / 100;
  const monthValues = (row, history, kintai) => months.map(m => {
    if (m.ym > untilYm) return null;
    if (m.ym < ANNUAL_KINTAI_FROM) {
      const v = (history || {})[String(m.month)];
      return v === undefined ? null : Number(v);
    }
    if (row.employee_id == null) return null;
    const emp = empById[row.employee_id];
    if (emp && emp.hire_date && m.ym < emp.hire_date.slice(0, 7)) return null;
    return round2((kintai[row.employee_id] || {})[m.ym] || 0);
  });

  // 斜線を入れるマス(旧システムの表と同じ):その年度の表で数字が無い過去の月と、退職した人(翌年度に引き継がない人)の以降の月
  const slashMarks = (row, history) => months.map(m => {
    if (!isSameYear || !('carry_over' in row)) return false;
    if (m.ym < ANNUAL_KINTAI_FROM) return (history || {})[String(m.month)] === undefined;
    return row.carry_over === false;
  });

  return {
    overtimeRows: buildList('overtime_order').map(row => ({ name: row.name, values: monthValues(row, row.overtime_hours, overtimeByEmp), slashes: slashMarks(row, row.overtime_hours) })),
    leaveRows: buildList('leave_order').map(row => {
      const emp = empById[row.employee_id];
      let granted = row.granted_days != null ? Number(row.granted_days) : null;
      if (granted == null && emp && emp.hire_date) granted = grantedDaysInRange(emp.hire_date, rangeStart, rangeEnd);
      return { name: row.name, values: monthValues(row, row.leave_days, leaveByEmp), granted, slashes: slashMarks(row, row.leave_days) };
    })
  };
}

// 旧システムの「R8年度時間外・有給休暇.xlsx」と同じ見た目・計算式のブックを作る(ExcelJS)
function buildAnnualWorkbook(ExcelJS, { fiscalLabel, months, overtimeRows, leaveRows }) {
  const wb = new ExcelJS.Workbook();
  wb.calcProperties.fullCalcOnLoad = true;

  const thin = { style: 'thin', color: { argb: 'FF000000' } };
  const border = { top: thin, left: thin, bottom: thin, right: thin };
  const solid = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
  const WHITE = 'FFFFFFFF';
  const GRAY = 'FFF9F9F9';
  const BLUE80 = 'FFD9E1F2';   // 合計・平均の行(時間外のシート)
  const AQUA80 = 'FFDEEBF7';   // 平均の欄(有給のシート)
  const colName = c => String.fromCharCode(64 + c);

  function put(ws, r, c, value, opt = {}) {
    const cell = ws.getCell(r, c);
    if (value !== null && value !== undefined) cell.value = value;
    cell.font = { name: 'Meiryo UI', size: 9, bold: !!opt.bold, color: { argb: 'FF0B131A' } };
    // slash: 右上がりの斜線(データの無い月)
    cell.border = opt.slash ? { ...border, diagonal: { up: true, style: 'thin', color: { argb: 'FF000000' } } } : border;
    cell.alignment = opt.align ? { vertical: 'middle', horizontal: opt.align } : { vertical: 'middle' };
    if (opt.fill) cell.fill = solid(opt.fill);
    if (opt.numFmt) cell.numFmt = opt.numFmt;
  }
  const nums = list => list.filter(v => typeof v === 'number');
  const sum = list => list.reduce((a, b) => a + b, 0);
  const avg = list => list.length ? sum(list) / list.length : '';
  const f = (formula, result) => ({ formula, result });

  function newSheet(name, widths) {
    const ws = wb.addWorksheet(name, {
      pageSetup: { paperSize: 9, orientation: 'landscape', margins: { left: 0.75, right: 0.75, top: 1, bottom: 1, header: 0.3, footer: 0.3 } }
    });
    widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    return ws;
  }
  function header(ws, titles) {
    titles.forEach((t, i) => {
      const c = i + 1;
      put(ws, 1, c, t, { fill: WHITE, align: c === 1 ? 'left' : c >= 3 ? 'center' : undefined, numFmt: c === 1 ? '@' : undefined });
    });
    ws.getRow(1).height = 13.5;
  }

  function overtimeSheet(name) {
    const ws = newSheet(name, [4.4, 9.5, ...Array(14).fill(7.4)]);
    header(ws, ['No', fiscalLabel, ...months.map(m => m.label), '合計', '平均']);
    overtimeRows.forEach((row, i) => {
      const r = i + 2;
      put(ws, r, 1, i + 1, { fill: GRAY });
      put(ws, r, 2, row.name, { fill: GRAY });
      row.values.forEach((v, k) => put(ws, r, k + 3, v, { fill: GRAY, numFmt: '0.00', slash: row.slashes && row.slashes[k] }));
      put(ws, r, 15, f(`SUM(C${r}:N${r})`, sum(nums(row.values))), { fill: WHITE, numFmt: '0.00' });
      put(ws, r, 16, f(`IFERROR(AVERAGE(C${r}:N${r}),"")`, avg(nums(row.values))), { numFmt: '0.00' });
      ws.getRow(r).height = 13.5;
    });
    const last = overtimeRows.length + 1;
    const totalRow = last + 1;
    const avgRow = last + 2;
    const monthTotals = months.map((m, k) => sum(nums(overtimeRows.map(x => x.values[k]))));
    const monthAvgs = months.map((m, k) => avg(nums(overtimeRows.map(x => x.values[k]))));
    for (let c = 1; c <= 16; c++) {
      let t = null;
      let a = null;
      if (c === 2) { t = '合計'; a = '平均'; }
      if (c >= 3 && c <= 14) {
        t = f(`SUM(${colName(c)}2:${colName(c)}${last})`, monthTotals[c - 3]);
        a = f(`IFERROR(AVERAGE(${colName(c)}2:${colName(c)}${last}),"")`, monthAvgs[c - 3]);
      }
      if (c === 15) {
        t = f(`SUM(O2:O${last})`, sum(monthTotals));
        a = f(`IFERROR(AVERAGE(C${avgRow}:N${avgRow}),"")`, avg(nums(monthAvgs)));
      }
      put(ws, totalRow, c, t, { fill: BLUE80, numFmt: c >= 3 ? '0.00' : undefined });
      put(ws, avgRow, c, a, { fill: BLUE80, numFmt: c >= 3 ? '0.00' : undefined });
    }
    ws.getRow(totalRow).height = 13.5;
    ws.getRow(avgRow).height = 13.5;
  }

  overtimeSheet('法定時間外集計');
  overtimeSheet('所定時間外集計');

  const ws = newSheet('有給休暇取得日数', [4.4, 9.5, ...Array(13).fill(7.4), 7.5, 9.0]);
  header(ws, ['No', fiscalLabel, ...months.map(m => m.label), '合計', '付与日数', '取得率']);
  const totals = [];
  const rates = [];
  leaveRows.forEach((row, i) => {
    const r = i + 2;
    const total = sum(nums(row.values));
    const rate = row.granted ? total / row.granted : 0;
    totals.push(total);
    rates.push(rate);
    put(ws, r, 1, i + 1, { fill: GRAY });
    put(ws, r, 2, row.name, { fill: GRAY });
    row.values.forEach((v, k) => put(ws, r, k + 3, v, { fill: GRAY, slash: row.slashes && row.slashes[k] }));
    put(ws, r, 15, f(`SUM(C${r}:N${r})`, total), { fill: WHITE, numFmt: '0.0' });
    put(ws, r, 16, row.granted, {});
    put(ws, r, 17, f(`IFERROR(O${r}/P${r},0)`, rate), { fill: WHITE, numFmt: '0%' });
    ws.getRow(r).height = 13.5;
  });
  const last = leaveRows.length + 1;
  const footer = last + 1;
  put(ws, footer, 14, '平均', { fill: WHITE, bold: true, align: 'center' });
  put(ws, footer, 15, f(`IFERROR(AVERAGE(O2:O${last}),"")`, avg(totals)), { fill: AQUA80, bold: true, numFmt: '0.00' });
  put(ws, footer, 16, f(`IFERROR(AVERAGE(P2:P${last}),"")`, avg(nums(leaveRows.map(x => x.granted)))), { fill: AQUA80, bold: true, numFmt: '0.00' });
  put(ws, footer, 17, f(`IFERROR(AVERAGE(Q2:Q${last}),"")`, avg(rates)), { fill: AQUA80, bold: true, numFmt: '0.00%' });
  ws.getRow(footer).height = 13.5;

  return wb;
}

// 「令和X年度 時間外・有給休暇」形式の既存Excel(旧システム)に合わせた形式。
async function exportAnnualSummary() {
  const untilYm = document.getElementById('annual-until-month').value;
  if (!untilYm) { alert('何月分まで出力するかを選んでください'); return; }
  const startMonthNum = 6; // 年度は6月始まり固定
  // 指定した月を含む年度(6月以降ならその年、5月以前なら前の年が開始年)
  const [untilYear, untilMonthNum] = untilYm.split('-').map(Number);
  const startYear = untilMonthNum >= startMonthNum ? untilYear : untilYear - 1;

  const months = [];
  for (let i = 0; i < 12; i++) {
    const y = startYear + Math.floor((startMonthNum - 1 + i) / 12);
    const m = ((startMonthNum - 1 + i) % 12) + 1;
    months.push({ year: y, month: m, label: `${m}月`, ym: `${y}-${String(m).padStart(2, '0')}` });
  }

  const rangeStart = `${months[0].ym}-01`;
  const last = months[11];
  const lastDay = new Date(last.year, last.month, 0).getDate();
  const rangeEnd = `${last.ym}-${String(lastDay).padStart(2, '0')}`;

  const reiwaYear = startYear - 2018;
  const fiscalLabel = `令和${String(reiwaYear).replace(/\d/g, d => String.fromCharCode(d.charCodeAt(0) + 0xFEE0))}年度`;

  const { data: tableRows, error: tableError } = await supabaseClient
    .from('annual_report_rows')
    .select('*')
    .lte('fiscal_year', startYear);
  if (tableError) { alert('エラー(年間集計の表): ' + tableError.message); return; }
  if (!tableRows || tableRows.length === 0) { alert('この年度の年間集計の元データ(annual_report_rows)がありません。'); return; }

  const { data: employees, error: empError } = await supabaseClient
    .from('employees')
    .select('id, name, hire_date, is_admin, is_active, is_izukura')
    .order('id');
  if (empError) { alert('エラー: ' + empError.message); return; }

  // 1年分は1000件を超えるため、1000件ずつ続きを取得してすべて集める
  const { data: records, error } = await fetchAllRows(() => supabaseClient
    .from('time_records')
    .select('employee_id, date, clock_in, clock_out, sites(work_start, work_end, break_minutes)')
    .gte('date', rangeStart)
    .lte('date', rangeEnd)
    .order('employee_id', { ascending: true })
    .order('date', { ascending: true }));
  if (error) { alert('エラー: ' + error.message); return; }

  const { data: leaveRequests, error: leaveError } = await supabaseClient
    .from('leave_requests')
    .select('employee_id, days, day_details, start_date')
    .eq('status', 'approved')
    .eq('type', 'paid_leave')
    .gte('start_date', rangeStart)
    .lte('start_date', rangeEnd);
  if (leaveError) { alert('エラー: ' + leaveError.message); return; }

  const { overtimeRows, leaveRows } = composeAnnualData({
    startYear, months, tableRows, employees, records, leaveRequests,
    untilYm, rangeStart, rangeEnd
  });

  const wb = buildAnnualWorkbook(ExcelJS, { fiscalLabel, months, overtimeRows, leaveRows });
  const buffer = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `R${reiwaYear}年度時間外・有給休暇.xlsx`;
  a.click();
  URL.revokeObjectURL(url);
}

const adminTypeLabel = { paid_leave: '有給休暇', business_trip: '出張' };
const hotelArrangementLabel = {
  none: '不要',
  self: '自己手配(現金支給)',
  reimbursement: '実費精算(領収書添付・常務の承認要)',
  company: '会社手配(手配依頼をおこなってください)',
  client: '先方手配'
};
const adminStageLabel = { manager: '部長承認待ち', director: '常務承認待ち', accounting_manager: '経理部長承認待ち' };

let pendingLeaveItems = [];

async function loadPendingLeaveRequests() {
  const { data: items, error } = await supabaseClient
    .from('leave_requests')
    .select('*, employees!leave_requests_employee_id_fkey(name)')
    .eq('status', 'pending')
    .order('start_date', { ascending: true });

  if (error) { console.error(error); return; }

  pendingLeaveItems = items;
  setSummaryHighlight('pending-leave-summary', items.length > 0);

  const tbody = document.getElementById('pending-leave-body');
  if (items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5">承認待ちの申請はありません</td></tr>';
    return;
  }

  tbody.innerHTML = items.map(i => `
    <tr>
      <td><button class="small" onclick="showLeaveDetail(${i.id})">${i.employees ? i.employees.name : ''}</button></td>
      <td>${adminTypeLabel[i.type] || i.type}</td>
      <td>${i.start_date} 〜 ${i.end_date}</td>
      <td>${i.days != null ? i.days : '-'}</td>
      <td>${adminStageLabel[i.current_stage] || i.current_stage}</td>
    </tr>
  `).join('');
}

function showLeaveDetail(id) {
  const i = pendingLeaveItems.find(x => x.id === id);
  if (!i) return;

  document.getElementById('leave-detail-name').textContent =
    `${i.employees ? i.employees.name : ''} さんの${adminTypeLabel[i.type] || i.type}申請`;

  const rows = [
    ['期間', `${i.start_date} 〜 ${i.end_date}`],
    ['日数', i.days != null ? i.days : '-'],
    ['現在の段階', adminStageLabel[i.current_stage] || i.current_stage],
    ['事由', i.reason || '']
  ];
  if (halfDaysText(i.day_details)) rows.splice(2, 0, ['内訳', halfDaysText(i.day_details)]);

  if (i.type === 'business_trip') {
    rows.push(['行き先', i.destination || '']);
    rows.push(['交通機関', i.transportation || '']);
    rows.push(['区分', i.zone === 'outside' ? '道外' : '道内']);
    const hotelLabel = hotelArrangementLabel[i.hotel_arrangement] || '不要';
    rows.push(['宿泊', hotelLabel + (i.hotel_arrangement === 'company' && i.hotel_location ? `(${i.hotel_location})` : '')]);
    if (i.total_amount != null) rows.push(['概算合計', `${i.total_amount}円`]);
    if (i.attachment_paths && i.attachment_paths.length > 0) rows.push(['添付', attachmentButtonsHtml(i.attachment_paths, '見る')]);
  }

  document.getElementById('leave-detail-body').innerHTML = rows.map(([label, value]) => `
    <tr><th>${label}</th><td>${value}</td></tr>
  `).join('');

  document.getElementById('leave-detail-modal-bg').style.display = 'flex';
}

function closeLeaveDetail() {
  document.getElementById('leave-detail-modal-bg').style.display = 'none';
}

async function loadApprovedLeaveRequests() {
  const { data: items, error } = await supabaseClient
    .from('leave_requests')
    .select('*, employees!leave_requests_employee_id_fkey(name)')
    .eq('status', 'approved')
    .eq('archived', false)
    .order('start_date', { ascending: false });

  if (error) { console.error(error); return; }

  setSummaryHighlight('approved-leave-summary', items.length > 0);

  const tbody = document.getElementById('approved-leave-body');
  if (items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4">承認済みの申請はありません</td></tr>';
    return;
  }

  tbody.innerHTML = items.map(i => `
    <tr>
      <td>${i.employees ? i.employees.name : ''}</td>
      <td>${adminTypeLabel[i.type] || i.type}</td>
      <td>${i.start_date} 〜 ${i.end_date}</td>
      <td>
        <a href="document.html?id=${i.id}" target="_blank">書類を見る</a>
        ${attachmentButtonsHtml(i.attachment_paths, '添付を見る')}
        <button class="small" style="background:#dc2626" onclick="archiveLeaveRequestAdmin(${i.id})">一覧から外す</button>
        <button class="small" style="background:#9ca3af" onclick="cancelApprovedLeave(${i.id})">取り消し</button>
      </td>
    </tr>
  `).join('');
}

// 一覧から見えなくするだけで、データ自体は消さない(Excel集計・有給取得履歴で実績を正しく参照し続けるため)
async function archiveLeaveRequestAdmin(id) {
  if (!confirm('この申請をこの一覧から外しますか？Fileforceへの保管が済んでいることを確認してください。(データ自体は残るので、Excel集計や有給取得履歴には引き続き反映されます)')) return;

  const { error } = await supabaseClient.from('leave_requests').update({ archived: true }).eq('id', id);
  if (error) { alert('エラー: ' + error.message); return; }
  loadApprovedLeaveRequests();
}

// 承認済みの有給・出張を無かったことにする(申請書類自体は消さない)。
// スケジュールの予定を削除し、有給休暇だった場合は残日数を足し戻す。
async function cancelApprovedLeave(id) {
  if (!confirm('この申請を取り消しますか？(有給休暇の場合は残日数が戻ります。スケジュールの予定と申請書類自体も削除されます)')) return;

  const { data: request, error: fetchError } = await supabaseClient
    .from('leave_requests')
    .select('*')
    .eq('id', id)
    .single();
  if (fetchError) { alert('エラー: ' + fetchError.message); return; }

  const { error: scheduleError } = await supabaseClient.from('schedules').delete().eq('leave_request_id', id);
  if (scheduleError) { alert('エラー(スケジュール削除): ' + scheduleError.message); return; }

  if (request.type === 'paid_leave') {
    const { data: emp, error: empError } = await supabaseClient
      .from('employees')
      .select('paid_leave_balance')
      .eq('id', request.employee_id)
      .single();
    if (empError) { alert('エラー(従業員取得): ' + empError.message); return; }

    const newBalance = Number(emp.paid_leave_balance) + Number(request.days);
    const { error: balanceError } = await supabaseClient
      .from('employees')
      .update({ paid_leave_balance: newBalance })
      .eq('id', request.employee_id);
    if (balanceError) { alert('エラー(残日数の更新): ' + balanceError.message); return; }
  }

  const { error: deleteError } = await supabaseClient.from('leave_requests').delete().eq('id', id);
  if (deleteError) { alert('エラー(申請書類の削除): ' + deleteError.message); return; }

  alert('取り消しました(スケジュールの予定を削除' + (request.type === 'paid_leave' ? '、残日数を足し戻し' : '') + '、申請書類も削除しました)。');
  loadApprovedLeaveRequests();
}

async function approveMissingRequest(id) {
  const { data: req, error: fetchError } = await supabaseClient
    .from('missing_record_requests')
    .select('*')
    .eq('id', id)
    .single();
  if (fetchError) { alert('エラー: ' + fetchError.message); return; }

  const clockInIso = `${req.date}T${req.requested_clock_in}+09:00`;
  const clockOutIso = req.requested_clock_out ? `${req.date}T${req.requested_clock_out}+09:00` : null;

  // 退勤が出勤以前の時刻になる申請は承認できない
  if (clockOutIso && new Date(clockOutIso) <= new Date(clockInIso)) {
    alert('退勤が出勤以前の時刻になるため、承認できません。申請内容を確認してください。');
    return;
  }

  // まだ来ていない時刻(未来)は承認できない
  const nowMs = Date.now();
  if (new Date(clockInIso).getTime() > nowMs || (clockOutIso && new Date(clockOutIso).getTime() > nowMs)) {
    alert('希望の時刻が、まだ来ていません(未来の時刻です)。承認できません。その時刻になってから、承認してください。');
    return;
  }

  // 申請後にその日の打刻が入っていると、1人1日1行の制約で追加できないため、既存の記録を確認する
  const { data: existing, error: existingError } = await supabaseClient
    .from('time_records')
    .select('id, clock_in, clock_out, sites(name)')
    .eq('employee_id', req.employee_id)
    .eq('date', req.date)
    .maybeSingle();
  if (existingError) { alert('エラー: ' + existingError.message); return; }

  if (existing) {
    const siteName = existing.sites ? existing.sites.name : '-';
    const ok = confirm(`すでにこの日の打刻があります(現場: ${siteName} / 出勤 ${fmtTime(existing.clock_in)} / 退勤 ${fmtTime(existing.clock_out)})。\n申請の内容で上書きしますか?`);
    if (!ok) return;

    // 申請に退勤時刻が無いときは、既存の退勤時刻を残す
    const updates = { site_id: req.site_id, clock_in: clockInIso };
    if (clockOutIso) updates.clock_out = clockOutIso;
    const { data: updated, error: overwriteError } = await supabaseClient
      .from('time_records')
      .update(updates)
      .eq('id', existing.id)
      .select();
    if (overwriteError) { alert('エラー: ' + overwriteError.message); return; }
    if (!updated || updated.length === 0) { alert('エラー: 打刻記録を上書きできませんでした(権限を確認してください)'); return; }
  } else {
    const { error: insertError } = await supabaseClient.from('time_records').insert({
      employee_id: req.employee_id,
      date: req.date,
      site_id: req.site_id,
      clock_in: clockInIso,
      clock_out: clockOutIso
    });
    if (insertError) { alert('エラー: ' + insertError.message); return; }
  }

  const { error: updateError } = await supabaseClient
    .from('missing_record_requests')
    .update({ status: 'approved', reviewed_at: new Date().toISOString() })
    .eq('id', id);
  if (updateError) { alert('エラー: ' + updateError.message); return; }

  loadRequests();
}

async function rejectMissingRequest(id) {
  const { error } = await supabaseClient
    .from('missing_record_requests')
    .update({ status: 'rejected', reviewed_at: new Date().toISOString() })
    .eq('id', id);
  if (error) { alert('エラー: ' + error.message); return; }
  loadRequests();
}

async function createEmployee() {
  const name = document.getElementById('new-emp-name').value.trim();
  const email = document.getElementById('new-emp-email').value.trim();
  const password = document.getElementById('new-emp-password').value;
  const hireDate = document.getElementById('new-emp-hire-date').value;
  const departmentSelect = document.getElementById('new-emp-department').value;
  const isIzukura = document.getElementById('new-emp-izukura').checked;
  const msg = document.getElementById('create-emp-message');

  // 伊豆倉の従業員ではない人(協力会社など)は、入社日なしで登録できる
  if (!name || !email || !password || (isIzukura && !hireDate)) {
    msg.style.color = 'red';
    msg.textContent = isIzukura ? '氏名・メールアドレス・パスワード・入社日は必須です' : '氏名・メールアドレス・パスワードは必須です';
    return;
  }

  // DX推進部は経理部と同じ扱い(休日判定・承認ルート)にしつつ、表示名だけ上書きする
  const department = departmentSelect === 'dx' ? 'accounting' : departmentSelect;
  const departmentLabel = departmentSelect === 'dx' ? 'DX推進部' : null;

  msg.style.color = 'black';
  msg.textContent = '登録中...';

  const { data: { session } } = await supabaseClient.auth.getSession();

  const { data, error } = await supabaseClient.functions.invoke('create-employee', {
    body: { name, email, password, department, department_label: departmentLabel, hire_date: hireDate || null, is_izukura: isIzukura },
    headers: { Authorization: `Bearer ${session.access_token}` }
  });

  if (error || (data && data.error)) {
    msg.style.color = 'red';
    msg.textContent = 'エラー: ' + (data?.error || error.message);
    return;
  }

  msg.style.color = 'green';
  msg.textContent = `${name}さんを登録しました(${email})`;
  document.getElementById('new-emp-name').value = '';
  document.getElementById('new-emp-email').value = '';
  document.getElementById('new-emp-password').value = '';
  document.getElementById('new-emp-hire-date').value = '';
  document.getElementById('new-emp-izukura').checked = true;
  onIzukuraChange();
  loadEmployees();
}

// 「伊豆倉の従業員」のチェックを外したときの説明を出し入れする
function onIzukuraChange() {
  document.getElementById('new-emp-izukura-note').style.display = document.getElementById('new-emp-izukura').checked ? 'none' : '';
}

const deptLabel = { civil: '土木部', accounting: '経理部' };

async function loadEmployees() {
  const { data: employees, error } = await supabaseClient
    .from('employees')
    .select('id, name, department, department_label, is_active, paid_leave_balance, is_izukura')
    .eq('is_admin', false)
    .order('name');

  if (error) { console.error(error); return; }

  const tbody = document.getElementById('employees-body');
  tbody.innerHTML = employees.map(e => `
    <tr>
      <td><button class="small" onclick="showLeaveHistory(${e.id}, '${e.name.replace(/'/g, "\\'")}')">${e.name}</button></td>
      <td>${e.is_izukura === false ? '伊豆倉以外(回覧のみ)' : (e.department_label || deptLabel[e.department] || e.department || '-')}</td>
      <td style="color:#dc2626">${e.is_izukura === false ? '-' : (e.paid_leave_balance != null ? e.paid_leave_balance : '-')}</td>
      <td>${e.is_active ? '<span class="status-approved">有効</span>' : '<span class="status-rejected">無効</span>'}</td>
      <td>
        ${e.is_active
          ? `<button class="small" style="background:#dc2626" onclick="toggleActive(${e.id}, false)">無効化</button>`
          : `<button class="small" onclick="toggleActive(${e.id}, true)">有効化</button>`
        }
      </td>
    </tr>
  `).join('');
}

async function showLeaveHistory(employeeId, employeeName) {
  const { data: items, error } = await supabaseClient
    .from('leave_requests')
    .select('start_date, end_date, days')
    .eq('employee_id', employeeId)
    .eq('type', 'paid_leave')
    .eq('status', 'approved')
    .order('start_date', { ascending: false });

  document.getElementById('leave-history-name').textContent = `${employeeName} さんの有給取得履歴`;

  const tbody = document.getElementById('leave-history-body');
  if (error) {
    tbody.innerHTML = `<tr><td colspan="2">エラー: ${error.message}</td></tr>`;
  } else if (!items || items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="2">取得履歴はありません</td></tr>';
  } else {
    tbody.innerHTML = items.map(i => `
      <tr>
        <td>${i.start_date} 〜 ${i.end_date}</td>
        <td>${i.days}</td>
      </tr>
    `).join('');
  }

  document.getElementById('leave-history-modal-bg').style.display = 'flex';
}

function closeLeaveHistory() {
  document.getElementById('leave-history-modal-bg').style.display = 'none';
}

async function toggleActive(id, makeActive) {
  const label = makeActive ? '有効化' : '無効化';
  if (!confirm(`この従業員を${label}します。よろしいですか？`)) return;

  const { error } = await supabaseClient.from('employees').update({ is_active: makeActive }).eq('id', id);
  if (error) { alert('エラー: ' + error.message); return; }
  loadEmployees();
}

init();
