#!/usr/bin/env python3
"""Benchmark rápido dos modelos favoritos do OpenCode.

Lê os favoritos em ~/.local/state/opencode/model.json, roda o mesmo prompt em cada
modelo com `opencode run --format json --archived` e mede:
  - tempo total e tempo até o primeiro texto (TTFT aproximado);
  - tokens (input, output, reasoning) e custo informados pelo OpenCode;
  - acerto: a função Python gerada passa nos testes? a resposta de lógica bate?

Uso (na raiz do tokens-usage):
  npm run bench                       # favoritos, 2 rodadas
  npm run bench -- --rodadas 3        # mais rodadas
  npm run bench -- --modelos opencode/hy4-flash-free nvidia/poolside/laguna-xs-2.1

Cada execução grava bench/results/<data>.json; a página /ranking mostra a mais recente.

Score (0-100) = qualidade x velocidade relativa x 100, em que
  qualidade = fração de acertos (código + lógica) nas rodadas;
  velocidade relativa = tempo mediano do modelo mais rápido / tempo mediano do modelo.
Modelo que falhou em todas as rodadas fica com score 0.
"""
import argparse
import datetime
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time

RESULTS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "results")
PROMPT_VERSAO = 1
MODEL_STATE = os.path.expanduser("~/.local/state/opencode/model.json")

PROMPT = """Não use ferramentas e não crie arquivos. Faça duas coisas:

1) Escreva uma função Python `top_k(words: list[str], k: int) -> list[str]` que retorna as k palavras
mais frequentes, ignorando maiúsculas/minúsculas (retorne em minúsculas), ordenadas por frequência
decrescente e, em empate, em ordem alfabética. Se k for maior que o número de palavras distintas,
retorne todas. Coloque a função num único bloco ```python```.

2) Um trem sai às 14:40 a 80 km/h. Outro sai do mesmo ponto às 15:10 a 100 km/h, no mesmo sentido.
A que horas o segundo alcança o primeiro? Na última linha escreva exatamente `RESPOSTA: HH:MM`.
"""

RESPOSTA_ESPERADA = "17:10"

TESTES = r'''
assert top_k(["a","b","a","c","b","a"], 2) == ["a","b"], 1
assert top_k(["B","a","b","A"], 2) == ["a","b"], 2
assert top_k(["x","y","z"], 5) == ["x","y","z"], 3
assert top_k(["Dog","cat","dog","Cat","ant"], 3) == ["cat","dog","ant"], 4
assert top_k([], 3) == [], 5
print("PASS")
'''


def favoritos():
    with open(MODEL_STATE) as f:
        data = json.load(f)
    return [f"{m['providerID']}/{m['modelID']}" for m in data.get("favorite", [])]


def testar_codigo(texto, workdir):
    blocos = re.findall(r"```(?:python|py)?\s*\n(.*?)```", texto, re.S)
    if not blocos:
        return False, "sem bloco de código"
    codigo = next((b for b in blocos if "def top_k" in b), blocos[0])
    path = os.path.join(workdir, "cand.py")
    with open(path, "w") as f:
        f.write(codigo + "\n" + TESTES)
    try:
        r = subprocess.run([sys.executable, "-I", path], capture_output=True, text=True, timeout=15, cwd=workdir)
    except subprocess.TimeoutExpired:
        return False, "timeout no teste"
    if "PASS" in r.stdout:
        return True, ""
    erro = (r.stderr.strip().splitlines() or ["?"])[-1]
    return False, erro[:120]


def rodar(modelo, timeout, workdir):
    inicio = time.time()
    try:
        p = subprocess.run(
            ["opencode", "run", "--archived", "--format", "json", "-m", modelo, PROMPT],
            capture_output=True, text=True, timeout=timeout, cwd=workdir,
        )
        saida = p.stdout
        erro_proc = p.stderr.strip()[-300:] if p.returncode else ""
    except subprocess.TimeoutExpired as e:
        saida = (e.stdout or b"").decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        erro_proc = "timeout"
    fim = time.time()

    texto, primeiro_texto = [], None
    tok = {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0}
    custo, passos, erros = 0.0, 0, []
    for linha in saida.splitlines():
        try:
            ev = json.loads(linha)
        except json.JSONDecodeError:
            continue
        tipo, part = ev.get("type"), ev.get("part", {})
        if tipo == "text":
            texto.append(part.get("text", ""))
            t = (part.get("time") or {}).get("start") or ev.get("timestamp")
            if t and primeiro_texto is None:
                primeiro_texto = t / 1000
        elif tipo == "step_finish":
            passos += 1
            custo += part.get("cost") or 0
            t = part.get("tokens") or {}
            tok["input"] += t.get("input", 0)
            tok["output"] += t.get("output", 0)
            tok["reasoning"] += t.get("reasoning", 0)
            tok["cache_read"] += (t.get("cache") or {}).get("read", 0)
        elif tipo == "error":
            erros.append(json.dumps(ev.get("error", ev))[:200])

    texto = "".join(texto)
    codigo_ok, motivo = testar_codigo(texto, workdir) if texto else (False, "sem resposta")
    m = re.search(r"RESPOSTA:\s*(\d{1,2}:\d{2})", texto)
    logica_ok = bool(m and m.group(1).zfill(5) == RESPOSTA_ESPERADA)
    return {
        "modelo": modelo,
        "ok_execucao": bool(texto) and not erros and erro_proc != "timeout",
        "tempo_s": round(fim - inicio, 2),
        "ttft_s": round(primeiro_texto - inicio, 2) if primeiro_texto else None,
        "tokens": tok,
        "custo": custo,
        "passos": passos,
        "codigo_ok": codigo_ok,
        "codigo_motivo": motivo,
        "logica_ok": logica_ok,
        "logica_resposta": m.group(1) if m else None,
        "erros": erros or ([erro_proc] if erro_proc else []),
    }


