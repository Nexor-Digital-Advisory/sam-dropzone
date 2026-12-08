#!/usr/bin/env node
/**
 * FB-I1-R01 — ensamblado del paquete de entrega.
 *
 * Nota sobre la suite de rotación: `tests/portal-api/rotate-*.test.mjs`
 * contienen secretos **de fixture** (`first-secret-1234567890`) dentro de
 * ficheros `.env` sintéticos. Son datos de prueba, no credenciales, y por eso
 * la regla de `PORTAL_API_SESSION_SECRET` se tolera únicamente bajo `tests/`.
 * Cualquier otro patrón (PAT, clave privada, token) falla en todas partes,
 * incluidos los tests.
 *
 * Construye un repositorio de preservación tomando como base el head publicado
 * `d56383e` (restaurado desde el bundle de FB-BE-I1) y añadiendo, como commits
 * nuevos, todo lo que existe solo en el árbol de trabajo: corpus de campaña,
 * handoffs, evidencias y el banco I1-R06.
 *
 * Saneado por lista blanca: solo entran `docs/` y `artifacts/`. `.env`,
 * `.rot-*`, `logs/`, `.freebuff/`, `proteo-freebuff-vps/` y los parches P6
 * quedan fuera por diseño. Antes de commitear, el ensamblador falla si algún
 * archivo contiene el PAT vigente o el patrón de un token.
 *
 *   node artifacts/fb-i1-r01/assemble.mjs
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const WORK = '/tmp/fb-i1-r01-build';
const INNER = resolve(ROOT, 'artifacts/fb-be-i1/fb-be-i1-restore.bundle');
const OUT = resolve(HERE, 'fb-i1-r01.bundle');
const BRANCH = 'freebuff/fb-be-i1-supervision-overview';
const PRESERVE = 'freebuff/fb-i1-r01-preservation';
const BOUNDARY = '4801a15b86d3dbd416cbaa356224bab9a6865be2';
const BASE_HEAD = 'd56383e104260241561ae37f5ed7f28296f515cd';
const DATE = '2026-12-08T19:30:00Z';

/** Fechas fijas: el contenido idéntico debe producir los mismos SHA en cada
 *  ensamblado, o el hash del bundle deja de ser una referencia estable. */
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_DATE: DATE,
  GIT_COMMITTER_DATE: DATE,
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();

/* ---------------------------------------------------------------- 1. base */
if (!existsSync(INNER)) {
  console.error(`falta el bundle base: ${INNER}`);
  process.exit(1);
}
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
git(WORK, 'init', '-q');
git(WORK, 'config', 'user.name', 'freebuff-vps');
git(WORK, 'config', 'user.email', 'freebuff-vps@users.noreply.github.com');
writeFileSync(join(WORK, '.git/shallow'), `${BOUNDARY}\n`);
git(WORK, 'fetch', '-q', '--no-tags', INNER, `refs/heads/main:refs/heads/main`, `refs/heads/restored:refs/heads/${BRANCH}`);
git(WORK, 'checkout', '-q', BRANCH);
const baseHead = git(WORK, 'rev-parse', 'HEAD');
if (baseHead !== BASE_HEAD) {
  console.error(`head base inesperado: ${baseHead}`);
  process.exit(1);
}

/* ------------------------------------------------------- 2. lista blanca */
const SKIP_DIR = new Set(['node_modules', '.git']);
// Se generan después del bundle y lo describen: no pueden ir dentro de él.
const SKIP_FILE = new Set([
  'fb-i1-r01.bundle',
  'fb-i1-r01.bundle.sha256',
  'DELIVERY.json',
  'SHA256SUMS',
  'INVENTORY.json',
  'INVENTORY.md',
]);

function copyTree(from, to) {
  const copied = [];
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (SKIP_DIR.has(entry.name)) continue;
    if (entry.isFile() && SKIP_FILE.has(entry.name)) continue;
    if (entry.isFile() && (entry.name === '.env' || /^\.env\.(?!example$)/.test(entry.name))) {
      console.log(`  omitido por secreto: ${entry.name}`);
      continue;
    }
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copied.push(...copyTree(src, dst));
    } else if (entry.isFile()) {
      cpSync(src, dst);
      copied.push(dst);
    }
  }
  return copied;
}

console.log('copiando docs/, artifacts/ y el incremento de Backend');
rmSync(join(WORK, 'docs'), { recursive: true, force: true });
const files = [
  ...copyTree(join(ROOT, 'docs'), join(WORK, 'docs')),
  ...copyTree(resolve(ROOT, 'artifacts'), join(WORK, 'artifacts')),
  // El incremento de FB VPS vive en SAM/ dentro de la VPS y en apps/ dentro del
  // repositorio: se copia sobre el árbol publicado, archivo por archivo.
  ...copyTree(join(ROOT, 'SAM/apps/sam-oms-portal-api'), join(WORK, 'apps/sam-oms-portal-api')),
  ...copyTree(join(ROOT, 'SAM/tests/portal-api'), join(WORK, 'tests/portal-api')),
];

