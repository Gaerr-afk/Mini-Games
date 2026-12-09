// 장난감 특공대 2·3·4 — 경쟁전(병렬 경쟁) + 협동전(v3.4, /coop/*) + 4탄(v5.0, /t4/room/* · /t4/coop/*) 중계 서버
// + 무너지는 성, 움직이는 성(/cc/* — 협력 레이드·결투, 같은 Room·League 클래스, game:'cc')
// Cloudflare Workers + Durable Objects (SQLite 기반, WebSocket Hibernation API)
// 인증 없음: 클라이언트가 만든 pid(UUID) + 닉네임으로 식별 (사내 캐주얼 용도)
import { DurableObject } from 'cloudflare:workers';

const PROTO = 1;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // I L O 0 1 제외
const MAX_PLAYERS = 8;
const MATCH_LEN = 600;          // 초
const DEADLINE_EXTRA = 300;     // 초 (스킬 선택 정지 60초 + 보상 상자 정지 등 여유)
const GRACE_MS = 30000;         // 연결 끊김 유예 (경기 중)
const LOBBY_GRACE_MS = 20000;   // 연결 끊김 유예 (대기실: 앱 전환으로 코드 공유 등)
const EMPTY_ROOM_MS = 600000;   // 만들고 아무도 들어오지 않은 방 정리
const LAST_WAIT_MS = 1500;      // 최후 1인 확정 전 생존자의 최신 점수를 기다리는 시간
const VOID_GT = 20;             // 이보다 짧은 게임 시간에 끝난 경기는 무효 (기록 안 함)
const COUNTDOWN_MS = 5000;
const SCORE_CAP = 1500;         // 초당 최대 점수 증가
const SURVIVE_PT = 1;           // 생존 1초당 점수 (클라이언트 SCORE.perSec 와 동일)
const BOARD_MS = 900;           // 점수판 브로드캐스트 간격
const SAVE_MS = 15000;          // 경기 중 상태 저장 간격
const HEROES = ['raccoon', 'bear', 'dachs', 'duck', 'tiger'];
const THEME_N = 8;
const EV_KINDS = ['elite', 'midboss', 'boss', 'dead', 'clear'];

// ---- 협동전 (장난감 특공대 3 v3.4): 같은 Room 클래스 안의 mode:'coop' 방 ----
// 서버는 경기 내용을 해석하지 않고 방장 ↔ 게스트 메시지를 크기·빈도만 제한해 중계한다 (중계 메시지는 저장하지 않음)
const COOP_PROTO = 1;
const COOP_MAX = 4;
const COOP_HEROES = ['fox', 'rabbit', 'penguin', 'panda', 'otter'];
const COOP_ARENA_N = 6;
const COOP_LEN = 720;              // 초 (12:00 까지 레이드 보스를 못 잡으면 실패)
const COOP_TMIN = 60, COOP_TMAX = 750; // 종료 기록 검사: 클리어는 60초 이상, 전체 12:30 이하
const COOP_DEADLINE = 800;         // 초: 방장이 end 를 보내지 않아도 이 시간이 지나면 서버가 마감 (timeout)
const COOP_HOST_GRACE_MS = 20000;  // 방장 끊김 유예 → 넘기면 전원 경기 종료 (host_left)
const COOP_GUEST_GRACE_MS = 30000; // 게스트 끊김 유예 → 넘기면 gone (그 경기에는 재참가 불가)
const COOP_WARN_MS = 2000;         // 버린 메시지 알림(err rate/size/perm) 최소 간격
// 종류: [초당 허용, 원문(raw) 최대 길이]. 토큰 버킷 용량은 2초 분량(망 지연으로 몰려 도착해도 버리지 않게). snap 은 d(문자열) 자체도 16KB 이하
const COOP_LIM = { snap: [12, 16384 + 64], in: [20, 512], to: [10, 4096], ev: [5, 1024] };
const COOP_SNAP_MAX = 16384;
const COOP_BURST_S = 2;
const COOP_END_RAW = 6144;

// ---- 장난감 특공대 4 (v5.0): /t4/* 경로 — 같은 Room·League 클래스, 방 상태에 game:'ts4' 로 구분 ----
// 2·3탄 방은 game 필드가 없다(기존 저장 상태 그대로). 시즌 기록은 같은 표에 시즌 키 앞에 't4:' 를 붙여 분리
const GAME_T4 = 'ts4';
const CFG_V3 = { game: '', heroes: HEROES, themeN: THEME_N, len: MATCH_LEN, deadlineExtra: DEADLINE_EXTRA, voidGt: VOID_GT, scoreCap: SCORE_CAP, maxScore: 1e9, lastPt: SURVIVE_PT, ev: EV_KINDS,
  coopHeroes: COOP_HEROES, arenaN: COOP_ARENA_N, coopLen: COOP_LEN, coopTmin: COOP_TMIN, coopTmax: COOP_TMAX, coopDeadline: COOP_DEADLINE, seasonPre: '' };
// 4탄 경쟁전: 같은 스테이지(0~9, v5.1 빛·암 던전 9·10 추가)·같은 시드로 각자 10방 원정, 제한 18:00, 점수 = 처치 + 방 클리어 + 보스 + 남은 시간 (클라이언트 src/comp.js SCORE)
// 4탄 협동전: 2~4명이 같은 방에서 10방 (약 15~18분, 보스 방 제한 포함) → 서버 마감은 넉넉히 30분
const CFG_T4 = { game: GAME_T4, heroes: ['fire', 'water', 'plant', 'star', 'light', 'dark'], themeN: 10, len: 1080, deadlineExtra: 300, voidGt: 20, scoreCap: 1500, maxScore: 60000, lastPt: 1,
  ev: ['elite', 'midboss', 'boss', 'dead', 'clear', 'room'],
  coopHeroes: ['fire', 'water', 'plant', 'star', 'light', 'dark'], arenaN: 10, coopLen: 1800, coopTmin: 120, coopTmax: 1830, coopDeadline: 1900, seasonPre: 't4:' };
const cfgOf = (game) => (game === GAME_T4 ? CFG_T4 : CFG_V3);
const SEASON_RE = /^(t4:|cc:)?\d{4}-\d{2}$/;
const arenaNOf = (season) => (String(season).startsWith('t4:') ? CFG_T4.arenaN : String(season).startsWith('cc:') ? CC_BOSS_N : COOP_ARENA_N);

// ---- 무너지는 성, 움직이는 성 (cc): /cc/* 경로 — 같은 Room·League 클래스, 방 상태에 game:'cc' 로 구분 ----
// 협력 레이드(raid: 2~4명, 보스 0~2) · 결투(duel: 정확히 2명). 사람끼리만(봇 없음). 각자 자기 성을 계산하고 보스·결투장은 방장이 계산:
// 서버는 판 안의 메시지를 해석하지 않고 크기·빈도만 제한해 중계한다(저장하지 않음). 2·3·4탄 경로·응답은 그대로.
// 흐름: lobby(대기실: 이름·저장본 PG·준비·보스) → start → load(각자 새로 고침해 판을 불러옴 → 'ld') → 모두 오면 go(3·2·1) → playing → end → lobby
const GAME_CC = 'cc';
const CC_PROTO = 1;
const CC_MAX = { raid: 4, duel: 2 };
const CC_BOSS_N = 3;                 // 레이드 보스 0 늙은 거북 · 1 거인 송장 · 2 검은 왕성 (클라이언트 raid.js ORDER)
const CC_PG_MAX = 6144;              // 대기실에서 보내는 내 성 저장본(PG) JSON 최대 길이(필요한 칸만 추려 보통 1~2KB)
const CC_LOAD_MS = 45000;            // start 뒤 판을 불러오는 시간(새로 고침 + 7MB 페이지 + 에셋) — 넘기면 못 온 사람은 빠짐
const CC_COUNT_MS = 3500;            // 모두 불러오면 3·2·1
const CC_GUEST_GRACE_MS = 30000;     // 게스트 끊김: 그 성은 30초 동안 그 자리에 멈춰 기다림 → 넘기면 gone(결투는 남은 쪽 승리) — 사용자 결정 2026-12-09
// 방장 끊김 = 판 끝(사용자 결정). 불러오는 중(load)에는 새로 고침 때문에 끊기므로 CC_LOAD_MS 안에만 다시 오면 됨
const CC_LEN = { raid: 510, duel: 240 };       // 초: 레이드 준비 30 + 제한 8분 · 결투 4분
const CC_DEADLINE = { raid: 600, duel: 330 };  // 초: 방장이 end 를 보내지 않아도 go 뒤 이 시간이 지나면 서버가 마감(timeout)
const CC_TMIN = 60, CC_TMAX = 540;             // 레이드 기록 검사: 클리어 60초 이상 · 전체 9:00 이하
// 판 안 중계 종류: [초당 허용, 원문(raw) 최대 길이] · 토큰 버킷 2초 분량(COOP_BURST_S)
//  ev   누구나 → 다른 모두: 내 성 사건 묶음 10Hz(0.1초마다 1개: move ≈ 80B + 그사이 fire·repair·dash·giant·down 등).
//       무기 6칸 + 괴짜·특수 무구 자동 3 → fire 초당 최대 ≈ 6개(개당 ≈ 160B) → 묶음 평균 < 0.6KB, 한꺼번에 몰려도 ≈ 2KB → 6KB 상한, 10Hz + 지연 여유 = 14/s
//  to   누구나 → 한 사람: 그 사람 성에 맞힌 hit 묶음(쏜 쪽이 계산: 떨어질 블록 id + 금 간 블록 [id, 양]) — 받는 사람마다 10Hz.
//       레이드 방장은 보스가 게스트 셋을 함께 때리므로 3 × 10 = 30 → 36/s. 5등급 성 138칸을 한 번에 다 맞혀도 [id,양] ≈ 12B × 138 ≈ 1.7KB → 4KB
//  cs   누구나 → 다른 모두: 내 성 상태 맞춤(블록 표 [on, 금 간 양] 전체 + 자리) 1Hz + 다시 세움·재접속 때 바로 → 3/s, 138칸 ≈ 1.6KB → 12KB
//  snap 방장 → 다른 모두: 보스·결투장 상태(레이드 보스 snapshot 자리 — 기본 5Hz, 최대 10Hz) → 12/s, 보스 블록 수백 칸 → 16KB
// Workers 무료 플랜: 들어오는 WebSocket 메시지 20개 = 요청 1건. 2인 결투 4분 ≈ 2 × 22/s × 240 ≈ 1만 개 ≈ 500건, 4인 레이드 9분 ≈ 4 × 25/s × 540 ≈ 5.4만 개 ≈ 2,700건(하루 10만 건 안)
const CC_LIM = { ev: [14, 6144], to: [36, 4096], cs: [3, 12288], snap: [12, 16384 + 64] };
const CC_RAW_MAX = 16384 + 64;
const CC_LOBBY_RAW = CC_PG_MAX + 256;

