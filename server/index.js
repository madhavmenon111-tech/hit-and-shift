/* Authoritative room server.
 C->S  create_room{nick} | join_room{code,nick,token?} | leave_room{roomCode}
       input{roomCode,matchSeq,serverTick,ax,az,drift,dive,wall,emp}
       set_nick{roomCode,nick} | set_role{roomCode,role} | set_bots{roomCode,bots}  (LOBBY)
       start_match | rematch | return_lobby {roomCode,matchSeq}  (host)
 S->C  room_created{code} | room_joined{code,playerId,token}
       snapshot{roomCode,matchSeq,serverTick,state,timer,hostId,bots,players[],ents[],walls[]}
       event{roomCode,matchSeq,serverTick,name,...} | error{code,message}  */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID, randomInt } from 'node:crypto';
import { WebSocketServer } from 'ws';
import * as R from '../shared/rules.js';

const PORT = Number(process.env.PORT) || 8080, HZ = 30, GRACE = 10_000, MAX_ROOMS = 200;
const ORIGIN = process.env.ALLOWED_ORIGIN; // optional, e.g. https://you.github.io
const { LOBBY, COUNTDOWN, PLAYING, ENDED } = R.MATCH_STATE;
const rooms = new Map();
const FILES = { '/client/': ['client/index.html','text/html'], '/client/index.html': ['client/index.html','text/html'],
  '/client/net.js': ['client/net.js','text/javascript'], '/client/sfx.js': ['client/sfx.js','text/javascript'],
  '/shared/rules.js': ['shared/rules.js','text/javascript'] };

const server = http.createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/' || path === '/client') return res.writeHead(302, { location: '/client/' }).end();
  if (path === '/health') return res.end('ok');
  const f = FILES[path];
  if (!f) return res.writeHead(404).end('Not found');
  try {
    const body = await readFile(new URL('../' + f[0], import.meta.url));
    res.writeHead(200, { 'content-type': f[1] + '; charset=utf-8', 'cache-control': 'no-cache' }).end(body);
  } catch { res.writeHead(500).end('Read error'); }
});

const send = (ws, m) => ws?.readyState === 1 && ws.send(JSON.stringify(m));
const fail = (ws, code, message) => send(ws, { type: 'error', code, message });
const broadcast = (room, m) => { for (const p of room.players.values()) send(p.ws, m); };
const meta = r => ({ roomCode: r.code, matchSeq: r.seq, serverTick: r.tick });
const event = (r, name, data = {}) => broadcast(r, { type: 'event', ...meta(r), name, ...data });
const notice = (r, text) => event(r, 'chat', { text });
const idle = () => R.clampInput({});
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do code = Array.from({ length: 4 }, () => A[randomInt(A.length)]).join('');
  while (rooms.has(code));
  return code;
}

function fixHost(room) {
  if (room.players.get(room.hostId)?.ws) return;
  const next = [...room.players.values()].find(p => p.ws);
  if (next) { room.hostId = next.id; notice(room, `${next.name} is now host`); }
}

function addPlayer(room, ws, nick) {
  const p = { id: randomUUID().slice(0, 8), token: randomUUID(), name: R.sanitizeNick(nick), role: 'human', ws, gone: 0, input: idle(), inputAt: 0 };
  room.players.set(p.id, p);
  return p;
}

function attach(ws, room, p) {
  ws.room = room; ws.player = p; p.ws = ws; p.gone = 0; p.input = idle();
  send(ws, { type: 'room_joined', code: room.code, playerId: p.id, token: p.token });
  fixHost(room);
}

function removePlayer(room, p) {
  room.players.delete(p.id);
  const had = room.ents.delete(p.id);
  room.walls.delete(p.id);
  notice(room, `${p.name} left`);
  if (!room.players.size) return void rooms.delete(room.code);
  fixHost(room);
  // A round cannot continue without a car or a human.
  if (had && (room.state === PLAYING || room.state === COUNTDOWN)) {
    const cars = [...room.ents.values()].filter(e => e.car).length;
    if (!cars || cars === room.ents.size) {
      if (room.state === COUNTDOWN) transition(room, PLAYING);
      transition(room, ENDED);
    }
  }
}

function pickSpawn(points, r, ents) {
  const ok = points.filter(([x, z]) => !R.blocked(x, z, r) && ents.every(o => Math.hypot(o.x - x, o.z - z) > 2 * r));
  const list = ok.length ? ok : points;
  return list[randomInt(list.length)];
}

