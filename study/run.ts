// Runs the audit over the projects listed in projects.csv and prints totals.
// Set PROJECTS to another list, such as the one find-projects.sh writes.
//
//   node study/run.ts            each project's default branch as it is now
//   node study/run.ts --pinned   the commit recorded in projects.csv
//   node study/run.ts --reuse    audit what an earlier run fetched, without fetching again
//
// For each project it fetches one commit, and from it only the workflow and
// agent-settings folders plus the files at the top level. Nothing from a
// project is run. Everything fetched, and the per-project results, go in
// study/.work, which is not committed: the totals are what gets published.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { auditRepo, type Report } from '../src/audit.ts';
import { repoFiles } from '../src/files.ts';

const here = import.meta.dirname;
const work = path.join(here, '.work');
const pinned = process.argv.includes('--pinned');
const reuse = process.argv.includes('--reuse');
const FOLDERS = ['.github', '.claude', '.cursor', '.vscode'];

interface Project { group: string; repo: string; commit: string }

export function readProjects(file: string): Project[] {
  const [head, ...rows] = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => line.split(','));
  const at = (name: string) => head.indexOf(name);
  return rows.map((r) => ({ group: r[at('group')], repo: r[at('repo')], commit: r[at('commit')] }));
}

function git(dir: string, ...args: string[]): string {
  // No prompts, no hooks from the fetched repository, no links, no other protocols.
  return execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.symlinks=false', '-c', 'protocol.file.allow=never', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

function fetchProject(p: Project): { dir: string; commit: string; date: string } {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(p.repo)) throw new Error(`Not a repository name: ${p.repo}`);
  const dir = path.join(work, 'repos', p.repo.replace('/', '__'));
  if (reuse && fs.existsSync(path.join(dir, '.git'))) return { dir, commit: git(dir, 'rev-parse', 'HEAD'), date: git(dir, 'log', '-1', '--format=%cI').slice(0, 10) };
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', `https://github.com/${p.repo}`);
  git(dir, 'sparse-checkout', 'set', ...FOLDERS);
  git(dir, 'fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', pinned && /^[0-9a-f]{40}$/.test(p.commit) ? p.commit : 'HEAD');
  git(dir, 'checkout', '-q', 'FETCH_HEAD');
  return { dir, commit: git(dir, 'rev-parse', 'HEAD'), date: git(dir, 'log', '-1', '--format=%cI').slice(0, 10) };
}

export interface Row { group: string; repo: string; commit: string; date: string; workflows: number; report: Report | null; error?: string }

/** Totals only. No project is named next to a finding. */
export function summarise(rows: Row[]): string {
  const ok = rows.filter((r) => r.report);
  const withAgent = ok.filter((r) => r.report!.agentJobs.length);
  const jobs = withAgent.flatMap((r) => r.report!.agentJobs);
  const outsider = withAgent.filter((r) => r.report!.agentJobs.some((j) => j.outsiderTriggers.length));
  const open = withAgent.filter((r) => r.report!.agentJobs.some((j) => j.outsiderTriggers.length && !j.gate && !j.actionChecksWriteAccess));
  const out = [
    `Projects read: ${ok.length}${rows.length > ok.length ? ` (${rows.length - ok.length} could not be fetched)` : ''}`,
    `Run a coding agent in a workflow: ${withAgent.length}`,
    `Agent jobs: ${jobs.length}`,
    `Projects with an agent job on an event an outsider can cause: ${outsider.length}`,
    `  of those, with at least one such job that no condition or action check limits: ${open.length}`,
    '',
    'Agents, by projects using them:',
    ...tally(withAgent.flatMap((r) => [...new Set(r.report!.agentJobs.map((j) => j.agent))])).map(([k, n]) => `  ${k}: ${n}`),
    '',
    'Findings (rule: findings, in how many projects):',
  ];
  const by = new Map<string, { n: number; repos: Set<string> }>();
  for (const r of ok) for (const f of r.report!.findings) {
    const k = `${f.severity} ${f.rule}`;
    const e = by.get(k) ?? { n: 0, repos: new Set<string>() };
    e.n++; e.repos.add(r.repo); by.set(k, e);
  }
  const order = ['high', 'medium', 'low', 'info'];
  for (const [k, e] of [...by].sort((a, b) => order.indexOf(a[0].split(' ')[0]) - order.indexOf(b[0].split(' ')[0]) || a[0].localeCompare(b[0]))) {
    out.push(`  ${k}: ${e.n}, in ${e.repos.size}`);
  }
  return out.join('\n') + '\n';
}

function tally(items: string[]): [string, number][] {
  const m = new Map<string, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

if (import.meta.main) {
  const projects = readProjects(process.env.PROJECTS ?? path.join(here, 'projects.csv'));
  const rows: Row[] = [];
  for (const p of projects) {
    try {
      const { dir, commit, date } = fetchProject(p);
      const { files, read } = repoFiles(dir);
      rows.push({ group: p.group, repo: p.repo, commit, date, workflows: files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).length, report: auditRepo(files, read) });
      process.stderr.write(`read ${p.repo}\n`);
    } catch (err) {
      rows.push({ group: p.group, repo: p.repo, commit: '', date: '', workflows: 0, report: null, error: String((err as Error).message).split('\n')[0] });
      process.stderr.write(`FAILED ${p.repo}\n`);
    }
  }
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'results.json'), JSON.stringify(rows, null, 1));
  console.log(summarise(rows));
  console.log(`Per-project results: ${path.join(work, 'results.json')} (not committed)`);
}
