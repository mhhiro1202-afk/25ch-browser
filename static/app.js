/* 2.5ch Browser — フロントエンド（ビルド不要の素の JavaScript） */
'use strict';

// ====================================================================== utilities
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isHover = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
const mq = window.matchMedia('(max-width: 760px)');
const isMobile = () => mq.matches;
const LS = {
  get(k, d) { try { const v = localStorage.getItem('c25.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('c25.' + k, JSON.stringify(v)); } catch { /* quota */ } },
  del(k) { try { localStorage.removeItem('c25.' + k); } catch { /* noop */ } },
};

class ApiError extends Error {}
async function api(path, { method = 'GET', body } = {}) {
  if (window.C25_LOCAL) return window.C25_LOCAL(path, { method, body }); // スタンドアロン PWA 版
  const opt = { method, headers: {}, credentials: 'same-origin' };
  if (method !== 'GET') {
    opt.headers['X-Requested-With'] = '25ch-client';
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  }
  let r;
  try { r = await fetch('/api' + path, opt); } catch { throw new ApiError('サーバーに接続できません（オフライン？）'); }
  let d = null;
  try { d = await r.json(); } catch { /* empty */ }
  if (!r.ok) {
    let msg = d && (d.error || d.detail);
    if (msg && typeof msg !== 'string') msg = Array.isArray(msg) ? msg.map((x) => x.msg).join(' / ') : JSON.stringify(msg);
    const e = new ApiError(msg || `HTTP ${r.status}`);
    e.status = r.status; e.data = d;
    throw e;
  }
  return d;
}

let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 5000 : 2200);
}

function shortTime(jst) {
  // "2026/12/13(日) 14:02:45.52" → 今日なら "14:02"、それ以外は "12/13 14:02"
  if (!jst) return '';
  const m = /^(\d{4})\/(\d{2})\/(\d{2})\([^)]*\)\s*(\d{2}:\d{2})/.exec(jst);
  if (!m) return jst;
  const now = new Date(Date.now() + (9 * 60 + new Date().getTimezoneOffset()) * 60000);
  const today = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`;
  return `${m[1]}/${m[2]}/${m[3]}` === today ? m[4] : `${m[2]}/${m[3]} ${m[4]}`;
}
function fmtEpoch(sec) {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const toHalf = (s) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

// ====================================================================== state
const S = {
  status: null,
  boards: [],
  boardMap: {},
  tools: null,
  route: null,
  listKey: '',
  listData: null,
  favUpdates: {},
  prefs: { ng_words: [], ng_names: [], ng_ids: [] },
  myPosts: new Set(), // "tid:num"
};
let T = null; // 表示中のスレッド

function boardName(slug, short = true) {
  const b = S.boardMap[slug];
  if (!b) return slug || '';
  return short ? b.short : b.name;
}

// ====================================================================== body rendering
const TOKEN_RE = /(>>|＞＞)([0-9０-９]{1,4}(?:[-－][0-9０-９]{1,4})?(?:[,，、][0-9０-９]{1,4}(?:[-－][0-9０-９]{1,4})?)*)|(https?:\/\/[^\s<>"'「」（）()　]+)/g;

function parseAnchor(spec) {
  const out = [];
  for (const part of toHalf(spec).split(/[,，、]/)) {
    const [a, b] = part.split(/[-－]/).map((x) => parseInt(x, 10));
    if (!a) continue;
    const end = b && b >= a ? Math.min(b, a + 100) : a;
    for (let i = a; i <= end && out.length < 200; i++) out.push(i);
  }
  return out;
}

function hl(escaped, q) {
  if (!q) return escaped;
  const re = new RegExp(reEsc(esc(q)), 'gi');
  return escaped.replace(re, (m) => `<mark>${m}</mark>`);
}

function renderBody(text, { q = '', anchors = true } = {}) {
  let html = '';
  let last = 0;
  text = String(text ?? '');
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(text))) {
    html += hl(esc(text.slice(last, m.index)), q);
    if (m[3]) {
      const url = m[3];
      html += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer nofollow">${hl(esc(url), q)}</a>`;
    } else if (anchors) {
      html += `<span class="anc" data-a="${esc(toHalf(m[2]))}">${esc(m[0])}</span>`;
    } else {
      html += esc(m[0]);
    }
    last = m.index + m[0].length;
  }
  html += hl(esc(text.slice(last)), q);
  return html;
}

function isNg(p) {
  const pr = S.prefs;
  if (pr.ng_ids?.includes(p.id)) return true;
  if (pr.ng_names?.some((n) => n && (p.name || '').includes(n))) return true;
  if (pr.ng_words?.some((w) => w && (p.body || '').includes(w))) return true;
  return false;
}

function postHTML(p, { popup = false, q = '' } = {}) {
  const t = T;
  const cnt = t?.idCount.get(p.id) || 0;
  const seq = t?.idSeq.get(p.number) || 0;
  const refs = t?.refs.get(p.number);
  const classes = ['post'];
  if (t?.mine.has(p.number)) classes.push('mine');
  else if (t?.tome.has(p.number)) classes.push('tome');
  if (!popup && isNg(p)) classes.push('ng');
  return `<div class="${classes.join(' ')}" ${popup ? '' : `id="p-${p.number}"`} data-n="${p.number}">` +
    `<div class="ph"><span class="num" data-n="${p.number}">${p.number}</span>` +
    `<span class="name">${hl(esc(p.name || ''), q)}</span>` +
    `<span class="date">${esc(p.posted_at || '')}</span>` +
    (p.id ? `<span class="uid${cnt >= 5 ? ' many' : ''}" data-id="${esc(p.id)}">ID:${hl(esc(p.id), q)}${cnt > 1 ? ` (${seq}/${cnt})` : ''}</span>` : '') +
    (refs?.length ? `<span class="refs" data-n="${p.number}">返信${refs.length}</span>` : '') +
    `</div><div class="pb">${renderBody(p.body, { q })}</div></div>`;
}

// ====================================================================== thread model
function buildThread(data) {
  const t = {
    id: data.thread.thread_id,
    meta: data.thread,
    posts: [],
    byNum: new Map(),
    refs: new Map(),
    idCount: new Map(),
    idSeq: new Map(),
    lastRead: data.last_read || 0,
    lastReadSent: data.last_read || 0,
    initialLastRead: data.last_read || 0,
    favorite: data.favorite,
    mine: new Set(data.my_post_numbers || []),
    tome: new Set(),
    q: '',
  };
  for (const key of S.myPosts) {
    const [tid, n] = key.split(':').map(Number);
    if (tid === t.id) t.mine.add(n);
  }
  addPosts(t, data.posts);
  return t;
}

function addPosts(t, posts) {
  const affected = new Set();
  for (const p of posts) {
    const old = t.byNum.get(p.number);
    if (old) { Object.assign(old, p); affected.add(p.number); continue; }
    t.byNum.set(p.number, p);
    t.posts.push(p);
    if (p.id) {
      const c = (t.idCount.get(p.id) || 0) + 1;
      t.idCount.set(p.id, c);
      t.idSeq.set(p.number, c);
      if (c > 1) for (const q of t.posts) if (q.id === p.id && q.number !== p.number) affected.add(q.number);
    }
    TOKEN_RE.lastIndex = 0;
    let m;
    const targets = new Set();
    while ((m = TOKEN_RE.exec(p.body || ''))) if (m[2]) parseAnchor(m[2]).forEach((n) => targets.add(n));
    for (const n of targets) {
      if (n === p.number || n > p.number) continue;
      if (!t.refs.has(n)) t.refs.set(n, []);
      t.refs.get(n).push(p.number);
      affected.add(n);
      if (t.mine.has(n)) t.tome.add(p.number);
    }
  }
  t.posts.sort((a, b) => a.number - b.number);
  return affected;
}
const maxNum = (t) => (t.posts.length ? t.posts[t.posts.length - 1].number : 0);

// ====================================================================== thread view
const threadBody = () => $('#thread-body');

function renderThreadHead() {
  const tools = $('#th-tools');
  if (!T) {
    $('#th-title').innerHTML = '<span class="muted">スレッドを選択してください</span>';
    tools.hidden = true;
    return;
  }
  const m = T.meta;
  $('#th-title').innerHTML = `${esc(m.title)}<span class="meta">${esc(boardName(m.board))} · ${m.total_posts}レス${m.is_locked ? ' · 書込不可(過去ログ)' : ''}</span>`;
  tools.hidden = false;
  for (const b of $$('[data-act="fav"]')) b.textContent = b.closest('#threadbar') ? (T.favorite ? '★' : '☆') : (T.favorite ? '★' : '☆');
  if (isMobile()) $('#top-title').textContent = m.title;
}

