import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import museHandler, {
  createMuseHandler,
  isTransientFirestoreError,
  touchApiToken,
  withRetry,
} from '../api/muse.mjs';
import {
  authenticateRequest,
  buildMuseContext,
  buildOpenApiSpec,
  extractBearerToken,
  hashApiToken,
  normalizeType,
  parseServiceAccount,
  resolveAuthenticatedUid,
  resolveCategory,
  resolveWallet,
  validateMuseTransaction,
} from '../src/core/muse-api.mjs';

const SAMPLE_SA = {
  type: 'service_account',
  project_id: 'fincontrol-prod',
  client_email: 'firebase-adminsdk@fincontrol-prod.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\\nABC123\\n-----END PRIVATE KEY-----\\n',
};

const WALLETS = [
  { id: 'w-pessoal', name: 'Pessoal', shared: false, memberIds: ['u1'] },
  { id: 'w-casa', name: 'Casa', shared: true, memberIds: ['u1', 'u2'] },
  { id: 'w-secreta', name: 'Viagem Ana', shared: true, memberIds: ['u2'] },
];

const USER_CATEGORIES = [
  { id: 'c1', name: 'Mercado', type: 'expense' },
  { id: 'c2', name: 'Salário', type: 'income' },
  { id: 'c3', name: 'Alimentação', type: 'expense' },
];

test('parseServiceAccount aceita JSON puro e normaliza \\n na private_key', () => {
  const sa = parseServiceAccount(JSON.stringify(SAMPLE_SA));
  assert.equal(sa.project_id, 'fincontrol-prod');
  assert.equal(sa.client_email, SAMPLE_SA.client_email);
  assert.equal(sa.private_key, '-----BEGIN PRIVATE KEY-----\nABC123\n-----END PRIVATE KEY-----\n');
});

test('parseServiceAccount aceita JSON codificado em Base64', () => {
  const b64 = Buffer.from(JSON.stringify(SAMPLE_SA), 'utf8').toString('base64');
  const sa = parseServiceAccount(b64);
  assert.equal(sa.project_id, 'fincontrol-prod');
  assert.ok(sa.private_key.includes('\nABC123\n'));
});

test('parseServiceAccount rejeita entrada vazia, inválida ou incompleta', () => {
  assert.throws(() => parseServiceAccount(''));
  assert.throws(() => parseServiceAccount('not-json-or-base64'));
  assert.throws(() => parseServiceAccount(JSON.stringify({ project_id: 'only-id' })));
});

test('authenticateRequest valida modo usuário único com Bearer token', () => {
  const env = {
    FINCONTROL_MUSE_TOKEN: 'secret-token-123',
    FINCONTROL_USER_UID: 'uid-luiz',
  };

  assert.deepEqual(authenticateRequest('Bearer secret-token-123', env), {
    ok: true,
    uid: 'uid-luiz',
  });
  assert.deepEqual(authenticateRequest('bearer secret-token-123', env), {
    ok: true,
    uid: 'uid-luiz',
  });

  const wrong = authenticateRequest('Bearer wrong-token', env);
  assert.equal(wrong.ok, false);
  assert.equal(wrong.status, 401);

  const missing = authenticateRequest(undefined, env);
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 401);

  const malformed = authenticateRequest('Basic dXNlcjpwYXNz', env);
  assert.equal(malformed.ok, false);
  assert.equal(malformed.status, 401);
});

test('authenticateRequest suporta modo multi-usuário (FINCONTROL_MUSE_USERS) e modo misto', () => {
  const env = {
    FINCONTROL_MUSE_TOKEN: 'token-owner',
    FINCONTROL_USER_UID: 'uid-owner',
    FINCONTROL_MUSE_USERS: JSON.stringify({
      'token-a': 'uid-a',
      'token-b': 'uid-b',
    }),
  };

  assert.deepEqual(authenticateRequest('Bearer token-a', env), { ok: true, uid: 'uid-a' });
  assert.deepEqual(authenticateRequest('Bearer token-b', env), { ok: true, uid: 'uid-b' });
  assert.deepEqual(authenticateRequest('Bearer token-owner', env), { ok: true, uid: 'uid-owner' });
  assert.equal(authenticateRequest('Bearer token-c', env).status, 401);
});

