#!/usr/bin/env bats
load helpers

# A fixture dir where the second shaper run adds R3, and the second decomposer run plans only R3.
fixtures_with_r3() {
  local d; d="$(mktemp -d)"
  cp "$BRIDGIE_HOME"/adapters/fake/fixtures/*.json "$d/"
  node -e '
    const fs = require("fs"), d = process.argv[1];
    const s = JSON.parse(fs.readFileSync(d + "/shaper.json", "utf8"));
    s.files["requirements.md"] += "\n## R3 · event · risk: none\nWHEN a collection is cancelled THE SYSTEM SHALL release its hold.\n";
    fs.writeFileSync(d + "/shaper.2.json", JSON.stringify(s));
    const plan = (tasks) => ({ seat: "decomposer", summary_md: "extension", artifact_md: "```json\n" + JSON.stringify({ tasks }) + "\n```" });
    fs.writeFileSync(d + "/decomposer.2.json", JSON.stringify(plan([{ id: "T3", title: "Cancel releases the hold", requirements: ["R3"], depends_on: ["T1"], size: "medium" }])));
  ' "$d"
  echo "$d"
}

setup() {
  export BRIDGIE_ADAPTER=fake
  P="$(make_project --git)"
  export BRIDGIE_FAKE_DIR; BRIDGIE_FAKE_DIR="$(fixtures_with_r3)"
  planned_bet "$P" b
  # T1 has passed: an extension must keep it as it is.
  node -e 'const f=process.argv[1],j=require(f); j.tasks[0].status="passed"; j.tasks[0].attempts=1; require("fs").writeFileSync(f,JSON.stringify(j,null,2))' "$P/.bridgie/specs/b/tasks.json"
  (cd "$P" && git add -A .bridgie && git commit -qm "T1 passed" ) >/dev/null 2>&1 || true
}

amend_with_r3() {
  (cd "$P" && bridgie shape b --amend 'add cancellation' && bridgie shape b) >/dev/null 2>&1
  run bash -c "cd '$P' && bridgie shape b --approve"
}

@test "approving a revision with a new requirement says how to plan it" {
  amend_with_r3
  [ "$status" -eq 0 ]
  [[ "$output" == *"R3"* ]]
  [[ "$output" == *"plan b --extend"* ]]
}

@test "plan --extend keeps every task and its progress and adds tasks only for uncovered requirements" {
  amend_with_r3
  run bash -c "cd '$P' && bridgie plan b --extend"
  [ "$status" -eq 0 ]
  [[ "$output" == *"added T3"* ]]
  [ "$(task_field "$P" b T1 status)" = '"passed"' ]
  [ "$(task_field "$P" b T1 attempts)" = '1' ]
  [ "$(task_field "$P" b T2 status)" = '"todo"' ]
  [ "$(task_field "$P" b T3 requirements)" = '["R3"]' ]
  [ "$(task_field "$P" b T3 depends_on)" = '["T1"]' ]
  [ "$(task_field "$P" b T3 status)" = '"todo"' ]
  run node "$BRIDGIE_HOME/runner/state.mjs" validate tasks "$P/.bridgie/specs/b/tasks.json"
  [ "$status" -eq 0 ]
  prompt="$(ls -d "$P"/.bridgie/runs/b/decomposer-02)/prompt.md"
  grep -q 'R3' "$prompt"
  grep -q '"T1"' "$prompt"
  grep -q 'only' "$prompt"
}

@test "plan --extend with every requirement covered runs no planner" {
  run bash -c "cd '$P' && bridgie plan b --extend"
  [ "$status" -eq 0 ]
  [[ "$output" == *"every requirement already has a task"* ]]
  [ ! -d "$P/.bridgie/runs/b/decomposer-02" ]
}

@test "plan --extend refuses an extension that reuses a task id or leaves a requirement uncovered" {
  node -e '
    const fs = require("fs"), d = process.argv[1];
    const plan = (tasks) => ({ seat: "decomposer", summary_md: "bad", artifact_md: "```json\n" + JSON.stringify({ tasks }) + "\n```" });
    fs.writeFileSync(d + "/decomposer.2.json", JSON.stringify(plan([{ id: "T2", title: "Reuses an id", requirements: ["R3"], depends_on: [] }])));
    fs.writeFileSync(d + "/decomposer.3.json", JSON.stringify(plan([{ id: "T3", title: "Covers nothing new", requirements: ["R1"], depends_on: [] }])));
  ' "$BRIDGIE_FAKE_DIR"
  amend_with_r3
  before="$(cat "$P/.bridgie/specs/b/tasks.json")"
  run bash -c "cd '$P' && bridgie plan b --extend"
  [ "$status" -ne 0 ]
  [[ "$output" == *"T2"* ]]
  run bash -c "cd '$P' && bridgie plan b --extend"
  [ "$status" -ne 0 ]
  [[ "$output" == *"R3"* ]]
  [ "$(cat "$P/.bridgie/specs/b/tasks.json")" = "$before" ]
}

@test "run extends the plan by itself after an amended design adds requirements" {
  amend_with_r3
  run bash -c "cd '$P' && bridgie run b"
  [[ "$output" == *"bridgie plan b --extend"* ]]
  [ "$(task_field "$P" b T3 requirements)" = '["R3"]' ]
  [ "$(task_field "$P" b T1 status)" = '"passed"' ]
}
