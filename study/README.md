# The study

How many public projects run a coding agent in their workflows, and what can those agents reach?

This folder is the method. It is here so anyone can run it and get the same numbers.

## What gets run

For each project in `projects.csv`:

1. Fetch one commit, and from it only `.github`, `.claude`, `.cursor`, `.vscode` and the files at the top level. No account is needed and nothing is sent to the project.
2. Run this repository's audit over those files. It reads them. It does not run anything from the project, call its systems, or try anything out.
3. Print totals.

```bash
node study/run.ts --pinned   # the exact commits in projects.csv
node study/run.ts            # each project as it is today
node study/run.ts --reuse    # audit again without fetching again
```

What was fetched and the per-project results go in `study/.work`, which is not committed.

## The first list

`projects.csv` is 60 well-known projects, picked by hand on December 13, 2026: sixteen that make coding agents, and forty-four other large projects. Each is pinned to the commit that was read.

On those commits, 22 of the 60 run a coding agent in at least one workflow.

That is all this list supports. It was picked, not sampled, so it says nothing about open source in general. "22 of 60 projects I chose" is the honest sentence.

## A list that was not hand-picked

`find-projects.sh` asks GitHub's code search for workflows that mention an agent, and keeps active projects with at least 500 stars. It has to be run by someone signed in to GitHub, and it has not been run yet. Its own comments say what it can and cannot claim.

## Rules for publishing anything from this

- **Totals only.** No project is named next to a finding. `run.ts` prints nothing else, and a test holds it to that.
- **A "high" is a pattern, not a hole.** It means outside text, an agent and something worth holding are in the same job. Whether that can be used depends on things the files do not show. Every high gets read by a person before it is counted.
- **Say how often the tool was wrong.** After the hand read: how many highs held up, how many did not.
- **Nothing gets tested against a project.** Reading public files is the whole method.
- **Anything that looks serious goes to the maintainers first**, privately, with time to fix it before any number that includes it is published.

## What the first run changed in the tool

Running it on real projects found things the tests had not:

- It did not recognise Goose, Continue, or Copilot as GitHub's agentic workflows start it.
- It rated a job high when all it held was a signed identity, or nothing.
- It counted a pull request's branch name as outside text in workflows that only run on a schedule, where that field is empty.
- It could not see a condition that sits on an earlier job, or in the workflow that calls this one.
- A large report was cut off part way when another program read it.

All five are fixed and tested. There will be more.
