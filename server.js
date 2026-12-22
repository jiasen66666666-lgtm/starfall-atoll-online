/* ============================================================
   星陨环礁 · 局域网 3 人联机服务器（零第三方依赖 · HTTP 轮询）
   ------------------------------------------------------------
   为什么用 HTTP 轮询而不是 WebSocket：
     浏览器同源 fetch 零兼容风险；WebSocket 握手在部分环境（含本项目的
     Electron 测试环境）会卡在 CONNECTING。局域网内 15Hz 轮询完全够用。

   职责边界：服务器【只做中继】，不跑游戏逻辑。
     · seat 0 = 房主，跑唯一权威模拟，每 100ms 上传快照
     · seat 1/2 = 客户端，每 50ms 上传输入，轮询拿快照
     · 地图上怪物血量/位置只有一份真值（在房主端）

   启动： node server.js [端口] [HTML路径]
   玩家： 同一 WiFi 下浏览器打开 http://<房主IP>:8088
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.argv[2] || 8088);
/* 默认托管同目录的 game.html，避免硬编码绝对路径在其他机器上失效 */
const HTML = process.argv[3] || path.join(__dirname, 'game.html');
const MAX_SEATS = 3;
const STALE_MS = 15000;

/* ---------- 工具 ---------- */
function localIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const it of ifs[name] || []) {
      if (it.family === 'IPv4' && !it.internal && !out.includes(it.address)) out.push(it.address);
    }
  }
  return out.sort((a, b) => {
    const score = (ip) => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3;
    return score(a) - score(b);
  });
}
function json(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', d => { b += d; if (b.length > 1 << 20) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve({}); } });
  });
}

/* ---------- 房间状态 ---------- */
const seats = new Map();     // seat -> {name,path,diff,ready,lastSeen}
let hostSeat = -1;
let started = false;
let snap = null;             // 房主最新快照
let inputs = {};             // seat -> {keys,aim,seq,sk,t}（持久保存，靠 seq 判断新技能）

function tidy() {
  const now = Date.now();
  let changed = false;
  for (const [seat, c] of seats) {
    if (now - c.lastSeen > STALE_MS) {
      seats.delete(seat);
      delete inputs[seat];
      changed = true;
      console.log('[leave] seat', seat, '超时离线, remain', seats.size);
      if (seat === hostSeat) {          // 房主掉线 → 权威模拟消失，对局作废
        started = false; hostSeat = -1; snap = null;
      }
    }
  }
  if (changed && seats.size && hostSeat < 0) {
    for (const [s] of seats) { hostSeat = s; break; }  // 顺位接任房主
    console.log('[host] 新房主', hostSeat);
  }
}
setInterval(tidy, 2000);

function roomInfo() {
  const list = [];
  for (let i = 0; i < MAX_SEATS; i++) {
    const c = seats.get(i);
    list.push(c ? { seat: i, name: c.name, path: c.path, diff: c.diff,
      ready: !!c.ready, host: i === hostSeat } : null);
  }
  return { seats: list, started, host: hostSeat, count: seats.size };
}

