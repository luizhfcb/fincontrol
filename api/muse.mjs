import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, initializeFirestore } from 'firebase-admin/firestore';
import {
  PERSONAL_WALLET_ID,
  buildDefaultGroup,
  filterVisibleTransactions,
  mergeTransactions,
  visibleWalletsForUser,
} from '../src/core/family.js';
import {
  buildMuseContext,
  buildOpenApiSpec,
  getSaoPauloCalendarDate,
  parseServiceAccount,
  resolveAuthenticatedUid,
  validateMuseTransaction,
} from '../src/core/muse-api.mjs';

const DEFAULT_BASE_URL = 'https://controlfin1.vercel.app';
const DEFAULT_RETRY_DELAY_MS = 250;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 200;
const TOUCH_THROTTLE_MS = 15 * 60 * 1000;
const UNDO_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

const QUOTA_EXCEEDED_BODY = {
  ok: false,
  code: 'FIRESTORE_QUOTA_EXCEEDED',
  error: 'Limite diário gratuito do Firestore atingido. A cota é renovada às 05:00 (horário de Brasília). Não agende novas tentativas automáticas agora.',
};

const TRANSIENT_ERROR_CODES = new Set([
  4,
  10,
  14,
  '4',
  '10',
  '14',
  'DEADLINE_EXCEEDED',
  'ABORTED',
  'UNAVAILABLE',
  'ECONNRESET',
  'ETIMEDOUT',
  'FETCH_ERROR',
]);

const tokenCache = new Map();
const workspaceCache = new Map();
const lastTouchMap = new Map();

let cachedDb = null;

function getCached(cache, key, now = Date.now()) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (now >= entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setCached(cache, key, value, ttlMs = CACHE_TTL_MS, now = Date.now()) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { value, expiresAt: now + ttlMs });
}

function setLastTouch(tokenHash, timestampMs) {
  if (lastTouchMap.has(tokenHash)) {
    lastTouchMap.delete(tokenHash);
  } else if (lastTouchMap.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = lastTouchMap.keys().next().value;
    if (oldestKey !== undefined) lastTouchMap.delete(oldestKey);
  }
  lastTouchMap.set(tokenHash, timestampMs);
}

export function _clearMuseCaches() {
  tokenCache.clear();
  workspaceCache.clear();
  lastTouchMap.clear();
}

function getDb() {
  if (cachedDb) return cachedDb;
  const app = getApps().length
    ? getApps()[0]
    : initializeApp({
        credential: cert(parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)),
      });
  try {
    cachedDb = initializeFirestore(app, { preferRest: true });
  } catch {
    cachedDb = getFirestore(app);
  }
  return cachedDb;
}

export function isQuotaExceededError(err) {
  if (!err || typeof err !== 'object') return false;
  const codes = [err.code, err.cause?.code];
  for (const code of codes) {
    if (code === 8 || code === '8') return true;
    if (typeof code === 'string' && code.toUpperCase() === 'RESOURCE_EXHAUSTED') return true;
  }
  const messages = [err.message, err.cause?.message];
  for (const msg of messages) {
    if (typeof msg === 'string' && /quota exceeded|resource_exhausted/i.test(msg)) return true;
  }
  return false;
}

function isFailedPreconditionError(err) {
  if (!err || typeof err !== 'object') return false;
  const codes = [err.code, err.cause?.code];
  for (const code of codes) {
    if (code === 9 || code === '9') return true;
    if (typeof code === 'string' && code.toUpperCase() === 'FAILED_PRECONDITION') return true;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  return /failed_precondition/i.test(msg);
}

export function isTransientFirestoreError(err) {
  if (!err || typeof err !== 'object') return false;
  if (isQuotaExceededError(err)) return false;
  const candidates = [err.code, err.cause?.code, err.name, err.cause?.name];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (TRANSIENT_ERROR_CODES.has(candidate)) return true;
    if (typeof candidate === 'string' && TRANSIENT_ERROR_CODES.has(candidate.toUpperCase())) {
      return true;
    }
  }
  const msg = typeof err.message === 'string' ? err.message.toUpperCase() : '';
  return (
    msg.includes('UNAVAILABLE')
    || msg.includes('DEADLINE_EXCEEDED')
    || msg.includes('ECONNRESET')
    || msg.includes('ETIMEDOUT')
    || msg.includes('FETCH_ERROR')
  );
}

