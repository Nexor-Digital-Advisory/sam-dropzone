#!/usr/bin/env node
/**
 * FB-I1-R01 — inventario de entrega.
 *
 * Lee el árbol *restaurado* (no el de trabajo) para que el inventario describa
 * exactamente lo que hay dentro del bundle, no lo que había alrededor.
 *
 *   ./artifacts/fb-i1-r01/restore.sh /tmp/fb-i1-r01-restored
 *   node artifacts/fb-i1-r01/inventory.mjs /tmp/fb-i1-r01-restored
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TREE = resolve(process.argv[2] ?? '/tmp/fb-i1-r01-restored');
if (!existsSync(join(TREE, 'artifacts/fb-i1-r01/MANIFEST.sha256'))) {
  console.error(`no parece un árbol restaurado de FB-I1-R01: ${TREE}`);
  process.exit(1);
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git') return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });

const files = walk(TREE)
  .map((path) => ({ path: relative(TREE, path).split(sep).join('/'), bytes: statSync(path).size, sha256: sha256(path) }))
  .sort((a, b) => a.path.localeCompare(b.path));

const byTop = {};
for (const file of files) {
  const top = file.path.split('/')[0];
  // Un archivo de raíz tiene por «directorio» su propio nombre: se marca para
  // no pintarlo con barra final en la tabla.
  byTop[top] ??= { files: 0, bytes: 0, directory: file.path !== top };
  byTop[top].files += 1;
  byTop[top].bytes += file.bytes;
}

const head = execFileSync('git', ['-C', TREE, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const base = execFileSync('git', ['-C', TREE, 'rev-list', '--max-parents=0', '--all'], { encoding: 'utf8' })
  .trim()
  .split('\n')[0];
const commits = execFileSync('git', ['-C', TREE, 'log', '--format=%H%x09%an%x09%aI%x09%s', '--all'], { encoding: 'utf8' })
  .trim()
  .split('\n')
  .map((line) => {
    const [sha, author, date, message] = line.split('\t');
    return { sha, author, date, message };
  });

/* Del paquete de entrega (fuera del bundle): bundle, scripts y este inventario. */
const DELIVERY_FILES = walk(HERE).filter(
  (p) => !p.endsWith('/INVENTORY.json') && !p.endsWith('/INVENTORY.md') && !p.endsWith('/SHA256SUMS'),
);
const delivery = DELIVERY_FILES.map((path) => ({
  path: relative(resolve(HERE, '../..'), path).split(sep).join('/'),
  bytes: statSync(path).size,
  sha256: sha256(path),
})).sort((a, b) => a.path.localeCompare(b.path));

const inventory = {
  assignment: 'FB-I1-R01',
  generated_at: new Date().toISOString(),
  restored_from: 'artifacts/fb-i1-r01/fb-i1-r01.bundle',
  head_sha: head,
  root_commit: base,
  file_count: files.length,
  total_bytes: files.reduce((n, f) => n + f.bytes, 0),
  by_top_level: byTop,
  commits,
  files,
  delivery_files: delivery,
};

writeFileSync(resolve(HERE, 'INVENTORY.json'), `${JSON.stringify(inventory, null, 2)}\n`);
writeFileSync(
  resolve(HERE, 'SHA256SUMS'),
  `${delivery.map((d) => `${d.sha256}  ${d.path}`).join('\n')}\n`,
);

const md = [
  '# Inventario de entrega — FB-I1-R01',
  '',
  `Generado: \`${inventory.generated_at}\` desde el árbol restaurado.`,
  '',
  `- HEAD: \`${head}\``,
  `- Raíz de la historia en el bundle: \`${base}\` (frontera superficial \`4801a15\`)`,
  `- Archivos: **${files.length}** · ${inventory.total_bytes} bytes`,
  '',
  '## Por directorio',
  '',
  '| Directorio | Archivos | Bytes |',
  '|---|---|---|',
  ...Object.entries(byTop).map(([k, v]) => `| \`${v.directory ? `${k}/` : k}\` | ${v.files} | ${v.bytes} |`),
  '',
  '## Commits preservados',
  '',
  '| SHA | Autor | Fecha | Mensaje |',
  '|---|---|---|---|',
  ...commits.map((c) => `| \`${c.sha.slice(0, 12)}\` | ${c.author} | ${c.date} | ${c.message} |`),
  '',
  '## Archivos del bundle',
  '',
  '| Ruta | Bytes | SHA-256 |',
  '|---|---|---|',
  ...files.map((f) => `| \`${f.path}\` | ${f.bytes} | \`${f.sha256.slice(0, 16)}…\` |`),
  '',
  '## Archivos del paquete (fuera del bundle)',
  '',
  '| Ruta | Bytes | SHA-256 |',
  '|---|---|---|',
  ...delivery.map((f) => `| \`${f.path}\` | ${f.bytes} | \`${f.sha256.slice(0, 16)}…\` |`),
  '',
  '> Los hashes completos están en `INVENTORY.json` y en `SHA256SUMS`.',
  '',
];
writeFileSync(resolve(HERE, 'INVENTORY.md'), md.join('\n'));

console.log(`archivos ${files.length} · commits ${commits.length} · head ${head}`);
console.log(`paquete: ${delivery.length} archivos sellados en SHA256SUMS`);