function renderThread(jump) {
  renderThreadHead();
  const body = threadBody();
  if (!T) { body.innerHTML = ''; return; }
  renderThreadQuiet();
  const lr = T.initialLastRead;
  requestAnimationFrame(() => {
    if (jump) jumpTo(jump, true);
    else if (lr > 0 && lr < maxNum(T)) { const nl = $('#newline'); if (nl) body.scrollTop = nl.offsetTop - 4; }
    else if (lr > 0) body.scrollTop = body.scrollHeight;
    else body.scrollTop = 0;
    trackRead();
  });
}
function firstAfter(n) { const p = T.posts.find((x) => x.number > n); return p ? p.number : -1; }

function refreshPostEls(nums) {
  for (const n of nums) {
    const el = document.getElementById('p-' + n);
    const p = T.byNum.get(n);
    if (el && p) {
      const tmp = document.createElement('div');
      tmp.innerHTML = postHTML(p, { q: T.q });
      el.replaceWith(tmp.firstChild);
    }
  }
}

function jumpTo(n, flash = true) {
  const el = document.getElementById('p-' + n);
  if (!el) { toast(`>>${n} は見つかりません`); return; }
  const body = threadBody();
  body.scrollTop = el.offsetTop - 4;
  if (flash) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
}

async function openThread(id, jump) {
  closePopups();
  if (T && T.id === id) {
    showPane('thread');
    if (jump) jumpTo(jump);
    return;
  }
  T = null;
  showPane('thread');
  $('#th-title').innerHTML = '<span class="muted">読み込み中…</span>';
  $('#th-tools').hidden = true;
  $('#th-find').hidden = true;
  threadBody().innerHTML = '<div class="loading">レスを取得しています…（初回は全レスを取得するため数秒かかることがあります）</div>';
  try {
    const data = await api(`/threads/${id}`);
    if (location.hash.split('/')[2] !== String(id)) return; // 別のスレへ移動済み
    T = buildThread(data);
    renderThread(jump);
    markActiveRows();
    scheduleAutoRefresh();
  } catch (e) {
    threadBody().innerHTML = `<div class="pad err">${esc(e.message)}</div>`;
    $('#th-title').innerHTML = `<span class="muted">スレッド ${id}</span>`;
  }
}

let reloading = false;
async function reloadThread({ quiet = false, scrollBottom = false } = {}) {
  if (!T || reloading) return;
  reloading = true;
  const t = T;
  try {
    const data = await api(`/threads/${t.id}?since=${maxNum(t)}`);
    if (T !== t) return;
    t.meta = data.thread;
    const before = maxNum(t);
    const fresh = data.posts.filter((p) => p.number > before);
    if (fresh.length) {
      const body = threadBody();
      const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
      const affected = addPosts(t, data.posts);
      const foot = $('.thread-foot', body);
      if (!$('#newline')) {
        foot.insertAdjacentHTML('beforebegin', '<div class="newline" id="newline">ここから新着</div>');
      }
      foot.insertAdjacentHTML('beforebegin', fresh.map((p) => postHTML(p, { q: t.q })).join(''));
      refreshPostEls([...affected].filter((n) => n <= before));
      applyFind();
      if (scrollBottom || (atBottom && !quiet)) jumpTo(fresh[0].number, true);
      if (!quiet) toast(`新着 ${fresh.length} 件`);
    } else if (!quiet) {
      toast('新着はありません');
    }
    renderThreadHead();
  } catch (e) {
    if (!quiet) toast(e.message, true);
  } finally {
    reloading = false;
  }
}

// 既読位置の記録
let readTimer;
function trackRead() {
  if (!T) return;
  const body = threadBody();
  const bottom = body.scrollTop + body.clientHeight;
  let lo = 0, hi = T.posts.length - 1, seen = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = document.getElementById('p-' + T.posts[mid].number);
    if (!el) break;
    if (el.offsetTop + Math.min(el.offsetHeight, 40) <= bottom) { seen = T.posts[mid].number; lo = mid + 1; } else hi = mid - 1;
  }
  if (seen > T.lastRead) {
    T.lastRead = seen;
    clearTimeout(readTimer);
    const t = T;
    readTimer = setTimeout(() => {
      if (t.lastRead <= t.lastReadSent) return;
      t.lastReadSent = t.lastRead;
      api(`/threads/${t.id}/read`, { method: 'POST', body: { last_read: t.lastRead } }).catch(() => {});
      const u = S.favUpdates[t.id];
      if (u && u.total) { u.unread = Math.max(0, u.total - t.lastRead); updateFavBadge(); }
    }, 1200);
  }
}

// スレ内検索
function applyFind() {
  if (!T) return;
  const q = T.q.trim().toLowerCase();
  let hit = 0;
  for (const el of $$('.post', threadBody())) {
    const p = T.byNum.get(+el.dataset.n);
    const ok = !q || [p.body, p.name, p.id].some((s) => (s || '').toLowerCase().includes(q));
    el.classList.toggle('hidden-by-find', !ok);
    if (ok) hit++;
  }
  $('#th-find-count').textContent = q ? `${hit}件` : '';
  const nl = $('#newline');
  if (nl) nl.hidden = !!q;
}

// ====================================================================== popups
let pops = [];
let openTimer, closeTimer;
function closePopups(from = 0) {
  while (pops.length > from) pops.pop().el.remove();
}
function popLevelOf(node) {
  for (let i = pops.length - 1; i >= 0; i--) if (pops[i].el.contains(node)) return i;
  return -1;
}
function placePopup(el, src) {
  const r = src.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const topLimit = $('#topbar').getBoundingClientRect().bottom + 4;
  const bar = isMobile() ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tabbar-h')) || 48) : 0;
  const below = vh - r.bottom - 6 - bar;
  const above = r.top - topLimit - 2;
  el.style.visibility = 'hidden';
  el.style.maxHeight = '';
  el.style.left = '0px'; el.style.top = '0px';
  const h = el.offsetHeight;
  const w = el.offsetWidth;
  el.style.left = Math.max(4, Math.min(r.left, vw - w - 4)) + 'px';
  if (h <= below || below >= above) {
    el.style.top = (r.bottom + 2) + 'px';
    el.style.maxHeight = Math.max(80, below) + 'px';
  } else {
    const hh = Math.min(h, above);
    el.style.top = (r.top - hh - 2) + 'px';
    el.style.maxHeight = above + 'px';
  }
  el.style.visibility = '';
}
function openPopup(html, src, level) {
  closePopups(level);
  const el = document.createElement('div');
  el.className = 'popup';
  el.innerHTML = html;
  $('#popups').appendChild(el);
  placePopup(el, src);
  pops.push({ el, src });
  return el;
}
function postsPopupHTML(nums, head) {
  if (!T) return '';
  const parts = head ? [`<div class="phead">${esc(head)}</div>`] : [];
  let missing = 0;
  for (const n of nums) {
    const p = T.byNum.get(n);
    if (p) parts.push(postHTML(p, { popup: true }));
    else missing++;
  }
  if (missing) parts.push(`<div class="pad muted small">${missing}件のレスは存在しないか未取得です</div>`);
  return parts.join('');
}
function showRefPopup(a, level) {
  if (!T) return;
  let html;
  if (a.classList.contains('anc')) {
    html = postsPopupHTML(parseAnchor(a.dataset.a));
  } else if (a.classList.contains('refs')) {
    const n = +a.dataset.n;
    html = postsPopupHTML(T.refs.get(n) || [], `>>${n} への返信`);
  } else if (a.classList.contains('uid')) {
    const id = a.dataset.id;
    const nums = T.posts.filter((p) => p.id === id).map((p) => p.number);
    html = postsPopupHTML(nums, `ID:${id} のレス (${nums.length})`);
  }
  if (html) openPopup(html, a, level);
}
function showPostMenu(numEl, level) {
  if (!T) return;
  const n = +numEl.dataset.n;
  const p = T.byNum.get(n);
  const items = [
    ['reply', `>>${n} に返信`],
    ['quote', '引用して返信'],
    ['copy', '本文をコピー'],
    ['jump', 'このレスへ移動'],
    ['ngid', p?.id ? `ID:${p.id} をNGに追加` : null],
  ];
  if (T.mine.has(n)) items.push(['delete', 'このレスを削除']);
  const html = `<div class="menu" data-n="${n}">${items.filter((i) => i[1]).map(([k, l]) => `<button type="button" data-menu="${k}" class="${k === 'delete' ? 'danger' : ''}">${esc(l)}</button>`).join('')}</div>`;
  openPopup(html, numEl, level);
}
async function onMenu(act, n) {
  closePopups();
  const p = T?.byNum.get(n);
  if (!p) return;
  if (act === 'reply') openCompose('reply', { insert: `>>${n}\n` });
  else if (act === 'quote') openCompose('reply', { insert: `>>${n}\n` + p.body.split('\n').map((l) => '> ' + l).join('\n') + '\n' });
  else if (act === 'copy') { try { await navigator.clipboard.writeText(p.body); toast('コピーしました'); } catch { toast('コピーできませんでした', true); } }
  else if (act === 'jump') { if (isMobile() || !document.getElementById('p-' + n)) showPane('thread'); jumpTo(n); }
  else if (act === 'ngid') {
    if (!S.prefs.ng_ids.includes(p.id)) S.prefs.ng_ids.push(p.id);
    await savePrefs();
    renderThread();
    toast(`ID:${p.id} をNGにしました`);
  } else if (act === 'delete') deletePost(T.id, n);
}

