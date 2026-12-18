#!/usr/bin/env node
// Audits every repository in suite/repos.txt as it is right now, prints a
// table, and sends the totals to the platform. Exit code 1 if anything high
// was found or a repository could not be read.
//
//   node suite/check.ts
//   PLATFORM_URL=https://... PLATFORM_REPORT_TOKEN=... node suite/check.ts
//
// A report that cannot be sent is a warning. It does not change the exit code.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditRepo } from '../src/audit.ts';
import { fetchInto } from '../src/fetch.ts';
import { repoFiles } from '../src/files.ts';
import { passed, platformReport, readList, table, totals, type Checked } from '../src/suite.ts';

const repos = readList(fs.readFileSync(path.join(import.meta.dirname, 'repos.txt'), 'utf8'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-check-'));
const rows: Checked[] = [];
for (const repo of repos) {
  try {
    const dir = path.join(work, repo.replace('/', '__'));
    const { commit } = fetchInto(dir, repo);
    const { files, read } = repoFiles(dir);
    rows.push({ repo, commit, report: auditRepo(files, read) });
  } catch (err) {
    rows.push({ repo, commit: '', report: null, error: (err as Error).message.split('\n')[0].slice(0, 200) });
  }
}
fs.rmSync(work, { recursive: true, force: true });
console.log(table(rows));

const report = platformReport(rows, {
  at: new Date(),
  commit: process.env.GITHUB_SHA,
  url: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined,
});
const url = (process.env.PLATFORM_URL ?? '').replace(/\/+$/, '');
const token = process.env.PLATFORM_REPORT_TOKEN ?? '';
if (!url || !token) {
  console.log('\nPLATFORM_URL or PLATFORM_REPORT_TOKEN is not set, so the totals were not sent.');
} else if (!url.startsWith('https://')) {
  console.log('\nPLATFORM_URL is not https, so the totals were not sent.');
} else {
  try {
    const res = await fetch(`${url}/v1/products/agent-access-audit/reports`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(20_000),
    });
    const text = (await res.text()).slice(0, 300);
    console.log(res.ok ? `\nSent. The platform answered ${res.status}: ${text}` : `\n::warning::The platform refused the totals with ${res.status}: ${text}`);
  } catch (err) {
    console.log(`\n::warning::The totals could not be sent: ${(err as Error).message}`);
  }
}
process.exitCode = passed(totals(rows)) ? 0 : 1;
