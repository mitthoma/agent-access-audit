// Which files of a repository on disk the audit looks at, and how it reads them.

import fs from 'node:fs';
import path from 'node:path';

const KNOWN = [
  'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md',
  '.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json',
];

export function repoFiles(root: string): { files: string[]; read: (file: string) => string | null } {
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
  return { files, read };
}