// ホバー（PC）でアンカーをポップアップ
if (isHover) {
  document.addEventListener('mouseover', (e) => {
    const t = e.target;
    if (!(t instanceof Element)) return;
    const lvl = popLevelOf(t);
    let keep = lvl;
    if (pops[lvl + 1] && pops[lvl + 1].src.contains(t)) keep = lvl + 1;
    clearTimeout(closeTimer);
    if (pops.length > keep + 1 && !pops[pops.length - 1].el.querySelector('.menu')) {
      closeTimer = setTimeout(() => closePopups(keep + 1), 350);
    }
    const a = t.closest('.anc, .refs');
    clearTimeout(openTimer);
    if (a && (a.closest('#thread-body') || a.closest('.popup')) && !(pops[lvl + 1] && pops[lvl + 1].src === a)) {
      openTimer = setTimeout(() => showRefPopup(a, lvl + 1), 160);
    }
  });
}

// ====================================================================== compose (動的フォーム)
async function loadTools(refresh = false) {
  if (S.tools && !refresh) return S.tools;
  const d = await api('/tools' + (refresh ? '?refresh=1' : ''));
  S.tools = d.tools;
  return S.tools;
}
const getTool = async (name) => (await loadTools()).find((t) => t.name === name);

function lengthLimits(name, spec) {
  let min = spec.minLength, max = spec.maxLength;
  const d = spec.description || '';
  let m = /(\d+)\s*[〜~～-]\s*(\d+)\s*文字/.exec(d);
  if (m) { min ??= +m[1]; max ??= +m[2]; }
  m = /最大\s*(\d+)\s*文字/.exec(d);
  if (m) max ??= +m[1];
  return { min, max };
}

const FIELD_ORDER = ['board', 'title', 'display_name', 'body'];
const FIELD_LABEL = { board: '板', title: 'スレッドタイトル', display_name: '名前', body: '本文', thread_id: 'スレッドID', post_number: 'レス番号' };

function fieldHTML(name, spec, value, required) {
  const label = FIELD_LABEL[name] || name;
  let desc = (spec.description || '').split(/[。\n]/)[0];
  if (desc.includes('（') && !desc.includes('）')) desc = desc.slice(0, desc.indexOf('（'));
  const { min, max } = lengthLimits(name, spec);
  const req = required ? ' required' : '';
  const typ = Array.isArray(spec.type) ? spec.type.find((x) => x !== 'null') : spec.type;
  let input;
  if (spec.enum) {
    const opts = spec.enum.map((v) => `<option value="${esc(v)}"${String(v) === String(value ?? spec.default ?? '') ? ' selected' : ''}>${esc(name === 'board' ? `${boardName(v, false)} (${v})` : v)}</option>`);
    if (!required && spec.default === undefined) opts.unshift('<option value="">（指定なし）</option>');
    input = `<select name="${esc(name)}"${req}>${opts.join('')}</select>`;
  } else if (typ === 'boolean') {
    const checked = value ?? spec.default ? ' checked' : '';
    return `<label class="field inline"><input type="checkbox" name="${esc(name)}" data-type="boolean"${checked}> <span>${esc(label)}</span><span class="muted small">${esc(desc)}</span></label>`;
  } else if (typ === 'number' || typ === 'integer') {
    input = `<input type="number" name="${esc(name)}" data-type="number" value="${esc(value ?? '')}" placeholder="${esc(spec.default ?? '')}"${req}>`;
  } else if (name === 'body' || (max && max > 200)) {
    input = `<textarea name="${esc(name)}"${max ? ` maxlength="${max}"` : ''}${req} placeholder="${esc(desc)}">${esc(value ?? '')}</textarea>`;
  } else {
    input = `<input type="text" name="${esc(name)}" value="${esc(value ?? '')}"${max ? ` maxlength="${max}"` : ''}${min ? ` minlength="${min}"` : ''}${req} placeholder="${esc(desc)}" autocomplete="off">`;
  }
  const counter = max ? ` <span class="muted small" data-counter="${esc(name)}">0/${max}</span>` : '';
  return `<label class="field"><span>${esc(label)}${required ? ' *' : ''}${counter}</span>${input}</label>`;
}

function readForm(form, props) {
  const args = {};
  for (const el of form.elements) {
    if (!el.name || !(el.name in props)) continue;
    if (el.dataset.type === 'boolean') { args[el.name] = el.checked; continue; }
    if (el.value === '') continue;
    args[el.name] = el.dataset.type === 'number' ? Number(el.value) : el.value;
  }
  return args;
}

function bindCounters(form) {
  const upd = () => {
    for (const c of $$('[data-counter]', form)) {
      const el = form.elements[c.dataset.counter];
      const max = el.maxLength > 0 ? el.maxLength : '';
      c.textContent = `${[...el.value].length}/${max}`;
    }
  };
  form.addEventListener('input', upd);
  upd();
}

function openDialog(html) {
  $('#dialog').innerHTML = html;
  $('#dialog-wrap').hidden = false;
  closePopups();
}
function closeDialog() {
  $('#dialog-wrap').hidden = true;
  $('#dialog').innerHTML = '';
}

async function openCompose(kind, { insert = '', board = null } = {}) {
  const toolName = kind === 'reply' ? 'post_reply' : 'create_thread';
  let tool;
  try { tool = await getTool(toolName); } catch (e) { toast(e.message, true); return; }
  if (!tool) { toast(`公式サーバーに ${toolName} ツールがありません`, true); return; }
  if (kind === 'reply' && !T) return;
  if (kind === 'reply' && T.meta.is_locked) { toast('このスレッドは書き込みできません（過去ログ）', true); return; }
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = schema.required || [];
  const draftKey = kind === 'reply' ? `draft.${T.id}` : 'draft.new';
  const draft = LS.get(draftKey, {});
  const values = { display_name: LS.get('name', ''), ...draft };
  if (kind === 'thread') values.board = board || draft.board || S.route?.board || props.board?.default;
  if (insert) values.body = (values.body ? values.body.replace(/\s*$/, '\n') : '') + insert;
  const names = Object.keys(props).filter((n) => !(kind === 'reply' && n === 'thread_id'));
  names.sort((a, b) => (FIELD_ORDER.indexOf(a) + 1 || 99) - (FIELD_ORDER.indexOf(b) + 1 || 99));
  const title = kind === 'reply' ? `書き込み: ${T.meta.title}` : 'スレッドを立てる';
  const login = S.status?.logged_in ? '' : '<div class="notice">未ログインです。書き込みには Muse参加トークンでのログインが必要です。 <a href="#/settings" data-close>ログインする</a></div>';
  openDialog(`
    <form id="compose" novalidate>
      <div class="dlg-head"><span class="t">${esc(title)}</span><button type="button" data-close>×</button></div>
      <div class="dlg-body">
        ${login}
        ${names.map((n) => fieldHTML(n, props[n], values[n], required.includes(n))).join('')}
        <details class="small"><summary class="muted">公式サーバーの説明（投稿制限など）</summary><div class="muted pre">${esc(tool.description || '')}</div></details>
        <div class="err" id="compose-err"></div>
      </div>
      <div class="dlg-foot"><span class="muted small grow">${isHover ? 'Ctrl+Enter で送信' : ''}</span>
        <button type="button" data-close>キャンセル</button>
        <button type="submit" class="primary" id="compose-submit">${kind === 'reply' ? '書き込む' : 'スレッドを立てる'}</button></div>
    </form>`);
  const form = $('#compose');
  bindCounters(form);
  const ta = form.elements.body;
  if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  form.addEventListener('input', () => {
    const v = readForm(form, props);
    delete v.display_name;
    LS.set(draftKey, v);
  });
  form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const args = readForm(form, props);
    if (kind === 'reply') args.thread_id = T.id;
    const missing = required.filter((r) => args[r] === undefined || args[r] === '');
    if (missing.length) { $('#compose-err').textContent = `未入力: ${missing.map((m) => FIELD_LABEL[m] || m).join(', ')}`; return; }
    const btn = $('#compose-submit');
    btn.disabled = true; btn.textContent = '送信中…';
    $('#compose-err').textContent = '';
    try {
      const r = await api(`/tools/${toolName}`, { method: 'POST', body: { arguments: args } });
      LS.del(draftKey);
      if ('display_name' in args) LS.set('name', args.display_name); else LS.set('name', '');
      closeDialog();
      toast(kind === 'reply' ? '書き込みました' : 'スレッドを立てました');
      if (kind === 'reply') {
        if (r.post_number) { T.mine.add(r.post_number); S.myPosts.add(`${T.id}:${r.post_number}`); }
        await reloadThread({ quiet: true, scrollBottom: true });
        if (r.post_number) refreshPostEls([r.post_number]);
      } else if (r.thread_id) {
        location.hash = `#/t/${r.thread_id}`;
      } else {
        loadList(true);
      }
    } catch (err) {
      $('#compose-err').textContent = err.message;
      btn.disabled = false;
      btn.textContent = kind === 'reply' ? '書き込む' : 'スレッドを立てる';
      if (err.status === 401 || /認証/.test(err.message)) refreshStatus();
    }
  });
}

