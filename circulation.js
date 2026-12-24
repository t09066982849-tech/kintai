// 書類の回覧
// 表への書き込みは、すべてDB側の関数(rpc)を通す。順番の管理と権限の確認はDB側で行う。
let employee = null;
let people = [];
let route = [];
let circulations = [];
let savedRoutes = [];

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const TEST_EMPLOYEE_ID = 33;
const circStatusLabel = { circulating: '回覧中', completed: '完了', returned: '差し戻し', cancelled: '取り下げ' };
const stepStatusLabel = { waiting: '順番待ち', current: '押印待ち', done: '回覧済', returned: '差し戻し', skipped: '飛ばし' };

// 利用者が入力した文字を画面(innerHTML)に出すときの無害化
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 印に入れる名前(姓。伊豆倉姓は区別のためフルネーム)
function sealName(fullName) {
  if (!fullName) return '';
  return fullName.startsWith('伊豆倉') ? fullName : fullName.split(' ')[0].split('　')[0];
}

function jstDateTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function jstMonthDay(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' });
}

async function init() {
  employee = await requireEmployee();
  if (!employee) return;

  const { data, error } = await supabaseClient
    .from('employees')
    .select('id, name')
    .eq('is_active', true)
    .order('id');
  if (error) console.error(error);
  people = (data || []).filter(p => p.id !== TEST_EMPLOYEE_ID);

  renderRoute();
  loadSavedRoutes();
  loadCirculations();
}

/* ---- 保存したルート(自分専用) ---- */

async function loadSavedRoutes() {
  const { data, error } = await supabaseClient.from('circulation_routes').select('id, name, route').order('name');
  if (error) console.error(error);
  savedRoutes = data || [];
  const select = document.getElementById('saved-route');
  const first = savedRoutes.length ? '— 選ぶと下のルートに入ります —' : '(まだ保存したルートはありません)';
  select.innerHTML = `<option value="">${first}</option>` + savedRoutes.map(r => {
    const names = r.route.map(id => sealName(personName(id)) || '(退職など)').join(' → ');
    return `<option value="${r.id}">${esc(r.name)}:${esc(names)}</option>`;
  }).join('');
}

function selectedSavedRoute() {
  const id = Number(document.getElementById('saved-route').value);
  return savedRoutes.find(r => r.id === id);
}

function applySavedRoute() {
  const saved = selectedSavedRoute();
  if (!saved) return;
  // 保存した後に退職などで選べなくなった人は外して入れる
  const valid = saved.route.filter(id => people.some(p => p.id === id));
  route = valid;
  renderRoute();
  document.getElementById('save-route-name').value = saved.name;
  if (valid.length < saved.route.length) {
    alert(`退職などで指定できない人が${saved.route.length - valid.length}人いたので、外して入れました。ルートを確認してください。`);
  }
}

async function deleteSavedRoute() {
  const saved = selectedSavedRoute();
  if (!saved) { alert('削除する保存ルートを選んでください'); return; }
  if (!confirm(`保存したルート「${saved.name}」を削除します。よろしいですか?`)) return;
  const { data, error } = await supabaseClient.from('circulation_routes').delete().eq('id', saved.id).select();
  if (error || !data || data.length === 0) alert('削除できませんでした: ' + (error ? error.message : ''));
  loadSavedRoutes();
}

function onSaveRouteToggle() {
  const checked = document.getElementById('save-route').checked;
  const input = document.getElementById('save-route-name');
  input.style.display = checked ? '' : 'none';
  if (checked && !input.value.trim()) input.value = document.getElementById('new-title').value.trim();
}

async function loadCirculations() {
  const { data, error } = await supabaseClient
    .from('circulations')
    .select('*, creator:employees!circulations_created_by_fkey(name), circulation_steps(id, step_order, employee_id, status, comment, marks, proxy_log, acted_at, acted_by, signer:employees!circulation_steps_employee_id_fkey(name), actor:employees!circulation_steps_acted_by_fkey(name))')
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) {
    console.error(error);
    document.getElementById('circ-error').textContent = '回覧のデータを読み込めませんでした(準備中の可能性があります): ' + error.message;
    return;
  }
  document.getElementById('circ-error').textContent = '';
  circulations = data.map(c => ({ ...c, steps: (c.circulation_steps || []).slice().sort((a, b) => a.step_order - b.step_order) }));

  const myTurn = circulations.filter(isMyTurn);
  const ongoing = circulations.filter(c => c.status === 'circulating' && !isMyTurn(c));
  const finished = circulations.filter(c => c.status !== 'circulating');

  document.getElementById('my-turn-title').style.color = myTurn.length ? '#dc2626' : '';
  document.getElementById('my-turn-list').innerHTML = cardsHtml(myTurn, '押印待ちの書類はありません', true);
  document.getElementById('ongoing-list').innerHTML = cardsHtml(ongoing, '回覧中の書類はありません');
  document.getElementById('finished-list').innerHTML = cardsHtml(finished.slice(0, 50), '終了した回覧はありません');
}

// ハンコを持つ人の一覧(出した人+回覧済の人)。出した人はルートの外でもハンコを持てるので、idを'creator'として同じ形で扱う
function sealSteps(c) {
  const creator = { id: 'creator', employee_id: c.created_by, status: 'done', signer: c.creator, marks: c.creator_marks || [], proxy_log: c.creator_proxy_log || [] };
  return [creator, ...c.steps.filter(s => s.status === 'done')];
}

// 代理で押した記録
function proxyLogHtml(log) {
  return (log || []).map(l => `<div class="circ-card-meta">(ハンコ${Number(l.count)}個は${esc(l.by_name)}が${jstDateTime(l.at)}に代理で押印)</div>`).join('');
}

function currentStep(c) {
  return c.steps.find(s => s.status === 'current');
}

function isMyTurn(c) {
  const s = currentStep(c);
  return c.status === 'circulating' && !!s && s.employee_id === employee.id;
}

