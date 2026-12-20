#!/usr/bin/env bash
# Runs ON the production server (called by .github/workflows/wallet-config.yml over SSH).
#   usage: cat key.pem cert.pem wwdr.pem | remote-wallet.sh <deploy_path> <pass_type_id>
# Installs the Apple Wallet Pass Type ID key and certificate and Apple's WWDR intermediate (read
# from stdin, in that order) under secrets/, readable only by the app's user (uid 1000), writes
# the Wallet values into .env and recreates the app container.
set -euo pipefail

DEPLOY_PATH="$1"
PASS_TYPE_ID="$2"

fail() { echo "::error::$1"; exit 1; }
[[ "$PASS_TYPE_ID" =~ ^pass\.[A-Za-z0-9.-]{3,120}$ ]] || fail "pass type id must look like pass.cc.aurexis.pager"

cd "$DEPLOY_PATH"
[ -f .env ] || fail "$DEPLOY_PATH/.env is missing"
mkdir -p secrets

bundle="$(cat)"
[[ "$bundle" == *"PRIVATE KEY"* ]] || fail "the Wallet key is missing"
[ "$(grep -c 'BEGIN CERTIFICATE' <<<"$bundle")" = 2 ] || fail "expected the pass certificate and the WWDR certificate"

image="$(grep -E '^APP_IMAGE=' .env | tail -n1 | cut -d= -f2-)"
[ -n "$image" ] || fail "APP_IMAGE is not set in .env"

# Split into the three files inside a throwaway container of the app image (root there, no sudo
# here): nothing lands on the host readable by anyone but uid 1000.
printf '%s\n' "$bundle" | docker run --rm -i -u 0 -v "$DEPLOY_PATH/secrets:/s" --entrypoint sh "$image" -c '
  umask 077
  awk "/BEGIN/{n++} {print > (\"/s/.wallet-part-\" n)}"
  mv -f /s/.wallet-part-1 /s/wallet-key.pem
  mv -f /s/.wallet-part-2 /s/wallet-cert.pem
  mv -f /s/.wallet-part-3 /s/wallet-wwdr.pem
  chown 1000:1000 /s/wallet-key.pem /s/wallet-cert.pem /s/wallet-wwdr.pem
  chmod 400 /s/wallet-key.pem /s/wallet-cert.pem /s/wallet-wwdr.pem'
echo "Wallet key and certificates installed (secrets/wallet-*.pem, uid 1000, 0400)"

[ -z "$(tail -c1 .env)" ] || echo >> .env
set_kv() {
  if grep -qE "^$1=" .env; then
    sed -i "s|^$1=.*|$1=$2|" .env
  else
    printf '%s=%s\n' "$1" "$2" >> .env
  fi
}
set_kv WALLET_PASS_TYPE_ID "$PASS_TYPE_ID"
set_kv WALLET_KEY_PATH /secrets/wallet-key.pem
set_kv WALLET_CERT_PATH /secrets/wallet-cert.pem
set_kv WALLET_WWDR_PATH /secrets/wallet-wwdr.pem
echo "Wallet settings written to .env"

docker compose up -d --no-deps --force-recreate app

for _ in $(seq 1 20); do
  if docker compose exec -T app node -e \
    "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
    >/dev/null 2>&1; then
    echo "Healthy."
    if docker compose logs --since 2m app 2>&1 | grep -q 'Wallet certificate could not be loaded'; then
      fail "the app could not read the Wallet certificate"
    fi
    exit 0
  fi
  sleep 3
done
docker compose logs --tail=60 app || true
fail "app is not healthy after the Wallet settings change"
