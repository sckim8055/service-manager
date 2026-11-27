// service-manager: 이 PC의 개발 서비스를 한 화면에서 시작/종료한다.
// 외부 패키지 없이 Node 18+ 만으로 동작한다. 설정은 services.json 하나.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'services.json');
const STATE_FILE = path.join(ROOT, 'run', 'state.json');
const LOG_DIR = path.join(ROOT, 'logs');
const PUBLIC_DIR = path.join(ROOT, 'public');
const IS_WIN = process.platform === 'win32';
fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

// ---------------------------------------------------------------- 설정·상태 파일
function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, ''));
}
function saveConfig(cfg) {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  try { fs.copyFileSync(CONFIG_FILE, CONFIG_FILE + '.bak'); } catch {}
  fs.renameSync(tmp, CONFIG_FILE);
}
let state = {};
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
function saveState() { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }

// ---------------------------------------------------------------- 템플릿
// {VAR}            services.json 의 vars 값
// {port}           이 서비스의 포트
// {port:<id>}      다른 서비스의 포트 (예: 프론트가 부르는 백엔드 포트)
// {file:<경로>}     파일 내용(비밀번호 등). 화면에는 절대 내보내지 않는다.
function resolve(text, svc, cfg, opts = {}) {
  if (text == null) return text;
  let out = String(text);
  for (let i = 0; i < 3; i++) {           // vars 안에 vars 가 있을 수 있다
    out = out.replace(/\{([A-Z][A-Z0-9_]*)\}/g, (m, k) => (cfg.vars && k in cfg.vars ? cfg.vars[k] : m));
  }
  out = out.replace(/\{port\}/g, () => {
    if (svc.port == null) throw new Error(`${svc.id}: {port} 를 쓰는데 포트가 없습니다`);
    return String(svc.port);
  });
  out = out.replace(/\{port:([a-z0-9-]+)\}/g, (m, id) => {
    const other = cfg.services.find((s) => s.id === id);
    if (!other || other.port == null) throw new Error(`${svc.id}: {port:${id}} 를 찾을 수 없습니다`);
    return String(other.port);
  });
  out = out.replace(/\{file:([^}]+)\}/g, (m, p) => {
    if (opts.hideFiles) return '***';
    return fs.readFileSync(p, 'utf8').trim();
  });
  return out;
}

// 다른 서비스의 포트를 참조하는 서비스 목록 (포트를 바꾸면 이들도 재시작해야 한다)
function referencesTo(id, cfg) {
  const re = new RegExp(`\\{port:${id}\\}`);
  return cfg.services.filter((s) => s.id !== id && JSON.stringify(s).match(re)).map((s) => s.id);
}

// 로그 수준: svc.logLevel('' = 서비스 기본값, error·warn·info·debug·trace).
//   levelArgs: 시작 명령에 넣을 글. {level} 은 levelMap 으로 바꾼 단어(없으면 소문자 수준), {LEVEL} 은 대문자.
//             시작 명령 안에 {loglevel} 이 있으면 그 자리에, 없으면 끝에 붙는다.
//   levelEnv : 더할 환경변수 (값의 {level}·{LEVEL} 도 같은 방식).
//   levelMap : 수준 → 서비스가 쓰는 단어 (예: uvicorn 은 warn → warning, 영수증 봇은 debug → --verbose, 나머지 → 빈 값).
// 예전 설정(debug:true + debugArgs/debugEnv)도 '디버그' 로 읽는다.
const LEVELS = ['error', 'warn', 'info', 'debug', 'trace'];
function levelOf(svc) {
  if (svc.logLevel && LEVELS.includes(svc.logLevel)) return svc.logLevel;
  return svc.debug ? 'debug' : '';
}
function levelWord(svc, lv) { const m = svc.levelMap || {}; return Object.prototype.hasOwnProperty.call(m, lv) ? String(m[lv]) : lv; }
function fillLevel(text, svc, lv) { const w = levelWord(svc, lv); return String(text).split('{level}').join(w).split('{LEVEL}').join(w.toUpperCase()); }
function levelExtra(svc) {
  const lv = levelOf(svc);
  if (!lv) return { args: '', env: {} };
  if (svc.levelArgs || svc.levelEnv) {
    const args = svc.levelArgs ? fillLevel(svc.levelArgs, svc, lv).trim() : '';
    const env = Object.fromEntries(Object.entries(svc.levelEnv || {}).map(([k, v]) => [k, fillLevel(v, svc, lv)]).filter(([, v]) => v !== ''));
    return { args, env };
  }
  return lv === 'debug' ? { args: (svc.debugArgs || '').trim(), env: svc.debugEnv || {} } : { args: '', env: {} };   // 예전 설정
}
// 빌드 결과가 있으면 다른 명령으로 시작: startBuilt + builtMarker(실행 폴더 기준 파일, 예: .next\\BUILD_ID).
// (시작 명령 안에 if exist … else … 를 쓰면 출력을 logpipe 로 넘기는 파이프 안에서 cmd 가 제대로 실행하지 못한다 — 시험으로 확인)
function builtNow(svc, cfg) {
  if (!svc.startBuilt || !svc.builtMarker) return false;
  try { return fs.existsSync(path.join(resolve(svc.cwd, svc, cfg), svc.builtMarker)); } catch { return false; }
}
function startCmd(svc, cfg) {
  const a = levelExtra(svc).args, extra = a ? ' ' + a : '';
  let s = (cfg && builtNow(svc, cfg) ? svc.startBuilt : svc.start) || '';
  for (const slot of ['{loglevel}', '{debug}']) if (s.includes(slot)) return s.split(slot).join(extra);
  return s + extra;
}
function envWithLevel(svc) { return { ...(svc.env || {}), ...levelExtra(svc).env }; }
function buildEnv(svc, cfg) {
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };   // 파이프로 넘길 때 파이썬이 출력을 모아 두지 않게
  const findKey = (k) => Object.keys(env).find((x) => x.toUpperCase() === k.toUpperCase()) || k;
  for (const [rawKey, rawVal] of Object.entries(envWithLevel(svc))) {
    const val = resolve(rawVal, svc, cfg);
    if (rawKey.endsWith('+')) {                       // "PATH+": 앞에 덧붙인다
      const k = findKey(rawKey.slice(0, -1));
      env[k] = val + (IS_WIN ? ';' : ':') + (env[k] || '');
    } else {
      env[findKey(rawKey)] = val;
    }
  }
  return env;
}