test('authenticateRequest retorna 500 quando configuração do servidor está ausente ou quebrada', () => {
  const missingEnv = authenticateRequest('Bearer anything', {});
  assert.equal(missingEnv.ok, false);
  assert.equal(missingEnv.status, 500);

  const badJson = authenticateRequest('Bearer anything', {
    FINCONTROL_MUSE_USERS: '{invalid json',
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.status, 500);
});

test('extractBearerToken extrai token Bearer válido e rejeita cabeçalhos ausentes ou malformados', () => {
  assert.equal(extractBearerToken('Bearer fc_abc123_XYZ-99'), 'fc_abc123_XYZ-99');
  assert.equal(extractBearerToken('bearer fc_abc123'), 'fc_abc123');
  assert.equal(extractBearerToken('  BEARER   fc_trimmed  '), 'fc_trimmed');

  assert.equal(extractBearerToken(undefined), null);
  assert.equal(extractBearerToken(null), null);
  assert.equal(extractBearerToken(''), null);
  assert.equal(extractBearerToken('Bearer'), null);
  assert.equal(extractBearerToken('Bearer    '), null);
  assert.equal(extractBearerToken('Basic dXNlcjpwYXNz'), null);
  assert.equal(extractBearerToken('Token fc_abc123'), null);
  assert.equal(extractBearerToken('Bearer token1 token2'), null);
});

test('hashApiToken gera SHA-256 hex minúsculo de 64 caracteres e rejeita entradas vazias', () => {
  const sampleToken = 'fc_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab';
  const expected = createHash('sha256').update(sampleToken, 'utf8').digest('hex');

  const digest = hashApiToken(sampleToken);
  assert.equal(digest, expected);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(hashApiToken(sampleToken), digest);

  assert.throws(() => hashApiToken(''));
  assert.throws(() => hashApiToken('   '));
  assert.throws(() => hashApiToken(null));
  assert.throws(() => hashApiToken(undefined));
});

test('resolveAuthenticatedUid autentica token self-service via Firestore lookup', async () => {
  const rawToken = 'fc_selfServiceTokenExample1234567890abcdef';
  const expectedHash = hashApiToken(rawToken);
  const seenHashes = [];

  const lookupTokenHash = async (hash) => {
    seenHashes.push(hash);
    if (hash === expectedHash) {
      return {
        uid: 'uid-maria-123',
        prefix: 'fc_self...cdef',
        label: 'Meta Muse / WhatsApp',
        createdAt: '2026-12-11T22:00:00.000Z',
        lastUsedAt: null,
      };
    }
    return null;
  };

  const res = await resolveAuthenticatedUid(`Bearer ${rawToken}`, {
    env: {},
    lookupTokenHash,
  });

  assert.deepEqual(res, {
    ok: true,
    uid: 'uid-maria-123',
    tokenHash: expectedHash,
    source: 'firestore',
  });
  assert.deepEqual(seenHashes, [expectedHash]);
});

test('resolveAuthenticatedUid retorna 401 para token revogado, ausente ou malformado sem consultar Firestore à toa', async () => {
  let lookupCalls = 0;
  const lookupTokenHash = async () => {
    lookupCalls += 1;
    return null;
  };

  const missingHeader = await resolveAuthenticatedUid(undefined, { env: {}, lookupTokenHash });
  assert.equal(missingHeader.ok, false);
  assert.equal(missingHeader.status, 401);
  assert.equal(lookupCalls, 0);

  const malformedHeader = await resolveAuthenticatedUid('Basic dXNlcjpwYXNz', { env: {}, lookupTokenHash });
  assert.equal(malformedHeader.ok, false);
  assert.equal(malformedHeader.status, 401);
  assert.equal(lookupCalls, 0);

  const revoked = await resolveAuthenticatedUid('Bearer fc_revoked_token', { env: {}, lookupTokenHash });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.error, 'Token de autenticação inválido ou revogado.');
  assert.equal(lookupCalls, 1);

  const invalidRecord = await resolveAuthenticatedUid('Bearer fc_corrupt_record', {
    env: {},
    lookupTokenHash: async () => ({ uid: '   ' }),
  });
  assert.equal(invalidRecord.ok, false);
  assert.equal(invalidRecord.status, 401);
});