export async function withRetry(fn, retries = 1, delayMs = DEFAULT_RETRY_DELAY_MS) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || !isTransientFirestoreError(err)) {
        throw err;
      }
      attempt += 1;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
}

export async function touchApiToken(firestore, tokenHash, existingLastUsedAt) {
  if (!tokenHash) return;
  const now = Date.now();

  const lastTouchedMs = lastTouchMap.get(tokenHash);
  if (typeof lastTouchedMs === 'number' && now - lastTouchedMs < TOUCH_THROTTLE_MS) {
    return;
  }

  if (existingLastUsedAt) {
    const parsedMs = typeof existingLastUsedAt?.toMillis === 'function'
      ? existingLastUsedAt.toMillis()
      : Date.parse(String(existingLastUsedAt));
    if (Number.isFinite(parsedMs) && now - parsedMs < TOUCH_THROTTLE_MS) {
      setLastTouch(tokenHash, parsedMs);
      return;
    }
  }

  const nowIso = new Date(now).toISOString();
  try {
    await firestore
      .collection('apiTokens')
      .doc(tokenHash)
      .update({ lastUsedAt: nowIso });
    setLastTouch(tokenHash, now);
    const cached = getCached(tokenCache, tokenHash, now);
    if (cached && typeof cached === 'object') {
      cached.lastUsedAt = nowIso;
    }
  } catch (err) {
    console.warn('[api/muse] touchApiToken failed', {
      code: err?.code,
      name: err?.name,
      message: err?.message,
    });
  }
}

function setCommonHeaders(res, { cacheControl = 'no-store' } = {}) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', cacheControl);
}

function getQueryParams(req) {
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length > 0) {
    return req.query;
  }
  try {
    const parsed = new URL(req.url || '/', 'http://localhost');
    return Object.fromEntries(parsed.searchParams.entries());
  } catch {
    return {};
  }
}

function deriveBaseUrl(req) {
  const rawProto = String(req.headers?.['x-forwarded-proto'] || 'https').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const rawHost = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0].trim();

  if (rawHost && /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost)) {
    return `${proto}://${rawHost}`;
  }
  return DEFAULT_BASE_URL;
}

function parseBody(req) {
  let rawBody;
  try {
    rawBody = req?.body;
  } catch {
    return { ok: false, error: 'JSON inválido no corpo da requisição.' };
  }

  if (rawBody === undefined || rawBody === null) return { ok: true, value: {} };
  if (Buffer.isBuffer(rawBody)) {
    return { ok: false, error: 'Corpo da requisição inválido. Envie JSON UTF-8.' };
  }
  if (typeof rawBody === 'object' && !Array.isArray(rawBody)) {
    return { ok: true, value: rawBody };
  }
  if (typeof rawBody === 'string') {
    const trimmed = rawBody.trim();
    if (!trimmed) return { ok: true, value: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
      return { ok: false, error: 'Corpo JSON deve ser um objeto.' };
    } catch {
      return { ok: false, error: 'JSON inválido no corpo da requisição.' };
    }
  }
  return { ok: false, error: 'Corpo da requisição inválido.' };
}

function parseOptionalInt(raw, { name, min, max }) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: undefined };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: `Parâmetro "${name}" deve ser um número inteiro entre ${min} e ${max}.` };
  }
  const num = Number(str);
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: `Parâmetro "${name}" deve estar entre ${min} e ${max}.` };
  }
  return { ok: true, value: num };
}

function formatBrl(value) {
  return Number(value || 0).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });
}

function computePaddedMonthWindow(month1to12, year) {
  const monthIndex = month1to12 - 1;
  // 1 dia antes do 1º dia do mês em UTC e 1 dia após o último dia em UTC
  // para garantir cobertura de lançamentos na virada de fuso America/Sao_Paulo (UTC-3).
  const monthStartIso = new Date(Date.UTC(year, monthIndex, 0, 0, 0, 0, 0)).toISOString();
  const monthEndIso = new Date(Date.UTC(year, monthIndex + 1, 1, 23, 59, 59, 999)).toISOString();
  return { monthStartIso, monthEndIso };
}

