let employee = null;

const typeLabel = { paid_leave: '有給休暇', business_trip: '出張' };
const stageLabel = { manager: '部長承認待ち', director: '常務承認待ち', accounting_manager: '経理部長承認待ち', done: '承認完了' };

const APPROVER_ROLES = ['director', 'manager_civil', 'manager_accounting'];

function requiredRoleForStage(stage, department) {
  if (stage === 'manager') return department === 'accounting' ? 'manager_accounting' : 'manager_civil';
  if (stage === 'director') return 'director';
  if (stage === 'accounting_manager') return 'manager_accounting';
  return null;
}

// 出張は、常務の承認の後に経理部長にも回す(経理部の人の出張は、経理部長が最初の部長承認をするので回さない。常務の出張は回す)
function needsAccountingManagerStage(type, applicant) {
  if (type !== 'business_trip') return false;
  return applicant.role === 'director' || applicant.department !== 'accounting';
}

async function viewAttachment(path) {
  const { data, error } = await supabaseClient.storage.from('leave-attachments').createSignedUrl(path, 3600);
  if (error || !data) { alert('添付ファイルを開けませんでした: ' + (error ? error.message : '')); return; }
  window.open(data.signedUrl, '_blank');
}

function attachmentButtonsHtml(paths, label) {
  if (!paths || paths.length === 0) return '';
  return paths.map((p, idx) => `<button class="small" onclick="viewAttachment('${p}')">${label}${paths.length > 1 ? (idx + 1) : ''}</button>`).join(' ');
}

// 承認フェーズ通知メールを呼び出す(失敗しても申請・承認の処理自体は止めない)
async function notifyApprovalStage(requestId) {
  try {
    await supabaseClient.functions.invoke('notify-leave-approval', {
      body: { requestId }
    });
  } catch (e) {
    console.error('通知メールの送信に失敗しました', e);
  }
}

let myTravelRates = null; // { domestic: {daily_allowance, hotel_fee}, outside: {...} } または null(対象外)

async function init() {
  employee = await requireEmployee();
  if (!employee) return;

  if (APPROVER_ROLES.includes(employee.role)) {
    document.getElementById('approval-section').style.display = 'block';
    loadApprovalList();
  }

  await loadMyTravelRates();
  toggleTypeFields();
  loadMyRequests();
}

async function loadMyTravelRates() {
  if (!employee.travel_rate_group_id) { myTravelRates = null; return; }

  const { data, error } = await supabaseClient
    .from('travel_rates')
    .select('zone, daily_allowance, hotel_fee')
    .eq('group_id', employee.travel_rate_group_id);

  if (error || !data) { myTravelRates = null; return; }

  myTravelRates = {};
  data.forEach(r => { myTravelRates[r.zone] = r; });
}

const hotelArrangementLabel = {
  none: '不要',
  self: '自己手配(現金支給)',
  reimbursement: '実費精算(領収書添付・常務の承認要)',
  company: '会社手配(手配依頼をおこなってください)',
  client: '先方手配'
};

function toggleHotelFields() {
  const arrangement = document.getElementById('new-hotel-arrangement').value;
  document.getElementById('hotel-location-field').style.display = arrangement === 'company' ? 'block' : 'none';
}

// 伊豆倉米郎さんがアークコーポレーション宛に申請する場合だけ使う特別レート
const ARK_TRAVEL_RATES = {
  domestic: { daily_allowance: 5500, hotel_fee: 11000 },
  outside: { daily_allowance: 7000, hotel_fee: 13000 }
};

// 日帰り(日数が1日)の日当は、旅費規程・道内道外に関わらず全員一律
const DAY_TRIP_ALLOWANCE = 2500;

function dailyAllowanceFor(rate, days) {
  return Number(days) === 1 ? DAY_TRIP_ALLOWANCE : rate.daily_allowance;
}

function getApplicableTravelRate(zone) {
  const addressee = document.getElementById('new-addressee').value;
  if (addressee === 'アークコーポレーション株式会社' && employee.id === 7) {
    return ARK_TRAVEL_RATES[zone];
  }
  return myTravelRates ? myTravelRates[zone] : null;
}