test('resolveAuthenticatedUid suporta fallback estático (env) e modo híbrido env + Firestore', async () => {
  const env = {
    FINCONTROL_MUSE_TOKEN: 'legacy-static-token',
    FINCONTROL_USER_UID: 'uid-legacy',
    FINCONTROL_MUSE_USERS: JSON.stringify({ 'family-static': 'uid-family' }),
  };

  let lookupCalls = 0;
  const selfToken = 'fc_new_self_service_user_token';
  const selfHash = hashApiToken(selfToken);
  const lookupTokenHash = async (hash) => {
    lookupCalls += 1;
    return hash === selfHash ? { uid: 'uid-self-service' } : null;
  };

  const staticHit = await resolveAuthenticatedUid('Bearer legacy-static-token', { env, lookupTokenHash });
  assert.deepEqual(staticHit, { ok: true, uid: 'uid-legacy', source: 'env' });
  assert.equal(lookupCalls, 0);

  const usersHit = await resolveAuthenticatedUid('Bearer family-static', { env, lookupTokenHash });
  assert.deepEqual(usersHit, { ok: true, uid: 'uid-family', source: 'env' });
  assert.equal(lookupCalls, 0);

  const firestoreHit = await resolveAuthenticatedUid(`Bearer ${selfToken}`, { env, lookupTokenHash });
  assert.deepEqual(firestoreHit, {
    ok: true,
    uid: 'uid-self-service',
    tokenHash: selfHash,
    source: 'firestore',
  });
  assert.equal(lookupCalls, 1);

  const staticOnlyWrong = await resolveAuthenticatedUid('Bearer wrong-token', { env });
  assert.equal(staticOnlyWrong.ok, false);
  assert.equal(staticOnlyWrong.status, 401);
});

test('resolveAuthenticatedUid retorna 500 quando nem env estático nem lookupTokenHash estão disponíveis', async () => {
  const unconfigured = await resolveAuthenticatedUid('Bearer fc_anything', { env: {} });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.status, 500);

  const badEnv = await resolveAuthenticatedUid('Bearer fc_anything', {
    env: { FINCONTROL_MUSE_USERS: 'not-json' },
    lookupTokenHash: async () => null,
  });
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.status, 500);
});

test('uid do lançamento vem sempre do registro do token autenticado e nunca do corpo da requisição', async () => {
  const rawToken = 'fc_token_owner_alice_1234567890';
  const hash = hashApiToken(rawToken);
  const auth = await resolveAuthenticatedUid(`Bearer ${rawToken}`, {
    env: {},
    lookupTokenHash: async (h) => (h === hash ? { uid: 'u1' } : null),
  });
  assert.equal(auth.ok, true);
  assert.equal(auth.uid, 'u1');

  const txResult = validateMuseTransaction(
    {
      uid: 'uid-atacante-injetado',
      type: 'expense',
      val: 55,
      desc: 'Café',
    },
    { uid: auth.uid, groupId: 'grp-1', wallets: WALLETS, categories: USER_CATEGORIES },
  );
  assert.equal(txResult.ok, true);
  assert.equal(txResult.payload.uid, 'u1');
  assert.notEqual(txResult.payload.uid, 'uid-atacante-injetado');
});

test('normalizeType mapeia sinônimos pt-BR e inglês sem diferenciar caixa ou acentos', () => {
  for (const val of ['income', 'INCOME', 'entrada', 'Receita', 'ganho', '  Entrada  ']) {
    assert.equal(normalizeType(val), 'income', `falhou para ${val}`);
  }
  for (const val of ['expense', 'EXPENSE', 'despesa', 'Gasto', 'saida', 'Saída', 'SAÍDA']) {
    assert.equal(normalizeType(val), 'expense', `falhou para ${val}`);
  }
  assert.equal(normalizeType('transferencia'), null);
  assert.equal(normalizeType(''), null);
  assert.equal(normalizeType(null), null);
});

test('resolveCategory faz match sem acento/caixa, aceita customizada e aplica fallback correto', () => {
  assert.equal(resolveCategory('alimentacao', 'expense', USER_CATEGORIES), 'Alimentação');
  assert.equal(resolveCategory('SAUDE', 'expense', USER_CATEGORIES), 'Saúde');
  assert.equal(resolveCategory('salario', 'income', USER_CATEGORIES), 'Salário');
  assert.equal(resolveCategory('mercado', 'expense', USER_CATEGORIES), 'Mercado');
  assert.equal(resolveCategory('trabalho', 'income', USER_CATEGORIES), 'Trabalho');
  assert.equal(resolveCategory('Investimentos', 'income', USER_CATEGORIES), 'Investimentos');
  assert.equal(resolveCategory('', 'income', USER_CATEGORIES), 'Trabalho');
  assert.equal(resolveCategory(undefined, 'expense', USER_CATEGORIES), 'Outros');
  assert.equal(resolveCategory({ invalid: true }, 'expense', USER_CATEGORIES), 'Outros');
  assert.equal(resolveCategory(123, 'income', USER_CATEGORIES), 'Trabalho');
});