function chipsHtml(c) {
  return c.steps.map(s => {
    const mark = s.status === 'done' ? '✓ ' : s.status === 'returned' ? '× ' : s.status === 'skipped' ? '− ' : '';
    return `<span class="circ-chip circ-chip-${s.status}">${mark}${esc(sealName(s.signer ? s.signer.name : ''))}</span>`;
  }).join('<span class="circ-arrow">→</span>');
}

function cardsHtml(list, emptyText, highlight) {
  if (list.length === 0) return `<p style="color:#6b7280; font-size:14px;">${emptyText}</p>`;
  return list.map(c => `
    <div class="circ-card ${highlight ? 'circ-card-turn' : ''}">
      <div class="circ-card-title">${esc(c.title)}</div>
      <div class="circ-card-meta">${esc(c.creator ? c.creator.name : '')} ・ ${jstDateTime(c.created_at)} ・ ${circStatusLabel[c.status]}</div>
      <div class="circ-chips">${chipsHtml(c)}</div>
      <button class="small" onclick="openDetail(${c.id})">開く</button>
    </div>`).join('');
}

/* ---- 新規回覧 ---- */

function pickNewFile(n) {
  document.getElementById(`new-file-${n}`).click();
}

// ファイル名を表示し、ファイルを選んでいる欄にだけ「外す」を出す
function updateFileRow(n) {
  const input = document.getElementById(`new-file-${n}`);
  let file = input.files[0];
  // PDF以外は選んだ時点で知らせて、欄を空に戻す
  if (file && file.type !== 'application/pdf') {
    alert(`「${file.name}」はPDFではないため、添付できません`);
    input.value = '';
    file = null;
  }
  document.getElementById(`file-name-${n}`).textContent = file ? file.name : '選択されていません';
  document.getElementById(`clear-file-${n}`).style.display = file ? '' : 'none';
}

function clearNewFile(n) {
  document.getElementById(`new-file-${n}`).value = '';
  updateFileRow(n);
}

// ドロップされたPDFを、空いている欄に順に入れる
function addDroppedFiles(list) {
  const empty = [1, 2, 3].filter(n => document.getElementById(`new-file-${n}`).files.length === 0);
  const skipped = [];
  Array.from(list).forEach(file => {
    if (file.type !== 'application/pdf') { skipped.push(`${file.name}(PDFではありません)`); return; }
    if (file.size > MAX_FILE_BYTES) { skipped.push(`${file.name}(10MBを超えています)`); return; }
    const n = empty.shift();
    if (!n) { skipped.push(`${file.name}(添付は3件までです)`); return; }
    const data = new DataTransfer();
    data.items.add(file);
    document.getElementById(`new-file-${n}`).files = data.files;
    updateFileRow(n);
  });
  if (skipped.length) alert(`次のファイルは入れていません。\n${skipped.join('\n')}`);
}

function setupFileDrop() {
  const zone = document.getElementById('file-drop');
  const hasFiles = e => Array.from(e.dataTransfer.types).includes('Files');
  // 枠の外に落としても、ブラウザがPDFを開いて画面が切り替わらないようにする
  window.addEventListener('dragover', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const inside = zone.contains(e.target);
    e.dataTransfer.dropEffect = inside ? 'copy' : 'none';
    zone.classList.toggle('over', inside);
  });
  window.addEventListener('dragleave', e => {
    if (!e.relatedTarget) zone.classList.remove('over');
  });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    zone.classList.remove('over');
    if (zone.contains(e.target)) addDroppedFiles(e.dataTransfer.files);
  });
}
setupFileDrop();

const MAX_ROUTE = 30; // DB側の上限と同じ

// 名前をタップした順にルートへ入れる。もう一度タップすると外す
function toggleRoutePerson(id) {
  const at = route.indexOf(id);
  if (at >= 0) {
    route.splice(at, 1);
  } else {
    if (route.length >= MAX_ROUTE) { alert(`回覧ルートは${MAX_ROUTE}人までです`); return; }
    route.push(id);
  }
  renderRoute();
}

function renderPicker() {
  document.getElementById('route-picker').innerHTML = people.map(p => {
    const at = route.indexOf(p.id);
    return `<span class="circ-person ${at >= 0 ? 'selected' : ''}" onclick="toggleRoutePerson(${p.id})">${at >= 0 ? `<b>${at + 1}</b>` : ''}${esc(p.name)}</span>`;
  }).join('');
}

function moveRoute(index, diff) {
  const to = index + diff;
  if (to < 0 || to >= route.length) return;
  [route[index], route[to]] = [route[to], route[index]];
  renderRoute();
}

function removeRoute(index) {
  route.splice(index, 1);
  renderRoute();
}

function personName(id) {
  const p = people.find(x => x.id === id);
  return p ? p.name : '';
}

function renderRoute() {
  renderPicker();
  const el = document.getElementById('route-list');
  if (route.length === 0) { el.innerHTML = '<p style="color:#6b7280; font-size:14px;">まだ誰も入っていません</p>'; return; }
  // 並べ替えのボタンは続けて押せるよう、button ではなく span にする(全画面共通の連打防止の対象外)
  el.innerHTML = route.map((id, i) => `
    <div class="circ-route-row">
      <span class="circ-route-no">${i + 1}</span>
      <span class="circ-route-name">${esc(personName(id))}</span>
      <span class="circ-route-btn" onclick="moveRoute(${i}, -1)">↑</span>
      <span class="circ-route-btn" onclick="moveRoute(${i}, 1)">↓</span>
      <span class="circ-route-btn" onclick="removeRoute(${i})">✕</span>
    </div>`).join('');
}