function updateEstimate() {
  const box = document.getElementById('estimate-box');
  const zone = document.getElementById('new-zone').value;
  const days = Number(document.getElementById('new-days').value) || 0;
  const arrangement = document.getElementById('new-hotel-arrangement').value;

  const rate = getApplicableTravelRate(zone);
  if (!rate) {
    box.textContent = 'この区分の旅費規程が設定されていません。経理にご確認ください。';
    return;
  }

  const nights = Math.max(0, days - 1); // 宿泊数 = 日数 - 1
  const dailyAllowance = dailyAllowanceFor(rate, days);
  const allowanceTotal = dailyAllowance * days;

  let hotelText = '';
  let total = allowanceTotal;
  if (arrangement === 'self') {
    const hotelTotal = rate.hotel_fee * nights;
    hotelText = ` / 宿泊費 ${rate.hotel_fee}円 × ${nights}泊 = ${hotelTotal}円`;
    total += hotelTotal;
  } else if (arrangement === 'reimbursement') {
    hotelText = ' / 宿泊費 実費精算(領収書を確認)';
  } else if (arrangement === 'company' || arrangement === 'client') {
    hotelText = ` / 宿泊費 ${hotelArrangementLabel[arrangement]}(本人への支給なし)`;
  }

  box.textContent = `概算:日当 ${dailyAllowance}円 × ${days}日 = ${allowanceTotal}円` + hotelText +
    ` / 合計 ${total}円(概算です。実費と異なる場合があります)`;
}

function updateDaysFromDates() {
  const start = document.getElementById('new-start').value;
  const end = document.getElementById('new-end').value;
  if (!start || !end) return;

  const startDate = new Date(start + 'T00:00:00');
  const endDate = new Date(end + 'T00:00:00');
  const diffDays = Math.round((endDate - startDate) / 86400000) + 1;

  if (diffDays <= 0) {
    alert('終了日は開始日以降の日付にしてください');
    document.getElementById('new-end').value = '';
    return;
  }

  if (document.getElementById('new-type').value === 'paid_leave') {
    dayDetailsPromise = renderDayDetails();
    return;
  }
  document.getElementById('new-days').value = diffDays;
  updateEstimate();
}

// 有給の日ごとの区分。本人が選んだ区分は、日付を変えて一覧を作り直しても残す
let dayDetailSelections = {};
let dayDetailsPromise = Promise.resolve();
let dayDetailsRenderSeq = 0;

// 開始日〜終了日を1日ずつ並べ、全日・午前休・午後休・対象外を選べるようにする。
// 土日と部署の休日(経理部=祝日、それ以外=会社の休業期間)は、最初は「対象外」にする
async function renderDayDetails() {
  const seq = ++dayDetailsRenderSeq;
  const box = document.getElementById('day-details-box');
  const start = document.getElementById('new-start').value;
  const end = document.getElementById('new-end').value;
  if (document.getElementById('new-type').value !== 'paid_leave' || !start || !end || end < start) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }

  const dates = [];
  for (let d = new Date(start + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    dates.push(d.toISOString().slice(0, 10));
    if (dates.length > 62) {
      box.style.display = 'block';
      box.innerHTML = '<p style="color:#dc2626">期間が長すぎます。2か月以内で申請してください。</p>';
      return;
    }
  }

  let isHoliday;
  if (employee.department === 'accounting') {
    const { data, error } = await supabaseClient.from('holidays').select('date').gte('date', start).lte('date', end);
    if (error) console.error(error);
    const set = new Set((data || []).map(h => h.date));
    isHoliday = d => set.has(d);
  } else {
    const { data, error } = await supabaseClient.from('company_holidays').select('start_date, end_date').lte('start_date', end).gte('end_date', start);
    if (error) console.error(error);
    isHoliday = d => (data || []).some(h => h.start_date <= d && h.end_date >= d);
  }
  if (seq !== dayDetailsRenderSeq) return; // 取得中に日付が変わった場合は、新しいほうに任せる

  const options = [['full', '全日'], ['am', '午前休'], ['pm', '午後休'], ['none', '対象外']];
  const rows = dates.map(d => {
    const holiday = isHoliday(d);
    const selected = dayDetailSelections[d] || (isWeekendDate(d) || holiday ? 'none' : 'full');
    const wd = new Date(d + 'T00:00:00Z').getUTCDay();
    // 日曜と休日は赤、土曜は青
    const dateClass = (wd === 0 || holiday) ? 'day-date-holiday' : wd === 6 ? 'day-date-sat' : '';
    const radiosHtml = options.map(([v, label]) =>
      `<label class="day-option"><input type="radio" class="day-type" name="day-type-${d}" data-date="${d}" value="${v}" ${v === selected ? 'checked' : ''} onchange="onDayTypeChange(this)"><span>${label}</span></label>`
    ).join('');
    return `<div class="day-row"><div class="day-date ${dateClass}">${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}(${['日', '月', '火', '水', '木', '金', '土'][wd]})</div><div class="day-options">${radiosHtml}</div></div>`;
  }).join('');

  box.innerHTML = `${rows}<p id="day-details-total" style="font-weight:bold"></p>`;
  box.style.display = 'block';
  updateDayTotal();
}

