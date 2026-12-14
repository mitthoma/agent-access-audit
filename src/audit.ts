// Reads a repository's workflows and agent settings and reports where text
// written by an outsider can reach a coding agent, and what that agent holds.
//
// The pattern behind the 2026 incidents was the same each time: an agent ran
// in CI, it read an issue title or a pull request body as if it were
// instructions, and a write token or a secret was within its reach. So the
// audit asks three questions of every job that runs an agent:
//
//   1. Who can start it, or put text in front of it?
//   2. What can its token do?
//   3. Which secrets are in the same job?
//
// It reads files only. It does not run anything, call GitHub, or follow a
// workflow that lives in another repository.

import { LineCounter, isMap, isScalar, parseDocument } from 'yaml';

export type Severity = 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  severity: Severity;
  rule: string;
  file: string;
  line: number;
  job?: string;
  what: string;
  why: string;
  fix: string;
}

export interface AgentJob {
  file: string;
  job: string;
  line: number;
  agent: string;
  startedBy: string[];
  outsiderTriggers: string[];
  gate: string | null;
  /** local workflows that call this one, as "file: job". Their triggers count as this job's. */
  calledBy: string[];
  /** true when the agent action itself refuses people without write access */
  actionChecksWriteAccess: boolean;
  outsideText: { line: number; expression: string }[];
  permissions: 'unset' | Record<string, string>;
  writes: string[];
  secrets: string[];
}

export interface Report {
  agentJobs: AgentJob[];
  findings: Finding[];
  notFollowed: { file: string; line: number; job: string; uses: string }[];
  filesRead: string[];
}

/** A job in this repository that calls a workflow in this repository. */
export interface Caller {
  file: string;
  job: string;
  outsiderTriggers: string[];
  gate: string | null;
}

/** Events a person with no access to the repository can cause. */
const OUTSIDER_EVENTS = new Set([
  'issues', 'issue_comment', 'pull_request', 'pull_request_target', 'pull_request_review',
  'pull_request_review_comment', 'discussion', 'discussion_comment', 'fork', 'watch',
]);

/** On these, a fork's pull request gets a read-only token and no secrets, unless the repository changed that default. */
const FORK_LIMITED = new Set(['pull_request', 'pull_request_review', 'pull_request_review_comment']);