async function createCirculation() {
  const title = document.getElementById('new-title').value.trim();
  const note = document.getElementById('new-note').value.trim();
  const files = [1, 2, 3].map(n => document.getElementById(`new-file-${n}`).files[0]).filter(Boolean);

  if (!title) { alert('件名を入力してください'); return; }
  if (files.length === 0) { alert('PDFを添付してください'); return; }
  if (files.some(f => f.type !== 'application/pdf')) { alert('添付できるのはPDFだけです'); return; }
  if (files.some(f => f.size > MAX_FILE_BYTES)) { alert('1件10MBまでです'); return; }
  if (route.length === 0) { alert('回覧ルートを指定してください'); return; }
  // 保護されたPDFは、後で押印済みPDFを作れないので先に知らせる
  for (const f of files) {
    try {
      await PDFLib.PDFDocument.load(await f.arrayBuffer());
    } catch (e) {
      if (!confirm(`「${f.name}」は保護されたPDFなどのため、ハンコを重ねたPDFをダウンロードできません。このまま回覧しますか?`)) return;
    }
  }
  const saveRoute = document.getElementById('save-route').checked;
  const routeName = document.getElementById('save-route-name').value.trim() || title;
  const sameName = saveRoute && savedRoutes.find(r => r.name === routeName);
  if (sameName && !confirm(`保存したルート「${routeName}」がすでにあります。今のルートで上書きしますか?\n(キャンセルすると、回覧も始めません。ルート名を変えてください)`)) return;
  if (!confirm(`次の順で回覧を始めます。\n${route.map((id, i) => `${i + 1}. ${personName(id)}`).join('\n')}\n\nよろしいですか?`)) return;

  if (!(await ensureSession())) return;
  const { data: { user } } = await supabaseClient.auth.getUser();

  showLoadingOverlay();
  const folder = `${user.id}/${Date.now()}`;
  const uploaded = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const path = `${folder}/${i}_${files[i].name.replace(/[^\w.\-]/g, '_')}`;
      const { error } = await supabaseClient.storage.from('circulations').upload(path, files[i], { contentType: 'application/pdf' });
      if (error) throw new Error(`添付ファイル(${files[i].name})のアップロードに失敗しました: ${error.message}`);
      uploaded.push({ path, name: files[i].name, size: files[i].size });
    }
    const { data: newId, error } = await supabaseClient.rpc('create_circulation', { p_title: title, p_note: note, p_files: uploaded, p_route: route });
    if (error) throw new Error(error.message);
    notifyCirculation(newId);
  } catch (e) {
    // 途中で失敗したら、アップロードしたファイルを残さない
    if (uploaded.length) await supabaseClient.storage.from('circulations').remove(uploaded.map(f => f.path));
    hideLoadingOverlay();
    alert('エラー: ' + e.message);
    return;
  }
  if (saveRoute) {
    const { error } = await supabaseClient.from('circulation_routes').upsert(
      { owner_id: employee.id, name: routeName, route: route.slice(), updated_at: new Date().toISOString() },
      { onConflict: 'owner_id,name' }
    );
    if (error) alert('回覧は始めましたが、ルートの保存に失敗しました: ' + error.message);
  }
  hideLoadingOverlay();

  document.getElementById('save-route').checked = false;
  document.getElementById('save-route-name').value = '';
  onSaveRouteToggle();
  loadSavedRoutes();
  document.getElementById('new-title').value = '';
  document.getElementById('new-note').value = '';
  [1, 2, 3].forEach(clearNewFile);
  route = [];
  renderRoute();
  alert('回覧を始めました。');
  loadCirculations();
}

/* ---- 詳細・押印 ---- */

// 詳細の印に入れる名前。4文字以上は、丸からはみ出さないように2行に分ける(伊豆倉姓は姓と名で分ける)
function stampNameHtml(fullName) {
  const name = sealName(fullName);
  const chars = Array.from(name.replace(/[\s　]/g, ''));
  if (chars.length <= 3) return `<span>${esc(name)}</span>`;
  const first = name.startsWith('伊豆倉') ? 3 : Math.ceil(chars.length / 2);
  return `<span class="circ-stamp-long">${esc(chars.slice(0, first).join(''))}<br>${esc(chars.slice(first).join(''))}</span>`;
}

function stampHtml(step) {
  if (step.status === 'done') return `<div class="circ-stamp">${stampNameHtml(step.signer ? step.signer.name : '')}<small>${jstMonthDay(step.acted_at)}</small></div>`;
  return `<span class="circ-chip circ-chip-${step.status}">${stepStatusLabel[step.status]}</span>`;
}

function openDetail(id) {
  const c = circulations.find(x => x.id === id);
  if (!c) return;
  const mine = isMyTurn(c);
  const canManage = c.status === 'circulating' && (c.created_by === employee.id || employee.is_admin);

  const fileNames = (c.files || []).map(f => `<div class="circ-card-meta">添付:${esc(f.name)}</div>`).join('');
  const rows = c.steps.map(s => {
    const skippedBy = s.status === 'skipped' && s.actor ? `<div class="circ-card-meta">${esc(s.actor.name)}が飛ばしました(${jstDateTime(s.acted_at)})</div>` : '';
    const when = (s.status === 'done' || s.status === 'returned') ? `<div class="circ-card-meta">${jstDateTime(s.acted_at)}</div>` : '';
    return `<tr><td>${s.step_order}</td><td>${esc(s.signer ? s.signer.name : '')}</td><td>${stampHtml(s)}</td><td style="text-align:left">${esc(s.comment || '')}${when}${skippedBy}${proxyLogHtml(s.proxy_log)}</td></tr>`;
  }).join('');

  let actions = '';
  if (mine) {
    actions += `
      <label>差し戻す場合の理由</label>
      <textarea id="act-comment" rows="2"></textarea>
      <button style="background:#dc2626" onclick="returnCirculation(${c.id})">差し戻し</button>`;
  }
  if (canManage) {
    const s = currentStep(c);
    actions += `
      <button style="background:#6b7280" onclick="skipStep(${c.id})">${esc(s && s.signer ? s.signer.name : '')}さんを飛ばして次へ</button>
      <button style="background:#9ca3af" onclick="cancelCirculation(${c.id})">この回覧を取り下げる</button>`;
  }
  if (c.status === 'completed') {
    actions += c.files.map((f, i) => `<button onclick="downloadStamped(${c.id}, ${i})">押印済みPDFをダウンロード${c.files.length > 1 ? `:${esc(f.name)}` : ''}</button>`).join('');
  }
  // 削除できるのは、管理者か、回覧が終わった書類を出した人
  if (employee.is_admin) actions += `<button style="background:#dc2626" onclick="deleteCirculation(${c.id})">削除(管理者)</button>`;
  else if (c.created_by === employee.id && c.status !== 'circulating') actions += `<button style="background:#dc2626" onclick="deleteCirculation(${c.id})">この回覧を削除する</button>`;

  document.getElementById('circ-detail').innerHTML = `
    <h3>${esc(c.title)}</h3>
    <p class="circ-card-meta">${circStatusLabel[c.status]} ・ 出した人:${esc(c.creator ? c.creator.name : '')} ・ ${jstDateTime(c.created_at)}</p>
    ${c.creator_proxy_log && c.creator_proxy_log.length ? `<div class="circ-card-meta">出した人のハンコ:</div>${proxyLogHtml(c.creator_proxy_log)}` : ''}
    ${c.note ? `<p style="white-space:pre-wrap">${esc(c.note)}</p>` : ''}
    ${fileNames}
    <button onclick="openViewer(${c.id})">${mine ? '書類を開いて押印する' : '書類を見る'}</button>
    <table><thead><tr><th>順</th><th>氏名</th><th>印</th><th>コメント</th></tr></thead><tbody>${rows}</tbody></table>
    ${actions}`;
  document.getElementById('circ-modal-bg').style.display = 'flex';
}