function buildRoster(room) {
  const people = [...room.players.values()].filter(p => p.ws);
  const minBots = people.length < 2 ? 1 : 0;
  const bots = Math.max(minBots, Math.min(room.bots, R.MAX_PLAYERS - people.length));
  const list = people.map(p => ({ id: p.id, name: p.name, bot: false }));
  const names = room.botNames.filter(n => !people.some(p => p.name.toLowerCase() === n.toLowerCase()));
  for (let i = 0; i < bots; i++) list.push({ id: 'bot' + i, name: names[i], bot: true });
  const wanting = people.filter(p => p.role === 'car');
  const pool = wanting.length ? wanting : bots ? list.filter(e => e.bot) : people;
  const starter = pool[randomInt(pool.length)].id;
  room.ents.clear();
  for (const base of list) {
    const car = base.id === starter;
    const [x, z] = pickSpawn(car ? R.CAR_SPAWNS : R.HUMAN_SPAWNS, car ? R.RADIUS.carSpawn : R.RADIUS.humanSpawn, [...room.ents.values()]);
    room.ents.set(base.id, { ...base, car, x, z, h: Math.atan2(-x, -z), vx: 0, vz: 0, kx: 0, kz: 0, fwd: 0, steer: 0, slide: false, brake: false,
      t: 0, inv: 0, rec: 0, slow: 0, wait: car ? 2.5 : 0, db: 0, stuck: 0, rev: 0, think: 0, aim: 0, target: null,
      cd: { roll: 0, wall: 0, emp: 0 }, near: new Set(), surv: 0, hits: 0, nearMisses: 0 });
  }
  for (const p of room.players.values()) p.input = idle();
}

function transition(room, next) {
  if (!R.canTransition(room.state, next)) return false;
  room.state = next; room.timer = R.DURATION[next]; room.walls.clear(); room.hitstop = 0;
  if (next === LOBBY) { room.ents.clear(); room.botNames = shuffle([...R.BOT_NAMES]); }
  if (next === COUNTDOWN) { room.seq++; room.startTick = room.tick; buildRoster(room); }
  if (next === PLAYING) for (const e of room.ents.values()) if (e.car) e.wait = 1.5;
  if (next === ENDED) event(room, 'round_end', { survived: [...room.ents.values()].some(e => !e.car) });
  return true;
}

function abilities(room, e, p, cols) {
  const inp = p.input;
  if (inp.dive && e.cd.roll <= 0) {
    e.cd.roll = R.CD_MAX.roll; e.t = .35; e.inv = .5;
    event(room, 'dash', { playerId: e.id });
  }
  if (inp.wall && e.cd.wall <= 0) {
    const sx = Math.sin(e.h), sz = Math.cos(e.h), along = Math.abs(sx) > Math.abs(sz);
    const x = e.x + (along ? Math.sign(sx) * 2.5 : 0), z = e.z + (along ? 0 : Math.sign(sz) * 2.5);
    const box = R.aabb(x, z, along ? .5 : 4, along ? 4 : .5);
    const taken = Math.abs(x) > 29 || Math.abs(z) > 29 ||
      cols.some(b => box.minX < b.maxX && box.maxX > b.minX && box.minZ < b.maxZ && box.maxZ > b.minZ) ||
      [...room.ents.values()].some(o => o !== e && R.boxDist(o.x, o.z, box) < (o.car ? 1.6 : .6));
    if (taken) send(p.ws, { type: 'event', ...meta(room), name: 'chat', text: 'NO ROOM' });
    else {
      e.cd.wall = R.CD_MAX.wall;
      room.walls.set(e.id, { id: e.id, x, z, along, left: 4, box });
      cols.push(box);
      event(room, 'wall_spawn', { playerId: e.id, x, z, along });
    }
  }
  if (inp.emp && e.cd.emp <= 0) {
    e.cd.emp = R.CD_MAX.emp;
    for (const c of room.ents.values()) {
      const dx = c.x - e.x, dz = c.z - e.z, d = Math.hypot(dx, dz);
      if (c.car && d < 10 && d > 0) { c.kx = dx / d * 16; c.kz = dz / d * 16; c.slow = 2.5; }
    }
    event(room, 'emp', { playerId: e.id, x: e.x, z: e.z });
  }
}

function botHuman(room, e, dt, cols) {
  let c = null, d = Infinity, ax = 0, az = 0, speed = R.SPEED;
  for (const o of room.ents.values()) { const m = Math.hypot(o.x - e.x, o.z - e.z); if (o.car && m < d) { c = o; d = m; } }
  if (c) {
    const dx = (e.x - c.x) / (d || 1), dz = (e.z - c.z) / (d || 1), pull = Math.max(0, Math.hypot(e.x, e.z) - 17) / 6;
    const a = R.openHeading(e, Math.atan2(dx - dz * .6 - e.x / 25 * pull, dz + dx * .6 - e.z / 25 * pull), .7, 3, cols);
    ax = Math.sin(a); az = Math.cos(a); speed = d < 16 ? 7.8 : 3;
  }
  R.stepHuman(e, { ax, az }, speed, dt, cols);
}

