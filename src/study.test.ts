import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { auditRepo } from './audit.ts';
import { readProjects, summarise, type Row } from '../study/run.ts';

const TRIAGE = 'on: issues\npermissions:\n  contents: write\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: codex exec "triage ${{ github.event.issue.title }}"\n';
const NIGHTLY = 'on: workflow_dispatch\npermissions:\n  contents: write\njobs:\n  n:\n    runs-on: ubuntu-latest\n    steps:\n      - run: goose run --recipe r.yaml\n';
const row = (repo: string, files: Record<string, string>): Row => ({ group: 'g', repo, commit: 'c', date: '2026-12-13', workflows: Object.keys(files).length, report: auditRepo(Object.keys(files), (p) => files[p] ?? null) });

test('the study summary gives totals and never names a project', () => {
  const rows: Row[] = [
    row('owner-one/open-triage', { '.github/workflows/a.yml': TRIAGE }),
    row('owner-two/nightly-only', { '.github/workflows/b.yml': NIGHTLY }),
    row('owner-three/no-agent', { '.github/workflows/c.yml': 'on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' }),
    { group: 'g', repo: 'owner-four/gone', commit: '', date: '', workflows: 0, report: null, error: 'not found' },
  ];
  const text = summarise(rows);
  assert.match(text, /Projects read: 3 \(1 could not be fetched\)/);
  assert.match(text, /Run a coding agent in a workflow: 2/);
  assert.match(text, /Agent jobs: 2/);
  assert.match(text, /on an event an outsider can cause: 1/);
  assert.match(text, /no condition or action check limits: 1/);
  assert.match(text, /high outside-text-reaches-agent-with-access: 1, in 1/);
  for (const r of rows) for (const part of r.repo.split('/')) assert.ok(!text.includes(part), `${part} is not in the summary`);
});

test('the project list is readable and every entry is a plain owner/name with a full commit', () => {
  const projects = readProjects(path.join(import.meta.dirname, '../study/projects.csv'));
  assert.ok(projects.length >= 60);
  assert.equal(new Set(projects.map((p) => p.repo)).size, projects.length, 'no project twice');
  for (const p of projects) {
    assert.match(p.repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
    assert.match(p.commit, /^[0-9a-f]{40}$/);
    assert.ok(p.group === 'agent makers' || p.group === 'other projects');
  }
  assert.ok(fs.readFileSync(path.join(import.meta.dirname, '../.gitignore'), 'utf8').includes('study/.work'), 'fetched files and per-project results stay out of the repository');
});