function closeDetail() {
  document.getElementById('circ-modal-bg').style.display = 'none';
}

async function openCircFile(id, index) {
  const c = circulations.find(x => x.id === id);
  if (!c) return;
  const { data, error } = await supabaseClient.storage.from('circulations').createSignedUrl(c.files[index].path, 3600);
  if (error || !data) { alert('添付ファイルを開けませんでした: ' + (error ? error.message : '')); return; }
  window.open(data.signedUrl, '_blank');
}

// 通知メールを送る(宛先はDB側の回覧の状態から決まる。失敗しても回覧は止めない)
function notifyCirculation(id) {
  supabaseClient.functions.invoke('notify-circulation', { body: { circulation_id: id } })
    .then(({ error }) => { if (error) console.error('通知メールの送信に失敗しました', error); })
    .catch(e => console.error('通知メールの送信に失敗しました', e));
}

async function callCirculation(fn, params, doneMessage, notify) {
  if (!(await ensureSession())) return;
  showLoadingOverlay();
  const { error } = await supabaseClient.rpc(fn, params);
  hideLoadingOverlay();
  if (error) alert('エラー: ' + error.message);
  else {
    if (notify) notifyCirculation(params.p_id);
    if (doneMessage) alert(doneMessage);
  }
  closeDetail();
  loadCirculations();
}

function returnCirculation(id) {
  const comment = document.getElementById('act-comment').value.trim();
  if (!comment) { alert('差し戻しの理由を、コメント欄に入力してください'); return; }
  if (!confirm('出した人に差し戻します。この回覧はここで終了します。よろしいですか?')) return;
  callCirculation('return_circulation', { p_id: id, p_comment: comment }, '差し戻しました。', true);
}

function skipStep(id) {
  if (!confirm('今の順番の人を飛ばして、次の人に回します。よろしいですか?')) return;
  callCirculation('skip_circulation_step', { p_id: id }, null, true);
}

function cancelCirculation(id) {
  if (!confirm('この回覧を取り下げます。よろしいですか?')) return;
  callCirculation('cancel_circulation', { p_id: id });
}

async function deleteCirculation(id) {
  const c = circulations.find(x => x.id === id);
  if (!c) return;
  const warning = c.status === 'completed' ? '押印済みPDFはダウンロードしましたか?\n' : '';
  if (!confirm(`「${c.title}」を削除します。\n${warning}添付ファイルも消え、ほかの人も見られなくなり、元に戻せません。よろしいですか?`)) return;
  if (!(await ensureSession())) return;
  showLoadingOverlay();
  const { error } = await supabaseClient.rpc('delete_circulation', { p_id: id });
  if (!error) {
    const { error: fileError } = await supabaseClient.storage.from('circulations').remove((c.files || []).map(f => f.path));
    if (fileError) alert('回覧は削除しましたが、添付ファイルを消せませんでした: ' + fileError.message);
  }
  hideLoadingOverlay();
  if (error) alert('エラー: ' + error.message);
  closeDetail();
  loadCirculations();
}

/* ---- ハンコ ---- */

const PT_PER_MM = 72 / 25.4;
const MAX_MARKS = 100;
const sealImages = new Map();

// 名前だけの丸印を画像にする(画面とPDFで同じ画像を使う)
function sealDataUrl(fullName) {
  const name = sealName(fullName);
  if (sealImages.has(name)) return sealImages.get(name);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 300;
  const ctx = canvas.getContext('2d');
  ctx.strokeStyle = ctx.fillStyle = '#c0261c';
  ctx.lineWidth = 14;
  ctx.beginPath();
  ctx.arc(150, 150, 140, 0, Math.PI * 2);
  ctx.stroke();

  // 縦書き。長い名前は2列にする(右の列から読む)
  const chars = Array.from(name.replace(/[\s　]/g, ''));
  let columns = [chars];
  if (chars.length > 3) {
    const first = name.startsWith('伊豆倉') ? 3 : Math.ceil(chars.length / 2);
    columns = [chars.slice(0, first), chars.slice(first)];
  }
  const longest = Math.max(...columns.map(col => col.length));
  const size = columns.length === 1 ? [0, 160, 108, 78][longest] : Math.min(72, Math.floor(210 / longest));
  ctx.font = `bold ${size}px "Yu Mincho", "YuMincho", "Hiragino Mincho ProN", "Noto Serif JP", serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  columns.forEach((col, i) => {
    const x = columns.length === 1 ? 150 : 150 + (i === 0 ? 1 : -1) * size * 0.55;
    col.forEach((ch, j) => ctx.fillText(ch, x, 150 - (col.length - 1) * size / 2 + j * size));
  });

  const url = canvas.toDataURL('image/png');
  sealImages.set(name, url);
  return url;
}

/* ---- 書類の表示 ---- */

const PDFJS_BASE = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38';
const ZOOM_STEPS = [1, 1.5, 2, 3];
const fileCache = new Map();  // 保存場所 → ファイル(何度もダウンロードしないため)
const pendingMarks = {};      // 回覧id → 確定前のハンコ(閉じても画面を開いている間は残る)
const seenFiles = {};         // 回覧id → 開いたことのあるファイルの番号
const fileNo = i => ['①', '②', '③'][i] || '';
let pdfjsPromise = null;
let viewer = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(`${PDFJS_BASE}/legacy/build/pdf.min.mjs`).then(lib => {
      lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/legacy/build/pdf.worker.min.mjs`;
      return lib;
    });
    pdfjsPromise.catch(() => { pdfjsPromise = null; });
  }
  return pdfjsPromise;
}

