// bridgie help — every command, grouped by loop.
export const USAGE = `bridgie <command> [args]

Find     scout --from <folder> [--name N]   rank the problems in a folder of raw signals (bet-less)
Decide   bet new <slug> [--from <scout>/O<n>] [--risk R]   create a bet (optionally seeded from an opportunity)
         bet set <slug> [--risk R] [--owner NAME] [--time 6w] [--tokens-usd N] --reason "..."   correct an unsigned bet; logged
         bet set <slug> --metric M [--baseline B] --target T --read-by YYYY-MM-DD --kill "..." --reason "..."   say how the launch is judged (decide by launching)
         frame <slug> ["<idea>"]  draft the bet body; assumptions become questions
         research <slug>          competitors, prices, complaints from the web, every fact linked
         grill <slug> [--lenses]  stress-test the why; --lenses adds the three-lens board and chair
         lenses <slug>            the board on its own
         panel <slug> [--n N]     simulated buyer panel (objections and price range; not evidence)
         numbers <slug> [--template]   unit economics computed from numbers.yaml (required for money bets)
         evidence <slug>          plan real-world evidence; with material, synthesise and propose confidence
         decide <slug> <id> <answer> [--text "..."] [--relayed]   --relayed: an agent passing on a person's answer
         sign <slug> [--kill | --more-evidence]
Build    shape | plan [--replan | --extend] | build [--parallel N] | run [--pause-before-verify] [--parallel N]
         plan --extend: keep every task and its progress, add tasks only for requirements none covers (run does it after an amended design)
         run --detach: run in the background, logging to .bridgie/runs/<slug>/run.log; status shows whether it is alive
         run --resume [slug]: restart in the background any run a restarted machine interrupted, with its flags (for a session-start hook)
         run --push: after each step push bridgie/<slug> to origin, and nothing else
         --parallel N: build N independent tasks at once, each in its own worktree; --pause-before-verify: you read each change first
         recover <slug>           after a killed run: clear its lock, make its task buildable again
         spec [--seed]            the living spec: every accepted requirement; --seed builds it from bets already delivered
Verify   verify
         mutate --base <commit> --test "<command>"   would the tests notice a small change to the new code? (the mutation tier, by hand)
         rereview <slug> [--task T] [--all]   a second-family review of tasks that passed with a same-family reviewer
         eval reviewer [--adapter A] [--cases a,b] [--parallel N]   test a reviewer on changes with planted bugs: how many it catches
Accept   accept <slug> [--approve | --conditions "..." | --reject "..."] [--relayed]
         accept <slug> --override "<reason>"   the owner delivers with fewer approvals than policy asks; recorded as such
Learn    learn
Tool     new <folder> [--lane L]   new project in one step        next (or just: bridgie)   what to do next
         init [--lane L]  status  open [slug] [--invite NAME]  doctor  setup  version  help
`;
export default async function help() { process.stdout.write(USAGE); }
