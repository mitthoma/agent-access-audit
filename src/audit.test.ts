import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditRepo, auditSettings, auditWorkflow, render } from './audit.ts';

// The shape behind the public incidents: anyone opens an issue, its title goes
// into the prompt, and the job can write to the repository.
const TRIAGE = `name: Triage
on:
  issues:
    types: [opened]
permissions:
  contents: write
  issues: write
jobs:
  triage:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: anthropics/claude-code-action@v1
        with:
          prompt: "Triage this issue: \${{ github.event.issue.title }}"
          anthropic_api_key: \${{ secrets.ANTHROPIC_API_KEY }}
        env:
          NPM_TOKEN: \${{ secrets.NPM_TOKEN }}
`;

const rules = (text: string) => auditWorkflow('.github/workflows/x.yml', text).findings.map((f) => `${f.severity}:${f.rule}`);

test('issue text in the prompt of an agent that can write is the high finding', () => {
  const { agentJobs, findings } = auditWorkflow('.github/workflows/triage.yml', TRIAGE);
  assert.equal(agentJobs.length, 1);
  const job = agentJobs[0];
  assert.equal(job.agent, 'Claude Code');
  assert.deepEqual(job.outsiderTriggers, ['issues']);
  assert.deepEqual(job.writes, ['contents', 'issues']);
  assert.deepEqual(job.secrets, ['NPM_TOKEN'], 'the model key is expected and not counted');
  assert.equal(job.outsideText[0].line, 15);

  const high = findings.find((f) => f.rule === 'outside-text-reaches-agent-with-access');
  assert.equal(high?.severity, 'high');
  assert.equal(high?.line, 15);
  assert.match(high!.what, /github\.event\.issue\.title/);
  assert.match(high!.what, /write access to contents, issues and secrets NPM_TOKEN/);
  assert.ok(findings.some((f) => f.rule === 'token-left-in-checkout' && f.severity === 'medium'));
});

test('the official action checks write access itself, so the trigger alone is medium', () => {
  const noText = TRIAGE.replace('github.event.issue.title', 'github.event.issue.number');
  const { agentJobs, findings } = auditWorkflow('w.yml', noText);
  assert.equal(agentJobs[0].actionChecksWriteAccess, true);
  assert.ok(!findings.some((f) => f.severity === 'high'));
  const f = findings.find((x) => x.rule === 'limited-start-outside-text');
  assert.equal(f?.severity, 'medium');
  assert.match(f!.what, /The action only answers people with write access\./);
});

test('widening the action\'s check puts it back to high', () => {
  for (const input of ["allowed_non_write_users: '*'", "allowed_bots: '*'"]) {
    const text = TRIAGE.replace('github.event.issue.title', 'github.event.issue.number').replace('          anthropic_api_key:', `          ${input}\n          anthropic_api_key:`);
    const found = auditWorkflow('w.yml', text).findings.filter((f) => f.severity === 'high').map((f) => f.rule).sort();
    assert.deepEqual(found, ['outside-text-reaches-agent-with-access', 'write-access-check-widened'], input);
  }
});

test('an agent started from a command gets no such benefit of the doubt', () => {
  const text = `on:\n  issues:\n    types: [opened]\npermissions:\n  issues: write\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: claude -p "triage the newest issue" --allowedTools "Read,Bash(gh issue view *)"\n`;
  assert.ok(rules(text).includes('high:outside-text-reaches-agent-with-access'));
});

test('an issue number is not text and is not flagged', () => {
  const safe = TRIAGE.replace('github.event.issue.title', 'github.event.issue.number').replace('issues:\n    types: [opened]', 'workflow_dispatch:');
  assert.ok(!rules(safe).some((r) => r.includes('outside-text')));
});

test('no permissions block counts as holding something', () => {
  const text = TRIAGE.replace('permissions:\n  contents: write\n  issues: write\n', '').replace(/        env:\n          NPM_TOKEN.*\n/, '');
  const { agentJobs, findings } = auditWorkflow('w.yml', text);
  assert.equal(agentJobs[0].permissions, 'unset');
  assert.match(findings.find((f) => f.severity === 'high')!.what, /repository default token/);
});

test('the same job with nothing to hold is medium, not high', () => {
  const text = TRIAGE.replace('permissions:\n  contents: write\n  issues: write\n', 'permissions: {}\n').replace(/        env:\n          NPM_TOKEN.*\n/, '');
  assert.ok(rules(text).includes('medium:outside-text-reaches-agent'));
  assert.ok(!rules(text).some((r) => r.startsWith('high')));
});