function onDayTypeChange(radio) {
  dayDetailSelections[radio.dataset.date] = radio.value;
  updateDayTotal();
}

// 画面の選択から { 'YYYY-MM-DD': 'full'|'am'|'pm' } を作る(対象外の日は含めない)
function collectDayDetails() {
  const details = {};
  document.querySelectorAll('#day-details-box input.day-type:checked').forEach(s => {
    if (s.value !== 'none') details[s.dataset.date] = s.value;
  });
  return details;
}

function sumDayDetails(details) {
  return Object.values(details).reduce((sum, t) => sum + (t === 'full' ? 1 : 0.5), 0);
}

function updateDayTotal() {
  const total = sumDayDetails(collectDayDetails());
  const el = document.getElementById('day-details-total');
  if (el) el.textContent = `合計:${total}日`;
  document.getElementById('new-days').value = total;
}

function toggleTypeFields() {
  const type = document.getElementById('new-type').value;
  const isTrip = type === 'business_trip';
  document.getElementById('trip-fields').style.display = isTrip ? 'block' : 'none';
  document.getElementById('reason-label').textContent = isTrip ? '用件' : '事由(任意)';
  document.getElementById('new-reason').placeholder = isTrip ? '例:○○現場視察の為' : '例:私用の為';
  // 出張は日数の欄、有給は日ごとの区分の一覧を使う
  document.getElementById('days-col').style.display = isTrip ? '' : 'none';
  dayDetailsPromise = renderDayDetails();
  if (isTrip) {
    if (document.getElementById('new-start').value && document.getElementById('new-end').value) updateDaysFromDates();
    else updateEstimate();
  }
}

