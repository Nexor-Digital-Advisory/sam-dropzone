#!/usr/bin/env bash
# Restaura el paquete de FB-I1-R01 desde fb-i1-r01.bundle y lo verifica.
#
#   ./artifacts/fb-i1-r01/restore.sh /tmp/fb-i1-r01-restored
#
# El repositorio de origen es superficial: la frontera `4801a15` no está en el
# bundle, así que hay que escribirla en .git/shallow antes del fetch o git
# intentará recorrer padres ausentes y abortará con
# "did not send all necessary objects". Mismo mecanismo que
# artifacts/fb-be-i1/restore.sh, aplicado al paquete nuevo.
set -euo pipefail

DEST="${1:-./fb-i1-r01-restored}"
BUNDLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/fb-i1-r01.bundle"
BOUNDARY=4801a15b86d3dbd416cbaa356224bab9a6865be2
BASE=d56383e104260241561ae37f5ed7f28296f515cd
BRANCH=freebuff/fb-be-i1-supervision-overview
PRESERVE=freebuff/fb-i1-r01-preservation

[ -f "$BUNDLE" ] || { echo "falta $BUNDLE" >&2; exit 1; }
[ -e "$DEST" ] && { echo "$DEST ya existe" >&2; exit 1; }

git init -q "$DEST"
printf '%s\n' "$BOUNDARY" > "$DEST/.git/shallow"
git -C "$DEST" fetch -q --no-tags "$BUNDLE" \
  "refs/heads/main:refs/heads/main" \
  "refs/heads/$BRANCH:refs/heads/$BRANCH" \
  "refs/heads/$PRESERVE:refs/heads/$PRESERVE" \
  "refs/tags/fb-i1-r01:refs/tags/fb-i1-r01"
git -C "$DEST" checkout -q "$PRESERVE"

head_sha="$(git -C "$DEST" rev-parse HEAD)"
tag_sha="$(git -C "$DEST" rev-parse fb-i1-r01^{commit} 2>/dev/null || true)"
files="$(git -C "$DEST" ls-tree -r --name-only HEAD | wc -l | tr -d ' ')"
base_ok="$(git -C "$DEST" cat-file -t "$BASE" 2>/dev/null || echo missing)"

echo "base   $BASE ($base_ok)"
echo "head   $head_sha"
echo "tag    ${tag_sha:-missing}"
echo "files  $files"

[ "$base_ok" = "commit" ] || { echo "el head publicado no está en el bundle" >&2; exit 1; }
[ "$head_sha" = "$tag_sha" ] || { echo "el tag no apunta al head de preservación" >&2; exit 1; }
[ "$files" -ge 111 ] || { echo "árbol incompleto: se esperaban al menos 111 archivos" >&2; exit 1; }

if command -v sha256sum >/dev/null 2>&1; then
  ( cd "$DEST" && sha256sum -c artifacts/fb-i1-r01/MANIFEST.sha256 --quiet )
  echo "manifiesto verificado"
else
  echo "sha256sum ausente: manifiesto NO verificado" >&2
fi

echo "restauración verificada"
