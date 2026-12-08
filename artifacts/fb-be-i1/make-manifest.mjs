// Regenera MANIFEST.sha256 en formato estándar de sha256sum, de modo que
// `sha256sum -c MANIFEST.sha256` funcione sin herramientas propias.
//
//   node artifacts/fb-be-i1/make-manifest.mjs
//
// El manifiesto se excluye a sí mismo. `.env` queda fuera por principio: el
// paquete no debe sellar secretos ni siquiera vacíos.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = 'artifacts/fb-be-i1/MANIFEST.sha256';
const SELF = OUT;

/** Alcance explícito: entregable, evidencia y documentación de la asignación. */
const INCLUDE = [
  'artifacts/fb-be-i1',
  'SAM/apps/sam-oms-portal-api',
  'SAM/apps/sam-oms-portal-adapter',
  'SAM/tests',
  'docs',
  'scripts',
];
const ROOT_FILES = ['package.json', '.mcp.json', '.gitignore', '.env.example', 'gen-patch.mjs'];
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__']);

function walk(rel, out = []) {
  const abs = path.join(ROOT, rel);
  let st;
  try {
    st = statSync(abs);
  } catch {
    return out;
  }
  if (st.isDirectory()) {
    for (const entry of readdirSync(abs).sort()) {
      if (SKIP_DIRS.has(entry)) continue;
      walk(path.join(rel, entry), out);
    }
    return out;
  }
  if (rel === SELF) return out;
  if (path.basename(rel) === '.env') return out;
  out.push(rel);
  return out;
}

const files = [
  ...INCLUDE.flatMap((dir) => walk(dir)),
  ...ROOT_FILES.filter((f) => {
    try {
      return statSync(path.join(ROOT, f)).isFile();
    } catch {
      return false;
    }
  }),
].sort();

const lines = [
  '# Manifiesto de preservación — FB-BE-I1 / FB-RECON-BE-01',
  `# Generado: ${new Date().toISOString()}`,
  '# Formato: sha256sum estándar ("<sha256>  <ruta>"). Verificar con:',
  '#   sha256sum -c artifacts/fb-be-i1/MANIFEST.sha256',
  '# Incluye los bundles: son la evidencia primaria y su hash debe quedar sellado.',
  '',
];

for (const rel of files) {
  const buf = readFileSync(path.join(ROOT, rel));
  const hash = createHash('sha256').update(buf).digest('hex');
  lines.push(`${hash}  ${rel}`);
}

writeFileSync(path.join(ROOT, OUT), `${lines.join('\n')}\n`);
console.log(`manifest: ${files.length} archivos`);