async function fetchCircFile(path) {
  if (!fileCache.has(path)) {
    const { data, error } = await supabaseClient.storage.from('circulations').download(path);
    if (error) throw new Error(error.message);
    fileCache.set(path, data);
  }
  return fileCache.get(path);
}

function savedStampMm() {
  const mm = Number(localStorage.getItem('circStampMm'));
  return mm >= 6 && mm <= 40 ? mm : 12;
}

async function openViewer(id) {
  const c = circulations.find(x => x.id === id);
  if (!c) return;
  closeViewer();
  const current = viewer = { id, canStamp: isMyTurn(c), zoom: 0, pages: [], selected: -1, adminSel: null, proxyStepId: null, proxyMarks: [], observer: null, file: 0, docs: [], scroll: [] };
  if (viewer.canStamp && !pendingMarks[id]) pendingMarks[id] = [];
  if (!seenFiles[id]) seenFiles[id] = new Set();
  seenFiles[id].add(0);

  // 添付が2件以上のときは、タブで1件ずつ表示する
  const tabsEl = document.getElementById('viewer-tabs');
  tabsEl.innerHTML = c.files.map((f, i) => `<span class="viewer-tab ${i === 0 ? 'active' : ''}" onclick="showViewerFile(${i})">${fileNo(i)}${esc(f.name)}</span>`).join('');
  tabsEl.style.display = c.files.length > 1 ? 'flex' : 'none';

  const pagesEl = document.getElementById('viewer-pages');
  document.getElementById('viewer-title').textContent = c.title;
  document.getElementById('viewer-zoom').textContent = '100%';
  document.getElementById('viewer-comment').value = '';
  document.getElementById('stamp-size').value = savedStampMm();
  document.getElementById('stamp-size-label').textContent = `${savedStampMm()}mm`;
  document.getElementById('viewer').style.display = 'flex';
  document.body.style.overflow = 'hidden';
  fillProxySelect(c);
  updateViewerTools();
  updateAdminTools();

  // 画面に近いページだけ描く
  current.observer = new IntersectionObserver(entries => {
    entries.filter(e => e.isIntersecting).forEach(e => {
      const info = current.pages.find(p => p.el === e.target);
      if (info) renderPage(info);
    });
  }, { root: pagesEl, rootMargin: '600px 0px' });

  pagesEl.innerHTML = '<p class="viewer-msg">読み込んでいます…</p>';
  let pdfjs;
  try {
    pdfjs = await loadPdfjs();
  } catch (e) {
    console.error(e);
  }
  if (viewer !== current) return;
  pagesEl.innerHTML = '';

  // 読み込み中でもタブを切り替えられるように、先にファイルごとの入れ物を作る
  current.docs = c.files.map((file, f) => {
    const wrap = document.createElement('div');
    wrap.style.display = f === current.file ? '' : 'none';
    wrap.innerHTML = `<div class="viewer-file"><span>${esc(file.name)}</span><span class="circ-route-btn" onclick="openCircFile(${c.id}, ${f})">原本を開く</span></div><div></div>`;
    pagesEl.appendChild(wrap);
    return wrap;
  });

  for (let f = 0; f < c.files.length; f++) {
    const box = current.docs[f].lastElementChild;
    try {
      if (!pdfjs) throw new Error('表示の部品を読み込めませんでした');
      const blob = await fetchCircFile(c.files[f].path);
      const doc = await pdfjs.getDocument({
        data: new Uint8Array(await blob.arrayBuffer()),
        cMapUrl: `${PDFJS_BASE}/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${PDFJS_BASE}/standard_fonts/`,
        isEvalSupported: false
      }).promise;
      for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        if (viewer !== current) return;
        const base = page.getViewport({ scale: 1 });
        const el = document.createElement('div');
        el.className = 'viewer-page';
        el.style.aspectRatio = `${base.width} / ${base.height}`;
        const info = { el, page, f, p: p - 1, width: base.width, height: base.height, renderedWidth: 0 };
        setPageWidth(info);
        el.addEventListener('click', e => placeMark(info, e));
        box.appendChild(el);
        current.pages.push(info);
        current.observer.observe(el);
      }
      drawMarks();
    } catch (e) {
      console.error(e);
      if (viewer !== current) return;
      box.innerHTML = '<p class="viewer-msg">このファイルは画面に表示できません(パスワード保護などの可能性があります)。「原本を開く」で確認してください。</p>';
    }
  }
}

