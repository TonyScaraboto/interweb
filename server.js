// interweb — backend: Express + WebSocket, com autenticação via Supabase
require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createClient } = require('@supabase/supabase-js');
const webpush = require('web-push');

const { SUPABASE_URL, SUPABASE_ANON_KEY, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('Faltam SUPABASE_URL e SUPABASE_ANON_KEY. Copie .env.example para .env e preencha.');
  process.exit(1);
}

const PORT = process.env.PORT || 3000;
const RECENT_LIMIT = 20;
const OLDER_LIMIT = 40;
const MAX_TEXT = 500;
const MAX_SEAL = 8000;
const AUTH_TIMEOUT_MS = 10000;
const MAX_PAYLOAD = 32 * 1024;
const MAX_CONNECTIONS = 200;
const MAX_SOCKETS_PER_USER = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PACE_MS = { search: 400, friend_request: 500, friend_respond: 500, open: 300, hide: 300, group_create: 1000, group_leave: 500, library: 500, thread_search: 400, block: 500, unblock: 500, clear: 1000, key: 1000, retention: 1000, avatar: 1500 };
const RETENTION_CHOICES = [7, 14, 30, 90, 180, 365];
const DAY_MS = 24 * 60 * 60 * 1000;
const validRetention = (value) => (RETENTION_CHOICES.includes(Number(value)) ? Number(value) : null);
const tighterRetention = (a, b) => (!a ? (b || null) : (!b ? a : Math.min(a, b)));

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const app = express();
app.disable('x-powered-by');

const supabaseOrigin = new URL(SUPABASE_URL).origin;
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self' ${supabaseOrigin} ws: wss:`,
    'img-src \'self\' data: blob: https://*.supabase.co',
    'media-src \'self\' blob: https://*.supabase.co',
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; '));
  next();
});

// A URL e a chave "anon" são públicas por design; o frontend precisa delas.
app.get('/config.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/javascript').send(
    `window.INTERWEB_CONFIG = ${JSON.stringify({ url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY, vapidKey: VAPID_PUBLIC_KEY || '' })};`
  );
});
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith(`${path.sep}index.html`) || filePath.endsWith(`${path.sep}sw.js`)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD });

const users = new Map(); // ws -> { id, name, token, db, social }
const signedIn = new Map(); // id -> user, só sai no botão Sair

const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const send = (ws, data) => { if (ws.readyState === 1) ws.send(JSON.stringify(data)); };

function limited(ws, type) {
  const now = Date.now();
  if (!ws.pace) ws.pace = {};
  if (now - (ws.pace[type] || 0) < PACE_MS[type]) {
    if (now - (ws.paceNotice || 0) > 1000) {
      ws.paceNotice = now;
      send(ws, { type: 'notice', text: 'Espere um instante e tente de novo.' });
    }
    return true;
  }
  ws.pace[type] = now;
  return false;
}

function userClient(token) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function socketsOf(id) {
  const list = [];
  for (const [sock, u] of users) if (u.id === id) list.push(sock);
  return list;
}

function sendTo(id, data) {
  const raw = JSON.stringify(data);
  for (const sock of socketsOf(id)) if (sock.readyState === 1) sock.send(raw);
}

const stillOnline = (id) => signedIn.has(id);