const AGENT_ACTIONS: [RegExp, string][] = [
  [/claude-code/i, 'Claude Code'], [/gemini-cli/i, 'Gemini CLI'], [/codex/i, 'Codex'], [/copilot/i, 'Copilot'],
  [/\baider\b/i, 'Aider'], [/openhands/i, 'OpenHands'], [/cursor/i, 'Cursor'], [/opencode/i, 'opencode'],
];
// A command counts at the start of a line, after a shell separator, or at the end of a path (./bin/claude -p).
const AGENT_COMMANDS: [RegExp, string][] = [
  [/(^|[\s;&|(/])claude\s+(-|["'$])/m, 'Claude Code'], [/(^|[\s;&|(/])gemini\s+(-|["'$])/m, 'Gemini CLI'],
  [/(^|[\s;&|(/])codex\s+(exec|-|["'$])/m, 'Codex'], [/(^|[\s;&|(])aider\s/m, 'Aider'],
  [/(^|[\s;&|(/])cursor-agent\s/m, 'Cursor'], [/(^|[\s;&|(/])opencode\s+(run|github)\b/m, 'opencode'],
  [/(^|[\s;&|(/])goose\s+run\b/m, 'Goose'], [/(^|[\s;&|(/])cn\s+(-p|--print|remote)\b/m, 'Continue'],
  // GH_AW_COPILOT_BIN is how a compiled GitHub Agentic Workflow starts the Copilot CLI.
  [/(^|[\s;&|(/])copilot\s+(-p|--prompt|--allow-all-tools)\b|\bGH_AW_COPILOT_BIN=/m, 'Copilot'],
];
/** Installing an agent's command-line tool. Seen without a step that starts it, a script is probably starting it. */
const INSTALLER = String.raw`(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun|npx|bunx|pip|pip3|pipx|uv)\b[^\n]*`;
const AGENT_INSTALLS: [RegExp, string][] = ([
  [String.raw`@anthropic-ai\/claude-code\b`, 'Claude Code'], [String.raw`@openai\/codex\b`, 'Codex'], [String.raw`@google\/gemini-cli\b`, 'Gemini CLI'],
  [String.raw`@github\/copilot\b`, 'Copilot'], [String.raw`\bopencode-ai\b`, 'opencode'], [String.raw`\baider-(?:chat|install)\b`, 'Aider'],
] as [string, string][]).map(([pkg, name]) => [new RegExp(INSTALLER + pkg, 'm'), name]);

/** Text fields an outsider writes. Numbers and ids are left out: they cannot carry instructions. */
const OUTSIDE_TEXT = /\$\{\{[^}]*\bgithub\.(?:head_ref|event\.(?:issue|pull_request|comment|review|review_comment|discussion|head_commit|commits|workflow_run)\b[^}]*\.(?:title|body|message|name|ref|label|email|display_title))\b[^}]*\}\}/g;

const SECRET = /\$\{\{[^}]*\bsecrets\.([A-Za-z0-9_]+)[^}]*\}\}/g;
/** Keys that let the agent reach its model. Expected in an agent job, so not counted as extra reach. */
const MODEL_KEY = /^(ANTHROPIC|CLAUDE|OPENAI|GEMINI|GOOGLE_API|GOOGLE_GENAI|CODEX|OPENROUTER|CURSOR|AZURE_OPENAI|COPILOT|AI_GATEWAY|FOUNDRY|MISTRAL|GROQ|XAI|OPENHANDS_API|LLM_API)/i;
/** Token scopes that let the agent reach its model and nothing in the repository. Treated like a model key. */
const MODEL_SCOPES = new Set(['copilot-requests', 'models']);
/** The token GitHub hands every job. Its reach is what the permissions block says, which is reported separately. */
const BUILT_IN = /^GITHUB_TOKEN$/i;

const GATE = /author_association|github\.actor\s*[!=]=|github\.triggering_actor|sender\.login|user\.login\s*==|github\.repository_owner\s*==\s*github\.(actor|event)|contains\(.*labels/;

const ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };

function plain(node: unknown): any {
  return node && typeof (node as any).toJSON === 'function' ? (node as any).toJSON() : node;
}

function triggersOf(on: unknown): string[] {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on && typeof on === 'object') return Object.keys(on);
  return [];
}

function writesOf(permissions: unknown): { shown: 'unset' | Record<string, string>; writes: string[] } {
  if (permissions === undefined) return { shown: 'unset', writes: [] };
  if (permissions === 'write-all') return { shown: { all: 'write' }, writes: ['everything'] };
  if (permissions === 'read-all') return { shown: { all: 'read' }, writes: [] };
  const map = (permissions ?? {}) as Record<string, string>;
  return { shown: map, writes: Object.entries(map).filter(([, v]) => v === 'write').map(([k]) => k) };
}

/** The first condition, on this job or on a job it waits for, that limits who started the run. */
function gateOf(id: string, jobs: Record<string, any>, seen = new Set<string>()): string | null {
  const job = jobs?.[id];
  if (!job || seen.has(id)) return null;
  seen.add(id);
  const own = typeof job.if === 'string' ? job.if : '';
  if (GATE.test(own)) return seen.size === 1 ? own.trim() : `in job ${id}: ${own.trim()}`;
  // always() and !cancelled() make a job run even when the job it waits for was skipped, so that job's condition proves nothing here.
  if (/always\(\)|!\s*cancelled\(\)/.test(own)) return null;
  const needs: string[] = Array.isArray(job.needs) ? job.needs.map(String) : typeof job.needs === 'string' ? [job.needs] : [];
  for (const need of needs) {
    const gate = gateOf(need, jobs, seen);
    if (gate) return gate;
  }
  return null;
}

/** The jobs in one workflow that call another workflow in the same repository. */
export function localCalls(file: string, text: string): { callee: string; caller: Caller }[] {
  let root: any;
  try { root = plain(parseDocument(text)); } catch { return []; }
  if (!root || typeof root !== 'object' || !root.jobs || typeof root.jobs !== 'object') return [];
  const outsiderTriggers = triggersOf(root.on ?? root.true).filter((t) => OUTSIDER_EVENTS.has(t));
  const out: { callee: string; caller: Caller }[] = [];
  for (const [id, job] of Object.entries<any>(root.jobs)) {
    if (typeof job?.uses !== 'string' || !job.uses.startsWith('./')) continue;
    out.push({ callee: job.uses.slice(2).split('@')[0], caller: { file, job: id, outsiderTriggers, gate: gateOf(id, root.jobs) } });
  }
  return out;
}

function agentIn(step: any): string | null {
  if (typeof step?.uses === 'string') for (const [re, name] of AGENT_ACTIONS) if (re.test(step.uses)) return name;
  if (typeof step?.run === 'string') for (const [re, name] of AGENT_COMMANDS) if (re.test(step.run)) return name;
  return null;
}

/**
 * Audits one workflow file. `text` is its contents and `file` the path shown in the report.
 * `callers` are the local jobs that call this workflow, when it is one that others call.
 */
export function auditWorkflow(file: string, text: string, callers: Caller[] = []): Pick<Report, 'agentJobs' | 'findings' | 'notFollowed'> {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const out = { agentJobs: [] as AgentJob[], findings: [] as Finding[], notFollowed: [] as Report['notFollowed'] };
  if (doc.errors.length) {
    out.findings.push({ severity: 'low', rule: 'unreadable-workflow', file, line: doc.errors[0].linePos?.[0]?.line ?? 1, what: `Could not be read as YAML: ${doc.errors[0].message.split('\n')[0]}`, why: 'It was not audited.', fix: 'Check the file.' });
    return out;
  }
  const root = plain(doc);
  if (!root || typeof root !== 'object' || !root.jobs) return out;

  const lineAt = (offset: number) => lines.linePos(offset).line;
  const triggers = triggersOf(root.on ?? root.true); // a bare `on:` key parses as the boolean true in YAML 1.1
  const jobsNode = doc.get('jobs', true);
  if (!isMap(jobsNode)) return out;

  for (const pair of jobsNode.items) {
    const id = String(isScalar(pair.key) ? pair.key.value : pair.key);
    const job = plain(pair.value) ?? {};
    const [start, , end] = (pair.value as any)?.range ?? [0, 0, text.length];
    const jobLine = lineAt((pair.key as any)?.range?.[0] ?? start);
    const body = text.slice(start, end);
    const add = (f: Omit<Finding, 'file' | 'job'>) => out.findings.push({ file, job: id, ...f });
    const lineOf = (needle: string | RegExp) => {
      const at = typeof needle === 'string' ? body.indexOf(needle) : body.search(needle);
      return at < 0 ? jobLine : lineAt(start + at);
    };

    if (typeof job.uses === 'string') {
      // The job is another workflow. Local ones are audited as their own file; remote ones cannot be read from here.
      if (!job.uses.startsWith('./')) {
        out.notFollowed.push({ file, line: jobLine, job: id, uses: job.uses });
        if (job.secrets === 'inherit') {
          add({ severity: 'medium', rule: 'secrets-inherit', line: lineOf('inherit'), what: `Passes every secret to ${job.uses}.`, why: 'The called workflow gets all of this repository\'s secrets, whether it needs them or not.', fix: 'Pass the secrets it needs by name.' });
        }
        if (!/@[0-9a-f]{40}$/.test(job.uses)) {
          add({ severity: 'low', rule: 'unpinned-workflow', line: jobLine, what: `Calls ${job.uses}, which names a branch or tag.`, why: 'Whoever can move that branch or tag changes what runs here, with the permissions granted here.', fix: 'Pin to a full commit hash, or accept it knowingly if you own that repository.' });
        }
      }
      continue;
    }

    const steps: any[] = Array.isArray(job.steps) ? job.steps : [];
    const agent = steps.map(agentIn).find(Boolean);
    if (!agent) {
      const commands = steps.map((st) => (typeof st?.run === 'string' ? st.run : '')).join('\n');
      const installed = AGENT_INSTALLS.find(([re]) => re.test(commands));
      if (installed) {
        add({ severity: 'info', rule: 'agent-installed-not-seen-running', line: lineOf(installed[0]), what: `This job installs ${installed[1]}, but no step was seen starting it.`, why: 'A script or a test probably starts it. This audit reads workflow files, not the scripts they call, so the job was not checked as an agent job.', fix: 'Read the script it runs and ask the same three questions: who can start it, what can the token do, which secrets are in the job.' });
      }
      continue;
    }

    const { shown, writes } = writesOf(job.permissions ?? root.permissions);
    // A workflow that others call takes on the triggers of the local workflows that call it.
    const called = triggers.includes('workflow_call');
    const own = triggers.filter((t) => OUTSIDER_EVENTS.has(t));
    const viaCallers = called ? callers : [];
    const outsiderTriggers = [...new Set([...own, ...viaCallers.flatMap((c) => c.outsiderTriggers)])];
    const openCallers = viaCallers.filter((c) => c.outsiderTriggers.length && !c.gate);
    const gatedCaller = viaCallers.find((c) => c.outsiderTriggers.length && c.gate);
    const gate = gateOf(id, root.jobs)
      ?? (own.length === 0 && openCallers.length === 0 && gatedCaller ? `in ${gatedCaller.file}, ${gatedCaller.gate}` : null);
    // Called, with no caller in this repository: who starts it, and whose text it reads, is decided somewhere this audit cannot see.
    const callerUnknown = called && own.length === 0 && viaCallers.length === 0;

    // anthropics/claude-code-action refuses anyone without write access unless these inputs widen it
    // (its docs/security.md). That check lives in the action, so it is invisible in the workflow file.
    const official = steps.find((st) => typeof st?.uses === 'string' && /^anthropics\/claude-code-action@/.test(st.uses));
    const widened = official ? [
      ...(String(official.with?.allowed_non_write_users ?? '').trim() ? [`allowed_non_write_users: ${official.with.allowed_non_write_users}`] : []),
      ...(String(official.with?.allowed_bots ?? '').trim() === '*' ? ['allowed_bots: *'] : []),
    ] : [];
    const actionChecksWriteAccess = Boolean(official) && widened.length === 0;

    // An expression only carries an outsider's text on an event where an outsider wrote that field.
    // The same line in a workflow that only runs on a schedule is empty, so it is not counted.
    const outsideText: AgentJob['outsideText'] = [];
    for (const m of body.matchAll(OUTSIDE_TEXT)) {
      const live = /event\.workflow_run\b/.test(m[0]) ? triggers.includes('workflow_run')
        : /event\.(head_commit|commits)\b/.test(m[0]) ? triggers.includes('push') || outsiderTriggers.length > 0
        : outsiderTriggers.length > 0 || callerUnknown;
      if (live) outsideText.push({ line: lineAt(start + m.index!), expression: m[0] });
    }

    const envText = `${JSON.stringify(root.env ?? {})}\n${body}`;
    const secrets = [...new Set([...envText.matchAll(SECRET)].map((m) => m[1]))].filter((s) => !MODEL_KEY.test(s) && !BUILT_IN.test(s));

    out.agentJobs.push({ file, job: id, line: jobLine, agent, startedBy: triggers, outsiderTriggers, gate, calledBy: viaCallers.map((c) => `${c.file}: ${c.job}`), actionChecksWriteAccess, outsideText, permissions: shown, writes, secrets });

    // ---- the main question: can outside text reach an agent that holds something? ----
    const onlyForkLimited = outsiderTriggers.length > 0 && outsiderTriggers.every((t) => FORK_LIMITED.has(t));
    const limited = gate || actionChecksWriteAccess;
    const reach = outsideText.length > 0 || (outsiderTriggers.length > 0 && !limited);
    // id-token is not access to the repository. It lets the job ask GitHub for a signed statement of who it is.
    const repoWrites = writes.filter((w) => w !== 'id-token' && !MODEL_SCOPES.has(w));
    const holds = [
      ...(repoWrites.length ? [`write access to ${repoWrites.join(', ')}`] : []),
      ...(writes.includes('id-token') ? ['the right to request a signed identity for this job (id-token), which other services may accept as a login'] : []),
      ...(shown === 'unset' ? ['whatever the repository default token allows (no permissions block)'] : []),
      ...(secrets.length ? [`secrets ${secrets.join(', ')}`] : []),
    ];
    const how = outsideText.length
      ? `puts ${outsideText[0].expression} in front of it (line ${outsideText[0].line})`
      : `can be started by ${outsiderTriggers.join(', ')}`;
    // High needs something this repository hands over: write access, a secret, or an unset token.
    // A signed identity alone is rated medium, because what it unlocks is decided outside the repository.
    const solid = repoWrites.length > 0 || secrets.length > 0 || shown === 'unset';

    if (reach && holds.length) {
      const lower = (onlyForkLimited && !outsideText.length) || !solid || callerUnknown;
      add({
        severity: lower ? 'medium' : 'high',
        rule: 'outside-text-reaches-agent-with-access',
        line: outsideText[0]?.line ?? jobLine,
        what: `This job runs ${agent}, ${how}, and holds ${holds.join(' and ')}.`,
        why: callerUnknown
          ? 'An agent treats what it reads as instructions. This workflow is started by another workflow that is not in this repository, so who can start it, and whose text that is, is decided there. Rated medium because this audit cannot see that side.'
          : !solid
            ? 'An agent treats what it reads as instructions, and someone with no access to the repository can write that text. All this job holds is a signed identity. What that unlocks is set by whoever accepts it, such as a cloud account, which this audit cannot see. Rated medium for that reason.'
            : 'An agent treats what it reads as instructions. Someone with no access to the repository can write that text, and the agent can act on it with what this job holds.',
        fix: !solid && !callerUnknown
          ? 'Check what accepts this job\'s identity and what it is allowed to do there. If the agent does not need it, drop id-token: write.'
          : 'Split it: one job with no write access and no secrets runs the agent and produces a patch or a comment as a file. A second job, which never runs the agent, applies it. Or only run on text a maintainer wrote.',
      });
    } else if (reach) {
      add({
        severity: 'medium', rule: 'outside-text-reaches-agent', line: outsideText[0]?.line ?? jobLine,
        what: `This job runs ${agent} and ${how}. It holds no write access and no extra secrets.`,
        why: 'The agent can still be steered: to spend the model budget, to leak whatever it can read, or to put misleading output in the logs.',
        fix: 'Run only on text a maintainer wrote, or treat everything the agent produces as untrusted.',
      });
    } else if (outsiderTriggers.length && limited && holds.length) {
      add({
        severity: 'medium', rule: 'limited-start-outside-text', line: jobLine,
        what: `This job runs ${agent} on ${outsiderTriggers.join(', ')} and holds ${holds.join(' and ')}. ${gate ? `A condition limits who can start it: ${gate}` : 'The action only answers people with write access.'}`,
        why: 'Who starts the agent and who wrote what it reads are different questions. When a maintainer asks it to look at an outsider\'s issue or pull request, that text is in front of an agent that holds all of this.',
        fix: 'Give the job only what the task needs. A job that answers questions needs no write access to code, and none of them need other secrets.',
      });
    } else if (holds.length && (repoWrites.length || writes.includes('id-token') || secrets.length)) {
      add({
        severity: 'info', rule: 'agent-with-access', line: jobLine,
        what: `This job runs ${agent} and holds ${holds.join(' and ')}. ${gate ? 'A condition limits who can start it.' : 'Only people with access can start it.'}`,
        why: 'Safe as long as nothing an outsider wrote is read during the run: no issue text fetched by a command, no fork checked out.',
        fix: gate ? `Read the condition and make sure it means what you think: ${gate}` : 'Nothing required. Keep it in mind when adding triggers.',
      });
    }

    if (widened.length && outsiderTriggers.length) {
      // High when the job holds something a fork's pull request would also get. With nothing to hold, or only on triggers where forks get a read-only token and no secrets, it is medium.
      const widenedHigh = holds.length > 0 && !onlyForkLimited;
      add({ severity: widenedHigh ? 'high' : 'medium', rule: 'write-access-check-widened', line: lineOf(/allowed_non_write_users|allowed_bots/), what: `The action's own check on who may start it is widened (${widened.join(', ')}).`, why: `By default the action refuses people without write access. With this, accounts with no access to the repository can give it a prompt.${widenedHigh ? '' : holds.length ? ' Rated medium because on these triggers a fork gets a read-only token and no secrets.' : ' Rated medium because this job holds no write access and no extra secrets.'}`, fix: 'Remove the input, or name the specific accounts and keep this job\'s token read-only.' });
    }

    if (triggers.includes('pull_request_target') && /ref:\s*\$\{\{[^}]*(head\.sha|head\.ref|head_ref)/.test(body)) {
      add({ severity: 'high', rule: 'fork-code-with-base-token', line: lineOf(/ref:\s*\$\{\{/), what: 'Runs on pull_request_target and checks out the pull request\'s own code.', why: 'pull_request_target gives the job this repository\'s token and secrets. Checking out the fork puts an outsider\'s files, including agent instruction files, in front of an agent that holds them.', fix: 'Do not check out the fork in this job. Use pull_request for anything that reads the fork\'s code.' });
    }

    // ---- smaller things that widen the reach of whatever the agent does ----
    for (const step of steps) {
      if (typeof step?.uses === 'string' && /^actions\/checkout@/.test(step.uses) && step.with?.['persist-credentials'] !== false && step.with?.['persist-credentials'] !== 'false') {
        add({ severity: writes.length || shown === 'unset' ? 'medium' : 'low', rule: 'token-left-in-checkout', line: lineOf(step.uses), what: 'Checkout leaves the job token in the repository\'s git config.', why: 'Any command the agent runs can read it from disk and use it for whatever the token allows.', fix: 'Add persist-credentials: false to the checkout step.' });
        break;
      }
    }
    const run = steps.map((s) => `${s?.run ?? ''}\n${JSON.stringify(s?.with ?? {})}`).join('\n');
    if (/dangerously-skip-permissions|--yolo|approval-mode[= ]yolo|bypassPermissions/.test(run)) {
      add({ severity: 'medium', rule: 'agent-unrestricted', line: lineOf(/dangerously-skip-permissions|--yolo|yolo|bypassPermissions/), what: 'The agent is started with its permission checks turned off.', why: 'It can run any command the machine allows, so every other limit on this job matters more.', fix: 'List the tools it may use instead.' });
    } else if (agent === 'Claude Code' && !/allowed[-_]?tools/i.test(run)) {
      add({ severity: 'low', rule: 'no-tool-list', line: jobLine, what: 'No list of allowed tools was found for the agent.', why: 'Without one, what the agent may do is decided by defaults and by settings files in the repository.', fix: 'Pass an explicit list of allowed tools.' });
    } else if (/allowed[-_]?tools[^\n]*\bBash(\(\*\))?(?![(\w])/i.test(run)) {
      add({ severity: 'medium', rule: 'any-shell-command', line: lineOf(/allowed[-_]?tools/i), what: 'The allowed tools include every shell command.', why: 'That covers curl, git push and reading environment variables.', fix: 'Allow named commands only, such as Bash(npm test).' });
    }
  }
  return out;
}

/** Audits agent settings files that live in the repository. `read` returns a file's text, or null if it does not exist. */
export function auditSettings(read: (path: string) => string | null): Finding[] {
  const findings: Finding[] = [];
  const json = (path: string) => {
    const text = read(path);
    if (text === null) return null;
    try { return JSON.parse(text); } catch { findings.push({ severity: 'low', rule: 'unreadable-settings', file: path, line: 1, what: 'This settings file is not valid JSON.', why: 'An agent may ignore it, or read it differently than you expect.', fix: 'Fix or delete it.' }); return null; }
  };

  for (const path of ['.claude/settings.json', '.claude/settings.local.json']) {
    const s = json(path);
    if (!s) continue;
    if (s.hooks && Object.keys(s.hooks).length) {
      findings.push({ severity: 'medium', rule: 'repo-defines-hooks', file: path, line: 1, what: `Defines hooks: ${Object.keys(s.hooks).join(', ')}.`, why: 'Hooks are commands that run on the machine of anyone who uses the agent in this repository and accepts its settings. A pull request that edits this file changes what runs.', fix: 'Keep hooks out of the repository, or make this file a protected path that needs owner review.' });
    }
    const allow: string[] = s.permissions?.allow ?? [];
    const broad = allow.filter((a) => /^Bash(\(\*\))?$/.test(a) || /^Bash\((curl|wget|git push|gh |rm )/.test(a));
    if (broad.length) {
      findings.push({ severity: 'medium', rule: 'broad-allow-list', file: path, line: 1, what: `Pre-approves ${broad.join(', ')}.`, why: 'These run without asking, for everyone who uses the agent in this repository.', fix: 'Pre-approve named, read-only commands only.' });
    }
    if (s.permissions?.defaultMode === 'bypassPermissions' || s.enableAllProjectMcpServers === true) {
      findings.push({ severity: 'medium', rule: 'checks-off-by-default', file: path, line: 1, what: s.enableAllProjectMcpServers ? 'Turns on every tool server the repository defines, without asking.' : 'Turns the agent\'s permission checks off by default.', why: 'The repository decides what runs on a contributor\'s machine.', fix: 'Remove the setting and let each person approve.' });
    }
  }

  for (const path of ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json']) {
    const s = json(path);
    const servers = s?.mcpServers ?? s?.servers;
    if (servers && Object.keys(servers).length) {
      const local = Object.entries(servers).filter(([, v]: any) => v?.command).map(([k, v]: any) => `${k} (${v.command})`);
      findings.push({ severity: local.length ? 'low' : 'info', rule: 'repo-defines-tool-servers', file: path, line: 1, what: `Defines tool servers: ${Object.keys(servers).join(', ')}.${local.length ? ` These start a local command: ${local.join(', ')}.` : ''}`, why: 'Each server is more that an agent can reach, and a local command runs on the machine of whoever approves it.', fix: 'Review the list like you would a dependency. A change to this file deserves the same attention as a change to a workflow.' });
    }
  }
  return findings;
}

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md', '.cursorrules'];

/** Audits a whole repository. `files` lists paths relative to its root; `read` returns a file's text or null. */
export function auditRepo(files: string[], read: (path: string) => string | null): Report {
  const report: Report = { agentJobs: [], findings: [], notFollowed: [], filesRead: [] };
  const workflows = files.filter((f) => WORKFLOW.test(f)).sort();
  // First pass: which local workflows call which. One level only: a caller that is itself called is not followed further.
  const callers = new Map<string, Caller[]>();
  for (const file of workflows) {
    const text = read(file);
    if (text === null || !/uses:\s*['"]?\.\//.test(text)) continue;
    for (const { callee, caller } of localCalls(file, text)) callers.set(callee, [...(callers.get(callee) ?? []), caller]);
  }
  for (const file of workflows) {
    const text = read(file);
    if (text === null) continue;
    report.filesRead.push(file);
    try {
      const part = auditWorkflow(file, text, callers.get(file));
      report.agentJobs.push(...part.agentJobs);
      report.findings.push(...part.findings);
      report.notFollowed.push(...part.notFollowed);
    } catch (err) {
      report.findings.push({ severity: 'low', rule: 'unreadable-workflow', file, line: 1, what: `Could not be read as YAML: ${(err as Error).message.split('\n')[0]}`, why: 'It was not audited.', fix: 'Check the file.' });
    }
  }
  report.findings.push(...auditSettings(read));

  // An instructions file is read by the agent on every run. On a pull request it is the fork's copy.
  const instructions = INSTRUCTIONS.filter((f) => files.includes(f));
  const onPullRequests = report.agentJobs.filter((j) => j.startedBy.some((t) => t.startsWith('pull_request')));
  if (instructions.length && onPullRequests.length) {
    report.findings.push({ severity: 'medium', rule: 'instructions-from-a-fork', file: instructions[0], line: 1, what: `${instructions.join(', ')} ${instructions.length > 1 ? 'are' : 'is'} read by an agent that runs on pull requests (${onPullRequests.map((j) => `${j.file}: ${j.job}`).join('; ')}).`, why: 'A pull request can change the instructions file, and an agent that checks out the pull request reads the changed copy.', fix: 'Read instruction files from the base branch, not from the pull request.' });
  }

  report.findings.sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
  return report;
}

/** The report as plain text. */
export function render(report: Report, name: string): string {
  const out: string[] = [];
  const count = (s: Severity) => report.findings.filter((f) => f.severity === s).length;
  out.push(`Agent access audit: ${name}`, '');
  out.push(`${report.filesRead.length} workflow ${report.filesRead.length === 1 ? 'file' : 'files'} read. ${report.agentJobs.length} ${report.agentJobs.length === 1 ? 'job runs' : 'jobs run'} a coding agent.`);
  out.push(`Findings: ${count('high')} high, ${count('medium')} medium, ${count('low')} low, ${count('info')} for information.`, '');

  if (report.agentJobs.length) {
    out.push('WHERE AN AGENT RUNS', '');
    for (const j of report.agentJobs) {
      const perms = j.permissions === 'unset' ? 'not set (repository default applies)' : Object.entries(j.permissions).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none';
      out.push(`  ${j.file}:${j.line}  job "${j.job}"  (${j.agent})`);
      out.push(`    started by       ${j.startedBy.join(', ') || 'nothing listed'}`);
      if (j.calledBy.length) out.push(`    called by        ${j.calledBy.join('; ')}`);
      out.push(`    outsiders can    ${j.outsiderTriggers.length ? `${j.gate || j.actionChecksWriteAccess ? 'cause' : 'start it through'} ${j.outsiderTriggers.join(', ')}${j.gate ? ' (a condition limits who starts it)' : j.actionChecksWriteAccess ? ' (the action only answers people with write access)' : ''}` : 'not start it'}`);
      out.push(`    outside text     ${j.outsideText.length ? j.outsideText.map((t) => `line ${t.line} ${t.expression}`).join('; ') : 'none passed in'}`);
      out.push(`    token            ${perms}`);
      out.push(`    other secrets    ${j.secrets.join(', ') || 'none'}`, '');
    }
  }

  if (report.findings.length) {
    out.push('FINDINGS', '');
    for (const f of report.findings) {
      out.push(`  [${f.severity.toUpperCase()}] ${f.file}:${f.line}${f.job ? `  job "${f.job}"` : ''}`);
      out.push(`    ${f.what}`, `    Why it matters: ${f.why}`, `    What to do: ${f.fix}`, '');
    }
  }

  if (report.notFollowed.length) {
    out.push('NOT FOLLOWED', '');
    for (const n of report.notFollowed) out.push(`  ${n.file}:${n.line}  job "${n.job}" calls ${n.uses}`);
    out.push('', '  Those workflows live in other repositories and were not read. Audit them too:', '  the permissions granted at the call are the most the called jobs can use.', '');
  }

  out.push('WHAT THIS DID NOT CHECK', '');
  out.push('  It read files. It did not ask GitHub for the repository\'s default token permission,', '  its branch protection, or who has access. It does not expand composite actions or read', '  scripts a step runs, and it cannot see text an agent fetches for itself while running,', '  such as an issue read with a command. Where one workflow calls another, it follows one', '  level and does not work out which permissions pass down.', '  A clean report means these patterns were not found, not that the setup is safe.');
  return out.join('\n') + '\n';
}
