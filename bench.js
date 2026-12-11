// Leitura dos resultados do benchmark de modelos (gerados por bench/bench-modelos.py).
const fs = require('fs');
const path = require('path');

const RESULTS_DIR = path.join(__dirname, 'bench', 'results');
const FILE_RE = /^[\w.-]+\.json$/;

// Execuções concluídas (com ranking), da mais recente para a mais antiga.
function listRuns() {
  let files = [];
  try {
    files = fs.readdirSync(RESULTS_DIR).filter((f) => FILE_RE.test(f));
  } catch {
    return [];
  }
  return files.sort().reverse().map((file) => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, file), 'utf8'));
      return {
        id: file.replace(/\.json$/, ''),
        geradoEm: data.meta?.gerado_em || null,
        concluido: Array.isArray(data.ranking),
        modelos: data.meta?.modelos?.length || 0,
        rodadas: data.meta?.rodadas || null,
      };
    } catch {
      return { id: file.replace(/\.json$/, ''), geradoEm: null, concluido: false, invalido: true };
    }
  });
}

// Uma execução pelo id; sem id, a concluída mais recente.
function getRun(id) {
  const runs = listRuns();
  const run = id ? runs.find((r) => r.id === id) : runs.find((r) => r.concluido);
  if (!run || run.invalido) return null;
  return JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, `${run.id}.json`), 'utf8'));
}

module.exports = { listRuns, getRun };
