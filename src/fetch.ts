// Fetches the few files the audit reads from a public repository, and
// nothing else. No account is needed and nothing is sent to the project.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/** The folders the audit looks in. Files at the top level come along with them. */
export const FOLDERS = ['.github', '.claude', '.cursor', '.vscode'];

export function git(dir: string, ...args: string[]): string {
  // No prompts, no hooks from the fetched repository, no links, no other protocols.
  return execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.symlinks=false', '-c', 'protocol.file.allow=never', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

export const isRepoName = (repo: string): boolean => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo);

/** Puts one commit's audit files in `dir`, which is emptied first. `ref` is a full commit hash or HEAD. */
export function fetchInto(dir: string, repo: string, ref = 'HEAD'): { commit: string; date: string } {
  if (!isRepoName(repo)) throw new Error(`Not a repository name: ${repo}`);
  if (ref !== 'HEAD' && !/^[0-9a-f]{40}$/.test(ref)) throw new Error(`Not a commit: ${ref}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', `https://github.com/${repo}`);
  git(dir, 'sparse-checkout', 'set', ...FOLDERS);
  git(dir, 'fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', ref);
  git(dir, 'checkout', '-q', 'FETCH_HEAD');
  return { commit: git(dir, 'rev-parse', 'HEAD'), date: git(dir, 'log', '-1', '--format=%cI').slice(0, 10) };
}