function showViewerFile(index) {
  if (!viewer || index === viewer.file) return;
  const pagesEl = document.getElementById('viewer-pages');
  viewer.scroll[viewer.file] = pagesEl.scrollTop;
  viewer.file = index;
  viewer.docs.forEach((wrap, i) => { wrap.style.display = i === index ? '' : 'none'; });
  document.querySelectorAll('.viewer-tab').forEach((tab, i) => tab.classList.toggle('active', i === index));
  pagesEl.scrollTop = viewer.scroll[index] || 0;
  seenFiles[viewer.id].add(index);
  // 見えていないファイルのハンコを誤って消さないように、選択を外す
  viewer.selected = -1;
  drawMarks();
  updateViewerTools();
}

function closeViewer() {
  if (viewer && viewer.observer) viewer.observer.disconnect();
  viewer = null;
  document.getElementById('viewer-pages').innerHTML = '';
  document.getElementById('viewer').style.display = 'none';
  document.body.style.overflow = '';
}

function setPageWidth(info) {
  info.el.style.width = `calc(min(100%, 900px) * ${ZOOM_STEPS[viewer.zoom]})`;
}

async function renderPage(info) {
  const width = info.el.clientWidth;
  if (!width || info.renderedWidth === width) return;
  info.renderedWidth = width;
  // 画像が大きすぎるとスマホで描けないので上限を設ける
  const scale = Math.min(width * Math.min(window.devicePixelRatio || 1, 2) / info.width, Math.sqrt(8000000 / (info.width * info.height)));
  const viewport = info.page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  try {
    await info.page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  } catch (e) {
    console.error(e);
    info.renderedWidth = 0;
    return;
  }
  if (info.renderedWidth !== width) return;
  const old = info.el.querySelector('canvas');
  if (old) old.remove();
  info.el.prepend(canvas);
}

function zoomViewer(diff) {
  if (!viewer) return;
  const next = Math.min(ZOOM_STEPS.length - 1, Math.max(0, viewer.zoom + diff));
  if (next === viewer.zoom) return;
  const pagesEl = document.getElementById('viewer-pages');
  const ratio = ZOOM_STEPS[next] / ZOOM_STEPS[viewer.zoom];
  const top = pagesEl.scrollTop;
  viewer.zoom = next;
  document.getElementById('viewer-zoom').textContent = `${ZOOM_STEPS[next] * 100}%`;
  viewer.pages.forEach(setPageWidth);
  pagesEl.scrollTop = top * ratio;
  viewer.pages.forEach(info => { viewer.observer.unobserve(info.el); viewer.observer.observe(info.el); });
}

// 確定前のハンコ(自分の番なら自分の分、管理者が代理で押す人を選んでいればその人の分、どちらでもなければnull)
function activeMarks() {
  if (!viewer) return null;
  if (viewer.canStamp) return pendingMarks[viewer.id];
  return viewer.proxyStepId ? viewer.proxyMarks : null;
}

function proxyStep() {
  const c = viewer && viewer.proxyStepId && circulations.find(x => x.id === viewer.id);
  return (c && sealSteps(c).find(s => s.id === viewer.proxyStepId)) || null;
}

// ページ上のハンコを描き直す(確定した人の分と、確定前の分)
function drawMarks() {
  if (!viewer) return;
  const c = circulations.find(x => x.id === viewer.id);
  viewer.pages.forEach(info => info.el.querySelectorAll('.viewer-mark').forEach(el => el.remove()));
  const pageOf = m => viewer.pages.find(info => info.f === m.f && info.p === m.p);
  const add = (info, m, name) => {
    const img = document.createElement('img');
    img.className = 'viewer-mark';
    img.src = sealDataUrl(name);
    img.alt = sealName(name);
    img.draggable = false;
    img.style.left = `${m.x * 100}%`;
    img.style.top = `${m.y * 100}%`;
    img.style.width = `${m.d / info.width * 100}%`;
    info.el.appendChild(img);
    return img;
  };

  sealSteps(c).forEach(s => {
    (s.marks || []).forEach((m, i) => {
      const info = pageOf(m);
      if (!info) return;
      const img = add(info, m, s.signer ? s.signer.name : '');
      // 管理者は、確定済みのハンコを選んで消せる
      if (employee.is_admin) {
        img.classList.add('admin');
        if (viewer.adminSel && viewer.adminSel.stepId === s.id && viewer.adminSel.index === i) img.classList.add('selected');
        img.addEventListener('click', e => { e.stopPropagation(); selectAdminMark(s.id, i); });
      }
    });
  });

  const proxy = proxyStep();
  const pendingName = proxy ? (proxy.signer ? proxy.signer.name : '') : employee.name;
  (activeMarks() || []).forEach((m, i) => {
    const info = pageOf(m);
    if (!info) return;
    const img = add(info, m, pendingName);
    img.classList.add('mine');
    if (i === viewer.selected) img.classList.add('selected');
    img.addEventListener('pointerdown', e => dragMark(e, img, info, i));
  });
}

function ratioIn(info, e) {
  const rect = info.el.getBoundingClientRect();
  return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
}

const clamp01 = v => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;

function placeMark(info, e) {
  const marks = activeMarks();
  if (!marks || e.target.classList.contains('mine') || e.target.classList.contains('admin')) return;
  if (marks.length >= MAX_MARKS) { alert(`ハンコは${MAX_MARKS}個までです`); return; }
  const at = ratioIn(info, e);
  const mm = Number(document.getElementById('stamp-size').value);
  marks.push({ f: info.f, p: info.p, x: clamp01(at.x), y: clamp01(at.y), d: Math.round(mm * PT_PER_MM * 10) / 10 });
  viewer.selected = marks.length - 1;
  drawMarks();
  updateViewerTools();
}

