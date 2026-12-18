# agent-access-audit

Answers one question about a repository: **is it safe to let a coding agent in here?**

It reads the workflow files and the agent settings and reports where text written by an outsider can reach an agent, and what that agent is holding when it does.

## Why

The agent incidents of 2026 had the same shape. An agent ran in CI. It read an issue title or a pull request body and treated it as instructions. A write token or a publishing secret was in the same job. Nobody had to break in. They opened an issue.

Most repositories that add an agent never look at those three things together, because they live in three different places in a workflow file. This puts them on one page.

## What it reports

For every job that runs an agent:

| Question | Where it looks |
|---|---|
| Who can start it? | The workflow's triggers, any condition on the job or on a job it waits for, and the local workflow that calls it |
| Can outside text reach it? | Issue, pull request, comment and commit text passed into the job |
| What can its token do? | The `permissions` block, or the lack of one |
| What else is in reach? | Secrets used in the same job, beyond the model key |

Then the smaller things that widen whatever goes wrong: a checkout that leaves the token on disk, an agent started with its checks off or with every shell command allowed, a call to someone else's workflow pinned to a branch, and settings files in the repository that define hooks, pre-approved commands or tool servers.

The top finding is the combination: outside text, an agent, and something worth having. Each of the three alone is ordinary.

## Run it

Needs Node 22.18 or newer.

```bash
git clone https://github.com/mitthoma/agent-access-audit
cd agent-access-audit
npm ci
node src/cli.ts /path/to/a/repository
```

Add `--json` for the same report as data. The exit code is 1 when anything high was found, so it can sit in CI.

`examples/risky` is a workflow built to fail:

```
$ node src/cli.ts examples/risky

  [HIGH] .github/workflows/triage.yml:18  job "triage"
    This job runs Claude Code, puts ${{ github.event.issue.title }} in front of it (line 18),
    and holds write access to contents, issues and secrets NPM_TOKEN.
```

## What it knows about

Agents started through an action or a command: Claude Code, Gemini CLI, Codex, Copilot (including the way GitHub's agentic workflows start it), Aider, Cursor, OpenHands, opencode, Goose, Continue. Detection is by name, so a wrapper script that starts an agent is invisible to it. When a job installs one of these and no step starts it, the report says so and says the job was not checked.

One action gets special handling. `anthropics/claude-code-action` refuses people without write access by default, and that check is in the action's code, not the workflow file. The audit accounts for it, and flags the inputs that turn it off.

## What it does not do

This is the part to read before trusting a clean report.

- **It reads files and nothing else.** It does not ask GitHub what the repository's default token permission is, who has access, or how branches are protected. A job with no `permissions` block is reported as holding "whatever the default allows", because from the files that is all anyone can say.
- **It does not follow workflows in other repositories.** They are listed under "not followed".
- **It cannot see what an agent fetches for itself.** A prompt that says "read the newest issue" passes no outside text in the file. The audit still flags the job by its trigger, but a job a maintainer starts by hand that then reads issues looks clean.
- **It does not expand composite actions**, read action source code, or read the scripts a step runs.
- **It follows a call to a local workflow one level.** It takes the caller's triggers and condition. It does not work out which permissions pass down.
- **It does not know about a framework's own guards.** A compiled agentic workflow may sandbox its agent in ways the file does not make obvious.
- **Severity is about the pattern, not a verdict.** Write access to issue labels and write access to code are both "write". A job that holds only a signed identity is rated medium, because what that unlocks is decided outside the repository.

A clean report means these patterns were not found. It does not mean the setup is safe.

## Checking my own repositories

The first thing this should be trusted with is my own setup. [nightshift](https://github.com/mitthoma/nightshift) runs a coding agent against my repositories every night, which is exactly what this tool is for.

`node suite/check.ts` fetches each repository in [`suite/repos.txt`](suite/repos.txt) as it is right now, audits it, and prints one line per repository. A scheduled workflow runs it every morning. It fails if anything high is found, or if a repository could not be read, since a repository nobody looked at is not a clean one. The totals go to [platform](https://github.com/mitthoma/platform), so there is a dated record of every morning's answer.

On December 17, 2026: eight repositories, one job that runs an agent, nothing high or medium. Two low findings, both the same: a workflow that calls nightshift by branch name where a commit hash would be stricter. I own that repository and accept it.

The limits in the section above apply to my repositories too. This says the patterns were not found. It does not say the setup is safe.

## Status

Third version. 35 tests. Run against this repository, a deliberately bad example, and 60 public projects. That run changed the tool in five places. The method and the list are in [`study/`](study/README.md).

Mitchell Thomas
