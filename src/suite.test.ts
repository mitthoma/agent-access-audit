import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Finding, Report } from './audit.ts';
import { passed, platformReport, readList, table, totals, type Checked } from './suite.ts';

const finding = (severity: Finding['severity']): Finding => ({ severity, rule: 'r', file: '.github/workflows/a.yml', line: 3, job: 'j', what: 'What was found.', why: 'Why.', fix: 'Do this.' });
const report = (workflows: number, agentJobs: number, findings: Finding[] = []): Report => ({
  agentJobs: Array.from({ length: agentJobs }, () => ({}) as Report['agentJobs'][number]),
  findings,
  notFollowed: [],
  filesRead: ['AGENTS.md', ...Array.from({ length: workflows }, (_, i) => `.github/workflows/w${i}.yml`)],
});
const clean: Checked[] = [
  { repo: 'me/one', commit: 'a'.repeat(40), report: report(3, 1, [finding('info')]) },
  { repo: 'me/two', commit: 'b'.repeat(40), report: report(2, 0, [finding('low')]) },
];

test('the list of repositories is read strictly', () => {
  assert.deepEqual(readList('# a comment\nme/one\n\n  me/two  # trailing\n'), ['me/one', 'me/two']);
  assert.throws(() => readList('me/one\nnot a repo\n'), /Not a repository name/);
  assert.throws(() => readList('me/one\nme/one\n'), /listed twice/);
  assert.throws(() => readList('# nothing\n'), /empty/);
  // The real list parses, and this repository is on it.
  assert.ok(readList(fs.readFileSync(new URL('../suite/repos.txt', import.meta.url), 'utf8')).includes('mitthoma/agent-access-audit'));
});

test('totals add up across repositories, counting only workflow files as workflows', () => {
  assert.deepEqual(totals(clean), { repos: 2, unread: 0, workflows: 5, agentJobs: 1, high: 0, medium: 0, low: 1, info: 1 });
  assert.equal(passed(totals(clean)), true);
});

test('one high finding fails the check, and the table says which repository and what to do', () => {
  const rows = [...clean, { repo: 'me/three', commit: 'c'.repeat(40), report: report(1, 1, [finding('high'), finding('medium')]) }];
  assert.equal(passed(totals(rows)), false);
  const text = table(rows);
  assert.match(text, /1 high finding, 0 of 3 repositories not read\. This is a failure\./);
  assert.match(text, /\[HIGH\] me\/three \.github\/workflows\/a\.yml:3 {2}job "j"\n {2}What was found\.\n {2}What to do: Do this\./);
  assert.match(text, /\[MEDIUM\] me\/three/);
  assert.doesNotMatch(text, /\[LOW\]|\[INFO\]/, 'low and info are counted, not printed in full');
});

test('a repository that could not be read is a failure, not a clean result', () => {
  const rows: Checked[] = [...clean, { repo: 'me/gone', commit: '', report: null, error: 'repository not found' }];
  const t = totals(rows);
  assert.deepEqual([t.repos, t.unread, t.high], [3, 1, 0]);
  assert.equal(passed(t), false);
  assert.match(table(rows), /me\/gone {25}could not be read: repository not found/);
  assert.equal(platformReport(rows, { at: new Date('2026-12-18T09:00:00.123Z') }).note, 'Not read: me/gone');
});

test('a clean run reads as one', () => {
  assert.match(table(clean), /2 repositories read\. 1 job runs a coding agent\. Nothing high\.$/);
});

test('the report for the platform carries counts and nothing about what was found', () => {
  const out = platformReport(clean, { at: new Date('2026-12-18T09:00:00.123Z'), commit: 'f9b6426', url: 'https://github.com/mitthoma/agent-access-audit/actions/runs/1' });
  assert.deepEqual(out, {
    kind: 'suite',
    ranAt: '2026-12-18T09:00:00Z',
    ok: true,
    figures: { repos: 2, unread: 0, workflows: 5, agentJobs: 1, high: 0, medium: 0, low: 1, info: 1 },
    commit: 'f9b6426',
    url: 'https://github.com/mitthoma/agent-access-audit/actions/runs/1',
  });
  assert.ok(!JSON.stringify(out).includes('What was found'));
  const odd = platformReport(clean, { at: new Date('2026-12-18T09:00:00Z'), commit: 'main', url: 'http://example.com' });
  assert.ok(!('commit' in odd) && !('url' in odd));
});
