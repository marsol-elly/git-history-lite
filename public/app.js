// git-history-lite client
const $ = (s) => document.querySelector(s);
const LANE_W = 14;
const ROW_H = 26;
const PAGE = 300;
const MAX_GRAPH_W = 360;
const COLORS = ['#2f6fde', '#e8590c', '#2da44e', '#a371f7', '#d63384', '#0aa2c0', '#bf8700', '#6e7781'];

const S = {
  url: null,
  id: null,
  refs: { head: null, branches: [], tags: [] },
  refMap: new Map(), // sha -> [{type, name, ref, head}]
  ref: '', // 현재 필터 ('' = 전체)
  commits: [],
  index: new Map(), // sha -> commits index
  lanes: [],
  graphW: 40,
  hasMore: false,
  gen: 0, // 목록이 리셋될 때마다 증가 → 늦게 도착한 응답 무시
  loadingGen: -1,
  selected: null,
  commit: null,
  commitToken: 0,
  fileToken: 0,
};

// ------------------------------------------------------------------ layout (패널 크기, 브라우저 localStorage 에만 저장)

const LAYOUT_KEY = 'git-history-lite:layout';
const layout = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
})();

let layoutSaveTimer;
function saveLayout() {
  clearTimeout(layoutSaveTimer);
  layoutSaveTimer = setTimeout(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
    } catch {
      /* 저장 불가 환경이면 무시 */
    }
  }, 150);
}
function setLayoutVar(name, px) {
  layout[name] = px;
  document.documentElement.style.setProperty(name, `${px}px`);
  saveLayout();
}
function resetLayoutVar(name) {
  delete layout[name];
  document.documentElement.style.removeProperty(name);
  saveLayout();
}

for (const [k, v] of Object.entries(layout)) {
  if (k.startsWith('--') && Number.isFinite(v)) document.documentElement.style.setProperty(k, `${v}px`);
}
if (layout.sidebarCollapsed) document.body.classList.add('sidebar-collapsed');