function botCar(room, e, dt, cols) {
  let throttle = 0, steer = 0, drift = false;
  const all = [...room.ents.values()];
  if ((e.think -= dt) <= 0 && e.wait <= 0) {
    e.think = .25; e.target = null;
    let best = Infinity;
    for (const o of all) {
      if (o.car) continue;
      const d = Math.hypot(o.x - e.x, o.z - e.z) + (all.some(c => c !== e && c.target === o.id) ? 12 : 0);
      if (d < best) { best = d; e.target = o.id; }
    }
    const q = room.ents.get(e.target);
    if (q) e.aim = R.openHeading(e, Math.atan2(q.x - e.x, q.z - e.z), 1.1, Math.min(6.5, Math.hypot(q.x - e.x, q.z - e.z) - 1.5), cols);
  }
  const target = room.ents.get(e.target);
  if (target && !target.car && e.wait <= 0) {
    const a = Math.atan2(Math.sin(e.aim - e.h), Math.cos(e.aim - e.h));
    steer = R.clamp(a * 2, -1, 1); throttle = 1; drift = Math.abs(a) > 1 && e.fwd > 7;
    e.stuck = Math.abs(e.fwd) < 1.5 ? e.stuck + dt : 0;
    if (e.stuck > .8) { e.rev = .7; e.stuck = 0; }
    if ((e.rev -= dt) > 0) { throttle = -1; steer = -steer; }
  }
  R.stepCar(e, throttle, steer, drift, dt, cols);
}

function contacts(room) {
  const all = [...room.ents.values()];
  for (const h of all) {
    if (h.car) continue;
    for (const c of all) {
      if (!c.car) continue;
      const r = R.contactCheck(h, c);
      if (r === 'hit') { c.rec = 2.5; c.hits++; h.db = c.db = R.DEBOUNCE; convert(room, h, c); break; }
      if (r === 'near') h.near.add(c.id);
      else if (r === 'away' && h.near.delete(c.id)) { h.nearMisses++; event(room, 'close_call', { humanId: h.id, carId: c.id }); }
    }
  }
}

function convert(room, h, c) {
  Object.assign(h, { car: true, vx: 0, vz: 0, kx: 0, kz: 0, fwd: 0, t: 0, wait: 3, rec: 0, slow: 0, target: null });
  h.near.clear(); room.hitstop = .075;
  event(room, 'hit', { carId: c.id, humanId: h.id, car: c.name, human: h.name });
}

function simulate(room, dt) {
  const cols = [...R.COLLIDERS, ...[...room.walls.values()].map(w => w.box)];
  for (const e of room.ents.values()) {
    e.db = Math.max(0, e.db - dt);
    for (const k in e.cd) e.cd[k] = Math.max(0, e.cd[k] - dt);
    const p = room.players.get(e.id);
    if (e.bot) (e.car ? botCar : botHuman)(room, e, dt, cols);
    else if (e.car) R.stepCar(e, -p.input.az, -p.input.ax, p.input.drift, dt, cols);
    else { abilities(room, e, p, cols); R.stepHuman(e, p.input, R.SPEED, dt, cols); }
  }
  R.separateCars([...room.ents.values()].filter(e => e.car));
  contacts(room);
  for (const w of room.walls.values()) if ((w.left -= dt) <= 0) room.walls.delete(w.id);
}

const n2 = v => Math.round(v * 100) / 100;
function snapshot(room) {
  broadcast(room, { type: 'snapshot', ...meta(room), state: room.state, timer: room.timer, hostId: room.hostId, bots: room.bots,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, role: p.role, connected: !!p.ws,
      spectator: room.state !== LOBBY && !room.ents.has(p.id) })),
    ents: [...room.ents.values()].map(e => ({ id: e.id, name: e.name, bot: e.bot, car: e.car, x: n2(e.x), z: n2(e.z), h: n2(e.h),
      fwd: n2(e.fwd), steer: n2(e.steer), t: n2(Math.max(0, e.t)), slide: e.slide, brake: e.brake, safe: e.wait > 0 || e.rec > 0,
      cd: e.cd, surv: n2(e.surv), hits: e.hits, near: e.nearMisses })),
    walls: [...room.walls.values()].map(({ box, ...w }) => w) });
}

function tick(room, dt) {
  room.tick++;
  const now = Date.now();
  for (const p of [...room.players.values()]) {
    if (!p.ws && now - p.gone > GRACE) removePlayer(room, p);
    else if (now - p.inputAt > 500) p.input = idle();
  }
  if (!room.players.size) return;
  if (room.state === COUNTDOWN) {
    if ((room.timer -= dt) <= 0) transition(room, PLAYING);
  } else if (room.state === PLAYING) {
    const step = Math.min(dt, room.timer);
    room.timer -= step;
    for (const e of room.ents.values()) if (!e.car) e.surv += step;
    if (room.hitstop > 0) room.hitstop -= dt; // presses stay latched through hitstop
    else {
      simulate(room, dt);
      for (const p of room.players.values()) p.input.dive = p.input.wall = p.input.emp = false;
    }
    if (![...room.ents.values()].some(e => !e.car) || room.timer <= 0) transition(room, ENDED);
  } else if (room.state === ENDED) {
    if ((room.timer -= dt) <= 0) transition(room, LOBBY);
  }
  snapshot(room);
}

