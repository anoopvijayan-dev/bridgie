#!/usr/bin/env bats
# Budget guard: once a bet has spent its appetite (tokens_usd, at the list price the model CLIs
# report), build, verify, plan, shape and accept stop with a decision for the owner: raise the budget
# or lift the cap. A warning comes first, at 80% by default. bridgie status shows the spend.
load helpers

setup() {
  export BRIDGIE_ADAPTER=fake BRIDGIE_FAKE_SCRIPT="$BRIDGIE_HOME/tests/fixtures/fake-script-implement.sh"
  P="$(make_project --git)"
  signed_bet "$P" b
  bash -c "cd '$P' && bridgie shape b && bridgie shape b --approve && bridgie plan b" >/dev/null 2>&1
  node "$BRIDGIE_HOME/runner/state.mjs" fm-set "$P/.bridgie/bets/b/bet.md" appetite '{"time":"2w","tokens_usd":10}' --schema bet >/dev/null
}

# spent <usd>: a past seat run of bet b that cost this much.
spent() {
  local d="$P/.bridgie/runs/b/implementer-9$RANDOM"
  mkdir -p "$d"
  printf '{"entries":[{"seat":"implementer","duration_s":60,"usd":%s}]}\n' "$1" > "$d/cost.json"
}
# seat_runs: how many seat runs bet b has (one folder each; runner.json and run.log are the run record).
seat_runs() { find "$P/.bridgie/runs/b" -mindepth 1 -maxdepth 1 -type d | wc -l; }
budget_decision() { node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).decisions.filter(x=>x.type==="budget"&&x.status==="pending");console.log(d.map(x=>x.id).join(" "))' "$P/.bridgie/decisions/b.json"; }

@test "over budget, build and run stop with a decision for the owner and spend nothing" {
  spent 12
  runs_before="$(seat_runs)"
  run bash -c "cd '$P' && bridgie build b"
  [ "$status" -eq 3 ]
  [[ "$output" == *'b has used $12.00 of its $10 budget'* ]]
  [[ "$output" == *"raise the budget"* ]]
  [ -n "$(budget_decision)" ]
  [ "$(seat_runs)" -eq "$runs_before" ]
  run bash -c "cd '$P' && bridgie run b"
  [ "$status" -eq 0 ]          # run stops at a decision as it does at every other one
  [[ "$output" == *'$10 budget'* ]]
  [ "$(seat_runs)" -eq "$runs_before" ]
  [ "$(budget_decision | wc -w)" -eq 1 ]
}

@test "at 80% of the budget, build warns and goes on" {
  spent 8.5
  run bash -c "cd '$P' && bridgie build b"
  [ "$status" -eq 0 ]
  [[ "$output" == *'warning: b has used $8.50 of its $10 budget (85%)'* ]]
  [ -z "$(budget_decision)" ]
}

@test "the owner raises the budget and the build goes on" {
  spent 12
  bash -c "cd '$P' && bridgie build b" >/dev/null 2>&1 || true
  id="$(budget_decision)"
  run bash -c "cd '$P' && bridgie decide b $id 'raise the budget' --text 50"
  [ "$status" -eq 0 ]
  [[ "$output" == *'budget raised from $10 to $50'* ]]
  run bash -c "cd '$P' && bridgie build b"
  [ "$status" -eq 0 ]
}

@test "status shows what a bet has spent against its budget" {
  spent 4
  run bash -c "cd '$P' && bridgie status b"
  [[ "$output" == *'budget: $4.00 of $10 used (40%)'* ]]
}
