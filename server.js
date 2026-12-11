const express = require('express');
const opencode = require('./opencode');
const bench = require('./bench');
const app = express();
const port = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '64kb' }));

const daysParam = (q) => Math.min(Math.max(parseInt(q, 10) || 30, 1), 3650);
const page = (file) => (req, res) => res.sendFile(file, { root: __dirname });
app.get('/', page('opencode.html'));
app.get('/diario', page('index.html'));
app.get('/modelos', page('report.html'));
app.get('/ranking', page('ranking.html'));
app.get('/theme.css', page('theme.css'));
app.get('/opencode', (req, res) => res.redirect(301, '/'));
app.get('/report.html', (req, res) => res.redirect(301, '/modelos'));

app.get('/api/opencode/usage', (req, res) => {
  try {
    res.json(opencode.usage({ days: Math.min(daysParam(req.query.days), 365) }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/opencode/daily', (req, res) => {
  try {
    res.json(opencode.dailyRows({ days: daysParam(req.query.days) }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/opencode/models', (req, res) => {
  try {
    res.json(opencode.modelReport({ days: daysParam(req.query.days) }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/opencode/history', (req, res) => {
  try {
    res.json(opencode.modelHistory({ days: daysParam(req.query.days) }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/bench/runs', (req, res) => {
  res.json(bench.listRuns());
});

app.get('/api/bench/latest', (req, res) => {
  try {
    const run = bench.getRun(typeof req.query.id === 'string' ? req.query.id : null);
    if (!run) return res.status(404).json({ error: 'Nenhum benchmark concluído. Rode: npm run bench' });
    res.json(run);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/opencode/limits', (req, res) => {
  res.json(opencode.loadConfig());
});

app.put('/api/opencode/limits', (req, res) => {
  try {
    res.json(opencode.saveConfig(req.body));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.listen(port, () => {
  console.log(`http://localhost:${port}`);
});