// ------------------------------------------------------------------ helpers

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function fmtDate(t, withSec = false) {
  const d = new Date(t * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return withSec ? `${base}:${p(d.getSeconds())}` : base;
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  setStatus(`복사됨: ${text}`);
}

let busy = 0;
function setStatus(msg, kind = '') {
  const el = $('#status');
  el.textContent = msg;
  el.className = kind;
}

async function withBusy(msg, fn) {
  busy++;
  setStatus(msg, 'busy');
  try {
    const r = await fn();
    if (--busy === 0) setStatus('준비');
    return r;
  } catch (e) {
    busy--;
    setStatus(e.message, 'error');
    logConsole('err', e.message);
    return undefined;
  }
}

async function api(method, url, body, retry = true) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try {
    data = await res.json();
  } catch {
    data = { error: res.statusText };
  }
  // 서버의 임시 캐시가 만료된 경우: 같은 URL 로 다시 열면 같은 ID 가 나온다.
  if (res.status === 410 && retry && S.url) {
    setStatus('임시 캐시가 만료되어 저장소를 다시 가져오는 중…', 'busy');
    await api('POST', '/api/repos', { url: S.url }, false);
    return api(method, url, body, false);
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const repoApi = (p) => `/api/repos/${S.id}/${p}`;

// ------------------------------------------------------------------ open / refresh

async function openRepo(url) {
  url = url.trim();
  if (!url) return;
  const r = await withBusy('저장소 히스토리를 가져오는 중… (커밋/트리 정보만 받습니다)', () =>
    api('POST', '/api/repos', { url }),
  );
  if (!r) return;
  S.url = url;
  S.id = r.id;
  S.ref = '';
  S.selected = null;
  $('#repo-label').textContent = r.url;
  document.title = `${r.url.replace(/\.git$/, '').split(/[/:]/).pop()} · Git History Lite`;
  if (!/\/\/[^/@]+:[^/@]+@/.test(url)) history.replaceState(null, '', `?url=${encodeURIComponent(url)}`);
  for (const id of ['#btn-fetch']) $(id).disabled = false;
  await refreshAll();
}

async function refreshAll(keepSha = null) {
  await withBusy('브랜치/태그 불러오는 중…', loadRefs);
  await resetLog(keepSha);
}

async function loadRefs() {
  const refs = await api('GET', repoApi('refs'));
  S.refs = refs;
  S.refMap = new Map();
  const add = (sha, item) => {
    if (!S.refMap.has(sha)) S.refMap.set(sha, []);
    S.refMap.get(sha).push(item);
  };
  for (const b of refs.branches) add(b.sha, { type: 'branch', name: b.name, ref: b.ref, head: b.name === refs.head });
  for (const t of refs.tags) add(t.sha, { type: 'tag', name: t.name, ref: t.ref });
  for (const list of S.refMap.values()) list.sort((a, b) => (b.head ? 1 : 0) - (a.head ? 1 : 0));
  if (S.ref && ![...refs.branches, ...refs.tags].some((r) => r.ref === S.ref)) S.ref = '';
  renderSidebar();
}

// ------------------------------------------------------------------ sidebar

function renderSidebar() {
  const { branches, tags, head } = S.refs;
  const sorted = [...branches].sort((a, b) => (b.name === head) - (a.name === head) || a.name.localeCompare(b.name));
  $('#branch-list').innerHTML = sorted
    .map(
      (b) => `<li data-ref="${esc(b.ref)}" title="${esc(b.name)}">
        <span class="ico">⑂</span><span class="name">${esc(b.name)}</span>
        ${b.name === head ? '<span class="head-mark" title="기본 브랜치 (HEAD)">● HEAD</span>' : ''}</li>`,
    )
    .join('');
  $('#tag-list').innerHTML = tags
    .map((t) => `<li data-ref="${esc(t.ref)}" title="${esc(t.name)}"><span class="ico">◆</span><span class="name">${esc(t.name)}</span></li>`)
    .join('');
  $('#branch-count').textContent = branches.length ? `(${branches.length})` : '';
  $('#tag-count').textContent = tags.length ? `(${tags.length})` : '';
  markActiveRef();
}

function markActiveRef() {
  document.querySelectorAll('#sidebar [data-ref]').forEach((el) => {
    el.classList.toggle('active', el.dataset.ref === S.ref);
  });
}

async function setRefFilter(ref) {
  if (!S.id) return;
  S.ref = ref;
  markActiveRef();
  await resetLog(ref ? null : S.selected);
}

const findRef = (ref) => [...S.refs.branches, ...S.refs.tags].find((r) => r.ref === ref);

// ------------------------------------------------------------------ graph layout

/**
 * 커밋을 위→아래(topo order)로 하나씩 받으며 lane 을 배정한다.
 * lanes[j] = "j번 lane 이 다음에 기다리는 커밋 sha".
 */
function layoutCommit(c) {
  const lanes = S.lanes;
  let idx = lanes.indexOf(c.sha);
  if (idx === -1) {
    idx = lanes.indexOf(null);
    if (idx === -1) idx = lanes.length;
  }
  const pass = [];
  const conv = [];
  lanes.forEach((sha, j) => {
    if (sha === null) return;
    if (sha === c.sha) conv.push(j);
    else pass.push(j);
  });

  const next = lanes.map((sha) => (sha === c.sha ? null : sha));
  while (next.length < idx) next.push(null);
  const par = [];
  c.parents.forEach((p, i) => {
    let k = next.indexOf(p);
    if (k === -1) {
      if (i === 0 && (next[idx] === null || next[idx] === undefined)) k = idx;
      else {
        k = next.indexOf(null);
        if (k === -1) k = next.length;
      }
      next[k] = p;
    }
    par.push(k);
  });
  while (next.length && next[next.length - 1] == null) next.pop();
  S.lanes = next;

  const w = Math.max(lanes.length, next.length, idx + 1) * LANE_W + 6;
  return { idx, pass, conv, par, w, merge: c.parents.length > 1 };
}

function graphSvg(g) {
  const x = (l) => l * LANE_W + LANE_W / 2 + 3;
  const col = (l) => COLORS[l % COLORS.length];
  const M = ROW_H / 2;
  const seg = (x1, y1, x2, y2, c) =>
    x1 === x2
      ? `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c}"/>`
      : `<path d="M${x1} ${y1} C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}" stroke="${c}"/>`;
  let s = `<svg width="${g.w}" height="${ROW_H}" fill="none" stroke-width="2">`;
  for (const j of g.pass) s += seg(x(j), 0, x(j), ROW_H, col(j));
  for (const j of g.conv) s += seg(x(j), 0, x(g.idx), M, col(j));
  for (const k of g.par) s += seg(x(g.idx), M, x(k), ROW_H, col(k));
  const cx = x(g.idx);
  s += g.merge
    ? `<circle cx="${cx}" cy="${M}" r="4" fill="#fff" stroke="${col(g.idx)}" stroke-width="2.2"/>`
    : `<circle cx="${cx}" cy="${M}" r="4.2" fill="${col(g.idx)}" stroke="#fff" stroke-width="1.5"/>`;
  return s + '</svg>';
}

// ------------------------------------------------------------------ history list

async function resetLog(keepSha = null) {
  S.gen++;
  S.commits = [];
  S.index.clear();
  S.lanes = [];
  S.graphW = 40;
  S.hasMore = true;
  S.loadingGen = -1;
  $('#hist-body').innerHTML = '';
  await loadMore();
  if (keepSha && S.index.has(keepSha)) selectCommit(keepSha, true);
  else if (S.commits.length) selectCommit(S.commits[0].sha, true);
  else clearDetail();
}

async function loadMore() {
  if (!S.id || !S.hasMore || S.loadingGen === S.gen) return;
  const gen = S.gen;
  S.loadingGen = gen;
  try {
    const q = new URLSearchParams({ skip: S.commits.length, limit: PAGE });
    if (S.ref) q.set('ref', S.ref);
    const r = await withBusy('커밋 목록 불러오는 중…', () => api('GET', repoApi(`log?${q}`)));
    if (!r || gen !== S.gen) return;
    S.hasMore = r.hasMore;
    appendCommits(r.commits);
  } finally {
    if (S.loadingGen === gen) S.loadingGen = -1;
  }
}

function badgesFor(sha) {
  const list = S.refMap.get(sha);
  if (!list) return '';
  return list
    .map((r) =>
      r.type === 'tag'
        ? `<span class="badge tag" title="태그 ${esc(r.name)}">◆ ${esc(r.name)}</span>`
        : `<span class="badge branch${r.head ? ' head' : ''}" title="브랜치 ${esc(r.name)}">${esc(r.name)}</span>`,
    )
    .join('');
}

function appendCommits(commits) {
  const body = $('#hist-body');
  body.querySelector('.load-more')?.remove();
  if (!S.commits.length && !commits.length) {
    body.innerHTML = '<div class="empty"><p>커밋이 없습니다.</p></div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const c of commits) {
    const g = layoutCommit(c);
    S.graphW = Math.max(S.graphW, g.w);
    S.index.set(c.sha, S.commits.length);
    S.commits.push(c);
    const el = document.createElement('div');
    el.className = `row${g.merge ? ' merge' : ''}${c.sha === S.selected ? ' selected' : ''}`;
    el.dataset.sha = c.sha;
    el.innerHTML = `<div class="graph">${graphSvg(g)}</div>
      <div class="desc">${badgesFor(c.sha)}<span class="subject" title="${esc(c.subject)}">${esc(c.subject)}</span></div>
      <div class="date">${fmtDate(c.time)}</div>
      <div class="author" title="${esc(c.email)}">${esc(c.author)}</div>
      <div class="sha">${c.sha.slice(0, 7)}</div>`;
    frag.append(el);
  }
  body.append(frag);
  if (S.hasMore) body.insertAdjacentHTML('beforeend', '<div class="load-more">스크롤하면 더 불러옵니다…</div>');
  applyAutoGraphWidth();
}

// 사용자가 그래프 열 너비를 직접 조절하지 않았을 때만 그래프 폭에 맞춰 자동 조절
function applyAutoGraphWidth() {
  if ('--graph-w' in layout) return;
  document.documentElement.style.setProperty('--graph-w', `${Math.min(S.graphW, MAX_GRAPH_W)}px`);
}

function selectCommit(sha, scroll = false) {
  S.selected = sha;
  document.querySelectorAll('#hist-body .row.selected').forEach((el) => el.classList.remove('selected'));
  const row = document.querySelector(`#hist-body .row[data-sha="${sha}"]`);
  if (row) {
    row.classList.add('selected');
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }
  $('#btn-branch').disabled = false;
  $('#btn-tag').disabled = false;
  scheduleCommitLoad(sha);
}

let commitTimer;
function scheduleCommitLoad(sha, parentIndex = 0) {
  clearTimeout(commitTimer);
  commitTimer = setTimeout(() => loadCommit(sha, parentIndex), 90);
}

// ------------------------------------------------------------------ commit detail

function clearDetail() {
  S.commit = null;
  $('#commit-info').innerHTML = '<div class="muted pad">커밋을 선택하세요.</div>';
  $('#file-list').innerHTML = '';
  $('#diff-pane').innerHTML = '<div class="muted pad">파일을 선택하면 변경 내용이 보입니다.</div>';
}

async function loadCommit(sha, parentIndex = 0) {
  const token = ++S.commitToken;
  S.fileToken++;
  $('#commit-info').innerHTML = '<div class="muted pad">불러오는 중…</div>';
  $('#file-list').innerHTML = '';
  $('#diff-pane').innerHTML = '<div class="muted pad">파일을 선택하면 변경 내용이 보입니다.</div>';
  let c;
  try {
    c = await api('GET', repoApi(`commits/${sha}?parent=${parentIndex}`));
  } catch (e) {
    if (token === S.commitToken) $('#commit-info').innerHTML = `<div class="pad error">${esc(e.message)}</div>`;
    return;
  }
  if (token !== S.commitToken) return;
  S.commit = c;
  renderCommitInfo(c, parentIndex);
  renderFiles(c);
}

function renderCommitInfo(c, parentIndex) {
  const [subject, ...rest] = c.message.split('\n');
  const body = rest.join('\n').trim();
  const parents = c.parents.length
    ? c.parents.map((p) => `<a data-sha="${p}" title="${p}">${p.slice(0, 7)}</a>`).join(', ')
    : '<span class="muted">(최초 커밋)</span>';
  const committer =
    c.committer !== c.author || c.commitTime !== c.time
      ? `<dt>커미터</dt><dd>${esc(c.committer)} &lt;${esc(c.committerEmail)}&gt; · ${fmtDate(c.commitTime, true)}</dd>`
      : '';
  const parentSel =
    c.parents.length > 1
      ? `<div class="parent-select">비교 기준: <select id="parent-select">${c.parents
          .map((p, i) => `<option value="${i}"${i === parentIndex ? ' selected' : ''}>부모 ${i + 1} (${p.slice(0, 7)})</option>`)
          .join('')}</select></div>`
      : '';
  $('#commit-info').innerHTML = `<div class="ci">
    <p class="msg">${esc(subject)}${body ? `<span class="body">\n\n${esc(body)}</span>` : ''}</p>
    <dl>
      <dt>커밋</dt><dd class="mono">${c.sha}<button class="copy-btn" data-copy="${c.sha}">복사</button></dd>
      <dt>부모</dt><dd>${parents}</dd>
      <dt>작성자</dt><dd>${esc(c.author)} &lt;${esc(c.email)}&gt;</dd>
      <dt>날짜</dt><dd>${fmtDate(c.time, true)}</dd>
      ${committer}
    </dl>${parentSel}</div>`;
}

function renderFiles(c) {
  const items = c.files
    .map((f) => {
      const st = f.status[0];
      return `<li data-path="${esc(f.path)}" title="${esc(f.path)}"><span class="st ${st}">${st}</span><span class="path"><bdi>${esc(f.path)}</bdi></span></li>`;
    })
    .join('');
  $('#file-list').innerHTML = `<li class="summary">변경된 파일 ${c.files.length}개</li>${items}`;
}

async function selectFile(filePath) {
  const c = S.commit;
  if (!c) return;
  const token = ++S.fileToken;
  document.querySelectorAll('#file-list li').forEach((li) => li.classList.toggle('active', li.dataset.path === filePath));
  $('#diff-pane').innerHTML = '<div class="diff-note">파일 내용을 원격에서 가져오는 중…</div>';
  const q = new URLSearchParams({ sha: c.sha, path: filePath });
  if (c.parent) q.set('parent', c.parent);
  let r;
  try {
    r = await api('GET', repoApi(`diff?${q}`));
  } catch (e) {
    if (token === S.fileToken) $('#diff-pane').innerHTML = `<div class="diff-note error">${esc(e.message)}</div>`;
    return;
  }
  if (token !== S.fileToken) return;
  renderDiff(filePath, r.diff, r.truncated);
}

function renderDiff(filePath, diff, truncated) {
  const lines = diff.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  let i = 0;
  const meta = [];
  while (i < lines.length && !lines[i].startsWith('@@')) {
    const l = lines[i++];
    if (/^(old|new) mode|^deleted file|^new file|^Binary files|^similarity|^rename/.test(l)) meta.push(l);
  }
  const title = `<div class="diff-title">${esc(filePath)}</div>`;
  if (i >= lines.length) {
    const binary = meta.some((m) => m.startsWith('Binary files'));
    const note = binary ? '바이너리 파일입니다.' : meta.length ? meta.join('\n') : '표시할 내용 변경이 없습니다.';
    $('#diff-pane').innerHTML = `${title}<div class="diff-note">${esc(note)}</div>`;
    return;
  }

  const MAX_LINES = 20000;
  let oldLn = 0;
  let newLn = 0;
  let html = '';
  let count = 0;
  for (; i < lines.length && count < MAX_LINES; i++, count++) {
    const l = lines[i];
    if (l.startsWith('@@')) {
      const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
      if (m) {
        oldLn = Number(m[1]);
        newLn = Number(m[2]);
      }
      html += `<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="code">${esc(l)}</td></tr>`;
    } else if (l.startsWith('+')) {
      html += `<tr class="add"><td class="ln"></td><td class="ln">${newLn++}</td><td class="code">${esc(l)}</td></tr>`;
    } else if (l.startsWith('-')) {
      html += `<tr class="del"><td class="ln">${oldLn++}</td><td class="ln"></td><td class="code">${esc(l)}</td></tr>`;
    } else if (l.startsWith('\\')) {
      html += `<tr class="meta"><td class="ln"></td><td class="ln"></td><td class="code">${esc(l)}</td></tr>`;
    } else {
      html += `<tr><td class="ln">${oldLn++}</td><td class="ln">${newLn++}</td><td class="code">${esc(l)}</td></tr>`;
    }
  }
  const more = truncated || i < lines.length ? '<div class="diff-note">… 변경 내용이 너무 커서 일부만 표시합니다.</div>' : '';
  $('#diff-pane').innerHTML = `${title}<table class="diff">${html}</table>${more}`;
  $('#diff-pane').scrollTop = 0;
}

// ------------------------------------------------------------------ write actions (원격 push)

async function runAction(body, msg) {
  const r = await withBusy(msg, () => api('POST', repoApi('command'), body));
  if (!r) return;
  logConsole('cmd', r.command);
  if (r.output) logConsole('ok', r.output);
  await refreshAll(S.selected);
  setStatus(`완료: ${r.command}`);
}

async function createRef(kind, sha) {
  if (!sha) return;
  const label = kind === 'branch' ? '브랜치' : '태그';
  const name = await modal({
    title: `새 ${label}`,
    desc: `커밋 ${sha.slice(0, 7)} 에 ${label}를 만들고 원격(origin)에 push 합니다.`,
    placeholder: kind === 'branch' ? 'feature/my-branch' : 'v1.0.0',
    okText: '만들기',
  });
  if (name) await runAction({ action: `create-${kind}`, name: name.trim(), sha }, `${label} '${name}' 만드는 중…`);
}

async function deleteRef(ref) {
  const r = findRef(ref);
  if (!r) return;
  const label = ref.startsWith('refs/tags/') ? '태그' : '브랜치';
  const ok = await modal({
    title: `${label} 삭제`,
    desc: `원격(origin)에서 ${label} '${r.name}' 을(를) 삭제합니다.\n이 작업은 되돌리기 어렵습니다.`,
    input: false,
    okText: '삭제',
    danger: true,
  });
  if (ok !== null) await runAction({ action: 'delete-ref', ref }, `${label} '${r.name}' 삭제 중…`);
}

async function fastForward(ref, sha) {
  if (!ref) {
    const name = await modal({
      title: '브랜치 fast-forward',
      desc: `어느 브랜치를 커밋 ${sha.slice(0, 7)} 로 이동할까요?\n(fast-forward 가능한 경우에만 push 됩니다)`,
      placeholder: '브랜치 이름',
      datalist: S.refs.branches.map((b) => b.name),
      okText: '이동',
    });
    if (!name) return;
    const b = S.refs.branches.find((x) => x.name === name.trim());
    if (!b) return setStatus(`브랜치를 찾을 수 없습니다: ${name}`, 'error');
    ref = b.ref;
  }
  const b = findRef(ref);
  await runAction({ action: 'fast-forward', ref, sha }, `${b?.name} → ${sha.slice(0, 7)} fast-forward 중…`);
}

async function doFetch() {
  if (!S.id) return;
  const r = await withBusy('원격에서 가져오는 중… (git fetch)', () => api('POST', repoApi('fetch')));
  if (!r) return;
  logConsole('cmd', 'git fetch --prune origin');
  logConsole('ok', r.output || '최신 상태입니다.');
  await refreshAll(S.selected);
  setStatus('Fetch 완료');
}

// ------------------------------------------------------------------ context menu

const menu = $('#ctx-menu');

function showMenu(e, items) {
  e.preventDefault();
  menu.innerHTML = '';
  for (const it of items) {
    if (it === '-') {
      menu.insertAdjacentHTML('beforeend', '<div class="sep"></div>');
      continue;
    }
    const el = document.createElement('div');
    if (!it.action) {
      el.className = 'label';
    } else {
      el.className = `item${it.danger ? ' danger' : ''}${it.disabled ? ' disabled' : ''}`;
      el.addEventListener('click', () => {
        hideMenu();
        it.action();
      });
    }
    el.textContent = it.label;
    menu.append(el);
  }
  menu.classList.remove('hidden');
  const { innerWidth: W, innerHeight: H } = window;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(e.clientX, W - r.width - 6)}px`;
  menu.style.top = `${Math.min(e.clientY, H - r.height - 6)}px`;
}
const hideMenu = () => menu.classList.add('hidden');

function commitMenu(e, sha) {
  selectCommit(sha);
  const short = sha.slice(0, 7);
  showMenu(e, [
    { label: `커밋 ${short}` },
    { label: '이 커밋에 브랜치 만들기…', action: () => createRef('branch', sha) },
    { label: '이 커밋에 태그 만들기…', action: () => createRef('tag', sha) },
    { label: '브랜치를 이 커밋으로 fast-forward…', action: () => fastForward(null, sha) },
    '-',
    { label: 'SHA 복사', action: () => copy(sha) },
    { label: '짧은 SHA 복사', action: () => copy(short) },
    '-',
    { label: '콘솔: git show --stat', action: () => runConsole(`show --stat ${sha}`) },
  ]);
}

function refMenu(e, ref) {
  const r = findRef(ref);
  if (!r) return;
  const isTag = ref.startsWith('refs/tags/');
  const isHead = !isTag && r.name === S.refs.head;
  const sel = S.selected;
  showMenu(e, [
    { label: `${isTag ? '태그' : '브랜치'} ${r.name}` },
    { label: `이 ${isTag ? '태그' : '브랜치'}만 보기`, action: () => setRefFilter(ref) },
    { label: '커밋 위치로 이동', action: () => jumpTo(r.sha) },
    ...(!isTag
      ? [{
          label: sel ? `선택한 커밋(${sel.slice(0, 7)})으로 fast-forward` : '선택한 커밋으로 fast-forward',
          action: () => fastForward(ref, sel),
          disabled: !sel || sel === r.sha,
        }]
      : []),
    { label: '이름 복사', action: () => copy(r.name) },
    { label: '콘솔: git log --oneline -n 30', action: () => runConsole(`log --oneline -n 30 ${ref}`) },
    '-',
    { label: '원격에서 삭제…', action: () => deleteRef(ref), danger: true, disabled: isHead },
  ]);
}

async function jumpTo(sha) {
  if (!S.index.has(sha)) {
    // 아직 안 불러온 커밋이면 조금 더 불러와 본다
    for (let n = 0; n < 10 && S.hasMore && !S.index.has(sha); n++) await loadMore();
  }
  if (S.index.has(sha)) selectCommit(sha, true);
  else {
    scheduleCommitLoad(sha);
    setStatus('목록에서 찾지 못해 상세 정보만 표시합니다.');
  }
}

// ------------------------------------------------------------------ modal

function modal({ title, desc = '', value = '', placeholder = '', input = true, okText = '확인', danger = false, datalist }) {
  return new Promise((resolve) => {
    const wrap = $('#modal');
    const inp = $('#modal-input');
    $('#modal-title').textContent = title;
    $('#modal-desc').textContent = desc;
    $('#modal-ok').textContent = okText;
    $('#modal-ok').className = danger ? 'danger' : 'primary';
    inp.classList.toggle('hidden', !input);
    inp.value = value;
    inp.placeholder = placeholder;
    document.getElementById('modal-datalist')?.remove();
    inp.removeAttribute('list');
    if (datalist) {
      const dl = Object.assign(document.createElement('datalist'), { id: 'modal-datalist' });
      dl.innerHTML = datalist.map((v) => `<option value="${esc(v)}">`).join('');
      document.body.append(dl);
      inp.setAttribute('list', 'modal-datalist');
    }
    wrap.classList.remove('hidden');
    (input ? inp : $('#modal-ok')).focus();

    const done = (v) => {
      wrap.classList.add('hidden');
      $('#modal-form').onsubmit = null;
      $('#modal-cancel').onclick = null;
      wrap.onkeydown = null;
      resolve(v);
    };
    $('#modal-form').onsubmit = (e) => {
      e.preventDefault();
      if (input && !inp.value.trim()) return inp.focus();
      done(input ? inp.value : '');
    };
    $('#modal-cancel').onclick = () => done(null);
    wrap.onkeydown = (e) => e.key === 'Escape' && done(null);
  });
}

// ------------------------------------------------------------------ console

const consoleHistory = [];
let historyPos = 0;

function logConsole(kind, text) {
  const out = $('#console-out');
  const el = document.createElement('div');
  el.className = kind;
  el.textContent = text;
  out.append(el);
  while (out.childElementCount > 400) out.firstElementChild.remove();
  out.scrollTop = out.scrollHeight;
}

function toggleConsole(force) {
  const el = $('#console');
  const show = force ?? el.classList.contains('hidden');
  el.classList.toggle('hidden', !show);
  if (show) $('#console-input').focus();
}

async function runConsole(line) {
  line = line.trim();
  if (!line) return;
  toggleConsole(true);
  consoleHistory.push(line);
  historyPos = consoleHistory.length;
  if (line === 'clear' || line === 'cls') {
    $('#console-out').innerHTML = '';
    return;
  }
  logConsole('cmd', `git ${line.replace(/^git\s+/, '')}`);
  if (!S.id) return logConsole('err', '먼저 저장소를 여세요.');
  try {
    const r = await api('POST', repoApi('console'), { line });
    logConsole(r.code === 0 ? 'ok' : 'err', r.output || '(출력 없음)');
    if (r.refresh) await refreshAll(S.selected);
  } catch (e) {
    logConsole('err', e.message);
  }
}

// ------------------------------------------------------------------ events

$('#open-form').addEventListener('submit', (e) => {
  e.preventDefault();
  openRepo($('#url-input').value);
});
$('#btn-fetch').addEventListener('click', doFetch);
$('#btn-branch').addEventListener('click', () => createRef('branch', S.selected));
$('#btn-tag').addEventListener('click', () => createRef('tag', S.selected));
$('#btn-console').addEventListener('click', () => toggleConsole());

const hist = $('#hist-body');
hist.tabIndex = 0;
hist.addEventListener('click', (e) => {
  const row = e.target.closest('.row');
  if (row) selectCommit(row.dataset.sha);
});
hist.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.row');
  if (row) commitMenu(e, row.dataset.sha);
});
hist.addEventListener('scroll', () => {
  if (hist.scrollTop + hist.clientHeight > hist.scrollHeight - ROW_H * 20) loadMore();
});
hist.addEventListener('keydown', (e) => {
  if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(e.key) || !S.commits.length) return;
  e.preventDefault();
  const cur = S.index.get(S.selected) ?? -1;
  const page = Math.max(1, Math.floor(hist.clientHeight / ROW_H) - 1);
  const delta = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page, Home: -Infinity, End: Infinity }[e.key];
  const n = Math.max(0, Math.min(S.commits.length - 1, cur + delta));
  selectCommit(S.commits[n].sha, true);
  if (n > S.commits.length - 30) loadMore();
});

$('#sidebar').addEventListener('click', (e) => {
  const h3 = e.target.closest('h3[data-toggle]');
  if (h3) return h3.parentElement.classList.toggle('collapsed');
  const item = e.target.closest('[data-ref]');
  if (item) setRefFilter(item.dataset.ref);
});
$('#sidebar').addEventListener('contextmenu', (e) => {
  const item = e.target.closest('li[data-ref]');
  if (item) refMenu(e, item.dataset.ref);
});

$('#commit-info').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-sha]');
  if (a) return jumpTo(a.dataset.sha);
  const b = e.target.closest('[data-copy]');
  if (b) copy(b.dataset.copy);
});
$('#commit-info').addEventListener('change', (e) => {
  if (e.target.id === 'parent-select' && S.commit) loadCommit(S.commit.sha, Number(e.target.value));
});
$('#file-list').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-path]');
  if (li) selectFile(li.dataset.path);
});

$('#console-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const inp = $('#console-input');
  const line = inp.value;
  inp.value = '';
  runConsole(line);
});
$('#console-input').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  e.preventDefault();
  historyPos = Math.max(0, Math.min(consoleHistory.length, historyPos + (e.key === 'ArrowUp' ? -1 : 1)));
  e.target.value = consoleHistory[historyPos] ?? '';
});

document.addEventListener('click', (e) => {
  if (!menu.contains(e.target)) hideMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideMenu();
  if (e.key === '`' && e.ctrlKey) {
    e.preventDefault();
    toggleConsole();
  }
});
window.addEventListener('blur', hideMenu);
window.addEventListener('resize', hideMenu);

