// Verifica la invalidación del PAT anterior sin exponer su valor.
// Uso: GITHUB_PAT_FREEBUFF_VPS=... node artifacts/fb-be-i1/verify-old-pat.mjs
const token = process.env.GITHUB_PAT_FREEBUFF_VPS || '';
const out = { token_defined: token.length > 0, token_len: token.length, checks: [] };

if (!token) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

const targets = [
  ['GET /user', 'https://api.github.com/user'],
  ['GET /repos/Nexor-Digital-Advisory/sam-dropzone', 'https://api.github.com/repos/Nexor-Digital-Advisory/sam-dropzone'],
];

for (const [label, url] of targets) {
  try {
    const r = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'fb-be-i1-incident-check',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    let body = null;
    try { body = await r.json(); } catch { /* ignore */ }
    out.checks.push({ label, status: r.status, message: body?.message ?? null, login: body?.login ?? null });
  } catch (e) {
    out.checks.push({ label, error: e.message });
  }
}

out.verdict = out.checks.every((c) => c.status === 401)
  ? 'REVOKED_OR_INVALID'
  : out.checks.some((c) => c.status === 200)
    ? 'STILL_VALID'
    : 'INCONCLUSIVE';
console.log(JSON.stringify(out, null, 2));