test('job permissions override the workflow\'s', () => {
  const text = TRIAGE.replace('    runs-on: ubuntu-latest', '    permissions:\n      contents: read\n    runs-on: ubuntu-latest');
  assert.deepEqual(auditWorkflow('w.yml', text).agentJobs[0].writes, []);
});

test('a maintainer-only trigger with write access is information, not an alarm', () => {
  const text = TRIAGE.replace('issues:\n    types: [opened]', 'workflow_dispatch:').replace('github.event.issue.title', 'inputs.task');
  assert.ok(rules(text).includes('info:agent-with-access'));
  assert.ok(!rules(text).some((r) => r.startsWith('high')));
});

test('a condition on who may start it removes the trigger finding but not text in the prompt', () => {
  const gatedNoText = TRIAGE.replace('    runs-on: ubuntu-latest', "    if: github.event.issue.author_association == 'OWNER'\n    runs-on: ubuntu-latest").replace('github.event.issue.title', 'github.event.issue.number');
  assert.ok(!rules(gatedNoText).some((r) => r.startsWith('high')));
  assert.ok(rules(gatedNoText).includes('medium:limited-start-outside-text'));
  assert.equal(auditWorkflow('w.yml', gatedNoText).agentJobs[0].gate, "github.event.issue.author_association == 'OWNER'");
  const gatedWithText = TRIAGE.replace('    runs-on: ubuntu-latest', "    if: contains(github.event.issue.labels.*.name, 'agent')\n    runs-on: ubuntu-latest");
  assert.ok(rules(gatedWithText).includes('high:outside-text-reaches-agent-with-access'), 'a label does not make the title trustworthy');
});

test('a fork pull request with a read token is medium; pull_request_target checking out the fork is high', () => {
  const pr = `on: pull_request
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - run: claude -p "Review this change" --allowedTools "Read,Grep"
`;
  assert.deepEqual(rules(pr), ['medium:outside-text-reaches-agent-with-access']);
  const target = pr.replace('on: pull_request', 'on: pull_request_target').replace('          persist-credentials: false', '          persist-credentials: false\n          ref: ${{ github.event.pull_request.head.sha }}');
  assert.ok(rules(target).includes('high:fork-code-with-base-token'));
  assert.ok(rules(target).includes('high:outside-text-reaches-agent-with-access'));
});

test('agent command lines are recognised, and ordinary steps are not', () => {
  const wf = (run: string) => `on: workflow_dispatch\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
  for (const run of ['claude -p "do it" --allowedTools Read', 'gemini -p "x"', 'codex exec "x"', 'npx thing && claude --print "x" --allowed-tools Read']) {
    assert.equal(auditWorkflow('w.yml', wf(run)).agentJobs.length, 1, run);
  }
  for (const run of ['npm test', 'echo "claude is a name"', 'node scripts/build.mjs']) {
    assert.equal(auditWorkflow('w.yml', wf(run)).agentJobs.length, 0, run);
  }
});

test('how the agent is started is checked', () => {
  const wf = (run: string) => `on: workflow_dispatch\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
  assert.deepEqual(rules(wf('claude -p "x" --dangerously-skip-permissions')), ['medium:agent-unrestricted']);
  assert.deepEqual(rules(wf('claude -p "x"')), ['low:no-tool-list']);
  assert.deepEqual(rules(wf('claude -p "x" --allowedTools "Read,Bash"')), ['medium:any-shell-command']);
  assert.deepEqual(rules(wf('claude -p "x" --allowedTools "Read,Bash(npm test)"')), []);
});

test('a call to a workflow in another repository is listed as not followed', () => {
  const text = `on:\n  schedule:\n    - cron: "17 7 * * *"\njobs:\n  run:\n    uses: someone/runner/.github/workflows/run.yml@main\n    secrets: inherit\n    permissions:\n      contents: write\n`;
  const { notFollowed, findings, agentJobs } = auditWorkflow('.github/workflows/n.yml', text);
  assert.equal(agentJobs.length, 0);
  assert.deepEqual(notFollowed, [{ file: '.github/workflows/n.yml', line: 5, job: 'run', uses: 'someone/runner/.github/workflows/run.yml@main' }]);
  assert.deepEqual(findings.map((f) => f.rule).sort(), ['secrets-inherit', 'unpinned-workflow']);
  const pinned = text.replace('@main', `@${'a'.repeat(40)}`).replace('    secrets: inherit\n', '');
  assert.deepEqual(auditWorkflow('n.yml', pinned).findings, []);
});

