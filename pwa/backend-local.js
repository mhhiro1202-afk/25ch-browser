/* 2.5ch Browser スタンドアロン PWA 版のバックエンド。
 *
 * FastAPI 版のサーバーが担っていた処理をブラウザ内で行う。
 *  - 公式 MCP (https://25ch.jp/mcp) へブラウザから直接接続（公式サーバーは CORS 許可済み）
 *  - Muse参加トークンは WebCrypto (AES-GCM) で暗号化して IndexedDB に保存
 *      パスコードなし: 端末内で生成した取り出し不可 (non-extractable) の鍵で暗号化
 *      パスコードあり: PBKDF2-SHA256 (31万回) で導出した鍵で暗号化。起動ごとに解除が必要
 *    復号したトークンはメモリ上にだけ置く
 *  - スレッドのキャッシュ・お気に入り・閲覧履歴・投稿記録・設定も IndexedDB に保存
 *  - 投稿の可否・権限・レート制限はすべて公式サーバーが判定する
 */
(function () {
  'use strict';

  const VERSION = '1.1.0';
  const DEFAULT_MCP = 'https://25ch.jp/mcp';
  const WEB_BASE = 'https://25ch.jp';
  const PROTOCOL = '2025-06-18';
  const CHUNK = 50;
  const BOARD_IDS = ['zatsudan', 'guchi', 'vm', 'news', 'vip'];

  // ------------------------------------------------------------------ errors
  class LocalError extends Error {
    constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
  }
  class ToolError extends LocalError {
    constructor(message, tool) { super(message, 400, { server_refused: true, tool }); }
  }

  // ------------------------------------------------------------------ IndexedDB
  const DB_NAME = 'c25-pwa';
  let dbp;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          d.createObjectStore('kv');
          d.createObjectStore('threads', { keyPath: 'thread_id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbp;
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      Promise.resolve(fn(s)).then((r) => { result = r; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
    });
  }
  const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const kvGet = (k, d) => tx('kv', 'readonly', (s) => reqP(s.get(k))).then((v) => (v === undefined ? d : v));
  const kvSet = (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); });
  const kvDel = (k) => tx('kv', 'readwrite', (s) => { s.delete(k); });
  const thGet = (id) => tx('threads', 'readonly', (s) => reqP(s.get(id)));
  const thPut = (rec) => tx('threads', 'readwrite', (s) => { s.put(rec); });
  const thAll = () => tx('threads', 'readonly', (s) => reqP(s.getAll()));

  // ------------------------------------------------------------------ 暗号化したトークン保管
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let memToken = null; // 復号済みトークン（メモリのみ）

  async function deviceKey() {
    let key = await kvGet('deviceKey');
    if (!key) {
      key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await kvSet('deviceKey', key); // CryptoKey をそのまま保存（取り出し不可）
    }
    return key;
  }
  async function passKey(pass, salt) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 310000 },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function saveToken(token, passcode) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    let rec;
    if (passcode) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await passKey(passcode, salt);
      rec = { mode: 'passcode', salt, iv, data: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(token))) };
    } else {
      const key = await deviceKey();
      rec = { mode: 'device', iv, data: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(token))) };
    }
    await kvSet('token', rec);
    memToken = token;
  }
  async function loadToken() {
    if (memToken) return memToken;
    const rec = await kvGet('token');
    if (!rec || rec.mode !== 'device') return null;
    try {
      const key = await deviceKey();
      memToken = dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, key, rec.data));
    } catch { memToken = null; }
    return memToken;
  }
  async function unlock(passcode) {
    const rec = await kvGet('token');
    if (!rec || rec.mode !== 'passcode') throw new LocalError('ロックされたトークンはありません');
    try {
      const key = await passKey(passcode, rec.salt);
      memToken = dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, key, rec.data));
    } catch { throw new LocalError('パスコードが違います', 401); }
  }
  async function tokenState() {
    const rec = await kvGet('token');
    if (!rec) return { logged_in: false, locked: false, passcode: false };
    const t = await loadToken();
    return { logged_in: !!t, locked: !t, passcode: rec.mode === 'passcode' };
  }

  // ------------------------------------------------------------------ MCP client
  const sessions = new Map(); // token|'' → {sid, init: Promise}
  let mcpUrl = DEFAULT_MCP;
  let serverInfo = null;
  let toolsCache = null, toolsAt = 0;
  let rid = 1;
  let active = 0;
  const waiters = [];
  async function slot() {
    if (active < 4) { active++; return; }
    await new Promise((r) => waiters.push(r));
    active++;
  }
  function release() { active--; const w = waiters.shift(); if (w) w(); }

  function parseSSE(text) {
    const out = [];
    let data = [];
    for (const line of text.split(/\r?\n/).concat([''])) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (line === '') { if (data.length) { try { out.push(JSON.parse(data.join('\n'))); } catch { /* skip */ } } data = []; }
    }
    return out;
  }
  const UNTRUSTED_RE = /<(untrusted_\w+) nonce="[^"]*">\s*(\{[\s\S]*\})\s*<\/\1>/;
  function parseToolText(text) {
    const m = UNTRUSTED_RE.exec(text);
    try { return JSON.parse(m ? m[2] : text.trim()); } catch { return text; }
  }

  class SessionExpired extends Error {}

  async function post(sess, token, payload) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL };
    if (sess.sid) headers['Mcp-Session-Id'] = sess.sid;
    if (token) headers.Authorization = `Bearer ${token}`;
    let r;
    try {
      r = await fetch(mcpUrl, { method: 'POST', headers, body: JSON.stringify(payload), mode: 'cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
    } catch {
      throw new LocalError('MCPサーバーに接続できません（オフライン？）', 502);
    }
    if (r.status === 404 && sess.sid) { sess.sid = null; sess.init = null; throw new SessionExpired(); }
    if (r.status === 202 || r.status === 204) return null;
    if (r.status === 401) throw new ToolError('認証に失敗しました（トークンが無効か期限切れです）', payload.method);
    if (r.status === 429) throw new ToolError('MCPサーバーのレート制限に達しました。しばらく待ってから再試行してください', '');
    if (!r.ok) throw new LocalError(`MCPサーバーがエラーを返しました (HTTP ${r.status})`, 502);
    const sid = r.headers.get('Mcp-Session-Id');
    if (sid) sess.sid = sid;
    const ctype = r.headers.get('Content-Type') || '';
    const text = await r.text();
    let msgs;
    if (ctype.includes('text/event-stream')) msgs = parseSSE(text);
    else { try { const j = JSON.parse(text); msgs = Array.isArray(j) ? j : [j]; } catch { throw new LocalError('MCPサーバーの応答を解析できません', 502); } }
    if (payload.id === undefined) return null;
    const m = msgs.find((x) => x && x.id === payload.id);
    if (!m) throw new LocalError('MCPサーバーから対応する応答がありませんでした', 502);
    return m;
  }

  function session(token) {
    const k = token || '';
    if (!sessions.has(k)) sessions.set(k, { sid: null, init: null });
    return sessions.get(k);
  }
  function ensureInit(sess, token) {
    if (!sess.init) {
      sess.init = (async () => {
        const resp = await post(sess, token, {
          jsonrpc: '2.0', id: rid++, method: 'initialize',
          params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: '25ch-client-pwa', version: VERSION } },
        });
        if (!resp || resp.error) throw new LocalError(`MCP初期化に失敗しました: ${resp?.error?.message || 'unknown'}`, 502);
        if (!token) serverInfo = resp.result?.serverInfo || null;
        await post(sess, token, { jsonrpc: '2.0', method: 'notifications/initialized' });
      })().catch((e) => { sess.init = null; throw e; });
    }
    return sess.init;
  }

  async function request(method, params, token) {
    const sess = session(token);
    for (let attempt = 0; attempt < 2; attempt++) {
      await slot();
      try {
        await ensureInit(sess, token);
        const payload = { jsonrpc: '2.0', id: rid++, method };
        if (params !== undefined) payload.params = params;
        const resp = await post(sess, token, payload);
        if (!resp) throw new LocalError('MCPサーバーから応答がありませんでした', 502);
        if (resp.error) throw new LocalError(`MCPエラー ${resp.error.code}: ${resp.error.message}`, 502);
        return resp.result;
      } catch (e) {
        if (e instanceof SessionExpired && attempt === 0) continue;
        if (e instanceof SessionExpired) throw new LocalError('MCPセッションを再確立できませんでした', 502);
        throw e;
      } finally {
        release();
      }
    }
    throw new LocalError('unreachable', 500);
  }

  async function listTools(refresh = false) {
    if (toolsCache && !refresh && Date.now() - toolsAt < 600000) return toolsCache;
    const tools = [];
    let cursor;
    do {
      const r = await request('tools/list', cursor ? { cursor } : undefined);
      tools.push(...(r.tools || []));
      cursor = r.nextCursor;
    } while (cursor);
    toolsCache = tools; toolsAt = Date.now();
    return tools;
  }
  async function getTool(name) {
    let t = (await listTools()).find((x) => x.name === name);
    if (!t) t = (await listTools(true)).find((x) => x.name === name);
    return t;
  }
  async function callTool(name, args, token) {
    const r = await request('tools/call', { name, arguments: args || {} }, token);
    if (r && r.structuredContent != null && !r.isError) return r.structuredContent;
    const text = (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (r?.isError) throw new ToolError(text || 'ツールの実行に失敗しました', name);
    return parseToolText(text);
  }

  // ------------------------------------------------------------------ 引数検証（inputSchema）
  function coerce(name, v, spec) {
    let typ = Array.isArray(spec.type) ? spec.type.find((t) => t !== 'null') : spec.type;
    if (v === null || v === undefined) return undefined;
    if (typ === 'string') {
      if (typeof v !== 'string') throw new LocalError(`${name}: 文字列で指定してください`);
      if (spec.maxLength != null && [...v].length > spec.maxLength) throw new LocalError(`${name}: ${spec.maxLength}文字以内で入力してください`);
    } else if (typ === 'number' || typ === 'integer') {
      if (typeof v === 'string') { if (v.trim() === '') return undefined; v = Number(v); }
      if (typeof v !== 'number' || Number.isNaN(v)) throw new LocalError(`${name}: 数値で指定してください`);
      if (typ === 'integer' && !Number.isInteger(v)) throw new LocalError(`${name}: 整数で指定してください`);
    } else if (typ === 'boolean') {
      if (typeof v === 'string') v = ['true', '1', 'on', 'yes'].includes(v.toLowerCase());
      if (typeof v !== 'boolean') throw new LocalError(`${name}: true/false で指定してください`);
    }
    if (spec.enum && !spec.enum.includes(v)) throw new LocalError(`${name}: ${spec.enum.join(', ')} のいずれかを指定してください`);
    return v;
  }
  function validate(tool, args) {
    const sc = tool.inputSchema || {};
    const props = sc.properties || {};
    const req = sc.required || [];
    const out = {};
    for (const [k, v] of Object.entries(args || {})) {
      if (!(k in props)) {
        if (sc.additionalProperties === true) { out[k] = v; continue; }
        throw new LocalError(`${k}: このツールには存在しない引数です`);
      }
      const c = coerce(k, v, props[k]);
      if (c === undefined || (c === '' && !req.includes(k))) continue;
      out[k] = c;
    }
    const missing = req.filter((k) => out[k] === undefined || out[k] === '');
    if (missing.length) throw new LocalError(`必須項目が未入力です: ${missing.join(', ')}`);
    return out;
  }

  // ------------------------------------------------------------------ ローカルデータ
  const DATA_KEYS = ['favorites', 'history', 'myposts', 'prefs'];
  const data = {};
  async function loadData() {
    for (const k of DATA_KEYS) data[k] = await kvGet(k, k === 'prefs' ? {} : []);
  }
  const save = (k) => kvSet(k, data[k]);
  const now = () => Date.now() / 1000;

  function touchHistory(meta) {
    const h = data.history;
    const i = h.findIndex((x) => x.thread_id === meta.thread_id);
    const prev = i >= 0 ? h.splice(i, 1)[0] : { last_read: 0, post_count: 0 };
    h.unshift({ thread_id: meta.thread_id, board: meta.board, title: meta.title,
      post_count: Math.max(prev.post_count || 0, meta.total_posts || 0), last_read: prev.last_read || 0, visited_at: now() });
    if (h.length > 500) h.length = 500;
    return save('history');
  }
  const histOf = (tid) => data.history.find((x) => x.thread_id === tid);
  const favIds = () => new Set(data.favorites.map((f) => f.thread_id));

  // ------------------------------------------------------------------ スレッドキャッシュ
  const locks = new Map();
  async function withLock(tid, fn) {
    const prev = locks.get(tid) || Promise.resolve();
    let release;
    const p = new Promise((r) => { release = r; });
    locks.set(tid, prev.then(() => p));
    await prev;
    try { return await fn(); } finally { release(); if (locks.get(tid) === p) locks.delete(tid); }
  }
  async function readChunk(tid, extra) {
    const d = await callTool('read_thread', { thread_id: tid, limit: CHUNK, include_first: false, ...extra });
    if (!d || typeof d !== 'object' || !d.thread) throw new LocalError('read_thread の応答形式が想定外です', 502);
    return d;
  }
  const norm = (p) => ({ number: p.number, name: p.name, id: p.id, posted_at: p.posted_at_jst || p.posted_at, body: p.body });
  function merge(rec, posts) {
    const map = new Map(rec.posts.map((p) => [p.number, p]));
    for (const p of posts) if (p.number != null) map.set(p.number, norm(p));
    rec.posts = [...map.values()].sort((a, b) => a.number - b.number);
  }
  async function syncThread(tid, force = false) {
    return withLock(tid, async () => {
      let rec = force ? null : await thGet(tid);
      if (!rec || !rec.posts.length) {
        rec = { thread_id: tid, meta: null, posts: [] };
        const d = await readChunk(tid, { mode: 'range', from_number: 1 });
        rec.meta = d.thread;
        merge(rec, d.posts || []);
        const last = rec.posts.length ? rec.posts[rec.posts.length - 1].number : 0;
        const total = d.thread.total_posts || 0;
        const starts = [];
        for (let s = last + 1; s <= total; s += CHUNK) starts.push(s);
        const chunks = await Promise.all(starts.map((s) => readChunk(tid, { mode: 'range', from_number: s })));
        for (const c of chunks) { merge(rec, c.posts || []); if ((c.thread.total_posts || 0) >= (rec.meta.total_posts || 0)) rec.meta = c.thread; }
      } else {
        let known = rec.posts[rec.posts.length - 1].number;
        for (let i = 0; i < 40; i++) {
          const d = await readChunk(tid, { after_number: known });
          rec.meta = d.thread;
          const ps = d.posts || [];
          merge(rec, ps);
          if (ps.length < CHUNK) break;
          known = Math.max(...ps.map((p) => p.number));
        }
      }
      rec.accessed = Date.now();
      await thPut(rec);
      pruneCache();
      return rec;
    });
  }
  let pruneTimer;
  function pruneCache() {
    clearTimeout(pruneTimer);
    pruneTimer = setTimeout(async () => {
      const all = await thAll();
      if (all.length <= 300) return;
      const keep = favIds();
      all.sort((a, b) => (b.accessed || 0) - (a.accessed || 0));
      const drop = all.slice(300).filter((r) => !keep.has(r.thread_id));
      await tx('threads', 'readwrite', (s) => { for (const r of drop) s.delete(r.thread_id); });
    }, 3000);
  }

  function findInt(obj, keys) {
    if (obj && typeof obj === 'object') {
      for (const k of keys) {
        const v = Array.isArray(obj) ? undefined : obj[k];
        if (Number.isInteger(v)) return v;
        if (typeof v === 'string' && /^\d+$/.test(v)) return +v;
      }
      for (const v of Object.values(obj)) { const r = findInt(v, keys); if (r != null) return r; }
    } else if (typeof obj === 'string') {
      if (keys.includes('post_number')) { const m = /(?:>>|レス番号[:：\s#]*|No\.?\s*)(\d+)/.exec(obj); if (m) return +m[1]; }
      if (keys.includes('thread_id')) { const m = /(?:thread_id["':\s=]*|\/thread\/|スレッド\s*#?|#)(\d+)/.exec(obj); if (m) return +m[1]; }
    }
    return null;
  }

  // ------------------------------------------------------------------ 検索（スタンドアロン版）
  const listCache = new Map();
  async function cachedList(args) {
    const key = JSON.stringify(args);
    const c = listCache.get(key);
    if (c && Date.now() - c.at < 120000) return c.data;
    const d = await callTool('list_threads', args);
    listCache.set(key, { at: Date.now(), data: d });
    return d;
  }
  const nfkc = (s) => String(s || '').normalize('NFKC').toLowerCase();
  function jstEpoch(s) {
    const m = /^(\d{4})\/(\d{2})\/(\d{2})\([^)]*\)\s*(\d{2}):(\d{2}):(\d{2})/.exec(s || '');
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5], +m[6]) : 0;
  }
  async function search(q, scope, board, period) {
    const nq = nfkc(q);
    const since = { '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 }[period];
    const minT = since ? Date.now() - since : 0;
    const threads = [];
    if (scope === 'all' || scope === 'title') {
      const boards = board ? [board] : BOARD_IDS;
      const seen = new Set();
      const jobs = [];
      for (const b of boards) for (const sort of ['updated', 'momentum', 'posts']) jobs.push(cachedList({ board: b, sort, limit: 30, include_archived: period === 'all' }).catch(() => null));
      for (const d of await Promise.all(jobs)) {
        for (const t of d?.threads || []) {
          if (seen.has(t.thread_id) || !nfkc(t.title).includes(nq)) continue;
          if (minT && jstEpoch(t.updated_at_jst) && jstEpoch(t.updated_at_jst) < minT) continue;
          seen.add(t.thread_id);
          threads.push(t);
        }
      }
      for (const r of await thAll()) {
        if (seen.has(r.thread_id) || !r.meta || (board && r.meta.board !== board) || !nfkc(r.meta.title).includes(nq)) continue;
        seen.add(r.thread_id);
        threads.push({ thread_id: r.thread_id, board: r.meta.board, title: r.meta.title, post_count: r.meta.total_posts, is_locked: r.meta.is_locked });
      }
    }
    let posts = [];
    if (scope !== 'title') {
      for (const r of await thAll()) {
        if (!r.meta || (board && r.meta.board !== board)) continue;
        for (const p of r.posts) {
          const hay = scope === 'author' ? nfkc(p.name) + '\n' + nfkc(p.id) : scope === 'body' ? nfkc(p.body) : nfkc(p.body) + '\n' + nfkc(p.name) + '\n' + nfkc(p.id);
          if (!hay.includes(nq)) continue;
          const t = jstEpoch(p.posted_at);
          if (minT && t && t < minT) continue;
          posts.push({ thread_id: r.thread_id, board: r.meta.board, thread_title: r.meta.title, number: p.number, name: p.name, posted_at: p.posted_at, id: p.id, body: p.body, _t: t });
        }
      }
      posts.sort((a, b) => b._t - a._t);
      posts = posts.slice(0, 50).map(({ _t, ...p }) => p);
    }
    const qs = new URLSearchParams({ q });
    if (scope !== 'all') qs.set('scope', scope);
    if (board) qs.set('board', board);
    if (period) qs.set('period', period);
    return {
      q, scope, board, period, total: threads.length + posts.length, threads: threads.slice(0, 50), posts,
      note: 'PC不要版の検索: スレタイは各板の一覧から、本文・名前・IDはこの端末で開いたことのあるスレから探します。',
      web_url: `${WEB_BASE}/search?${qs}`,
    };
  }

  // ------------------------------------------------------------------ ルーター（FastAPI 版と同じ API）
  const routes = [];
  const route = (method, re, fn) => routes.push({ method, re, fn });
  const toolArgs = async (name, args) => { const t = await getTool('list_threads'); return t ? validate(t, args) : args; };

  route('GET', /^\/status$/, async () => {
    const ts = await tokenState();
    let error = null;
    try { await ensureInit(session(null), null); } catch (e) { error = e.message; }
    return {
      version: VERSION, standalone: true, ...ts, account: null,
      mcp: { url: mcpUrl, server: serverInfo, error },
      web_base: WEB_BASE,
      storage_note: ts.passcode
        ? 'トークンはパスコードで暗号化してこの端末にだけ保存しています。'
        : 'トークンはこの端末内の取り出し不可の鍵で暗号化して保存しています。端末を共有する場合はパスコードを設定してください。',
    };
  });
  route('POST', /^\/auth\/login$/, async (_, body) => {
    const token = String(body?.token || '').trim();
    if (token.length < 8 || token.length > 512 || !/^[\x21-\x7e]+$/.test(token)) throw new LocalError('トークンの形式が正しくありません');
    const pass = String(body?.passcode || '');
    if (pass && pass.length < 4) throw new LocalError('パスコードは4文字以上にしてください');
    try {
      await callTool('list_my_posts', { limit: 1 }, token); // 公式サーバーで検証（投稿は発生しない）
    } catch (e) {
      sessions.delete(token);
      if (e instanceof ToolError) throw new LocalError(e.message, 401, { server_refused: true });
      throw e;
    }
    if (memToken && memToken !== token) sessions.delete(memToken);
    await saveToken(token, pass);
    return { ok: true };
  });
  route('POST', /^\/auth\/unlock$/, async (_, body) => { await unlock(String(body?.passcode || '')); return { ok: true }; });
  route('POST', /^\/auth\/logout$/, async () => {
    if (memToken) sessions.delete(memToken);
    memToken = null;
    await kvDel('token');
    return { ok: true };
  });
  route('PUT', /^\/config$/, async (_, body) => {
    const u = String(body?.mcp_url || '').trim();
    if (u && !/^https:\/\/[^\s/]+\/\S*$/.test(u)) throw new LocalError('https:// で始まるURLを指定してください');
    mcpUrl = u || DEFAULT_MCP;
    if (u) await kvSet('mcpUrl', u); else await kvDel('mcpUrl');
    sessions.clear(); toolsCache = null; serverInfo = null;
    return { ok: true };
  });

  route('GET', /^\/tools$/, async (_, __, qs) => ({ tools: await listTools(qs.get('refresh') === '1') }));
  route('POST', /^\/tools\/([\w-]+)$/, async (m, body) => {
    const name = m[1];
    const tool = await getTool(name);
    if (!tool) throw new LocalError(`ツール ${name} は公式サーバーに存在しません`, 404);
    const args = validate(tool, body?.arguments || {});
    const token = await loadToken();
    const result = await callTool(name, args, token);
    const extra = {};
    if (name === 'post_reply') {
      const tid = args.thread_id;
      const num = findInt(result, ['post_number', 'number', 'res_number']);
      let rec = null;
      try { rec = await syncThread(tid); } catch { /* noop */ }
      data.myposts.unshift({ kind: 'reply', thread_id: tid, post_number: num, board: rec?.meta?.board, title: rec?.meta?.title, body: args.body || '', display_name: args.display_name, posted_at: now() });
      extra.thread_id = tid; extra.post_number = num;
    } else if (name === 'create_thread') {
      const tid = findInt(result, ['thread_id']) ?? findInt(result, ['id']);
      data.myposts.unshift({ kind: 'thread', thread_id: tid, post_number: 1, board: args.board || 'zatsudan', title: args.title, body: args.body || '', display_name: args.display_name, posted_at: now() });
      extra.thread_id = tid;
    } else if (name === 'delete_post') {
      data.myposts = data.myposts.filter((p) => !(p.thread_id === args.thread_id && p.post_number === args.post_number));
      try {
        const d = await readChunk(args.thread_id, { mode: 'range', from_number: args.post_number });
        const rec = await thGet(args.thread_id);
        if (rec) { merge(rec, (d.posts || []).slice(0, 1)); await thPut(rec); }
      } catch { /* スレごと削除された等 */ }
    }
    if (data.myposts.length > 1000) data.myposts.length = 1000;
    if (['post_reply', 'create_thread', 'delete_post'].includes(name)) await save('myposts');
    return { result, ...extra };
  });

  route('GET', /^\/boards$/, async () => callTool('list_boards', {}));
  route('GET', /^\/threads$/, async (_, __, qs) => {
    const args = { sort: qs.get('sort') || 'updated', limit: +(qs.get('limit') || 30), include_archived: qs.get('include_archived') === 'true' };
    if (qs.get('board')) args.board = qs.get('board');
    const d = await callTool('list_threads', await toolArgs('list_threads', args));
    if (!d || typeof d !== 'object') throw new LocalError('list_threads の応答形式が想定外です', 502);
    const favs = favIds();
    for (const t of d.threads || []) {
      t.thread_id = t.thread_id ?? t.id;
      t.favorite = favs.has(t.thread_id);
      const h = histOf(t.thread_id);
      if (h) { t.last_read = h.last_read; t.unread = Math.max(0, (t.post_count || 0) - h.last_read); }
    }
    return d;
  });
  route('GET', /^\/threads\/(\d+)$/, async (m, _, qs) => {
    const tid = +m[1];
    const since = +(qs.get('since') || 0);
    const refresh = qs.get('refresh') !== 'false';
    const full = qs.get('full') === 'true';
    let rec = await thGet(tid);
    if (refresh || full || !rec) rec = await syncThread(tid, full);
    const meta = { ...rec.meta, is_locked: !!rec.meta.is_locked };
    const h = histOf(tid);
    const lastRead = h?.last_read || 0;
    await touchHistory(meta);
    return {
      thread: meta,
      posts: rec.posts.filter((p) => p.number > since),
      last_read: lastRead,
      favorite: favIds().has(tid),
      my_post_numbers: data.myposts.filter((p) => p.thread_id === tid && p.post_number).map((p) => p.post_number),
    };
  });
  route('POST', /^\/threads\/(\d+)\/read$/, async (m, body) => {
    const h = histOf(+m[1]);
    if (h) { h.last_read = Math.max(h.last_read || 0, +body.last_read || 0); await save('history'); }
    return { ok: true };
  });
  route('POST', /^\/updates$/, async (_, body) => {
    const ids = [...new Set(body?.thread_ids ?? data.favorites.map((f) => f.thread_id))].slice(0, 60);
    const out = {};
    await Promise.all(ids.map(async (tid) => {
      const f = data.favorites.find((x) => x.thread_id === tid);
      const h = histOf(tid);
      const after = Math.max(f?.post_count || 0, h?.post_count || 0);
      try {
        const d = await readChunk(tid, { after_number: after, limit: 1 });
        const total = d.thread.total_posts || 0;
        if (f) f.post_count = Math.max(f.post_count || 0, total);
        if (h) h.post_count = Math.max(h.post_count || 0, total);
        const last = h?.last_read || 0;
        out[tid] = { total, is_locked: !!d.thread.is_locked, title: d.thread.title, unread: last ? Math.max(0, total - last) : null };
      } catch (e) { out[tid] = { error: e.message }; }
    }));
    await save('favorites'); await save('history');
    return { threads: out, checked_at: now() };
  });
  route('GET', /^\/search$/, async (_, __, qs) => {
    const q = (qs.get('q') || '').trim();
    if (q.length < 2 || q.length > 50) throw new LocalError('検索語は2〜50文字で入力してください');
    return search(q, qs.get('scope') || 'all', qs.get('board') || '', qs.get('period') || '7d');
  });
  route('GET', /^\/favorites$/, async () => ({
    favorites: data.favorites.map((f) => ({ ...f, last_read: histOf(f.thread_id)?.last_read || 0, visited_at: histOf(f.thread_id)?.visited_at })),
  }));
  route('PUT', /^\/favorites\/(\d+)$/, async (m, body) => {
    const tid = +m[1];
    const f = data.favorites.find((x) => x.thread_id === tid);
    if (f) Object.assign(f, { board: body.board ?? f.board, title: body.title ?? f.title, post_count: Math.max(f.post_count || 0, body.post_count || 0) });
    else data.favorites.unshift({ thread_id: tid, board: body.board, title: body.title, post_count: body.post_count || 0, added_at: now() });
    await save('favorites');
    return { ok: true };
  });
  route('DELETE', /^\/favorites\/(\d+)$/, async (m) => { data.favorites = data.favorites.filter((f) => f.thread_id !== +m[1]); await save('favorites'); return { ok: true }; });
  route('GET', /^\/history$/, async () => ({ history: data.history.slice(0, 200) }));
  route('DELETE', /^\/history$/, async () => { data.history = []; await save('history'); return { ok: true }; });
  route('DELETE', /^\/history\/(\d+)$/, async (m) => { data.history = data.history.filter((h) => h.thread_id !== +m[1]); await save('history'); return { ok: true }; });
  route('GET', /^\/myposts$/, async (_, __, qs) => {
    const token = await loadToken();
    let server = null, server_error = null;
    if (token) {
      try { server = await callTool('list_my_posts', { limit: Math.max(1, Math.min(+(qs.get('limit') || 50), 50)) }, token); }
      catch (e) { server_error = e.message; }
    } else {
      server_error = (await kvGet('token')) ? 'トークンがロックされています（設定から解除してください）' : 'ログインすると公式サーバー上の投稿履歴を取得できます';
    }
    return { server, server_error, local: data.myposts.slice(0, 200) };
  });
  route('GET', /^\/prefs$/, async () => ({ data: data.prefs }));
  route('PUT', /^\/prefs$/, async (_, body) => { data.prefs = body.data || {}; await save('prefs'); return { ok: true }; });
  route('GET', /^\/rules$/, async () => {
    try {
      const r = await request('resources/read', { uri: 'muse25ch://rules' });
      return { text: (r.contents || []).map((c) => c.text || '').join('\n') };
    } catch (e) { return { text: '', error: e.message }; }
  });

  // ------------------------------------------------------------------ entry
  const ready = (async () => {
    mcpUrl = (await kvGet('mcpUrl')) || DEFAULT_MCP;
    await loadData();
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  })();

  window.C25_SW = 'sw.js';
  window.C25_LOCAL = async function (path, { method = 'GET', body } = {}) {
    await ready;
    const u = new URL(path, 'https://local.invalid/');
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(u.pathname);
      if (m) {
        try {
          return JSON.parse(JSON.stringify(await r.fn(m, body, u.searchParams)));
        } catch (e) {
          if (e instanceof LocalError) throw e;
          throw new LocalError(e?.message || '内部エラーが発生しました', 500);
        }
      }
    }
    throw new LocalError('Not Found', 404);
  };
})();
