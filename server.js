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
const MAX_HISTORY = 50;
const MAX_TEXT = 500;
const AUTH_TIMEOUT_MS = 10000;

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

const history = [];
const users = new Map(); // ws -> { id, name }

const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

function broadcast(data) {
  const msg = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === 1 && users.has(client)) client.send(msg);
  }
}

function onlineList() {
  const byId = new Map();
  for (const u of users.values()) byId.set(u.id, u.name);
  return [...byId.values()];
}
const sendOnline = () => broadcast({ type: 'online', users: onlineList() });

function pushHistory(item) {
  history.push(item);
  if (history.length > MAX_HISTORY) history.shift();
}

const stillOnline = (id) => [...users.values()].some((u) => u.id === id);

// Valida o token (JWT) com o Supabase
async function authenticate(token) {
  if (!token || typeof token !== 'string') return null;
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return null;
  const user = data.user;
  const name =
    clean(user.user_metadata?.username, 20) ||
    clean((user.email || '').split('@')[0], 20) ||
    'usuário';
  return { id: user.id, name };
}

wss.on('connection', (ws) => {
  ws.lastMsg = 0;

  // Conexão que não se autentica a tempo é derrubada
  const timer = setTimeout(() => {
    if (!users.has(ws)) ws.close(4001, 'timeout');
  }, AUTH_TIMEOUT_MS);

  ws.on('message', async (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    // Entrada na sala: exige token válido do Supabase
    if (data.type === 'join') {
      if (users.has(ws) || ws.authenticating) return;
      ws.authenticating = true;
      const user = await authenticate(data.token).catch(() => null);
      ws.authenticating = false;
      if (ws.readyState !== 1 || users.has(ws)) return;
      if (!user) {
        ws.send(JSON.stringify({ type: 'auth_error' }));
        ws.close(4003, 'unauthorized');
        return;
      }
      clearTimeout(timer);
      users.set(ws, user);
      // Conta depois de registrar: duas abas que autenticam juntas não anunciam "entrou" duas vezes.
      const first = [...users.values()].filter((u) => u.id === user.id).length === 1;
      ws.send(JSON.stringify({ type: 'welcome', name: user.name, history }));
      if (first) {
        const note = { type: 'system', text: `${user.name} entrou`, time: Date.now() };
        pushHistory(note);
        broadcast(note);
      }
      sendOnline();
      return;
    }

    // Mensagem: só de quem já está autenticado
    if (data.type === 'message') {
      const user = users.get(ws);
      if (!user) return;
      const text = clean(data.text, MAX_TEXT);
      if (!text) return;
      const now = Date.now();
      if (now - ws.lastMsg < 300) return;
      ws.lastMsg = now;
      const msg = { type: 'message', name: user.name, text, time: now };
      pushHistory(msg);
      broadcast(msg);
    }
  });

  ws.on('close', () => {
    clearTimeout(timer);
    const user = users.get(ws);
    if (!user) return;
    users.delete(ws);
    if (!stillOnline(user.id)) {
      const note = { type: 'system', text: `${user.name} saiu`, time: Date.now() };
      pushHistory(note);
      broadcast(note);
    }
    sendOnline();
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`interweb rodando em http://localhost:${PORT}`));