// ---------------------------------------------------------------- OS 도우미
function run(file, args, opts = {}) {
  return new Promise((res) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// cmd 한 줄 실행 (preStart, 명령형 서비스의 start/stop/status). 출력은 로그 파일에 남긴다.
function runShell(cmdline, svc, cfg, logFd, timeoutMs = 300000) {
  return new Promise((res) => {
    const line = IS_WIN ? `chcp 65001>nul & ${cmdline}` : cmdline;
    if (logFd != null) fs.writeSync(logFd, `\n[manager] $ ${maskSecrets(cmdline)}\n`);
    const child = spawn(line, { cwd: resolve(svc.cwd, svc, cfg), env: buildEnv(svc, cfg), shell: true, windowsHide: true,
      stdio: ['ignore', logFd ?? 'pipe', logFd ?? 'pipe'] });
    let out = '';
    if (logFd == null) { child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d)); }
    const t = setTimeout(() => { killTree(child.pid); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(t); res({ code: 1, out: String(e) }); });
    child.on('exit', (code) => { clearTimeout(t); res({ code: code ?? 1, out }); });
  });
}
function maskSecrets(s) { return String(s).replace(/(postgres(?:ql)?:\/\/[^:]+:)[^@]+@/g, '$1***@'); }

async function killTree(pid) {
  if (!pid) return;
  if (IS_WIN) await run('taskkill', ['/PID', String(pid), '/T', '/F']);
  else { try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} } }
}
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 포트 사용 현황: { 'tcp:8000': pid, 'udp:5005': pid }
// 상태 문자열(LISTENING)은 Windows 언어에 따라 달라서, 상대 주소가 0.0.0.0:0 / [::]:0 / *:* 인지로 판단한다.
// 화면이 3초마다 상태를 묻고 버튼을 누를 때도 묻는다. netstat·tasklist 는 Windows 에서 한 번에 0.3~1초 걸리므로
// 짧은 시간 안의 요청은 결과를 함께 쓴다 (실행 중인 조회가 있으면 그 결과를 기다린다).
function memo(fn, ttlMs) {
  let at = 0, val = null, inflight = null;
  const get = async (force) => {
    if (!force && val && Date.now() - at < ttlMs) return val;
    if (inflight) return inflight;
    inflight = fn().then((v) => { val = v; at = Date.now(); return v; }).finally(() => { inflight = null; });
    return inflight;
  };
  get.reset = () => { at = 0; };
  return get;
}
const portTable = memo(portTableNow, 1000);
const processNames = memo(processNamesNow, 10000);
async function portTableNow() {
  const map = {};
  if (!IS_WIN) {   // 리눅스(시험용)
    const { stdout } = await run('ss', ['-Hlntup']);
    for (const line of stdout.split(/\n/)) {
      const p = line.trim().split(/\s+/);
      if (p.length < 5) continue;
      const port = Number(p[4].slice(p[4].lastIndexOf(':') + 1));
      const pid = Number((line.match(/pid=(\d+)/) || [])[1]) || -1;
      map[`${p[0]}:${port}`] = pid;
    }
    return map;
  }
  const { stdout } = await run('netstat', ['-ano']);
  for (const line of stdout.split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'TCP' && p.length >= 5) {
      if (!/^(0\.0\.0\.0:0|\[::\]:0)$/.test(p[2])) continue;
      const port = Number(p[1].slice(p[1].lastIndexOf(':') + 1));
      map[`tcp:${port}`] = Number(p[4]);
    } else if (p[0] === 'UDP' && p.length >= 4) {
      const port = Number(p[1].slice(p[1].lastIndexOf(':') + 1));
      map[`udp:${port}`] = Number(p[p.length - 1]);
    }
  }
  return map;
}
async function processNamesNow() {
  const names = {};
  if (!IS_WIN) return names;
  const { stdout } = await run('tasklist', ['/FO', 'CSV', '/NH']);
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^"([^"]*)","(\d+)"/);
    if (m) names[Number(m[2])] = m[1];
  }
  return names;
}
const proto = (svc) => (svc.protocol === 'udp' ? 'udp' : 'tcp');