// ---------------- 공통 유틸 ----------------
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const int = (v, a, b, d = a) => Math.max(a, Math.min(b, Math.floor(num(v, d))));
function sanitizeName(s) {
  s = String(s || '').normalize('NFC').replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, '').replace(/\s+/g, ' ').trim();
  s = Array.from(s).slice(0, 10).join('');
  return s || '대원' + Math.floor(Math.random() * 900 + 100);
}
const validPid = (p) => typeof p === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(p);
const seasonOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);

function originAllowed(origin, env) {
  if (!origin) return true; // 브라우저가 아닌 요청(curl 등)
  const list = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return list.some(a => origin === a || (a !== 'null' && origin.startsWith(a + ':')));
}
function corsHeaders(origin, ok) {
  const h = { 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
  if (origin && ok) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });

// ---------------- 무너지는 성(cc) 경로: /cc/health · /cc/room/new?mode=raid|duel · /cc/room/:code (WebSocket) · /cc/best?boss=0~2 ----------------
async function ccRoute(path, url, req, env, cors) {
  if (path === '/health' || path === '/') return json({ ok: true, proto: CC_PROTO, dev: env.DEV === '1', season: seasonOf(), game: GAME_CC }, 200, cors);
  if (path === '/room/new') {
    const cc = url.searchParams.get('mode') === 'duel' ? 'duel' : 'raid';
    for (let i = 0; i < 6; i++) {
      let code = ''; const rnd = crypto.getRandomValues(new Uint8Array(4));
      for (const b of rnd) code += CODE_CHARS[b % CODE_CHARS.length];
      if (code === 'BEST') continue;
      const r = await env.ROOM.get(env.ROOM.idFromName(code)).fetch('https://room/init', { method: 'POST', body: JSON.stringify({ code, game: GAME_CC, cc }) });
      const j = await r.json();
      if (j.ok) return json({ ok: true, code, mode: cc, game: GAME_CC }, 200, cors);
    }
    return json({ ok: false, error: 'no_code' }, 503, cors);
  }
  if (path === '/best') { // 레이드 팀 최단 시간(4탄 /coop/best 방식 · 시즌 키 'cc:' · arena = 보스 번호)
    let s = url.searchParams.get('s') || seasonOf(); if (!/^\d{4}-\d{2}$/.test(s)) s = seasonOf();
    const boss = int(+url.searchParams.get('boss'), 0, CC_BOSS_N - 1, 0);
    const r = await env.LEAGUE.get(env.LEAGUE.idFromName('season')).fetch(`https://league/coop_best?s=${encodeURIComponent('cc:' + s)}&arena=${boss}`);
    const j = await r.json(); j.season = s; j.game = GAME_CC; j.boss = boss; delete j.arena;
    return json(j, 200, cors);
  }
  const m = path.match(/^\/room\/([A-Za-z0-9]{4})$/);
  if (m) {
    const code = m[1].toUpperCase();
    if (![...code].every(c => CODE_CHARS.includes(c))) return json({ ok: false, error: 'bad_code' }, 400, cors);
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return json({ ok: false, error: 'websocket_required' }, 426, cors);
    for (const k of ['mode', 'code', 'game']) url.searchParams.delete(k);
    const fwd = new Request(`https://room/ws?code=${code}&game=${GAME_CC}&${url.searchParams.toString()}`, req);
    return env.ROOM.get(env.ROOM.idFromName(code)).fetch(fwd);
  }
  return json({ ok: false, error: 'not_found' }, 404, cors);
}

// ---------------- Worker 진입점 ----------------
export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('Origin'), ok = originAllowed(origin, env), cors = corsHeaders(origin, ok);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!ok) return json({ ok: false, error: 'origin_not_allowed', origin }, 403, cors);
    let path = url.pathname.replace(/\/+$/, '') || '/';
    if (path === '/cc' || path.startsWith('/cc/')) { try { return await ccRoute(path.slice(3) || '/', url, req, env, cors); } catch (e) { return json({ ok: false, error: 'server_error', msg: String(e && e.message || e) }, 500, cors); } } // 무너지는 성
    // 4탄: /t4/health · /t4/season · /t4/room/new · /t4/room/:code · /t4/coop/new · /t4/coop/best · /t4/coop/:code (2·3탄 경로는 그대로)
    let game = '';
    if (path === '/t4' || path.startsWith('/t4/')) { game = GAME_T4; path = path.slice(3) || '/'; }
    const G = cfgOf(game), gq = game ? `&game=${game}` : '';
    url.searchParams.delete('game');
    try {
      if (path === '/health' || path === '/') return json({ ok: true, proto: PROTO, dev: env.DEV === '1', season: seasonOf(), ...(game ? { game } : {}) }, 200, cors); // 2·3탄 응답은 원본과 같게
      if (path === '/season') {
        let s = url.searchParams.get('s') || seasonOf(); if (!/^\d{4}-\d{2}$/.test(s)) s = seasonOf();
        const pid = url.searchParams.get('pid') || '';
        const stub = env.LEAGUE.get(env.LEAGUE.idFromName('season'));
        const r = await stub.fetch(`https://league/season?s=${encodeURIComponent(G.seasonPre + s)}&pid=${encodeURIComponent(validPid(pid) ? pid : '')}`);
        const j = await r.json(); if (game) { j.season = s; j.game = game; }
        return json(j, 200, cors);
      }
      if (path === '/room/new') {
        // 코드 생성 + 해당 방(Durable Object)을 미리 만들어 둔다 → 없는 코드로는 입장 불가
        for (let i = 0; i < 6; i++) {
          let code = ''; const rnd = crypto.getRandomValues(new Uint8Array(4));
          for (const b of rnd) code += CODE_CHARS[b % CODE_CHARS.length];
          const r = await env.ROOM.get(env.ROOM.idFromName(code)).fetch('https://room/init', { method: 'POST', body: JSON.stringify(game ? { code, game } : { code }) });
          const j = await r.json();
          if (j.ok) return json({ ok: true, code, ...(game ? { game } : {}) }, 200, cors);
        }
        return json({ ok: false, error: 'no_code' }, 503, cors);
      }
      if (path === '/coop/new') {
        for (let i = 0; i < 6; i++) {
          let code = ''; const rnd = crypto.getRandomValues(new Uint8Array(4));
          for (const b of rnd) code += CODE_CHARS[b % CODE_CHARS.length];
          if (code === 'BEST') continue; // /coop/best 와 겹치지 않게
          const r = await env.ROOM.get(env.ROOM.idFromName(code)).fetch('https://room/init', { method: 'POST', body: JSON.stringify(game ? { code, mode: 'coop', game } : { code, mode: 'coop' }) });
          const j = await r.json();
          if (j.ok) return json({ ok: true, code, mode: 'coop', ...(game ? { game } : {}) }, 200, cors);
        }
        return json({ ok: false, error: 'no_code' }, 503, cors);
      }
      if (path === '/coop/best') {
        let s = url.searchParams.get('s') || seasonOf(); if (!/^\d{4}-\d{2}$/.test(s)) s = seasonOf();
        const arena = int(+url.searchParams.get('arena'), 0, G.arenaN - 1, 0);
        const stub = env.LEAGUE.get(env.LEAGUE.idFromName('season'));
        const r = await stub.fetch(`https://league/coop_best?s=${encodeURIComponent(G.seasonPre + s)}&arena=${arena}`);
        const j = await r.json(); if (game) { j.season = s; j.game = game; }
        return json(j, 200, cors);
      }
      const mc = path.match(/^\/coop\/([A-Za-z0-9]{4})$/);
      if (mc) {
        const code = mc[1].toUpperCase();
        if (![...code].every(c => CODE_CHARS.includes(c))) return json({ ok: false, error: 'bad_code' }, 400, cors);
        if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return json({ ok: false, error: 'websocket_required' }, 426, cors);
        url.searchParams.delete('mode'); url.searchParams.delete('code');
        const fwd = new Request(`https://room/ws?mode=coop&code=${code}${gq}&${url.searchParams.toString()}`, req);
        return env.ROOM.get(env.ROOM.idFromName(code)).fetch(fwd);
      }
      const m = path.match(/^\/room\/([A-Za-z0-9]{4})$/);
      if (m) {
        const code = m[1].toUpperCase();
        if (![...code].every(c => CODE_CHARS.includes(c))) return json({ ok: false, error: 'bad_code' }, 400, cors);
        if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return json({ ok: false, error: 'websocket_required' }, 426, cors);
        url.searchParams.delete('mode');
        const fwd = new Request(`https://room/ws?code=${code}${gq}&${url.searchParams.toString()}`, req);
        return env.ROOM.get(env.ROOM.idFromName(code)).fetch(fwd);
      }
      return json({ ok: false, error: 'not_found' }, 404, cors);
    } catch (e) {
      return json({ ok: false, error: 'server_error', msg: String(e && e.message || e) }, 500, cors);
    }
  },
};

