// 書類の回覧(テスト公開)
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
  document.getElementById('route-person').innerHTML = people.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');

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
    .select('*, creator:employees!circulations_created_by_fkey(name), circulation_steps(id, step_order, employee_id, status, comment, acted_at, acted_by, signer:employees!circulation_steps_employee_id_fkey(name), actor:employees!circulation_steps_acted_by_fkey(name))')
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
  const file = document.getElementById(`new-file-${n}`).files[0];
  document.getElementById(`file-name-${n}`).textContent = file ? file.name : '選択されていません';
  document.getElementById(`clear-file-${n}`).style.display = file ? '' : 'none';
}

function clearNewFile(n) {
  document.getElementById(`new-file-${n}`).value = '';
  updateFileRow(n);
}

function addRoutePerson() {
  const id = Number(document.getElementById('route-person').value);
  if (!id) return;
  if (route.includes(id)) { alert('その人は、すでにルートに入っています'); return; }
  route.push(id);
  renderRoute();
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
    const { error } = await supabaseClient.rpc('create_circulation', { p_title: title, p_note: note, p_files: uploaded, p_route: route });
    if (error) throw new Error(error.message);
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

function stampHtml(step) {
  if (step.status === 'done') return `<div class="circ-stamp"><span>${esc(sealName(step.signer ? step.signer.name : ''))}</span><small>${jstMonthDay(step.acted_at)}</small></div>`;
  return `<span class="circ-chip circ-chip-${step.status}">${stepStatusLabel[step.status]}</span>`;
}

function openDetail(id) {
  const c = circulations.find(x => x.id === id);
  if (!c) return;
  const mine = isMyTurn(c);
  const canManage = c.status === 'circulating' && (c.created_by === employee.id || employee.is_admin);

  const fileButtons = (c.files || []).map((f, i) => `<button class="small" onclick="openCircFile(${c.id}, ${i})">開く:${esc(f.name)}</button>`).join(' ');
  const rows = c.steps.map(s => {
    const skippedBy = s.status === 'skipped' && s.actor ? `<div class="circ-card-meta">${esc(s.actor.name)}が飛ばしました(${jstDateTime(s.acted_at)})</div>` : '';
    const when = (s.status === 'done' || s.status === 'returned') ? `<div class="circ-card-meta">${jstDateTime(s.acted_at)}</div>` : '';
    return `<tr><td>${s.step_order}</td><td>${esc(s.signer ? s.signer.name : '')}</td><td>${stampHtml(s)}</td><td style="text-align:left">${esc(s.comment || '')}${when}${skippedBy}</td></tr>`;
  }).join('');

  let actions = '';
  if (mine) {
    actions += `
      <label>コメント(任意。差し戻す場合は理由を入力)</label>
      <textarea id="act-comment" rows="2"></textarea>
      <button onclick="stampCirculation(${c.id})">回覧済(押印)</button>
      <button style="background:#dc2626" onclick="returnCirculation(${c.id})">差し戻し</button>`;
  }
  if (canManage) {
    const s = currentStep(c);
    actions += `
      <button style="background:#6b7280" onclick="skipStep(${c.id})">${esc(s && s.signer ? s.signer.name : '')}さんを飛ばして次へ</button>
      <button style="background:#9ca3af" onclick="cancelCirculation(${c.id})">この回覧を取り下げる</button>`;
  }
  if (c.status === 'completed') actions += `<button onclick="downloadStamped(${c.id})">回覧欄つきPDFをダウンロード</button>`;
  if (employee.is_admin) actions += `<button style="background:#dc2626" onclick="deleteCirculation(${c.id})">削除(管理者)</button>`;

  document.getElementById('circ-detail').innerHTML = `
    <h3>${esc(c.title)}</h3>
    <p class="circ-card-meta">${circStatusLabel[c.status]} ・ 出した人:${esc(c.creator ? c.creator.name : '')} ・ ${jstDateTime(c.created_at)}</p>
    ${c.note ? `<p style="white-space:pre-wrap">${esc(c.note)}</p>` : ''}
    <p>${fileButtons}</p>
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

async function callCirculation(fn, params, doneMessage) {
  if (!(await ensureSession())) return;
  showLoadingOverlay();
  const { error } = await supabaseClient.rpc(fn, params);
  hideLoadingOverlay();
  if (error) alert('エラー: ' + error.message);
  else if (doneMessage) alert(doneMessage);
  closeDetail();
  loadCirculations();
}

function stampCirculation(id) {
  const comment = document.getElementById('act-comment').value;
  if (!confirm('回覧済として押印します。よろしいですか?')) return;
  callCirculation('stamp_circulation', { p_id: id, p_comment: comment }, '押印しました。');
}

function returnCirculation(id) {
  const comment = document.getElementById('act-comment').value.trim();
  if (!comment) { alert('差し戻しの理由を、コメント欄に入力してください'); return; }
  if (!confirm('出した人に差し戻します。この回覧はここで終了します。よろしいですか?')) return;
  callCirculation('return_circulation', { p_id: id, p_comment: comment }, '差し戻しました。');
}

function skipStep(id) {
  if (!confirm('今の順番の人を飛ばして、次の人に回します。よろしいですか?')) return;
  callCirculation('skip_circulation_step', { p_id: id });
}

function cancelCirculation(id) {
  if (!confirm('この回覧を取り下げます。よろしいですか?')) return;
  callCirculation('cancel_circulation', { p_id: id });
}

async function deleteCirculation(id) {
  const c = circulations.find(x => x.id === id);
  if (!c || !confirm(`「${c.title}」を削除します。添付ファイルも消え、元に戻せません。よろしいですか?`)) return;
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

/* ---- 回覧欄つきPDF ---- */

const PAGE_W = 1240; // A4(150dpi相当)
const PAGE_H = 1754;
const ROWS_PER_PAGE = 11;

function wrapText(ctx, text, maxWidth, maxLines) {
  const lines = [];
  let line = '';
  for (const ch of String(text || '').replace(/\r?\n/g, ' ')) {
    if (ctx.measureText(line + ch).width > maxWidth) {
      lines.push(line);
      line = ch;
      if (lines.length === maxLines) break;
    } else {
      line += ch;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  else if (lines.length === maxLines && line) lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + '…';
  return lines;
}

// 回覧欄(氏名・印・日時・コメント)を画像として描く(日本語のフォントをPDFに埋め込まずに済ませる)
function drawRecordPage(c, steps, pageNo, pageCount) {
  const canvas = document.createElement('canvas');
  canvas.width = PAGE_W;
  canvas.height = PAGE_H;
  const ctx = canvas.getContext('2d');
  const font = size => `${size}px "Meiryo", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  ctx.fillStyle = '#111111';
  ctx.textBaseline = 'middle';

  ctx.font = 'bold ' + font(44);
  ctx.fillText(`回覧記録${pageCount > 1 ? `(${pageNo}/${pageCount})` : ''}`, 70, 90);
  ctx.font = font(28);
  wrapText(ctx, `件名:${c.title}`, 1100, 2).forEach((l, i) => ctx.fillText(l, 70, 160 + i * 38));
  ctx.fillText(`出した人:${c.creator ? c.creator.name : ''}  開始:${jstDateTime(c.created_at)}  完了:${jstDateTime(c.completed_at)}`, 70, 250);

  const cols = [70, 140, 400, 590, 1170]; // 順 / 氏名 / 印 / コメント
  let y = 300;
  const line = (x1, y1, x2, y2) => { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); };
  ctx.strokeStyle = '#444444';
  ctx.lineWidth = 2;
  ctx.fillStyle = '#f3f4f6';
  ctx.fillRect(cols[0], y, cols[4] - cols[0], 56);
  ctx.fillStyle = '#111111';
  ctx.font = font(26);
  ['順', '氏名', '印', 'コメント・日時'].forEach((t, i) => ctx.fillText(t, cols[i] + 12, y + 28));
  line(cols[0], y, cols[4], y);
  y += 56;
  line(cols[0], y, cols[4], y);

  const rowH = 124;
  steps.forEach(s => {
    ctx.fillStyle = '#111111';
    ctx.font = font(28);
    ctx.fillText(String(s.step_order), cols[0] + 16, y + rowH / 2);
    ctx.fillText(s.signer ? s.signer.name : '', cols[1] + 12, y + rowH / 2);
    if (s.status === 'done') {
      const cx = (cols[2] + cols[3]) / 2, cy = y + rowH / 2;
      ctx.strokeStyle = '#b3271f';
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(cx, cy, 54, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#b3271f';
      ctx.textAlign = 'center';
      const name = sealName(s.signer ? s.signer.name : '');
      let size = 32;
      ctx.font = 'bold ' + font(size);
      while (ctx.measureText(name).width > 96 && size > 14) { size -= 2; ctx.font = 'bold ' + font(size); }
      ctx.fillText(name, cx, cy - 8);
      ctx.font = font(18);
      ctx.fillText(jstMonthDay(s.acted_at), cx, cy + 26);
      ctx.textAlign = 'left';
      ctx.strokeStyle = '#444444';
      ctx.lineWidth = 2;
    } else {
      ctx.fillStyle = '#6b7280';
      ctx.fillText(stepStatusLabel[s.status], cols[2] + 40, y + rowH / 2);
    }
    ctx.fillStyle = '#111111';
    ctx.font = font(22);
    const note = s.status === 'skipped' ? `${s.actor ? s.actor.name : ''}が飛ばしました` : (s.comment || '');
    wrapText(ctx, note, cols[4] - cols[3] - 24, 2).forEach((l, i) => ctx.fillText(l, cols[3] + 12, y + 30 + i * 30));
    ctx.fillStyle = '#6b7280';
    ctx.fillText(jstDateTime(s.acted_at), cols[3] + 12, y + rowH - 24);
    y += rowH;
    line(cols[0], y, cols[4], y);
  });
  cols.forEach(x => line(x, 300, x, y));

  ctx.fillStyle = '#6b7280';
  ctx.font = font(20);
  ctx.fillText('この記録は、勤怠システムの回覧機能で作成した社内確認の記録です。', 70, PAGE_H - 60);
  return canvas;
}

async function downloadStamped(id) {
  const c = circulations.find(x => x.id === id);
  if (!c) return;
  showLoadingOverlay();
  try {
    const out = await PDFLib.PDFDocument.create();
    for (const f of c.files) {
      const { data, error } = await supabaseClient.storage.from('circulations').download(f.path);
      if (error) throw new Error(`${f.name} を取得できませんでした: ${error.message}`);
      let src;
      try {
        src = await PDFLib.PDFDocument.load(await data.arrayBuffer());
      } catch (e) {
        throw new Error(`${f.name} は結合できないPDFです(パスワード保護などの可能性があります)。添付ファイルを開いて保存してください。`);
      }
      (await out.copyPages(src, src.getPageIndices())).forEach(page => out.addPage(page));
    }
    const pageCount = Math.max(1, Math.ceil(c.steps.length / ROWS_PER_PAGE));
    for (let p = 0; p < pageCount; p++) {
      const canvas = drawRecordPage(c, c.steps.slice(p * ROWS_PER_PAGE, (p + 1) * ROWS_PER_PAGE), p + 1, pageCount);
      const image = await out.embedPng(canvas.toDataURL('image/png'));
      out.addPage([595.28, 841.89]).drawImage(image, { x: 0, y: 0, width: 595.28, height: 841.89 });
    }
    const url = URL.createObjectURL(new Blob([await out.save()], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `回覧_${c.title.replace(/[\\/:*?"<>|]/g, '_')}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    alert('エラー: ' + e.message);
  }
  hideLoadingOverlay();
}

init();