// ---------------------------------------------------------------- 검증
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
function validateService(svc, cfg, originalId) {
  const errs = [];
  if (!ID_RE.test(svc.id || '')) errs.push('id 는 영문 소문자·숫자·- 만 (최대 40자)');
  if (!svc.name) errs.push('이름이 필요합니다');
  if (!['process', 'command'].includes(svc.type)) errs.push('type 은 process 또는 command');
  if (!svc.cwd) errs.push('실행 폴더(cwd)가 필요합니다');
  if (!svc.start) errs.push('시작 명령이 필요합니다');
  if (svc.type === 'command' && !svc.stop) errs.push('command 형은 종료 명령이 필요합니다');
  if (svc.type === 'command' && svc.port == null && !svc.status) errs.push('포트가 없는 command 형은 상태 확인 명령이 필요합니다');
  if (svc.port != null) {
    if (!Number.isInteger(svc.port) || svc.port < 1 || svc.port > 65535) errs.push('포트는 1~65535');
    if (svc.port === cfg.manager.port) errs.push(`포트 ${svc.port} 는 관리 서버가 씁니다`);
    const dup = cfg.services.find((s) => s.id !== originalId && s.port === svc.port);
    if (dup) errs.push(`포트 ${svc.port} 는 이미 '${dup.name}'(${dup.id}) 에 배정되어 있습니다`);
  }
  if (cfg.services.some((s) => s.id === svc.id && s.id !== originalId)) errs.push(`id '${svc.id}' 가 이미 있습니다`);
  for (const d of svc.dependsOn || []) {
    if (d === svc.id) errs.push('자기 자신에 의존할 수 없습니다');
    else if (!cfg.services.some((s) => s.id === d && s.id !== originalId) && d !== svc.id) errs.push(`의존 서비스 '${d}' 가 없습니다`);
  }
  // 템플릿이 풀리는지 미리 확인 (파일 내용은 읽지 않는다)
  const trial = { ...cfg, services: cfg.services.filter((s) => s.id !== originalId).concat([svc]) };
  for (const field of [svc.cwd, svc.start, svc.startBuilt, svc.stop, svc.status, svc.build, ...(svc.preStart || []), ...(svc.postStop || []), ...Object.values(envWithLevel(svc))]) {
    try { resolve(field, svc, trial, { hideFiles: true }); } catch (e) { errs.push(e.message); }
  }
  return errs;
}
function normalize(input) {
  const lines = (v) => (Array.isArray(v) ? v : String(v || '').split(/\r?\n/)).map((x) => String(x).trim()).filter(Boolean);
  const port = input.port === '' || input.port == null ? null : Number(input.port);
  const out = {
    id: String(input.id || '').trim(),
    name: String(input.name || '').trim(),
    desc: String(input.desc || '').trim(),
    subdomain: String(input.subdomain || '').trim(),
    type: input.type || 'process',
    port,
    protocol: input.protocol === 'udp' ? 'udp' : 'tcp',
    http: !!input.http,
    cwd: String(input.cwd || '').trim(),
    start: String(input.start || '').trim(),
    stop: String(input.stop || '').trim() || undefined,
    status: String(input.status || '').trim() || undefined,
    build: String(input.build || '').trim() || undefined,
    startBuilt: String(input.startBuilt || '').trim() || undefined,
    builtMarker: String(input.builtMarker || '').trim() || undefined,
    buildTimeout: Number(input.buildTimeout) || undefined,
    preStart: lines(input.preStart),
    postStop: lines(input.postStop),
    env: typeof input.env === 'object' && !Array.isArray(input.env) ? input.env
      : Object.fromEntries(lines(input.env).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1)]; }).filter(([k]) => k)),
    dependsOn: lines(Array.isArray(input.dependsOn) ? input.dependsOn : String(input.dependsOn || '').split(',')),
    window: !!input.window,
    debug: !!input.debug,
    logLevel: LEVELS.includes(input.logLevel) ? input.logLevel : undefined,
    levelArgs: String(input.levelArgs || '').trim() || undefined,
    levelEnv: typeof input.levelEnv === 'object' && input.levelEnv && !Array.isArray(input.levelEnv) ? input.levelEnv
      : Object.fromEntries(lines(input.levelEnv).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1)]; }).filter(([k]) => k)),
    levelMap: typeof input.levelMap === 'object' && input.levelMap && !Array.isArray(input.levelMap) ? input.levelMap
      : Object.fromEntries(lines(input.levelMap).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1)]; }).filter(([k]) => k)),
    debugArgs: String(input.debugArgs || '').trim() || undefined,
    debugEnv: typeof input.debugEnv === 'object' && input.debugEnv && !Array.isArray(input.debugEnv) ? input.debugEnv
      : Object.fromEntries(lines(input.debugEnv).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1)]; }).filter(([k]) => k)),
    enabled: input.enabled !== false,
    startTimeout: Number(input.startTimeout) || 120,
    note: String(input.note || '').trim() || undefined,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined || (Array.isArray(out[k]) && !out[k].length)) delete out[k];
  if (!Object.keys(out.env || {}).length) delete out.env;
  return out;
}

// ---------------------------------------------------------------- 상태
const statusCmdCache = {};   // 작업형 항목의 상태 명령 결과 (10초)
async function statusOf(svc, cfg, ports, names) {
  const st = state[svc.id] || {};
  const owner = svc.port != null ? ports[`${proto(svc)}:${svc.port}`] : undefined;
  const r = { status: 'stopped', pid: st.pid || null, startedAt: st.startedAt || null, portOwner: null, busy: !!busy[svc.id], restartNeeded: false };
  if (owner) r.portOwner = { pid: owner, name: names[owner] || '?' };
  if (svc.enabled === false) r.status = 'disabled';
  if (svc.type === 'process') {
    const mine = alive(st.pid);
    if (!mine && st.pid) { delete state[svc.id]; saveState(); r.pid = null; r.startedAt = null; }
    if (mine) r.status = svc.port == null || owner ? 'running' : 'starting';
    else if (owner) r.status = 'conflict';          // 관리 화면 밖에서 뜬 프로세스가 포트를 잡고 있다
  } else {
    if (svc.port != null) r.status = owner ? 'running' : r.status;
    else if (svc.status) {
      const c = statusCmdCache[svc.id];
      let ok;
      if (c && Date.now() - c.at < 10000 && !busy[svc.id]) ok = c.ok;
      else { ok = (await runShell(svc.status, svc, cfg, null, 20000)).code === 0; statusCmdCache[svc.id] = { ok, at: Date.now() }; }
      r.status = ok ? 'running' : r.status;
    }
  }
  if (st.signature && st.signature !== signature(svc, cfg) && (r.status === 'running' || r.status === 'starting')) r.restartNeeded = true;
  if (busy[svc.id]) r.status = busy[svc.id];
  return r;
}
// 시작할 때의 포트·의존 포트를 기억해 두었다가, 바뀌면 "재시작 필요"로 보여준다.
function signature(svc, cfg) {
  try { return resolve(JSON.stringify({ s: startCmd(svc, cfg), e: envWithLevel(svc), p: svc.port }), svc, cfg, { hideFiles: true }); } catch { return ''; }
}

