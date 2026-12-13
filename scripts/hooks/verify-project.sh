#!/usr/bin/env bash
# Shared verification for all TypeScript projects in this repo (see the root
# AGENTS.md "Development standards" section). Runs the mandatory checklist
# inside one project: typecheck, lint, format:check, test. A formatting
# failure is auto-fixed with a repo-wide oxfmt run and the checklist then
# re-runs, so formatting never needs a manual step. Typecheck, lint, and test
# failures are not auto-fixed; they still fail loudly for the agent to repair.
#
# Usage: verify-project.sh <project-dir-relative-to-repo-root>
#   e.g. verify-project.sh pi-extension-development
#        verify-project.sh pi-durable/researcher
set -euo pipefail

project="$1"
cd "$(dirname "$0")/../../$project"

if ! npm run format:check; then
  npm run format
  echo "format:check failed - files auto-formatted, re-verifying"
fi

npm run typecheck
npm run lint
npm run format:check
npm test
