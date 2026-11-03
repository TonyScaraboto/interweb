# interweb

Chat simples em tempo real. Backend em Node.js (Express + WebSocket) e frontend em HTML/CSS/JS puro.

## Como rodar

Copie `.env.example` para `.env` e preencha `SUPABASE_URL` e `SUPABASE_ANON_KEY`.

```bash
npm install
npm start
```



## Estrutura

- `server.js` — servidor: serve o frontend e gerencia as conexões WebSocket
- `public/index.html` — interface do chat

## O que ele faz

- Sala única com mensagens em tempo real
- Apelido escolhido na entrada (nomes repetidos recebem um número)
- Lista de quem está online e avisos de entrada/saída
- Histórico das últimas 50 mensagens para quem entra (fica na memória; reiniciar o servidor apaga)
- Reconexão automática e limite simples contra flood

## Para publicar na internet

O `render.yaml` descreve um Web Service no Render. No painel, crie um Blueprint a partir deste repositório e preencha `SUPABASE_URL` e `SUPABASE_ANON_KEY`. O plano gratuito dorme depois de um tempo sem visitas; a primeira abertura seguinte demora cerca de um minuto, e o histórico do chat (que fica na memória) zera quando o serviço reinicia.

O frontend já usa `wss://` automaticamente quando a página está em HTTPS.