async function loadUserWorkspace(db, uid, { retryDelayMs = DEFAULT_RETRY_DELAY_MS } = {}) {
  const cached = getCached(workspaceCache, uid);
  if (cached !== undefined) {
    return cached;
  }

  const modSnap = await withRetry(
    () => db.collection('modules').doc(uid).get(),
    1,
    retryDelayMs,
  );
  const modData = modSnap.exists ? (modSnap.data() || {}) : {};
  let activeGroupId = typeof modData.activeGroupId === 'string' && modData.activeGroupId.trim()
    ? modData.activeGroupId.trim()
    : uid;
  const categories = Array.isArray(modData.categories) ? modData.categories : [];

  const groupSnap = await withRetry(
    () => db.collection('groups').doc(activeGroupId).get(),
    1,
    retryDelayMs,
  );
  let group = groupSnap.exists
    ? { id: groupSnap.id, ...groupSnap.data() }
    : buildDefaultGroup({ uid });

  // Defesa em profundidade (Admin SDK ignora firestore.rules): confirma associação ao grupo
  if (
    groupSnap.exists
    && activeGroupId !== uid
    && !(Array.isArray(group.memberUids) && group.memberUids.includes(uid))
  ) {
    activeGroupId = uid;
    group = buildDefaultGroup({ uid });
  }

  const allGroupWallets = Array.isArray(group.wallets) && group.wallets.length > 0
    ? group.wallets
    : [{ id: PERSONAL_WALLET_ID, name: 'Pessoal', shared: false, memberIds: [uid] }];

  const wallets = visibleWalletsForUser(allGroupWallets, uid);

  const workspace = {
    activeGroupId,
    group,
    allGroupWallets,
    wallets,
    categories,
  };
  setCached(workspaceCache, uid, workspace, CACHE_TTL_MS);
  return workspace;
}

async function queryPersonalTransactionsInWindow(db, uid, monthStartIso, monthEndIso, retryDelayMs) {
  try {
    return await withRetry(
      () => db.collection('transactions')
        .where('uid', '==', uid)
        .where('date', '>=', monthStartIso)
        .where('date', '<=', monthEndIso)
        .get(),
      1,
      retryDelayMs,
    );
  } catch (err) {
    if (!isFailedPreconditionError(err)) throw err;
    return withRetry(
      () => db.collection('transactions')
        .where('uid', '==', uid)
        .get(),
      1,
      retryDelayMs,
    );
  }
}

async function handleGetContext(db, uid, query, options = {}) {
  const { retryDelayMs = DEFAULT_RETRY_DELAY_MS } = options;
  const action = query.action !== undefined ? String(query.action).trim().toLowerCase() : 'context';
  if (action && action !== 'context') {
    return {
      status: 400,
      body: { ok: false, error: 'Ação inválida. Use action=context ou action=openapi.' },
    };
  }

  const monthCheck = parseOptionalInt(query.month, { name: 'month', min: 1, max: 12 });
  if (!monthCheck.ok) {
    return { status: 400, body: { ok: false, error: monthCheck.error } };
  }

  const yearCheck = parseOptionalInt(query.year, { name: 'year', min: 2000, max: 2100 });
  if (!yearCheck.ok) {
    return { status: 400, body: { ok: false, error: yearCheck.error } };
  }

  const sp = getSaoPauloCalendarDate();
  const targetMonth = monthCheck.value ?? sp.month;
  const targetYear = yearCheck.value ?? sp.year;
  const { monthStartIso, monthEndIso } = computePaddedMonthWindow(targetMonth, targetYear);

  const { activeGroupId, wallets, categories } = await loadUserWorkspace(db, uid, { retryDelayMs });
  const hasSharedWallet = wallets.some((w) => w.id !== PERSONAL_WALLET_ID && Boolean(w.shared));

  const [personalSnap, sharedSnap] = await Promise.all([
    queryPersonalTransactionsInWindow(db, uid, monthStartIso, monthEndIso, retryDelayMs),
    hasSharedWallet
      ? withRetry(
          () => db.collection('transactions')
            .where('groupId', '==', activeGroupId)
            .get(),
          1,
          retryDelayMs,
        )
      : Promise.resolve(null),
  ]);

  const personalTxs = personalSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((t) => !t.date || (t.date >= monthStartIso && t.date <= monthEndIso));
  const sharedTxs = sharedSnap
    ? sharedSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((t) => !t.date || (t.date >= monthStartIso && t.date <= monthEndIso))
    : [];

  const merged = mergeTransactions(personalTxs, sharedTxs);
  const visibleTxs = filterVisibleTransactions(merged, uid, wallets);

  const context = buildMuseContext({
    transactions: visibleTxs,
    wallets,
    categories,
    month: targetMonth,
    year: targetYear,
  });

  return { status: 200, body: { ok: true, ...context } };
}

