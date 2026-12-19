#!/bin/sh
# Once per Mac: makes the self-signed code signing certificate "IOTI Dev Signing" that scripts/macos-dev-linker.sh
# signs the debug builds of the app with, in a keychain of its own (not the login keychain, not in the keychain
# search list), so the keychain's "Always Allow" for the app holds across rebuilds. The certificate needs no
# trust setting. The keychain's password is written here: it guards nothing more than the file does, and the
# linker unlocks the keychain with it without asking anyone. Does nothing when the keychain is there already.
set -eu
[ "$(uname)" = Darwin ] || { echo "only macOS signs the debug builds" >&2; exit 1; }
kc=${IOTI_DEV_SIGNING_KEYCHAIN:-$HOME/Library/Keychains/ioti-dev-signing.keychain-db}
pw=ioti-dev-signing
if [ -f "$kc" ]; then
  echo "$kc is there already"
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/req.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
[dn]
CN = IOTI Dev Signing
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF
# The system's LibreSSL: its PKCS#12 is what `security import` reads.
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 36500 -config "$tmp/req.cnf" -extensions ext \
  -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null
/usr/bin/openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -out "$tmp/id.p12" -passout pass:$pw

# `create-keychain` may add the keychain to the search list: put the list back as it was (its lines are quoted).
list=$(/usr/bin/security list-keychains -d user)
/usr/bin/security create-keychain -p $pw "$kc"
[ "$(/usr/bin/security list-keychains -d user)" = "$list" ] || eval "/usr/bin/security list-keychains -d user -s $list"
/usr/bin/security set-keychain-settings "$kc"
/usr/bin/security unlock-keychain -p $pw "$kc"
/usr/bin/security import "$tmp/id.p12" -k "$kc" -P $pw -T /usr/bin/codesign >/dev/null
# codesign uses the key without a dialog.
/usr/bin/security set-key-partition-list -S apple-tool:,apple: -s -k $pw "$kc" >/dev/null
echo "made $kc: the next debug build of ioti is signed with \"IOTI Dev Signing\""