def resumo(resultados):
    por_modelo = {}
    for r in resultados:
        por_modelo.setdefault(r["modelo"], []).append(r)
    linhas = []
    for modelo, rs in por_modelo.items():
        ok = [r for r in rs if r["ok_execucao"]]
        acertos = sum(r["codigo_ok"] + r["logica_ok"] for r in rs)
        tempo = round(statistics.median([r["tempo_s"] for r in ok]), 2) if ok else None
        saida = statistics.median([r["tokens"]["output"] + r["tokens"]["reasoning"] for r in ok]) if ok else None
        linhas.append({
            "modelo": modelo,
            "execucoes_ok": f"{len(ok)}/{len(rs)}",
            "qualidade": round(acertos / (2 * len(rs)), 2),
            "tempo_mediano_s": tempo,
            "tokens_saida_mediano": saida,
            "custo_total": round(sum(r["custo"] for r in rs), 6),
            "tok_por_s": round(saida / tempo, 1) if tempo and saida else None,
        })
    tempos = [l["tempo_mediano_s"] for l in linhas if l["tempo_mediano_s"] and l["qualidade"] > 0]
    mais_rapido = min(tempos) if tempos else None
    for l in linhas:
        t = l["tempo_mediano_s"]
        l["score"] = round(100 * l["qualidade"] * mais_rapido / t, 1) if t and mais_rapido else 0.0
    linhas.sort(key=lambda l: (-l["score"], -l["qualidade"], l["tempo_mediano_s"] or 1e9))
    return linhas


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rodadas", type=int, default=2)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--saida", help="arquivo JSON de saída (padrão: bench/results/<data>.json)")
    ap.add_argument("--modelos", nargs="*", help="sobrescreve a lista de favoritos")
    a = ap.parse_args()

    modelos = a.modelos or favoritos()
    inicio = datetime.datetime.now().astimezone()
    if not a.saida:
        os.makedirs(RESULTS_DIR, exist_ok=True)
        a.saida = os.path.join(RESULTS_DIR, inicio.strftime("%Y-%m-%dT%H-%M-%S") + ".json")
    meta = {"gerado_em": inicio.isoformat(timespec="seconds"), "prompt_versao": PROMPT_VERSAO,
            "rodadas": a.rodadas, "timeout_s": a.timeout, "modelos": modelos}
    print(f"{len(modelos)} modelos x {a.rodadas} rodadas -> {a.saida}", flush=True)
    workdir = tempfile.mkdtemp(prefix="bench-oc-")
    resultados = []
    for rodada in range(1, a.rodadas + 1):
        for modelo in modelos:
            r = rodar(modelo, a.timeout, workdir)
            r["rodada"] = rodada
            resultados.append(r)
            print(f"[{rodada}] {modelo}: {r['tempo_s']}s código={r['codigo_ok']} lógica={r['logica_ok']} "
                  f"out={r['tokens']['output']}+{r['tokens']['reasoning']} erros={r['erros'][:1]}", flush=True)
            with open(a.saida, "w") as f:
                json.dump({"meta": meta, "resultados": resultados}, f, indent=1, ensure_ascii=False)

    ranking = resumo(resultados)
    with open(a.saida, "w") as f:
        meta["concluido_em"] = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
        json.dump({"meta": meta, "resultados": resultados, "ranking": ranking}, f, indent=1, ensure_ascii=False)
    print("\nRANKING")
    for i, l in enumerate(ranking, 1):
        print(f"{i:2}. {l['modelo']:56} score={l['score']:5} qualidade={l['qualidade']} "
              f"tempo={l['tempo_mediano_s']}s ok={l['execucoes_ok']}")


if __name__ == "__main__":
    main()