async function handleCreateTransaction(db, uid, req, options = {}) {
  const { retryDelayMs = DEFAULT_RETRY_DELAY_MS } = options;
  const parsedBody = parseBody(req);
  if (!parsedBody.ok) {
    return { status: 400, body: { ok: false, error: parsedBody.error } };
  }

  const { activeGroupId, allGroupWallets, categories } = await loadUserWorkspace(db, uid, { retryDelayMs });

  const validation = validateMuseTransaction(parsedBody.value, {
    uid,
    groupId: activeGroupId,
    wallets: allGroupWallets,
    categories,
  });

  if (!validation.ok) {
    return { status: 400, body: { ok: false, error: validation.error } };
  }

  const { payload, wallet } = validation;
  const docRef = await db.collection('transactions').add(payload);

  const typeLabel = payload.type === 'income' ? 'Entrada' : 'Despesa';
  const message = `${typeLabel} registrada: "${payload.desc}" de ${formatBrl(payload.val)} em ${payload.cat} (Carteira ${wallet.name}).`;

  return {
    status: 201,
    body: {
      ok: true,
      message,
      transaction: {
        id: docRef.id,
        ...payload,
      },
    },
  };
}

async function handleDeleteTransaction(db, uid, query, req, options = {}) {
  const { retryDelayMs = DEFAULT_RETRY_DELAY_MS } = options;
  const parsedBody = parseBody(req);
  const body = parsedBody.ok ? parsedBody.value : {};

  const rawId = query.id ?? body.id;
  const rawLast = query.last ?? body.last;
  const isLast = rawLast === true || String(rawLast || '').trim().toLowerCase() === 'true' || String(rawLast || '').trim() === '1';

  if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
    const id = String(rawId).trim();
    if (id === '.' || id === '..' || id.includes('/') || id.length > 128) {
      return { status: 400, body: { ok: false, error: 'ID de lançamento inválido.' } };
    }

    const docRef = db.collection('transactions').doc(id);
    const snap = await withRetry(() => docRef.get(), 1, retryDelayMs);
    if (!snap.exists) {
      return { status: 404, body: { ok: false, error: 'Lançamento não encontrado.' } };
    }

    const data = snap.data() || {};
    if (data.uid !== uid) {
      return {
        status: 403,
        body: { ok: false, error: 'Você não tem permissão para excluir este lançamento.' },
      };
    }

    await docRef.delete();

    return {
      status: 200,
      body: {
        ok: true,
        message: `Lançamento "${data.desc || id}" (${formatBrl(data.val)}) excluído com sucesso.`,
        deleted: {
          id: snap.id,
          desc: data.desc || '',
          val: Number(data.val) || 0,
          type: data.type || 'expense',
          cat: data.cat || 'Outros',
          walletId: data.walletId || PERSONAL_WALLET_ID,
          date: data.date || '',
        },
      },
    };
  }

  if (isLast) {
    const last30DaysIso = new Date(Date.now() - UNDO_LOOKBACK_MS).toISOString();
    let snap = null;
    try {
      snap = await withRetry(
        () => db.collection('transactions')
          .where('uid', '==', uid)
          .where('date', '>=', last30DaysIso)
          .get(),
        1,
        retryDelayMs,
      );
    } catch (err) {
      if (!isFailedPreconditionError(err)) throw err;
    }

    const extractCandidates = (querySnap) => {
      const docs = Array.isArray(querySnap?.docs) ? querySnap.docs : [];
      if (!querySnap || querySnap.empty === true || docs.length === 0) return [];
      return docs
        .map((d) => ({ ref: d.ref, id: d.id, data: d.data() || {} }))
        .filter((item) => item.data.uid === uid && (item.data.type === 'income' || item.data.type === 'expense'))
        .sort((a, b) => String(b.data.date || '').localeCompare(String(a.data.date || '')));
    };

    let candidates = extractCandidates(snap);

    if (candidates.length === 0) {
      const fallbackSnap = await withRetry(
        () => db.collection('transactions')
          .where('uid', '==', uid)
          .get(),
        1,
        retryDelayMs,
      );
      candidates = extractCandidates(fallbackSnap);
    }

    if (candidates.length === 0) {
      return {
        status: 404,
        body: { ok: false, error: 'Nenhum lançamento encontrado para desfazer.' },
      };
    }

    const latest = candidates[0];
    await latest.ref.delete();

    return {
      status: 200,
      body: {
        ok: true,
        message: `Último lançamento desfeito: "${latest.data.desc || latest.id}" (${formatBrl(latest.data.val)}).`,
        deleted: {
          id: latest.id,
          desc: latest.data.desc || '',
          val: Number(latest.data.val) || 0,
          type: latest.data.type,
          cat: latest.data.cat || 'Outros',
          walletId: latest.data.walletId || PERSONAL_WALLET_ID,
          date: latest.data.date || '',
        },
      },
    };
  }

  return {
    status: 400,
    body: {
      ok: false,
      error: 'Informe o parâmetro "id" do lançamento ou "last=true" para desfazer o último.',
    },
  };
}