test('resolveWallet respeita privacidade de carteiras e usa Pessoal por padrão', () => {
  const def = resolveWallet(undefined, WALLETS, 'u1');
  assert.equal(def.ok, true);
  assert.equal(def.wallet.id, 'w-pessoal');

  const byName = resolveWallet('casa', WALLETS, 'u1');
  assert.equal(byName.ok, true);
  assert.equal(byName.wallet.id, 'w-casa');

  const byId = resolveWallet('w-casa', WALLETS, 'u1');
  assert.equal(byId.ok, true);
  assert.equal(byId.wallet.name, 'Casa');

  // u1 não está em memberIds de w-secreta -> deve bloquear e não expor w-secreta na lista
  const forbiddenById = resolveWallet('w-secreta', WALLETS, 'u1');
  assert.equal(forbiddenById.ok, false);
  assert.match(forbiddenById.error, /Carteiras disponíveis/i);
  assert.ok(forbiddenById.error.includes('Pessoal'));
  assert.ok(forbiddenById.error.includes('Casa'));
  assert.ok(!forbiddenById.error.includes('Viagem Ana'));

  const forbiddenByName = resolveWallet('Viagem Ana', WALLETS, 'u1');
  assert.equal(forbiddenByName.ok, false);
  const availablePart = forbiddenByName.error.split('Carteiras disponíveis:')[1] || '';
  assert.ok(!availablePart.includes('Viagem Ana'));

  const unknown = resolveWallet('Inexistente', WALLETS, 'u1');
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /não encontrada/i);
});

test('validateMuseTransaction gera schema idêntico ao firebaseApi.js para carteira pessoal e compartilhada', () => {
  const resPersonal = validateMuseTransaction(
    {
      type: 'gasto',
      val: 'R$ 1.250,50',
      desc: '  Compra no supermercado  ',
      cat: 'alimentacao',
      date: '2026-04-15',
    },
    { uid: 'u1', groupId: 'grp-1', wallets: WALLETS, categories: USER_CATEGORIES },
  );

  assert.equal(resPersonal.ok, true);
  assert.deepEqual(Object.keys(resPersonal.payload).sort(), [
    'cat', 'date', 'desc', 'groupId', 'month', 'type', 'uid', 'val', 'walletId', 'year',
  ]);
  assert.equal(resPersonal.payload.uid, 'u1');
  assert.equal(resPersonal.payload.desc, 'Compra no supermercado');
  assert.equal(resPersonal.payload.val, 1250.5);
  assert.equal(resPersonal.payload.type, 'expense');
  assert.equal(resPersonal.payload.cat, 'Alimentação');
  assert.equal(resPersonal.payload.walletId, 'w-pessoal');
  assert.equal(resPersonal.payload.groupId, null);
  assert.equal(resPersonal.payload.month, 3); // Abril = 3 (0-based)
  assert.equal(resPersonal.payload.year, 2026);
  assert.ok(resPersonal.payload.date.startsWith('2026-04-15'));

  const resShared = validateMuseTransaction(
    {
      type: 'receita',
      val: 3500,
      desc: 'Reembolso Casa',
      wallet: 'Casa',
      date: '2026-04-20',
    },
    { uid: 'u1', groupId: 'grp-1', wallets: WALLETS, categories: USER_CATEGORIES },
  );

  assert.equal(resShared.ok, true);
  assert.equal(resShared.payload.walletId, 'w-casa');
  assert.equal(resShared.payload.groupId, 'grp-1');
  assert.equal(resShared.payload.cat, 'Trabalho');
  assert.equal(resShared.payload.type, 'income');
});

test('validateMuseTransaction usa data de São Paulo quando date é omitida na virada UTC', () => {
  // 2026-05-01T01:30:00Z corresponde a 2026-04-30 22:30 em America/Sao_Paulo
  const lateBrazilNight = new Date('2026-05-01T01:30:00.000Z');
  const res = validateMuseTransaction(
    { type: 'expense', val: 42.9, desc: 'Lanche noturno' },
    { uid: 'u1', groupId: 'grp-1', wallets: WALLETS, categories: USER_CATEGORIES, now: lateBrazilNight },
  );

  assert.equal(res.ok, true);
  assert.equal(res.payload.date, '2026-05-01T01:30:00.000Z');
  assert.equal(res.payload.month, 3); // Abril no Brasil!
  assert.equal(res.payload.year, 2026);
});

test('validateMuseTransaction rejeita entradas inválidas (data inexistente, valor, desc, carteira)', () => {
  const ctx = { uid: 'u1', groupId: 'grp-1', wallets: WALLETS, categories: USER_CATEGORIES };

  assert.equal(validateMuseTransaction({ type: 'expense', val: 10, desc: 'Teste', date: '2026-02-31' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: 10, desc: 'Teste', date: '15/04/2026' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: 0, desc: 'Teste' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: -50, desc: 'Teste' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: 100_000_001, desc: 'Teste' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: 'abc', desc: 'Teste' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: 10, desc: '   ' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: 10, desc: 'x'.repeat(121) }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'outro', val: 10, desc: 'Teste' }, ctx).ok, false);
  assert.equal(validateMuseTransaction({ type: 'expense', val: 10, desc: 'Teste', wallet: 'w-secreta' }, ctx).ok, false);
});

