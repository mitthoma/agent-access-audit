// The nightly check of my own repositories: totals, a table, and the report
// the platform keeps.
//
// Unlike the study, these are my repositories, so each is named next to what
// was found in it.

import type { Report, Severity } from './audit.ts';

export interface Checked {
  repo: string;
  commit: string;
  /** null when the repository could not be read */
  report: Report | null;
  error?: string;
}

export interface Totals {
  repos: number;
  unread: number;
  workflows: number;
  agentJobs: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const count = (report: Report, severity: Severity) => report.findings.filter((f) => f.severity === severity).length;

export function readList(text: string): string[] {
  const repos = text.split('\n').map((line) => line.replace(/#.*/, '').trim()).filter(Boolean);
  for (const repo of repos) if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`Not a repository name: ${repo}`);
  const twice = repos.find((repo, i) => repos.indexOf(repo) !== i);
  if (twice) throw new Error(`${twice} is listed twice.`);
  if (repos.length === 0) throw new Error('The list is empty.');
  return repos;
}

export function totals(rows: Checked[]): Totals {
  const read = rows.flatMap((r) => (r.report ? [r.report] : []));
  const sum = (of: (report: Report) => number) => read.reduce((n, report) => n + of(report), 0);
  return {
    repos: rows.length,
    unread: rows.length - read.length,
    workflows: sum((r) => r.filesRead.filter((f) => WORKFLOW.test(f)).length),
    agentJobs: sum((r) => r.agentJobs.length),
    high: sum((r) => count(r, 'high')),
    medium: sum((r) => count(r, 'medium')),
    low: sum((r) => count(r, 'low')),
    info: sum((r) => count(r, 'info')),
  };
}

/** Passing means every repository was read and none has a high finding. One that could not be read is not a pass. */
export const passed = (t: Totals): boolean => t.unread === 0 && t.high === 0;

export function table(rows: Checked[]): string {
  const lines = ['Repository                      Workflows  Agent jobs  High  Medium  Low'];
  for (const row of rows) {
    if (!row.report) { lines.push(`${row.repo.padEnd(32)}could not be read: ${row.error ?? 'no reason given'}`); continue; }
    const r = row.report;
    const cells = [r.filesRead.filter((f) => WORKFLOW.test(f)).length, r.agentJobs.length, count(r, 'high'), count(r, 'medium'), count(r, 'low')];
    lines.push(row.repo.padEnd(32) + [9, 12, 6, 8, 5].map((width, i) => String(cells[i]).padStart(width)).join(''));
  }
  const t = totals(rows);
  lines.push('', passed(t)
    ? `${t.repos} repositories read. ${t.agentJobs} ${t.agentJobs === 1 ? 'job runs' : 'jobs run'} a coding agent. Nothing high.`
    : `${t.high} high ${t.high === 1 ? 'finding' : 'findings'}, ${t.unread} of ${t.repos} repositories not read. This is a failure.`);
  for (const row of rows) for (const f of row.report?.findings.filter((x) => x.severity === 'high' || x.severity === 'medium') ?? []) {
    lines.push('', `[${f.severity.toUpperCase()}] ${row.repo} ${f.file}:${f.line}${f.job ? `  job "${f.job}"` : ''}`, `  ${f.what}`, `  What to do: ${f.fix}`);
  }
  return lines.join('\n');
}

/** What is sent to mitthoma/platform. Counts only: the findings themselves stay in the log. */
export function platformReport(rows: Checked[], run: { at: Date; commit?: string; url?: string }) {
  const t = totals(rows);
  const report: { kind: 'suite'; ranAt: string; ok: boolean; figures: Totals; commit?: string; url?: string; note?: string } = {
    kind: 'suite',
    ranAt: run.at.toISOString().replace(/\.\d+Z$/, 'Z'),
    ok: passed(t),
    figures: t,
  };
  if (run.commit && /^[0-9a-f]{7,40}$/.test(run.commit)) report.commit = run.commit;
  if (run.url?.startsWith('https://')) report.url = run.url;
  const unread = rows.filter((r) => !r.report).map((r) => r.repo);
  if (unread.length) report.note = `Not read: ${unread.join(', ')}`.slice(0, 300);
  return report;
}