let last = performance.now();
setInterval(() => {
  const now = performance.now(), dt = Math.min((now - last) / 1000, .05);
  last = now;
  for (const room of rooms.values()) {
    try { tick(room, dt); }
    catch (err) { console.error(err); broadcast(room, { type: 'error', code: 'room_closed', message: 'Room crashed' }); rooms.delete(room.code); }
  }
}, 1000 / HZ);

function handle(ws, m) {
  if (m.type === 'create_room' || m.type === 'join_room') {
    if (ws.room) return fail(ws, 'invalid_state', 'Already in a room');
    let room;
    if (m.type === 'create_room') {
      if (rooms.size >= MAX_ROOMS) return fail(ws, 'room_full', 'Server is full');
      room = { code: newCode(), players: new Map(), ents: new Map(), walls: new Map(), state: LOBBY, timer: 0, seq: 0, tick: 0,
        startTick: 0, bots: 4, hostId: null, hitstop: 0, botNames: shuffle([...R.BOT_NAMES]) };
      rooms.set(room.code, room);
      send(ws, { type: 'room_created', code: room.code });
    } else {
      room = rooms.get(String(m.code).toUpperCase());
      if (!room) return fail(ws, 'room_not_found', 'No room with that code');
      const old = typeof m.token === 'string' && [...room.players.values()].find(p => p.token === m.token);
      if (old) { if (old.ws) { old.ws.room = null; old.ws.close(); } return attach(ws, room, old); }
      if (room.players.size >= R.MAX_PLAYERS) return fail(ws, 'room_full', 'That room is full');
    }
    const p = addPlayer(room, ws, m.nick);
    attach(ws, room, p);
    return notice(room, `${p.name} joined`);
  }
  const room = ws.room, p = ws.player;
  if (!room || m.roomCode !== room.code) return; // stale packet from another room
  if (!rooms.has(room.code)) return fail(ws, 'room_closed', 'Room closed');
  if (m.type === 'leave_room') { ws.room = null; return removePlayer(room, p); }
  if (m.type === 'input') {
    if (m.matchSeq !== room.seq || !(m.serverTick >= room.startTick && m.serverTick <= room.tick)) return;
    const next = R.clampInput(m);
    for (const k of ['dive', 'wall', 'emp']) next[k] ||= p.input[k];
    p.input = next; p.inputAt = Date.now();
    return;
  }
  const bad = () => fail(ws, 'invalid_state', `${m.type} is not allowed now`);
  if (['set_nick', 'set_role', 'set_bots'].includes(m.type)) {
    if (room.state !== LOBBY) return bad();
    if (m.type === 'set_nick') p.name = R.sanitizeNick(m.nick, p.name);
    else if (m.type === 'set_role') p.role = m.role === 'car' ? 'car' : 'human';
    else if (p.id === room.hostId && Number.isInteger(m.bots)) room.bots = R.clamp(m.bots, 0, 5);
    else return bad();
    return;
  }
  const flow = { start_match: [LOBBY, COUNTDOWN], rematch: [ENDED, COUNTDOWN], return_lobby: [ENDED, LOBBY] };
  if (!Object.hasOwn(flow, m.type)) return;
  if (m.matchSeq !== room.seq) return;
  const [from, to] = flow[m.type];
  if (p.id !== room.hostId || room.state !== from || !transition(room, to)) bad();
}

const wss = new WebSocketServer({ server, maxPayload: 1024, verifyClient: ({ origin }) => !ORIGIN || origin === ORIGIN });
wss.on('connection', ws => {
  let tokens = 90, at = Date.now();
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('message', data => {
    const now = Date.now();
    tokens = Math.min(90, tokens + (now - at) * .06); at = now; // 60 msg/s, burst 90
    if (tokens < 1) return;
    tokens--;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m && typeof m === 'object' && typeof m.type === 'string') handle(ws, m);
  });
  ws.on('close', () => {
    const { room, player: p } = ws;
    if (!room || p.ws !== ws) return;
    p.ws = null; p.gone = Date.now(); p.input = idle();
    fixHost(room);
  });
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 5000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  for (const r of rooms.values()) broadcast(r, { type: 'error', code: 'room_closed', message: 'Server shutting down' });
  setTimeout(() => process.exit(0), 200);
});
server.listen(PORT, () => console.log(`HIT & SHIFT on http://localhost:${PORT}`));
