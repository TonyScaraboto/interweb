// interweb — backend: Express + WebSocket, com autenticação via Supabase
require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createClient } = require('@supabase/supabase-js');

const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('Faltam SUPABASE_URL e SUPABASE_ANON_KEY. Copie .env.example para .env e preencha.');
  process.exit(1);
}

const PORT = process.env.PORT || 3000;
const MAX_TEXT = 500;
const AUTH_TIMEOUT_MS = 10000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const app = express();

// A URL e a chave "anon" são públicas por design; o frontend precisa delas.
app.get('/config.js', (_req, res) => {
  res.type('application/javascript').send(
    `window.INTERWEB_CONFIG = ${JSON.stringify({ url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY })};`
  );
});
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const users = new Map(); // ws -> { id, name, token, db, social }

const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const send = (ws, data) => { if (ws.readyState === 1) ws.send(JSON.stringify(data)); };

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

const stillOnline = (id) => socketsOf(id).length > 0;

function fail(ws, error) {
  const missing = error?.code === '42P01' || /schema cache|could not find the table|relation/i.test(error?.message || '');
  send(ws, {
    type: 'notice',
    text: missing
      ? 'Falta criar as tabelas no Supabase. Rode o arquivo supabase/schema.sql no SQL Editor.'
      : 'Não foi possível concluir. Tente de novo.',
  });
}

async function ensureProfile(db, user) {
  const { data: row, error } = await db.from('profiles').select('username').eq('id', user.id).maybeSingle();
  if (error) throw error;
  if (row) {
    user.name = row.username;
    return;
  }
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

async function roster(db, id) {
  const { data: links, error } = await db
    .from('friendships')
    .select('requester, addressee, status')
    .or(`requester.eq.${id},addressee.eq.${id}`);
  if (error) throw error;
  const otherIds = [...new Set((links || []).map((l) => (l.requester === id ? l.addressee : l.requester)))];
  const names = new Map();
  if (otherIds.length) {
    const { data: people, error: pErr } = await db.from('profiles').select('id, username').in('id', otherIds);
    if (pErr) throw pErr;
    for (const p of people || []) names.set(p.id, p.username);
  }
  const friends = [];
  const incoming = [];
  const outgoing = [];
  for (const link of links || []) {
    const other = link.requester === id ? link.addressee : link.requester;
    const item = { id: other, username: names.get(other) || 'usuário' };
    if (link.status === 'accepted') friends.push(item);
    else if (link.addressee === id) incoming.push(item);
    else outgoing.push(item);
  }
  friends.sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  incoming.sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  return { friends, incoming, outgoing };
}

async function pushRoster(user) {
  const social = await roster(user.db, user.id);
  user.social = social;
  sendTo(user.id, {
    type: 'roster',
    friends: social.friends,
    incoming: social.incoming,
    outgoing: social.outgoing.map((p) => p.id),
    online: social.friends.filter((f) => stillOnline(f.id)).map((f) => f.id),
  });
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
  const { data, error } = await user.db
    .from('profiles')
    .select('id, username')
    .ilike('username', `%${escapeLike(q)}%`)
    .neq('id', user.id)
    .limit(8);
  if (error) throw error;
  const social = user.social || { friends: [], incoming: [], outgoing: [] };
  const relation = (id) => {
    if (social.friends.some((f) => f.id === id)) return 'friend';
    if (social.incoming.some((f) => f.id === id)) return 'incoming';
    if (social.outgoing.some((f) => f.id === id)) return 'outgoing';
    return 'none';
  };
  send(ws, {
    type: 'search',
    results: (data || []).map((p) => ({ id: p.id, username: p.username, relation: relation(p.id) })),
  });
}

async function addFriend(user, otherId) {
  if (!UUID.test(otherId) || otherId === user.id) return;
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

async function openThread(ws, user, otherId) {
  if (!UUID.test(otherId) || !isFriend(user, otherId)) {
    send(ws, { type: 'notice', text: 'Só dá para conversar com um amigo aceito.' });
    return;
  }
  const friend = user.social.friends.find((f) => f.id === otherId);
  const { data, error } = await user.db
    .from('direct_messages')
    .select('sender, body, created_at')
    .or(`and(sender.eq.${user.id},recipient.eq.${otherId}),and(sender.eq.${otherId},recipient.eq.${user.id})`)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  const messages = (data || []).reverse().map((m) => ({
    from: m.sender,
    name: m.sender === user.id ? user.name : friend.username,
    text: m.body,
    time: Date.parse(m.created_at),
  }));
  send(ws, { type: 'thread', with: friend, messages });
}

async function sendMessage(user, otherId, text) {
  if (!UUID.test(otherId) || !isFriend(user, otherId)) {
    return sendTo(user.id, { type: 'notice', text: 'Só dá para conversar com um amigo aceito.' });
  }
  const body = clean(text, MAX_TEXT);
  if (!body) return;
  const { data, error } = await user.db
    .from('direct_messages')
    .insert({ sender: user.id, recipient: otherId, body })
    .select('created_at')
    .single();
  if (error) throw error;
  const friend = user.social.friends.find((f) => f.id === otherId);
  const msg = {
    type: 'message',
    from: user.id,
    to: otherId,
    name: user.name,
    peerName: friend?.username || 'usuário',
    text: body,
    time: Date.parse(data.created_at),
  };
  sendTo(user.id, msg);
  sendTo(otherId, msg);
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
  ws.lastMsg = 0;

  const timer = setTimeout(() => {
    if (!users.has(ws)) ws.close(4001, 'timeout');
  }, AUTH_TIMEOUT_MS);

  ws.on('message', async (raw) => {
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
      clearTimeout(timer);
      users.set(ws, user);
      try {
        await ensureProfile(user.db, user);
        await pushRoster(user);
        await refreshFriends(user);
      } catch (error) {
        fail(ws, error);
      }
      send(ws, { type: 'welcome', name: user.name, id: user.id });
      return;
    }

    const user = users.get(ws);
    if (!user) return;

    try {
      if (data.type === 'search') await searchUsers(ws, user, data.query);
      else if (data.type === 'friend_request') await addFriend(user, data.userId);
      else if (data.type === 'friend_respond') await respondFriend(user, data.userId, !!data.accept);
      else if (data.type === 'open') await openThread(ws, user, data.userId);
      else if (data.type === 'message') {
        const now = Date.now();
        if (now - ws.lastMsg < 300) return;
        ws.lastMsg = now;
        await sendMessage(user, data.to, data.text);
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
    if (stillOnline(user.id)) return;
    refreshFriends(user).catch(() => {});
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`interweb rodando em http://localhost:${PORT}`));