/* ---------- HTTP ---------- */
let htmlCache = new Map();
function serveHTML(req, res, wantLan) {
  const file = wantLan ? path.join(__dirname, 'game.html') : HTML;
  if (!htmlCache.has(file)) {
    try {
      htmlCache.set(file, fs.readFileSync(file));
      while (htmlCache.size > 2) htmlCache.delete(htmlCache.keys().next().value);
    }
    catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('找不到游戏文件：' + file);
      return;
    }
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(htmlCache.get(file));
}

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) { return res.end('bad url'); }
  const p = u.pathname;

  /* --- 状态页 --- */
  if (p === '/status') {
    tidy();
    return json(res, { ok: true, players: seats.size, max: MAX_SEATS,
      started, host: hostSeat, ips: localIPs(), port: PORT });
  }

  /* --- 加入房间 --- */
  if (p === '/api/join' && req.method === 'POST') {
    tidy();
    const b = await body(req);
    if (started) return json(res, { error: '对局已开始' });
    if (seats.size >= MAX_SEATS) return json(res, { error: '房间已满（最多 3 人）' });
    let seat = 0; while (seats.has(seat)) seat++;
    if (hostSeat < 0) hostSeat = seat;
    seats.set(seat, {
      name: String(b.name || ('玩家' + (seat + 1))).slice(0, 8),
      path: b.path | 0, diff: b.diff | 0, ready: false, lastSeen: Date.now()
    });
    console.log('[join] seat', seat, seats.get(seat).name, 'total', seats.size);
    return json(res, { seat, host: hostSeat, hostSeat, ips: localIPs(), port: PORT });
  }

  /* --- 轮询：一次拿全（房间状态 + 输入/快照） --- */
  if (p === '/api/poll') {
    tidy();
    const seat = Number(u.searchParams.get('seat'));
    const c = seats.get(seat);
    if (!c) return json(res, { error: '未入房' });
    c.lastSeen = Date.now();
    const out = { room: roomInfo(), started, host: hostSeat };
    if (seat === hostSeat) {
      out.inputs = inputs;                 // 房主拿所有玩家输入（不清空，见下方序号说明）
    } else {
      out.snap = snap;                     // 客户端拿房主快照
    }
    return json(res, out);
  }

  /* --- 客户端上传输入 --- */
  if (p === '/api/input' && req.method === 'POST') {
    const b = await body(req);
    const seat = Number(b.seat);
    if (!seats.has(seat)) return json(res, { ok: false });
    const cur = inputs[seat] || { seq: 0, sk: 0, keys: {}, aim: null };
    const pressed = b.skill | 0;
    inputs[seat] = {
      keys: b.keys || {},
      aim: b.aim !== undefined ? b.aim : cur.aim,
      /* 技能不能传「按下那一帧」的 0/1 标志：20Hz 上传会在房主 100ms 轮询前
         把它覆盖成 0，3 人时更容易丢技能。改用递增序号，房主认序号变化。 */
      seq: cur.seq + (pressed ? 1 : 0),
      sk: pressed || cur.sk,
      casts: pressed ? [...(cur.casts||[]),{seq:cur.seq+1,id:pressed,aim:b.aim,keys:b.keys,t:Date.now()}].slice(-5) : (cur.casts||[]),
      t: Date.now()
    };
    return json(res, { ok: true });
  }

  /* --- 房主上传快照 --- */
  if (p === '/api/snap' && req.method === 'POST') {
    const b = await body(req);
    if (Number(b.seat) !== hostSeat) return json(res, { ok: false });
    snap = b.data || null;
    return json(res, { ok: true });
  }

  /* --- 准备 / 选职业 / 开局 / 离开 --- */
  if (p === '/api/ready' && req.method === 'POST') {
    const b = await body(req); const c = seats.get(Number(b.seat));
    if (c) c.ready = !!b.ready;
    return json(res, { ok: !!c });
  }
  if (p === '/api/pick' && req.method === 'POST') {
    const b = await body(req); const c = seats.get(Number(b.seat));
    if (c) { c.path = b.path | 0; c.diff = b.diff | 0; c.ready = false; }
    return json(res, { ok: !!c });
  }
  if (p === '/api/start' && req.method === 'POST') {
    const b = await body(req);
    if (Number(b.seat) !== hostSeat) return json(res, { error: '只有房主能开始' });
    if (seats.size < 2) return json(res, { error: '至少需要 2 人才能开始（当前 ' + seats.size + '/2）' });
    const notReady = [];
    for (const [s, c] of seats) if (!c.ready) notReady.push(c.name || ('玩家' + (s + 1)));
    if (notReady.length) return json(res, { error: '还有玩家未准备：' + notReady.join('、') });
    started = true;
    inputs = {};            // 新一局重置技能序号，避免开局误放出上一局残留的技能
    console.log('[start] host', hostSeat, 'players', seats.size, 'all ready');
    return json(res, { ok: true });
  }
  if (p === '/api/leave' && req.method === 'POST') {
    const b = await body(req); const s = Number(b.seat);
    seats.delete(s); delete inputs[s];
    console.log('[leave] seat', s, '主动离开, remain', seats.size);
    if (s === hostSeat || seats.size === 0) { started = false; hostSeat = -1; snap = null; }
    if (hostSeat < 0 && seats.size) { for (const [k] of seats) { hostSeat = k; break; } }
    return json(res, { ok: true });
  }

  /* --- 页面 --- */
  if (p === '/' || p === '/game.html' || p === '/index.html') return serveHTML(req, res, p !== '/');
  res.writeHead(404); res.end('not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('============================================');
  console.log(' 星陨环礁 · 局域网房间服务器已启动');
  console.log(' 房主本机打开： http://localhost:' + PORT);
  for (const ip of localIPs()) console.log(' 同伴打开：     http://' + ip + ':' + PORT + '   ← 把这个网址发给他');
  console.log(' 游戏文件： ' + HTML);
  console.log(' 最多 3 人 · 房主跑权威模拟 · Ctrl+C 退出');
  console.log('============================================');
});

/* 端口占用是最常见的失败：多半是玩家重复双击了「启动联机.bat」，
   已经有一个服务器在跑。不要甩一堆 EADDRINUSE 堆栈吓人，直接告诉他怎么办。 */
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.log('');
    console.log('============================================');
    console.log(' [!] 端口 ' + PORT + ' 已经被占用，不用再开一个服务器');
    console.log('     多半是已经有一个「启动联机.bat」窗口在跑。');
    console.log('     直接用浏览器打开： http://localhost:' + PORT);
    for (const ip of localIPs()) console.log('     同伴打开：        http://' + ip + ':' + PORT);
    console.log('     如果浏览器打不开，说明是别的程序占了 ' + PORT + ' 端口，');
    console.log('     关掉它，或者换端口再启动： node server.js ' + (PORT + 1));
    console.log('============================================');
    process.exit(2);
  }
  throw e;
});
