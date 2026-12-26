#!/bin/sh
# Every commit of a pull request carries a Signed-off-by line (CONTRIBUTING.md, Developer
# Certificate of Origin). Merge commits are skipped. The line may name someone other than the
# author: the person who submits the change signs it.
#   scripts/check-signoff.sh <base> [head]   exit 1 lists the commits without it; exit 2 is a git or usage error
set -u
[ $# -ge 1 ] || { echo "usage: $0 <base> [head]" >&2; exit 2; }
base=$1
head=${2:-HEAD}

commits=$(git rev-list --no-merges --reverse "$base..$head" --) || exit 2
missing=0
total=0
for c in $commits; do
  total=$((total + 1))
  trailers=$(git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "$c") || exit 2
  if ! printf '%s\n' "$trailers" | grep -Eq '^[^<>]*[^<> ][^<>]* <[^<>@ ]+@[^<>@ ]+>$'; then
    missing=$((missing + 1))
    git log -1 --format='no Signed-off-by: %h %s' "$c"
  fi
done

if [ "$missing" -gt 0 ]; then
  echo "$missing of $total commits have no Signed-off-by line. To certify them (https://developercertificate.org/): git rebase --signoff $base"
  exit 1
fi
echo "ok: $total commits signed off"