// ---------------------------------------------------------------- 시작·종료
const busy = {};   // id -> 'starting' | 'stopping'
const stopAll = { running: false, result: {}, finishedAt: null };
// 로그는 두 파일로 나눈다.
//  <id>.log        서비스 자체 출력. Windows 에서는 실행 중인 cmd 가 이 파일을 붙잡고 있어 관리 서버가 열 수 없다.
//  <id>.events.log 관리 서버 기록(시작·종료 요청, 사전·종료 명령의 출력). 서비스가 잡지 않으므로 언제든 쓸 수 있다.
// 로그는 서비스마다 날짜별 파일 하나: logs/<id>/<id>.YYYY-MM-DD.log (톰캣처럼 자정마다 새 파일, logpipe.js 가 씀).
// 서비스 출력(표준·오류 출력 합쳐서)과 관리 기록([manager] …)이 같은 파일에 시간 순서대로 들어간다.
// 보관 일수: services.json 의 manager.logKeepDays (기본 30). 예전 형식(<id>.log·.err.log·.events.log)은 읽기만 한다.
const pad2 = (n) => String(n).padStart(2, '0');
function today() { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function dailyDir(id) { return path.join(LOG_DIR, id); }
function dailyPath(id, day = today()) { return path.join(dailyDir(id), `${id}.${day}.log`); }
function logDates(id) {
  try { return fs.readdirSync(dailyDir(id)).map((f) => (f.match(/\.(\d{4}-\d{2}-\d{2})\.log$/) || [])[1]).filter(Boolean).sort().reverse(); } catch { return []; }
}
function keepDays() { try { return Math.max(1, Number(loadConfig().manager.logKeepDays) || 30); } catch { return 30; } }
function logPath(id) { return path.join(LOG_DIR, `${id}.log`); }
function eventsPath(id) { return path.join(LOG_DIR, `${id}.events.log`); }
function errPath(id) { return path.join(LOG_DIR, `${id}.err.log`); }
function openEvents(id) {
  try { fs.mkdirSync(dailyDir(id), { recursive: true }); return fs.openSync(dailyPath(id), 'a'); } catch { return null; }
}
function ev(fd, text) { if (fd != null) { try { fs.writeSync(fd, text); } catch {} } }
// 서비스 출력을 logpipe.js 로 넘기는 명령: (명령) 2>&1 | node logpipe.js <id> <logs> <보관일수>
function piped(cmd, id) {
  const q = (x) => `"${x}"`;
  return `(${cmd}) 2>&1 | ${q(process.execPath)} ${q(path.join(ROOT, 'logpipe.js'))} ${id} ${q(LOG_DIR)} ${keepDays()}`;
}
function rotateOutput(id) {   // 새로 시작할 때만. 다른 프로세스가 잡고 있으면 그대로 이어 쓴다
  for (const p of [logPath(id), errPath(id)]) {
    try { if (fs.statSync(p).size > 0) fs.renameSync(p, p + '.prev'); } catch {}
  }
}

async function waitFor(fn, seconds) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 1000)); }
  return false;
}

