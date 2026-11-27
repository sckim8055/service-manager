// 서비스 출력 → 날짜별 로그 파일 (톰캣 catalina.YYYY-MM-DD.log 처럼).
// 사용: <서비스 명령> 2>&1 | node logpipe.js <id> <logDir> [keepDays]
//   logs/<id>/<id>.YYYY-MM-DD.log 에 줄마다 "HH:MM:SS " 를 붙여 쓴다. 한국 시간(PC 시간) 자정이 지나면 다음 날짜 파일로 넘어간다.
//   keepDays(기본 30)보다 오래된 날짜 파일은 날짜가 바뀔 때 지운다.
// 관리 서버와 따로 떠 있는 프로세스다 — 관리 서버를 재시작해도 서비스 출력은 끊기지 않는다.
// 관리 서버도 같은 파일에 "[manager] …" 줄을 덧붙인다 (Windows 에서 Node 는 파일을 공유 모드로 열어 함께 쓸 수 있다).
'use strict';
const fs = require('fs');
const path = require('path');

const [id, logDir, keepArg] = process.argv.slice(2);
if (!id || !logDir) { process.stderr.write('usage: logpipe <id> <logDir> [keepDays]\n'); process.exit(2); }
const keepDays = Math.max(1, Number(keepArg) || 30);
const dir = path.join(logDir, id);
fs.mkdirSync(dir, { recursive: true });

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeOf = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const fileOf = (day) => path.join(dir, `${id}.${day}.log`);

let day = null, fd = null;
function prune() {
  const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - keepDays);
  const limit = dayOf(cutoff);
  const re = new RegExp(`^${id.replace(/[-.]/g, '\\$&')}\\.(\\d{4}-\\d{2}-\\d{2})\\.log$`);
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(re);
    if (m && m[1] < limit) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
  }
}
function ensureFile(now) {
  const d = dayOf(now);
  if (d === day && fd != null) return;
  if (fd != null) { try { fs.closeSync(fd); } catch {} }
  day = d;
  fd = fs.openSync(fileOf(d), 'a');
  try { prune(); } catch {}
}

let pending = '';
function writeLines(text, flushAll) {
  pending += text;
  const parts = pending.split(/\r?\n/);
  pending = flushAll ? '' : parts.pop();
  if (flushAll && parts[parts.length - 1] === '') parts.pop();
  if (!parts.length) return;
  const now = new Date();
  ensureFile(now);
  const t = timeOf(now);
  try { fs.writeSync(fd, parts.map((l) => `${t} ${l}`).join('\n') + '\n'); } catch {}
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => writeLines(c, false));
process.stdin.on('end', () => { writeLines('', true); if (pending) writeLines('\n', true); process.exit(0); });
// 줄바꿈 없이 끝나는 출력(진행 표시 등)도 1초 안에 남긴다
setInterval(() => { if (pending) writeLines('\n', false); }, 1000).unref();
// 출력이 없어도 자정에 새 파일을 만들어 둔다 (그날 로그 파일이 있다는 것을 바로 볼 수 있게)
(function scheduleMidnight() {
  const now = new Date(); const next = new Date(now); next.setHours(24, 0, 1, 0);
  setTimeout(() => { ensureFile(new Date()); scheduleMidnight(); }, next - now).unref();
})();
ensureFile(new Date());