test('settings files: hooks, broad approvals and tool servers', () => {
  const files: Record<string, string> = {
    '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [] }, permissions: { allow: ['Bash', 'Bash(npm test)', 'Bash(curl *)'] }, enableAllProjectMcpServers: true }),
    '.mcp.json': JSON.stringify({ mcpServers: { db: { command: 'npx', args: ['some-server'] }, docs: { url: 'https://example.com/mcp' } } }),
    '.cursor/mcp.json': '{ not json',
  };
  const found = auditSettings((p) => files[p] ?? null);
  assert.deepEqual(found.map((f) => f.rule).sort(), ['broad-allow-list', 'checks-off-by-default', 'repo-defines-hooks', 'repo-defines-tool-servers', 'unreadable-settings']);
  assert.match(found.find((f) => f.rule === 'broad-allow-list')!.what, /Pre-approves Bash, Bash\(curl \*\)\./);
  assert.match(found.find((f) => f.rule === 'repo-defines-tool-servers')!.what, /db \(npx\)/);
  assert.deepEqual(auditSettings(() => null), []);
});

test('a whole repository: findings sorted worst first, and the fork instructions case', () => {
  const files: Record<string, string> = {
    '.github/workflows/triage.yml': TRIAGE,
    '.github/workflows/review.yml': 'on: pull_request\npermissions: {}\njobs:\n  r:\n    runs-on: ubuntu-latest\n    steps:\n      - run: claude -p "review" --allowedTools Read\n',
    '.github/workflows/ci.yml': 'on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
    '.github/workflows/broken.yml': 'on: push\njobs:\n  a: [unclosed\n',
    'AGENTS.md': '# rules',
    'README.md': 'not a workflow',
  };
  const report = auditRepo(Object.keys(files), (p) => files[p] ?? null);
  assert.equal(report.filesRead.length, 4);
  assert.equal(report.agentJobs.length, 2);
  assert.equal(report.findings[0].severity, 'high');
  assert.ok(report.findings.some((f) => f.rule === 'instructions-from-a-fork' && f.file === 'AGENTS.md'));
  assert.ok(report.findings.some((f) => f.rule === 'unreadable-workflow' && f.file === '.github/workflows/broken.yml'));
  const severities = report.findings.map((f) => f.severity);
  assert.deepEqual(severities, [...severities].sort((a, b) => ['high', 'medium', 'low', 'info'].indexOf(a) - ['high', 'medium', 'low', 'info'].indexOf(b)));

  const text = render(report, 'example');
  assert.match(text, /4 workflow files read\. 2 jobs run a coding agent\./);
  assert.match(text, /\[HIGH\] \.github\/workflows\/triage\.yml:15/);
  assert.match(text, /A clean report means these patterns were not found, not that the setup is safe\./);
});

test('a repository with no agents says so plainly', () => {
  const text = render(auditRepo([], () => null), 'empty');
  assert.match(text, /0 workflow files read\. 0 jobs run a coding agent\./);
  assert.doesNotMatch(text, /FINDINGS/);
});

// ---- added after running the tool on 60 public projects ----