const pushEnabled = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (pushEnabled) {
  webpush.setVapidDetails(VAPID_SUBJECT || 'https://interweb-irqf.onrender.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

function previewBody(kind, body) {
  if (kind === 'image') return 'Foto';
  if (kind === 'audio') return 'Áudio';
  if (kind === 'video') return 'Vídeo';
  if (typeof body === 'string' && body.startsWith('e2e1.')) return 'Mensagem protegida';
  return body;
}

function takeBody(text) {
  if (typeof text !== 'string') return '';
  if (!text.startsWith('e2e1.')) return clean(text, MAX_TEXT);
  if (text.length < 12 || text.length > MAX_SEAL) return '';
  try {
    const data = JSON.parse(text.slice(5));
    if (!data || typeof data.iv !== 'string' || typeof data.c !== 'string' || !data.w || typeof data.w !== 'object') return '';
    return text;
  } catch {
    return '';
  }
}

function validAvatar(value) {
  return typeof value === 'string' && value.startsWith('data:image/jpeg;base64,') && value.length >= 32 && value.length <= 28000
    ? value
    : '';
}

async function loadPeople(db, ids) {
  const names = new Map();
  const keys = new Map();
  const avatars = new Map();
  if (!ids.length) return { names, keys, avatars };
  let { data, error } = await db.from('profiles').select('id, username, public_key, avatar').in('id', ids);
  if (error && missingColumn(error)) {
    ({ data, error } = await db.from('profiles').select('id, username, public_key').in('id', ids));
  }
  if (error && missingColumn(error)) {
    ({ data, error } = await db.from('profiles').select('id, username').in('id', ids));
  }
  if (error) throw error;
  for (const person of data || []) {
    names.set(person.id, person.username);
    if (person.public_key) keys.set(person.id, person.public_key);
    const photo = validAvatar(person.avatar);
    if (photo) avatars.set(person.id, photo);
  }
  return { names, keys, avatars };
}

async function saveAvatar(user, data) {
  const photo = data ? validAvatar(data) : '';
  if (data && !photo) {
    sendTo(user.id, { type: 'notice', text: 'Escolha uma foto menor. Ela é reduzida antes de salvar.' });
    return;
  }
  const { error } = await user.db.from('profiles').update({ avatar: photo || null }).eq('id', user.id);
  if (error && missingColumn(error)) {
    sendTo(user.id, { type: 'notice', text: 'Para a foto de perfil, rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
    return;
  }
  if (error && !/jwt/i.test(`${error.code || ''} ${error.message || ''}`)) throw error;
  user.avatar = photo;
  sendTo(user.id, { type: 'avatar', avatar: photo });
  try {
    await refreshFriends(user);
  } catch (err) {
    console.error('avatar', err?.message || err);
  }
}

async function savePublicKey(ws, user, key) {
  if (!key || typeof key !== 'object' || key.d) return;
  if (key.kty !== 'EC' || key.crv !== 'P-256' || typeof key.x !== 'string' || typeof key.y !== 'string') return;
  if (key.x.length > 80 || key.y.length > 80) return;
  const stored = JSON.stringify({ kty: 'EC', crv: 'P-256', x: key.x, y: key.y });
  const { error } = await user.db.from('profiles').update({ public_key: stored }).eq('id', user.id);
  if (error) {
    if (missingColumn(error)) {
      if (!ws.warnedKey) {
        ws.warnedKey = true;
        send(ws, { type: 'notice', text: 'Para proteger as mensagens, rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
      }
      return;
    }
    throw error;
  }
  await refreshFriends(user);
}

async function savePushSubscription(user, data) {
  const endpoint = typeof data.endpoint === 'string' ? data.endpoint.trim() : '';
  const p256dh = typeof data.p256dh === 'string' ? data.p256dh.trim() : '';
  const authKey = typeof data.auth === 'string' ? data.auth.trim() : '';
  if (!endpoint.startsWith('https://') || endpoint.length > 2000 || !p256dh || p256dh.length > 255 || !authKey || authKey.length > 255) {
    return { ok: false };
  }
  const row = { user_id: user.id, endpoint, p256dh, auth: authKey };
  let { error } = await user.db.from('push_subscriptions').upsert(row, { onConflict: 'endpoint' });
  if (error && (error.code === '42P10' || /on conflict|unique or exclusion/i.test(error.message || ''))) {
    ({ error } = await user.db.from('push_subscriptions').insert(row));
    if (error && error.code === '23505') {
      ({ error } = await user.db.from('push_subscriptions').update({ p256dh, auth: authKey }).eq('endpoint', endpoint).eq('user_id', user.id));
    }
  }
  if (error) {
    console.error('push save', error.code || '', error.message || error);
    return { ok: false, missing: isMissing(error) };
  }
  return { ok: true };
}

async function pushOffline(user, otherId, notice) {
  if (!pushEnabled) return;
  try {
    const { data, error } = await user.db.rpc('friend_push_subscriptions', { other_id: otherId });
    if (error || !Array.isArray(data) || !data.length) return;
    await Promise.all(data.map(async (row) => {
      if (!row?.endpoint || !row.p256dh || !row.auth) return;
      try {
        await webpush.sendNotification(
          { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
          JSON.stringify(notice),
          { TTL: 60 * 60 * 12 },
        );
      } catch (err) {
        const code = err && err.statusCode;
        if (code !== 404 && code !== 410) console.error('push send', code || '', err && err.message ? err.message : err);
      }
    }));
  } catch (err) {
    console.error('push', err && err.message ? err.message : err);
  }
}

function isMissing(error) {
  return error?.code === '42P01'
    || error?.code === 'PGRST204'
    || /schema cache|could not find the table|could not find the|relation/i.test(error?.message || '');
}

function fail(ws, error) {
  console.error(error?.code || '', error?.message || error);
  send(ws, {
    type: 'notice',
    text: isMissing(error)
      ? 'Falta criar as tabelas no Supabase. Rode o arquivo supabase/schema.sql no SQL Editor.'
      : 'Não foi possível concluir. Tente de novo.',
  });
}

function missingColumn(error) {
  return error?.code === '42703' || error?.code === 'PGRST204';
}

async function recentMessages(db, id) {
  const full = await db
    .from('direct_messages')
    .select('id, sender, recipient, kind, created_at')
    .or(`sender.eq.${id},recipient.eq.${id}`)
    .order('created_at', { ascending: false })
    .limit(120);
  if (!full.error) return full.data || [];
  if (!missingColumn(full.error)) throw full.error;
  const plain = await db
    .from('direct_messages')
    .select('id, sender, recipient, created_at')
    .or(`sender.eq.${id},recipient.eq.${id}`)
    .order('created_at', { ascending: false })
    .limit(120);
  if (plain.error) throw plain.error;
  return (plain.data || []).map((row) => ({ ...row, kind: 'text' }));
}

async function textBodies(db, table, rows) {
  const ids = rows.filter((row) => !row.kind || row.kind === 'text').map((row) => row.id);
  const bodies = new Map();
  if (!ids.length) return bodies;
  const { data, error } = await db.from(table).select('id, body').in('id', ids);
  if (error) {
    if (missingColumn(error) || isMissing(error)) return bodies;
    throw error;
  }
  for (const row of data || []) bodies.set(row.id, row.body || '');
  return bodies;
}

async function ensureProfile(db, user) {
  let rowQuery = await db.from('profiles').select('username, retention_days, avatar').eq('id', user.id).maybeSingle();
  if (rowQuery.error && missingColumn(rowQuery.error)) {
    rowQuery = await db.from('profiles').select('username, retention_days').eq('id', user.id).maybeSingle();
  }
  if (rowQuery.error && missingColumn(rowQuery.error)) {
    rowQuery = await db.from('profiles').select('username').eq('id', user.id).maybeSingle();
  }
  const { data: row, error } = rowQuery;
  if (error) throw error;
  if (row) {
    user.name = row.username;
    user.retentionDays = validRetention(row.retention_days);
    user.avatar = validAvatar(row.avatar);
    return;
  }
  user.retentionDays = null;
  const base = user.name.slice(0, 20) || 'usuario';
  for (let n = 0; n < 30; n++) {
    const username = n === 0 ? base : `${base.slice(0, 17)}${n + 1}`;
    const { error: insErr } = await db.from('profiles').insert({ id: user.id, username });
    if (!insErr) {
      user.name = username;
      return;
    }
    if (insErr.code !== '23505') throw insErr;
    const { data: again } = await db.from('profiles').select('username').eq('id', user.id).maybeSingle();
    if (again) {
      user.name = again.username;
      return;
    }
  }
  throw new Error('apelido');
}

async function rosterCore(db, id) {
  const { data: links, error } = await db
    .from('friendships')
    .select('requester, addressee, status')
    .or(`requester.eq.${id},addressee.eq.${id}`);
  if (error) throw error;
  const otherIds = [...new Set((links || []).map((l) => (l.requester === id ? l.addressee : l.requester)))];
  const { names, keys, avatars } = await loadPeople(db, otherIds);
  const friends = [];
  const incoming = [];
  const outgoing = [];
  for (const link of links || []) {
    const other = link.requester === id ? link.addressee : link.requester;
    const item = { id: other, username: names.get(other) || 'usuário', preview: '', previewAt: 0, publicKey: keys.get(other) || '', avatar: avatars.get(other) || '' };
    if (link.status === 'accepted') friends.push(item);
    else if (link.addressee === id) incoming.push(item);
    else outgoing.push(item);
  }
  friends.sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  incoming.sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  return { friends, incoming, outgoing };
}

async function attachPreviews(db, id, friends) {
  if (!friends.length) return;
  const [hidden, recent] = await Promise.all([
    hiddenIds(db, id),
    recentMessages(db, id),
  ]);
  const hits = [];
  for (const friend of friends) {
    const hit = recent.find((m) => {
      const other = m.sender === id ? m.recipient : m.sender;
      return other === friend.id && !hidden.has(m.id);
    });
    if (hit) hits.push(hit);
  }
  const bodies = await textBodies(db, 'direct_messages', hits);
  for (const friend of friends) {
    const hit = hits.find((m) => {
      const other = m.sender === id ? m.recipient : m.sender;
      return other === friend.id;
    });
    friend.preview = hit ? mediaLabel({ ...hit, body: bodies.get(hit.id) || '' }) : '';
    friend.previewAt = hit ? Date.parse(hit.created_at) : 0;
  }
  friends.sort((a, b) => (b.previewAt - a.previewAt) || a.username.localeCompare(b.username, 'pt-BR'));
}

async function hiddenIds(db, id) {
  const { data, error } = await db.from('message_hides').select('message_id').eq('user_id', id);
  if (error) {
    if (isMissing(error)) return new Set();
    throw error;
  }
  return new Set((data || []).map((row) => row.message_id));
}

const MEDIA_EXT = {
  image: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
  audio: ['webm', 'mp3', 'm4a', 'mp4', 'ogg', 'wav', 'aac'],
  video: ['mp4', 'webm', 'mov'],
};

function mediaLabel(row) {
  if (row.kind === 'image') return 'Foto';
  if (row.kind === 'audio') return 'Áudio';
  if (row.kind === 'video') return 'Vídeo';
  if (typeof row.body === 'string' && row.body.startsWith('e2e1.')) return 'Mensagem protegida';
  return row.body || '';
}

function validMediaPath(userId, kind, mediaPath) {
  if (typeof mediaPath !== 'string' || !MEDIA_EXT[kind]) return false;
  const match = /^([0-9a-f-]{36})\/([0-9a-f-]{36})\.([a-z0-9]+)$/i.exec(mediaPath);
  return !!match && match[1] === userId && MEDIA_EXT[kind].includes(match[3].toLowerCase());
}

async function signMany(db, paths) {
  const unique = [...new Set(paths.filter(Boolean))];
  const signed = new Map();
  if (!unique.length) return signed;
  const { data, error } = await db.storage.from('chat-media').createSignedUrls(unique, 1800);
  if (error || !Array.isArray(data)) {
    await Promise.all(unique.map(async (path) => {
      const url = await signMedia(db, path);
      if (url) signed.set(path, url);
    }));
    return signed;
  }
  for (const item of data) {
    const url = item && (item.signedUrl || item.signedURL);
    if (item?.path && url) signed.set(item.path, url);
  }
  return signed;
}

async function signMedia(db, mediaPath) {
  if (!mediaPath) return '';
  const { data, error } = await db.storage.from('chat-media').createSignedUrl(mediaPath, 1800);
  if (error || !data?.signedUrl) return '';
  return data.signedUrl;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mediaArrived(db, mediaPath) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await signMedia(db, mediaPath)) return true;
    await wait(200 * (attempt + 1));
  }
  return false;
}

async function deliverMessage(user, otherId, message) {
  const peer = [...users.values()].find((u) => u.id === otherId);
  const mine = { ...message, mediaUrl: '' };
  delete mine.mediaPath;
  if (!message.mediaPath) {
    sendTo(user.id, mine);
    if (peer) sendTo(otherId, { ...mine });
    return;
  }
  sendTo(user.id, mine);
  const [mineUrl, theirUrl] = await Promise.all([
    signMedia(user.db, message.mediaPath),
    peer ? signMedia(peer.db, message.mediaPath) : '',
  ]);
  if (mineUrl) sendTo(user.id, { type: 'media', with: otherId, urls: [{ id: message.id, mediaUrl: mineUrl }] });
  if (!peer) return;
  const theirs = { ...message, mediaUrl: theirUrl };
  delete theirs.mediaPath;
  sendTo(otherId, theirs);
}

async function markConnected(user, connected) {
  const { error } = await user.db.from('profiles').update({ connected }).eq('id', user.id);
  if (error && error.code !== '42703' && error.code !== 'PGRST204') console.error('connected', error.message || error);
}

async function accountConnected(db, ids) {
  if (!ids.length) return new Set();
  const { data, error } = await db.from('profiles').select('id, connected').in('id', ids);
  if (error) {
    if (error.code === '42703' || error.code === 'PGRST204') return null;
    throw error;
  }
  return new Set((data || []).filter((row) => row.connected !== false).map((row) => row.id));
}

function rosterPayload(user, linked, previews) {
  const social = user.social || { friends: [], incoming: [], outgoing: [] };
  const online = (linked
    ? social.friends.filter((friend) => linked.has(friend.id))
    : social.friends.filter((friend) => stillOnline(friend.id))
  ).map((friend) => friend.id);
  return {
    type: 'roster',
    friends: social.friends,
    incoming: social.incoming,
    outgoing: social.outgoing.map((p) => p.id),
    online,
    groups: social.groups || [],
    blocked: social.blocked || [],
    previews: !!previews,
  };
}

async function publishRoster(user) {
  const gen = (user.rosterGen = (user.rosterGen || 0) + 1);
  const [social, groups, blocked] = await Promise.all([
    rosterCore(user.db, user.id),
    loadGroups(user.db, user.id),
    loadBlocked(user.db, user.id),
  ]);
  if (user.rosterGen !== gen) return 0;
  social.groups = groups;
  social.blocked = blocked;
  user.social = social;
  sendTo(user.id, rosterPayload(user, null, false));
  return gen;
}

async function enrichRoster(user, gen) {
  if (!gen || !user.social || user.rosterGen !== gen) return;
  await Promise.all([
    attachPreviews(user.db, user.id, user.social.friends),
    attachGroupPreviews(user.db, user.social.groups || []),
  ]);
  if (user.rosterGen !== gen) return;
  const linked = await accountConnected(user.db, user.social.friends.map((friend) => friend.id));
  if (user.rosterGen !== gen) return;
  sendTo(user.id, rosterPayload(user, linked, true));
}

async function pushRoster(user) {
  const gen = await publishRoster(user);
  await enrichRoster(user, gen);
}

async function refreshFriends(user) {
  const friends = user.social?.friends || [];
  for (const friend of friends) {
    const peer = [...users.values()].find((u) => u.id === friend.id);
    if (peer) await pushRoster(peer);
  }
}

const isFriend = (user, otherId) => (user.social?.friends || []).some((f) => f.id === otherId);

function escapeLike(s) {
  return s.replace(/[%_\\]/g, '\\$&');
}

async function searchUsers(ws, user, query) {
  const q = clean(query, 20);
  if (q.length < 2) return send(ws, { type: 'search', results: [] });
  let { data, error } = await user.db
    .from('profiles')
    .select('id, username, avatar')
    .ilike('username', `%${escapeLike(q)}%`)
    .neq('id', user.id)
    .limit(8);
  if (error && missingColumn(error)) {
    ({ data, error } = await user.db
      .from('profiles')
      .select('id, username')
      .ilike('username', `%${escapeLike(q)}%`)
      .neq('id', user.id)
      .limit(8));
  }
  if (error) throw error;
  const social = user.social || { friends: [], incoming: [], outgoing: [], blocked: [] };
  const relation = (id) => {
    if ((social.blocked || []).some((person) => person.id === id)) return 'blocked';
    if (social.friends.some((f) => f.id === id)) return 'friend';
    if (social.incoming.some((f) => f.id === id)) return 'incoming';
    if (social.outgoing.some((f) => f.id === id)) return 'outgoing';
    return 'none';
  };
  const results = await Promise.all((data || []).map(async (person) => {
    let state = relation(person.id);
    if (state === 'none' && await blockedPair(user.db, user.id, person.id)) state = 'unavailable';
    return { id: person.id, username: person.username, relation: state, avatar: validAvatar(person.avatar) };
  }));
  send(ws, { type: 'search', results });
}

async function blockedPair(db, a, b) {
  const { data, error } = await db.rpc('users_blocked', { a, b });
  if (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  return data === true;
}

async function loadBlocked(db, id) {
  const { data, error } = await db.from('blocks').select('blocked').eq('blocker', id);
  if (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const ids = (data || []).map((row) => row.blocked);
  if (!ids.length) return [];
  const { data: people, error: namesError } = await db.from('profiles').select('id, username').in('id', ids);
  if (namesError) throw namesError;
  const names = new Map((people || []).map((person) => [person.id, person.username]));
  return ids
    .map((blockedId) => ({ id: blockedId, username: names.get(blockedId) || 'usuário' }))
    .sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
}

async function addFriend(user, otherId) {
  if (!UUID.test(otherId) || otherId === user.id) return;
  if (await blockedPair(user.db, user.id, otherId)) {
    sendTo(user.id, { type: 'notice', text: 'Não foi possível adicionar essa pessoa.' });
    return;
  }
  await pushRoster(user);
  if (isFriend(user, otherId)) return;
  const incoming = (user.social.incoming || []).some((p) => p.id === otherId);
  if (incoming) {
    const { error } = await user.db
      .from('friendships')
      .update({ status: 'accepted' })
      .eq('requester', otherId)
      .eq('addressee', user.id)
      .eq('status', 'pending');
    if (error) throw error;
  } else if (!(user.social.outgoing || []).some((p) => p.id === otherId)) {
    const { error } = await user.db.from('friendships').insert({
      requester: user.id,
      addressee: otherId,
      status: 'pending',
    });
    if (error && error.code !== '23505') throw error;
  }
  await pushRoster(user);
  const peer = [...users.values()].find((u) => u.id === otherId);
  if (peer) await pushRoster(peer);
}

async function respondFriend(user, otherId, accept) {
  if (!UUID.test(otherId)) return;
  if (accept && await blockedPair(user.db, user.id, otherId)) {
    sendTo(user.id, { type: 'notice', text: 'Não foi possível adicionar essa pessoa.' });
    return;
  }
  if (accept) {
    const { error } = await user.db
      .from('friendships')
      .update({ status: 'accepted' })
      .eq('requester', otherId)
      .eq('addressee', user.id)
      .eq('status', 'pending');
    if (error) throw error;
  } else {
    const { error } = await user.db
      .from('friendships')
      .delete()
      .or(`and(requester.eq.${otherId},addressee.eq.${user.id}),and(requester.eq.${user.id},addressee.eq.${otherId})`);
    if (error) throw error;
  }
  await pushRoster(user);
  const peer = [...users.values()].find((u) => u.id === otherId);
  if (peer) await pushRoster(peer);
}

async function blockUser(user, otherId) {
  if (!UUID.test(otherId) || otherId === user.id) return;
  const peer = [...users.values()].find((item) => item.id === otherId);
  const { error } = await user.db.from('blocks').insert({ blocker: user.id, blocked: otherId });
  if (error && error.code !== '23505') {
    if (isMissing(error)) {
      sendTo(user.id, { type: 'notice', text: 'Para bloquear, rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
      return;
    }
    throw error;
  }
  const { error: dropError } = await user.db
    .from('friendships')
    .delete()
    .or(`and(requester.eq.${user.id},addressee.eq.${otherId}),and(requester.eq.${otherId},addressee.eq.${user.id})`);
  if (dropError) throw dropError;
  await pushRoster(user);
  if (peer) await pushRoster(peer);
  sendTo(user.id, { type: 'blocked', userId: otherId });
}

async function unblockUser(user, otherId) {
  if (!UUID.test(otherId)) return;
  const { error } = await user.db.from('blocks').delete().eq('blocker', user.id).eq('blocked', otherId);
  if (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await pushRoster(user);
}

async function loadGroups(db, id) {
  const { data, error } = await db
    .from('chat_group_members')
    .select('group_id, chat_groups(id, name)')
    .eq('user_id', id);
  if (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const groups = [];
  for (const row of data || []) {
    const group = row.chat_groups;
    if (!group) continue;
    groups.push({ id: group.id, name: group.name, members: [], preview: '', previewAt: 0 });
  }
  if (!groups.length) return [];
  let peopleQuery = await db
    .from('chat_group_members')
    .select('group_id, user_id, profiles(username, public_key)')
    .in('group_id', groups.map((group) => group.id));
  if (peopleQuery.error && missingColumn(peopleQuery.error)) {
    peopleQuery = await db
      .from('chat_group_members')
      .select('group_id, user_id, profiles(username)')
      .in('group_id', groups.map((group) => group.id));
  }
  if (peopleQuery.error) throw peopleQuery.error;
  for (const row of peopleQuery.data || []) {
    const group = groups.find((item) => item.id === row.group_id);
    if (!group) continue;
    group.members.push({
      id: row.user_id,
      username: row.profiles?.username || 'usuário',
      publicKey: row.profiles?.public_key || '',
    });
  }
  for (const group of groups) group.members.sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  return groups;
}

async function attachGroupPreviews(db, groups) {
  if (!groups.length) return;
  const { data, error } = await db
    .from('chat_group_messages')
    .select('id, group_id, kind, created_at')
    .in('group_id', groups.map((group) => group.id))
    .order('created_at', { ascending: false })
    .limit(80);
  if (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const hits = [];
  for (const group of groups) {
    const hit = (data || []).find((row) => row.group_id === group.id);
    if (hit) hits.push(hit);
  }
  const bodies = await textBodies(db, 'chat_group_messages', hits);
  for (const group of groups) {
    const hit = hits.find((row) => row.group_id === group.id);
    group.preview = hit ? mediaLabel({ ...hit, body: bodies.get(hit.id) || '' }) : '';
    group.previewAt = hit ? Date.parse(hit.created_at) : 0;
  }
}

function knownGroup(user, groupId) {
  return (user.social?.groups || []).find((group) => group.id === groupId) || null;
}

async function createGroup(user, name, memberIds) {
  const title = clean(name, 32);
  const ids = [...new Set((Array.isArray(memberIds) ? memberIds : []).filter((id) => UUID.test(id) && id !== user.id))];
  if (!title) return sendTo(user.id, { type: 'notice', text: 'Dê um nome ao grupo.' });
  if (ids.length < 1 || ids.length > 4) {
    return sendTo(user.id, { type: 'notice', text: 'Escolha de 1 a 4 amigos. O grupo fica com no máximo 5 pessoas.' });
  }
  if (!ids.every((id) => isFriend(user, id))) {
    return sendTo(user.id, { type: 'notice', text: 'Só dá para criar um grupo com amigos aceitos.' });
  }
  const { data: created, error } = await user.db
    .from('chat_groups')
    .insert({ name: title, created_by: user.id })
    .select('id')
    .single();
  if (error) throw error;
  const { error: memberError } = await user.db.from('chat_group_members').insert(
    [user.id, ...ids].map((userId) => ({ group_id: created.id, user_id: userId })),
  );
  if (memberError) {
    await user.db.from('chat_groups').delete().eq('id', created.id);
    if (memberError.code === '23514') {
      return sendTo(user.id, { type: 'notice', text: 'O grupo fica com no máximo 5 pessoas.' });
    }
    throw memberError;
  }
  const members = [
    { id: user.id, username: user.name },
    ...ids.map((id) => ({ id, username: user.social.friends.find((friend) => friend.id === id)?.username || 'usuário' })),
  ].sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  const group = { id: created.id, name: title, members, preview: '', previewAt: 0 };
  sendTo(user.id, { type: 'group_created', group });
  await pushRoster(user);
  for (const id of ids) {
    const peer = [...users.values()].find((item) => item.id === id);
    if (peer) await pushRoster(peer);
  }
}

async function leaveGroup(user, groupId) {
  if (!UUID.test(groupId) || !knownGroup(user, groupId)) {
    return sendTo(user.id, { type: 'notice', text: 'Você não participa deste grupo.' });
  }
  const group = knownGroup(user, groupId);
  const { error } = await user.db.from('chat_group_members').delete().eq('group_id', groupId).eq('user_id', user.id);
  if (error) throw error;
  await pushRoster(user);
  for (const member of group.members) {
    if (member.id === user.id) continue;
    const peer = [...users.values()].find((item) => item.id === member.id);
    if (peer) await pushRoster(peer);
  }
}

async function messagePage(db, table, scope, before) {
  const cap = Number.isFinite(before) ? OLDER_LIMIT : RECENT_LIMIT;
  const run = (withReply) => {
    let query = db.from(table).select(withReply
      ? 'id, sender, body, kind, media_path, created_at, reply_to'
      : 'id, sender, body, kind, media_path, created_at');
    query = scope(query);
    if (Number.isFinite(before)) query = query.lt('created_at', new Date(before).toISOString());
    return query.order('created_at', { ascending: false }).limit(cap + 1);
  };
  let { data, error } = await run(true);
  if (error && missingColumn(error)) ({ data, error } = await run(false));
  if (error) throw error;
  const found = data || [];
  return { rows: found.slice(0, cap), older: found.length > cap };
}

function packMessages(rows, nameFor, quotes) {
  return rows.slice().reverse().map((row) => ({
    id: row.id,
    from: row.sender,
    name: nameFor(row.sender),
    text: row.body || '',
    kind: row.kind || 'text',
    mediaUrl: '',
    reply: quotes.get(row.reply_to) || null,
    time: Date.parse(row.created_at),
  }));
}

async function pushMedia(ws, db, rows, withId, ticket) {
  const paths = rows.map((row) => row.media_path).filter(Boolean);
  if (!paths.length || ws.readyState !== 1) return;
  const signed = await signMany(db, paths);
  const urls = [];
  for (const row of rows) {
    const mediaUrl = row.media_path && signed.get(row.media_path);
    if (mediaUrl) urls.push({ id: row.id, mediaUrl });
  }
  if (urls.length && ws.readyState === 1) send(ws, { type: 'media', with: withId, ticket, urls });
}

async function openGroup(ws, user, groupId, ticket) {
  if (!knownGroup(user, groupId) && user.rosterTask) await user.rosterTask;
  const group = knownGroup(user, groupId);
  if (!UUID.test(groupId) || !group) {
    send(ws, { type: 'notice', text: 'Você não participa deste grupo.' });
    return;
  }
  const names = new Map(group.members.map((member) => [member.id, member.username]));
  const nameFor = (sender) => (sender === user.id ? user.name : (names.get(sender) || 'usuário'));
  const [page, floor] = await Promise.all([
    messagePage(user.db, 'chat_group_messages', (query) => query.eq('group_id', groupId)),
    groupFloor(user.db, groupId),
  ]);
  const rows = page.rows.filter((row) => !floor || Date.parse(row.created_at) >= floor);
  const older = rows.length ? page.older : false;
  const quotes = await replyMap(user.db, 'chat_group_messages', rows, nameFor);
  send(ws, { type: 'thread', group, messages: packMessages(rows, nameFor, quotes), older, floor, ticket });
  await pushMedia(ws, user.db, rows, groupId, ticket);
}

async function outgoing(user, text, kind, mediaPath) {
  const safeKind = ['image', 'audio', 'video'].includes(kind) ? kind : 'text';
  const body = takeBody(text);
  if (safeKind === 'text') {
    if (!body) return null;
    return { safeKind, body, mediaPath: '' };
  }
  if (!validMediaPath(user.id, safeKind, mediaPath)) {
    sendTo(user.id, { type: 'notice', text: 'Não foi possível enviar este arquivo.' });
    return null;
  }
  if (!(await mediaArrived(user.db, mediaPath))) {
    sendTo(user.id, { type: 'notice', text: 'O arquivo não chegou ao armazenamento.' });
    return null;
  }
  return { safeKind, body, mediaPath };
}

async function quoteRow(db, table, replyId, belongs) {
  if (!replyId || !UUID.test(replyId)) return null;
  const columns = table === 'chat_group_messages'
    ? 'id, sender, body, kind, group_id'
    : 'id, sender, body, kind, recipient';
  const { data, error } = await db.from(table).select(columns).eq('id', replyId).maybeSingle();
  if (error) {
    if (missingColumn(error)) {
      const plainColumns = table === 'chat_group_messages' ? 'id, sender, body, group_id' : 'id, sender, body, recipient';
      const plain = await db.from(table).select(plainColumns).eq('id', replyId).maybeSingle();
      if (plain.error || !plain.data || !belongs(plain.data)) return null;
      return { ...plain.data, kind: 'text' };
    }
    if (isMissing(error)) return null;
    throw error;
  }
  if (!data || !belongs(data)) return null;
  return data;
}

function quotePayload(row, name) {
  if (!row) return null;
  return {
    id: row.id,
    from: row.sender,
    name: name || 'usuário',
    text: row.body || '',
    kind: row.kind || 'text',
  };
}

async function replyMap(db, table, rows, nameFor) {
  const ids = [...new Set(rows.map((row) => row.reply_to).filter(Boolean))];
  if (!ids.length) return new Map();
  const { data, error } = await db.from(table).select('id, sender, body, kind').in('id', ids);
  if (error) {
    if (missingColumn(error) || isMissing(error)) return new Map();
    throw error;
  }
  const map = new Map();
  for (const row of data || []) map.set(row.id, quotePayload(row, nameFor(row.sender)));
  return map;
}

async function sendGroupMessage(user, groupId, text, kind, mediaPath, replyTo) {
  const group = knownGroup(user, groupId);
  if (!UUID.test(groupId) || !group) {
    return sendTo(user.id, { type: 'notice', text: 'Você não participa deste grupo.' });
  }
  const ready = await outgoing(user, text, kind, mediaPath);
  if (!ready) return;
  const quoted = await quoteRow(
    user.db,
    'chat_group_messages',
    replyTo,
    (row) => row.group_id === groupId,
  );
  const quoteName = quoted && (quoted.sender === user.id
    ? user.name
    : (group.members.find((member) => member.id === quoted.sender)?.username || 'usuário'));
  const insertRow = {
    group_id: groupId,
    sender: user.id,
    body: ready.body || null,
    kind: ready.safeKind,
    media_path: ready.safeKind === 'text' ? null : ready.mediaPath,
  };
  if (quoted) insertRow.reply_to = quoted.id;
  let { data, error } = await user.db.from('chat_group_messages').insert(insertRow).select('id, created_at').single();
  if (error && missingColumn(error) && insertRow.reply_to) {
    delete insertRow.reply_to;
    ({ data, error } = await user.db.from('chat_group_messages').insert(insertRow).select('id, created_at').single());
  }
  if (error && error.code === '23514') {
    return sendTo(user.id, { type: 'notice', text: 'A mensagem protegida não coube no banco. Rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
  }
  if (error) throw error;
  const message = {
    type: 'message',
    id: data.id,
    from: user.id,
    groupId,
    groupName: group.name,
    name: user.name,
    text: ready.body,
    kind: ready.safeKind,
    mediaUrl: '',
    reply: quotePayload(quoted, quoteName),
    time: Date.parse(data.created_at),
  };
  for (const member of group.members) sendTo(member.id, message);
  if (ready.mediaPath) {
    await Promise.all(group.members.map(async (member) => {
      const peer = member.id === user.id ? user : [...users.values()].find((item) => item.id === member.id);
      if (!peer?.db) return;
      const mediaUrl = await signMedia(peer.db, ready.mediaPath);
      if (mediaUrl) sendTo(member.id, { type: 'media', with: groupId, urls: [{ id: data.id, mediaUrl }] });
    }));
  }
  await Promise.all(group.members.filter((member) => member.id !== user.id && !stillOnline(member.id)).map((member) => pushOffline(user, member.id, {
    title: group.name,
    body: `${user.name}: ${previewBody(ready.safeKind, ready.body) || 'Nova mensagem'}`,
    from: groupId,
  })));
}

async function acceptedFriend(db, id, otherId) {
  const { data, error } = await db
    .from('friendships')
    .select('status')
    .or(`and(requester.eq.${id},addressee.eq.${otherId}),and(requester.eq.${otherId},addressee.eq.${id})`)
    .eq('status', 'accepted')
    .maybeSingle();
  if (error) throw error;
  return !!data;
}

async function openThread(ws, user, otherId, ticket) {
  if (!UUID.test(otherId) || otherId === user.id) {
    send(ws, { type: 'notice', text: 'Só dá para conversar com um amigo aceito.' });
    return;
  }
  const known = user.social?.friends?.find((f) => f.id === otherId);
  const pair = `and(sender.eq.${user.id},recipient.eq.${otherId}),and(sender.eq.${otherId},recipient.eq.${user.id})`;
  const [allowed, hidden, page, profile, floor] = await Promise.all([
    known
      ? blockedPair(user.db, user.id, otherId).then((blocked) => !blocked)
      : Promise.all([
        acceptedFriend(user.db, user.id, otherId),
        blockedPair(user.db, user.id, otherId),
      ]).then(([accepted, blocked]) => accepted && !blocked),
    hiddenIds(user.db, user.id),
    messagePage(user.db, 'direct_messages', (query) => query.or(pair)),
    known ? Promise.resolve(null) : user.db.from('profiles').select('username, public_key').eq('id', otherId).maybeSingle(),
    pairFloor(user.db, user.id, otherId),
  ]);
  if (!allowed) {
    send(ws, { type: 'notice', text: 'Só dá para conversar com um amigo aceito.' });
    return;
  }
  let person = profile;
  if (person?.error && missingColumn(person.error)) {
    person = await user.db.from('profiles').select('username').eq('id', otherId).maybeSingle();
  }
  if (person?.error) throw person.error;
  const friend = known || {
    id: otherId,
    username: person?.data?.username || 'usuário',
    publicKey: person?.data?.public_key || '',
  };
  const rows = page.rows.filter((row) => !hidden.has(row.id) && (!floor || Date.parse(row.created_at) >= floor));
  const older = rows.length ? page.older : false;
  const nameFor = (sender) => (sender === user.id ? user.name : friend.username);
  const quotes = await replyMap(user.db, 'direct_messages', rows, nameFor);
  send(ws, { type: 'thread', with: friend, messages: packMessages(rows, nameFor, quotes), older, floor, ticket });
  await pushMedia(ws, user.db, rows, otherId, ticket);
}

async function olderThread(ws, user, data) {
  const before = Number(data.before);
  if (!Number.isFinite(before)) return;
  const ticket = data.ticket;
  const groupId = typeof data.groupId === 'string' ? data.groupId : '';
  if (groupId) {
    const group = knownGroup(user, groupId);
    if (!UUID.test(groupId) || !group) return;
    const names = new Map(group.members.map((member) => [member.id, member.username]));
    const nameFor = (sender) => (sender === user.id ? user.name : (names.get(sender) || 'usuário'));
    const floor = await groupFloor(user.db, groupId);
    const { rows, older } = await messagePage(user.db, 'chat_group_messages', (query) => {
      const scoped = query.eq('group_id', groupId);
      return floor ? scoped.gte('created_at', new Date(floor).toISOString()) : scoped;
    }, before);
    const quotes = await replyMap(user.db, 'chat_group_messages', rows, nameFor);
    send(ws, { type: 'history', with: groupId, group: true, messages: packMessages(rows, nameFor, quotes), older, floor, ticket });
    await pushMedia(ws, user.db, rows, groupId, ticket);
    return;
  }
  const otherId = typeof data.userId === 'string' ? data.userId : '';
  if (!UUID.test(otherId) || !isFriend(user, otherId) || await blockedPair(user.db, user.id, otherId)) return;
  const friend = user.social.friends.find((item) => item.id === otherId);
  const pair = `and(sender.eq.${user.id},recipient.eq.${otherId}),and(sender.eq.${otherId},recipient.eq.${user.id})`;
  const [hidden, floor] = await Promise.all([
    hiddenIds(user.db, user.id),
    pairFloor(user.db, user.id, otherId),
  ]);
  let { rows, older } = await messagePage(user.db, 'direct_messages', (query) => {
    const scoped = query.or(pair);
    return floor ? scoped.gte('created_at', new Date(floor).toISOString()) : scoped;
  }, before);
  rows = rows.filter((row) => !hidden.has(row.id));
  const nameFor = (sender) => (sender === user.id ? user.name : friend.username);
  const quotes = await replyMap(user.db, 'direct_messages', rows, nameFor);
  send(ws, { type: 'history', with: otherId, messages: packMessages(rows, nameFor, quotes), older, floor, ticket });
  await pushMedia(ws, user.db, rows, otherId, ticket);
}

async function hideMessage(ws, user, messageId) {
  if (!UUID.test(messageId)) return;
  let { data, error } = await user.db
    .from('direct_messages')
    .select('id, sender, recipient, media_path')
    .eq('id', messageId)
    .maybeSingle();
  if (error && missingColumn(error)) {
    ({ data, error } = await user.db
      .from('direct_messages')
      .select('id, sender, recipient')
      .eq('id', messageId)
      .maybeSingle());
  }
  if (error) throw error;
  if (!data) return hideGroupMessage(ws, user, messageId);
  if (data.sender !== user.id && data.recipient !== user.id) {
    send(ws, { type: 'notice', text: 'Não foi possível apagar esta mensagem.' });
    return;
  }
  if (data.media_path) {
    const { error: storageError } = await user.db.storage.from('chat-media').remove([data.media_path]);
    if (storageError) console.error(storageError.message || storageError);
  }
  const { error: delError } = await user.db.from('direct_messages').delete().eq('id', messageId);
  if (delError) throw delError;
  const { data: still, error: stillError } = await user.db
    .from('direct_messages')
    .select('id')
    .eq('id', messageId)
    .maybeSingle();
  if (stillError) throw stillError;
  if (still) {
    send(ws, { type: 'notice', text: 'Não foi possível apagar esta mensagem no banco. Rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
    return;
  }
  sendTo(data.sender, { type: 'message_hidden', id: messageId });
  if (data.recipient !== data.sender) sendTo(data.recipient, { type: 'message_hidden', id: messageId });
  await pushRoster(user);
  const otherId = data.sender === user.id ? data.recipient : data.sender;
  const peer = [...users.values()].find((u) => u.id === otherId);
  if (peer) await pushRoster(peer);
}

async function hideGroupMessage(ws, user, messageId) {
  const { data, error } = await user.db
    .from('chat_group_messages')
    .select('id, group_id, sender, media_path')
    .eq('id', messageId)
    .maybeSingle();
  if (error) {
    if (isMissing(error)) {
      send(ws, { type: 'notice', text: 'Não foi possível apagar esta mensagem.' });
      return;
    }
    throw error;
  }
  if (!data) {
    send(ws, { type: 'notice', text: 'Não foi possível apagar esta mensagem.' });
    return;
  }
  const { data: members, error: memberError } = await user.db
    .from('chat_group_members')
    .select('user_id')
    .eq('group_id', data.group_id);
  if (memberError) throw memberError;
  if (!(members || []).some((member) => member.user_id === user.id)) {
    send(ws, { type: 'notice', text: 'Não foi possível apagar esta mensagem.' });
    return;
  }
  if (data.media_path) {
    const { error: storageError } = await user.db.storage.from('chat-media').remove([data.media_path]);
    if (storageError) console.error(storageError.message || storageError);
  }
  const { error: delError } = await user.db.from('chat_group_messages').delete().eq('id', messageId);
  if (delError) throw delError;
  for (const member of members || []) sendTo(member.user_id, { type: 'message_hidden', id: messageId });
}

function personName(user, group, sender) {
  if (sender === user.id) return user.name;
  const member = (group?.members || []).find((item) => item.id === sender);
  return member?.username || 'usuário';
}

async function listLibrary(ws, user, data) {
  const groupId = typeof data.groupId === 'string' ? data.groupId : '';
  const otherId = typeof data.userId === 'string' ? data.userId : '';
  let rows = [];
  let subject = '';
  let group = null;
  if (groupId) {
    if (!UUID.test(groupId)) return;
    group = (user.social?.groups || []).find((item) => item.id === groupId);
    if (!group) return;
    subject = groupId;
    const { data: found, error } = await user.db
      .from('chat_group_messages')
      .select('id, sender, body, kind, media_path, created_at')
      .eq('group_id', groupId)
      .in('kind', ['image', 'audio', 'video'])
      .order('created_at', { ascending: false })
      .limit(60);
    if (error) throw error;
    rows = found || [];
  } else {
    if (!UUID.test(otherId) || !isFriend(user, otherId)) return;
    subject = otherId;
    const pair = `and(sender.eq.${user.id},recipient.eq.${otherId}),and(sender.eq.${otherId},recipient.eq.${user.id})`;
    const { data: found, error } = await user.db
      .from('direct_messages')
      .select('id, sender, body, kind, media_path, created_at')
      .or(pair)
      .in('kind', ['image', 'audio', 'video'])
      .order('created_at', { ascending: false })
      .limit(60);
    if (error) throw error;
    rows = found || [];
  }
  const signed = await signMany(user.db, rows.map((row) => row.media_path));
  const friend = user.social?.friends?.find((item) => item.id === otherId);
  send(ws, {
    type: 'library',
    with: subject,
    items: rows.map((row) => ({
      id: row.id,
      from: row.sender,
      name: group ? personName(user, group, row.sender) : (row.sender === user.id ? user.name : (friend?.username || 'usuário')),
      kind: row.kind,
      text: row.body || '',
      mediaUrl: signed.get(row.media_path) || '',
      time: Date.parse(row.created_at),
    })),
  });
}

async function searchThread(ws, user, data) {
  const query = clean(data.query, 40);
  const groupId = typeof data.groupId === 'string' ? data.groupId : '';
  const otherId = typeof data.userId === 'string' ? data.userId : '';
  const subject = groupId || otherId;
  if (query.length < 2) return send(ws, { type: 'thread_search', with: subject, query, results: [] });
  const like = `%${escapeLike(query)}%`;
  let rows = [];
  if (groupId) {
    if (!UUID.test(groupId) || !(user.social?.groups || []).some((item) => item.id === groupId)) return;
    const { data: found, error } = await user.db
      .from('chat_group_messages')
      .select('id, sender, body, created_at')
      .eq('group_id', groupId)
      .eq('kind', 'text')
      .ilike('body', like)
      .order('created_at', { ascending: false })
      .limit(40);
    if (error) throw error;
    rows = found || [];
  } else {
    if (!UUID.test(otherId) || !isFriend(user, otherId)) return;
    const pair = `and(sender.eq.${user.id},recipient.eq.${otherId}),and(sender.eq.${otherId},recipient.eq.${user.id})`;
    const { data: found, error } = await user.db
      .from('direct_messages')
      .select('id, sender, body, created_at')
      .or(pair)
      .eq('kind', 'text')
      .ilike('body', like)
      .order('created_at', { ascending: false })
      .limit(40);
    if (error) throw error;
    rows = found || [];
  }
  send(ws, {
    type: 'thread_search',
    with: subject,
    query,
    results: rows.map((row) => ({
      id: row.id,
      from: row.sender,
      text: row.body || '',
      time: Date.parse(row.created_at),
    })),
  });
}

async function clearThread(user, otherId) {
  if (!UUID.test(otherId) || otherId === user.id || !isFriend(user, otherId)) {
    return sendTo(user.id, { type: 'notice', text: 'Não foi possível apagar esta conversa.' });
  }
  const pair = `and(sender.eq.${user.id},recipient.eq.${otherId}),and(sender.eq.${otherId},recipient.eq.${user.id})`;
  const rows = [];
  for (let from = 0; from < 5000; from += 200) {
    const { data, error } = await user.db
      .from('direct_messages')
      .select('id, media_path')
      .or(pair)
      .range(from, from + 199);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 200) break;
  }
  const paths = rows.map((row) => row.media_path).filter(Boolean);
  for (let index = 0; index < paths.length; index += 50) {
    const chunk = paths.slice(index, index + 50);
    const { error: storageError } = await user.db.storage.from('chat-media').remove(chunk);
    if (storageError) console.error(storageError.message || storageError);
  }
  const { error: delError } = await user.db.from('direct_messages').delete().or(pair);
  if (delError) throw delError;
  const { count, error: leftError } = await user.db
    .from('direct_messages')
    .select('id', { count: 'exact', head: true })
    .or(pair);
  if (leftError) throw leftError;
  if (count) {
    return sendTo(user.id, { type: 'notice', text: 'Não foi possível apagar a conversa no banco. Rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
  }
  sendTo(user.id, { type: 'thread_cleared', with: otherId });
  sendTo(otherId, { type: 'thread_cleared', with: user.id });
  await pushRoster(user);
  const peer = [...users.values()].find((item) => item.id === otherId);
  if (peer) await pushRoster(peer);
}

async function retentionMap(db, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const map = new Map();
  if (!unique.length) return map;
  const { data, error } = await db.from('profiles').select('id, retention_days').in('id', unique);
  if (error) {
    if (missingColumn(error)) return map;
    throw error;
  }
  for (const row of data || []) map.set(row.id, validRetention(row.retention_days));
  return map;
}

async function pairFloor(db, a, b) {
  const people = await retentionMap(db, [a, b]);
  const days = tighterRetention(people.get(a), people.get(b));
  return days ? Date.now() - days * DAY_MS : 0;
}

async function groupFloor(db, groupId) {
  const { data, error } = await db.from('chat_group_members').select('user_id').eq('group_id', groupId);
  if (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
  const people = await retentionMap(db, (data || []).map((row) => row.user_id));
  let days = null;
  for (const value of people.values()) days = tighterRetention(days, value);
  return days ? Date.now() - days * DAY_MS : 0;
}

async function deleteExpired(user, table, scope, before) {
  const cutoff = new Date(before).toISOString();
  let removed = 0;
  for (let page = 0; page < 20; page += 1) {
    const { data, error } = await scope(
      user.db.from(table).select('id, media_path').lt('created_at', cutoff).limit(200),
    );
    if (error) {
      if (isMissing(error)) return removed;
      throw error;
    }
    const rows = data || [];
    if (!rows.length) break;
    const paths = rows.map((row) => row.media_path).filter(Boolean);
    for (let index = 0; index < paths.length; index += 50) {
      const { error: storageError } = await user.db.storage.from('chat-media').remove(paths.slice(index, index + 50));
      if (storageError) console.error('purge', storageError.message || storageError);
    }
    const { error: delError } = await user.db.from(table).delete().in('id', rows.map((row) => row.id));
    if (delError) throw delError;
    removed += rows.length;
    if (rows.length < 200) break;
  }
  return removed;
}

async function purgeExpiredOnce(user) {
  const { data: links, error } = await user.db
    .from('friendships')
    .select('requester, addressee')
    .eq('status', 'accepted')
    .or(`requester.eq.${user.id},addressee.eq.${user.id}`);
  if (error) throw error;
  const friendIds = [...new Set((links || []).map((link) => (link.requester === user.id ? link.addressee : link.requester)))];
  const people = await retentionMap(user.db, [user.id, ...friendIds]);
  user.retentionDays = people.get(user.id) || null;
  for (const friendId of friendIds) {
    const days = tighterRetention(user.retentionDays, people.get(friendId));
    if (!days) continue;
    const before = Date.now() - days * DAY_MS;
    const pair = `and(sender.eq.${user.id},recipient.eq.${friendId}),and(sender.eq.${friendId},recipient.eq.${user.id})`;
    const removed = await deleteExpired(user, 'direct_messages', (query) => query.or(pair), before);
    if (!removed) continue;
    sendTo(user.id, { type: 'expired', before, with: friendId });
    sendTo(friendId, { type: 'expired', before, with: user.id });
    void pushRoster(user);
    const peer = [...users.values()].find((item) => item.id === friendId);
    if (peer) void pushRoster(peer);
  }
  const { data: memberships, error: memberError } = await user.db.from('chat_group_members').select('group_id').eq('user_id', user.id);
  if (memberError) {
    if (isMissing(memberError)) return;
    throw memberError;
  }
  for (const membership of memberships || []) {
    const groupId = membership.group_id;
    const { data: members, error: peopleError } = await user.db.from('chat_group_members').select('user_id').eq('group_id', groupId);
    if (peopleError) {
      if (isMissing(peopleError)) return;
      throw peopleError;
    }
    const memberIds = (members || []).map((row) => row.user_id);
    const groupPeople = await retentionMap(user.db, memberIds);
    let days = null;
    for (const value of groupPeople.values()) days = tighterRetention(days, value);
    if (!days) continue;
    const before = Date.now() - days * DAY_MS;
    const removed = await deleteExpired(user, 'chat_group_messages', (query) => query.eq('group_id', groupId), before);
    if (!removed) continue;
    for (const memberId of memberIds) sendTo(memberId, { type: 'expired', before, group: groupId });
  }
}

async function purgeExpired(user) {
  if (user.purging) {
    user.purgeAgain = true;
    return;
  }
  user.purging = true;
  try {
    do {
      user.purgeAgain = false;
      await purgeExpiredOnce(user);
    } while (user.purgeAgain);
  } finally {
    user.purging = false;
  }
}

async function saveRetention(user, days) {
  const value = validRetention(days);
  const { error } = await user.db.from('profiles').update({ retention_days: value }).eq('id', user.id);
  if (error) {
    if (missingColumn(error)) {
      sendTo(user.id, { type: 'retention', days: user.retentionDays || 0 });
      sendTo(user.id, { type: 'notice', text: 'Para a exclusão programada, rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
      return;
    }
    throw error;
  }
  user.retentionDays = value;
  sendTo(user.id, { type: 'retention', days: value || 0 });
  await purgeExpired(user);
}

async function sendMessage(user, otherId, text, kind, mediaPath, replyTo) {
  if (!UUID.test(otherId) || !isFriend(user, otherId) || await blockedPair(user.db, user.id, otherId)) {
    return sendTo(user.id, { type: 'notice', text: 'Só dá para conversar com um amigo aceito.' });
  }
  const ready = await outgoing(user, text, kind, mediaPath);
  if (!ready) return;
  const { safeKind, body } = ready;
  const friend = user.social.friends.find((item) => item.id === otherId);
  const quoted = await quoteRow(
    user.db,
    'direct_messages',
    replyTo,
    (row) => (row.sender === user.id && row.recipient === otherId) || (row.sender === otherId && row.recipient === user.id),
  );
  const quoteName = quoted && (quoted.sender === user.id ? user.name : (friend?.username || 'usuário'));
  const insertRow = {
    sender: user.id,
    recipient: otherId,
    body: body || null,
    kind: safeKind,
    media_path: safeKind === 'text' ? null : ready.mediaPath,
  };
  if (quoted) insertRow.reply_to = quoted.id;
  let { data, error } = await user.db.from('direct_messages').insert(insertRow).select('id, created_at').single();
  if (error && missingColumn(error) && insertRow.reply_to) {
    delete insertRow.reply_to;
    ({ data, error } = await user.db.from('direct_messages').insert(insertRow).select('id, created_at').single());
  }
  if (error && missingColumn(error)) {
    if (safeKind !== 'text') {
      return sendTo(user.id, { type: 'notice', text: 'Para enviar foto, áudio e vídeo, rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
    }
    ({ data, error } = await user.db
      .from('direct_messages')
      .insert({ sender: user.id, recipient: otherId, body })
      .select('id, created_at')
      .single());
  }
  if (error && error.code === '23514') {
    return sendTo(user.id, { type: 'notice', text: 'A mensagem protegida não coube no banco. Rode de novo o arquivo supabase/schema.sql no SQL Editor.' });
  }
  if (error) throw error;
  await deliverMessage(user, otherId, {
    type: 'message',
    id: data.id,
    from: user.id,
    to: otherId,
    name: user.name,
    peerName: friend?.username || 'usuário',
    text: body,
    kind: safeKind,
    mediaPath: safeKind === 'text' ? '' : ready.mediaPath,
    reply: quotePayload(quoted, quoteName),
    time: Date.parse(data.created_at),
  });
  await pushOffline(user, otherId, {
    title: user.name,
    body: previewBody(safeKind, body) || 'Nova mensagem',
    from: user.id,
  });
}

async function authenticate(token) {
  if (!token || typeof token !== 'string') return null;
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return null;
  const account = data.user;
  const name =
    clean(account.user_metadata?.username, 20) ||
    clean((account.email || '').split('@')[0], 20) ||
    'usuário';
  return { id: account.id, name, token, db: userClient(token), social: null };
}

wss.on('connection', (ws) => {
  ws.on('error', () => {});
  if (wss.clients.size > MAX_CONNECTIONS) {
    ws.close(1013, 'busy');
    return;
  }
  ws.lastMsg = 0;

  const timer = setTimeout(() => {
    if (!users.has(ws)) ws.close(4001, 'timeout');
  }, AUTH_TIMEOUT_MS);

  ws.on('message', async (raw) => {
    if (raw.length > MAX_PAYLOAD) return;
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    if (data.type === 'join') {
      if (users.has(ws) || ws.authenticating) return;
      ws.authenticating = true;
      const user = await authenticate(data.token).catch(() => null);
      ws.authenticating = false;
      if (ws.readyState !== 1 || users.has(ws)) return;
      if (!user) {
        send(ws, { type: 'auth_error' });
        ws.close(4003, 'unauthorized');
        return;
      }
      if (socketsOf(user.id).length >= MAX_SOCKETS_PER_USER) {
        const oldest = socketsOf(user.id)[0];
        users.delete(oldest);
        if (oldest.readyState === 1) oldest.close();
      }
      clearTimeout(timer);
      users.set(ws, user);
      signedIn.set(user.id, user);
      try {
        await ensureProfile(user.db, user);
        void markConnected(user, true);
        send(ws, { type: 'welcome', name: user.name, id: user.id, retention: user.retentionDays || 0, avatar: user.avatar || '' });
        void purgeExpired(user).catch((err) => console.error('purge', err?.message || err));
        const pendingRoster = publishRoster(user);
        user.rosterTask = pendingRoster;
        void pendingRoster
          .then((gen) => enrichRoster(user, gen).then(() => refreshFriends(user)))
          .catch((error) => console.error('roster', error?.message || error))
          .finally(() => { if (user.rosterTask === pendingRoster) user.rosterTask = null; });
      } catch (error) {
        fail(ws, error);
        send(ws, { type: 'welcome', name: user.name, id: user.id, retention: user.retentionDays || 0, avatar: user.avatar || '' });
      }
      return;
    }

    const user = users.get(ws);
    if (!user) return;

    try {
      if (data.type === 'key') {
        if (!limited(ws, 'key')) await savePublicKey(ws, user, data.publicKey);
      } else if (data.type === 'ping') {
        send(ws, { type: 'pong' });
      } else if (data.type === 'push_save') {
        const saved = await savePushSubscription(user, data);
        send(ws, { type: 'push_saved', ok: saved.ok, missing: !!saved.missing });
      } else if (data.type === 'logout') {
        users.delete(ws);
        if (!socketsOf(user.id).length) {
          signedIn.delete(user.id);
          await markConnected(user, false);
        }
        await refreshFriends(user);
        if (ws.readyState === 1) ws.close();
      } else if (data.type === 'search') {
        if (!limited(ws, 'search')) await searchUsers(ws, user, data.query);
      } else if (data.type === 'friend_request') {
        if (!limited(ws, 'friend_request')) await addFriend(user, data.userId);
      } else if (data.type === 'friend_respond') {
        if (!limited(ws, 'friend_respond')) await respondFriend(user, data.userId, !!data.accept);
      } else if (data.type === 'open') {
        if (!limited(ws, 'open')) {
          if (data.groupId) await openGroup(ws, user, data.groupId, data.ticket);
          else await openThread(ws, user, data.userId, data.ticket);
        }
      } else if (data.type === 'history') {
        if (ws.historyBusy) return;
        ws.historyBusy = true;
        try { await olderThread(ws, user, data); }
        finally { ws.historyBusy = false; }
      } else if (data.type === 'group_create') {
        if (!limited(ws, 'group_create')) await createGroup(user, data.name, data.memberIds);
      } else if (data.type === 'group_leave') {
        if (!limited(ws, 'group_leave')) await leaveGroup(user, data.groupId);
      } else if (data.type === 'block') {
        if (!limited(ws, 'block')) await blockUser(user, data.userId);
      } else if (data.type === 'unblock') {
        if (!limited(ws, 'unblock')) await unblockUser(user, data.userId);
      } else if (data.type === 'library') {
        if (!limited(ws, 'library')) await listLibrary(ws, user, data);
      } else if (data.type === 'thread_search') {
        if (!limited(ws, 'thread_search')) await searchThread(ws, user, data);
      } else if (data.type === 'hide') {
        if (!limited(ws, 'hide')) await hideMessage(ws, user, data.messageId);
      } else if (data.type === 'clear') {
        if (!limited(ws, 'clear')) await clearThread(user, data.userId);
      } else if (data.type === 'retention') {
        if (!limited(ws, 'retention')) await saveRetention(user, data.days);
      } else if (data.type === 'avatar') {
        if (!limited(ws, 'avatar')) await saveAvatar(user, data.avatar);
      } else if (data.type === 'message') {
        const now = Date.now();
        if (now - ws.lastMsg < 300) return;
        ws.lastMsg = now;
        if (data.groupId) await sendGroupMessage(user, data.groupId, data.text, data.kind, data.mediaPath, data.replyTo);
        else await sendMessage(user, data.to, data.text, data.kind, data.mediaPath, data.replyTo);
      }
    } catch (error) {
      fail(ws, error);
    }
  });

  ws.on('close', () => {
    clearTimeout(timer);
    const user = users.get(ws);
    if (!user) return;
    users.delete(ws);
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`interweb rodando em http://localhost:${PORT}`));

setInterval(() => {
  for (const sock of wss.clients) if (sock.readyState === 1) sock.ping();
}, 20000);

setInterval(() => {
  const seen = new Set();
  for (const user of signedIn.values()) {
    if (!user || seen.has(user.id)) continue;
    seen.add(user.id);
    void purgeExpired(user).catch((err) => console.error('purge', err?.message || err));
  }
}, 15 * 60 * 1000);
