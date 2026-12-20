// PROJECT STRIKE - authoritative game server (Node.js + ws). Serves index.html and WebSocket on one port.
const http = require('http'), path = require('path'), express = require('express');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 10000;
const app = express(); app.disable('x-powered-by');
app.get('/health', (q, r) => r.json({ status: 'ok', rooms: rooms.size, uptime: Math.round(process.uptime()) }));
app.get(['/', '/index.html'], (q, r) => r.sendFile(path.join(__dirname, 'index.html')));
const srv = http.createServer(app);
const wss = new WebSocketServer({ server: srv, maxPayload: 2048 }); // same port/domain as the website

// ---- DESERT STRIKE map: [centerX, centerZ, width, depth, height, type] 0=building 1=container 2=concrete
const HALF = [[0,0,12,10,5,0],[-20,-10,12,2.5,2.6,1],[-20,-14,12,2.5,2.6,1],[22,-12,2.5,12,2.6,1],[-8,-26,8,1,1,2],
  [10,-28,8,1,1,2],[-30,-30,14,10,4.5,0],[30,-35,2,10,3,2],[0,-18,6,1,1,2],[-38,-5,2.5,10,2.6,1],[14,-8,3,3,1,2],[-12,-36,3,3,2.6,1]];
const MAP = [...HALF, ...HALF.filter(b => b[0] || b[1]).map(([x,z,w,d,h,t]) => [-x,-z,w,d,h,t]), // point-mirrored: fair for both teams
  [0,-50,100,1,6,2],[0,50,100,1,6,2],[-50,0,1,100,6,2],[50,0,1,100,6,2]];
const BOX = MAP.map(([x,z,w,d,h]) => ({ mn: [x-w/2,0,z-d/2], mx: [x+w/2,h,z+d/2] }));

const W = { // d=damage r=ms between shots p=pellets s=spread m=mag rl=reload ms g=max range
  ar:{d:22,r:100,p:1,s:.015,m:30,rl:2000,g:120}, smg:{d:14,r:65,p:1,s:.03,m:35,rl:1700,g:80},
  sniper:{d:100,r:1200,p:1,s:.001,m:5,rl:2800,g:200}, shotgun:{d:11,r:850,p:8,s:.08,m:6,rl:2500,g:30},
  pistol:{d:26,r:260,p:1,s:.01,m:12,rl:1300,g:90} };
const TARGET = 30, DURATION = 600000, MAXP = 10;

const rooms = new Map(), byTok = new Map(); let uid = 1;
const rnd = n => Math.random() * n;
const send = (ws, o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
const bc = (rm, o) => rm.pl.forEach(p => send(p.ws, o));
const newCode = () => { let c; do c = [...Array(5)].map(() => 'ABCDEFGHJKMNPQRSTUVWXYZ'[rnd(23)|0]).join(''); while (rooms.has(c)); return c; };

function rayBox(o, d, mn, mx) {
  let t0 = 0, t1 = 1e9;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) { if (o[i] < mn[i] || o[i] > mx[i]) return null; }
    else { let a = (mn[i]-o[i])/d[i], b = (mx[i]-o[i])/d[i]; if (a > b) [a,b] = [b,a]; t0 = Math.max(t0,a); t1 = Math.min(t1,b); if (t0 > t1) return null; }
  }
  return t0;
}

