#!/usr/bin/env python3
"""Measure and gate agent-facing o200k_base token budgets for dev's native lavagna tool."""

import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]

# Identical strict o200k_base token ceilings to taekwondodev/lavagna measure-context.py
LIMITS = {
    "diff_approve": 90,
    "diff_with_comments": 140,
    "spec_with_quote_and_choice": 130,
    "bench_approve": 95,
}


def load_encoder():
    try:
        import tiktoken  # type: ignore
        return tiktoken.get_encoding("o200k_base")
    except Exception:
        return None


def main() -> None:
    node_script = """
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadLavagnaBundle } from './src/lavagna/load.ts';
import { startLavagnaServer } from './src/lavagna/server.ts';

const runGit = (cwd, args) => {
  const res = spawnSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
  if (res.status !== 0) throw new Error(String(res.stderr));
};

const runCase = async (req, submitBody) => {
  const bundle = loadLavagnaBundle(req);
  const srv = await startLavagnaServer(bundle);
  try {
    const origin = new URL(srv.url).origin;
    const wait = srv.waitResult();
    const resp = await fetch(`${srv.url}submit`, {
      method: 'POST',
      headers: { Origin: origin, 'Lavagna-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(submitBody),
    });
    if (!resp.ok) throw new Error(`submit failed: ${resp.status}`);
    const result = await wait;
    return JSON.stringify(result);
  } finally {
    await srv.close();
  }
};

const root = mkdtempSync(join(tmpdir(), 'dev-lavagna-ctx-'));
try {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  runGit(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'main.go'), 'package main\\nfunc main() {}\\n');
  runGit(repo, ['add', 'main.go']);
  runGit(repo, ['commit', '-m', 'init']);
  writeFileSync(join(repo, 'main.go'), 'package main\\nfunc main() { println("hi") }\\n');
  writeFileSync(join(repo, 'spec.md'), '# Spec\\n\\nKeep it stateless.\\n\\n## Model {id="model"}\\n- [one] One-shot {recommended}\\n- [two] Multi-round\\n');
  writeFileSync(join(repo, 'eval.json'), JSON.stringify({
    title: 'Eval',
    runs: ['base', 'new'],
    baseline: 'base',
    metrics: [{ id: 'score', label: 'Score', better: 'higher', values: [0.8, 0.9] }],
  }));

  const out = {
    diff_approve: await runCase({ mode: 'review', cwd: repo }, { verdict: 'approve' }),
    diff_with_comments: await runCase(
      { mode: 'review', cwd: repo },
      { verdict: 'changes', diff: [{ path: 'main.go', side: 'new', lines: '2', tag: 'drift', comment: 'Avoid println' }], acs: { 'AC-1': 'pass' } }
    ),
    spec_with_quote_and_choice: await runCase(
      { mode: 'spec', cwd: repo, targets: ['spec.md'] },
      { verdict: 'comment', doc: [{ file: 'spec.md', lines: '3', quote: 'Keep it stateless.', comment: 'Document retry' }], choices: { model: 'one' } }
    ),
    bench_approve: await runCase(
      { mode: 'bench', cwd: repo, targets: ['eval.json'] },
      { verdict: 'approve', bench: [{ metric: 'score', run: 'new', comment: 'Ship new' }] }
    ),
  };
  process.stdout.write(JSON.stringify(out));
} finally {
  rmSync(root, { recursive: true, force: true });
}
"""
    raw = subprocess.check_output(
        ["node", "--input-type=module", "-e", node_script],
        cwd=ROOT,
        text=True,
    )
    payloads = json.loads(raw)
    enc = load_encoder()

    # Format realistic tool-call + tool-result transcripts
    calls = {
        "diff_approve": '{"mode":"review"}\n' + payloads["diff_approve"],
        "diff_with_comments": '{"mode":"review"}\n' + payloads["diff_with_comments"],
        "spec_with_quote_and_choice": '{"mode":"spec","targets":["spec.md"]}\n' + payloads["spec_with_quote_and_choice"],
        "bench_approve": '{"mode":"bench","targets":["eval.json"]}\n' + payloads["bench_approve"],
    }

    checks = {}
    for name, text in calls.items():
        tokens = len(enc.encode(text)) if enc is not None else max(1, (len(text.encode()) + 3) // 4)
        checks[name] = {
            "bytes": len(text.encode()),
            "tokens": tokens,
            "limit": LIMITS[name],
            "pass": tokens <= LIMITS[name],
        }

    print(json.dumps({"encoding": "o200k_base" if enc is not None else "bytes_div_4_fallback", "checks": checks}, indent=2))
    failed = [k for k, v in checks.items() if not v["pass"]]
    if failed:
        print("context budget exceeded: " + ", ".join(failed), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
