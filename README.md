# interweb

Chat simples em tempo real. Backend em Node.js (Express + WebSocket) e frontend em HTML/CSS/JS puro.

## Como rodar

```bash
npm install
npm start
```

Abra http://localhost:3000 em várias abas (ou em outros dispositivos da mesma rede, usando o IP da máquina) e converse.

Para mudar a porta: `PORT=8080 npm start`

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

Hospede em qualquer serviço que rode Node.js (Render, Railway, Fly.io, VPS). O frontend já usa `wss://` automaticamente quando a página está em HTTPS.
