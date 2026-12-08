#!/usr/bin/env bash
# Restaura el paquete de FB-BE-I1 desde fb-be-i1-restore.bundle.
#
#   ./restore.sh /tmp/sam-restored
#
# Por qué no basta `git clone <bundle>`: el repositorio de origen es un clon
# *shallow* (frontera 4801a15). El bundle contiene los objetos de main y de la
# rama de trabajo, pero no los padres anteriores a 4801a15; un clone intenta
# recorrerlos y aborta con "did not send all necessary objects". Escribir la
# frontera en .git/shallow antes del fetch hace que git trate 4801a15 como raíz
# y la restauración funciona.
set -euo pipefail

DEST="${1:-./sam-restored}"
BUNDLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/fb-be-i1-restore.bundle"
BOUNDARY=4801a15b86d3dbd416cbaa356224bab9a6865be2
TIP=d56383e104260241561ae37f5ed7f28296f515cd
BRANCH=freebuff/fb-be-i1-supervision-overview

[ -f "$BUNDLE" ] || { echo "falta $BUNDLE" >&2; exit 1; }
[ -e "$DEST" ] && { echo "$DEST ya existe" >&2; exit 1; }

git init -q "$DEST"
printf '%s\n' "$BOUNDARY" > "$DEST/.git/shallow"
git -C "$DEST" fetch -q --no-tags "$BUNDLE" \
  "refs/heads/main:refs/heads/main" \
  "refs/heads/restored:refs/heads/$BRANCH"
git -C "$DEST" checkout -q "$BRANCH"

head_sha="$(git -C "$DEST" rev-parse HEAD)"
files="$(git -C "$DEST" ls-tree -r --name-only HEAD | wc -l | tr -d ' ')"
echo "HEAD   $head_sha"
echo "files  $files"

[ "$head_sha" = "$TIP" ] || { echo "SHA inesperado" >&2; exit 1; }
[ "$files" = "61" ] || { echo "árbol incompleto: se esperaban 61 archivos" >&2; exit 1; }
echo "restauración verificada"
