// Leitura do uso do opencode direto do SQLite local e cálculo das janelas de limite
// (sessão de 5h, diária, semanal), no mesmo espírito da tela "Uso" do Claude.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.OPENCODE_DB
  || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'opencode.db');
const LIMITS_PATH = path.join(__dirname, 'limits.json');

const HOUR = 3600e3;
const DAY = 24 * HOUR;

const DEFAULT_CONFIG = {
  sessionHours: 5,
  weeklyReset: { weekday: 1, hour: 0 }, // 0=domingo … 6=sábado, horário local
  includeCacheRead: false,
  limits: [
    { id: 'session', label: 'Sessão atual', window: 'session', metric: 'tokens', limit: 4000000 },
    { id: 'daily', label: 'Hoje', window: 'daily', metric: 'tokens', limit: 5000000 },
    { id: 'weekly', label: 'Semanal — todos os modelos', window: 'weekly', metric: 'tokens', limit: 12000000 },
  ],
};

const WINDOWS = ['session', 'daily', 'weekly'];
const METRICS = ['tokens', 'requests', 'cost'];

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(LIMITS_PATH, 'utf8')) };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

// Valida e normaliza o que vem da UI antes de gravar.
function saveConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('config inválida');
  const num = (v, min, max, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} fora do intervalo`);
    return n;
  };
  const str = (v, max = 120) => (v == null ? '' : String(v).slice(0, max).trim());
  if (!Array.isArray(input.limits) || input.limits.length > 50) throw new Error('limits deve ser uma lista (máx. 50)');
  const cfg = {
    sessionHours: num(input.sessionHours ?? 5, 1, 24, 'sessionHours'),
    weeklyReset: {
      weekday: Math.trunc(num(input.weeklyReset?.weekday ?? 1, 0, 6, 'weekday')),
      hour: Math.trunc(num(input.weeklyReset?.hour ?? 0, 0, 23, 'hour')),
    },
    includeCacheRead: Boolean(input.includeCacheRead),
    limits: input.limits.map((l, i) => {
      if (!WINDOWS.includes(l.window)) throw new Error(`janela inválida no limite ${i + 1}`);
      if (!METRICS.includes(l.metric)) throw new Error(`métrica inválida no limite ${i + 1}`);
      const out = {
        id: str(l.id, 40) || `limit-${i + 1}`,
        label: str(l.label) || `Limite ${i + 1}`,
        window: l.window,
        metric: l.metric,
        limit: num(l.limit, 0, 1e13, `limite ${i + 1}`),
      };
      if (str(l.provider)) out.provider = str(l.provider);
      if (str(l.model)) out.model = str(l.model);
      return out;
    }),
  };
  fs.writeFileSync(LIMITS_PATH, JSON.stringify(cfg, null, 2) + '\n');
  return cfg;
}

function openDb() {
  return new DatabaseSync(DB_PATH, { readOnly: true });
}

// Mensagens do assistente desde `since` (ms), em ordem cronológica.
function readMessages(db, since) {
  const rows = db.prepare(`
    SELECT time_created AS t,
           json_extract(data, '$.model.providerID') AS provider,
           json_extract(data, '$.model.id') AS model,
           json_extract(data, '$.agent') AS agent,
           json_extract(data, '$.cost') AS cost,
           json_extract(data, '$.tokens.input') AS input,
           json_extract(data, '$.tokens.output') AS output,
           json_extract(data, '$.tokens.reasoning') AS reasoning,
           json_extract(data, '$.tokens.cache.read') AS cacheRead,
           json_extract(data, '$.tokens.cache.write') AS cacheWrite,
           session_id AS session
      FROM session_message
     WHERE type = 'assistant' AND time_created >= ?
     ORDER BY time_created`).all(since);
  return rows.map((r) => ({
    t: r.t,
    provider: r.provider || '?',
    model: r.model || '?',
    agent: r.agent || '',
    session: r.session,
    cost: r.cost || 0,
    input: r.input || 0,
    output: r.output || 0,
    reasoning: r.reasoning || 0,
    cacheRead: r.cacheRead || 0,
    cacheWrite: r.cacheWrite || 0,
  }));
}

function tokensOf(m, cfg) {
  return m.input + m.output + m.reasoning + m.cacheWrite + (cfg.includeCacheRead ? m.cacheRead : 0);
}

function metricOf(m, metric, cfg) {
  if (metric === 'requests') return 1;
  if (metric === 'cost') return m.cost;
  return tokensOf(m, cfg);
}

function matches(m, l) {
  if (l.provider && m.provider !== l.provider) return false;
  if (l.model && m.model !== l.model && `${m.provider}/${m.model}` !== l.model) return false;
  return true;
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function weeklyStart(now, reset) {
  const d = new Date(now);
  d.setHours(reset.hour, 0, 0, 0);
  const back = (d.getDay() - reset.weekday + 7) % 7;
  d.setDate(d.getDate() - back);
  if (d.getTime() > now) d.setDate(d.getDate() - 7);
  return d.getTime();
}

// Blocos de sessão: começa na hora cheia da primeira mensagem e dura N horas;
// a primeira mensagem depois do fim abre um bloco novo (como o Claude faz).
function currentSessionBlock(msgs, hours, now) {
  const len = hours * HOUR;
  let start = null;
  for (const m of msgs) {
    if (start === null || m.t >= start + len) {
      const d = new Date(m.t);
      d.setMinutes(0, 0, 0);
      start = d.getTime();
    }
  }
  if (start === null || now >= start + len) return null;
  return { start, end: start + len };
}

function windowFor(l, cfg, msgs, now) {
  if (l.window === 'daily') {
    const start = startOfDay(now);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    return { start, end: end.getTime() };
  }
  if (l.window === 'weekly') {
    const start = weeklyStart(now, cfg.weeklyReset);
    const end = new Date(start); end.setDate(end.getDate() + 7);
    return { start, end: end.getTime() };
  }
  return currentSessionBlock(msgs.filter((m) => matches(m, l)), cfg.sessionHours, now);
}

function groupByModel(msgs, cfg) {
  const map = new Map();
  for (const m of msgs) {
    const key = `${m.provider}/${m.model}`;
    let g = map.get(key);
    if (!g) {
      g = { key, provider: m.provider, model: m.model, requests: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, sessions: new Set() };
      map.set(key, g);
    }
    g.requests += 1;
    g.input += m.input; g.output += m.output; g.reasoning += m.reasoning;
    g.cacheRead += m.cacheRead; g.cacheWrite += m.cacheWrite;
    g.tokens += tokensOf(m, cfg);
    g.cost += m.cost;
    g.sessions.add(m.session);
  }
  return [...map.values()]
    .map((g) => ({ ...g, sessions: g.sessions.size }))
    .sort((a, b) => b.tokens - a.tokens);
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function usage({ days = 30 } = {}) {
  const cfg = loadConfig();
  const now = Date.now();
  const db = openDb();
  try {
    const since = Math.min(startOfDay(now) - (days - 1) * DAY, weeklyStart(now, cfg.weeklyReset) - DAY);
    const msgs = readMessages(db, since);

    const limits = cfg.limits.map((l) => {
      const win = windowFor(l, cfg, msgs, now);
      const inWin = win ? msgs.filter((m) => m.t >= win.start && m.t < win.end && matches(m, l)) : [];
      const used = inWin.reduce((a, m) => a + metricOf(m, l.metric, cfg), 0);
      const pct = l.limit > 0 ? (used / l.limit) * 100 : 0;
      // Ritmo médio desde o início da janela, para projetar se estoura antes do reset.
      let burnPerHour = 0;
      let projectedAt = null;
      if (win && used > 0) {
        burnPerHour = used / Math.max((now - win.start) / HOUR, 0.25);
        if (used < l.limit) {
          const eta = now + ((l.limit - used) / burnPerHour) * HOUR;
          if (eta < win.end) projectedAt = eta;
        }
      }
      return {
        ...l,
        used,
        pct,
        requests: inWin.length,
        windowStart: win?.start ?? null,
        resetsAt: win?.end ?? null,
        burnPerHour,
        projectedAt,
        byModel: groupByModel(inWin, cfg).slice(0, 8),
      };
    });

    const dayStart = startOfDay(now) - (days - 1) * DAY;
    const dailyMap = new Map();
    for (const m of msgs) {
      if (m.t < dayStart) continue;
      const k = dayKey(m.t);
      let d = dailyMap.get(k);
      if (!d) { d = { date: k, requests: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cost: 0, models: new Set() }; dailyMap.set(k, d); }
      d.requests += 1; d.tokens += tokensOf(m, cfg); d.input += m.input; d.output += m.output;
      d.cacheRead += m.cacheRead; d.cost += m.cost; d.models.add(m.model);
    }
    const daily = [];
    for (let i = days - 1; i >= 0; i--) {
      const k = dayKey(startOfDay(now) - i * DAY + 12 * HOUR);
      const d = dailyMap.get(k);
      daily.push(d ? { ...d, models: [...d.models] } : { date: k, requests: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cost: 0, models: [] });
    }

    const providers = [...new Set(msgs.map((m) => m.provider))].sort();
    const models = [...new Set(msgs.map((m) => `${m.provider}/${m.model}`))].sort();

    return {
      now,
      db: DB_PATH,
      config: cfg,
      limits,
      daily,
      models: groupByModel(msgs.filter((m) => m.t >= dayStart), cfg),
      providers,
      modelKeys: models,
    };
  } finally {
    db.close();
  }
}

function readPeriod(days) {
  const cfg = loadConfig();
  const since = startOfDay(Date.now()) - (days - 1) * DAY;
  const db = openDb();
  try {
    return { cfg, since, msgs: readMessages(db, since) };
  } finally {
    db.close();
  }
}

// Uma linha por dia e agente (build, plan…), para a tela de consumo diário.
function dailyRows({ days = 30 } = {}) {
  const { cfg, msgs } = readPeriod(days);
  const map = new Map();
  for (const m of msgs) {
    const key = `${dayKey(m.t)}|${m.agent}`;
    let r = map.get(key);
    if (!r) {
      r = { period: dayKey(m.t), agent: m.agent || '—', models: new Set(), sessions: new Set(), requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, totalCost: 0 };
      map.set(key, r);
    }
    r.models.add(`${m.provider}/${m.model}`);
    r.sessions.add(m.session);
    r.requests += 1;
    r.inputTokens += m.input;
    r.outputTokens += m.output;
    r.reasoningTokens += m.reasoning;
    r.cacheCreationTokens += m.cacheWrite;
    r.cacheReadTokens += m.cacheRead;
    r.totalTokens += tokensOf(m, cfg);
    r.totalCost += m.cost;
  }
  const rows = [...map.values()].map(({ models, sessions, ...r }) => ({ ...r, modelsUsed: [...models], sessions: sessions.size }));
  return { includeCacheRead: cfg.includeCacheRead, rows };
}

// Relatório por modelo, com o peso de cada um nos limites de tokens configurados.
function modelReport({ days = 30 } = {}) {
  const { cfg, msgs } = readPeriod(days);
  const tokenLimit = (w) => cfg.limits.find((l) => l.window === w && l.metric === 'tokens' && !l.provider && !l.model)?.limit || 0;
  const sessionLimit = tokenLimit('session');
  const weeklyLimit = tokenLimit('weekly');
  const models = groupByModel(msgs, cfg).map((g) => {
    const tokensPerRequest = g.tokens / g.requests;
    return {
      name: g.key,
      provider: g.provider,
      model: g.model,
      requests: g.requests,
      sessions: g.sessions,
      inputTokens: g.input,
      outputTokens: g.output,
      reasoningTokens: g.reasoning,
      cacheReadTokens: g.cacheRead,
      cacheCreationTokens: g.cacheWrite,
      totalTokens: g.tokens,
      cost: g.cost,
      tokensPerRequest,
      tokensPerSession: g.tokens / g.sessions,
      outputRatio: g.input ? g.output / g.input : 0,
      cacheHitRatio: g.input + g.cacheRead ? g.cacheRead / (g.input + g.cacheRead) : 0,
      costPer1kTokens: g.tokens ? (g.cost / g.tokens) * 1000 : 0,
      requestsPerSessionLimit: sessionLimit && tokensPerRequest ? sessionLimit / tokensPerRequest : null,
      requestsPerWeeklyLimit: weeklyLimit && tokensPerRequest ? weeklyLimit / tokensPerRequest : null,
    };
  });
  return { includeCacheRead: cfg.includeCacheRead, sessionLimit, weeklyLimit, sessionHours: cfg.sessionHours, models };
}

// Desempenho real por modelo no uso do dia a dia: latência e velocidade de cada resposta.
// Complementa o benchmark (bench/), que mede todos os modelos com o mesmo prompt.
function modelHistory({ days = 30 } = {}) {
  const db = openDb();
  try {
    const rows = db.prepare(`
      SELECT json_extract(data, '$.model.providerID') || '/' || json_extract(data, '$.model.id') AS name,
             json_extract(data, '$.time.created') AS created,
             json_extract(data, '$.time.completed') AS completed,
             coalesce(json_extract(data, '$.tokens.output'), 0) + coalesce(json_extract(data, '$.tokens.reasoning'), 0) AS out,
             json_extract(data, '$.error') IS NOT NULL AS failed
        FROM session_message
       WHERE type = 'assistant' AND time_created >= ?`).all(Date.now() - days * DAY);
    const groups = new Map();
    for (const r of rows) {
      let g = groups.get(r.name);
      if (!g) { g = { requests: 0, errors: 0, latency: [], tps: [] }; groups.set(r.name, g); }
      g.requests++;
      if (r.failed) { g.errors++; continue; }
      if (r.created && r.completed > r.created) {
        const s = (r.completed - r.created) / 1000;
        g.latency.push(s);
        if (r.out > 20) g.tps.push(r.out / s); // respostas curtas distorcem tokens/s
      }
    }
    const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
    const models = {};
    for (const [name, g] of groups) {
      models[name] = {
        requests: g.requests,
        errorRate: g.errors / g.requests,
        latencyMedianS: median(g.latency),
        tokensPerSecondMedian: median(g.tps),
      };
    }
    return { days, models };
  } finally {
    db.close();
  }
}

module.exports = { usage, dailyRows, modelReport, modelHistory, loadConfig, saveConfig, DEFAULT_CONFIG };