export function createMuseHandler({
  getDb: resolveDb = getDb,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
} = {}) {
  return async function handler(req, res) {
    setCommonHeaders(res);

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    const query = getQueryParams(req);

    if (req.method === 'GET' && String(query.action || '').trim().toLowerCase() === 'openapi') {
      const baseUrl = deriveBaseUrl(req);
      res.status(200).json(buildOpenApiSpec(baseUrl));
      return;
    }

    if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
      res.status(405).json({ ok: false, error: 'Método não permitido. Use GET, POST ou DELETE.' });
      return;
    }

    try {
      let db = null;
      const ensureDb = () => {
        if (!db) db = resolveDb();
        return db;
      };

      let resolvedTokenRecord = null;
      const lookupTokenHash = async (tokenHash) => {
        const cached = getCached(tokenCache, tokenHash);
        if (cached !== undefined) {
          resolvedTokenRecord = cached;
          return cached;
        }
        const snap = await withRetry(
          () => ensureDb().collection('apiTokens').doc(tokenHash).get(),
          1,
          retryDelayMs,
        );
        if (!snap.exists) return null;
        const data = snap.data() || null;
        if (data && typeof data === 'object' && typeof data.uid === 'string' && data.uid.trim()) {
          setCached(tokenCache, tokenHash, data, CACHE_TTL_MS);
          resolvedTokenRecord = data;
        }
        return data;
      };

      const auth = await resolveAuthenticatedUid(req.headers?.authorization, {
        env: process.env,
        lookupTokenHash,
      });
      if (!auth.ok) {
        res.status(auth.status).json({ ok: false, error: auth.error });
        return;
      }

      const firestore = ensureDb();
      const touchPromise = auth.source === 'firestore' && auth.tokenHash
        ? touchApiToken(firestore, auth.tokenHash, resolvedTokenRecord?.lastUsedAt)
        : Promise.resolve();

      let result;
      try {
        const actionOptions = { retryDelayMs };
        const actionPromise = req.method === 'GET'
          ? handleGetContext(firestore, auth.uid, query, actionOptions)
          : req.method === 'POST'
            ? handleCreateTransaction(firestore, auth.uid, req, actionOptions)
            : handleDeleteTransaction(firestore, auth.uid, query, req, actionOptions);

        [result] = await Promise.all([actionPromise, touchPromise]);
      } finally {
        await touchPromise;
      }

      res.status(result.status).json(result.body);
    } catch (err) {
      console.error('[api/muse]', {
        method: req.method,
        action: query.action,
        code: err?.code,
        name: err?.name,
        message: err?.message,
      });
      if (isQuotaExceededError(err)) {
        res.status(429).json(QUOTA_EXCEEDED_BODY);
        return;
      }
      res.status(500).json({ ok: false, error: 'Erro interno ao processar a solicitação.' });
    }
  };
}

export default createMuseHandler();