async function submitRequest() {
  const type = document.getElementById('new-type').value;
  const start = document.getElementById('new-start').value;
  const end = document.getElementById('new-end').value;
  await dayDetailsPromise; // 日ごとの一覧の作成が終わってから読み取る
  const dayDetails = type === 'paid_leave' ? collectDayDetails() : null;
  const days = type === 'paid_leave' ? String(sumDayDetails(dayDetails)) : document.getElementById('new-days').value;
  const reason = document.getElementById('new-reason').value.trim();
  const contact = document.getElementById('new-contact').value.trim();

  // 有給の事由は任意(空なら空文字で保存)。出張の用件は必須
  if (!start || !end || !days || (type === 'business_trip' && !reason)) { alert('必須項目を入力してください'); return; }
  if (end < start) { alert('終了日は開始日以降の日付にしてください'); return; }
  if (type === 'paid_leave' && Number(days) <= 0) { alert('取得する日がありません。日ごとの区分を確認してください(すべて対象外になっています)。'); return; }

  const attachmentFiles =['new-attachment-1', 'new-attachment-2', 'new-attachment-3']
    .map(id => document.getElementById(id).files[0])
    .filter(f => f);

  const payload = {
    employee_id: employee.id,
    type: type,
    start_date: start,
    end_date: end,
    days: Number(days),
    reason: reason,
    contact_phone: contact || null,
    addressee: document.getElementById('new-addressee').value
  };
  if (type === 'paid_leave') payload.day_details = dayDetails;

  if (type === 'business_trip') {
    const destination = document.getElementById('new-destination').value.trim();
    const transportation = Array.from(document.querySelectorAll('#transportation-checkboxes input:checked'))
      .map(cb => cb.value)
      .join('、');
    const hotelArrangement = document.getElementById('new-hotel-arrangement').value;
    const hotelLocation = document.getElementById('new-hotel-location').value.trim();
    const zone = document.getElementById('new-zone').value;

    if (!destination) { alert('行き先を入力してください'); return; }

    payload.destination = destination;
    payload.transportation = transportation || null;
    payload.hotel_arrangement = hotelArrangement;
    payload.hotel_location = hotelArrangement === 'company' ? (hotelLocation || null) : null;
    payload.zone = zone;

    const rate = getApplicableTravelRate(zone);
    if (rate) {
      const nights = Math.max(0, Number(days) - 1);
      const dailyAllowance = dailyAllowanceFor(rate, days);
      payload.daily_allowance = dailyAllowance;
      if (hotelArrangement === 'self') {
        payload.hotel_fee = rate.hotel_fee;
        payload.total_amount = (dailyAllowance * Number(days)) + (rate.hotel_fee * nights);
      } else {
        payload.hotel_fee = 0;
        payload.total_amount = dailyAllowance * Number(days);
      }
    }
  }

  const { data, error } = await supabaseClient.from('leave_requests').insert(payload).select().single();

  if (error) { alert('エラー: ' + error.message); return; }

  if (type === 'business_trip' && attachmentFiles.length > 0) {
    const paths = [];
    for (let i = 0; i < attachmentFiles.length; i++) {
      const file = attachmentFiles[i];
      const safeName = file.name.replace(/[^\w.\-]/g, '_');
      const path = `${employee.id}/${data.id}_${i}_${safeName}`;
      const { error: uploadError } = await supabaseClient.storage.from('leave-attachments').upload(path, file);
      if (uploadError) {
        alert(`添付ファイル(${file.name})のアップロードに失敗しました(申請自体は完了しています): ` + uploadError.message);
      } else {
        paths.push(path);
      }
    }
    if (paths.length > 0) {
      await supabaseClient.from('leave_requests').update({ attachment_paths: paths }).eq('id', data.id);
    }
  }

  if (type === 'business_trip') {
    document.getElementById('new-attachment-1').value = '';
    document.getElementById('new-attachment-2').value = '';
    document.getElementById('new-attachment-3').value = '';
  }

  document.getElementById('new-start').value = '';
  document.getElementById('new-end').value = '';
  document.getElementById('new-days').value = '1';
  dayDetailSelections = {};
  dayDetailsPromise = renderDayDetails();
  document.getElementById('new-reason').value = '';
  document.getElementById('new-contact').value = '';
  document.getElementById('new-destination').value = '';
  document.querySelectorAll('#transportation-checkboxes input:checked').forEach(cb => { cb.checked = false; });
  document.getElementById('new-hotel-arrangement').value = 'none';
  document.getElementById('new-hotel-location').value = '';
  toggleHotelFields();
  document.getElementById('estimate-box').textContent = '';

  await autoSkipIfSelf(data);
  await notifyApprovalStage(data.id);

  loadMyRequests();
  if (document.getElementById('approval-section').style.display === 'block') loadApprovalList();
}

async function autoSkipIfSelf(request) {
  let current = request;

  // 常務(承認フロー最上位、社長は既に除外済み)本人の申請は、承認できる人がいないため
  // 部長段階も含めて全段階を自動で承認済みにする
  if (employee.role === 'director') {
    // 部長は実際には関与していないので manager_approved_by には触れず、常務承認だけ直接記録する
    current = { ...current, current_stage: 'director' };
    current = await advanceStage(current, employee.id, true, employee);
    return;
  }

  let guard = 0;
  while (current.status === 'pending' && guard < 5) {
    guard++;
    const requiredRole = requiredRoleForStage(current.current_stage, employee.department);
    if (requiredRole !== employee.role) break;
    current = await advanceStage(current, employee.id, true, employee);
  }
}