// ---------------- Room: 방 하나 (코드당 1개) ----------------
// 대원별 종료 종류 fk: null(진행 중) | 'done'(살아서 끝냄: 10분 완주·클리어) | 'dead' | 'giveup' | 'left'(직접 나감·유예 초과)
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.s = null; this.lastBoard = 0; this.lastSave = 0;
    this.rl = new Map(); this.warnAt = new Map(); // 협동전 중계 빈도 제한 (메모리만: 잠들면 초기화돼도 무방)
    // ping 은 DO를 깨우지 않고 자동 응답 (과금 없음)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    ctx.blockConcurrencyWhile(async () => { this.s = (await ctx.storage.get('room')) || null; });
  }
  get dev() { return this.env.DEV === '1'; }
  get cfg() { return cfgOf(this.s && this.s.game); } // 게임별 규칙 (2·3탄 = CFG_V3, 4탄 = CFG_T4)
  fresh(code, game) { const s = { v: 1, code, phase: 'lobby', host: null, theme: 0, seed: 0, startAt: 0, len: cfgOf(game).len, match: 0, players: {}, last: null, createdAt: Date.now(), n0: 0, lastPid: null, lastAt: 0 }; if (game) s.game = game; return s; }
  plist() { return Object.values(this.s.players).sort((a, b) => a.j - b.j); }
  sockets(pid) { return this.ctx.getWebSockets(pid); }
  isConn(pid, except) { return this.sockets(pid).some(w => w !== except && w.readyState === 1); }
  // 경기 중 종료 종류 (연결 끊김 유예를 넘기면 'left')
  fkOf(p, now = Date.now()) { return p.fk || (p.fin ? (p.alive ? 'done' : 'dead') : (!this.isConn(p.pid) && p.discAt > 0 && now - p.discAt >= GRACE_MS ? 'left' : null)); }

  async save(force) {
    if (!this.s) return;
    const now = Date.now();
    if (!force && now - this.lastSave < SAVE_MS) return;
    this.lastSave = now; await this.ctx.storage.put('room', this.s);
  }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* 닫힌 소켓 */ } }
  broadcast(obj, exceptPid) {
    const msg = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment(); if (!a || !a.pid) continue; if (exceptPid && a.pid === exceptPid) continue;
      try { ws.send(msg); } catch (e) { /* 무시 */ }
    }
  }
  roomView() {
    const s = this.s;
    if (s.game === GAME_CC) return this.ccView();
    if (s.mode === 'coop') return this.coopView();
    return { code: s.code, phase: s.phase, host: s.host, theme: s.theme, seed: s.seed, startAt: s.startAt, len: s.len, match: s.match, dev: this.dev, max: MAX_PLAYERS, ...(s.game ? { game: s.game } : {}),
      players: this.plist().map(p => ({ pid: p.pid, name: p.name, hero: p.hero, ready: p.ready, conn: this.isConn(p.pid) })) };
  }
  boardView() {
    const now = Date.now();
    return { t: 'board', now, phase: this.s.phase, match: this.s.match,
      p: this.plist().map(p => { const c = this.isConn(p.pid), fk = this.fkOf(p, now), e = { pid: p.pid, name: p.name, hero: p.hero, score: p.score, lv: p.lv, alive: p.alive, gt: Math.round(p.gt * 10) / 10, conn: c, fin: p.fin, fk, gone: fk === 'left' }; if (this.s.game) e.rm = p.rm || 0; return e; }) };
  }
  sendRoom() { this.broadcast({ t: 'room', now: Date.now(), room: this.roomView() }); }
  sendBoard() { this.lastBoard = Date.now(); this.broadcast(this.boardView()); }
  resetStats(p) { Object.assign(p, { score: 0, lv: 1, kills: 0, alive: true, gt: 0, hp: 100, seq: -1, fin: false, fk: null, quit: false, cleared: false, deadGt: 0, flags: 0, evN: 0, wt: 0, lastStand: false, lastBonus: 0 }); if (this.s && this.s.game) p.rm = 0; }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/info') return json({ players: this.s ? Object.keys(this.s.players).length : 0, phase: this.s ? this.s.phase : 'none' });
    if (url.pathname === '/init' && req.method === 'POST') { // /room/new 가 방을 미리 만든다
      if (this.s) return json({ ok: false, error: 'taken' });
      let code = '', mode = '', game = '', cc = ''; try { const b = await req.json(); code = String(b.code || ''); mode = b.mode === 'coop' ? 'coop' : ''; game = b.game === GAME_T4 ? GAME_T4 : b.game === GAME_CC ? GAME_CC : ''; cc = b.cc; } catch (e) { /* 무시 */ }
      this.s = game === GAME_CC ? this.ccFresh(code, cc) : mode === 'coop' ? this.coopFresh(code, game) : this.fresh(code, game); await this.save(true); await this.schedule();
      return json({ ok: true });
    }
    if (url.pathname !== '/ws') return json({ error: 'not_found' }, 404);
    const pid = url.searchParams.get('pid'), ver = +url.searchParams.get('ver');
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    // 거절도 소켓을 연 뒤 메시지로 알림 (브라우저는 HTTP 오류 코드를 읽을 수 없음)
    const reject = (code4, err, msg) => { this.ctx.acceptWebSocket(server, ['_rej']); server.serializeAttachment({ pid: null }); this.send(server, { t: 'err', code: err, msg }); server.close(code4, err); return new Response(null, { status: 101, webSocket: client }); };
    if (ver !== PROTO) return reject(4001, 'version', `게임 버전이 서버와 다릅니다 (서버 v${PROTO}). 페이지를 새로고침하세요.`);
    if (!validPid(pid)) return reject(4004, 'bad_pid', '잘못된 접속 정보입니다.');
    if (!this.s) return reject(4005, 'no_room', '방을 찾을 수 없습니다. 코드를 확인하세요.');
    // 게임 구분: 4탄 클라이언트는 /t4/* 로만 4탄 방에, 2·3탄 클라이언트는 2·3탄 방에만 (방 코드는 모든 게임이 한 공간을 나눠 씀)
    const gameReq = url.searchParams.get('game') === GAME_T4 ? GAME_T4 : url.searchParams.get('game') === GAME_CC ? GAME_CC : '';
    if (gameReq === GAME_CC || this.s.game === GAME_CC) { // 무너지는 성: 이 게임 방끼리만
      if (gameReq !== this.s.game) return reject(4006, 'wrong_game', gameReq ? '무너지는 성 방이 아닙니다. 코드를 확인하세요.' : '다른 게임의 방입니다. 코드를 확인하세요.');
      return this.ccJoin(url, server, client, reject);
    }
    if (gameReq !== (this.s.game || '')) return reject(4006, 'wrong_game', gameReq ? '장난감 특공대 4 방이 아닙니다. 코드를 확인하세요.' : '장난감 특공대 4 방입니다. 4탄에서 참가하세요.');
    const coopReq = url.searchParams.get('mode') === 'coop';
    if (coopReq !== (this.s.mode === 'coop')) return reject(4006, 'wrong_mode', coopReq ? '협동전 방이 아닙니다. 코드를 확인하세요.' : '협동전 방입니다. 협동전에서 참가하세요.');
    if (coopReq) return this.coopJoin(url, server, client, reject);
    const s = this.s, now = Date.now();
    let p = s.players[pid];
    if (!p) {
      if (s.phase !== 'lobby') return reject(4003, 'started', '이미 경기가 시작된 방입니다. 경기가 끝난 뒤 다시 참가하세요.');
      if (Object.keys(s.players).length >= MAX_PLAYERS) return reject(4002, 'full', `방이 가득 찼습니다 (최대 ${MAX_PLAYERS}명).`);
      p = s.players[pid] = { pid, name: '', hero: s.game ? this.cfg.heroes[0] : 'raccoon', ready: false, j: now, discAt: 0 }; this.resetStats(p);
    }
    p.name = sanitizeName(url.searchParams.get('name'));
    p.discAt = 0; // 유예 중 재접속: 방장·대원·준비 상태 그대로 복구
    // 같은 pid의 이전 연결은 교체
    for (const old of this.sockets(pid)) { old.serializeAttachment({ pid: null }); try { old.close(4009, 'replaced'); } catch (e) { /* 무시 */ } }
    this.ctx.acceptWebSocket(server, [pid]); server.serializeAttachment({ pid });
    if (!s.host || !s.players[s.host]) s.host = pid;
    await this.save(true);
    this.send(server, { t: 'welcome', v: PROTO, now, pid, room: this.roomView(), last: s.last });
    if (s.phase === 'lobby') this.sendRoom(); else this.sendBoard();
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const a = ws.deserializeAttachment(); if (!a || !a.pid || !this.s) return;
    if (this.s.game === GAME_CC) return this.ccMsg(ws, a, raw);
    if (this.s.mode === 'coop') return this.coopMsg(ws, a, raw);
    if (typeof raw !== 'string' || raw.length > 2048) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const s = this.s, p = s.players[a.pid]; if (!p) return;
    const now = Date.now(), isHost = s.host === p.pid, C = this.cfg;
    switch (m.t) {
      case 'hero': if (s.phase === 'lobby' && C.heroes.includes(m.hero)) { p.hero = m.hero; await this.save(true); this.sendRoom(); } break;
      case 'ready': if (s.phase === 'lobby') { p.ready = !!m.on; await this.save(true); this.sendRoom(); } break;
      case 'name': if (s.phase === 'lobby') { p.name = sanitizeName(m.name); await this.save(true); this.sendRoom(); } break;
      case 'theme': if (s.phase === 'lobby' && isHost) { s.theme = int(m.theme, 0, C.themeN - 1); await this.save(true); this.sendRoom(); } break;
      case 'start': {
        if (s.phase !== 'lobby' || !isHost) return;
        const ps = this.plist().filter(q => this.isConn(q.pid));
        if (ps.length < 2 && !this.dev) return this.send(ws, { t: 'err', code: 'need2', msg: '2명 이상 모여야 시작할 수 있습니다.' });
        if (ps.some(q => q.pid !== p.pid && !q.ready)) return this.send(ws, { t: 'err', code: 'notready', msg: '모든 대원이 준비해야 시작할 수 있습니다.' });
        for (const q of this.plist()) if (!this.isConn(q.pid)) delete s.players[q.pid];
        p.ready = true;
        s.seed = crypto.getRandomValues(new Uint32Array(1))[0];
        s.startAt = now + COUNTDOWN_MS; s.match++;
        s.len = this.dev && m.len ? int(m.len, 10, C.len) : C.len;
        for (const q of this.plist()) { this.resetStats(q); q.discAt = 0; }
        s.n0 = this.plist().length; s.lastPid = null; s.lastAt = 0;
        s.phase = 'countdown';
        await this.save(true);
        this.broadcast({ t: 'start', now, seed: s.seed, startAt: s.startAt, theme: s.theme, len: s.len, match: s.match, dev: this.dev, room: this.roomView() });
        await this.schedule();
        break;
      }
      case 's': case 'fin': {
        if (s.phase === 'countdown' && now >= s.startAt - 1000) s.phase = 'playing';
        if (s.phase !== 'playing' || p.fin) return;
        const seq = int(m.seq, -1, 1e9, -1); if (m.t === 's' && seq <= p.seq) return; if (seq > p.seq) p.seq = seq;
        const gt = Math.min(num(m.gt, p.gt), s.len + 5);
        if (gt < p.gt) { p.flags++; return; }
        const wall = (now - s.startAt) / 1000;
        if (!this.dev && gt > wall + 10) { p.flags++; return; }
        const dw = p.wt ? (now - p.wt) / 1000 : 1; p.wt = now; // 실제 경과 시간도 상한에 반영 (시작 직후 몰아넣기 방지)
        const allowed = Math.min(C.maxScore, p.score + C.scoreCap * Math.max(1, this.dev ? gt - p.gt : Math.min(gt - p.gt, dw + 2)));
        let score = Math.floor(num(m.score, p.score));
        if (score > allowed) { p.flags++; score = Math.floor(allowed); }
        if (score >= p.score) p.score = score;
        p.gt = gt; p.lv = int(m.lv, 1, 999, p.lv); p.kills = int(m.kills, 0, 1e7, p.kills); p.hp = int(m.hp, 0, 1e6, p.hp);
        if (s.game) p.rm = int(m.rm, 0, 10, p.rm || 0); // 4탄: 현재 방 번호 (점수판 표시용)
        const alive = m.alive !== false;
        if (!alive && p.alive) p.deadGt = gt;
        p.alive = alive;
        if (m.t === 'fin') { p.fin = true; p.cleared = !!m.cleared && alive; p.fk = alive ? 'done' : m.ff ? 'giveup' : 'dead'; this.sendBoard(); await this.save(true); await this.checkEnd(); }
        else if (s.lastPid === p.pid) await this.checkEnd(true); // 최후 생존자의 최신 점수 도착 → 확정
        else { if (now - this.lastBoard >= BOARD_MS) this.sendBoard(); await this.save(false); }
        break;
      }
      case 'giveup': // 새로고침 등으로 로컬 경기를 잃은 경우: 마지막 점수로 종료
        if (s.phase === 'countdown') { await this.dropPlayer(p.pid, true); break; }
        if (s.phase === 'playing' && !p.fin) { p.fin = true; p.fk = 'giveup'; if (p.alive) { p.alive = false; p.deadGt = p.gt; } this.sendBoard(); await this.save(true); await this.checkEnd(); }
        break;
      case 'ev':
        if (s.phase !== 'playing' || !C.ev.includes(m.kind) || ++p.evN > 60) return;
        this.broadcast({ t: 'ev', pid: p.pid, name: p.name, hero: p.hero, kind: m.kind, gt: Math.round(num(m.gt)), ...(s.game ? { i: int(m.i, 0, 10, 0) } : {}) }, p.pid);
        break;
      case 'leave': ws.serializeAttachment({ pid: null }); try { ws.close(1000, 'leave'); } catch (e) { /* 무시 */ } await this.dropPlayer(p.pid, true); break;
    }
  }
  async webSocketClose(ws, code, reason) {
    try { ws.close(code === 1005 || code === 1006 || !code ? 1000 : code, 'bye'); } catch (e) { /* 이미 닫힘 */ } // 닫기 핸드셰이크 완료
    await this.onGone(ws);
  }
  async webSocketError(ws) { await this.onGone(ws); }
  async onGone(ws) {
    const a = ws.deserializeAttachment(); if (!a || !a.pid || !this.s) return;
    ws.serializeAttachment({ pid: null });
    if (this.isConn(a.pid, ws)) return; // 교체된 연결 (새 연결이 살아 있음)
    await this.dropPlayer(a.pid, false);
  }
  pickHost(except) { const ps = this.plist().filter(q => q.pid !== except); const n = ps.find(q => this.isConn(q.pid)) || ps[0]; return n ? n.pid : null; }
  // left: 직접 나감(유예 없음) / 아니면 연결 끊김(유예 후 처리)
  async dropPlayer(pid, left) {
    const s = this.s, p = s && s.players[pid]; if (!p) return;
    if (s.game === GAME_CC) return this.ccDrop(pid, left);
    if (s.mode === 'coop') return this.coopDrop(pid, left);
    const now = Date.now();
    if (s.phase === 'lobby' || (s.phase === 'countdown' && left)) {
      if (!left) { p.discAt = now; await this.save(true); this.sendRoom(); await this.schedule(); return; } // 대기실 유예: 그대로 둔다
      delete s.players[pid];
      if (s.host === pid || !s.players[s.host]) s.host = this.pickHost(pid);
      if (!Object.keys(s.players).length) { await this.cleanup(); return; }
      if (s.phase === 'countdown') { // 카운트다운 중 이탈: 그냥 빠짐. 2명 미만이 되면 무효
        if (s.n0 >= 2 && this.plist().length < 2) { await this.endMatch('void'); return; }
        await this.save(true); this.broadcast({ t: 'room', now, room: this.roomView() }); this.sendBoard(); return;
      }
      await this.save(true); this.sendRoom(); await this.schedule();
    } else {
      p.discAt = now - (left ? GRACE_MS : 0); // 직접 나가면 유예 없이
      if (left) { p.quit = true; if (!p.fin) { p.fin = true; p.fk = 'left'; if (p.alive) { p.alive = false; p.deadGt = p.gt; } } }
      if (s.host === pid) { const n = this.plist().find(q => q.pid !== pid && this.isConn(q.pid)); if (n) s.host = n.pid; }
      await this.save(true); this.sendBoard(); await this.checkEnd(); await this.schedule();
    }
  }
  async cleanup() { this.s = null; await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }

  async schedule() {
    const s = this.s; if (!s) return;
    if (s.game === GAME_CC && s.phase !== 'lobby') return this.ccSchedule();
    const now = Date.now(); let t = Infinity;
    if (s.mode === 'coop' && s.phase !== 'lobby') {
      t = s.startAt + this.cfg.coopDeadline * 1000;
      for (const p of this.plist()) if (!p.gone && p.discAt > 0 && !this.isConn(p.pid)) t = Math.min(t, p.discAt + (p.pid === s.host ? COOP_HOST_GRACE_MS : COOP_GUEST_GRACE_MS) + 50);
    } else if (s.phase === 'lobby') {
      for (const p of this.plist()) if (p.discAt > 0 && !this.isConn(p.pid)) t = Math.min(t, p.discAt + LOBBY_GRACE_MS + 50);
      if (!this.plist().length) t = Math.min(t, (s.createdAt || now) + EMPTY_ROOM_MS);
    } else {
      t = s.startAt + (s.len + this.cfg.deadlineExtra) * 1000;
      if (s.phase === 'countdown') t = Math.min(t, s.startAt);
      for (const p of this.plist()) if (!p.fin && p.discAt > 0 && !this.isConn(p.pid)) t = Math.min(t, p.discAt + GRACE_MS + 50);
      if (s.lastPid) t = Math.min(t, s.lastAt + LAST_WAIT_MS);
    }
    if (t === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(t, now + 50));
  }
  async alarm() {
    const s = this.s; if (!s) return;
    const now = Date.now();
    if (s.phase === 'lobby') return this.lobbySweep();
    if (s.game === GAME_CC) return this.ccAlarm();
    if (s.mode === 'coop') return this.coopAlarm();
    if (s.phase === 'countdown' && now >= s.startAt) { s.phase = 'playing'; await this.save(true); }
    if (s.phase === 'playing') { this.sendBoard(); await this.checkEnd(); }
    if (this.s && (this.s.phase === 'countdown' || this.s.phase === 'playing')) await this.schedule();
  }
  // 대기실: 유예를 넘긴 끊긴 대원 정리 · 방장 이전 · 빈 방 삭제
  async lobbySweep() {
    const s = this.s, now = Date.now(); let ch = false;
    for (const p of this.plist()) if (p.discAt > 0 && !this.isConn(p.pid) && now - p.discAt >= LOBBY_GRACE_MS) { delete s.players[p.pid]; ch = true; }
    if (!Object.keys(s.players).length) {
      if (ch || now >= (s.createdAt || 0) + EMPTY_ROOM_MS || s.match > 0) { await this.cleanup(); return; }
    } else {
      const h = s.players[s.host];
      if (!h || (h.discAt > 0 && !this.isConn(h.pid) && now - h.discAt >= LOBBY_GRACE_MS)) { s.host = this.pickHost(); ch = true; }
    }
    if (ch) { await this.save(true); this.sendRoom(); }
    await this.schedule();
  }
  async checkEnd(force) {
    const s = this.s; if (!s || s.phase !== 'playing') return;
    const now = Date.now(), deadline = s.startAt + (s.len + this.cfg.deadlineExtra) * 1000;
    if (s.lastPid) { // 최후 1인 확정 대기 중
      const w = s.players[s.lastPid];
      if (!w || force || w.fin || now >= s.lastAt + LAST_WAIT_MS || now >= deadline) await this.endMatch('last');
      return;
    }
    const all = this.plist(), kinds = all.map(p => this.fkOf(p, now));
    const playing = all.filter((p, i) => !kinds[i]);
    const done = playing.length === 0, anyDone = kinds.includes('done');
    // 최후 1인: 2명 이상 경기에서 나머지가 모두 쓰러지거나 포기·이탈하면 자동 종료 (누군가 살아서 끝냈다면 적용 안 함 → 점수 순)
    const last = !done && all.length >= 2 && playing.length === 1 && playing[0].alive && !anyDone;
    if (last) {
      const w = playing[0]; s.lastPid = w.pid; s.lastAt = now;
      for (const ws of this.sockets(w.pid)) this.send(ws, { t: 'lastcall' }); // 최신 점수 요청 (구버전 클라이언트는 무시 → 시간 초과로 확정)
      await this.save(true); await this.schedule(); return;
    }
    if (done || now >= deadline) await this.endMatch(now >= deadline && !done ? 'deadline' : 'done');
  }
  async endMatch(reason) {
    const s = this.s, C = this.cfg, wasCountdown = s.phase === 'countdown'; s.phase = 'ended';
    const all = this.plist(), maxGt = all.reduce((a, p) => Math.max(a, p.gt || 0), 0);
    // 시작 직후(게임 시간 20초 미만 · 카운트다운 중) 끝난 경기는 무효: 최후 생존 보너스·시즌 기록 없음
    if (reason === 'void' || wasCountdown || maxGt < Math.min(C.voidGt, s.len / 2)) reason = 'void';
    if (reason === 'last') { const w = s.players[s.lastPid]; if (w) { w.lastBonus = Math.max(0, Math.round(s.len - w.gt)) * C.lastPt; w.score += w.lastBonus; w.lastStand = true; } }
    s.lastPid = null; s.lastAt = 0;
    const st = (p) => (p.cleared ? 2 : p.alive ? 1 : 0);
    // 최후 1인 종료면 생존자가 점수와 상관없이 1위, 나머지는 점수 순
    const ls = (p) => (reason === 'last' && p.lastStand ? 1 : 0);
    const ps = all.sort((a, b) => ls(b) - ls(a) || b.score - a.score || st(b) - st(a) || (b.alive ? 1e9 : b.deadGt) - (a.alive ? 1e9 : a.deadGt) || a.j - b.j);
    const ranking = ps.map((p, i) => ({ rank: i + 1, pid: p.pid, name: p.name, hero: p.hero, score: p.score, lv: p.lv, kills: p.kills, alive: p.alive, cleared: p.cleared, gt: Math.round(p.gt), conn: this.isConn(p.pid), fk: this.fkOf(p), lastStand: !!p.lastStand, lastBonus: p.lastBonus || 0, ...(s.game ? { rm: p.rm || 0 } : {}) }));
    const season = seasonOf(); let recorded = false, stats = {};
    if (reason !== 'void' && (ranking.length >= 2 || this.dev)) {
      try {
        const r = await this.env.LEAGUE.get(this.env.LEAGUE.idFromName('season')).fetch('https://league/record', { method: 'POST', body: JSON.stringify({ season: C.seasonPre + season, n: ranking.length, results: ranking.map(r => ({ pid: r.pid, name: r.name, rank: r.rank, score: r.score })) }) });
        const j = await r.json(); stats = j.stats || {}; recorded = !!j.ok;
      } catch (e) { /* 기록 실패해도 결과는 보냄 */ }
    }
    for (const r of ranking) r.season = stats[r.pid] || null;
    const end = { t: 'end', now: Date.now(), code: s.code, match: s.match, reason, season, recorded, n: ranking.length, ranking, ...(s.game ? { game: s.game, theme: s.theme } : {}) };
    s.last = end;
    this.broadcast(end);
    // 재대결을 위해 대기실로 복귀: 직접 나간 대원은 제거, 끊긴 대원은 대기실 유예(재접속하면 결과를 받음)
    s.phase = 'lobby'; s.seed = 0; s.startAt = 0;
    const now = Date.now();
    for (const p of this.plist()) { p.ready = false; if (p.quit) delete s.players[p.pid]; else p.discAt = this.isConn(p.pid) ? 0 : now; }
    if (!Object.keys(s.players).length) { await this.cleanup(); return; }
    if (!s.players[s.host] || !this.isConn(s.host)) s.host = this.pickHost() || s.host;
    await this.save(true); this.sendRoom(); await this.schedule();
  }

  // ================= 협동전 (mode:'coop') =================
  // 대원 상태: { pid, name, hero, cos, ready, j, discAt, gone, quit }
  //  gone: 경기 중 게스트 유예(30초) 초과 또는 직접 나감 → 이번 경기에는 재참가 불가, 경기가 끝나면 방에서 빠짐
  coopFresh(code, game) { const s = { v: 1, mode: 'coop', code, phase: 'lobby', host: null, arena: 0, seed: 0, startAt: 0, len: cfgOf(game).coopLen, match: 0, players: {}, start: null, last: null, createdAt: Date.now() }; if (game) s.game = game; return s; }
  coopView() {
    const s = this.s;
    return { code: s.code, mode: 'coop', phase: s.phase, host: s.host, arena: s.arena, seed: s.seed, startAt: s.startAt, len: s.len, match: s.match, dev: this.dev, max: COOP_MAX, ...(s.game ? { game: s.game } : {}),
      players: this.plist().map(p => ({ pid: p.pid, name: p.name, hero: p.hero, cos: p.cos ?? null, ready: p.ready, conn: this.isConn(p.pid), gone: !!p.gone })) };
  }
  presence(pid) {
    const p = this.s.players[pid];
    this.broadcast({ t: 'presence', now: Date.now(), pid, conn: this.isConn(pid), gone: !!(p && p.gone), host: this.s.host,
      players: this.plist().map(q => ({ pid: q.pid, conn: this.isConn(q.pid), gone: !!q.gone })) });
  }
  async coopJoin(url, server, client, reject) {
    const s = this.s, pid = url.searchParams.get('pid'), now = Date.now();
    let p = s.players[pid];
    if (!p) {
      if (s.phase !== 'lobby') return reject(4003, 'started', '이미 경기가 시작된 방입니다. 경기가 끝난 뒤 다시 참가하세요.');
      if (Object.keys(s.players).length >= COOP_MAX) return reject(4002, 'full', `방이 가득 찼습니다 (최대 ${COOP_MAX}명).`);
      p = s.players[pid] = { pid, name: '', hero: this.cfg.coopHeroes[0], cos: null, ready: false, j: now, discAt: 0, gone: false, quit: false };
    } else if (p.gone) return reject(4003, 'started', '이미 경기가 진행 중입니다. 경기가 끝난 뒤 다시 참가하세요.');
    p.name = sanitizeName(url.searchParams.get('name'));
    p.discAt = 0;
    for (const old of this.sockets(pid)) { old.serializeAttachment({ pid: null }); this.send(old, { t: 'err', code: 'replaced', msg: '다른 창에서 같은 대원으로 접속해 이 연결을 닫았습니다.' }); try { old.close(4009, 'replaced'); } catch (e) { /* 무시 */ } }
    this.ctx.acceptWebSocket(server, [pid]); server.serializeAttachment({ pid });
    if (!s.host || !s.players[s.host]) s.host = pid;
    await this.save(true);
    this.send(server, { t: 'welcome', v: COOP_PROTO, mode: 'coop', now, pid, room: this.coopView(), start: s.phase === 'playing' ? s.start : null, last: s.last });
    if (s.phase === 'lobby') this.sendRoom(); else this.presence(pid);
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }
  // 버린 메시지 알림 (종류별 2초에 한 번)
  warn(ws, pid, code, what) {
    const k = pid + code + what, now = Date.now();
    if (now - (this.warnAt.get(k) || 0) < COOP_WARN_MS) return;
    this.warnAt.set(k, now); this.send(ws, { t: 'err', code, what, msg: code === 'rate' ? '메시지가 너무 잦아 일부를 버렸습니다.' : code === 'size' ? '메시지가 너무 커서 버렸습니다.' : '지금 보낼 수 없는 메시지입니다.' });
  }
  // 토큰 버킷: 평균 초당 rate 개, 최대 2초 분량까지 몰아서 허용
  allow(pid, kind, now, lim = COOP_LIM[kind]) {
    const rate = lim[0], cap = rate * COOP_BURST_S, k = pid + kind; let b = this.rl.get(k);
    if (!b) { b = { tok: cap, t: now }; this.rl.set(k, b); }
    b.tok = Math.min(cap, b.tok + (now - b.t) / 1000 * rate); b.t = now;
    if (b.tok < 1) return false;
    b.tok -= 1; return true;
  }
  async coopMsg(ws, a, raw) {
    if (typeof raw !== 'string') return;
    const s = this.s, p = s.players[a.pid]; if (!p) return;
    if (raw.length > COOP_LIM.snap[1]) return this.warn(ws, p.pid, 'size', 'msg');
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const now = Date.now(), isHost = s.host === p.pid, playing = s.phase === 'playing', C = this.cfg;
    const lim = Object.hasOwn(COOP_LIM, m.t) ? COOP_LIM[m.t] : null;
    if (lim) { // ---- 경기 중 중계 (저장 없음) ----
      if (!playing || p.gone) return this.warn(ws, p.pid, 'perm', m.t);
      if (raw.length > lim[1]) return this.warn(ws, p.pid, 'size', m.t);
      if (m.t === 'snap') {
        if (!isHost) return this.warn(ws, p.pid, 'perm', m.t);
        if (typeof m.d !== 'string' || m.d.length > COOP_SNAP_MAX) return this.warn(ws, p.pid, 'size', m.t);
        if (!this.allow(p.pid, 'snap', now)) return this.warn(ws, p.pid, 'rate', m.t);
        return this.broadcast({ t: 'snap', d: m.d }, p.pid);
      }
      if (m.t === 'in') {
        if (isHost) return this.warn(ws, p.pid, 'perm', m.t);
        if (!this.allow(p.pid, 'in', now)) return this.warn(ws, p.pid, 'rate', m.t);
        const msg = JSON.stringify({ t: 'in', from: p.pid, d: m.d ?? null });
        for (const w of this.sockets(s.host)) { try { w.send(msg); } catch (e) { /* 무시 */ } }
        return;
      }
      if (m.t === 'to') {
        const q = typeof m.pid === 'string' && s.players[m.pid];
        if (!isHost || !q || q.pid === p.pid) return this.warn(ws, p.pid, 'perm', m.t);
        if (!this.allow(p.pid, 'to', now)) return this.warn(ws, p.pid, 'rate', m.t);
        const msg = JSON.stringify({ t: 'to', from: p.pid, d: m.d ?? null });
        for (const w of this.sockets(q.pid)) { try { w.send(msg); } catch (e) { /* 무시 */ } }
        return;
      }
      // ev: 누구나 → 보낸 사람 빼고 전원
      if (!this.allow(p.pid, 'ev', now)) return this.warn(ws, p.pid, 'rate', m.t);
      return this.broadcast({ t: 'ev', from: p.pid, d: m.d ?? null }, p.pid);
    }
    if (raw.length > (m.t === 'end' ? COOP_END_RAW : 2048)) return this.warn(ws, p.pid, 'size', m.t);
    switch (m.t) {
      case 'hero': if (s.phase === 'lobby' && C.coopHeroes.includes(m.hero)) { p.hero = m.hero; await this.save(true); this.sendRoom(); } break;
      case 'cos': if (s.phase === 'lobby') { const c = m.cos ?? null; if (JSON.stringify(c).length <= 256) { p.cos = c; await this.save(true); this.sendRoom(); } } break;
      case 'ready': if (s.phase === 'lobby') { p.ready = !!m.on; await this.save(true); this.sendRoom(); } break;
      case 'name': if (s.phase === 'lobby') { p.name = sanitizeName(m.name); await this.save(true); this.sendRoom(); } break;
      case 'arena': if (s.phase === 'lobby' && isHost) { s.arena = int(m.arena, 0, C.arenaN - 1); await this.save(true); this.sendRoom(); } break;
      case 'start': {
        if (s.phase !== 'lobby' || !isHost) return;
        const ps = this.plist().filter(q => this.isConn(q.pid));
        if (ps.length < 2 && !this.dev) return this.send(ws, { t: 'err', code: 'need2', msg: '2명 이상 모여야 시작할 수 있습니다.' });
        if (ps.some(q => q.pid !== p.pid && !q.ready)) return this.send(ws, { t: 'err', code: 'notready', msg: '모든 대원이 준비해야 시작할 수 있습니다.' });
        for (const q of this.plist()) if (!this.isConn(q.pid)) delete s.players[q.pid];
        p.ready = true;
        s.seed = crypto.getRandomValues(new Uint32Array(1))[0];
        s.startAt = now + COUNTDOWN_MS; s.match++;
        s.len = this.dev && m.len ? int(m.len, 10, C.coopLen) : C.coopLen;
        for (const q of this.plist()) { q.discAt = 0; q.gone = false; q.quit = false; }
        s.phase = 'playing';
        s.start = { seed: s.seed, startAt: s.startAt, arena: s.arena, len: s.len, match: s.match, host: s.host, dev: this.dev,
          players: this.plist().map(q => ({ pid: q.pid, name: q.name, hero: q.hero, cos: q.cos ?? null })) };
        this.rl.clear();
        await this.save(true);
        this.broadcast({ t: 'start', now, ...s.start, room: this.coopView() });
        await this.schedule();
        break;
      }
      case 'end': if (playing && isHost) await this.coopEnd(m.clear ? 'clear' : 'fail', m); break;
      case 'leave': ws.serializeAttachment({ pid: null }); try { ws.close(1000, 'leave'); } catch (e) { /* 무시 */ } await this.coopDrop(p.pid, true); break;
    }
  }
  // left: 직접 나감 / 아니면 연결 끊김 (유예)
  async coopDrop(pid, left) {
    const s = this.s, p = s && s.players[pid]; if (!p) return;
    const now = Date.now();
    if (s.phase === 'lobby') {
      if (!left) { p.discAt = now; await this.save(true); this.sendRoom(); await this.schedule(); return; }
      delete s.players[pid];
      if (s.host === pid || !s.players[s.host]) s.host = this.pickHost(pid);
      if (!Object.keys(s.players).length) { await this.cleanup(); return; }
      await this.save(true); this.sendRoom(); await this.schedule(); return;
    }
    if (pid === s.host) {
      if (left) { p.quit = true; return this.coopEnd('host_left'); }
      p.discAt = now; await this.save(true); this.presence(pid); await this.schedule(); return;
    }
    p.discAt = now; if (left) { p.gone = true; p.quit = true; }
    await this.save(true); this.presence(pid); await this.schedule();
  }
  async coopAlarm() {
    const s = this.s, now = Date.now(); if (s.phase !== 'playing') return this.schedule();
    const h = s.players[s.host];
    if (!h || (h.discAt > 0 && !this.isConn(h.pid) && now - h.discAt >= COOP_HOST_GRACE_MS)) return this.coopEnd('host_left');
    if (now >= s.startAt + this.cfg.coopDeadline * 1000) return this.coopEnd('timeout');
    const gone = [];
    for (const p of this.plist()) if (p.pid !== s.host && !p.gone && p.discAt > 0 && !this.isConn(p.pid) && now - p.discAt >= COOP_GUEST_GRACE_MS) { p.gone = true; gone.push(p.pid); }
    if (gone.length) { await this.save(true); for (const pid of gone) this.presence(pid); }
    await this.schedule();
  }
  // reason: clear | fail (방장 end) · host_left · timeout
  async coopEnd(reason, m = {}) {
    const s = this.s, now = Date.now(), st = s.start || { players: [] }, C = this.cfg;
    const clear = reason === 'clear', byHost = reason === 'clear' || reason === 'fail';
    const time = Math.round(num(m.time, -1) * 10) / 10;
    let valid = byHost, why = '';
    if (byHost) {
      if (!(time >= 0 && time <= C.coopTmax)) why = 'time';
      else if (clear && time < C.coopTmin) why = 'too_fast';
      else if (m.arena !== undefined && int(m.arena, -1, 99, -1) !== s.arena) why = 'arena';
      else if (!this.dev && time > (now - s.startAt) / 1000 + 15) why = 'wall';
      if (why) valid = false;
    }
    let stats = m.stats ?? null; if (stats !== null && JSON.stringify(stats).length > 4096) stats = null;
    const players = st.players.map(q => ({ pid: q.pid, name: (s.players[q.pid] || q).name, hero: q.hero }));
    const season = seasonOf(); let recorded = false, rank = 0, best = [];
    if (clear && valid && (players.length >= 2 || this.dev)) {
      try {
        const r = await this.env.LEAGUE.get(this.env.LEAGUE.idFromName('season')).fetch('https://league/coop_record', { method: 'POST',
          body: JSON.stringify({ season: C.seasonPre + season, arena: s.arena, time, n: players.length, names: players.map(q => q.name), pids: players.map(q => q.pid) }) });
        const j = await r.json(); recorded = !!j.ok; rank = j.rank || 0; best = j.best || [];
      } catch (e) { /* 기록 실패해도 결과는 보냄 */ }
    }
    const end = { t: 'end', now, code: s.code, match: s.match, reason, clear: clear && valid, time: byHost ? time : 0, arena: s.arena, n: players.length, players, stats, valid, why, season, recorded, rank, best, ...(s.game ? { game: s.game } : {}) };
    s.last = end;
    this.broadcast(end);
    // 재도전을 위해 대기실로: 나간·gone 대원 제거, 끊긴 대원은 대기실 유예
    s.phase = 'lobby'; s.seed = 0; s.startAt = 0; s.start = null; this.rl.clear();
    for (const p of this.plist()) { p.ready = false; if (p.quit || p.gone) delete s.players[p.pid]; else p.discAt = this.isConn(p.pid) ? 0 : now; }
    if (!Object.keys(s.players).length) { await this.cleanup(); return; }
    if (!s.players[s.host] || !this.isConn(s.host)) s.host = this.pickHost() || s.host;
    await this.save(true); this.sendRoom(); await this.schedule();
  }
  // ================= 무너지는 성 (game:'cc') — 협력 레이드·결투 =================
  // 대원 상태: { pid, name, ready, j, discAt, gone, quit, ld, pg, pw }
  //  pg: 대기실에서 받은 내 성 저장본(상대 기기가 꼭두 성을 짓는 데 씀) · pw: 전투력 점수(power.js 자리 — 지금은 클라이언트가 1)
  //  ld: 판을 다 불러옴 · gone: 게스트 끊김 30초 초과 또는 직접 나감 → 이번 판에는 다시 못 들어옴
  ccFresh(code, cc) { return { v: 1, game: GAME_CC, mode: 'cc', cc: cc === 'duel' ? 'duel' : 'raid', code, phase: 'lobby', host: null, boss: 0, seed: 0, startAt: 0, loadAt: 0, match: 0, players: {}, start: null, last: null, createdAt: Date.now() }; }
  ccView() {
    const s = this.s;
    return { code: s.code, game: GAME_CC, mode: s.cc, phase: s.phase, host: s.host, boss: s.boss, match: s.match, dev: this.dev, max: CC_MAX[s.cc], len: CC_LEN[s.cc],
      players: this.plist().map(p => ({ pid: p.pid, name: p.name, ready: p.ready, conn: this.isConn(p.pid), gone: !!p.gone, pg: !!p.pg, pw: p.pw || 0, ld: !!p.ld })) };
  }
  ccPgs() { const o = {}; for (const p of this.plist()) if (p.pg) o[p.pid] = { d: p.pg, pw: p.pw || 0 }; return o; }
  async ccJoin(url, server, client, reject) {
    const s = this.s, pid = url.searchParams.get('pid'), now = Date.now();
    let p = s.players[pid];
    if (!p) {
      if (s.phase !== 'lobby') return reject(4003, 'started', '이미 판이 시작된 방입니다. 판이 끝난 뒤 다시 들어오세요.');
      if (Object.keys(s.players).length >= CC_MAX[s.cc]) return reject(4002, 'full', `방이 가득 찼습니다 (최대 ${CC_MAX[s.cc]}명).`);
      p = s.players[pid] = { pid, name: '', ready: false, j: now, discAt: 0, gone: false, quit: false, ld: false, pg: null, pw: 0 };
    } else if (p.gone) return reject(4003, 'gone', '이번 판에서 빠졌습니다. 판이 끝난 뒤 다시 들어오세요.');
    p.name = sanitizeName(url.searchParams.get('name'));
    p.discAt = 0;
    for (const old of this.sockets(pid)) { old.serializeAttachment({ pid: null }); this.send(old, { t: 'err', code: 'replaced', msg: '다른 창에서 같은 성으로 들어와 이 연결을 닫았습니다.' }); try { old.close(4009, 'replaced'); } catch (e) { /* 무시 */ } }
    this.ctx.acceptWebSocket(server, [pid]); server.serializeAttachment({ pid });
    if (!s.host || !s.players[s.host]) s.host = pid;
    await this.save(true);
    this.send(server, { t: 'welcome', v: CC_PROTO, game: GAME_CC, now, pid, room: this.ccView(), pgs: this.ccPgs(), start: s.phase !== 'lobby' ? s.start : null, startAt: s.phase === 'playing' ? s.startAt : 0, last: s.last });
    if (s.phase === 'lobby') this.sendRoom(); else this.presence(pid);
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }
  async ccMsg(ws, a, raw) {
    if (typeof raw !== 'string') return;
    const s = this.s, p = s.players[a.pid]; if (!p) return;
    if (raw.length > CC_RAW_MAX) return this.warn(ws, p.pid, 'size', 'msg');
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const now = Date.now(), isHost = s.host === p.pid, playing = s.phase === 'playing';
    const lim = Object.hasOwn(CC_LIM, m.t) ? CC_LIM[m.t] : null;
    if (lim) { // ---- 판 안 중계 (저장 없음) ----
      if (!playing || p.gone) return this.warn(ws, p.pid, 'perm', m.t);
      if (raw.length > lim[1]) return this.warn(ws, p.pid, 'size', m.t);
      if (m.t === 'snap' && !isHost) return this.warn(ws, p.pid, 'perm', m.t);
      if (m.t === 'to') {
        const q = typeof m.pid === 'string' && s.players[m.pid];
        if (!q || q.pid === p.pid || q.gone) return this.warn(ws, p.pid, 'perm', m.t);
        if (!this.allow(p.pid, 'to', now, CC_LIM.to)) return this.warn(ws, p.pid, 'rate', m.t);
        const msg = JSON.stringify({ t: 'to', from: p.pid, d: m.d ?? null });
        for (const w of this.sockets(q.pid)) { try { w.send(msg); } catch (e) { /* 무시 */ } }
        return;
      }
      if (!this.allow(p.pid, m.t, now, lim)) return this.warn(ws, p.pid, 'rate', m.t);
      return this.broadcast({ t: m.t, from: p.pid, d: m.d ?? null }, p.pid);
    }
    if (raw.length > (m.t === 'pg' ? CC_LOBBY_RAW : m.t === 'end' ? COOP_END_RAW : 2048)) return this.warn(ws, p.pid, 'size', m.t);
    const lobby = s.phase === 'lobby';
    switch (m.t) {
      case 'name': if (lobby) { p.name = sanitizeName(m.name); await this.save(true); this.sendRoom(); } break;
      case 'pg': if (lobby && m.d && typeof m.d === 'object' && JSON.stringify(m.d).length <= CC_PG_MAX) {
        p.pg = m.d; p.pw = Math.max(0, Math.min(1e9, num(m.pw, 0))); await this.save(true);
        this.broadcast({ t: 'pg', pid: p.pid, d: p.pg, pw: p.pw }, p.pid); this.sendRoom(); } break;
      case 'ready': if (lobby) { p.ready = !!m.on && !!p.pg; await this.save(true); this.sendRoom(); } break;
      case 'boss': if (lobby && isHost && s.cc === 'raid') { s.boss = int(m.boss, 0, CC_BOSS_N - 1); await this.save(true); this.sendRoom(); } break;
      case 'start': {
        if (!lobby || !isHost) return;
        const ps = this.plist().filter(q => this.isConn(q.pid)), need = s.cc === 'duel' ? 2 : 2;
        if (ps.length < need && !this.dev) return this.send(ws, { t: 'err', code: 'need2', msg: s.cc === 'duel' ? '결투는 두 사람이 있어야 시작할 수 있습니다.' : '2명 이상 모여야 시작할 수 있습니다.' });
        if (s.cc === 'duel' && ps.length > 2) return this.send(ws, { t: 'err', code: 'full', msg: '결투는 두 사람만 할 수 있습니다.' });
        if (ps.some(q => !q.pg)) return this.send(ws, { t: 'err', code: 'nopg', msg: '성 정보를 아직 받지 못한 사람이 있습니다.' });
        if (ps.some(q => q.pid !== p.pid && !q.ready)) return this.send(ws, { t: 'err', code: 'notready', msg: '모두 준비해야 시작할 수 있습니다.' });
        for (const q of this.plist()) if (!this.isConn(q.pid)) delete s.players[q.pid];
        p.ready = true;
        s.seed = crypto.getRandomValues(new Uint32Array(1))[0]; s.match++; s.phase = 'load'; s.loadAt = now; s.startAt = 0;
        for (const q of this.plist()) { q.discAt = 0; q.gone = false; q.quit = false; q.ld = false; }
        s.start = { match: s.match, mode: s.cc, boss: s.boss, host: s.host, seed: s.seed, len: CC_LEN[s.cc], dev: this.dev, loadMs: CC_LOAD_MS,
          players: this.plist().map((q, i) => ({ pid: q.pid, name: q.name, seat: i, pg: q.pg, pw: q.pw || 0 })) };
        this.rl.clear();
        await this.save(true);
        this.broadcast({ t: 'start', now, ...s.start, room: this.ccView() });
        await this.schedule();
        break;
      }
      case 'ld': // 판을 다 불러옴(새로 고침 뒤 다시 접속) — 판 중에 다시 들어온 사람에게는 go 를 바로
        if (s.phase === 'load' && !p.gone) { p.ld = true; await this.save(true); this.presence(p.pid); if (this.plist().every(q => q.gone || q.ld)) await this.ccGo(); }
        else if (playing && !p.gone) { p.ld = true; this.send(ws, { t: 'go', now, startAt: s.startAt, late: true }); }
        break;
      case 'end': if (playing && isHost) await this.ccEnd('done', m); break;
      case 'leave': ws.serializeAttachment({ pid: null }); try { ws.close(1000, 'leave'); } catch (e) { /* 무시 */ } await this.ccDrop(p.pid, true); break;
    }
  }
  async ccGo() {
    const s = this.s, now = Date.now(); s.phase = 'playing'; s.startAt = now + CC_COUNT_MS; this.rl.clear();
    await this.save(true); this.broadcast({ t: 'go', now, startAt: s.startAt, room: this.ccView() }); await this.schedule();
  }
  // left: 직접 나감 / 아니면 연결 끊김(게스트 30초 유예, 방장은 판 끝)
  async ccDrop(pid, left) {
    const s = this.s, p = s && s.players[pid]; if (!p) return;
    const now = Date.now();
    if (s.phase === 'lobby') {
      if (!left) { p.discAt = now; await this.save(true); this.sendRoom(); await this.schedule(); return; }
      delete s.players[pid];
      if (s.host === pid || !s.players[s.host]) s.host = this.pickHost(pid);
      if (!Object.keys(s.players).length) { await this.cleanup(); return; }
      await this.save(true); this.sendRoom(); await this.schedule(); return;
    }
    if (pid === s.host) {
      if (left || s.phase === 'playing') { p.quit = !!left; return this.ccEnd('host_left'); }
      p.discAt = now; await this.save(true); this.presence(pid); await this.schedule(); return; // 불러오는 중(새로 고침)
    }
    p.discAt = now; if (left) { p.gone = true; p.quit = true; }
    await this.save(true); this.presence(pid);
    if (p.gone && s.phase === 'playing' && s.cc === 'duel') return this.ccEnd('gone');
    if (p.gone && s.phase === 'load' && this.plist().every(q => q.gone || q.ld)) return this.ccGo();
    await this.schedule();
  }
  async ccSchedule() {
    const s = this.s, now = Date.now();
    let t = s.phase === 'load' ? s.loadAt + CC_LOAD_MS + 50 : s.startAt + CC_DEADLINE[s.cc] * 1000;
    for (const p of this.plist()) if (p.pid !== s.host && !p.gone && p.discAt > 0 && !this.isConn(p.pid)) t = Math.min(t, p.discAt + CC_GUEST_GRACE_MS + 50);
    await this.ctx.storage.setAlarm(Math.max(t, now + 50));
  }
  async ccAlarm() {
    const s = this.s, now = Date.now();
    const gone = [];
    for (const p of this.plist()) if (p.pid !== s.host && !p.gone && p.discAt > 0 && !this.isConn(p.pid) && now - p.discAt >= CC_GUEST_GRACE_MS) { p.gone = true; gone.push(p.pid); }
    if (s.phase === 'load' && now >= s.loadAt + CC_LOAD_MS) {
      const h = s.players[s.host];
      if (!h || !h.ld || !this.isConn(h.pid)) return this.ccEnd('host_left');
      for (const p of this.plist()) if (!p.gone && !p.ld) { p.gone = true; gone.push(p.pid); }
    }
    if (gone.length) { await this.save(true); for (const pid of gone) this.presence(pid); }
    if (s.phase === 'load') {
      const live = this.plist().filter(q => !q.gone);
      if (now >= s.loadAt + CC_LOAD_MS && live.length < 2 && !this.dev) return this.ccEnd('void');
      if (this.plist().every(q => q.gone || q.ld)) return this.ccGo();
      return this.schedule();
    }
    if (s.phase !== 'playing') return this.schedule();
    if (s.cc === 'duel' && gone.length) return this.ccEnd('gone');
    if (now >= s.startAt + CC_DEADLINE[s.cc] * 1000) return this.ccEnd('timeout');
    await this.schedule();
  }
  // reason: done(방장 end) · host_left · gone(결투 상대 빠짐) · timeout · void
  // 레이드 m = { clear, time, stats } · 결투 m = { winner: pid|null, why, stats }
  async ccEnd(reason, m = {}) {
    const s = this.s, now = Date.now(), st = s.start || { players: [] };
    const players = st.players.map(q => ({ pid: q.pid, name: (s.players[q.pid] || q).name, gone: !!(s.players[q.pid] || {}).gone }));
    let clear = false, time = 0, valid = reason === 'done', why = '', winner = null, recorded = false, rank = 0, best = [];
    const season = seasonOf();
    let stats = m.stats ?? null; if (stats !== null && JSON.stringify(stats).length > 4096) stats = null;
    if (s.cc === 'raid') {
      clear = reason === 'done' && !!m.clear; time = Math.round(num(m.time, -1) * 10) / 10;
      if (reason === 'done') {
        if (!(time >= 0 && time <= CC_TMAX)) why = 'time';
        else if (clear && time < CC_TMIN) why = 'too_fast';
        else if (!this.dev && time > (now - s.startAt) / 1000 + 15) why = 'wall';
        if (why) valid = false;
      }
      if (clear && valid && (players.length >= 2 || this.dev)) {
        try {
          const r = await this.env.LEAGUE.get(this.env.LEAGUE.idFromName('season')).fetch('https://league/coop_record', { method: 'POST',
            body: JSON.stringify({ season: 'cc:' + season, arena: s.boss, time, n: players.length, names: players.map(q => q.name), pids: players.map(q => q.pid) }) });
          const j = await r.json(); recorded = !!j.ok; rank = j.rank || 0; best = j.best || [];
        } catch (e) { /* 기록 실패해도 결과는 보냄 */ }
      }
      if (!clear) time = reason === 'done' ? Math.max(0, time) : 0;
    } else {
      const other = players.find(q => q.pid !== s.host);
      if (reason === 'done') winner = players.some(q => q.pid === m.winner) ? m.winner : null;
      else if (reason === 'host_left') winner = other && !other.gone ? other.pid : null; // 결투는 남은 쪽 승리
      else if (reason === 'gone') winner = s.host;
      why = reason === 'done' ? String(m.why || '').slice(0, 24) : '';
    }
    // win: 방장이 알린 승패(화면용) · clear: 기록 검사를 통과한 클리어(기록용)
    const end = { t: 'end', now, game: GAME_CC, mode: s.cc, code: s.code, match: s.match, reason, boss: s.boss, win: s.cc === 'raid' ? clear : null, clear: clear && valid, time, winner, players, stats, valid, why, season, recorded, rank, best };
    s.last = end;
    this.broadcast(end);
    // 다시 하기 위해 대기실로: 나간·gone 대원 제거, 끊긴 대원은 대기실 유예 · 저장본(pg)은 그대로 두고 준비만 풂
    s.phase = 'lobby'; s.seed = 0; s.startAt = 0; s.loadAt = 0; s.start = null; this.rl.clear();
    for (const p of this.plist()) { p.ready = false; p.ld = false; if (p.quit || p.gone) delete s.players[p.pid]; else p.discAt = this.isConn(p.pid) ? 0 : now; }
    if (!Object.keys(s.players).length) { await this.cleanup(); return; }
    if (!s.players[s.host] || !this.isConn(s.host)) s.host = this.pickHost() || s.host;
    await this.save(true); this.sendRoom(); await this.schedule();
  }
}

