#!/usr/bin/env node
// Usage: node src/cli.ts <path to a repository> [--json]
// Exit code: 0 when nothing high was found, 1 when something was, 2 for a bad call.

import fs from 'node:fs';
import path from 'node:path';
import { auditRepo, render } from './audit.ts';
import { repoFiles } from './files.ts';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const root = args.find((a) => !a.startsWith('--'));

if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error('Usage: agent-access-audit <path to a repository> [--json]');
  process.exit(2);
}

const { files, read } = repoFiles(root);
const report = auditRepo(files, read);
console.log(asJson ? JSON.stringify(report, null, 2) : render(report, path.basename(path.resolve(root))));
// Set, not process.exit(): exiting at once cut a large report off part way when the output went to another program.
process.exitCode = report.findings.some((f) => f.severity === 'high') ? 1 : 0;
