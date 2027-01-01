#!/usr/bin/env bash
# RelicPay Agents demo. Devnet only; --preflight checks accounts without signing.
# Add --claude to have Claude parse each agent request (needs ANTHROPIC_API_KEY).
set -euo pipefail
cd "$(dirname "$0")"
npm run --silent demo -- "$@"
