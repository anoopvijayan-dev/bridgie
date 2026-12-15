# Bridgie

A file-based operating system for running a company's work through AI agents:
**decide → build → verify → accept → learn**. One tool, pointed at any folder,
including one with no code in it yet.

Humans own intent (the bet) and acceptance. Agents produce. The harness
verifies. Only the runner writes state; every human choice happens on a
rendered page and is written back to files you can diff.

## Install

Needs **git** and **Node 20+**. Works the same in PowerShell, cmd, Git Bash, macOS and Linux terminals.

```
npx bridgie@latest setup
```

One command, for you and your agents:

1. puts `bridgie` on your PATH (`npm install -g bridgie`; npm writes the right launcher for your shell);
2. installs the `/bridgie` agent skill for every agent it finds on the machine (Claude Code, Codex,
   GitHub Copilot, Antigravity, Gemini CLI, Cursor and others) through the open
   [`skills`](https://skills.sh) installer; pass `--agent claude-code --agent codex` to pick;
3. writes `~/.bridgie/policy.yaml`: which model CLI each seat uses, from the ones it finds.

Open a **new** terminal afterwards. To update the tool and the skill together, run the same command again;
`bridgie doctor` warns when an installed skill is out of date. The skill alone, without the CLI:
`npx skills add anoopvijayan-dev/bridgie` (the skill then runs Bridgie through `npx bridgie`).

**Claude chat and Claude cloud sessions** read skills from your claude.ai account, not your disk: upload
`skills/bridgie/SKILL.md` there once (and again after it changes).

**Working on Bridgie itself:** clone this repo and run `node bin/bridgie.mjs setup` in it; `setup` then links
your clone instead of installing from npm.

## Start

```bash
bridgie new my-idea --lane product     # folder + git + Bridgie state, in one step
cd my-idea
bridgie                                # tells you exactly what to do next, at every stage
```

`bridgie doctor` checks tools and model adapters. `bridgie help` lists every command.

## Finding and testing an idea (the decide loop)

```bash
mkdir ~/ideas && cd ~/ideas && git init
bridgie init --lane product
bridgie scout --from ~/Downloads/broker-emails        # ranks the problems people describe, by independent sources
bridgie bet new packs --from broker-emails/O1 --risk money
bridgie frame packs                                    # drafts who / problem / why now / today / outcome; assumptions → questions
bridgie research packs                                 # competitors, prices, complaints, every fact linked (needs web access)
bridgie grill packs --lenses                           # adversarial grill + a three-lens board (offer, moat, product) and a chair
bridgie panel packs                                    # drafts customer.yaml and pitch.md; you correct them; run again for 20 simulated buyers
bridgie numbers packs --template && $EDITOR .bridgie/bets/packs/numbers.yaml && bridgie numbers packs
bridgie evidence packs                                 # interview guides; drop notes in .bridgie/bets/packs/evidence/ and run again
bridgie open packs                                     # answer, accept the confidence proposal, sign
```

Every verdict is computed by the runner, never written by a model: the board's vote and average, the
panel's buy rate and Van Westendorp price range, the unit-economics checks. Simulated buyers are an
upper bound and never change a bet's confidence; only `bridgie evidence` (real interviews, data, tests)
proposes a tier, and you accept it. A money bet cannot be signed without positive unit economics.
Risk, owner and appetite are set at `bet new` and can be corrected until the bet is signed:
`bridgie bet set <slug> --risk ux --owner alice --time 6w --tokens-usd 150 --reason "..."` (each change is logged).

**Deciding by launching.** For a low-risk bet where launching is cheaper than interviewing (product bets at `ux` or
`none` risk by default; policy `decide_by_launch`), the bet can be signed below the confidence bar once the owner
says how the launch will be judged: `bridgie bet set <slug> --metric "post impressions" --baseline "median of last 10"
--target "3x baseline" --read-by 2027-01-20 --kill "under 1x baseline after 7 days" --reason "..."`. The bet is
marked as signed to learn by launching, and `bridgie` reminds you to read the outcome on that date before `learn`.

## The loop

```bash
cd ~/some-project                     # a git repo; for a brand-new company, an empty folder works until Build
bridgie init --lane engineering
bridgie bet new net-collect --title "Net collection for failed payments" --risk money
$EDITOR .bridgie/bets/net-collect/bet.md   # who, problem in their words, why now, outcome
bridgie grill net-collect             # questions that need real-world evidence
bridgie open net-collect              # answer, then sign / kill / need more evidence
bridgie run net-collect               # shape → plan → build → verify → package; stops at each decision
bridgie open net-collect              # approve the design, ack risk paths, unblock tasks, accept
bridgie learn net-collect             # proposals for tests, gotchas and policy
```

What each step guarantees:

| Step | What happens | Guards |
|---|---|---|
| `shape` | branch `bridgie/<slug>`, `requirements.md` (EARS) and `design.md`; the shaper reads the living spec and says which earlier requirements the bet changes (`Changes:`) or removes (`## Removed`) | signed bet, clean tree; a `Changes:` or removal naming a requirement the living spec does not have is refused |
| `plan` | `tasks.json`, every requirement mapped, each task sized `small`, `medium` or `large` | approved design, no cycles; a requirement tagged `risk: money` raises the bet's risk; a warning when a task's requirement names one that a task it does not depend on builds; re-planning supersedes any acceptance package; after an amended design adds requirements, `plan --extend` (which `run` does by itself) keeps every task and its progress and plans only the requirements no task covers |
| `build` | one task per run in `.bridgie/worktrees/<slug>/<task>` (or several independent ones with `--parallel N`); a hardener pass when the task's size or the bet's risk asks for one | human ack for risky bets; `.bridgie/` edits discarded; only declared inputs reach the model; a task a killed run left half-built is picked up again without using an attempt |
| `verify` | the runner runs every required test tier (the last, for money and data bets, checks that the tests notice small changes to the new code), then a read-only reviewer reads the results in a detached worktree | changed risk paths raise the bet's risk (logged, never lowered) and need a fresh ack; a required tier with no command is not proven; every evidence row counts and the reviewer's verdict can only tighten the result; different vendor from the producer; 3 attempts then blocked; a retry for the same commit reuses the test results instead of running them again |
| `accept` | an AI check that earlier requirements in the living spec still hold, each serious finding a decision for the owner; the bet's changes merged into `.bridgie/spec/requirements.md`; one-page acceptance package, bound to the branch commit and a digest of spec, living spec, tasks and evidence | every task passed, re-checked at the moment of approval; a stale package is refused and rebuilt by `bridgie accept`; approvers per the current risk (2 for money), each a different person; inside an agent the approval must say it is relayed from a person, and the record says so |

### Long runs

What keeps a bet of dozens of tasks moving, and honest, over days:

- **Interrupted runs.** A run killed mid-task (closed laptop, reclaimed cloud container) leaves a lock and a task marked in progress. The next `bridgie build` or `bridgie run` sees that the process is gone, removes the lock and builds the task again without counting the lost attempt. `bridgie recover <slug>` does the same on its own.
- **Usage limits.** When a model CLI says it is out of quota, Bridgie notes when it resets, uses the next CLI that fits, and — when the reviewer has no other model family to go to — stops with exit 3 and "waiting … until <time>", the task still in verify and its attempt unused. `bridgie status` shows which CLIs are at a limit.
- **Task size.** The planner gives every task a size. A `small` task (one module, no shared state, no money arithmetic) skips the hardener and the whole-system tiers; a `large` one is always hardened. Risk sets the floor: a task that builds a requirement tagged `data` or higher, or changes a risk path, is never treated as small. Tune it under `sizes:` in policy.
- **Findings you choose to live with.** When a task is blocked on review findings and every test tier passed, the unblock decision offers `accept as limitations` with a reason. The task merges without another review round, and the findings are listed in the acceptance package as accepted limitations and given to later reviewers as known.
- **How good is the reviewer?** `bridgie eval reviewer` runs the reviewer you have configured over fourteen small changes: ten with a bug planted on purpose that their own tests do not catch (float rounding of money, an off-by-one threshold, a retry that pays twice, a lost update, unescaped markup, a path that escapes its folder, a failure that is swallowed, cumulative refunds, a missing owner check, a local-time day boundary) and four that are correct. Each is set up as a throwaway project, so the reviewer gets what `verify` gives it. The result is how many bugs it caught and how many clean changes it failed; it is stored on this machine, shown by `bridgie doctor`, and printed in every acceptance package beside the reviewers that passed the tasks. Use `--adapter codex` to test another one, `--cases` to pick cases, `--set DIR` for your own. Fourteen cases is a small sample, and the bugs are textbook ones: the first real run (Claude Code as reviewer) caught ten of ten with no false alarm, while public benchmarks of AI reviewers on real pull requests report 40 to 60%. So a perfect score here means the basics are covered, not that the reviewer misses nothing; a poor score means it should not be the only thing between an agent and your main branch. Add harder cases from your own escaped bugs with `--set`.
- **Would the tests notice?** For money and data bets the last test tier is a mutation check. Bridgie makes small changes to the lines the task added, one at a time (`>` to `>=`, `and` to `or`, `+` to `-`, `True` to `False`, a number plus one, a `not` removed), runs the tests each time and puts the line back. A change no test notices is a survivor; the tier passes when at least 60% are noticed (`mutation.min_score`), and the reviewer is shown the survivors, because untested lines are where wrong boundaries and missing checks hide. It works on text, in any language, and never touches strings, comments or test files; it is rough, and some survivors cannot matter, which is why the bar is not 100%. Twenty changes are tried by default (`mutation.max_mutants`), so a slow test suite makes a slow tier: give it a faster command with `mutation.test`. By hand, in any repository: `bridgie mutate --base main --test "npm test"`.
- **Review debt.** If the reviewer had to fall back to the builder's own model family, the task still passes but is recorded as review debt (`bridgie status`, and in the acceptance package). `bridgie rereview <slug>` has a second family read those tasks later and raises a decision for each serious finding.
- **Building tasks side by side.** `bridgie run <slug> --parallel 3` (or `build: { parallel: 3 }` in policy) builds up to that many independent tasks at the same time, each in its own worktree and branch. Independent means every task it depends on has passed. Verification and merging stay one task at a time: before a task is verified it is brought up to date with what was merged since it was built, so its tests run on the code as it will be. If two tasks changed the same lines, the second goes back to its builder with the conflict named. The planner can give each task `touches` (the files it will change); tasks that declare the same files are not built together. If any seat edits Bridgie state during a batch, the whole batch is discarded, because the runner cannot tell which seat did it. On a real 41-task bet, three at a time would have cut about 30 hours of agent time to about 19; more than three or four added little, because the dependency chain and one-at-a-time verification set the floor. Running several model CLIs at once also uses their quota faster.
- **Reading before verifying.** `bridgie run <slug> --pause-before-verify` stops after each build so you read the change first; run it again to verify that task and build the next.
- **A budget that holds.** The bet's appetite (`tokens_usd`, set with `bet new` or `bet set --tokens-usd`) is a ceiling. From 80% of it, `build` and `verify` warn; once the list-price cost the model CLIs report reaches it, the Build loop stops before running another seat, and the owner decides: raise the budget, or no cap for this bet. An agent cannot answer it. `bridgie status` shows each bet's spend against its budget. Runs whose CLI reports no cost (Copilot, Antigravity) are not counted. Turn it off with `budget: { stop_at_appetite: false }`.
- **Where the time and money went.** `bridgie status --cost [slug]` lists attempts, runs and time per task, split into build, review and checks, with tokens and cost where the model CLI reports them, and the cost per passed task (everything spent, failed attempts included, divided by the tasks that passed). Claude Code reports tokens and a list-price cost; Codex reports a token total; Antigravity and Copilot report nothing yet, and the view says how many runs are missing. The cost is what the CLI computed from list prices: on a subscription it is not a bill. The acceptance package carries the totals.
- **Run logs.** Test and adapter logs, diffs and raw replies stay on disk but out of git (they were 97% of a real bet's committed run folder). Evidence, claims and cost records are committed. Set `commit_transcripts: true` to commit everything.

### The living spec

Each bet's spec lives in `.bridgie/specs/<slug>/`. `.bridgie/spec/requirements.md` holds every requirement
accepted so far, across bets, so a new bet sees what is already promised and a change to it is said out loud.

- **One file, stable ids.** A requirement keeps the id of the bet that added it (`card-fees.R3`), with a `Source:`
  line and a `Changed by:` line for each later bet that rewrote it.
- **A bet says what it changes.** Its own requirements keep their R1, R2… numbers. One that replaces a living
  requirement has `Changes: card-fees.R3` under its heading; living requirements it ends are listed under
  `## Removed` with a reason; everything else is new. `shape` refuses ids the living spec does not have.
- **Merged at accept, signed with the code.** `bridgie accept` writes the updated living spec on the bet's branch
  before it builds the package, so it is in the commit and the digest the approvers sign, and the package lists
  what was added, changed and removed (runner-written, not the packager's summary). It is computed from the living
  spec as it was when the bet was first shaped, so packaging again never applies the change twice. If the base
  branch changed one of the same requirements meanwhile, `accept` warns that the merge will need it reconciled.
- **Drift check.** Before packaging, a read-only AI seat (`spec-checker`, routed like the reviewer) reads the bet's
  whole code change against every earlier requirement the bet does not say it changes. Each blocker or major
  finding is a decision: **amend the design** (re-opens it, as `shape --amend` does, with the finding) or **still
  holds** (with a reason). `accept` waits until all are answered; the package lists the findings and the answers.
  The result is reused while nothing it read has changed; a reviewer at its usage limit is a wait (exit 3). Turn it
  off with `living_spec: { drift_check: false }`; doing that after a bet is signed is a governance decision.
- **Existing projects.** The first bet packaged starts the file. `bridgie spec --seed` builds it from bets already
  delivered, oldest first; `bridgie spec` says how many requirements it holds; `bridgie doctor` suggests seeding.

### Who decided, and under which rules

- **Provenance.** Every decision records how it arrived: the page or the command line, the agent the command ran inside (Claude Code, Codex, …) if any, the OS user and the machine. The bet's decision log names the agent.
- **Decisions for a person.** `humans_only` in policy (default: acceptance and governance decisions) names decisions an agent's command line may not answer on its own. With `relay: true` (the default) the agent must pass `--relayed`, saying it passes on a person's answer, and the record says so; with `relay: false` it is refused and the person answers in their own terminal or on `bridgie open`. This stops an agent approving its own work by accident and keeps the record truthful. It is not proof of who typed.
- **Governance lock.** Signing a bet stores the rules it is held to: required tiers, approvers, cross-family review, who may decide, task-size rules, the verify commands. If `policy.yaml` later asks for less, `build`, `verify` and `accept` stop with a decision only the bet's owner can answer: accept the change for this bet, or keep the signed rules and put the file back. Stricter rules never stop anything.
- **Sandboxed build seats.** A git worktree keeps an agent's changes apart; it does not stop the agent's shell commands from writing elsewhere or calling out. So the seats that write code are asked to run inside an OS sandbox: shell commands can write only in the task worktree (plus the run folder and temp) and reach only the hosts in `sandbox.network` (package registries by default). Policy `sandbox.build` is `auto` (use a sandbox where the model CLI has one, and warn where it does not), `required` (refuse to build without one; nothing runs and no attempt is used) or `off`. Claude Code uses the operating system's sandbox (built in on macOS; needs `bubblewrap` and `socat` on Linux and WSL2; none on native Windows); Codex always runs in its own, with no network; Antigravity and Copilot have none that Bridgie can turn on. Each run records whether it was sandboxed, `bridgie doctor` says what this machine will do, the acceptance package counts the runs, and loosening the setting after a bet is signed is a governance decision. Limits: the allowlist is by host name, so a broad entry (a code host, say) is a way out; Docker does not work inside the sandbox; the reviewer and other read-only seats are held by tool permissions, not the sandbox.
- **Owner override.** A solo founder has no second approver. `bridgie accept <slug> --override "<reason>"` lets the bet's owner deliver with fewer approvals than policy asks for; the acceptance record says who, why and how many approved. `acceptance: { owner_override: false }` turns it off.

Verification commands live in `.bridgie/policy.yaml` (`verify.commands.<tier>`; see the comment `bridgie init`
writes). Without them Bridgie uses the lane's commands for the stacks it detects (.NET, Node, Python); a tier the risk requires
but nobody configured is never skipped silently.

Which model CLI runs each seat is set in `~/.bridgie/policy.yaml` (`routing.tiers`, `routing.seats`). When the
routed CLI cannot run a seat at all (not installed, not set up for the folder, signed out, over its limit,
crashed), Bridgie warns and runs the seat on the next CLI that is installed and fits it: the agent you are
running Bridgie from, then Claude Code, Codex, Antigravity, Copilot. A model that ran but answered badly is not
retried elsewhere, and the reviewer still needs a different model family from the builder. Set your own order
with `routing.fallback: [codex, claude-code]`, turn it off with `routing.fallback: []`, or pin one CLI for a
command with `BRIDGIE_ADAPTER=<name>`.

While an agent runs, Bridgie state is read-only (a project-wide seat lock): your decisions are refused with a
message rather than rolled back, and anything the agent adds, changes or deletes under `.bridgie/` is restored.

`bridgie open` prints a personal link with an access token; decisions are recorded under the identity of that
link. `bridgie open --invite alice` prints a second link for a second approver. With `--host` beyond
localhost the traffic is plain HTTP, so share each link only with its person.

**Building in public:** `bridgie open --public --bet <slug> --out site` renders a read-only progress page for
the bets you name and no others: status, open questions, the board's verdict, the dated decision log. It
has no forms, file paths or command hints, so `site/` is safe to publish (for example with GitHub Pages on
every push).

Bridgie never merges into your base branch, and pushes nothing unless you ask: `bridgie run --push` pushes
the bet's feature branch `bridgie/<slug>` (and only that) after each step. Merge `bridgie/<slug>` yourself
after acceptance.

**Runs that survive restarts:** every `bridgie run` keeps a record of itself in
`.bridgie/runs/<slug>/runner.json` (never committed) and beats it while it works; `bridgie status` says
whether a run is alive or was interrupted. `bridgie run <slug> --detach` runs in the background with its own
log, and `bridgie run --resume` restarts any interrupted run, with the flags it had. A run is refused while
another run of the same bet is alive, and a passing failure (a dropped network, a crashed model CLI) is
retried with growing waits. In a cloud session whose machine is recycled, start the run with
`--detach --push` and add a session-start hook that resumes it, for example in `.claude/settings.json`:

```json
{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "bridgie run --resume || true" }] }] } }
```
In an agent harness, say `/bridgie` (the installed skill drives the CLI and leaves decisions to you).

## Layout

| Path | What |
|---|---|
| `bin/bridgie` | the command |
| `bin/bridgie.mjs`, `runner/cmd/` | the CLI: one Node module per command, no bash anywhere |
| `runner/` | dependency-free Node modules (state, context, surface, guard, doctor, spec: the living spec) |
| `seats/<loop>/<seat>/SKILL.md` | what each agent seat is for, its inputs, what it may write (decide: scout, framer, researcher, three lenses, chair, profiler, buyer, grill, evidence) |
| `runner/panel.mjs`, `runner/numbers.mjs` | the computed parts of the decide loop: persona cards, tallies, price range; unit economics |
| `lanes/<lane>/` | risk paths, attack lists, checklists, verifiers per domain |
| `adapters/` | claude-code, copilot, codex, antigravity, fake: how a seat is launched on a model runtime |
| `evals/reviewer/` | changes with a planted bug, and clean ones, for testing a reviewer (`bridgie eval reviewer`) |
| `skills/bridgie/` | the skill agent harnesses use to drive bridgie |
| `schemas/`, `templates/`, `policy/` | the contracts |
| `ui/templates/` | decision surface pages |

## Status

v0.7.0 (long runs and governance), from running a 41-task money-risk bet end to end: recovery for
interrupted runs, usage-limit waits, task sizes, test results reused per commit, accepted limitations,
review debt and `rereview`, decision provenance, decisions reserved for a person, the governance lock, the
owner override, parallel builds of independent tasks, `run --pause-before-verify`, plan-order warnings,
`status --cost`, Python projects, run logs out of git. tokens and cost per task, a planted-bug test for reviewers, sandboxed build seats, a mutation tier. Not yet: verifying tasks in parallel (verification and
merging are one at a time). See `CHANGELOG.md`.

v0.4.0 (M3 decide loop): scout, frame, research, lenses, panel, numbers, evidence; swarm seats and web
capability in the runner; confidence decisions. Borrowed with thanks from
[founder-skill](https://github.com/Jakeschincariol/founder-skill) (MIT): the three-lens board, the
runner-dealt buyer panel, Van Westendorp pricing and computed unit economics. v0.3.0 (M2 hardening): enforcement gaps from an external review closed (acceptance binding, evidence
reconciliation, effective risk and mandatory tiers, state guard and seat lock, authenticated decision
server, reviewer works from runner-run test results). v0.2.0 (M1): the whole loop runs end to end on the
fake adapter and is covered by tests for spec requirements R1–R14 and properties P1–P3. Real adapters are verified against stub CLIs with the
flags of Claude Code 2.1, Codex 0.167 and Copilot CLI 1.0; Antigravity follows the v1 notes and its
write mode is unverified (see `adapters/antigravity/gotchas.md`). Unreleased: the living spec and its drift check at accept. Next: a light track for low-risk bets, OpenSpec import and export, marketing and sales lanes (see `docs/agentic-landscape-2026-11.md`).

## Tests

`npm test` runs the unit tests; `tests/run.sh` runs everything (unit, `bats tests/` for the CLI, doctor). CI runs both on Linux, macOS and Windows with Node 20 and 22, and checks that `bridgie` launches from PowerShell and cmd after `setup`. Tests ignore `~/.bridgie`.