async function startService(id, chain = []) {
  const cfg = loadConfig();
  const svc = cfg.services.find((s) => s.id === id);
  if (!svc) throw httpError(404, `서비스 '${id}' 가 없습니다`);
  if (svc.enabled === false) throw httpError(400, `'${svc.name}' 는 사용 안 함 상태입니다`);
  if (chain.includes(id)) throw httpError(400, `의존 관계가 순환합니다: ${[...chain, id].join(' → ')}`);
  if (busy[id]) throw httpError(409, `'${svc.name}' 는 지금 ${busy[id] === 'starting' ? '시작' : '종료'} 중입니다`);
  const cwd = resolve(svc.cwd, svc, cfg);
  if (!fs.existsSync(cwd)) throw httpError(400, `실행 폴더가 없습니다: ${cwd}`);

  let [ports, names] = await Promise.all([portTable(), processNames()]);
  const cur = await statusOf(svc, cfg, ports, names);
  if (cur.status === 'running' || cur.status === 'starting') return { already: true };
  if (cur.status === 'conflict') {
    throw httpError(409, `포트 ${svc.port} 를 다른 프로세스가 쓰고 있습니다: ${cur.portOwner.name} (PID ${cur.portOwner.pid})`, { portOwner: cur.portOwner, port: svc.port });
  }

  // 여기서부터 '시작 중' 으로 잠근다. 의존 서비스를 기다리는 동안 같은 서비스 시작 요청이 또 오면(버튼 두 번 등) 막는다.
  // (예전에는 의존 서비스를 다 기다린 뒤에 잠가서, 두 요청이 모두 통과해 같은 서비스가 두 번 뜨고 관리 서버가 진 쪽 PID 를 기억했다 — 2026-11-27)
  busy[id] = 'starting';
  try {
    for (const dep of svc.dependsOn || []) {
      await startService(dep, [...chain, id]);
      const depSvc = loadConfig().services.find((s) => s.id === dep);
      const ok = await waitFor(async () => (await statusOf(depSvc, loadConfig(), await portTable(), {})).status === 'running', depSvc.startTimeout || 120);
      if (!ok) throw httpError(500, `의존 서비스 '${depSvc.name}' 가 ${depSvc.startTimeout || 120}초 안에 뜨지 않았습니다. 로그를 확인하세요`);
    }
  } catch (e) { delete busy[id]; throw e; }

  let fd = null;
  try {
    fd = openEvents(id);
    ev(fd, `\n[manager] ${new Date().toISOString()} 시작: ${svc.name} (port ${svc.port ?? '-'})\n`);
    for (const pre of svc.preStart || []) {
      const r = await runShell(resolve(pre, svc, cfg), svc, cfg, fd);
      if (r.code !== 0) throw httpError(500, `사전 명령 실패 (exit ${r.code}): ${maskSecrets(pre)} — 로그를 확인하세요`);
    }
    if (svc.type === 'command') {
      const r = await runShell(resolve(startCmd(svc, cfg), svc, cfg), svc, cfg, fd);
      if (r.code !== 0) throw httpError(500, `시작 명령 실패 (exit ${r.code}) — 로그를 확인하세요`);
      state[id] = { startedAt: new Date().toISOString(), signature: signature(svc, cfg) };
    } else {
      const cmd = resolve(startCmd(svc, cfg), svc, cfg);
      ev(fd, `[manager] $ ${maskSecrets(cmd)}\n`);
      let pid;
      if (IS_WIN && !svc.window) {
        // Windows: Node 의 분리 실행(detached)으로 띄운 cmd 아래 프로그램(python·node·java)은 출력이 파일로 넘어가지 않는다(시험으로 확인).
        // PowerShell Start-Process 로 띄우면 관리 서버와 독립된 프로세스가 되고, 출력은 <id>.log(표준 출력)·<id>.err.log(오류 출력)에 남는다.
        // 명령은 환경변수 SM_CMD 로 넘기고 cmd 가 %SM_CMD% 를 풀게 해서 따옴표·& 같은 특수문자 처리를 피한다.
        // 주의: PowerShell 에 출력 파이프를 연결하면 새 프로세스가 그 파이프를 물려받아, 서비스가 끝날 때까지 시작 요청이 돌아오지 않는다(시험으로 확인).
        //       그래서 PowerShell 은 입출력 없이 띄우고, PID 는 임시 파일로 받는다.
        const pidFile = path.join(path.dirname(STATE_FILE), `${id}.pid.tmp`);
        try { fs.unlinkSync(pidFile); } catch {}
        const ps = [
          "try {",
          "$p = Start-Process -FilePath $env:ComSpec -ArgumentList '/d /s /c \"chcp 65001>nul & %SM_CMD%\"' " +
            "-WorkingDirectory $env:SM_CWD -WindowStyle Hidden -PassThru -ErrorAction Stop;",
          "Set-Content -LiteralPath $env:SM_PIDFILE -Value $p.Id -Encoding ascii",
          "} catch { Set-Content -LiteralPath $env:SM_PIDFILE -Value ('ERR ' + $_.Exception.Message) -Encoding utf8 }",
        ].join(' ');
        const env = { ...buildEnv(svc, cfg), SM_CMD: piped(cmd, id), SM_CWD: cwd, SM_PIDFILE: pidFile };
        await new Promise((ok) => {
          const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
            { env, cwd, stdio: 'ignore', windowsHide: true });
          const t = setTimeout(() => { try { c.kill(); } catch {} ok(); }, 30000);
          c.on('exit', () => { clearTimeout(t); ok(); });
          c.on('error', () => { clearTimeout(t); ok(); });
        });
        let got = '';
        try { got = fs.readFileSync(pidFile, 'utf8').replace(/^﻿/, '').trim(); fs.unlinkSync(pidFile); } catch {}
        pid = /^\d+$/.test(got) ? Number(got) : 0;
        if (!pid) throw httpError(500, `실행 실패: ${got || 'PowerShell 이 PID 를 돌려주지 않았습니다'}`);
      } else {
        // window:true(별도 콘솔 창, 강의 시연용)는 출력이 창에만 보인다. 그 밖(리눅스 시험)은 logpipe 로 날짜별 파일에.
        const body = svc.window ? cmd : piped(cmd, id);
        let line = IS_WIN ? `chcp 65001>nul & ${body}` : body, outFd = null;
        const child = spawn(line, {
          cwd, env: buildEnv(svc, cfg), shell: true, detached: true,
          windowsHide: !svc.window,                       // window:true 면 별도 콘솔 창에 보인다(강의 시연용)
          stdio: outFd == null ? 'ignore' : ['ignore', outFd, outFd],
        });
        if (outFd != null) fs.closeSync(outFd);
        child.on('error', (e) => { try { fs.appendFileSync(eventsPath(id), `[manager] 실행 오류: ${e.message}\n`); } catch {} });
        child.unref();
        pid = child.pid;
      }
      ev(fd, `[manager] PID ${pid}\n`);
      state[id] = { pid, startedAt: new Date().toISOString(), signature: signature(svc, cfg) };
    }
    saveState();
    return { started: true };
  } catch (e) {
    ev(fd, `[manager] 시작 실패: ${e.message}\n`);
    throw e;
  } finally {
    delete busy[id];                     // 어떤 오류가 나도 '시작 중' 표시는 반드시 푼다
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

// ---------------------------------------------------------------- 빌드 후 재시작
// 종료 → 빌드 명령(svc.build) → 시작. 빌드는 1~2분 걸리므로 요청은 바로 돌려주고(202) 뒤에서 진행한다 (Cloudflare 100초 제한).
// 실행 중인 개발 서버가 빌드 폴더(.next)를 같이 쓰면 결과가 깨지므로 반드시 먼저 끈다.
// 빌드가 실패해도 서비스는 다시 띄운다 (빌드 결과가 없으면 시작 명령이 개발 모드로 뜬다 — stck·sool 의 시작 명령 참고).
const builds = {};   // id -> { running, startedAt, finishedAt, ok, message }
async function buildRestart(id) {
  const cfg = loadConfig();
  const svc = cfg.services.find((s) => s.id === id);
  const b = builds[id] = { running: true, startedAt: new Date().toISOString(), finishedAt: null, ok: null, message: '종료 중' };
  let fd = null;
  try {
    const cur = await statusOf(svc, cfg, await portTable(true), {});
    if (cur.status === 'running' || cur.status === 'starting') await stopService(id);
    busy[id] = 'building'; b.message = '빌드 중';
    fd = openEvents(id);
    const cmd = resolve(svc.build, svc, cfg);
    ev(fd, `\n[manager] ${new Date().toISOString()} 빌드 시작\n`);
    const r = await runShell(cmd, svc, cfg, fd, (svc.buildTimeout || 900) * 1000);
    ev(fd, `[manager] 빌드 ${r.code === 0 ? '성공' : `실패 (exit ${r.code})`}\n`);
    if (fd != null) { try { fs.closeSync(fd); } catch {} fd = null; }
    delete busy[id];
    b.ok = r.code === 0;
    b.message = b.ok ? '시작 중' : `빌드 실패 (exit ${r.code}) — 이전 방식으로 다시 시작 중`;
    await startService(id);
    b.message = b.ok ? '빌드 후 재시작 완료' : `빌드 실패 (exit ${r.code}) — 로그를 확인하세요. 서비스는 다시 띄웠습니다`;
  } catch (e) {
    b.ok = false; b.message = `실패: ${e.message}`;
  } finally {
    delete busy[id];
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
    b.running = false; b.finishedAt = new Date().toISOString();
    portTable.reset();
  }
}

async function stopService(id) {
  const cfg = loadConfig();
  const svc = cfg.services.find((s) => s.id === id);
  if (!svc) throw httpError(404, `서비스 '${id}' 가 없습니다`);
  if (busy[id]) throw httpError(409, `'${svc.name}' 는 지금 ${busy[id] === 'starting' ? '시작' : '종료'} 중입니다`);
  busy[id] = 'stopping';
  let fd = null;
  try {
    fd = openEvents(id);
    ev(fd, `\n[manager] ${new Date().toISOString()} 종료 요청\n`);
    if (svc.type === 'command') {
      const r = await runShell(resolve(svc.stop, svc, cfg), svc, cfg, fd);
      if (r.code !== 0) throw httpError(500, `종료 명령 실패 (exit ${r.code}) — 로그를 확인하세요`);
    } else {
      const pid = state[id] && state[id].pid;
      if (pid) await killTree(pid);
      // 트리 종료 뒤에도 포트가 남아 있으면 알려준다 (자식이 분리되어 살아남은 경우)
      if (svc.port != null) {
        const freed = await waitFor(async () => !(await portTable())[`${proto(svc)}:${svc.port}`], 10);
        if (!freed && pid) ev(fd, `[manager] 경고: 종료 후에도 포트 ${svc.port} 가 열려 있습니다. 화면에서 점유 프로세스를 확인하세요\n`);
      }
    }
    for (const post of svc.postStop || []) await runShell(resolve(post, svc, cfg), svc, cfg, fd);
    delete state[id];
    saveState();
    ev(fd, `[manager] 종료 완료\n`);
    return { stopped: true };
  } catch (e) {
    ev(fd, `[manager] 종료 실패: ${e.message}\n`);
    throw e;
  } finally {
    delete busy[id];                     // 어떤 오류가 나도 '종료 중' 표시는 반드시 푼다
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

// ---------------------------------------------------------------- 외부 접속(Cloudflare Access)
// 외부에서 들어온 요청은 Cloudflare Access 가 붙이는 서명 토큰(Cf-Access-Jwt-Assertion)을 직접 검증해야만 받는다.
// 터널 앞에 Access 를 빠뜨려도 이 검증 때문에 열리지 않는다. 설정: services.json 의 manager.access
//   { "hostname": "svc.kimbbob.xyz", "teamDomain": "sckim805.cloudflareaccess.com", "aud": "<Access 앱 AUD 태그>", "emails": ["..."] }
let certCache = { at: 0, keys: [] };
async function accessKeys(teamDomain, force) {
  if (!force && Date.now() - certCache.at < 10 * 60 * 1000 && certCache.keys.length) return certCache.keys;
  const r = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error(`Access 인증서를 받지 못했습니다 (HTTP ${r.status})`);
  certCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  return certCache.keys;
}
async function verifyAccess(token, acc) {
  const crypto = require('crypto');
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('토큰 형식 오류');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  if (header.alg !== 'RS256') throw new Error('지원하지 않는 서명 방식');
  let jwk = (await accessKeys(acc.teamDomain)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(acc.teamDomain, true)).find((k) => k.kid === header.kid);   // 키 교체 직후
  if (!jwk) throw new Error('서명 키를 찾지 못함');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('서명 불일치');
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now - 30) throw new Error('토큰 만료');
  if (payload.nbf && payload.nbf > now + 30) throw new Error('토큰 사용 전');
  if (payload.iss !== `https://${acc.teamDomain}`) throw new Error('발급자 불일치');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(acc.aud)) throw new Error('앱(AUD) 불일치');
  const email = String(payload.email || '').toLowerCase();
  if (!(acc.emails || []).map((e) => e.toLowerCase()).includes(email)) throw new Error(`허용되지 않은 계정: ${email || '(없음)'}`);
  return email;
}
// Cloudflare 를 거쳐 온 요청인지 (cloudflared 는 127.0.0.1 에서 접속하므로 주소로는 구별할 수 없다)
function viaCloudflare(req) {
  return !!(req.headers['cf-connecting-ip'] || req.headers['cf-ray'] || req.headers['cf-access-jwt-assertion'] || req.headers['cdn-loop']);
}

// ---------------------------------------------------------------- HTTP
function httpError(status, message, extra) { const e = new Error(message); e.status = status; e.extra = extra; return e; }
function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((ok, fail) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 1e6) { fail(httpError(413, '너무 큽니다')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { fail(httpError(400, 'JSON 형식 오류')); } });
  });
}
function tail(file, maxBytes = 64 * 1024) {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return maskSecrets(buf.toString('utf8'));
  } catch { return ''; }
}
function publicView(svc) {
  // 화면에는 설정 원문(템플릿)만 보낸다. {file:} 내용·풀린 비밀번호는 내보내지 않는다.
  return svc;
}

