// Synthetic data only; tokens are never printed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionManager, PortalSessionError } from '../../apps/sam-oms-portal-api/src/session.mjs';

const ORIGIN = 'https://portal.example.test';
const PRINCIPAL = Object.freeze({
  humanId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  roleCodes: Object.freeze(['viewer']),
});
const fresh = () => ({ ...PRINCIPAL, roleCodes: [...PRINCIPAL.roleCodes] });
const req = (headers = {}, body = undefined) => ({ headers: { origin: ORIGIN, ...headers }, body });
const cookieOf = (setCookie) => setCookie.split(';')[0];
const err = (code) => ({ name: 'PortalSessionError', code });

function setup(opts = {}) {
  let t = 1_000_000;
  const calls = [];
  const mgr = createSessionManager({
    origin: ORIGIN,
    now: () => t,
    authenticate: async (request) => {
      calls.push(request);
      return fresh();
    },
    ...opts,
  });
  return { mgr, calls, advance: (ms) => (t += ms) };
}

test('create/resolve with hardened cookie attributes', async () => {
  const { mgr } = setup();
  const { setCookie, principal } = await mgr.create(req());
  assert.match(setCookie, /^__Host-sam_session=[A-Za-z0-9_-]{43}; Max-Age=900; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  assert.doesNotMatch(setCookie, /Domain/i);
  assert.deepEqual(principal, fresh());
  assert.deepEqual(await mgr.resolve(`a=1; ${cookieOf(setCookie)}; b=2`), fresh());
});

test('failed auth and spoofed request fields never create elevated sessions', async () => {
  const failing = setup({ authenticate: async () => { throw new Error('provider detail'); }, maxSessions: 1 });
  await assert.rejects(failing.mgr.create(req()), err('auth_failed'));

  const extra = setup({ authenticate: async () => ({ ...fresh(), secret: 'synthetic' }) });
  await assert.rejects(extra.mgr.create(req()), err('auth_failed'));
  const symbolExtra = setup({ authenticate: async () => ({ ...fresh(), [Symbol('extra')]: 'synthetic' }) });
  await assert.rejects(symbolExtra.mgr.create(req()), err('auth_failed'));
  const hiddenExtra = setup({
    authenticate: async () => Object.defineProperty(fresh(), 'secret', { value: 'synthetic', enumerable: false }),
  });
  await assert.rejects(hiddenExtra.mgr.create(req()), err('auth_failed'));

  const { mgr } = setup({ maxSessions: 1 });
  const spoof = { roleCodes: ['admin'], workspaceId: '00000000-0000-4000-8000-0000000000ff' };
  const { principal } = await mgr.create(req({ 'x-role': 'admin' }, spoof));
  assert.deepEqual(principal, fresh());
});

test('missing, null, cross-origin or forwarded Origin is denied before auth', async () => {
  const { mgr, calls } = setup();
  const bad = [
    { origin: undefined },
    { origin: 'null' },
    { origin: 'https://evil.example.test' },
    { origin: `${ORIGIN}/` },
    { origin: [ORIGIN, ORIGIN] },
    { origin: `${ORIGIN}, ${ORIGIN}` },
    { origin: undefined, 'x-forwarded-origin': ORIGIN, 'x-forwarded-host': 'portal.example.test' },
  ];
  for (const headers of bad) {
    await assert.rejects(mgr.create(req(headers)), err('origin_denied'));
    assert.throws(() => mgr.assertWriteOrigin(req(headers)), PortalSessionError);
  }
  assert.throws(() => mgr.assertWriteOrigin(undefined), err('origin_denied'));
  assert.equal(calls.length, 0);
  assert.doesNotThrow(() => mgr.assertWriteOrigin(req()));
});

test('sessions expire at TTL and are removed', async () => {
  const { mgr, advance } = setup({ ttlMs: 60000 });
  const cookie = cookieOf((await mgr.create(req())).setCookie);
  advance(59999);
  assert.deepEqual(await mgr.resolve(cookie), fresh());
  advance(1);
  await assert.rejects(mgr.resolve(cookie), err('session_expired'));
  await assert.rejects(mgr.resolve(cookie), err('unknown_session'));
});

test('malformed, duplicate and unknown cookies are rejected', async () => {
  const { mgr } = setup();
  const cookie = cookieOf((await mgr.create(req())).setCookie);
  const other = cookieOf((await mgr.create(req())).setCookie);
  for (const header of [undefined, '', 'other=1', '__Host-sam_session=short', `${cookie}x`, `${cookie}; ${other}`, `${cookie}; ${cookie}`]) {
    await assert.rejects(mgr.resolve(header), err('invalid_cookie'));
  }
  await assert.rejects(mgr.resolve(`__Host-sam_session=${'A'.repeat(43)}`), err('unknown_session'));
});

test('login rotates prior session and revoke expires cookie', async () => {
  const { mgr } = setup();
  const first = cookieOf((await mgr.create(req())).setCookie);
  const second = cookieOf((await mgr.create(req({ cookie: first }))).setCookie);
  assert.notEqual(second, first);
  await assert.rejects(mgr.resolve(first), err('unknown_session'));
  assert.deepEqual(await mgr.resolve(second), fresh());

  const { setCookie } = await mgr.revoke(second);
  assert.equal(setCookie, '__Host-sam_session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict');
  await assert.rejects(mgr.resolve(second), err('unknown_session'));
});

test('stored principal cannot be mutated by callers', async () => {
  const source = fresh();
  const { mgr } = setup({ authenticate: async () => source });
  const created = await mgr.create(req());
  const cookie = cookieOf(created.setCookie);
  source.roleCodes.push('admin');
  created.principal.roleCodes.push('admin');
  const resolved = await mgr.resolve(cookie);
  resolved.roleCodes.push('admin');
  resolved.humanId = '00000000-0000-4000-8000-0000000000ff';
  assert.deepEqual(await mgr.resolve(cookie), fresh());
});

test('capacity is enforced explicitly and constructor settings are validated', async () => {
  const { mgr, advance } = setup({ maxSessions: 2, ttlMs: 1000 });
  await mgr.create(req());
  await mgr.create(req());
  await assert.rejects(mgr.create(req()), err('capacity_reached'));
  advance(1000);
  await mgr.create(req()); // expired entries swept

  const auth = async () => fresh();
  const invalid = [
    { origin: ORIGIN },
    { authenticate: auth },
    { authenticate: auth, origin: 'http://portal.example.test' },
    { authenticate: auth, origin: `${ORIGIN}/path` },
    { authenticate: auth, origin: `${ORIGIN}?q=1` },
    { authenticate: auth, origin: 'https://user:pw@portal.example.test' },
    { authenticate: auth, origin: ORIGIN, ttlMs: 0 },
    { authenticate: auth, origin: ORIGIN, maxSessions: 0 },
    { authenticate: auth, origin: ORIGIN, maxSessions: Infinity },
    { authenticate: auth, origin: ORIGIN, now: 5 },
  ];
  for (const opts of invalid) assert.throws(() => createSessionManager(opts), err('invalid_config'));
});

test('invalid clock readings fail closed on create and resolve', async () => {
  let clock = 1_000_000;
  const { mgr } = setup({ maxSessions: 1, now: () => clock });
  const bad = [NaN, Infinity, -Infinity, -1, 1.5, '5', null, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1];
  for (const value of bad) {
    clock = value;
    await assert.rejects(mgr.create(req()), err('invalid_clock'));
  }
  clock = 1_000_000;
  const cookie = cookieOf((await mgr.create(req())).setCookie); // capacity 1: no session leaked above
  for (const value of [NaN, Infinity, -1, 1.5, '5']) {
    clock = value;
    await assert.rejects(mgr.resolve(cookie), err('invalid_clock'));
  }
  const throwing = setup({ now: () => { throw new Error('clock detail'); } });
  await assert.rejects(throwing.mgr.create(req()), { code: 'invalid_clock', message: 'Invalid clock reading.' });
});

test('sparse roleCodes arrays are rejected', async () => {
  // eslint-disable-next-line no-sparse-arrays
  const { mgr } = setup({ authenticate: async () => ({ ...fresh(), roleCodes: ['viewer', , 'admin'] }) });
  await assert.rejects(mgr.create(req()), err('auth_failed'));
  const holey = setup({ authenticate: async () => ({ ...fresh(), roleCodes: new Array(2) }) });
  await assert.rejects(holey.mgr.create(req()), err('auth_failed'));
});

test('changing getters and custom role iterators cannot alter the stored principal', async () => {
  const flip = (first, later) => {
    let reads = 0;
    return () => (reads++ === 0 ? first : later);
  };
  const authenticate = async () => {
    const roles = ['viewer'];
    Object.defineProperty(roles, 0, { get: flip('viewer', 'admin'), enumerable: true });
    roles[Symbol.iterator] = function* () { yield 'admin'; };
    const source = {};
    for (const [key, first, later] of [
      ['humanId', PRINCIPAL.humanId, '00000000-0000-4000-8000-0000000000ff'],
      ['workspaceId', PRINCIPAL.workspaceId, '00000000-0000-4000-8000-0000000000fe'],
      ['roleCodes', roles, ['admin']],
    ]) {
      Object.defineProperty(source, key, { get: flip(first, later), enumerable: true });
    }
    return source;
  };
  const { mgr } = setup({ authenticate });
  const { setCookie, principal } = await mgr.create(req());
  assert.deepEqual(principal, fresh());
  assert.deepEqual(await mgr.resolve(cookieOf(setCookie)), fresh());
});