test('buildMuseContext calcula resumo mensal, top categorias e limita recentTransactions a 10', () => {
  const transactions = [
    { id: 'inc-1', type: 'income', val: 5000, desc: 'Salário', cat: 'Salário', walletId: 'w-pessoal', month: 3, year: 2026, date: '2026-04-01T12:00:00.000Z' },
    { id: 'old-1', type: 'expense', val: 999, desc: 'Outro mês', cat: 'Casa', walletId: 'w-pessoal', month: 2, year: 2026, date: '2026-03-20T12:00:00.000Z' },
  ];
  for (let i = 1; i <= 12; i += 1) {
    transactions.push({
      id: `exp-${i}`,
      type: 'expense',
      val: i * 10,
      desc: `Gasto ${i}`,
      cat: i % 2 === 0 ? 'Alimentação' : 'Transporte',
      walletId: 'w-pessoal',
      month: 3,
      year: 2026,
      date: `2026-04-${String(i + 1).padStart(2, '0')}T12:00:00.000Z`,
    });
  }

  const ctx = buildMuseContext({
    transactions,
    wallets: WALLETS.slice(0, 2),
    categories: USER_CATEGORIES,
    month: 4,
    year: 2026,
  });

  assert.equal(ctx.month, 4);
  assert.equal(ctx.year, 2026);
  assert.equal(ctx.monthName, 'Abril');
  assert.equal(ctx.wallets.length, 2);
  assert.deepEqual(ctx.wallets[0], { id: 'w-pessoal', name: 'Pessoal', shared: false });
  assert.ok(ctx.categories.some((c) => c.name === 'Mercado'));
  assert.ok(ctx.categories.some((c) => c.name === 'Transporte'));

  assert.equal(ctx.summary.income, 5000);
  assert.equal(ctx.summary.expense, 780); // 10+20+...+120 = 780
  assert.equal(ctx.summary.balance, 4220);
  assert.equal(ctx.summary.count, 13);
  assert.equal(ctx.summary.topCategories[0].cat, 'Alimentação');
  assert.equal(ctx.summary.topCategories[0].total, 420); // 20+40+60+80+100+120

  assert.equal(ctx.recentTransactions.length, 10);
  assert.equal(ctx.recentTransactions[0].id, 'exp-12');
  assert.deepEqual(Object.keys(ctx.recentTransactions[0]).sort(), [
    'cat', 'date', 'desc', 'id', 'type', 'val', 'walletId',
  ]);
});

test('buildOpenApiSpec retorna especificação OpenAPI 3.1.0 válida com bearerAuth e 3 operações', () => {
  const spec = buildOpenApiSpec('https://controlfin1.vercel.app/');
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.servers[0].url, 'https://controlfin1.vercel.app');
  assert.equal(spec.components.securitySchemes.bearerAuth.type, 'http');
  assert.equal(spec.components.securitySchemes.bearerAuth.scheme, 'bearer');

  const pathItem = spec.paths['/api/muse'];
  assert.ok(pathItem);
  assert.equal(pathItem.get.operationId, 'getContext');
  assert.equal(pathItem.post.operationId, 'createTransaction');
  assert.equal(pathItem.delete.operationId, 'deleteTransaction');

  const getParamNames = pathItem.get.parameters.map((p) => p.name);
  assert.ok(getParamNames.includes('month'));
  assert.ok(getParamNames.includes('year'));

  const deleteParamNames = pathItem.delete.parameters.map((p) => p.name);
  assert.ok(deleteParamNames.includes('id'));
  assert.ok(deleteParamNames.includes('last'));
});