// ------------------------------------------------------------------ resizable layout

/**
 * 드래그 핸들 하나를 CSS 변수 하나에 연결한다.
 * - get(): 드래그 시작 시 현재 크기(px)
 * - limits(): 드래그 시작 시 [최소, 최대]
 * - invert: 핸들이 대상 영역의 왼쪽/위에 있어 마우스와 반대로 커지는 경우
 * 더블클릭하면 기본값으로 되돌린다.
 */
function resizable(handle, { varName, axis, get, limits, invert = false, onReset }) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    handle.setPointerCapture(e.pointerId);
    const pos = (ev) => (axis === 'x' ? ev.clientX : ev.clientY);
    const start = pos(e);
    const startVal = get();
    const [min, max] = limits(startVal);
    const bodyClass = axis === 'x' ? 'resizing-x' : 'resizing-y';
    document.body.classList.add(bodyClass);
    handle.classList.add('dragging');
    const move = (ev) => {
      const d = pos(ev) - start;
      const v = startVal + (invert ? -d : d);
      setLayoutVar(varName, Math.round(Math.max(min, Math.min(Math.max(min, max), v))));
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      document.body.classList.remove(bodyClass);
      handle.classList.remove('dragging');
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  });
  handle.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    resetLayoutVar(varName);
    onReset?.();
  });
}