async function loadApprovalList() {
  const { data: items, error } = await supabaseClient
    .from('leave_requests')
    .select('*, employees!leave_requests_employee_id_fkey(name, department)')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });

  if (error) { console.error(error); return; }

  const myApprovals = items.filter(i => isApproverForStage(i));
  document.getElementById('approval-title').style.color = myApprovals.length ? '#dc2626' : '';

  const tbody = document.getElementById('approval-body');
  if (myApprovals.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6">承認待ちの申請はありません</td></tr>';
    return;
  }

  tbody.innerHTML = myApprovals.map(i => {
    let detail = i.reason || '';
    const halfText = halfDaysText(i.day_details);
    if (halfText) detail = `内訳:${halfText}` + (detail ? ` / ${detail}` : '');
    if (i.type === 'business_trip') {
      const zoneLabel = i.zone === 'outside' ? '道外' : '道内';
      const parts = [];
      if (i.destination) parts.push('行き先:' + i.destination);
      if (i.transportation) parts.push('交通:' + i.transportation);
      parts.push('区分:' + zoneLabel);
      const hotelLabel = hotelArrangementLabel[i.hotel_arrangement] || '不要';
      parts.push('ホテル:' + hotelLabel + (i.hotel_arrangement === 'company' && i.hotel_location ? `(${i.hotel_location})` : ''));
      if (i.total_amount != null) parts.push('概算合計:' + i.total_amount + '円');
      parts.push('用件:' + (i.reason || ''));
      detail = parts.join(' / ');
    }
    return `
    <tr>
      <td>${i.employees.name}</td>
      <td>${typeLabel[i.type] || i.type}</td>
      <td>${i.start_date} 〜 ${i.end_date}</td>
      <td>${i.days}</td>
      <td>${detail} ${attachmentButtonsHtml(i.attachment_paths, '添付を見る')}</td>
      <td>
        <button class="small" onclick="approveRequest(${i.id})">承認</button>
        <button class="small" style="background:#dc2626" onclick="rejectRequest(${i.id})">却下</button>
      </td>
    </tr>
  `;
  }).join('');
}

function isApproverForStage(item) {
  const requiredRole = requiredRoleForStage(item.current_stage, item.employees.department);
  return employee.role === requiredRole;
}

// applicant: 申請者の { department, role }(出張で経理部長にも回すかの判定に使う)
async function advanceStage(request, approverId, isSkip, applicant) {
  const updates = {};
  const now = new Date().toISOString();

  if (request.current_stage === 'manager') {
    updates.manager_approved_by = approverId;
    updates.manager_approved_at = now;
    updates.current_stage = 'director';
  } else if (request.current_stage === 'director') {
    updates.director_approved_by = approverId;
    updates.director_approved_at = now;
    if (needsAccountingManagerStage(request.type, applicant)) {
      updates.current_stage = 'accounting_manager';
    } else {
      updates.current_stage = 'done';
      updates.status = 'approved';
    }
  } else if (request.current_stage === 'accounting_manager') {
    updates.accounting_manager_approved_by = approverId;
    updates.accounting_manager_approved_at = now;
    updates.current_stage = 'done';
    updates.status = 'approved';
  }

  const { data, error } = await supabaseClient
    .from('leave_requests')
    .update(updates)
    .eq('id', request.id)
    .select()
    .single();

  if (error) { alert('エラー(承認処理): ' + error.message); return request; }

  if (data.status === 'approved') {
    await reflectToSchedule(data);
    if (data.type === 'paid_leave') {
      await deductPaidLeaveBalance(data.employee_id, data.days);
    }
  }

  return data;
}

async function deductPaidLeaveBalance(employeeId, days) {
  const { data: emp } = await supabaseClient
    .from('employees')
    .select('paid_leave_balance')
    .eq('id', employeeId)
    .single();

  if (!emp) return;

  const newBalance = Number(emp.paid_leave_balance) - Number(days);
  await supabaseClient
    .from('employees')
    .update({ paid_leave_balance: newBalance })
    .eq('id', employeeId);
}

async function reflectToSchedule(request) {
  const scheduleType = request.type === 'paid_leave' ? 'paid_leave' : 'business_trip';
  let title = request.type === 'paid_leave' ? '有給休暇' : '出張';
  if (request.type === 'business_trip' && request.destination) {
    title = `出張(${request.destination})`;
  }

  // 日ごとの区分がある有給は、区分が同じで日付が続く分ごとに予定を分ける(対象外の日は予定を作らない)
  const segments = request.type === 'paid_leave' && request.day_details
    ? paidLeaveScheduleSegments(request.day_details)
    : [{ start: request.start_date, end: request.end_date, title }];

  const { error } = await supabaseClient.from('schedules').insert(segments.map(s => ({
    employee_id: request.employee_id,
    date: s.start,
    end_date: s.end !== s.start ? s.end : null,
    type: scheduleType,
    title: s.title,
    leave_request_id: request.id
  })));

  if (error) { alert('エラー(スケジュール登録): ' + error.message); }
}

