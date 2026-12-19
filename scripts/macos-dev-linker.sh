#!/bin/sh
# The linker of every macOS build (.cargo/config.toml): `cc`, then, for the app of a debug build
# (`<target>/debug/build/my-harness/<hash>/out/ioti`, or `<target>/debug/deps/ioti-<hash>` in cargo's older
# layout, which cargo then puts at `<target>/debug/ioti`), a signature with the certificate
# of scripts/dev-signing-setup.sh instead of the linker's ad-hoc one. The keychain lets an app it was told to
# "Always Allow" in again only while the app's designated requirement stays the same: ad-hoc, that is the hash
# of the code and changes with each build; signed with the same certificate, it does not. Without the
# certificate the app stays ad-hoc signed and this says so once. Release builds are left as the linker signs
# them.
cc "$@" || exit

# The output: `-o <path>`, on the command line or in the response file (`@<file>`) rustc may pass instead.
out=
prev=
for a; do
  [ "$prev" = -o ] && out=$a
  case $a in @*) [ -z "$out" ] && out=$(sed -n '/^-o$/{n;p;q;}' "${a#@}") ;; esac
  prev=$a
done
case $out in */debug/build/my-harness/*/out/ioti | */debug/deps/ioti-*) ;; *) exit 0 ;; esac

kc=${IOTI_DEV_SIGNING_KEYCHAIN:-$HOME/Library/Keychains/ioti-dev-signing.keychain-db}
if [ ! -f "$kc" ]; then
  echo "ioti stays ad-hoc signed (no $kc): macOS asks for the keychain again after each build; run scripts/dev-signing-setup.sh once" >&2
  exit 0
fi
# The keychain's password is no secret (dev-signing-setup.sh): unlocking it never asks anyone.
if ! err=$(/usr/bin/security unlock-keychain -p ioti-dev-signing "$kc" 2>&1 &&
  /usr/bin/codesign -f -s "IOTI Dev Signing" --keychain "$kc" -i net.udama.ioti.dev "$out" 2>&1); then
  echo "ioti stays ad-hoc signed: $err" | tr '\n' ' ' >&2
fi
exit 0