const rect = (sel) => (typeof sel === 'string' ? $(sel) : sel).getBoundingClientRect();
const consoleHeight = () => ($('#console').classList.contains('hidden') ? 0 : rect('#console').height);

// 왼쪽 사이드바 너비
resizable($('#sidebar-split'), {
  varName: '--sidebar-w',
  axis: 'x',
  get: () => rect('#sidebar').width,
  limits: () => [140, Math.min(600, window.innerWidth - 400)],
});

// 히스토리 열 너비: 그래프는 오른쪽 경계, 날짜/작성자/커밋은 왼쪽 경계를 잡는다 (설명 열이 남는 폭을 차지)
const headCells = () => document.querySelectorAll('#history .hist-head > .hc');
document.querySelectorAll('#history .col-resizer').forEach((handle) => {
  const col = Number(handle.dataset.col);
  const isGraph = col === 0;
  resizable(handle, {
    varName: handle.dataset.var,
    axis: 'x',
    invert: !isGraph,
    get: () => headCells()[col].getBoundingClientRect().width,
    // 설명 열이 최소 120px 은 남도록
    limits: (cur) => [isGraph ? 16 : 40, cur + headCells()[1].getBoundingClientRect().width - 120],
    onReset: isGraph ? applyAutoGraphWidth : undefined,
  });
});