function paidLeaveScheduleSegments(dayDetails) {
  const titles = { full: '有給休暇', am: '午前休', pm: '午後休' };
  const nextDay = d => {
    const x = new Date(d + 'T00:00:00Z');
    x.setUTCDate(x.getUTCDate() + 1);
    return x.toISOString().slice(0, 10);
  };
  const segments = [];
  Object.keys(dayDetails).sort().forEach(date => {
    const type = dayDetails[date];
    const last = segments[segments.length - 1];
    if (last && last.type === type && nextDay(last.end) === date) last.end = date;
    else segments.push({ type, start: date, end: date, title: titles[type] });
  });
  return segments;
}

async function approveRequest(id) {
  const { data: request, error } = await supabaseClient
    .from('leave_requests')
    .select('*, employees!leave_requests_employee_id_fkey(name, department, role)')
    .eq('id', id)
    .single();
  if (error) { alert('エラー: ' + error.message); return; }

  if (request.status !== 'pending') {
    alert('この申請はすでに処理済みです。画面を更新します。');
    loadApprovalList();
    return;
  }

  const requiredRole = requiredRoleForStage(request.current_stage, request.employees.department);
  if (employee.role !== requiredRole) {
    alert('この段階の承認権限がありません(すでに他の方が承認済みか、承認段階が進んでいる可能性があります)。画面を更新します。');
    loadApprovalList();
    return;
  }

  let current = await advanceStage(request, employee.id, false, request.employees);

  let guard = 0;
  while (current.status === 'pending' && guard < 5) {
    guard++;
    const nextRequiredRole = requiredRoleForStage(current.current_stage, request.employees.department);
    if (nextRequiredRole !== request.employees.role) break;
    current = await advanceStage(current, request.employee_id, true, request.employees);
  }

  await notifyApprovalStage(id);

  loadApprovalList();
}

async function rejectRequest(id) {
  if (!confirm('却下しますか？')) return;
  const { error } = await supabaseClient.from('leave_requests').update({
    status: 'rejected',
    rejected_by: employee.id,
    rejected_at: new Date().toISOString()
  }).eq('id', id);

  if (error) { alert('エラー: ' + error.message); return; }
  loadApprovalList();
}

async function loadMyRequests() {
  const { data: items, error } = await supabaseClient
    .from('leave_requests')
    .select('*')
    .eq('employee_id', employee.id)
    .order('created_at', { ascending: false });

  if (error) { console.error(error); return; }

  const tbody = document.getElementById('my-requests-body');
  if (items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6">申請はまだありません</td></tr>';
    return;
  }

  tbody.innerHTML = items.map(i => {
    let statusText;
    if (i.status === 'rejected') statusText = '却下';
    else if (i.status === 'approved') statusText = `承認完了 <a href="document.html?id=${i.id}" target="_blank">書類を見る</a>`;
    else statusText = stageLabel[i.current_stage] || i.current_stage;

    const canCancel = i.status === 'pending' && !i.manager_approved_by;
    const canDelete = i.status === 'rejected';
    let cancelCell = '-';
    if (canCancel) cancelCell = `<button class="small" style="background:#dc2626" onclick="cancelMyRequest(${i.id})">取り消し</button>`;
    else if (canDelete) cancelCell = `<button class="small" style="background:#dc2626" onclick="cancelMyRequest(${i.id}, true)">削除</button>`;

    const attachmentCell = attachmentButtonsHtml(i.attachment_paths, '見る') || '-';

    return `<tr>
      <td>${typeLabel[i.type] || i.type}</td>
      <td>${i.start_date} 〜 ${i.end_date}</td>
      <td>${i.days}${halfDaysText(i.day_details) ? `<div style="font-size:12px; color:#6b7280">${halfDaysText(i.day_details)}</div>` : ''}</td>
      <td>${statusText}</td>
      <td>${attachmentCell}</td>
      <td>${cancelCell}</td>
    </tr>`;
  }).join('');
}

async function cancelMyRequest(id, isDelete) {
  const message = isDelete ? 'この却下された申請を削除しますか？' : 'この申請を取り消しますか？';
  if (!confirm(message)) return;
  const { error } = await supabaseClient.from('leave_requests').delete().eq('id', id);
  if (error) { alert('エラー: ' + error.message + '(すでに承認が始まっている場合は取り消せません)'); return; }
  loadMyRequests();
}

init();
