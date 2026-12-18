// git-history-lite server
// - 원격 저장소를 "blobless bare partial clone" 으로 OS 임시 폴더에만 받아둔다 (커밋/트리만, 파일 내용 X).
// - DB, 메모리 상태 저장 없음. 임시 폴더는 유휴 시간이 지나거나 서버 종료 시 삭제된다.
// - 의존성 없음 (Node 내장 모듈 + 시스템 git).

import http from 'node:http';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const CACHE_ROOT = path.join(os.tmpdir(), 'git-history-lite');
const IDLE_MS = (Number(process.env.IDLE_MINUTES) || 30) * 60_000;
const CLONE_TIMEOUT = (Number(process.env.CLONE_TIMEOUT_MINUTES) || 10) * 60_000;
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const MAX_OUTPUT = 1024 * 1024; // 콘솔/diff 출력 상한 (1MB)

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0', // 자격증명 프롬프트로 멈추지 않도록
  GCM_INTERACTIVE: 'never',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  GIT_SSH_COMMAND:
    process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
};

// 모든 git 호출에 붙는 안전 옵션
const GIT_BASE = [
  '-c', 'protocol.file.allow=never',
  '-c', 'protocol.ext.allow=never',
  '-c', 'color.ui=never',
  '-c', 'core.quotepath=false',
  '--no-pager',
  '--literal-pathspecs',
];

// ---------------------------------------------------------------- utils

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const maskSecrets = (s) => String(s).replace(/(\/\/[^/:@\s]+):[^/@\s]+@/g, '$1:***@');