function createMockRes() {
  const headers = {};
  let statusCode = 200;
  let jsonBody = null;
  let ended = false;
  return {
    headers,
    get statusCode() { return statusCode; },
    get jsonBody() { return jsonBody; },
    get ended() { return ended; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    status(code) { statusCode = code; return this; },
    json(data) { jsonBody = data; ended = true; return this; },
    end() { ended = true; return this; },
  };
}

test('handler api/muse.mjs responde OPTIONS (204), OpenAPI público (200), 405 e 401', async () => {
  const resOpt = createMockRes();
  await museHandler({ method: 'OPTIONS', headers: {}, url: '/api/muse' }, resOpt);
  assert.equal(resOpt.statusCode, 204);
  assert.equal(resOpt.headers['access-control-allow-origin'], '*');

  const resSpec = createMockRes();
  await museHandler({
    method: 'GET',
    headers: { 'x-forwarded-proto': 'https', host: 'fin.example.com' },
    query: { action: 'openapi' },
    url: '/api/muse?action=openapi',
  }, resSpec);
  assert.equal(resSpec.statusCode, 200);
  assert.equal(resSpec.jsonBody.openapi, '3.1.0');
  assert.equal(resSpec.jsonBody.servers[0].url, 'https://fin.example.com');

  const resBadHost = createMockRes();
  await museHandler({
    method: 'GET',
    headers: { 'x-forwarded-proto': 'javascript', host: 'evil.com/foo' },
    query: { action: 'openapi' },
    url: '/api/muse?action=openapi',
  }, resBadHost);
  assert.equal(resBadHost.statusCode, 200);
  assert.equal(resBadHost.jsonBody.servers[0].url, 'https://controlfin1.vercel.app');

  const resMethod = createMockRes();
  await museHandler({ method: 'PUT', headers: {}, url: '/api/muse' }, resMethod);
  assert.equal(resMethod.statusCode, 405);

  const prevToken = process.env.FINCONTROL_MUSE_TOKEN;
  const prevUid = process.env.FINCONTROL_USER_UID;
  const prevSa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  try {
    delete process.env.FINCONTROL_MUSE_TOKEN;
    delete process.env.FINCONTROL_USER_UID;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

    const resUnauthNoEnv = createMockRes();
    await museHandler({ method: 'GET', headers: {}, url: '/api/muse' }, resUnauthNoEnv);
    assert.equal(resUnauthNoEnv.statusCode, 401);
    assert.equal(resUnauthNoEnv.jsonBody.ok, false);

    const resMalformedNoEnv = createMockRes();
    await museHandler(
      { method: 'POST', headers: { authorization: 'Basic dXNlcjpwYXNz' }, url: '/api/muse' },
      resMalformedNoEnv,
    );
    assert.equal(resMalformedNoEnv.statusCode, 401);
    assert.equal(resMalformedNoEnv.jsonBody.ok, false);

    process.env.FINCONTROL_MUSE_TOKEN = 'test-token-xyz';
    process.env.FINCONTROL_USER_UID = 'uid-test';
    const resUnauth = createMockRes();
    await museHandler({ method: 'GET', headers: {}, url: '/api/muse' }, resUnauth);
    assert.equal(resUnauth.statusCode, 401);
    assert.equal(resUnauth.jsonBody.ok, false);
  } finally {
    if (prevToken === undefined) delete process.env.FINCONTROL_MUSE_TOKEN;
    else process.env.FINCONTROL_MUSE_TOKEN = prevToken;
    if (prevUid === undefined) delete process.env.FINCONTROL_USER_UID;
    else process.env.FINCONTROL_USER_UID = prevUid;
    if (prevSa === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevSa;
  }
});

test('isTransientFirestoreError identifica códigos transitórios de Firestore e rede', () => {
  for (const err of [
    { code: 14, message: '14 UNAVAILABLE' },
    { code: 'UNAVAILABLE', message: 'Service unavailable' },
    { code: 4, message: 'Deadline exceeded' },
    { code: 'DEADLINE_EXCEEDED', message: 'Timeout' },
    { code: 10, message: 'Aborted' },
    { code: 'ABORTED', message: 'Aborted' },
    { code: 'ECONNRESET', message: 'Connection reset' },
    { code: 'ETIMEDOUT', message: 'Timed out' },
    { code: 'FETCH_ERROR', message: 'Fetch failed' },
    { cause: { code: 'ECONNRESET' }, message: 'Wrapped network error' },
  ]) {
    assert.equal(isTransientFirestoreError(err), true, `deveria detectar ${JSON.stringify(err)}`);
  }

  for (const err of [
    null,
    undefined,
    new Error('Erro genérico'),
    { code: 7, message: 'PERMISSION_DENIED' },
    { code: 9, message: 'FAILED_PRECONDITION' },
    { code: 'INVALID_ARGUMENT', message: 'Bad field' },
  ]) {
    assert.equal(isTransientFirestoreError(err), false, `não deveria detectar ${JSON.stringify(err)}`);
  }
});

test('withRetry faz retry em erro transitório e não repete erro permanente', async () => {
  let attempts = 0;
  const recovered = await withRetry(async () => {
    attempts += 1;
    if (attempts === 1) {
      const err = new Error('14 UNAVAILABLE: Connection dropped');
      err.code = 14;
      throw err;
    }
    return 'ok';
  }, 1, 0);
  assert.equal(recovered, 'ok');
  assert.equal(attempts, 2);

  let permAttempts = 0;
  await assert.rejects(
    () => withRetry(async () => {
      permAttempts += 1;
      const err = new Error('Permission denied');
      err.code = 7;
      throw err;
    }, 2, 0),
    /Permission denied/,
  );
  assert.equal(permAttempts, 1);

  let exhaustedAttempts = 0;
  await assert.rejects(
    () => withRetry(async () => {
      exhaustedAttempts += 1;
      const err = new Error('Still unavailable');
      err.code = 'ECONNRESET';
      throw err;
    }, 1, 0),
    /Still unavailable/,
  );
  assert.equal(exhaustedAttempts, 2);
});

test('touchApiToken atualiza lastUsedAt e absorve falhas sem lançar exceção', async () => {
  const updates = [];
  const okDb = {
    collection(name) {
      return {
        doc(id) {
          return {
            async update(payload) {
              updates.push({ name, id, payload });
            },
          };
        },
      };
    },
  };

  await touchApiToken(okDb, 'hash-abc');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].name, 'apiTokens');
  assert.equal(updates[0].id, 'hash-abc');
  assert.match(updates[0].payload.lastUsedAt, /^\d{4}-\d{2}-\d{2}T/);

  const prevWarn = console.warn;
  console.warn = () => {};
  try {
    const failingDb = {
      collection() {
        return {
          doc() {
            return {
              async update() {
                const err = new Error('Transient write failure');
                err.code = 'UNAVAILABLE';
                throw err;
              },
            };
          },
        };
      },
    };
    await assert.doesNotReject(() => touchApiToken(failingDb, 'hash-fail'));
  } finally {
    console.warn = prevWarn;
  }
});

