#!/usr/bin/env bats
# Resumable runs: a run records itself in .bridgie/runs/<slug>/runner.json; `status` says whether it
# is alive; `run --detach` runs it in the background with its own log; `run --resume` restarts a run
# a restarted machine killed, with the flags it had; `run --push` pushes the bet's feature branch,
# and nothing else, after each step.
load helpers

setup() {
  export BRIDGIE_ADAPTER=fake BRIDGIE_FAKE_SCRIPT="$BRIDGIE_HOME/tests/fixtures/fake-script-implement.sh"
  P="$(make_project --git)"
}

runner() { node -e 'try{console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]]))}catch{console.log("none")}' "$P/.bridgie/runs/b/runner.json" "$1"; }
# wait_ended: up to 60 s for the background run to record its end.
wait_ended() { for _ in $(seq 1 120); do [ "$(runner ended)" != "none" ] && [ "$(runner ended)" != "undefined" ] && return 0; sleep 0.5; done; return 1; }
# interrupted_record <args json>: the record a run leaves when its machine dies mid-step.
interrupted_record() {
  mkdir -p "$P/.bridgie/runs/b"
  printf '{"pid":999999999,"host":"%s","started":"2026-01-01T00:00:00Z","heartbeat":"2026-01-01T00:00:00Z","step":"build T1","args":%s}\n' "$(hostname)" "$1" > "$P/.bridgie/runs/b/runner.json"
}
# alive_record: the record of a run that is alive on this machine. A real node process writes it with
# its own pid and host and stays up (at most 60 s): on Windows, Git Bash's $$ is not a pid node knows.
alive_record() {
  mkdir -p "$P/.bridgie/runs/b"
  node -e 'const t=new Date().toISOString();require("fs").writeFileSync(process.argv[1],JSON.stringify({pid:process.pid,host:require("os").hostname(),started:t,heartbeat:t,step:"build T1",args:["b"]}));setTimeout(()=>{},60000)' "$P/.bridgie/runs/b/runner.json" >/dev/null 2>&1 3>&- &
  HOLDER=$!
  for _ in $(seq 1 100); do [ -s "$P/.bridgie/runs/b/runner.json" ] && return 0; sleep 0.1; done; return 1
}
teardown() { if [ -n "${HOLDER:-}" ]; then kill "$HOLDER" 2>/dev/null || true; fi; }

@test "a run records itself and its end; status says how it stopped" {
  signed_bet "$P" b
  run bash -c "cd '$P' && bridgie run b"
  [ "$status" -eq 0 ]
  [ "$(runner pid)" != "none" ]
  [ "$(runner args)" = '["b"]' ]
  [[ "$(runner ended)" == *"approve the design"* ]]
  run bash -c "cd '$P' && bridgie status"
  [[ "$output" != *"interrupted"* ]]
}

@test "the run record stays out of git" {
  signed_bet "$P" b
  bash -c "cd '$P' && bridgie run b" >/dev/null 2>&1
  [ -f "$P/.bridgie/runs/b/runner.json" ]
  git -C "$P" check-ignore -q ".bridgie/runs/b/runner.json"
}

@test "run --detach runs in the background, writes its own log, and records its end" {
  signed_bet "$P" b
  run bash -c "cd '$P' && bridgie run b --detach"
  [ "$status" -eq 0 ]
  [[ "$output" == *"run.log"* ]]
  wait_ended
  grep -q "approve the design" "$P/.bridgie/runs/b/run.log"
  [ "$(runner args)" = '["b"]' ]
}

@test "status reports a run that a dead machine interrupted, and how to resume it" {
  signed_bet "$P" b
  interrupted_record '["b"]'
  run bash -c "cd '$P' && bridgie status"
  [[ "$output" == *"b: the run was interrupted at build T1"* ]]
  [[ "$output" == *"bridgie run --resume"* ]]
}

@test "run --resume restarts an interrupted run in the background with the flags it had" {
  signed_bet "$P" b
  bash -c "cd '$P' && bridgie shape b && bridgie shape b --approve" >/dev/null 2>&1
  interrupted_record '["b","--pause-before-verify"]'
  run bash -c "cd '$P' && bridgie run --resume"
  [ "$status" -eq 0 ]
  [[ "$output" == *"resumed b"* ]]
  wait_ended
  [ "$(runner args)" = '["b","--pause-before-verify"]' ]
  grep -q "paused before verify" "$P/.bridgie/runs/b/run.log"
}

@test "run --resume leaves alone a run that ended on purpose, and says so" {
  signed_bet "$P" b
  bash -c "cd '$P' && bridgie run b" >/dev/null 2>&1
  before="$(cat "$P/.bridgie/runs/b/runner.json")"
  run bash -c "cd '$P' && bridgie run --resume"
  [ "$status" -eq 0 ]
  [[ "$output" == *"no interrupted run"* ]]
  [ "$(cat "$P/.bridgie/runs/b/runner.json")" = "$before" ]
}

@test "a second run of a bet is refused while one is alive" {
  signed_bet "$P" b
  alive_record
  run bash -c "cd '$P' && bridgie run b"
  [ "$status" -ne 0 ]
  [[ "$output" == *"already running"* ]]
  run bash -c "cd '$P' && bridgie run --resume"
  [ "$status" -eq 0 ]
  [[ "$output" == *"b is already running"* ]]
}

@test "run --push pushes the bet's feature branch and nothing else; without it nothing is pushed (R7)" {
  R="$(mktemp -d)"; git init -q --bare "$R"
  git -C "$P" remote add origin "$R"; git -C "$P" push -q origin main
  main_remote="$(git -C "$R" rev-parse main)"
  signed_bet "$P" b
  bash -c "cd '$P' && bridgie shape b && bridgie shape b --approve" >/dev/null 2>&1
  bash -c "cd '$P' && bridgie run b --pause-before-verify" >/dev/null 2>&1
  [ "$(git -C "$R" for-each-ref --format='%(refname)')" = "refs/heads/main" ]
  run bash -c "cd '$P' && bridgie run b --push"
  [ "$status" -eq 0 ]
  [ "$(git -C "$R" for-each-ref --format='%(refname)' | sort | tr '\n' ' ')" = "refs/heads/bridgie/b refs/heads/main " ]
  [ "$(git -C "$R" rev-parse bridgie/b)" = "$(git -C "$P" rev-parse bridgie/b)" ]
  [ "$(git -C "$R" rev-parse main)" = "$main_remote" ]
}

@test "run --push without a remote says so and carries on" {
  signed_bet "$P" b
  run bash -c "cd '$P' && bridgie run b --push"
  [ "$status" -eq 0 ]
  [[ "$output" == *"approve the design"* ]]
  [[ "$output" == *"not pushed"* ]]
}