async function deletePost(tid, n) {
  if (!confirm(`>>${n} を削除します。公式サーバー上の本文・名前は完全に消去され、元に戻せません。よろしいですか？`)) return;
  try {
    await api('/tools/delete_post', { method: 'POST', body: { arguments: { thread_id: tid, post_number: n } } });
    toast('削除しました');
    S.myPosts.delete(`${tid}:${n}`);
    if (T && T.id === tid) {
      const d = await api(`/threads/${tid}?refresh=false`);
      T = buildThread(d);
      T.initialLastRead = 0;
      renderThread(n);
    }
    if (S.route?.type === 'my') renderMy();
  } catch (e) {
    toast(e.message, true);
  }
}

// ====================================================================== lists
function threadRow(t, i, { removable = null } = {}) {
  const tid = t.thread_id;
  const unread = t.unread ?? S.favUpdates[tid]?.unread;
  const read = t.last_read > 0 || S.favUpdates[tid]?.visited;
  const active = T && T.id === tid ? ' active' : '';
  const sub = [];
  if (t.board) sub.push(`<span>${esc(boardName(t.board))}</span>`);
  if (t.momentum_per_day != null) sub.push(`<span>勢い ${t.momentum_per_day}</span>`);
  if (t.updated_at_jst) sub.push(`<span>${esc(shortTime(t.updated_at_jst))}</span>`);
  if (t.visited_at) sub.push(`<span>閲覧 ${fmtEpoch(t.visited_at)}</span>`);
  if (t.is_locked) sub.push('<span class="locked">過去ログ</span>');
  return `<li class="${read ? 'read' : ''}${active}" data-tid="${tid}">
    <span class="no">${i + 1}</span>
    <span class="tt"><a href="#/t/${tid}">${esc(t.title || `スレッド ${tid}`)}</a> <span class="cnt">(${t.post_count ?? '?'})</span></span>
    <span class="meta">${unread ? `<span class="unread">+${unread}</span>` : ''}${removable ? `<button type="button" class="x" data-remove="${removable}" data-tid="${tid}" title="削除">×</button>` : ''}</span>
    ${sub.length ? `<span class="sub">${sub.join('')}</span>` : ''}
  </li>`;
}

function markActiveRows() {
  for (const li of $$('#list-body li[data-tid]')) li.classList.toggle('active', !!T && +li.dataset.tid === T.id);
  if (T) {
    const li = $(`#list-body li[data-tid="${T.id}"]`);
    if (li) li.classList.add('read');
  }
}

function setListHead(html) { $('#list-head').innerHTML = html; }
function setListBody(html) { $('#list-body').innerHTML = html; }

async function loadList(force = false) {
  const r = S.route;
  if (!r) return;
  const key = JSON.stringify([r.type, r.board, r.q, r.scope, r.period, r.sboard]);
  if (!force && key === S.listKey) return;
  S.listKey = key;
  for (const a of $$('.side-item')) a.classList.toggle('active', a.getAttribute('href') === listHref(r));
  switch (r.type) {
    case 'threads': return renderThreads(force);
    case 'fav': return renderFav();
    case 'hist': return renderHist();
    case 'my': return renderMy();
    case 'search': return renderSearch();
    case 'settings': return renderSettings();
    case 'tools': return renderTools();
    case 'rules': return renderRules();
  }
}
function listHref(r) {
  if (r.type === 'threads') return r.board ? `#/b/${r.board}` : '#/all';
  return `#/${r.type}`;
}

async function renderThreads() {
  const r = S.route;
  const sort = LS.get('sort', 'updated');
  const arch = LS.get('archived', false);
  const title = r.board ? boardName(r.board, false) : '全板（新着順）';
  setListHead(`<div class="list-tools">
      <span class="list-title">${esc(title)}</span>
      <select id="lt-sort" aria-label="並び順">
        <option value="updated"${sort === 'updated' ? ' selected' : ''}>更新順</option>
        <option value="momentum"${sort === 'momentum' ? ' selected' : ''}>勢い順</option>
        <option value="posts"${sort === 'posts' ? ' selected' : ''}>レス数順</option>
      </select>
      <button type="button" id="lt-reload" title="更新">更新</button>
      ${r.board ? '<button type="button" id="lt-new">スレ立て</button>' : ''}
    </div>
    <div class="list-tools mt">
      <input type="search" id="lt-filter" class="grow" placeholder="スレタイで絞り込み" autocomplete="off">
      <label class="small"><input type="checkbox" id="lt-arch"${arch ? ' checked' : ''}> 過去ログ</label>
    </div>`);
  setListBody('<div class="loading">読み込み中…</div>');
  $('#lt-sort').onchange = (e) => { LS.set('sort', e.target.value); renderThreads(); };
  $('#lt-arch').onchange = (e) => { LS.set('archived', e.target.checked); renderThreads(); };
  $('#lt-reload').onclick = () => renderThreads();
  if ($('#lt-new')) $('#lt-new').onclick = () => openCompose('thread', { board: r.board });
  $('#lt-filter').oninput = (e) => filterRows(e.target.value);
  try {
    const qs = new URLSearchParams({ sort, limit: '30', include_archived: String(arch) });
    if (r.board) qs.set('board', r.board);
    const d = await api('/threads?' + qs);
    if (S.route !== r) return;
    S.listData = d.threads;
    setListBody(d.threads.length ? `<ul class="tl">${d.threads.map((t, i) => threadRow(t, i)).join('')}</ul>
      <div class="pad muted small">公式MCPの仕様上、一覧は最大30件です。古いスレは検索から探せます。</div>` : '<div class="empty">スレッドがありません</div>');
    markActiveRows();
  } catch (e) {
    setListBody(`<div class="pad err">${esc(e.message)}</div>`);
  }
}
function filterRows(q) {
  q = q.trim().toLowerCase();
  for (const li of $$('#list-body li[data-tid]')) li.hidden = !!q && !li.querySelector('.tt').textContent.toLowerCase().includes(q);
}

async function renderFav() {
  setListHead(`<div class="list-tools"><span class="list-title">お気に入り</span>
    <button type="button" id="fav-check">新着チェック</button></div>`);
  $('#fav-check').onclick = async () => { await checkUpdates(true); renderFav(); };
  try {
    const d = await api('/favorites');
    if (S.route?.type !== 'fav') return;
    const rows = d.favorites.map((f) => {
      const u = S.favUpdates[f.thread_id];
      return { ...f, post_count: u?.total ?? f.post_count, unread: u?.unread ?? (f.last_read ? Math.max(0, f.post_count - f.last_read) : null), is_locked: u?.is_locked };
    });
    setListBody(rows.length ? `<ul class="tl">${rows.map((t, i) => threadRow(t, i, { removable: 'fav' })).join('')}</ul>` :
      '<div class="empty">お気に入りはまだありません。<br>スレッドを開いて ☆ を押すと追加されます。</div>');
    markActiveRows();
  } catch (e) { setListBody(`<div class="pad err">${esc(e.message)}</div>`); }
}

async function renderHist() {
  setListHead(`<div class="list-tools"><span class="list-title">閲覧履歴</span>
    <input type="search" id="lt-filter" class="grow" placeholder="絞り込み" autocomplete="off">
    <button type="button" id="hist-clear" class="danger">全消去</button></div>`);
  $('#lt-filter').oninput = (e) => filterRows(e.target.value);
  $('#hist-clear').onclick = async () => {
    if (!confirm('閲覧履歴（既読位置を含む）をすべて消去しますか？')) return;
    await api('/history', { method: 'DELETE' }).catch((e) => toast(e.message, true));
    renderHist();
  };
  try {
    const d = await api('/history');
    if (S.route?.type !== 'hist') return;
    const rows = d.history.map((h) => ({ ...h, unread: h.last_read ? Math.max(0, h.post_count - h.last_read) : null }));
    setListBody(rows.length ? `<ul class="tl">${rows.map((t, i) => threadRow(t, i, { removable: 'hist' })).join('')}</ul>` : '<div class="empty">閲覧履歴はありません</div>');
    markActiveRows();
  } catch (e) { setListBody(`<div class="pad err">${esc(e.message)}</div>`); }
}