/** git 실행. 출력이 MAX(바이트)를 넘으면 잘라내고 truncated=true. */
function git(args, { cwd, timeout = 60_000, max = 64 * 1024 * 1024, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...GIT_BASE, ...args], {
      cwd,
      env: GIT_ENV,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], // stdin 을 읽는 명령(shortlog 등)이 멈추지 않도록
    });
    const out = [];
    const err = [];
    let outLen = 0;
    let truncated = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);

    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      if (outLen + chunk.length > max) {
        out.push(chunk.subarray(0, max - outLen));
        truncated = true;
        child.kill();
        return;
      }
      out.push(chunk);
      outLen += chunk.length;
    });
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new HttpError(500, `git 실행 실패: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = maskSecrets(Buffer.concat(err).toString('utf8').trim());
      if (timedOut) return reject(new HttpError(504, 'git 명령 시간 초과'));
      if (code !== 0 && !truncated && !allowFail) {
        return reject(new HttpError(400, stderr || `git 종료 코드 ${code}`));
      }
      resolve({ stdout, stderr, code: truncated ? 0 : code, truncated });
    });
  });
}

const gitOut = async (args, opts) => (await git(args, opts)).stdout;

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function touch(dir) {
  const now = new Date();
  fs.utimes(dir, now, now).catch(() => {});
}

// ---------------------------------------------------------------- validation

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ID_RE = /^[0-9a-f]{16}$/;

function validateUrl(raw) {
  const url = String(raw || '').trim();
  if (!url || url.length > 2000 || /\s/.test(url) || url.startsWith('-')) {
    throw new HttpError(400, '올바른 git URL을 입력하세요.');
  }
  if (/^(https?|ssh|git):\/\/[^/]+\/.+/i.test(url)) return url;
  if (/^[\w.-]+@[\w.-]+:(?!\/)[^\s]+$/.test(url)) return url; // git@host:owner/repo.git
  throw new HttpError(400, '지원하는 형식: https://…, ssh://…, git://…, git@host:path');
}

function validateSha(sha) {
  if (!SHA_RE.test(String(sha || ''))) throw new HttpError(400, '잘못된 커밋 SHA');
  return sha;
}

async function validateNewRefName(dir, kind, name) {
  name = String(name || '').trim();
  if (!name || name.startsWith('-') || name.length > 200) throw new HttpError(400, '잘못된 이름');
  const full = `refs/${kind === 'branch' ? 'heads' : 'tags'}/${name}`;
  const { code } = await git(['check-ref-format', full], { cwd: dir, allowFail: true });
  if (code !== 0) throw new HttpError(400, `git에서 허용하지 않는 이름: ${name}`);
  return full;
}

// ---------------------------------------------------------------- repo cache

const repoIdOf = (url) => crypto.createHash('sha256').update(url).digest('hex').slice(0, 16);
const inflight = new Map(); // 진행 중인 clone/fetch 만 (완료되면 제거)

async function openRepo(url) {
  const id = repoIdOf(url);
  if (inflight.has(id)) return inflight.get(id);

  const dir = path.join(CACHE_ROOT, id);
  const task = (async () => {
    if (await exists(path.join(dir, 'HEAD'))) {
      await git(['fetch', '--prune', 'origin'], { cwd: dir, timeout: CLONE_TIMEOUT });
      touch(dir);
      return id;
    }
    await fs.mkdir(CACHE_ROOT, { recursive: true });
    const tmp = path.join(CACHE_ROOT, `${id}.tmp-${crypto.randomBytes(4).toString('hex')}`);
    try {
      // 파일 내용(blob)은 받지 않는다. 커밋/트리만. diff 를 볼 때 필요한 blob 만 지연 다운로드된다.
      await git(['clone', '--bare', '--filter=blob:none', '--', url, tmp], { timeout: CLONE_TIMEOUT });
      await git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*'], { cwd: tmp });
      await git(['config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*'], { cwd: tmp });
      await git(['config', 'core.logAllRefUpdates', 'false'], { cwd: tmp });
      await git(['config', 'gc.auto', '0'], { cwd: tmp });
      await fs.rename(tmp, dir);
    } catch (e) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
    return id;
  })().finally(() => inflight.delete(id));

  inflight.set(id, task);
  return task;
}

async function repoDir(id) {
  if (!ID_RE.test(id)) throw new HttpError(400, '잘못된 저장소 ID');
  const dir = path.join(CACHE_ROOT, id);
  if (!(await exists(path.join(dir, 'HEAD')))) {
    throw new HttpError(410, '저장소 캐시가 만료되었습니다. 다시 열어주세요.');
  }
  touch(dir);
  return dir;
}

async function sweep(all = false) {
  let entries;
  try {
    entries = await fs.readdir(CACHE_ROOT);
  } catch {
    return;
  }
  const now = Date.now();
  await Promise.all(
    entries.map(async (name) => {
      const id = name.slice(0, 16);
      if (!all && inflight.has(id)) return;
      const p = path.join(CACHE_ROOT, name);
      try {
        const st = await fs.stat(p);
        const limit = name.includes('.tmp-') ? CLONE_TIMEOUT * 2 : IDLE_MS;
        if (all || now - st.mtimeMs > limit) await fs.rm(p, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }),
  );
}

// ---------------------------------------------------------------- git queries

async function getRefs(dir) {
  const out = await gitOut(
    [
      'for-each-ref',
      '--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(creatordate:unix)',
      'refs/heads',
      'refs/tags',
    ],
    { cwd: dir },
  );
  const branches = [];
  const tags = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [ref, obj, peeled, date] = line.split('\x1f');
    const sha = peeled || obj;
    if (ref.startsWith('refs/heads/')) branches.push({ ref, name: ref.slice(11), sha });
    else tags.push({ ref, name: ref.slice(10), sha, date: Number(date) || 0 });
  }
  tags.sort((a, b) => b.date - a.date || a.name.localeCompare(b.name));
  const { stdout, code } = await git(['symbolic-ref', '-q', 'HEAD'], { cwd: dir, allowFail: true });
  const head = code === 0 ? stdout.trim().replace(/^refs\/heads\//, '') : null;
  return { head, branches, tags };
}

const LOG_FMT = '%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e';

async function getLog(dir, { skip, limit, ref }) {
  const args = ['log', '--topo-order', `--format=${LOG_FMT}`, `--skip=${skip}`, `--max-count=${limit + 1}`];
  if (ref) {
    const { branches, tags } = await getRefs(dir);
    if (![...branches, ...tags].some((r) => r.ref === ref)) throw new HttpError(400, '존재하지 않는 ref');
    args.push(ref, '--');
  } else {
    args.push('--all');
  }
  const { stdout, code } = await git(args, { cwd: dir, allowFail: true });
  if (code !== 0) return { commits: [], hasMore: false }; // 빈 저장소
  const commits = stdout
    .split('\x1e')
    .map((s) => s.replace(/^\n/, ''))
    .filter(Boolean)
    .map((rec) => {
      const [sha, parents, author, email, time, subject] = rec.split('\x1f');
      return { sha, parents: parents ? parents.split(' ') : [], author, email, time: Number(time), subject };
    });
  const hasMore = commits.length > limit;
  return { commits: commits.slice(0, limit), hasMore };
}

async function getCommit(dir, sha, parentIndex = 0) {
  const meta = await gitOut(
    ['show', '-s', '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B', sha],
    { cwd: dir },
  );
  const [h, parents, an, ae, at, cn, ce, ct, ...body] = meta.split('\x1f');
  const parentList = parents ? parents.split(' ') : [];
  const parent = parentList[parentIndex] || null;
  const args = ['diff-tree', '-r', '-z', '--no-commit-id', '--no-renames', '--name-status'];
  if (parent) args.push(parent, sha);
  else args.push('--root', sha);
  const raw = await gitOut(args, { cwd: dir });
  const parts = raw.split('\0').filter((p) => p !== '');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i], path: parts[i + 1] });
  return {
    sha: h,
    parents: parentList,
    parent,
    author: an,
    email: ae,
    time: Number(at),
    committer: cn,
    committerEmail: ce,
    commitTime: Number(ct),
    message: body.join('\x1f').trimEnd(),
    files,
  };
}

async function getDiff(dir, sha, filePath, parent) {
  if (!filePath || filePath.length > 4096) throw new HttpError(400, '잘못된 파일 경로');
  const args = parent
    ? ['diff', '--no-ext-diff', '--no-textconv', '-U3', parent, sha, '--', filePath]
    : ['show', '--no-ext-diff', '--no-textconv', '--format=', sha, '--', filePath];
  // 필요한 blob 2개가 이 시점에 원격에서 지연 다운로드된다.
  const { stdout, truncated } = await git(args, { cwd: dir, timeout: 120_000, max: MAX_OUTPUT });
  return { diff: stdout, truncated };
}

// ---------------------------------------------------------------- write commands (원격에 push)

async function runCommand(dir, body) {
  const { action } = body || {};
  const refs = await getRefs(dir);
  const allRefs = [...refs.branches, ...refs.tags];
  let pushArgs;

  switch (action) {
    case 'create-branch':
    case 'create-tag': {
      const kind = action === 'create-branch' ? 'branch' : 'tag';
      const sha = validateSha(body.sha);
      const full = await validateNewRefName(dir, kind, body.name);
      if (allRefs.some((r) => r.ref === full)) throw new HttpError(409, `이미 존재합니다: ${body.name}`);
      pushArgs = ['push', 'origin', `${sha}:${full}`];
      break;
    }
    case 'delete-ref': {
      const target = allRefs.find((r) => r.ref === body.ref);
      if (!target) throw new HttpError(404, '존재하지 않는 ref');
      if (target.ref === `refs/heads/${refs.head}`) throw new HttpError(400, '기본(HEAD) 브랜치는 삭제할 수 없습니다.');
      pushArgs = ['push', 'origin', '--delete', target.ref];
      break;
    }
    case 'fast-forward': {
      const sha = validateSha(body.sha);
      const target = refs.branches.find((r) => r.ref === body.ref);
      if (!target) throw new HttpError(404, '존재하지 않는 브랜치');
      const { code } = await git(['merge-base', '--is-ancestor', target.sha, sha], { cwd: dir, allowFail: true });
      if (code !== 0) throw new HttpError(400, `fast-forward 불가: ${target.name} 이(가) 이 커밋의 조상이 아닙니다.`);
      pushArgs = ['push', 'origin', `${sha}:${target.ref}`]; // force 없음
      break;
    }
    default:
      throw new HttpError(400, '알 수 없는 명령');
  }

  const res = await git(pushArgs, { cwd: dir, timeout: CLONE_TIMEOUT });
  await git(['fetch', '--prune', 'origin'], { cwd: dir, timeout: CLONE_TIMEOUT });
  return { command: `git ${pushArgs.join(' ')}`, output: [res.stdout, res.stderr].filter(Boolean).join('\n') };
}

// ---------------------------------------------------------------- console (읽기 전용 git 명령 화이트리스트)

// flags: 허용 옵션, valued: 다음 토큰을 값으로 받는 옵션, revs: '--' 앞 위치 인자를 리비전으로 검증
const CONSOLE = {
  log: {
    revs: true,
    numeric: true,
    flags: ['--oneline', '--graph', '--decorate', '--all', '-n', '--max-count', '--skip', '--author',
      '--committer', '--grep', '--since', '--after', '--until', '--before', '--stat', '--shortstat',
      '--name-status', '--name-only', '--first-parent', '--merges', '--no-merges', '-i',
      '--regexp-ignore-case', '--reverse', '--format', '--pretty', '--date', '--abbrev-commit',
      '--topo-order', '--date-order', '-p', '--patch', '--follow', '--all-match', '--invert-grep'],
    valued: ['-n', '--max-count', '--skip', '--author', '--committer', '--grep', '--since', '--after',
      '--until', '--before'],
  },
  show: {
    revs: true,
    flags: ['--stat', '--shortstat', '--name-status', '--name-only', '--oneline', '--format', '--pretty',
      '-s', '--no-patch', '--date', '--abbrev-commit', '-w', '--ignore-all-space'],
  },
  diff: {
    revs: true,
    flags: ['--stat', '--shortstat', '--name-status', '--name-only', '--numstat', '-w',
      '--ignore-all-space', '-U', '--unified'],
    numericPrefix: ['-U'],
  },
  'ls-tree': { revs: true, flags: ['-r', '-d', '-t', '-l', '--long', '--name-only', '--abbrev'] },
  'rev-parse': { revs: true, flags: ['--short', '--abbrev-ref', '--verify', '--symbolic-full-name'] },
  'rev-list': {
    revs: true,
    numeric: true,
    flags: ['--count', '--all', '--first-parent', '--merges', '--no-merges', '-n', '--max-count',
      '--author', '--since', '--until', '--reverse', '--left-right'],
    valued: ['-n', '--max-count', '--author', '--since', '--until'],
  },
  shortlog: {
    revs: true,
    flags: ['-s', '-n', '-e', '-sn', '-ns', '-sne', '--summary', '--numbered', '--email', '--all',
      '--no-merges', '--since', '--until'],
    valued: ['--since', '--until'],
  },
  describe: { revs: true, flags: ['--tags', '--always', '--long', '--abbrev', '--contains', '--all'] },
  'merge-base': { revs: true, flags: ['--is-ancestor', '--all', '--octopus', '--fork-point'] },
  'cat-file': { revs: true, flags: ['-p', '-t', '-s'] },
  blame: {
    revs: true,
    flags: ['-w', '-s', '-e', '-l', '-L', '--date', '--show-email'],
    valued: ['-L'],
    numericPrefix: ['-L'],
  },
  branch: {
    listOnly: true,
    flags: ['-v', '-vv', '--verbose', '-l', '--list', '--contains', '--no-contains', '--merged',
      '--no-merged', '--points-at', '--sort', '--format'],
    valued: ['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort'],
  },
  tag: {
    listOnly: true,
    flags: ['-l', '--list', '-n', '--contains', '--no-contains', '--merged', '--no-merged',
      '--points-at', '--sort', '--format'],
    valued: ['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort'],
  },
  'count-objects': { flags: ['-v', '-H', '-vH'] },
};
const LIST_FLAGS = ['-l', '--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at'];

function tokenize(line) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
    }
  }
  if (quote) throw new HttpError(400, '따옴표가 닫히지 않았습니다.');
  if (started || cur) out.push(cur);
  return out;
}

async function verifyRevision(dir, arg) {
  // a..b / a...b / ^a 형태 지원. 각 부분이 실제 객체로 해석되어야 한다 (파일 경로 차단).
  const parts = arg.replace(/^\^/, '').split(/\.{2,3}/).filter(Boolean);
  if (!parts.length) throw new HttpError(400, `잘못된 리비전: ${arg}`);
  for (const p of parts) {
    const { code } = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', p], {
      cwd: dir,
      allowFail: true,
    });
    if (code !== 0) throw new HttpError(400, `리비전을 찾을 수 없습니다: ${p}  (파일 경로는 -- 뒤에 쓰세요)`);
  }
}

const CONSOLE_HELP = `읽기 전용 git 명령을 실행합니다. (앞의 'git' 은 생략 가능)
  허용: ${Object.keys(CONSOLE).join(', ')}, fetch
  예)  log --oneline -n 20 main
       show --stat HEAD
       diff --stat v1.0 main
       ls-tree -r --name-only HEAD
       blame -L 1,20 HEAD -- README.md
       shortlog -sn --all
  브랜치/태그 생성·삭제는 커밋/브랜치 우클릭 메뉴를 사용하세요.`;

async function runConsole(dir, line) {
  let tokens = tokenize(String(line || '').trim());
  if (tokens[0] === 'git') tokens = tokens.slice(1);
  if (!tokens.length || tokens[0] === 'help') return { command: 'help', output: CONSOLE_HELP, code: 0 };

  const [sub, ...args] = tokens;
  if (sub === 'fetch') {
    const r = await git(['fetch', '--prune', 'origin'], { cwd: dir, timeout: CLONE_TIMEOUT });
    return { command: 'git fetch --prune origin', output: r.stderr || '최신 상태입니다.', code: 0, refresh: true };
  }
  const spec = CONSOLE[sub];
  if (!spec) throw new HttpError(400, `허용되지 않은 명령: ${sub}  ('help' 참고)`);

  let afterDashes = false;
  let expectValue = false;
  const positionals = [];
  for (const a of args) {
    if (afterDashes) continue; // -- 뒤는 경로 (literal pathspec, 저장소 밖 경로는 git 이 거부)
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (a === '--') {
      if (spec.listOnly) throw new HttpError(400, `'${sub}' 에서는 -- 를 쓸 수 없습니다.`);
      afterDashes = true;
      continue;
    }
    if (a.startsWith('-')) {
      const base = a.split('=')[0];
      const ok =
        spec.flags.includes(base) ||
        (spec.numeric && /^-n?\d+$/.test(a)) ||
        (spec.numericPrefix || []).some((p) => a.startsWith(p) && /^[\d,]+$/.test(a.slice(p.length)));
      if (!ok) throw new HttpError(400, `허용되지 않은 옵션: ${base}`);
      if ((spec.valued || []).includes(a) && !a.includes('=')) expectValue = true;
      continue;
    }
    positionals.push(a);
  }

  if (spec.listOnly && positionals.length && !args.some((a) => LIST_FLAGS.includes(a.split('=')[0]))) {
    throw new HttpError(400, `'${sub}' 는 조회만 가능합니다. 패턴 검색은 -l <패턴> 을 쓰세요.`);
  }
  if (spec.revs) for (const p of positionals) await verifyRevision(dir, p);
  // bare 저장소에서 git diff 는 리비전이 부족하면 --no-index 로 빠져 서버 파일을 읽을 수 있다 → 반드시 두 리비전
  if (sub === 'diff') {
    const n = positionals.reduce((sum, p) => sum + (p.includes('..') ? 2 : 1), 0);
    if (n !== 2) throw new HttpError(400, 'diff 는 두 리비전을 지정하세요. 예) diff v1.0 main  /  diff main~3..main');
  }

  const r = await git([sub, ...args], { cwd: dir, timeout: 60_000, max: MAX_OUTPUT, allowFail: true });
  let output = [r.stdout, r.stderr].filter(Boolean).join(r.stdout && r.stderr ? '\n' : '');
  if (r.truncated) output += '\n… (출력이 1MB를 넘어 잘렸습니다)';
  return { command: `git ${tokens.join(' ')}`, output, code: r.code };
}

// ---------------------------------------------------------------- http

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let len = 0;
  for await (const c of req) {
    len += c.length;
    if (len > 64 * 1024) throw new HttpError(413, '요청이 너무 큽니다.');
    chunks.push(c);
  }
  if (!len) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '잘못된 JSON');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 404, { error: 'Not found' });
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

async function handleApi(req, res, url) {
  const { pathname, searchParams: q } = url;
  const m = pathname.match(/^\/api\/repos(?:\/([^/]+)(?:\/(.+))?)?$/);
  if (!m) throw new HttpError(404, 'Not found');
  const [, id, action] = m;
  const method = req.method;

  if (!id && method === 'POST') {
    const body = await readJson(req);
    const repoUrl = validateUrl(body.url);
    const repoId = await openRepo(repoUrl);
    return sendJson(res, 200, { id: repoId, url: maskSecrets(repoUrl) });
  }
  if (!id) throw new HttpError(404, 'Not found');

  if (!action && method === 'DELETE') {
    if (!ID_RE.test(id)) throw new HttpError(400, '잘못된 저장소 ID');
    if (!inflight.has(id)) await fs.rm(path.join(CACHE_ROOT, id), { recursive: true, force: true });
    return sendJson(res, 200, { ok: true });
  }

  const dir = await repoDir(id);

  if (action === 'refs' && method === 'GET') return sendJson(res, 200, await getRefs(dir));

  if (action === 'log' && method === 'GET') {
    const skip = Math.max(0, Number(q.get('skip')) || 0);
    const limit = Math.min(1000, Math.max(1, Number(q.get('limit')) || 200));
    return sendJson(res, 200, await getLog(dir, { skip, limit, ref: q.get('ref') || null }));
  }

  const cm = action && action.match(/^commits\/([0-9a-f]+)$/);
  if (cm && method === 'GET') {
    const parentIndex = Math.max(0, Number(q.get('parent')) || 0);
    return sendJson(res, 200, await getCommit(dir, validateSha(cm[1]), parentIndex));
  }

  if (action === 'diff' && method === 'GET') {
    const sha = validateSha(q.get('sha'));
    const parent = q.get('parent') ? validateSha(q.get('parent')) : null;
    return sendJson(res, 200, await getDiff(dir, sha, q.get('path'), parent));
  }

  if (action === 'fetch' && method === 'POST') {
    const r = await git(['fetch', '--prune', 'origin'], { cwd: dir, timeout: CLONE_TIMEOUT });
    return sendJson(res, 200, { output: r.stderr });
  }

  if (action === 'command' && method === 'POST') return sendJson(res, 200, await runCommand(dir, await readJson(req)));

  if (action === 'console' && method === 'POST') {
    const body = await readJson(req);
    return sendJson(res, 200, await runConsole(dir, body.line));
  }

  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else if (req.method === 'GET') await serveStatic(req, res, url.pathname);
    else sendJson(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    if (!res.headersSent) sendJson(res, status, { error: e.message || '서버 오류' });
  }
});

// 시작 시 이전 실행의 잔여 캐시 삭제, 주기적으로 유휴 캐시 삭제, 종료 시 전부 삭제
await sweep(true);
setInterval(() => sweep(false), 60_000).unref();
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await sweep(true);
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => {
  console.log(`git-history-lite: http://${HOST}:${PORT}`);
  console.log(`임시 캐시 위치: ${CACHE_ROOT} (유휴 ${IDLE_MS / 60000}분 후 자동 삭제)`);
});