function dragMark(e, img, info, index) {
  e.preventDefault();
  const m = activeMarks()[index];
  viewer.selected = index;
  document.querySelectorAll('.viewer-mark.selected').forEach(el => el.classList.remove('selected'));
  img.classList.add('selected');
  const mm = Math.round(m.d / PT_PER_MM);
  document.getElementById('stamp-size').value = mm;
  document.getElementById('stamp-size-label').textContent = `${mm}mm`;
  updateViewerTools();

  const start = ratioIn(info, e);
  const offset = { x: m.x - start.x, y: m.y - start.y };
  const move = ev => {
    const at = ratioIn(info, ev);
    m.x = clamp01(at.x + offset.x);
    m.y = clamp01(at.y + offset.y);
    img.style.left = `${m.x * 100}%`;
    img.style.top = `${m.y * 100}%`;
  };
  const end = () => {
    img.removeEventListener('pointermove', move);
    img.removeEventListener('pointerup', end);
    img.removeEventListener('pointercancel', end);
  };
  img.setPointerCapture(e.pointerId);
  img.addEventListener('pointermove', move);
  img.addEventListener('pointerup', end);
  img.addEventListener('pointercancel', end);
}

function onStampSize() {
  const mm = Number(document.getElementById('stamp-size').value);
  document.getElementById('stamp-size-label').textContent = `${mm}mm`;
  localStorage.setItem('circStampMm', mm);
  const marks = activeMarks();
  const m = marks && marks[viewer.selected];
  if (m) {
    m.d = Math.round(mm * PT_PER_MM * 10) / 10;
    drawMarks();
  }
}

function deleteSelectedMark() {
  const marks = activeMarks();
  if (!marks || viewer.selected < 0) return;
  marks.splice(viewer.selected, 1);
  viewer.selected = -1;
  drawMarks();
  updateViewerTools();
}

function updateViewerTools() {
  const marks = activeMarks();
  document.getElementById('viewer-tools').style.display = marks ? '' : 'none';
  if (!marks) return;
  const count = marks.length;
  const proxy = proxyStep();
  document.getElementById('viewer-comment').style.display = proxy ? 'none' : '';
  document.getElementById('stamp-delete').style.visibility = viewer.selected >= 0 ? 'visible' : 'hidden';
  document.getElementById('viewer-confirm').textContent = proxy
    ? `${sealName(proxy.signer ? proxy.signer.name : '')}さんのハンコを代理で押す(${count}個)`
    : `回覧済にする(ハンコ${count}個)`;
}

/* ---- 管理者:回覧済の人のハンコを代理で押す ---- */

// 選べるのは、出した人と回覧済の人だけ(出した人がルートで回覧済なら、ルートの方だけ出す)。管理者自身の番のとき、差し戻し・取り下げの回覧では出さない
function fillProxySelect(c) {
  const steps = employee.is_admin && !viewer.canStamp && ['circulating', 'completed'].includes(c.status)
    ? sealSteps(c).filter((s, i, all) => s.id !== 'creator' || !all.some(o => o.id !== 'creator' && o.employee_id === s.employee_id)) : [];
  document.getElementById('proxy-row').style.display = steps.length ? '' : 'none';
  document.getElementById('proxy-step').innerHTML = '<option value="">選んでください</option>' + steps.map(s =>
    `<option value="${s.id}">${esc(s.signer ? s.signer.name : '')}${s.id === 'creator' ? '(出した人)' : ''}(今のハンコ${(s.marks || []).length}個)</option>`).join('');
}

function onProxyStep() {
  if (!viewer) return;
  const value = document.getElementById('proxy-step').value;
  viewer.proxyStepId = value === 'creator' ? value : Number(value) || null;
  if (!viewer.proxyStepId) viewer.proxyMarks = [];
  viewer.selected = -1;
  drawMarks();
  updateViewerTools();
}

async function confirmProxyStamp() {
  const step = proxyStep();
  if (!step) return;
  const current = viewer;
  const marks = viewer.proxyMarks;
  if (!marks.length) { alert('ハンコを押す場所をタップしてください'); return; }
  const c = circulations.find(x => x.id === viewer.id);
  const note = c.status === 'completed' ? '\n\nこの回覧は完了しています。先にダウンロードした押印済みPDFには、このハンコは入りません。必要なら、出した人にダウンロードし直してもらってください。' : '';
  if (!confirm(`${step.signer ? step.signer.name : ''}さんのハンコ${marks.length}個を、代理で押します。代理で押した記録が残ります。よろしいですか?${note}`)) return;
  if (!(await ensureSession())) return;
  showLoadingOverlay();
  const { error } = step.id === 'creator'
    ? await supabaseClient.rpc('admin_add_creator_marks', { p_id: c.id, p_marks: marks })
    : await supabaseClient.rpc('admin_add_marks', { p_step_id: step.id, p_marks: marks });
  if (error) {
    // 置いたハンコは残しておく
    hideLoadingOverlay();
    alert('エラー: ' + error.message);
    return;
  }
  await loadCirculations();
  hideLoadingOverlay();
  openDetail(c.id);
  if (viewer === current) {
    viewer.proxyStepId = null;
    viewer.proxyMarks = [];
    viewer.selected = -1;
    fillProxySelect(circulations.find(x => x.id === viewer.id));
    drawMarks();
    updateViewerTools();
    updateAdminTools();
  }
  alert('代理で押しました。');
}

/* ---- 管理者:確定済みのハンコを消す ---- */

function adminSelectedMark() {
  if (!viewer || !viewer.adminSel) return null;
  const c = circulations.find(x => x.id === viewer.id);
  const step = c && sealSteps(c).find(s => s.id === viewer.adminSel.stepId);
  const mark = step && (step.marks || [])[viewer.adminSel.index];
  return mark ? { step, mark } : null;
}

function selectAdminMark(stepId, index) {
  if (!viewer) return;
  const same = viewer.adminSel && viewer.adminSel.stepId === stepId && viewer.adminSel.index === index;
  viewer.adminSel = same ? null : { stepId, index };
  drawMarks();
  updateAdminTools();
}

function updateAdminTools() {
  const bar = document.getElementById('viewer-admin');
  const c = viewer && circulations.find(x => x.id === viewer.id);
  const hasMarks = !!c && sealSteps(c).some(s => (s.marks || []).length);
  const canProxy = document.getElementById('proxy-row').style.display !== 'none';
  bar.style.display = employee.is_admin && (hasMarks || canProxy) ? '' : 'none';
  document.getElementById('admin-mark-row').style.display = hasMarks ? '' : 'none';
  const sel = adminSelectedMark();
  document.getElementById('admin-mark-delete').style.display = sel ? '' : 'none';
  document.getElementById('admin-mark-hint').textContent = sel
    ? `${sealName(sel.step.signer ? sel.step.signer.name : '')}さんのハンコを選んでいます`
    : '(管理者)押印済みのハンコをタップすると、選んで消せます';
}