/* -------------------------------------------------------- 3. saneado */
const pat = process.env.GITHUB_PAT_FREEBUFF_VPS ?? '';
const PATTERNS = [
  [/github_pat_[A-Za-z0-9_]{20,}/, 'github_pat'],
  [/ghp_[A-Za-z0-9]{36}/, 'ghp'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  // Solo un valor literal de longitud plausible: los nombres de variable
  // citados en la documentación (`BWS_ACCESS_TOKEN=…`) son legítimos.
  [/BWS_ACCESS_TOKEN\s*=\s*["']?[A-Za-z0-9._-]{20,}/, 'BWS_ACCESS_TOKEN value'],
  [/PORTAL_API_SESSION_SECRET\s*=\s*["']?[A-Za-z0-9._-]{16,}/, 'session secret value', { allowInTests: true }],
  [/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/, 'jwt'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, 'slack token'],
  [/\bsecret_[A-Za-z0-9]{20,}\b/, 'notion token'],
];
const violations = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const relativePath = relative(WORK, file).split(sep).join('/');
  if (pat.length >= 20 && text.includes(pat)) violations.push([file, 'valor del PAT vigente']);
  for (const [re, label, rule = {}] of PATTERNS) {
    if (rule.allowInTests && relativePath.split('/')[0] === 'tests') continue;
    if (re.test(text)) violations.push([file, label]);
  }
}
if (violations.length > 0) {
  for (const [file, label] of violations) console.error(`FALLA saneado: ${relative(WORK, file)} → ${label}`);
  process.exit(1);
}
console.log(`saneado: ${files.length} archivos, 0 coincidencias`);

/* ------------------------------------------------- 4. manifiesto + commits */
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '.git') return [];
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

git(WORK, 'add', '--', 'apps/sam-oms-portal-api', 'tests/portal-api');
git(WORK, 'commit', '-q', '-m', [
  'feat(portal-api): revalidate revocation and stop trusting request-scoped identity',
  '',
  'Adds a jti to issued sessions and a persisted revocation registry consulted on',
  'every request, so one session (or one principal) can be revoked without',
  'rotating the signing key. Rejects actor, role and workspace query parameters',
  'with forbidden_actor_field instead of ignoring them, and answers 503',
  'unavailable for a declared resource this build does not serve. The portal.v1',
  'contract and its pin are untouched.',
].join('\n'));

git(WORK, 'add', '--', 'docs');
git(WORK, 'commit', '-q', '-m', [
  'docs(fb-i1-r01): preserve campaign corpus and handoff evidence',
  '',
  'Everything under docs/ that postdates d56383e lived only in the working',
  'tree: the FB-BE-CAM01 campaign corpus (phases 2-5), the reconciliation',
  'report and the credential incident record. Committing it makes the',
  'evidence restorable instead of depending on a single VPS disk.',
].join('\n'));

const tree = walk(WORK);
const ownManifest = join(WORK, 'artifacts/fb-i1-r01/MANIFEST.sha256');
const manifest = tree
  // Solo se excluye el propio manifiesto; el de la evidencia anterior
  // (`artifacts/fb-be-i1/MANIFEST.sha256`) sí debe quedar sellado aquí.
  .filter((f) => f !== ownManifest)
  .map((f) => `${sha256(f)}  ${relative(WORK, f).split(sep).join('/')}`)
  .sort((a, b) => a.slice(66).localeCompare(b.slice(66)));
writeFileSync(join(WORK, 'artifacts/fb-i1-r01/MANIFEST.sha256'), `${manifest.join('\n')}\n`);

git(WORK, 'add', '--', 'artifacts');
git(WORK, 'commit', '-q', '-m', [
  'chore(fb-i1-r01): seal sanitized delivery evidence and the I1-R06 harness',
  '',
  'Adds the FB-BE-I1 bundles, the PR #7 snapshots, the HU/AC/PT matrix and an',
  'isolated Backend-DATA harness that mounts the published gateway unchanged.',
  'No contract, pin or module was modified.',
].join('\n'));

const head = git(WORK, 'rev-parse', 'HEAD');
git(WORK, 'tag', '-a', 'fb-i1-r01', '-m', 'FB-I1-R01 sanitized delivery', head);
git(WORK, 'branch', '-f', PRESERVE, head);

/* ------------------------------------------------------------ 5. bundle */
git(WORK, 'bundle', 'create', '-q', OUT, 'main', `refs/heads/${BRANCH}`, `refs/heads/${PRESERVE}`, 'refs/tags/fb-i1-r01');
const bytes = statSync(OUT).size;
const digest = sha256(OUT);
writeFileSync(`${OUT}.sha256`, `${digest}  fb-i1-r01.bundle\n`);

const count = Number(git(WORK, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(Boolean).length);
writeFileSync(
  resolve(HERE, 'DELIVERY.json'),
  `${JSON.stringify(
    {
      assignment: 'FB-I1-R01',
      repository: 'Nexor-Digital-Advisory/sam-dropzone',
      remote_visibility: 'private-by-policy; not published (no Dropzone)',
      branch: PRESERVE,
      source_branch: BRANCH,
      base_sha: BOUNDARY,
      base_branch: 'main',
      published_head_sha: baseHead,
      head_sha: head,
      tag: 'fb-i1-r01',
      files: count,
      bundle: 'artifacts/fb-i1-r01/fb-i1-r01.bundle',
      bundle_bytes: bytes,
      bundle_sha256: digest,
      excludes_shallow_boundary: BOUNDARY,
      generated_at: new Date().toISOString(),
      assembled_from: 'artifacts/fb-be-i1/fb-be-i1-restore.bundle + docs/ + artifacts/',
    },
    null,
    2,
  )}\n`,
);
console.log('');
console.log(`base   ${baseHead}`);
console.log(`head   ${head}`);
console.log(`files  ${count}`);
console.log(`bundle ${bytes} bytes`);
console.log(`sha256 ${digest}`);