function lobby(rm) {
  bc(rm, { t:'lobby', code:rm.code, host:rm.host, state:rm.state, pub:rm.pub,
    auto: rm.autoAt ? Math.max(0, rm.autoAt - Date.now()) : 0,
    players:[...rm.pl.values()].map(p => ({ id:p.id, name:p.name, team:p.team, off:!!p.off })) });
}
function spawn(rm, p) {
  p.x = rnd(40) - 20; p.z = p.team === 'red' ? -44 : 44; p.y = 0; p.hp = 100; p.alive = true; p.lastM = Date.now();
  p.ammo = {}; for (const k in W) p.ammo[k] = W[k].m; p.reloadUntil = 0; p.rw = '';
  send(p.ws, { t:'spawn', x:p.x, y:0, z:p.z, yaw: p.team === 'red' ? Math.PI : 0 });
}
function startMatch(rm) {
  if (rm.state !== 'play') {
    rm.state = 'play'; rm.sc = { red:0, blue:0 }; rm.endAt = Date.now() + DURATION; rm.autoAt = 0;
    rm.pl.forEach(p => { p.k = 0; p.d = 0; });
    bc(rm, { t:'start' }); rm.pl.forEach(p => spawn(rm, p)); lobby(rm);
  }
}
function endMatch(rm) {
  if (rm.state !== 'play') return;
  rm.state = 'end';
  const win = rm.sc.red === rm.sc.blue ? 'draw' : rm.sc.red > rm.sc.blue ? 'red' : 'blue';
  const board = [...rm.pl.values()].map(p => ({ name:p.name, team:p.team, k:p.k, d:p.d, id:p.id })).sort((a,b) => b.k - a.k || a.d - b.d);
  bc(rm, { t:'end', win, sc:rm.sc, mvp: board[0] ? board[0].name : '-', board });
  setTimeout(() => { if (rooms.has(rm.code)) { rm.state = 'lobby'; rm.autoAt = 0; lobby(rm); maybeAuto(rm); } }, 12000);
}
function maybeAuto(rm) { // public rooms auto-start 10s after 2+ players are present
  if (rm.pub && rm.state === 'lobby' && rm.pl.size >= 2 && !rm.autoAt) {
    rm.autoAt = Date.now() + 10000;
    setTimeout(() => { rm.autoAt = 0; if (rooms.has(rm.code) && rm.pl.size >= 2) startMatch(rm); else if (rooms.has(rm.code)) lobby(rm); }, 10000);
  }
}
function hurt(rm, a, v, dmg, head) {
  v.hp -= dmg; send(a.ws, { t:'hit', head }); send(v.ws, { t:'dmg' });
  if (v.hp <= 0) {
    v.hp = 0; v.alive = false; v.d++; a.k++; rm.sc[a.team]++;
    bc(rm, { t:'kill', k:a.name, kt:a.team, kid:a.id, v:v.name, vt:v.team, vid:v.id, w:a.curW, hs:head });
    setTimeout(() => { if (rm.pl.has(v.id) && rm.state === 'play' && !v.off) spawn(rm, v); }, 3000);
    if (rm.sc[a.team] >= TARGET) endMatch(rm);
  }
}
function drop(rm, p) { // permanently remove a player (left, or reconnect grace expired)
  clearTimeout(p.dc); byTok.delete(p.token); rm.pl.delete(p.id);
  if (!rm.pl.size) { rooms.delete(rm.code); return; }
  if (rm.host === p.id) { const n = [...rm.pl.values()]; rm.host = (n.find(q => !q.off) || n[0]).id; }
  lobby(rm);
}
function shoot(rm, p, m) {
  const w = W[m.w], now = Date.now();
  if (!w || !p.alive || rm.state !== 'play' || now - p.lastShot < w.r * .85 || p.ammo[m.w] <= 0) return;
  if (now < p.reloadUntil && p.rw === m.w) return;
  let d = m.d; if (!Array.isArray(d) || d.length !== 3 || d.some(v => typeof v !== 'number' || !isFinite(v))) return;
  const l = Math.hypot(...d) || 1; d = d.map(v => v / l);
  p.lastShot = now; p.ammo[m.w]--; p.curW = m.w;
  const o = [p.x, p.y + 1.6, p.z], ends = [];
  for (let i = 0; i < w.p; i++) {
    let dir = d.map(v => v + (Math.random() - .5) * 2 * w.s); const L = Math.hypot(...dir); dir = dir.map(v => v / L);
    let tw = w.g; for (const b of BOX) { const t = rayBox(o, dir, b.mn, b.mx); if (t !== null && t < tw) tw = t; }
    let best = null, bt = tw;
    for (const q of rm.pl.values()) {
      if (q === p || !q.alive || q.team === p.team) continue;
      const t = rayBox(o, dir, [q.x-.4, q.y, q.z-.4], [q.x+.4, q.y+1.8, q.z+.4]);
      if (t !== null && t < bt) { bt = t; best = q; }
    }
    ends.push(o.map((v, k) => +(v + dir[k] * bt).toFixed(2)));
    if (best) { const head = o[1] + dir[1] * bt > best.y + 1.45; hurt(rm, p, best, w.d * (head ? 2 : 1), head); }
  }
  bc(rm, { t:'shot', id:p.id, o:o.map(v => +v.toFixed(2)), e:ends });
}