// 히스토리 목록 ↔ 상세 영역 높이
resizable($('#splitter'), {
  varName: '--detail-h',
  axis: 'y',
  invert: true,
  get: () => rect('#detail').height,
  limits: () => [80, rect('.content').height - consoleHeight() - 120],
});

// 상세: 파일 목록 영역 ↔ diff 영역 너비
resizable($('#files-split'), {
  varName: '--files-w',
  axis: 'x',
  get: () => rect('.files-pane').width,
  limits: () => [160, rect('#detail').width - 200],
});

// 상세: 커밋 정보 ↔ 변경 파일 목록 높이
resizable($('#info-split'), {
  varName: '--info-h',
  axis: 'y',
  get: () => rect('#commit-info').height,
  limits: () => [30, rect('.files-pane').height - 50],
});

// 콘솔 높이
resizable($('#console-split'), {
  varName: '--console-h',
  axis: 'y',
  invert: true,
  get: () => rect('#console').height,
  limits: () => [80, rect('.content').height - 200],
});

// 사이드바 접기/펴기 (왼쪽 상단 아이콘)
$('#btn-sidebar').addEventListener('click', () => {
  const collapsed = document.body.classList.toggle('sidebar-collapsed');
  layout.sidebarCollapsed = collapsed;
  saveLayout();
});

// ?url=... 로 열기
const initial = new URLSearchParams(location.search).get('url');
if (initial) {
  $('#url-input').value = initial;
  openRepo(initial);
}
logConsole('info', "명령어 콘솔 — 'help' 를 입력하면 사용 가능한 명령을 볼 수 있습니다.");