async function deleteAdminMark() {
  const sel = adminSelectedMark();
  if (!sel) return;
  const name = sealName(sel.step.signer ? sel.step.signer.name : '');
  const isCreator = sel.step.id === 'creator';
  if (!confirm(`${name}さんのハンコを1つ消します。${isCreator ? '' : '回覧済(承認)はそのまま残ります。'}よろしいですか?`)) return;
  if (!(await ensureSession())) return;
  showLoadingOverlay();
  const target = { p_index: viewer.adminSel.index, p_mark: sel.mark };
  const { error } = isCreator
    ? await supabaseClient.rpc('admin_delete_creator_mark', { p_id: viewer.id, ...target })
    : await supabaseClient.rpc('admin_delete_mark', { p_step_id: sel.step.id, ...target });
  if (error) {
    hideLoadingOverlay();
    alert('エラー: ' + error.message);
    return;
  }
  await loadCirculations();
  hideLoadingOverlay();
  if (viewer) {
    viewer.adminSel = null;
    const c = circulations.find(x => x.id === viewer.id);
    if (c) {
      // 個数の表示を新しくする(代理で押す人の選択はそのまま)
      fillProxySelect(c);
      document.getElementById('proxy-step').value = viewer.proxyStepId || '';
    }
    drawMarks();
    updateAdminTools();
  }
}

async function confirmStamp() {
  if (viewer && viewer.proxyStepId) { confirmProxyStamp(); return; }
  if (!viewer || !viewer.canStamp) return;
  const id = viewer.id;
  const marks = pendingMarks[id];
  const comment = document.getElementById('viewer-comment').value;
  const message = marks.length
    ? `ハンコ${marks.length}個を確定して、回覧済にします。確定後は変更できません。よろしいですか?`
    : 'ハンコが押されていません。見るだけの場合はOK、押す場合はキャンセルしてください';
  const c = circulations.find(x => x.id === id);
  const unseen = c.files.map((f, i) => `${fileNo(i)}${f.name}`).filter((_, i) => !seenFiles[id].has(i));
  const warning = unseen.length ? `まだ開いていないファイルがあります。\n${unseen.join('\n')}\n\n` : '';
  if (!confirm(warning + message)) return;
  if (!(await ensureSession())) return;
  showLoadingOverlay();
  const { error } = await supabaseClient.rpc('stamp_circulation', { p_id: id, p_comment: comment, p_marks: marks });
  hideLoadingOverlay();
  if (error) {
    // 置いたハンコは残しておく
    alert('エラー: ' + error.message);
    return;
  }
  notifyCirculation(id);
  delete pendingMarks[id];
  closeViewer();
  closeDetail();
  alert('回覧済にしました。');
  loadCirculations();
}

/* ---- 押印済みPDF ---- */

// 画面に表示されるページの範囲
function visibleBox(page) {
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const x = Math.max(media.x, crop.x);
  const y = Math.max(media.y, crop.y);
  return {
    x,
    y,
    width: Math.min(media.x + media.width, crop.x + crop.width) - x,
    height: Math.min(media.y + media.height, crop.y + crop.height) - y
  };
}

// 画面上の位置(左上からの割合)を、ページの回転を考慮してPDFの座標にする
function drawMarkOnPdf(page, image, m) {
  const box = visibleBox(page);
  const angle = ((page.getRotation().angle % 360) + 360) % 360;
  let x = m.x * box.width;
  let y = (1 - m.y) * box.height;
  if (angle === 90) { x = m.y * box.width; y = m.x * box.height; }
  if (angle === 180) { x = (1 - m.x) * box.width; y = m.y * box.height; }
  if (angle === 270) { x = (1 - m.y) * box.width; y = (1 - m.x) * box.height; }
  const rad = angle * Math.PI / 180;
  const half = m.d / 2;
  page.drawImage(image, {
    x: box.x + x - half * (Math.cos(rad) - Math.sin(rad)),
    y: box.y + y - half * (Math.sin(rad) + Math.cos(rad)),
    width: m.d,
    height: m.d,
    rotate: PDFLib.degrees(angle)
  });
}

// f番目の添付ファイルに、ハンコを重ねたPDFを作る
async function buildStampedPdf(c, f) {
  const file = c.files[f];
  let blob;
  try {
    blob = await fetchCircFile(file.path);
  } catch (e) {
    throw new Error(`${file.name} を取得できませんでした: ${e.message}`);
  }
  let pdf;
  try {
    pdf = await PDFLib.PDFDocument.load(await blob.arrayBuffer());
  } catch (e) {
    throw new Error(`${file.name} はハンコを重ねられないPDFです(パスワード保護などの可能性があります)。「原本を開く」から保存してください。`);
  }
  const pages = pdf.getPages();
  const images = new Map();
  for (const s of sealSteps(c)) {
    const name = s.signer ? s.signer.name : '';
    for (const m of (s.marks || []).filter(m => m.f === f && m.p < pages.length)) {
      if (!images.has(name)) images.set(name, await pdf.embedPng(sealDataUrl(name)));
      drawMarkOnPdf(pages[m.p], images.get(name), m);
    }
  }
  return pdf.save();
}

async function downloadStamped(id, f) {
  const c = circulations.find(x => x.id === id);
  if (!c) return;
  showLoadingOverlay();
  try {
    const url = URL.createObjectURL(new Blob([await buildStampedPdf(c, f)], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${c.files[f].name.replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]/g, '_')}_押印済み.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    alert('エラー: ' + e.message);
  }
  hideLoadingOverlay();
}

init();