wss.on('connection', ws => {
  ws.isAlive = true; ws.on('pong', () => ws.isAlive = true);
  let rm = null, p = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'resume' && !p) { // reconnect after a dropped connection (e.g. phone switched apps / network)
      const q = byTok.get(String(m.token || ''));
      if (!q) return send(ws, { t:'err', m:'Session expired. Please rejoin the room.' });
      clearTimeout(q.dc); if (q.ws && q.ws !== ws) { try { q.ws.close(); } catch {} }
      q.ws = ws; q.off = false; p = q; rm = q.rm;
      send(ws, { t:'joined', id:p.id, code:rm.code, map:MAP, token:p.token }); lobby(rm);
      if (rm.state === 'play') { send(ws, { t:'start', resumed:true }); spawn(rm, p); }
      return;
    }
    if (m.t === 'join' && !rm) {
      const name = String(m.name || 'Player').replace(/[<>&"']/g, '').slice(0, 14) || 'Player';
      if (m.mode === 'join') { rm = rooms.get(String(m.code || '').toUpperCase()); if (!rm) return send(ws, { t:'err', m:'Room not found. Check the code and try again.' }); }
      else if (m.mode === 'pub') { rm = [...rooms.values()].find(r => r.pub && r.pl.size < MAXP && r.state !== 'end'); }
      if (!rm) { const code = newCode(); rm = { code, pub: m.mode === 'pub', pl: new Map(), state:'lobby', sc:{red:0,blue:0}, autoAt:0, host:0 }; rooms.set(code, rm); }
      if (rm.pl.size >= MAXP) { rm = null; return send(ws, { t:'err', m:'Room is full (5v5).' }); }
      const cnt = { red:0, blue:0 }; rm.pl.forEach(q => cnt[q.team]++);
      p = { id: uid++, ws, name, team: cnt.red <= cnt.blue ? 'red' : 'blue', k:0, d:0, alive:false, hp:0, x:0, y:0, z:0, lastShot:0, lastM:0, ammo:{}, reloadUntil:0, rw:'' };
      let tok = String(m.token || '').replace(/[^\w-]/g, '').slice(0, 64);
      if (tok.length < 8 || byTok.has(tok)) tok = Math.random().toString(36).slice(2) + Date.now().toString(36);
      p.token = tok; p.rm = rm; byTok.set(tok, p);
      rm.pl.set(p.id, p); if (!rm.host || !rm.pl.has(rm.host)) rm.host = p.id;
      send(ws, { t:'joined', id:p.id, code:rm.code, map:MAP, token:p.token });
      lobby(rm); maybeAuto(rm);
      if (rm.state === 'play') { send(ws, { t:'start' }); spawn(rm, p); }
      return;
    }
    if (!rm || !p) return;
    if (m.t === 'leave') { drop(rm, p); rm = null; p = null; return; }
    if (m.t === 'start' && p.id === rm.host && rm.state === 'lobby') startMatch(rm);
    else if (m.t === 'm' && p.alive && rm.state === 'play') { // movement with speed validation
      const dt = Math.max(.01, (Date.now() - p.lastM) / 1000);
      if ([m.x, m.y, m.z].some(v => typeof v !== 'number' || !isFinite(v))) return;
      const dist = Math.hypot(m.x - p.x, m.z - p.z);
      if (dist > 9 * dt + 1.5 || Math.abs(m.x) > 49 || Math.abs(m.z) > 49 || m.y < -.1 || m.y > 12) return send(ws, { t:'corr', x:p.x, y:p.y, z:p.z });
      p.x = m.x; p.y = m.y; p.z = m.z; p.yaw = +m.yaw || 0; p.pitch = +m.pitch || 0; p.lastM = Date.now();
    }
    else if (m.t === 'shoot') shoot(rm, p, m);
    else if (m.t === 'reload' && W[m.w] && p.alive && Date.now() >= p.reloadUntil && p.ammo[m.w] < W[m.w].m) {
      p.rw = m.w; p.reloadUntil = Date.now() + W[m.w].rl; const w = m.w;
      setTimeout(() => { if (p.alive && rm.pl.has(p.id)) { p.ammo[w] = W[w].m; send(ws, { t:'ammo', w, a:p.ammo[w] }); } }, W[w].rl);
    }
  });
  ws.on('close', () => { // keep the slot for 20s so the player can reconnect
    if (!p || p.ws !== ws) return;
    p.ws = null; p.off = true; p.alive = false; lobby(rm);
    p.dc = setTimeout(() => { if (p.off) drop(rm, p); }, 20000);
  });
});
setInterval(() => wss.clients.forEach(c => { if (c.isAlive === false) return c.terminate(); c.isAlive = false; c.ping(); }), 25000); // heartbeat

setInterval(() => rooms.forEach(rm => { // 20Hz state broadcast
  if (rm.state !== 'play') return;
  const tl = rm.endAt - Date.now(); if (tl <= 0) return endMatch(rm);
  bc(rm, { t:'s', tl, sc:rm.sc, p:[...rm.pl.values()].map(q => [q.id, +q.x.toFixed(2), +q.y.toFixed(2), +q.z.toFixed(2), +(q.yaw||0).toFixed(2), +(q.pitch||0).toFixed(2), q.hp, q.k, q.d, q.alive ? 1 : 0]) });
}), 50);

srv.listen(PORT, '0.0.0.0', () => console.log('PROJECT STRIKE listening on port ' + PORT));