async function handle(req, res) {
  const cfg0 = loadConfig();
  // 다른 사이트에서 이 화면을 조작하지 못하게: Host 확인 + 쓰기 요청은 전용 헤더 필요
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(host) && !viaCloudflare(req);
  if (!local) {
    const acc = cfg0.manager.access;
    if (!acc || !acc.aud || host !== String(acc.hostname || '').toLowerCase()) return send(res, 403, { error: 'localhost 로만 접속할 수 있습니다' });
    const token = req.headers['cf-access-jwt-assertion'];
    if (!token) return send(res, 403, { error: 'Cloudflare Access 로그인을 거치지 않은 요청입니다' });
    try { await verifyAccess(token, acc); }
    catch (e) { return send(res, 403, { error: 'Cloudflare Access 인증 실패: ' + e.message }); }
  }
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method !== 'GET' && req.headers['x-service-manager'] !== '1') return send(res, 403, { error: '허용되지 않은 요청' });

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
  }
  if (req.method === 'GET' && p === '/api/status') {
    const cfg = cfg0;
    const [ports, names] = await Promise.all([portTable(), processNames()]);
    const t0 = Date.now();
    const states = await Promise.all(cfg.services.map((s) => statusOf(s, cfg, ports, names)));
    const services = [];
    for (const [i, s] of cfg.services.entries()) {
      let resolvedStart = '';
      try { resolvedStart = maskSecrets(resolve(startCmd(s, cfg), s, cfg, { hideFiles: true })); } catch (e) { resolvedStart = '설정 오류: ' + e.message; }
      services.push({ ...publicView(s), resolvedStart, cwdExists: (() => { try { return fs.existsSync(resolve(s.cwd, s, cfg)); } catch { return false; } })(),
        referencedBy: referencesTo(s.id, cfg), state: states[i], buildState: builds[s.id] || null });
    }
    res.setHeader('Server-Timing', `status;dur=${Date.now() - t0}`);
    return send(res, 200, { manager: cfg.manager, vars: cfg.vars, services, now: new Date().toISOString() });
  }
  if (req.method === 'GET' && p === '/api/ports/suggest') {
    const ports = await portTable();
    const used = new Set(cfg0.services.map((s) => s.port).filter((x) => x != null).concat([cfg0.manager.port]));
    let n = Number(url.searchParams.get('from')) || 4000;
    while (used.has(n) || ports[`tcp:${n}`] || ports[`udp:${n}`]) n++;
    return send(res, 200, { port: n });
  }
  let m;
  if ((m = p.match(/^\/api\/services\/([a-z0-9-]+)\/(start|stop|restart)$/)) && req.method === 'POST') {
    const [, id, act] = m;
    const done = (r) => { portTable.reset(); delete statusCmdCache[id]; return send(res, 200, r); };   // 끝난 직후 화면이 옛 상태를 보지 않게
    if (act === 'stop') return done(await stopService(id));
    if (act === 'start') return done(await startService(id));
    await stopService(id);
    return done(await startService(id));
  }
  if ((m = p.match(/^\/api\/services\/([a-z0-9-]+)\/log$/)) && req.method === 'GET') {
    const id = m[1];
    const dates = logDates(id);
    const big = url.searchParams.get('big') ? 4 : 1;
    const want = url.searchParams.get('date');
    const date = want && dates.includes(want) ? want : dates[0];
    if (date) return send(res, 200, { date, dates, log: tail(dailyPath(id, date), 128 * 1024 * big) || '(빈 파일)' });
    // 날짜별 로그가 아직 없으면 예전 형식 파일을 보여 준다
    const events = tail(eventsPath(id), 16 * 1024), out = tail(logPath(id), 64 * 1024 * big), err = tail(errPath(id), 64 * 1024 * big);
    return send(res, 200, { date: null, dates, log: `===== 관리 기록 (예전 형식) =====\n${events || '(없음)'}\n\n===== 서비스 출력 =====\n${out || '(없음)'}\n\n===== 오류 출력 =====\n${err || '(없음)'}` });
  }
  // 로그 수준 바꾸기 (설정만 바꾼다. 적용하려면 재시작 — 화면에 "재시작 필요" 로 보인다)
  if ((m = p.match(/^\/api\/services\/([a-z0-9-]+)\/loglevel$/)) && req.method === 'POST') {
    const cfg = loadConfig();
    const svc = cfg.services.find((x) => x.id === m[1]);
    if (!svc) return send(res, 404, { error: '없는 서비스' });
    const body = await readBody(req);
    const lv = String(body.level || '');
    if (lv && !LEVELS.includes(lv)) return send(res, 400, { error: '수준은 error·warn·info·debug·trace 중 하나' });
    svc.logLevel = lv || undefined; delete svc.debug;
    saveConfig(cfg);
    return send(res, 200, { ok: true, level: lv });
  }
  if (p === '/api/services' && req.method === 'POST') {
    const cfg = loadConfig();
    const svc = normalize(await readBody(req));
    const errs = validateService(svc, cfg, null);
    if (errs.length) return send(res, 400, { error: errs.join('\n') });
    cfg.services.push(svc);
    saveConfig(cfg);
    return send(res, 200, { ok: true, service: svc });
  }
  if ((m = p.match(/^\/api\/services\/([a-z0-9-]+)$/)) && req.method === 'PUT') {
    const cfg = loadConfig();
    const idx = cfg.services.findIndex((s) => s.id === m[1]);
    if (idx < 0) return send(res, 404, { error: '없는 서비스' });
    const old = cfg.services[idx];
    const svc = normalize(await readBody(req));
    const errs = validateService(svc, cfg, old.id);
    // 실행 중에 포트·id 를 바꾸면 실제 포트와 설정이 어긋난다 → 먼저 종료하게 한다
    const st = await statusOf(old, cfg, await portTable(), {});
    if ((st.status === 'running' || st.status === 'starting') && (svc.port !== old.port || svc.id !== old.id || svc.protocol !== old.protocol)) {
      errs.push(`'${old.name}' 가 실행 중입니다. 포트나 id 를 바꾸려면 먼저 종료하세요`);
    }
    if (errs.length) return send(res, 400, { error: errs.join('\n') });
    if (svc.id !== old.id) {   // id 를 바꾸면 다른 서비스의 참조도 함께 바꾼다
      for (const s of cfg.services) {
        if (s.dependsOn) s.dependsOn = s.dependsOn.map((d) => (d === old.id ? svc.id : d));
        for (const f of ['start', 'stop', 'status']) if (s[f]) s[f] = s[f].split(`{port:${old.id}}`).join(`{port:${svc.id}}`);
        for (const f of ['preStart', 'postStop']) if (s[f]) s[f] = s[f].map((x) => x.split(`{port:${old.id}}`).join(`{port:${svc.id}}`));
        if (s.env) for (const k of Object.keys(s.env)) s.env[k] = String(s.env[k]).split(`{port:${old.id}}`).join(`{port:${svc.id}}`);
      }
      if (state[old.id]) { state[svc.id] = state[old.id]; delete state[old.id]; saveState(); }
    }
    cfg.services[idx] = svc;
    saveConfig(cfg);
    return send(res, 200, { ok: true, service: svc, restartNeeded: svc.port !== old.port ? referencesTo(svc.id, cfg) : [] });
  }
  if ((m = p.match(/^\/api\/services\/([a-z0-9-]+)$/)) && req.method === 'DELETE') {
    const cfg = loadConfig();
    const svc = cfg.services.find((s) => s.id === m[1]);
    if (!svc) return send(res, 404, { error: '없는 서비스' });
    const st = await statusOf(svc, cfg, await portTable(), {});
    if (st.status === 'running' || st.status === 'starting') return send(res, 400, { error: '실행 중입니다. 먼저 종료하세요' });
    const users = cfg.services.filter((s) => s.id !== svc.id && ((s.dependsOn || []).includes(svc.id) || referencesTo(svc.id, cfg).includes(s.id)));
    if (users.length) return send(res, 400, { error: `다음 서비스가 이 서비스를 참조합니다: ${users.map((u) => u.id).join(', ')}` });
    cfg.services = cfg.services.filter((s) => s.id !== svc.id);
    saveConfig(cfg);
    return send(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/api\/ports\/(\d+)\/kill$/)) && req.method === 'POST') {
    const port = Number(m[1]);
    const body = await readBody(req);
    const ports = await portTable();
    const pid = ports[`${body.protocol === 'udp' ? 'udp' : 'tcp'}:${port}`];
    if (!pid) return send(res, 200, { ok: true, note: '이미 비어 있습니다' });
    if (pid === process.pid || pid <= 4) return send(res, 400, { error: `PID ${pid} 는 종료할 수 없습니다` });
    if (body.pid && Number(body.pid) !== pid) return send(res, 409, { error: '그 사이 점유 프로세스가 바뀌었습니다. 새로고침 후 다시 확인하세요' });
    await killTree(pid);
    return send(res, 200, { ok: true, killed: pid });
  }
  if (p === '/api/manager/restart' && req.method === 'POST') {
    // 관리 서버만 다시 띄운다(코드·설정 변경 반영). 띄워 둔 서비스는 그대로. 새 프로세스는 창 없이 실행되고 출력은 logs\_manager.log
    send(res, 200, { ok: true, note: '관리 서버를 다시 시작합니다' });
    setTimeout(() => {
      const out = fs.openSync(path.join(LOG_DIR, '_manager.log'), 'a');
      const child = spawn(process.execPath, [__filename], { cwd: ROOT, detached: true, windowsHide: true,
        stdio: ['ignore', out, out], env: { ...process.env, SM_RESTART: '1' } });
      child.unref();
      process.exit(0);
    }, 300);
    return;
  }
  if ((m = p.match(/^\/api\/services\/([a-z0-9-]+)\/build$/))) {
    const id = m[1];
    if (req.method === 'GET') return send(res, 200, builds[id] || { running: false });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST' });
    const svc = loadConfig().services.find((s) => s.id === id);
    if (!svc) return send(res, 404, { error: '없는 서비스' });
    if (!svc.build) return send(res, 400, { error: `'${svc.name}' 에는 빌드 명령이 없습니다 (설정에서 추가)` });
    if (builds[id] && builds[id].running) return send(res, 409, { error: '이미 빌드 중입니다' });
    if (busy[id]) return send(res, 409, { error: `지금 ${busy[id]} 중입니다` });
    buildRestart(id);
    return send(res, 202, { started: true });
  }
  if (p === '/api/stop-all' && req.method === 'POST') {
    // 바로 응답하고 뒤에서 차례로 끈다. (기다리면 1분이 넘을 수 있고, Cloudflare 터널은 100초가 지나면 응답을 끊는다)
    if (stopAll.running) return send(res, 409, { error: '전체 종료가 이미 진행 중입니다' });
    const cfg = loadConfig();
    const ports = await portTable();
    const targets = [];
    for (const s of [...cfg.services].reverse()) {            // 의존하는 쪽(프론트)부터 끈다: 목록 역순
      const st = await statusOf(s, cfg, ports, {});
      if (st.status === 'running' || st.status === 'starting') targets.push(s.id);
    }
    stopAll.running = true;
    stopAll.result = {};
    (async () => {
      for (const id of targets) {
        try { await stopService(id); stopAll.result[id] = 'stopped'; } catch (e) { stopAll.result[id] = e.message; }
      }
    })().finally(() => { stopAll.running = false; stopAll.finishedAt = new Date().toISOString(); });
    return send(res, 202, { accepted: true, targets });
  }
  if (p === '/api/stop-all' && req.method === 'GET') return send(res, 200, stopAll);
  return send(res, 404, { error: 'not found' });
}

const cfg = loadConfig();
const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => send(res, e.status || 500, { error: e.message, ...(e.extra || {}) }));
});
let listenTries = 0;
server.on('error', (e) => {
  // 재시작 직후에는 이전 프로세스가 포트를 놓을 때까지 잠깐 기다린다
  if (e.code === 'EADDRINUSE' && process.env.SM_RESTART === '1' && ++listenTries < 30) {
    setTimeout(() => server.listen(cfg.manager.port, '127.0.0.1'), 500);
    return;
  }
  if (e.code === 'EADDRINUSE') console.error(`포트 ${cfg.manager.port} 를 이미 다른 프로그램이 쓰고 있습니다. services.json 의 manager.port 를 바꾸세요.`);
  else console.error(e);
  process.exit(1);
});
// 127.0.0.1 에만 연다. Cloudflare 터널에 이 포트를 연결하지 말 것.
server.listen(cfg.manager.port, '127.0.0.1', () => {
  console.log(`service-manager: http://127.0.0.1:${cfg.manager.port}  (종료: Ctrl+C — 띄운 서비스들은 계속 실행됩니다)`);
});