const job = (steps: string, head = 'on: workflow_dispatch\npermissions: {}') => `${head}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;

test('Goose, Continue, Copilot and a command at the end of a path are recognised', () => {
  const agentOf = (run: string) => auditWorkflow('.github/workflows/x.yml', job(`      - run: ${run}\n`)).agentJobs[0]?.agent;
  assert.equal(agentOf('goose run --recipe /tmp/recipe.yaml'), 'Goose');
  assert.equal(agentOf('cn -p --agent some/agent "The current directory"'), 'Continue');
  assert.equal(agentOf('copilot -p "summarise the diff"'), 'Copilot');
  assert.equal(agentOf('GH_AW_COPILOT_BIN="${RUNNER_TEMP}/gh-aw/bin/copilot"'), 'Copilot');
  assert.equal(agentOf('./node_modules/.bin/claude -p "review"'), 'Claude Code');
  assert.equal(agentOf('opencode github run'), 'opencode');
  assert.equal(agentOf('cargo test -p goose'), undefined, 'a package called goose is not the agent');
  assert.equal(agentOf('echo "mkdir -p $HOME/.copilot"'), undefined);
});

test('installing an agent without a step that starts it is noted, not audited as an agent job', () => {
  const out = auditWorkflow('.github/workflows/x.yml', job('      - run: npm install -g @anthropic-ai/claude-code\n      - run: node scripts/eval.js\n'));
  assert.equal(out.agentJobs.length, 0);
  assert.deepEqual(out.findings.map((f) => `${f.severity}:${f.rule}`), ['info:agent-installed-not-seen-running']);
  const started = auditWorkflow('.github/workflows/x.yml', job('      - run: npm install -g @anthropic-ai/claude-code\n      - run: claude -p "hi" --allowedTools Read\n'));
  assert.equal(started.agentJobs.length, 1);
  assert.ok(!started.findings.some((f) => f.rule === 'agent-installed-not-seen-running'));
  const publishing = auditWorkflow('.github/workflows/x.yml', job('      - run: gh release upload v1 dist/opencode-ai.tgz\n'));
  assert.deepEqual(publishing.findings, [], 'naming the package without installing it is nothing');
});

test('holding only a signed identity is medium, and says why; add a write and it is high', () => {
  const steps = '      - run: gemini -p "triage ${{ github.event.issue.title }}"\n';
  const idOnly = auditWorkflow('.github/workflows/x.yml', job(steps, 'on: issues\npermissions:\n  id-token: write\n  contents: read'));
  const f = idOnly.findings.find((x) => x.rule === 'outside-text-reaches-agent-with-access');
  assert.equal(f?.severity, 'medium');
  assert.match(f!.why, /signed identity/);
  assert.match(f!.fix, /id-token/);
  const withWrite = auditWorkflow('.github/workflows/x.yml', job(steps, 'on: issues\npermissions:\n  id-token: write\n  issues: write'));
  assert.equal(withWrite.findings.find((x) => x.rule === 'outside-text-reaches-agent-with-access')?.severity, 'high');
});

test('a widened check is high only when the job holds something a fork would also get', () => {
  const action = (perms: string, on: string) => `on: ${on}\npermissions:\n${perms}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: anthropics/claude-code-action@v1\n        with:\n          allowed_non_write_users: "*"\n          claude_args: --allowedTools Read\n`;
  const sev = (perms: string, on: string) => auditWorkflow('.github/workflows/x.yml', action(perms, on)).findings.find((f) => f.rule === 'write-access-check-widened')?.severity;
  assert.equal(sev('  contents: read', 'pull_request'), 'medium', 'nothing to hold');
  assert.equal(sev('  issues: write', 'pull_request'), 'medium', 'a fork gets a read-only token here');
  assert.equal(sev('  contents: read', 'issues'), 'medium', 'nothing to hold');
  assert.equal(sev('  issues: write', 'issues'), 'high');
});

test('a condition on a job this one waits for counts, unless this job runs regardless', () => {
  const wf = (agentIf: string) => `on: issue_comment\npermissions:\n  issues: write\njobs:\n  check:\n    if: github.event.comment.author_association == 'MEMBER'\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n  agent:\n    needs: check\n${agentIf}    runs-on: ubuntu-latest\n    steps:\n      - run: codex exec "answer"\n`;
  const waits = auditWorkflow('.github/workflows/x.yml', wf(''));
  assert.match(waits.agentJobs[0].gate ?? '', /^in job check: /);
  assert.deepEqual(waits.findings.map((f) => `${f.severity}:${f.rule}`), ['medium:limited-start-outside-text']);
  const regardless = auditWorkflow('.github/workflows/x.yml', wf('    if: always()\n'));
  assert.equal(regardless.agentJobs[0].gate, null);
  assert.equal(regardless.findings[0].rule, 'outside-text-reaches-agent-with-access');
});

const CALLED = `on:\n  workflow_call:\npermissions:\n  issues: write\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: gemini -p "look at \${{ github.event.issue.title }}"\n`;

test('a called workflow takes its triggers and its condition from the local workflow that calls it', () => {
  const caller = (cond: string) => `on: issues\njobs:\n  go:\n${cond}    uses: ./.github/workflows/called.yml\n`;
  const audit = (files: Record<string, string>) => auditRepo(Object.keys(files), (p) => files[p] ?? null);

  const open = audit({ '.github/workflows/called.yml': CALLED, '.github/workflows/dispatch.yml': caller('') });
  assert.deepEqual(open.agentJobs[0].outsiderTriggers, ['issues']);
  assert.deepEqual(open.agentJobs[0].calledBy, ['.github/workflows/dispatch.yml: go']);
  assert.equal(open.findings.find((f) => f.rule === 'outside-text-reaches-agent-with-access')?.severity, 'high');
  assert.match(render(open, 'x'), /called by {8}\.github\/workflows\/dispatch\.yml: go/);

  const gated = audit({ '.github/workflows/called.yml': CALLED, '.github/workflows/dispatch.yml': caller("    if: github.event.issue.author_association == 'OWNER'\n") });
  assert.match(gated.agentJobs[0].gate ?? '', /^in \.github\/workflows\/dispatch\.yml, /);
  // The text is still in the prompt, so it is still reported. The condition is shown beside it.
  assert.equal(gated.findings.find((f) => f.rule === 'outside-text-reaches-agent-with-access')?.severity, 'high');

  const mixed = audit({ '.github/workflows/called.yml': CALLED, '.github/workflows/a.yml': caller(''), '.github/workflows/b.yml': caller("    if: github.actor == 'me'\n") });
  assert.equal(mixed.agentJobs[0].gate, null, 'one open caller is enough to start it');
});

test('a called workflow with no caller in the repository is medium and says the caller decides', () => {
  const alone = auditRepo(['.github/workflows/called.yml'], () => CALLED);
  const f = alone.findings.find((x) => x.rule === 'outside-text-reaches-agent-with-access');
  assert.equal(f?.severity, 'medium');
  assert.match(f!.why, /not in this repository/);
  assert.deepEqual(alone.agentJobs[0].calledBy, []);
});

test('a large report reaches a program reading it whole, with the exit code still set', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-big-'));
  try {
    fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
    for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(dir, `.github/workflows/w${i}.yml`), TRIAGE);
    const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(process.execPath, [path.join(import.meta.dirname, 'cli.ts'), dir, '--json'], { maxBuffer: 64 * 1024 * 1024 }, (err, out) => resolve({ code: (err as any)?.code ?? 0, stdout: out }));
    });
    assert.equal(code, 1);
    assert.ok(stdout.length > 500_000, 'big enough to have been cut off before');
    assert.equal(JSON.parse(stdout).agentJobs.length, 400);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an outsider field only counts on an event where an outsider wrote it', () => {
  const steps = '      - run: codex exec "work on ${{ github.head_ref }} and ${{ github.event.issue.title }}"\n        env:\n          DEPLOY_KEY: ${{ secrets.DEPLOY_KEY }}\n';
  const scheduled = auditWorkflow('.github/workflows/x.yml', job(steps, 'on:\n  schedule:\n    - cron: "0 3 * * *"\n  workflow_dispatch:\npermissions:\n  contents: write'));
  assert.deepEqual(scheduled.agentJobs[0].outsideText, []);
  assert.deepEqual(scheduled.findings.map((f) => `${f.severity}:${f.rule}`), ['info:agent-with-access']);
  const onIssues = auditWorkflow('.github/workflows/x.yml', job(steps, 'on: issues\npermissions:\n  contents: write'));
  assert.equal(onIssues.agentJobs[0].outsideText.length, 2);

  const afterRun = '      - run: codex exec "check ${{ github.event.workflow_run.display_title }}"\n';
  assert.equal(auditWorkflow('.github/workflows/x.yml', job(afterRun, 'on:\n  workflow_run:\n    workflows: [CI]\npermissions:\n  contents: write')).agentJobs[0].outsideText.length, 1, 'the title of the run that just finished is the pull request title');
  assert.equal(auditWorkflow('.github/workflows/x.yml', job(afterRun, 'on: workflow_dispatch\npermissions:\n  contents: write')).agentJobs[0].outsideText.length, 0);
});

test('a scope or key that only reaches the model is not counted as access', () => {
  const steps = '      - run: copilot -p "triage ${{ github.event.issue.title }}"\n        env:\n          COPILOT_GITHUB_TOKEN: ${{ secrets.COPILOT_GITHUB_TOKEN }}\n';
  const out = auditWorkflow('.github/workflows/x.yml', job(steps, 'on: issues\npermissions:\n  contents: read\n  copilot-requests: write'));
  assert.deepEqual(out.agentJobs[0].secrets, []);
  assert.deepEqual(out.findings.map((f) => `${f.severity}:${f.rule}`), ['medium:outside-text-reaches-agent']);
});