function pick(o, keys) { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; }
function findArray(x) {
  if (Array.isArray(x)) return x;
  if (x && typeof x === 'object') for (const v of Object.values(x)) { if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v; }
  return null;
}

async function renderMy() {
  setListHead(`<div class="list-tools"><span class="list-title">書き込み履歴</span><button type="button" id="my-reload">更新</button></div>`);
  $('#my-reload').onclick = () => renderMy();
  setListBody('<div class="loading">読み込み中…</div>');
  try {
    const d = await api('/myposts');
    if (S.route?.type !== 'my') return;
    const parts = [];
    parts.push('<div class="pad small muted">公式サーバー上の自分の投稿（list_my_posts）</div>');
    if (d.server_error) parts.push(`<div class="pad err small">${esc(d.server_error)}</div>`);
    const arr = findArray(d.server);
    if (arr) {
      S.myPosts.clear();
      parts.push(arr.length ? arr.map((p) => {
        const tid = pick(p, ['thread_id']);
        const n = pick(p, ['post_number', 'number', 'res_number']);
        if (tid && n) S.myPosts.add(`${tid}:${n}`);
        const title = pick(p, ['thread_title', 'title']) || (tid ? `スレッド ${tid}` : '');
        const board = pick(p, ['board']);
        const at = pick(p, ['posted_at_jst', 'posted_at', 'created_at_jst', 'created_at']);
        const body = pick(p, ['body', 'text', 'content']) || '';
        return `<div class="hit" data-href="#/t/${tid}${n ? '/' + n : ''}">
          <div class="hm">${board ? esc(boardName(board)) + ' · ' : ''}${esc(title)}${n ? ` #${n}` : ''} · ${esc(typeof at === 'number' ? fmtEpoch(at > 1e12 ? at / 1000 : at) : at || '')}
          ${tid && n ? ` <button type="button" class="danger small" data-del="${tid}:${n}">削除</button>` : ''}</div>
          <div class="hb">${renderBody(body, { anchors: false })}</div></div>`;
      }).join('') : '<div class="empty">まだ投稿はありません</div>');
    } else if (d.server) {
      parts.push(`<pre class="out">${esc(typeof d.server === 'string' ? d.server : JSON.stringify(d.server, null, 2))}</pre>`);
    }
    parts.push('<div class="pad small muted bt">このクライアントから送信した書き込み（端末内の記録）</div>');
    parts.push(d.local.length ? d.local.map((p) => `<div class="hit" data-href="${p.thread_id ? `#/t/${p.thread_id}${p.post_number ? '/' + p.post_number : ''}` : ''}">
        <div class="hm">${p.kind === 'thread' ? '[スレ立て] ' : ''}${esc(p.board ? boardName(p.board) + ' · ' : '')}${esc(p.title || (p.thread_id ? `スレッド ${p.thread_id}` : ''))}${p.post_number ? ` #${p.post_number}` : ''} · ${fmtEpoch(p.posted_at)}</div>
        <div class="hb">${renderBody(p.body, { anchors: false })}</div></div>`).join('') : '<div class="empty">記録はありません</div>');
    setListBody(parts.join(''));
  } catch (e) { setListBody(`<div class="pad err">${esc(e.message)}</div>`); }
}

async function renderSearch() {
  const r = S.route;
  const boardOpts = ['<option value="">全板</option>', ...S.boards.map((b) => `<option value="${esc(b.board)}"${r.sboard === b.board ? ' selected' : ''}>${esc(b.short)}</option>`)].join('');
  const sel = (v, cur) => (v === cur ? ' selected' : '');
  setListHead(`<form id="sform" class="list-tools">
      <input type="search" name="q" class="grow" value="${esc(r.q || '')}" placeholder="キーワード・コテハン・ID（2文字以上）" minlength="2" maxlength="50" required>
      <button type="submit" class="primary">検索</button>
    </form>
    <div class="list-tools mt">
      <select id="s-scope"><option value="all"${sel('all', r.scope)}>すべて</option><option value="title"${sel('title', r.scope)}>スレタイ</option><option value="body"${sel('body', r.scope)}>本文</option><option value="author"${sel('author', r.scope)}>名前・ID</option></select>
      <select id="s-board">${boardOpts}</select>
      <select id="s-period"><option value="24h"${sel('24h', r.period)}>24時間</option><option value="7d"${sel('7d', r.period || '7d')}>7日間</option><option value="30d"${sel('30d', r.period)}>30日間</option><option value="all"${sel('all', r.period)}>全期間</option></select>
    </div>`);
  const go = () => {
    const f = $('#sform');
    const q = f.q.value.trim();
    if (q.length < 2) { toast('2文字以上入力してください'); return; }
    const qs = new URLSearchParams({ q, scope: $('#s-scope').value, period: $('#s-period').value });
    if ($('#s-board').value) qs.set('board', $('#s-board').value);
    location.hash = '#/search?' + qs;
  };
  $('#sform').onsubmit = (e) => { e.preventDefault(); go(); };
  for (const id of ['#s-scope', '#s-board', '#s-period']) $(id).onchange = () => { if ($('#sform').q.value.trim().length >= 2) go(); };
  if (!r.q) {
    setListBody('<div class="empty">スレタイ・レス本文・名前・IDを全文検索できます。<br>スレ内の検索はスレッド画面の「検索」から。</div>');
    if (!isMobile()) $('#sform').q.focus();
    return;
  }
  setListBody('<div class="loading">検索中…</div>');
  try {
    const qs = new URLSearchParams({ q: r.q, scope: r.scope || 'all', period: r.period || '7d' });
    if (r.sboard) qs.set('board', r.sboard);
    const d = await api('/search?' + qs);
    if (S.route !== r) return;
    const parts = [`<div class="pad small muted">${d.total != null ? `${d.total}件ヒット` : ''}（最大50件表示・期間: ${esc({ '24h': '24時間', '7d': '7日間', '30d': '30日間', all: '全期間' }[d.period] || d.period)}）</div>`];
    if (d.note) parts.push(`<div class="pad small muted">${esc(d.note)}${d.web_url ? ` <a href="${esc(d.web_url)}" target="_blank" rel="noopener noreferrer">Web版で全文検索 ↗</a>` : ''}</div>`);
    if (d.threads.length) {
      parts.push('<div class="pad small"><b>スレッド</b></div>');
      parts.push(`<ul class="tl">${d.threads.map((t, i) => threadRow(t, i)).join('')}</ul>`);
    }
    if (d.posts.length) {
      parts.push('<div class="pad small"><b>レス</b></div>');
      parts.push(d.posts.map((p) => `<div class="hit" data-href="#/t/${p.thread_id}/${p.number}">
        <div class="hm">${esc(boardName(p.board))} · ${esc(p.thread_title)} #${p.number} · ${esc(p.name)} · ${esc(p.posted_at)} · ID:${esc(p.id)}</div>
        <div class="hb">${renderBody(p.body, { q: r.q, anchors: false })}</div></div>`).join(''));
    }
    if (!d.threads.length && !d.posts.length) parts.push('<div class="empty">見つかりませんでした。期間を「全期間」にすると広く探せます。</div>');
    setListBody(parts.join(''));
    markActiveRows();
  } catch (e) { setListBody(`<div class="pad err">${esc(e.message)}</div>`); }
}

// ====================================================================== settings / tools / rules
async function renderSettings() {
  setListHead('<div class="list-tools"><span class="list-title">設定・ログイン</span></div>');
  const st = S.status || {};
  const theme = LS.get('themeSel', 'auto');
  const fs = LS.get('fontSizeSel', '');
  const autoT = LS.get('autoThread', 0);
  const autoF = LS.get('autoFav', 5);
  const storageNote = st.storage_note || 'トークンはこのサーバー内で暗号化して保存され、ブラウザには送り返されません。';
  const login = st.locked
    ? `<form id="unlock" class="row">
         <input type="password" name="passcode" placeholder="パスコード" autocomplete="current-password" class="grow" required>
         <button type="submit" class="primary">ロック解除</button>
       </form>
       <div class="muted small">トークンはパスコードで暗号化されています。起動のたびに解除が必要です。</div>
       <div class="row"><button type="button" id="logout" class="danger">トークンを削除（ログアウト）</button></div>
       <div class="err" id="login-err"></div>`
    : st.logged_in
    ? `<div class="row"><span>ログイン中${st.account ? `（アカウント識別子 ${esc(st.account)}…）` : ''}${st.passcode ? '・パスコードロックあり' : ''}</span><button type="button" id="logout">ログアウト</button></div>
       <div class="muted small">${esc(storageNote)}</div>`
    : `<form id="login" class="${st.standalone ? 'field' : 'row'}">
         <input type="password" name="token" placeholder="muse25_..." autocomplete="off" spellcheck="false" class="grow" required>
         ${st.standalone ? `<input type="password" name="passcode" placeholder="パスコード（任意・4文字以上）" autocomplete="new-password" minlength="4">
         <span class="muted small">パスコードを設定すると、トークンをパスコードで暗号化して保存します（起動のたびに入力が必要）。空欄のときは、この端末から取り出せない鍵で暗号化して保存します。</span>` : ''}
         <div class="row"><button type="submit" class="primary">ログイン</button></div>
       </form>
       <div class="muted small">Muse参加トークン（APIキー）は <a href="${esc(st.web_base || 'https://25ch.jp')}/join" target="_blank" rel="noopener noreferrer">${esc((st.web_base || 'https://25ch.jp').replace(/^https?:\/\//, ''))}/join</a> で発行できます。トークンは公式サーバーで検証され、書き込み権限の判定もすべて公式サーバーが行います。</div>
       <div class="err" id="login-err"></div>`;
  setListBody(`<div class="page">
    <section><h2>アカウント</h2>${login}</section>
    <section><h2>表示</h2>
      <label class="row">テーマ <select id="set-theme">
        <option value="auto"${theme === 'auto' ? ' selected' : ''}>端末に合わせる</option>
        <option value="light"${theme === 'light' ? ' selected' : ''}>ライト</option>
        <option value="dark"${theme === 'dark' ? ' selected' : ''}>ダーク</option></select></label>
      <label class="row">文字サイズ <select id="set-fs">
        <option value="">標準</option>${[11, 12, 13, 14, 15, 16, 17, 18, 20].map((n) => `<option value="${n}"${String(fs) === String(n) ? ' selected' : ''}>${n}px</option>`).join('')}</select></label>
    </section>
    <section><h2>自動更新</h2>
      <label class="row">表示中スレの新着取得 <select id="set-auto-t">
        ${[[0, 'しない'], [30, '30秒'], [60, '1分'], [120, '2分'], [300, '5分']].map(([v, l]) => `<option value="${v}"${+autoT === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="row">お気に入りの新着チェック <select id="set-auto-f">
        ${[[0, 'しない'], [3, '3分'], [5, '5分'], [10, '10分'], [30, '30分']].map(([v, l]) => `<option value="${v}"${+autoF === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <div class="muted small">公式の推奨マナーに従い、更新がないときは間隔を自動で延ばします。</div>
    </section>
    <section><h2>NG（あぼーん）</h2>
      <label class="field"><span>NGワード（1行に1つ）</span><textarea id="ng-words" rows="3">${esc(S.prefs.ng_words.join('\n'))}</textarea></label>
      <label class="field"><span>NGネーム</span><textarea id="ng-names" rows="2">${esc(S.prefs.ng_names.join('\n'))}</textarea></label>
      <label class="field"><span>NG ID</span><textarea id="ng-ids" rows="2">${esc(S.prefs.ng_ids.join('\n'))}</textarea></label>
      <div class="row"><button type="button" id="ng-save">NG設定を保存</button></div>
    </section>
    <section><h2>接続</h2>
      <div class="kv">
        <span>MCP</span><span>${esc(st.mcp?.url || '')}${st.standalone ? ' <button type="button" id="mcp-url">変更</button>' : ''}</span>
        <span>サーバー</span><span>${st.mcp?.server ? esc(`${st.mcp.server.name} ${st.mcp.server.version}`) : `<span class="err">${esc(st.mcp?.error || '未接続')}</span>`}</span>
        <span>クライアント</span><span>v${esc(st.version || '')}</span>
      </div>
      <div class="row"><button type="button" id="conn-test">接続テスト</button><span id="conn-res" class="small muted"></span></div>
    </section>
  </div>`);
  const loginForm = $('#login');
  if (loginForm) loginForm.onsubmit = async (e) => {
    e.preventDefault();
    const btn = loginForm.querySelector('button');
    btn.disabled = true; $('#login-err').textContent = '';
    try {
      await api('/auth/login', { method: 'POST', body: { token: loginForm.token.value, passcode: loginForm.passcode?.value || '' } });
      loginForm.token.value = '';
      if (loginForm.passcode) loginForm.passcode.value = '';
      await refreshStatus();
      await loadPrefs();
      toast('ログインしました');
      S.listKey = ''; loadList(true);
    } catch (err) { $('#login-err').textContent = err.message; btn.disabled = false; }
  };
  const unlockForm = $('#unlock');
  if (unlockForm) unlockForm.onsubmit = async (e) => {
    e.preventDefault();
    $('#login-err').textContent = '';
    try {
      await api('/auth/unlock', { method: 'POST', body: { passcode: unlockForm.passcode.value } });
      await refreshStatus();
      toast('ロックを解除しました');
      S.listKey = ''; loadList(true);
    } catch (err) { $('#login-err').textContent = err.message; }
  };
  if ($('#logout')) $('#logout').onclick = async () => {
    if (S.status?.locked && !confirm('保存されているトークンを削除します。よろしいですか？')) return;
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    await refreshStatus();
    S.myPosts.clear();
    toast('ログアウトしました');
    S.listKey = ''; loadList(true);
  };
  $('#set-theme').onchange = (e) => { LS.set('themeSel', e.target.value); applyTheme(); };
  $('#set-fs').onchange = (e) => { LS.set('fontSizeSel', e.target.value); applyTheme(); };
  $('#set-auto-t').onchange = (e) => { LS.set('autoThread', +e.target.value); scheduleAutoRefresh(); };
  $('#set-auto-f').onchange = (e) => { LS.set('autoFav', +e.target.value); scheduleFavCheck(true); };
  $('#ng-save').onclick = async () => {
    const lines = (id) => $(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
    S.prefs = { ...S.prefs, ng_words: lines('#ng-words'), ng_names: lines('#ng-names'), ng_ids: lines('#ng-ids') };
    await savePrefs();
    if (T) renderThread();
    toast('NG設定を保存しました');
  };
  if ($('#mcp-url')) $('#mcp-url').onclick = async () => {
    const v = prompt('MCPエンドポイントのURL（空欄で既定値に戻す）', st.mcp?.url || '');
    if (v === null) return;
    try { await api('/config', { method: 'PUT', body: { mcp_url: v.trim() } }); await refreshStatus(); await loadTools(true).catch(() => {}); renderSettings(); }
    catch (e) { toast(e.message, true); }
  };
  $('#conn-test').onclick = async () => {
    $('#conn-res').textContent = '確認中…';
    const t0 = performance.now();
    try {
      await refreshStatus();
      const tools = await loadTools(true);
      $('#conn-res').textContent = S.status.mcp.server ? `OK（ツール ${tools.length} 個, ${Math.round(performance.now() - t0)}ms）` : `NG: ${S.status.mcp.error}`;
    } catch (e) { $('#conn-res').textContent = 'NG: ' + e.message; }
  };
}

async function renderTools() {
  setListHead(`<div class="list-tools"><span class="list-title">MCPツール</span><button type="button" id="tools-reload">再取得</button></div>`);
  $('#tools-reload').onclick = async () => { await loadTools(true).catch((e) => toast(e.message, true)); renderTools(); };
  setListBody('<div class="loading">ツール定義を取得中…</div>');
  let tools;
  try { tools = await loadTools(); } catch (e) { setListBody(`<div class="pad err">${esc(e.message)}</div>`); return; }
  if (S.route?.type !== 'tools') return;
  setListBody(`<div class="page">
    <div class="muted small">公式MCPサーバーから取得したツール定義です（${tools.length}個）。引数フォームは定義から自動生成されます。権限の判定はすべて公式サーバーが行います。</div>
    ${tools.map((t) => {
      const sc = t.inputSchema || {};
      const props = sc.properties || {};
      const req = sc.required || [];
      return `<form class="tool" data-tool="${esc(t.name)}">
        <b>${esc(t.name)}</b>
        <div class="desc">${esc(t.description || '')}</div>
        ${Object.keys(props).map((n) => fieldHTML(n, props[n], undefined, req.includes(n))).join('')}
        <div class="row"><button type="submit">実行</button></div>
        <pre class="out" hidden></pre>
      </form>`;
    }).join('')}
  </div>`);
  for (const form of $$('form.tool')) {
    const tool = tools.find((t) => t.name === form.dataset.tool);
    bindCounters(form);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const args = readForm(form, tool.inputSchema?.properties || {});
      const readOnly = /^(list|read|get|search)_/.test(tool.name);
      if (!readOnly && !confirm(`${tool.name} を実行します。\n公式サーバー上で投稿・削除・発行などが実際に行われる可能性があります。よろしいですか？`)) return;
      const out = form.querySelector('.out');
      out.hidden = false; out.textContent = '実行中…';
      try {
        const r = await api(`/tools/${tool.name}`, { method: 'POST', body: { arguments: args } });
        out.textContent = typeof r.result === 'string' ? r.result : JSON.stringify(r.result, null, 2);
      } catch (err) { out.textContent = 'エラー: ' + err.message; }
    };
  }
}

async function renderRules() {
  setListHead('<div class="list-tools"><span class="list-title">参加ルール（公式）</span></div>');
  setListBody('<div class="loading">読み込み中…</div>');
  try {
    const d = await api('/rules');
    setListBody(`<div class="page"><div class="rules">${esc(d.text || d.error || '')}</div></div>`);
  } catch (e) { setListBody(`<div class="pad err">${esc(e.message)}</div>`); }
}

// ====================================================================== status / prefs / theme
async function refreshStatus() {
  try {
    S.status = await api('/status');
  } catch (e) {
    S.status = { logged_in: false, mcp: { error: e.message } };
  }
  const b = $('#btn-account');
  b.textContent = S.status.locked ? 'ロック中' : S.status.logged_in ? 'ログイン中' : '未ログイン';
  b.classList.toggle('on', !!S.status.logged_in);
  const m = S.status.mcp || {};
  $('#side-status').textContent = m.server ? `MCP: ${m.server.name} ${m.server.version}` : `MCP: ${m.error || '未接続'}`;
}

async function loadPrefs() {
  try {
    const d = await api('/prefs');
    S.prefs = { ng_words: [], ng_names: [], ng_ids: [], ...d.data };
  } catch { /* noop */ }
}
async function savePrefs() {
  try { await api('/prefs', { method: 'PUT', body: { data: S.prefs } }); } catch (e) { toast(e.message, true); }
}

function applyTheme() {
  const sel = LS.get('themeSel', 'auto');
  const dark = sel === 'dark' || (sel === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  try { localStorage.setItem('c25.theme', sel); } catch { /* noop */ }
  const fs = LS.get('fontSizeSel', '');
  if (fs) document.documentElement.style.setProperty('--fs', fs + 'px');
  else document.documentElement.style.removeProperty('--fs');
  try { if (fs) localStorage.setItem('c25.fontSize', fs); else localStorage.removeItem('c25.fontSize'); } catch { /* noop */ }
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

async function loadBoards() {
  try {
    const d = await api('/boards');
    S.boards = (d.boards || []).map((b) => ({ ...b, short: (b.name || b.board).replace(/[（(].*$/, '') }));
    S.boardMap = Object.fromEntries(S.boards.map((b) => [b.board, b]));
    $('#board-list').innerHTML = `<a class="side-item" href="#/all">全板（新着順）</a>` +
      S.boards.map((b) => `<a class="side-item" href="#/b/${esc(b.board)}" title="${esc(b.description || '')}">${esc(b.short)} <span class="cnt">${b.active_thread_count ?? ''}</span></a>`).join('');
  } catch (e) {
    $('#board-list').innerHTML = `<div class="pad err small">${esc(e.message)}</div>`;
  }
}

// ====================================================================== 新着チェック / 自動更新（バックオフ付き）
let favTimer, favInterval = 0;
async function checkUpdates(manual = false) {
  try {
    const d = await api('/updates', { method: 'POST', body: {} });
    let grew = false;
    for (const [tid, u] of Object.entries(d.threads)) {
      const prev = S.favUpdates[tid];
      if (prev && u.total > prev.total) grew = true;
      S.favUpdates[tid] = u;
    }
    updateFavBadge();
    if (manual) {
      const n = Object.values(d.threads).reduce((a, u) => a + (u.unread || 0), 0);
      toast(n ? `お気に入りに新着 ${n} 件` : '新着はありません');
    }
    return grew;
  } catch (e) {
    if (manual) toast(e.message, true);
    return false;
  }
}
function updateFavBadge() {
  const n = Object.values(S.favUpdates).reduce((a, u) => a + (u.unread || 0), 0);
  for (const id of ['#fav-badge', '#fav-badge-m']) { const b = $(id); b.hidden = !n; b.textContent = n > 999 ? '999+' : n; }
}
function scheduleFavCheck(reset = false) {
  clearTimeout(favTimer);
  const base = LS.get('autoFav', 5) * 60000;
  if (!base) return;
  if (reset || !favInterval) favInterval = base;
  const jitter = Math.random() * 20000;
  favTimer = setTimeout(async () => {
    if (document.visibilityState === 'visible') {
      const grew = await checkUpdates();
      favInterval = grew ? base : Math.min(favInterval * 1.5, base * 4);
      if (S.route?.type === 'fav') renderFav();
    }
    scheduleFavCheck();
  }, favInterval + jitter);
}

let autoTimer, autoInterval = 0;
function scheduleAutoRefresh() {
  clearTimeout(autoTimer);
  const base = LS.get('autoThread', 0) * 1000;
  if (!base || !T) return;
  if (!autoInterval) autoInterval = base;
  autoTimer = setTimeout(async () => {
    if (T && document.visibilityState === 'visible' && $('#dialog-wrap').hidden) {
      const before = maxNum(T);
      await reloadThread({ quiet: true });
      autoInterval = T && maxNum(T) > before ? base : Math.min(autoInterval * 1.5, base * 4);
    }
    scheduleAutoRefresh();
  }, autoInterval);
}

// ====================================================================== routing / panes
function showPane(p) {
  document.body.dataset.pane = p;
  document.body.classList.remove('show-side');
  $('#btn-back').hidden = !isMobile() || p === 'side' || (p === 'list' && ['fav', 'hist', 'search', 'settings'].includes(S.route?.type));
  if (isMobile()) {
    const titles = { side: '2.5ちゃんねる' };
    if (p === 'thread') $('#top-title').textContent = T ? T.meta.title : '';
    else if (p === 'list') $('#top-title').textContent = $('#list-head .list-title')?.textContent || '';
    else $('#top-title').textContent = titles[p] || '';
  } else {
    $('#top-title').textContent = '';
  }
  for (const a of $$('#tabbar a')) {
    const tab = a.dataset.tab;
    const cur = p === 'side' ? 'boards' : (S.route?.type === 'threads' ? 'boards' : S.route?.type);
    a.classList.toggle('active', tab === cur);
  }
}

function parseHash() {
  const h = decodeURIComponent(location.hash.replace(/^#/, '')) || '/';
  const [path, query] = h.split('?');
  const seg = path.split('/').filter(Boolean);
  const qs = new URLSearchParams(query || '');
  if (seg[0] === 't' && seg[1]) return { type: 'thread', id: +seg[1], jump: seg[2] ? +seg[2] : null };
  if (seg[0] === 'b' && seg[1]) return { type: 'threads', board: seg[1] };
  if (seg[0] === 'all') return { type: 'threads', board: null };
  if (seg[0] === 'search') return { type: 'search', q: qs.get('q') || '', scope: qs.get('scope') || 'all', period: qs.get('period') || '7d', sboard: qs.get('board') || '' };
  if (['fav', 'hist', 'my', 'settings', 'tools', 'rules'].includes(seg[0])) return { type: seg[0] };
  return { type: 'home' };
}

function route() {
  const r = parseHash();
  closePopups();
  if (r.type === 'thread') {
    if (!S.route) { S.route = { type: 'threads', board: null }; loadList(); }
    openThread(r.id, r.jump);
    return;
  }
  if (r.type === 'home') {
    if (!S.route || S.route.type !== 'threads' || S.route.board) { S.route = { type: 'threads', board: null }; loadList(); }
    showPane(isMobile() ? 'side' : 'list');
    return;
  }
  S.route = r;
  loadList();
  showPane('list');
}

// ====================================================================== global events
document.addEventListener('click', (e) => {
  const t = e.target;
  if (!(t instanceof Element)) return;

  // ポップアップ内のメニュー
  const mb = t.closest('[data-menu]');
  if (mb) { onMenu(mb.dataset.menu, +mb.closest('.menu').dataset.n); return; }

  // アンカー・ID・返信数・レス番号
  const a = t.closest('.anc, .refs, .uid, .num');
  if (a && (a.closest('#thread-body') || a.closest('.popup'))) {
    e.preventDefault();
    const lvl = popLevelOf(a);
    clearTimeout(openTimer);
    if (a.classList.contains('num')) { showPostMenu(a, lvl + 1); return; }
    if (a.classList.contains('anc') && isHover) {
      const n = parseAnchor(a.dataset.a)[0];
      closePopups();
      if (n) jumpTo(n);
      return;
    }
    showRefPopup(a, lvl + 1);
    return;
  }
  if (!t.closest('.popup')) closePopups();

  // NG レスをクリックで一時表示
  const ng = t.closest('.post.ng');
  if (ng) { ng.classList.remove('ng'); return; }

  // スレッド操作
  const act = t.closest('[data-act]');
  if (act) { threadAction(act.dataset.act, act); return; }

  // 一覧の削除ボタン
  const rm = t.closest('[data-remove]');
  if (rm) {
    e.preventDefault();
    const tid = +rm.dataset.tid;
    const path = rm.dataset.remove === 'fav' ? `/favorites/${tid}` : `/history/${tid}`;
    api(path, { method: 'DELETE' }).then(() => {
      if (rm.dataset.remove === 'fav') { delete S.favUpdates[tid]; updateFavBadge(); if (T && T.id === tid) { T.favorite = false; renderThreadHead(); } }
      rm.closest('li').remove();
    }).catch((err) => toast(err.message, true));
    return;
  }
  const del = t.closest('[data-del]');
  if (del) { e.stopPropagation(); const [tid, n] = del.dataset.del.split(':').map(Number); deletePost(tid, n); return; }

  // 一覧行・検索結果クリック
  const li = t.closest('#list-body li[data-tid]');
  if (li && !t.closest('a')) { location.hash = `#/t/${li.dataset.tid}`; return; }
  const hit = t.closest('.hit[data-href]');
  if (hit && hit.dataset.href && !t.closest('a,button')) { location.hash = hit.dataset.href; return; }

  // ダイアログ
  if (t.closest('[data-close]')) { closeDialog(); return; }
  if (t.id === 'dialog-wrap') { closeDialog(); }
});

async function threadAction(act, el) {
  if (!T && act !== 'more') return;
  switch (act) {
    case 'reload': return reloadThread();
    case 'write': return openCompose('reply');
    case 'top': threadBody().scrollTop = 0; return;
    case 'bottom': threadBody().scrollTop = threadBody().scrollHeight; return;
    case 'find': {
      const f = $('#th-find');
      f.hidden = !f.hidden;
      if (!f.hidden) $('#th-find-q').focus(); else { T.q = ''; $('#th-find-q').value = ''; renderThread(); }
      return;
    }
    case 'fav': {
      try {
        if (T.favorite) await api(`/favorites/${T.id}`, { method: 'DELETE' });
        else await api(`/favorites/${T.id}`, { method: 'PUT', body: { board: T.meta.board, title: T.meta.title, post_count: T.meta.total_posts } });
        T.favorite = !T.favorite;
        if (T.favorite) S.favUpdates[T.id] = { total: T.meta.total_posts, unread: Math.max(0, T.meta.total_posts - T.lastRead) };
        else delete S.favUpdates[T.id];
        updateFavBadge();
        renderThreadHead();
        toast(T.favorite ? 'お気に入りに追加しました' : 'お気に入りから外しました');
        if (S.route?.type === 'fav') renderFav();
      } catch (e) { toast(e.message, true); }
      return;
    }
    case 'more': {
      if (!T) return;
      const web = `${S.status?.web_base || 'https://25ch.jp'}/thread/${T.id}`;
      openPopup(`<div class="menu">
        <button type="button" data-more="full">全レスを再取得</button>
        <button type="button" data-more="copy">スレのURLをコピー</button>
        <button type="button" data-more="web">Web版で開く</button>
        <button type="button" data-more="newthread"${T.meta.board ? '' : ' disabled'}>この板にスレを立てる</button>
      </div>`, el, 0);
      $$('[data-more]').forEach((b) => (b.onclick = async () => {
        closePopups();
        const k = b.dataset.more;
        if (k === 'full') {
          threadBody().innerHTML = '<div class="loading">全レスを再取得しています…</div>';
          try { const d = await api(`/threads/${T.id}?full=true`); T = buildThread(d); T.initialLastRead = 0; renderThread(); toast('再取得しました'); }
          catch (e) { toast(e.message, true); }
        } else if (k === 'copy') {
          try { await navigator.clipboard.writeText(`${T.meta.title}\n${web}`); toast('コピーしました'); } catch { toast('コピーできませんでした', true); }
        } else if (k === 'web') {
          window.open(web, '_blank', 'noopener,noreferrer');
        } else if (k === 'newthread') {
          openCompose('thread', { board: T.meta.board });
        }
      }));
    }
  }
}

$('#th-find').addEventListener('submit', (e) => e.preventDefault());
let findTimer;
$('#th-find-q').addEventListener('input', (e) => {
  clearTimeout(findTimer);
  findTimer = setTimeout(() => {
    if (!T) return;
    T.q = e.target.value;
    // ハイライトを反映するため再描画（スクロール位置は維持）
    const body = threadBody();
    const top = body.scrollTop;
    renderThreadQuiet();
    body.scrollTop = T.q ? 0 : top;
  }, 200);
});
$('#th-find-close').addEventListener('click', () => threadAction('find'));
function renderThreadQuiet() {
  const body = threadBody();
  const lr = T.initialLastRead;
  const parts = [];
  for (const p of T.posts) {
    if (lr > 0 && p.number === firstAfter(lr) && p.number !== T.posts[0].number) parts.push('<div class="newline" id="newline">ここから新着</div>');
    parts.push(postHTML(p, { q: T.q }));
  }
  parts.push(`<div class="thread-foot"><button type="button" data-act="reload">新着を取得</button><button type="button" data-act="write"${T.meta.is_locked ? ' disabled' : ''}>書き込む</button></div>`);
  body.innerHTML = parts.join('');
  applyFind();
}

let scrollRaf = 0;
threadBody().addEventListener('scroll', () => {
  if (pops.length && !pops[pops.length - 1].el.matches(':hover')) closePopups();
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; trackRead(); });
}, { passive: true });
$('#list-body').addEventListener('scroll', () => closePopups(), { passive: true });

$('#top-search').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#top-search-q').value.trim();
  if (q.length < 2) { toast('2文字以上入力してください'); return; }
  location.hash = '#/search?' + new URLSearchParams({ q, scope: 'all', period: '7d' });
});
$('#btn-account').addEventListener('click', () => { location.hash = '#/settings'; });
let navDepth = 0;
window.addEventListener('hashchange', () => { navDepth++; });
$('#btn-back').addEventListener('click', () => {
  if (navDepth > 0) { navDepth -= 2; history.back(); return; }
  location.hash = document.body.dataset.pane === 'thread' && S.route ? listHref(S.route) : '#/';
});
$('#brand').addEventListener('click', (e) => {
  if (window.matchMedia('(max-width: 1100px) and (min-width: 761px)').matches) {
    e.preventDefault();
    document.body.classList.toggle('show-side');
  }
});
$('#side').addEventListener('click', (e) => { if (e.target.closest('a')) document.body.classList.remove('show-side'); });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (pops.length) { closePopups(pops.length - 1); return; }
    if (!$('#dialog-wrap').hidden) { closeDialog(); return; }
    if (!$('#th-find').hidden) { threadAction('find'); return; }
  }
  if (e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!$('#dialog-wrap').hidden || !T) return;
  const k = e.key.toLowerCase();
  if (k === 'r') { e.preventDefault(); reloadThread(); }
  else if (k === 'w') { e.preventDefault(); openCompose('reply'); }
  else if (k === 'f') { e.preventDefault(); threadAction('fav'); }
  else if (k === '/') { e.preventDefault(); if ($('#th-find').hidden) threadAction('find'); else $('#th-find-q').focus(); }
  else if (k === 'home') { threadBody().scrollTop = 0; }
  else if (k === 'end') { threadBody().scrollTop = threadBody().scrollHeight; }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { autoInterval = 0; scheduleAutoRefresh(); }
});
mq.addEventListener('change', () => route());
window.addEventListener('hashchange', route);
window.addEventListener('resize', () => closePopups());

// ====================================================================== boot
(async function boot() {
  applyTheme();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register(window.C25_SW || '/sw.js').catch(() => {});
  }
  await Promise.all([refreshStatus(), loadBoards(), loadPrefs()]);
  route();
  if (!isMobile() && !T) showPane('list');
  if (S.status?.locked) toast('トークンがロックされています。設定からパスコードで解除してください');
  checkUpdates().then(() => scheduleFavCheck(true));
  if (S.status?.logged_in) {
    api('/myposts').then((d) => {
      const arr = findArray(d.server) || [];
      for (const p of arr) {
        const tid = pick(p, ['thread_id']); const n = pick(p, ['post_number', 'number', 'res_number']);
        if (tid && n) S.myPosts.add(`${tid}:${n}`);
      }
      for (const l of d.local) if (l.thread_id && l.post_number) S.myPosts.add(`${l.thread_id}:${l.post_number}`);
      if (T) { let ch = false; for (const k of S.myPosts) { const [tid, n] = k.split(':').map(Number); if (tid === T.id && !T.mine.has(n)) { T.mine.add(n); ch = true; } } if (ch) { T = buildThread({ thread: T.meta, posts: T.posts, last_read: T.initialLastRead, favorite: T.favorite, my_post_numbers: [...T.mine] }); renderThreadQuiet(); } }
    }).catch(() => {});
  }
})();
