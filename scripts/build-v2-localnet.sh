#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
checkout="$root/.localnet/relicpay-v2"
source_repo=${RELICPAY_V2_REPO:-https://github.com/walthova/relicpay-v2.git}
commit=e606979d9abfa2bb9287cc56af8d374b9e45cb1d

mkdir -p "$root/.localnet"
if [[ ! -e "$checkout" ]]; then
  git clone --no-checkout "$source_repo" "$checkout"
  git -C "$checkout" checkout --detach "$commit"
fi
if [[ "$(git -C "$checkout" rev-parse HEAD)" != "$commit" ]] ||
   [[ -n "$(git -C "$checkout" status --porcelain --untracked-files=no)" ]]; then
  printf 'Expected a clean checkout of %s in %s\n' "$commit" "$checkout" >&2
  exit 1
fi

cd "$checkout"
anchor build -p relicpay --provider.cluster localnet --provider.wallet "$root/.localnet/build-wallet.json"
git diff --exit-code -- Cargo.lock
cmp target/idl/relicpay.json "$root/client/v2/relicpay_v2.idl.json"
printf 'v2 program for solana-test-validator: %s\n' "$checkout/target/deploy/relicpay.so"
