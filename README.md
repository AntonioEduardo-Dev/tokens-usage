# Tokens Usage

Painel local de consumo de tokens do opencode. Lê o SQLite do opencode (`~/.local/share/opencode/opencode.db`) e mostra uso por sessão, dia, semana e modelo, comparado com limites configuráveis.

## Rodar com Docker

```bash
cd tokens-usage
docker compose up -d
```

Abra http://localhost:3100. Também sobe pela Dev Dashboard (`dev-dash`).

## Rodar localmente

```bash
cd tokens-usage
npm install
node server.js
# abra http://localhost:3000
```

Variáveis opcionais: `PORT` (padrão 3000) e `OPENCODE_DB` (caminho do banco).

## Telas e API

- `/`: uso e limites do opencode (sessão atual, hoje, semana).
- `/diario`: consumo diário.
- `/modelos`: relatório por modelo.
- `GET /api/opencode/usage`, `/daily`, `/models`: dados em JSON (`?days=`).
- `GET` e `PUT /api/opencode/limits`: limites salvos em `limits.json`.

## Estrutura

```
server.js        rotas Express e páginas
opencode.js      leitura do SQLite (node:sqlite) e cálculo das janelas de limite
opencode.html    tela principal
index.html       consumo diário
report.html      relatório por modelo
compose.yml      container (node:24-alpine) na porta 3100
```

## Notas

- Precisa de Node 22.5+ (usa `node:sqlite`).
- No Docker o container roda como uid 1000 porque o banco do opencode tem permissão 600.