test('createMuseHandler GET faz retry transitório, evita índice composto e aguarda lastUsedAt antes de responder', async () => {
  const rawToken = 'fc_stability_test_token_123456';
  const tokenHash = hashApiToken(rawToken);
  const events = [];
  const recordedQueries = [];
  let tokenLookupCalls = 0;
  let txQueryCalls = 0;

  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();
  const recentIso = new Date(currentYear, currentMonth, 10, 12, 0, 0).toISOString();
  const oldIso = new Date(currentYear - 2, 0, 10, 12, 0, 0).toISOString();

  const mockDb = {
    collection(name) {
      if (name === 'apiTokens') {
        return {
          doc(id) {
            return {
              async get() {
                tokenLookupCalls += 1;
                if (tokenLookupCalls === 1) {
                  const err = new Error('14 UNAVAILABLE: stale connection');
                  err.code = 14;
                  throw err;
                }
                return id === tokenHash
                  ? { exists: true, data: () => ({ uid: 'u-stable' }) }
                  : { exists: false, data: () => null };
              },
              async update() {
                await new Promise((resolve) => setTimeout(resolve, 15));
                events.push('touchApiToken:done');
              },
            };
          },
        };
      }
      if (name === 'modules') {
        return {
          doc() {
            return {
              async get() {
                return { exists: true, data: () => ({ activeGroupId: 'u-stable', categories: [] }) };
              },
            };
          },
        };
      }
      if (name === 'groups') {
        return {
          doc() {
            return {
              async get() {
                return { exists: false, data: () => null };
              },
            };
          },
        };
      }
      if (name === 'transactions') {
        const makeQuery = (filters = []) => ({
          where(field, op, value) {
            return makeQuery([...filters, { field, op, value }]);
          },
          async get() {
            recordedQueries.push(filters);
            if (filters.length > 1) {
              const err = new Error('FAILED_PRECONDITION: requires composite index');
              err.code = 9;
              throw err;
            }
            const isUidQuery = filters.length === 1 && filters[0].field === 'uid';
            if (isUidQuery) {
              txQueryCalls += 1;
              if (txQueryCalls === 1) {
                const err = new Error('socket hang up');
                err.code = 'ECONNRESET';
                throw err;
              }
              return {
                docs: [
                  {
                    id: 'tx-recent',
                    data: () => ({
                      uid: 'u-stable',
                      type: 'expense',
                      val: 80,
                      desc: 'Almoço',
                      cat: 'Alimentação',
                      walletId: 'w-pessoal',
                      month: currentMonth,
                      year: currentYear,
                      date: recentIso,
                    }),
                  },
                  {
                    id: 'tx-ancient',
                    data: () => ({
                      uid: 'u-stable',
                      type: 'expense',
                      val: 999,
                      desc: 'Muito antigo',
                      cat: 'Outros',
                      walletId: 'w-pessoal',
                      month: 0,
                      year: currentYear - 2,
                      date: oldIso,
                    }),
                  },
                ],
              };
            }
            return { docs: [] };
          },
        });
        return makeQuery();
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  };

  const prevToken = process.env.FINCONTROL_MUSE_TOKEN;
  const prevUid = process.env.FINCONTROL_USER_UID;
  const prevUsers = process.env.FINCONTROL_MUSE_USERS;
  delete process.env.FINCONTROL_MUSE_TOKEN;
  delete process.env.FINCONTROL_USER_UID;
  delete process.env.FINCONTROL_MUSE_USERS;

  try {
    const handler = createMuseHandler({ getDb: () => mockDb, retryDelayMs: 0 });
    const baseRes = createMockRes();
    const res = {
      ...baseRes,
      get statusCode() { return baseRes.statusCode; },
      get jsonBody() { return baseRes.jsonBody; },
      setHeader(k, v) { baseRes.setHeader(k, v); },
      status(code) { baseRes.status(code); return this; },
      json(data) {
        events.push('res.json');
        return baseRes.json(data);
      },
      end() { return baseRes.end(); },
    };

    await handler(
      {
        method: 'GET',
        headers: { authorization: `Bearer ${rawToken}` },
        query: { month: String(currentMonth + 1), year: String(currentYear) },
        url: `/api/muse?month=${currentMonth + 1}&year=${currentYear}`,
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.ok, true);
    assert.equal(tokenLookupCalls, 2);
    assert.equal(txQueryCalls, 2);
    assert.ok(recordedQueries.every((filters) => filters.length === 1), 'não deve fazer query composta');
    assert.equal(res.jsonBody.recentTransactions.length, 1);
    assert.equal(res.jsonBody.recentTransactions[0].id, 'tx-recent');
    assert.deepEqual(events, ['touchApiToken:done', 'res.json']);
  } finally {
    if (prevToken === undefined) delete process.env.FINCONTROL_MUSE_TOKEN;
    else process.env.FINCONTROL_MUSE_TOKEN = prevToken;
    if (prevUid === undefined) delete process.env.FINCONTROL_USER_UID;
    else process.env.FINCONTROL_USER_UID = prevUid;
    if (prevUsers === undefined) delete process.env.FINCONTROL_MUSE_USERS;
    else process.env.FINCONTROL_MUSE_USERS = prevUsers;
  }
});

test('createMuseHandler POST não repete add() não-idempotente e loga erro estruturado sem vazar detalhes', async () => {
  let addCalls = 0;
  const logged = [];
  const mockDb = {
    collection(name) {
      if (name === 'modules' || name === 'groups') {
        return {
          doc() {
            return { async get() { return { exists: false, data: () => null }; } };
          },
        };
      }
      if (name === 'transactions') {
        return {
          async add() {
            addCalls += 1;
            const err = new Error('DEADLINE_EXCEEDED: write timed out');
            err.code = 4;
            throw err;
          },
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  };

  const prevToken = process.env.FINCONTROL_MUSE_TOKEN;
  const prevUid = process.env.FINCONTROL_USER_UID;
  const prevError = console.error;
  process.env.FINCONTROL_MUSE_TOKEN = 'static-post-token';
  process.env.FINCONTROL_USER_UID = 'u-post';
  console.error = (...args) => logged.push(args);

  try {
    const handler = createMuseHandler({ getDb: () => mockDb, retryDelayMs: 0 });
    const res = createMockRes();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer static-post-token' },
        query: { action: 'create' },
        url: '/api/muse?action=create',
        body: { type: 'expense', val: 25, desc: 'Café' },
      },
      res,
    );

    assert.equal(addCalls, 1, 'add() não deve sofrer retry cego');
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.jsonBody, {
      ok: false,
      error: 'Erro interno ao processar a solicitação.',
    });
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], '[api/muse]');
    assert.deepEqual(logged[0][1], {
      method: 'POST',
      action: 'create',
      code: 4,
      name: 'Error',
      message: 'DEADLINE_EXCEEDED: write timed out',
    });
  } finally {
    console.error = prevError;
    if (prevToken === undefined) delete process.env.FINCONTROL_MUSE_TOKEN;
    else process.env.FINCONTROL_MUSE_TOKEN = prevToken;
    if (prevUid === undefined) delete process.env.FINCONTROL_USER_UID;
    else process.env.FINCONTROL_USER_UID = prevUid;
  }
});