// ---------------- League: 시즌 기록 (단일 인스턴스 "season") ----------------
export class League extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stats (
      season TEXT NOT NULL, pid TEXT NOT NULL, name TEXT NOT NULL,
      matches INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, best INTEGER NOT NULL DEFAULT 0,
      rank_sum INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (season, pid))`);
    // 협동전 팀 클리어 기록 (v3.4) — 같은 SQLite 에 표만 추가 (마이그레이션 불필요)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS coop_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, season TEXT NOT NULL, arena INTEGER NOT NULL, time REAL NOT NULL,
      n INTEGER NOT NULL, team TEXT NOT NULL, names TEXT NOT NULL, pids TEXT NOT NULL, at INTEGER NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS coop_runs_sa ON coop_runs (season, arena, time)');
  }
  // 경기장별 최단 클리어 (같은 팀 = 같은 대원 구성은 최고 기록 1개만)
  coopBest(season, arena, limit) {
    return this.sql.exec(`SELECT team, MIN(time) AS time, n, names, pids, at FROM coop_runs WHERE season = ? AND arena = ? GROUP BY team ORDER BY time ASC, at ASC LIMIT ?`, season, arena, limit).toArray()
      .map((r, i) => ({ rank: i + 1, time: r.time, n: r.n, names: JSON.parse(r.names), pids: JSON.parse(r.pids), at: r.at }));
  }
  row(r) {
    const m = r.matches || 0;
    return { pid: r.pid, name: r.name, matches: m, wins: r.wins, winRate: m ? Math.round(r.wins / m * 1000) / 10 : 0, best: r.best, avgRank: m ? Math.round(r.rank_sum / m * 100) / 100 : 0, placed: m >= 10 };
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/record' && req.method === 'POST') {
      const b = await req.json(); const season = SEASON_RE.test(b.season) ? b.season : seasonOf(), now = Date.now(), stats = {};
      for (const r of (b.results || []).slice(0, MAX_PLAYERS)) {
        if (!validPid(r.pid)) continue;
        const rank = int(r.rank, 1, MAX_PLAYERS), score = int(r.score, 0, 1e9);
        this.sql.exec(`INSERT INTO stats (season, pid, name, matches, wins, best, rank_sum, updated) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
          ON CONFLICT(season, pid) DO UPDATE SET name = excluded.name, matches = matches + 1, wins = wins + excluded.wins,
          best = MAX(best, excluded.best), rank_sum = rank_sum + excluded.rank_sum, updated = excluded.updated`,
          season, r.pid, sanitizeName(r.name), rank === 1 ? 1 : 0, score, rank, now);
        const row = this.sql.exec('SELECT * FROM stats WHERE season = ? AND pid = ?', season, r.pid).toArray()[0];
        if (row) stats[r.pid] = this.row(row);
      }
      return json({ ok: true, season, stats });
    }
    if (url.pathname === '/coop_record' && req.method === 'POST') {
      const b = await req.json(); const season = SEASON_RE.test(b.season) ? b.season : seasonOf();
      const arena = int(b.arena, 0, arenaNOf(season) - 1), time = Math.round(num(b.time) * 10) / 10;
      const pids = (b.pids || []).filter(validPid).slice(0, COOP_MAX), names = (b.names || []).slice(0, COOP_MAX).map(sanitizeName);
      if (!pids.length || !(time > 0)) return json({ ok: false, error: 'bad_run' });
      const team = [...pids].sort().join(',');
      this.sql.exec('INSERT INTO coop_runs (season, arena, time, n, team, names, pids, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', season, arena, time, pids.length, team, JSON.stringify(names), JSON.stringify(pids), Date.now());
      const better = this.sql.exec('SELECT COUNT(*) AS c FROM (SELECT MIN(time) AS t FROM coop_runs WHERE season = ? AND arena = ? AND team <> ? GROUP BY team) WHERE t < ?', season, arena, team, time).toArray()[0];
      const mine = this.sql.exec('SELECT MIN(time) AS t FROM coop_runs WHERE season = ? AND arena = ? AND team = ?', season, arena, team).toArray()[0];
      return json({ ok: true, season, arena, rank: (better ? better.c : 0) + 1, teamBest: mine ? mine.t : time, pb: !!mine && mine.t === time, best: this.coopBest(season, arena, 10) });
    }
    if (url.pathname === '/coop_best') {
      const season = SEASON_RE.test(url.searchParams.get('s') || '') ? url.searchParams.get('s') : seasonOf();
      const arena = int(+url.searchParams.get('arena'), 0, arenaNOf(season) - 1, 0);
      const total = this.sql.exec('SELECT COUNT(DISTINCT team) AS c FROM coop_runs WHERE season = ? AND arena = ?', season, arena).toArray()[0];
      return json({ ok: true, season, arena, best: this.coopBest(season, arena, 50), total: total ? total.c : 0 });
    }
    if (url.pathname === '/season') {
      const season = url.searchParams.get('s') || seasonOf(), pid = url.searchParams.get('pid') || '';
      const rows = this.sql.exec('SELECT * FROM stats WHERE season = ? ORDER BY updated DESC LIMIT 500', season).toArray().map(r => this.row(r));
      // 순위: 10경기 이상만 — 승리 수 → 승률 → 평균 순위 → 최고 점수
      const ranked = rows.filter(r => r.placed).sort((a, b) => b.wins - a.wins || b.winRate - a.winRate || a.avgRank - b.avgRank || b.best - a.best);
      ranked.forEach((r, i) => { r.rank = i + 1; });
      const placing = rows.filter(r => !r.placed).sort((a, b) => b.matches - a.matches || b.wins - a.wins);
      let me = rows.find(r => r.pid === pid) || null;
      if (!me && validPid(pid)) { const row = this.sql.exec('SELECT * FROM stats WHERE season = ? AND pid = ?', season, pid).toArray()[0]; if (row) me = this.row(row); }
      return json({ ok: true, season, minMatches: 10, ranked: ranked.slice(0, 100), placing: placing.slice(0, 100), me, total: rows.length });
    }
    return json({ error: 'not_found' }, 404);
  }
}
