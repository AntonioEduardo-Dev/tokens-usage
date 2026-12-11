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
- `/ranking`: benchmark dos modelos favoritos (score, tempo, tokens) ao lado do desempenho real no uso.
- `GET /api/opencode/usage`, `/daily`, `/models`: dados em JSON (`?days=`).
- `GET /api/opencode/history`: latência, tokens/s e taxa de erro por modelo no uso real (`?days=`).
- `GET /api/bench/runs` e `/api/bench/latest` (`?id=`): execuções do benchmark.
- `GET` e `PUT /api/opencode/limits`: limites salvos em `limits.json`.

## Benchmark de modelos

Roda no host (precisa de `opencode` e `python3`), não no container:

```bash
npm run bench                     # favoritos do opencode, 2 rodadas
npm run bench -- --rodadas 3
npm run bench -- --modelos opencode/hy4-flash-free nvidia/poolside/laguna-xs-2.1
```

Cada modelo recebe o mesmo prompt: escrever uma função Python, que é testada, e resolver um problema de lógica.
O resultado vai para `bench/results/<data>.json` (fora do git) e aparece em `/ranking`.
Score = qualidade × (tempo do mais rápido ÷ tempo do modelo) × 100.

Para rodar toda segunda às 9h, adicione no `crontab -e` (o cron não carrega o nvm, então use o PATH completo):

```
0 9 * * 1 cd $HOME/Projetos/Pessoal/tokens-usage && PATH=$HOME/.opencode/bin:$PATH python3 bench/bench-modelos.py >> /tmp/bench-modelos.log 2>&1
```

## Estrutura

```
server.js        rotas Express e páginas
opencode.js      leitura do SQLite (node:sqlite) e cálculo das janelas de limite
opencode.html    tela principal
index.html       consumo diário
report.html      relatório por modelo
ranking.html     ranking do benchmark
bench.js         leitura de bench/results/
bench/           script do benchmark e resultados
compose.yml      container (node:24-alpine) na porta 3100
```

## Notas

- Precisa de Node 22.5+ (usa `node:sqlite`).
- No Docker o container roda como uid 1000 porque o banco do opencode tem permissão 600.
