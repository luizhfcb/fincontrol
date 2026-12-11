import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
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
  parseServiceAccount,
  resolveAuthenticatedUid,
  validateMuseTransaction,
} from '../src/core/muse-api.mjs';

const DEFAULT_BASE_URL = 'https://controlfin1.vercel.app';

function getDb() {
  const app = getApps().length
    ? getApps()[0]
    : initializeApp({
        credential: cert(parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)),
      });
  return getFirestore(app);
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

function cutoffIso(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth() - 11, 1).toISOString();
}

async function loadUserWorkspace(db, uid) {
  const modSnap = await db.collection('modules').doc(uid).get();
  const modData = modSnap.exists ? (modSnap.data() || {}) : {};
  let activeGroupId = typeof modData.activeGroupId === 'string' && modData.activeGroupId.trim()
    ? modData.activeGroupId.trim()
    : uid;
  const categories = Array.isArray(modData.categories) ? modData.categories : [];

  const groupSnap = await db.collection('groups').doc(activeGroupId).get();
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

  return {
    activeGroupId,
    group,
    allGroupWallets,
    wallets,
    categories,
  };
}

async function handleGetContext(db, uid, query, res) {
  const action = query.action !== undefined ? String(query.action).trim().toLowerCase() : 'context';
  if (action && action !== 'context') {
    res.status(400).json({ ok: false, error: 'Ação inválida. Use action=context ou action=openapi.' });
    return;
  }

  const monthCheck = parseOptionalInt(query.month, { name: 'month', min: 1, max: 12 });
  if (!monthCheck.ok) {
    res.status(400).json({ ok: false, error: monthCheck.error });
    return;
  }

  const yearCheck = parseOptionalInt(query.year, { name: 'year', min: 2000, max: 2100 });
  if (!yearCheck.ok) {
    res.status(400).json({ ok: false, error: yearCheck.error });
    return;
  }

  const { activeGroupId, wallets, categories } = await loadUserWorkspace(db, uid);
  const cutoff = cutoffIso();

  const [personalSnap, sharedSnap] = await Promise.all([
    db.collection('transactions')
      .where('uid', '==', uid)
      .where('date', '>=', cutoff)
      .get(),
    db.collection('transactions')
      .where('groupId', '==', activeGroupId)
      .get(),
  ]);

  const personalTxs = personalSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const sharedTxs = sharedSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((t) => !t.date || t.date >= cutoff);

  const merged = mergeTransactions(personalTxs, sharedTxs);
  const visibleTxs = filterVisibleTransactions(merged, uid, wallets);

  const context = buildMuseContext({
    transactions: visibleTxs,
    wallets,
    categories,
    month: monthCheck.value,
    year: yearCheck.value,
  });

  res.status(200).json({ ok: true, ...context });
}

async function handleCreateTransaction(db, uid, req, res) {
  const parsedBody = parseBody(req);
  if (!parsedBody.ok) {
    res.status(400).json({ ok: false, error: parsedBody.error });
    return;
  }

  const { activeGroupId, allGroupWallets, categories } = await loadUserWorkspace(db, uid);

  const validation = validateMuseTransaction(parsedBody.value, {
    uid,
    groupId: activeGroupId,
    wallets: allGroupWallets,
    categories,
  });

  if (!validation.ok) {
    res.status(400).json({ ok: false, error: validation.error });
    return;
  }

  const { payload, wallet } = validation;
  const docRef = await db.collection('transactions').add(payload);

  const typeLabel = payload.type === 'income' ? 'Entrada' : 'Despesa';
  const message = `${typeLabel} registrada: "${payload.desc}" de ${formatBrl(payload.val)} em ${payload.cat} (Carteira ${wallet.name}).`;

  res.status(201).json({
    ok: true,
    message,
    transaction: {
      id: docRef.id,
      ...payload,
    },
  });
}

async function handleDeleteTransaction(db, uid, query, req, res) {
  const parsedBody = parseBody(req);
  const body = parsedBody.ok ? parsedBody.value : {};

  const rawId = query.id ?? body.id;
  const rawLast = query.last ?? body.last;
  const isLast = rawLast === true || String(rawLast || '').trim().toLowerCase() === 'true' || String(rawLast || '').trim() === '1';

  if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
    const id = String(rawId).trim();
    if (id === '.' || id === '..' || id.includes('/') || id.length > 128) {
      res.status(400).json({ ok: false, error: 'ID de lançamento inválido.' });
      return;
    }

    const docRef = db.collection('transactions').doc(id);
    const snap = await docRef.get();
    if (!snap.exists) {
      res.status(404).json({ ok: false, error: 'Lançamento não encontrado.' });
      return;
    }

    const data = snap.data() || {};
    if (data.uid !== uid) {
      res.status(403).json({ ok: false, error: 'Você não tem permissão para excluir este lançamento.' });
      return;
    }

    await docRef.delete();

    res.status(200).json({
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
    });
    return;
  }

  if (isLast) {
    const snap = await db.collection('transactions')
      .where('uid', '==', uid)
      .get();

    if (snap.empty) {
      res.status(404).json({ ok: false, error: 'Nenhum lançamento encontrado para desfazer.' });
      return;
    }

    const candidates = snap.docs
      .map((d) => ({ ref: d.ref, id: d.id, data: d.data() || {} }))
      .filter((item) => item.data.uid === uid && (item.data.type === 'income' || item.data.type === 'expense'))
      .sort((a, b) => String(b.data.date || '').localeCompare(String(a.data.date || '')));

    if (candidates.length === 0) {
      res.status(404).json({ ok: false, error: 'Nenhum lançamento encontrado para desfazer.' });
      return;
    }

    const latest = candidates[0];
    await latest.ref.delete();

    res.status(200).json({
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
    });
    return;
  }

  res.status(400).json({
    ok: false,
    error: 'Informe o parâmetro "id" do lançamento ou "last=true" para desfazer o último.',
  });
}

export default async function handler(req, res) {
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
      if (!db) db = getDb();
      return db;
    };

    const lookupTokenHash = async (tokenHash) => {
      const snap = await ensureDb().collection('apiTokens').doc(tokenHash).get();
      if (!snap.exists) return null;
      return snap.data() || null;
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

    if (auth.source === 'firestore' && auth.tokenHash) {
      firestore
        .collection('apiTokens')
        .doc(auth.tokenHash)
        .update({ lastUsedAt: new Date().toISOString() })
        .catch(() => {});
    }

    if (req.method === 'GET') {
      await handleGetContext(firestore, auth.uid, query, res);
      return;
    }

    if (req.method === 'POST') {
      await handleCreateTransaction(firestore, auth.uid, req, res);
      return;
    }

    if (req.method === 'DELETE') {
      await handleDeleteTransaction(firestore, auth.uid, query, req, res);
    }
  } catch (err) {
    console.error('[api/muse]', err?.message || 'Erro inesperado');
    res.status(500).json({ ok: false, error: 'Erro interno ao processar a solicitação.' });
  }
}
