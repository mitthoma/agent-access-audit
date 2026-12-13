#!/usr/bin/env node
// Usage: node src/cli.ts <path to a repository> [--json]
// Exit code: 0 when nothing high was found, 1 when something was, 2 for a bad call.

import fs from 'node:fs';
import path from 'node:path';
import { auditRepo, render } from './audit.ts';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const root = args.find((a) => !a.startsWith('--'));

if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error('Usage: agent-access-audit <path to a repository> [--json]');
  process.exit(2);
}

const KNOWN = [
  'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md',
  '.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json',
];

const files: string[] = KNOWN.filter((f) => fs.existsSync(path.join(root, f)));
const workflows = path.join(root, '.github', 'workflows');
if (fs.existsSync(workflows)) {
  for (const name of fs.readdirSync(workflows)) files.push(`.github/workflows/${name}`);
}

const read = (file: string) => {
  const full = path.join(root, file);
  // Only regular files inside the repository are read. A link pointing elsewhere is skipped.
  if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) return null;
  return fs.readFileSync(full, 'utf8');
};

const report = auditRepo(files, read);
console.log(asJson ? JSON.stringify(report, null, 2) : render(report, path.basename(path.resolve(root))));
process.exit(report.findings.some((f) => f.severity === 'high') ? 1 : 0);
