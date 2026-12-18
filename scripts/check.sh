#!/bin/bash
# ============================================================================
#  Checks the whole project in about half a minute. Run it after EVERY change:
#
#      ./scripts/check.sh
#
#  It needs no internet, starts no VMs and never touches your VMs or their data.
#  Only "ALL CHECKS PASSED" means the change is finished.
#  LOCKED FILE (see scripts/guard.mjs).
# ============================================================================
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node || ls /opt/homebrew/bin/node /usr/local/bin/node 2>/dev/null | head -1)"
if [ -z "$NODE" ]; then
  echo "[FAIL] Node.js isn't installed, so nothing could be checked."
  exit 1
fi
# During a commit, git points every git command at the commit being made. The tests use git
# and temporary folders of their own and must not touch that.
unset $(git rev-parse --local-env-vars 2>/dev/null)
# The tests must never see the real VMs, tokens or passwords.
unset VMM_DATA_DIR DATA_DIR RUNNER_TOKEN ADMIN_PASSWORD RUNNER_URL
failed=0
total=0

step() {  # step "NAME" COMMAND...
  local name="$1" output
  shift
  total=$((total + 1))
  if output="$("$@" 2>&1)"; then
    echo "[ok]   $name"
  else
    failed=$((failed + 1))
    echo "[FAIL] $name"
    echo "$output" | grep -vE '^\s*$|^# (tests|suites|cancelled|skipped|todo|duration_ms)|^ok |^TAP version' | tail -30 | cut -c1-220 | sed 's/^/       /'
  fi
}

code_rules() { "$NODE" "$ROOT/scripts/guard.mjs" files; }
tests_in() {  # tests_in FOLDER
  cd "$ROOT/$1" || return 1
  if [ ! -d node_modules ]; then
    echo "The packages for $1 aren't installed. Run: (cd $1 && npm ci)"
    return 1
  fi
  # a fresh scratch folder for every run: the tests never see the real VMs
  local scratch
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/vmm-check.XXXXXX")" || return 1
  VMM_DATA_DIR="$scratch/data" DATA_DIR="$scratch/web" "$NODE" --test test/*.test.js
  local status=$?
  rm -rf "$scratch"
  return $status
}

step "Code rules (nothing unfinished, no unsafe shortcuts, valid syntax)" code_rules
step "Runner tests (QEMU arguments, storage, encryption, migration, firmware)" tests_in runner
step "Web tests (API, logins, validation)" tests_in web

if [ "$(git -C "$ROOT" config core.hooksPath 2>/dev/null)" != "scripts/git-hooks" ]; then
  echo "[note] The commit check is off. Turn it on: git config core.hooksPath scripts/git-hooks"
fi
echo
if [ "$failed" -eq 0 ]; then
  echo "ALL CHECKS PASSED"
  exit 0
fi
echo "NOT FINISHED: $failed of $total checks failed. Fix the code, not the tests."
exit 1
