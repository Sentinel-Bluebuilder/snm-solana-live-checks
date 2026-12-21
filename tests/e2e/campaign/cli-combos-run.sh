#!/usr/bin/env bash
# Campaign 5b part 2c: tests/e2e/cli-combos.mjs on a CI runner. deploy.start in its other forms (a password login, a
# login as JSON with a passphrase key, a port block in use) and changing commands sent twice at once.
# The runner is its own server: SSH to 127.0.0.1, users dial its public address. A password and a passphrase key are
# made for this job only and masked in the log.
#   bash tests/e2e/campaign/cli-combos-run.sh <keyfile> <public-ip>
set -euo pipefail
KEY=$1 PUBLIC=$2
USER_NAME=$(whoami)
PW=$(openssl rand -hex 16)
PHRASE=$(openssl rand -hex 16)
echo "::add-mask::$PW"
echo "::add-mask::$PHRASE"

# Password login for this user (sshd on the runner allows keys only by default).
echo "$USER_NAME:$PW" | sudo chpasswd
echo 'PasswordAuthentication yes' | sudo tee /etc/ssh/sshd_config.d/00-snm-combos.conf >/dev/null
sudo systemctl restart ssh 2>/dev/null || sudo systemctl restart sshd

# A key protected by a passphrase, in the PEM form the app reads.
PKEY="$RUNNER_TEMP/id_combos"
ssh-keygen -q -t ed25519 -N "$PHRASE" -C snm-combos -f "$PKEY"
cat "$PKEY.pub" >> ~/.ssh/authorized_keys

LOGINS="$RUNNER_TEMP/combos-logins.json"
node -e '
const [host, port, user, password, keyFile, passphrase, publicHost, out] = process.argv.slice(1);
require("fs").writeFileSync(out, JSON.stringify({ host, port: Number(port), user, password, keyFile, passphrase, publicHost, skipPortCheck: true }), { mode: 0o600 });
' 127.0.0.1 22 "$USER_NAME" "$PW" "$PKEY" "$PHRASE" "$PUBLIC" "$LOGINS"

# The lane wallet, as cli-e2e imports it.
node --input-type=module -e "
import { connectCli } from './scripts/e2e/nm032/nm032-cli.mjs';
const cli = await connectCli();
const w = await cli.call('wallet.importKey --file ' + process.argv[1], 60_000);
console.log('wallet', w?.wallet?.address ?? w?.address ?? '(imported)');
cli.close();
" "$KEY"

node tests/e2e/cli-combos.mjs --logins "$LOGINS"
