import { createHash, timingSafeEqual } from 'node:crypto';
import { DEFAULT_CATEGORIES, MONTHS } from './constants.js';
import { transactionDateFields } from './dates.js';
import { PERSONAL_WALLET_ID, visibleWalletsForUser } from './family.js';
import { parseLocalDateInput } from './local-date.mjs';
import { parsePtBrNumber } from './parse-number.mjs';

const MAX_TRANSACTION_VALUE = 100_000_000;
const MAX_DESC_LENGTH = 120;
const MAX_CATEGORY_LENGTH = 40;
const DEFAULT_BASE_URL = 'https://controlfin1.vercel.app';
const SAO_PAULO_TZ = 'America/Sao_Paulo';

const INCOME_TYPES = new Set(['income', 'entrada', 'receita', 'ganho']);
const EXPENSE_TYPES = new Set(['expense', 'despesa', 'gasto', 'saida']);

const DEFAULT_INCOME_CATEGORY = 'Trabalho';
const DEFAULT_EXPENSE_CATEGORY = 'Outros';

/**
 * Normaliza texto para comparação sem diferenciar maiúsculas/minúsculas ou acentos.
 */
export function normalizeKey(value) {
  return String(value ?? '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function roundCurrency(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function sha256Digest(str) {
  return createHash('sha256').update(String(str), 'utf8').digest();
}

function safeTokenEqual(provided, expected) {
  const a = sha256Digest(provided);
  const b = sha256Digest(expected);
  return timingSafeEqual(a, b) && provided.length === expected.length;
}

/**
 * Extrai ano, mês (0-11) e dia no fuso America/Sao_Paulo para evitar virada
 * incorreta de dia/mês em servidores serverless que rodam em UTC.
 */
export function getSaoPauloCalendarDate(date = new Date()) {
  const ref = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SAO_PAULO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(ref);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const year = Number(map.year);
  const month = Number(map.month); // 1-12
  const day = Number(map.day);
  return {
    year,
    month,
    monthIndex: month - 1, // 0-11 (compatível com Firestore / Date.getMonth)
    day,
    ymd: `${map.year}-${map.month}-${map.day}`,
  };
}

/**
 * Faz o parse de FIREBASE_SERVICE_ACCOUNT_JSON aceitando JSON puro ou Base64,
 * normalizando quebras de linha escapadas (\\n) em private_key.
 */
export function parseServiceAccount(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON não configurada.');
  }

  const trimmed = raw.trim();
  let parsed = null;

  try {
    parsed = JSON.parse(trimmed);
  } catch {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
      parsed = JSON.parse(decoded);
    } catch {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON inválida (esperado JSON ou Base64 válido).');
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON deve ser um objeto JSON.');
  }

  const { project_id: projectId, client_email: clientEmail, private_key: privateKey } = parsed;
  if (
    typeof projectId !== 'string' || !projectId.trim()
    || typeof clientEmail !== 'string' || !clientEmail.trim()
    || typeof privateKey !== 'string' || !privateKey.trim()
  ) {
    throw new Error('Service account incompleta: project_id, client_email e private_key são obrigatórios.');
  }

  return {
    ...parsed,
    private_key: privateKey.replace(/\\n/g, '\n'),
  };
}

/**
 * Extrai o token bruto de um cabeçalho `Authorization: Bearer <token>`.
 * Retorna a string do token sem espaços extras ou `null` se ausente/malformado.
 */
export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

/**
 * Calcula o hash SHA-256 em hexadecimal minúsculo (64 caracteres) de um token de API.
 * Usado como ID do documento na coleção `apiTokens/{tokenHash}` no Firestore.
 */
export function hashApiToken(rawToken) {
  if (typeof rawToken !== 'string' || !rawToken.trim()) {
    throw new Error('Token inválido para geração de hash.');
  }
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function parseStaticEnvTokens(env = {}) {
  const tokenMap = [];

  const rawUsers = typeof env?.FINCONTROL_MUSE_USERS === 'string'
    ? env.FINCONTROL_MUSE_USERS.trim()
    : '';

  if (rawUsers) {
    let parsedUsers;
    try {
      parsedUsers = JSON.parse(rawUsers);
    } catch {
      return { ok: false, status: 500, error: 'Configuração FINCONTROL_MUSE_USERS inválida.' };
    }
    if (!parsedUsers || typeof parsedUsers !== 'object' || Array.isArray(parsedUsers)) {
      return { ok: false, status: 500, error: 'Configuração FINCONTROL_MUSE_USERS deve ser um objeto JSON.' };
    }
    for (const [token, uid] of Object.entries(parsedUsers)) {
      const cleanToken = String(token || '').trim();
      const cleanUid = typeof uid === 'string' ? uid.trim() : '';
      if (cleanToken && cleanUid) {
        tokenMap.push([cleanToken, cleanUid]);
      }
    }
  }

  const singleToken = typeof env?.FINCONTROL_MUSE_TOKEN === 'string' ? env.FINCONTROL_MUSE_TOKEN.trim() : '';
  const singleUid = typeof env?.FINCONTROL_USER_UID === 'string' ? env.FINCONTROL_USER_UID.trim() : '';
  if (singleToken && singleUid) {
    tokenMap.push([singleToken, singleUid]);
  }

  return { ok: true, tokenMap };
}

function matchStaticEnvToken(providedToken, tokenMap) {
  let matchedUid = null;
  for (const [expectedToken, uid] of tokenMap) {
    if (safeTokenEqual(providedToken, expectedToken)) {
      matchedUid = uid;
    }
  }
  return matchedUid;
}

/**
 * Autentica requisições via Authorization: Bearer <token> usando timingSafeEqual.
 * Suporta fallback estático por variável de ambiente: modo usuário único
 * (FINCONTROL_MUSE_TOKEN + FINCONTROL_USER_UID) e modo multi-usuário (FINCONTROL_MUSE_USERS).
 */
export function authenticateRequest(authHeader, env = {}) {
  const parsed = parseStaticEnvTokens(env);
  if (!parsed.ok) return parsed;

  if (parsed.tokenMap.length === 0) {
    return {
      ok: false,
      status: 500,
      error: 'Autenticação Muse não configurada no servidor.',
    };
  }

  if (typeof authHeader !== 'string') {
    return { ok: false, status: 401, error: 'Cabeçalho Authorization ausente.' };
  }

  const providedToken = extractBearerToken(authHeader);
  if (!providedToken) {
    return { ok: false, status: 401, error: 'Token Bearer ausente ou malformado.' };
  }

  const matchedUid = matchStaticEnvToken(providedToken, parsed.tokenMap);
  if (!matchedUid) {
    return { ok: false, status: 401, error: 'Token de autenticação inválido.' };
  }

  return { ok: true, uid: matchedUid };
}

/**
 * Resolve o UID autenticado para requisições da API Muse:
 * 1. Verifica cabeçalho Bearer.
 * 2. Se houver variáveis estáticas configuradas e o token bater (timing-safe), retorna source: 'env'.
 * 3. Caso contrário, calcula SHA-256 do token e consulta `lookupTokenHash(tokenHash)` (Firestore `apiTokens/{tokenHash}`).
 */
export async function resolveAuthenticatedUid(authHeader, { env = {}, lookupTokenHash } = {}) {
  const parsed = parseStaticEnvTokens(env);
  if (!parsed.ok) return parsed;

  const hasStaticEnv = parsed.tokenMap.length > 0;
  const hasLookup = typeof lookupTokenHash === 'function';

  if (!hasStaticEnv && !hasLookup) {
    return {
      ok: false,
      status: 500,
      error: 'Autenticação Muse não configurada no servidor.',
    };
  }

  if (typeof authHeader !== 'string') {
    return { ok: false, status: 401, error: 'Cabeçalho Authorization ausente.' };
  }

  const providedToken = extractBearerToken(authHeader);
  if (!providedToken) {
    return { ok: false, status: 401, error: 'Token Bearer ausente ou malformado.' };
  }

  if (hasStaticEnv) {
    const matchedUid = matchStaticEnvToken(providedToken, parsed.tokenMap);
    if (matchedUid) {
      return { ok: true, uid: matchedUid, source: 'env' };
    }
  }

  if (!hasLookup) {
    return { ok: false, status: 401, error: 'Token de autenticação inválido ou revogado.' };
  }

  const tokenHash = hashApiToken(providedToken);
  const record = await lookupTokenHash(tokenHash);
  const resolvedUid = record && typeof record === 'object' && typeof record.uid === 'string'
    ? record.uid.trim()
    : '';

  if (resolvedUid) {
    return { ok: true, uid: resolvedUid, tokenHash, source: 'firestore' };
  }

  return { ok: false, status: 401, error: 'Token de autenticação inválido ou revogado.' };
}

/**
 * Normaliza o tipo de lançamento aceitando sinônimos em inglês e português (com ou sem acento).
 */
export function normalizeType(rawType) {
  const key = normalizeKey(rawType);
  if (!key) return null;
  if (INCOME_TYPES.has(key)) return 'income';
  if (EXPENSE_TYPES.has(key)) return 'expense';
  return null;
}

/**
 * Mescla as categorias do usuário (modules/{uid}) com DEFAULT_CATEGORIES sem duplicatas.
 */
export function mergeCategories(userCategories = []) {
  const merged = [];
  const seen = new Set();

  const addItem = (item) => {
    if (!item || typeof item.name !== 'string') return;
    const name = item.name.trim();
    if (!name) return;
    const type = item.type === 'income' ? 'income' : 'expense';
    const key = `${normalizeKey(name)}:${type}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ name, type });
  };

  if (Array.isArray(userCategories)) {
    for (const c of userCategories) addItem(c);
  }
  for (const c of DEFAULT_CATEGORIES) addItem(c);

  return merged;
}

/**
 * Resolve a categoria do lançamento de forma case/accent-insensitive a partir das
 * categorias do usuário mescladas com DEFAULT_CATEGORIES.
 * Aceita nome personalizado válido ou faz fallback para 'Trabalho' (income) / 'Outros' (expense).
 */
export function resolveCategory(rawCat, type = 'expense', categories = []) {
  const normalizedType = normalizeType(type) || 'expense';
  const fallback = normalizedType === 'income' ? DEFAULT_INCOME_CATEGORY : DEFAULT_EXPENSE_CATEGORY;

  if (typeof rawCat !== 'string') return fallback;
  const trimmed = rawCat.trim();
  if (!trimmed) return fallback;

  const merged = mergeCategories(categories);
  const candidates = [
    ...merged,
    { name: DEFAULT_INCOME_CATEGORY, type: 'income' },
  ];

  const targetKey = normalizeKey(trimmed);
  const exactTypeMatch = candidates.find(
    (c) => normalizeKey(c.name) === targetKey && c.type === normalizedType,
  );
  if (exactTypeMatch) return exactTypeMatch.name;

  const anyTypeMatch = candidates.find((c) => normalizeKey(c.name) === targetKey);
  if (anyTypeMatch) return anyTypeMatch.name;

  return trimmed.slice(0, MAX_CATEGORY_LENGTH);
}

/**
 * Resolve a carteira visível para o usuário (por id ou nome, case/accent-insensitive).
 * Quando omitida, usa a carteira Pessoal (w-pessoal). Rejeita carteiras inexistentes ou sem permissão.
 */
export function resolveWallet(rawWallet, wallets = [], uid) {
  const baseWallets = Array.isArray(wallets) && wallets.length > 0
    ? wallets
    : [{ id: PERSONAL_WALLET_ID, name: 'Pessoal', shared: false, memberIds: uid ? [uid] : [] }];

  const visible = visibleWalletsForUser(baseWallets, uid);

  const defaultPersonal = visible.find((w) => w.id === PERSONAL_WALLET_ID)
    || { id: PERSONAL_WALLET_ID, name: 'Pessoal', shared: false, memberIds: uid ? [uid] : [] };

  if (rawWallet === null || rawWallet === undefined || String(rawWallet).trim() === '') {
    return { ok: true, wallet: defaultPersonal };
  }

  const trimmed = String(rawWallet).trim();
  const key = normalizeKey(trimmed);

  const match = visible.find(
    (w) => normalizeKey(w.id) === key || normalizeKey(w.name) === key,
  );
  if (match) {
    return { ok: true, wallet: match };
  }

  const availableList = visible.map((w) => `${w.name} (${w.id})`).join(', ') || `Pessoal (${PERSONAL_WALLET_ID})`;
  return {
    ok: false,
    error: `Carteira "${trimmed}" não encontrada ou sem permissão. Carteiras disponíveis: ${availableList}.`,
  };
}

/**
 * Valida o payload recebido da API Muse e constrói o documento de transação
 * 100% compatível com o schema do Firestore usado em firebaseApi.js.
 */
export function validateMuseTransaction(body, { uid, groupId = null, wallets = [], categories = [], now = new Date() } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Corpo da requisição inválido. Envie um objeto JSON.' };
  }
  if (!uid || typeof uid !== 'string') {
    return { ok: false, error: 'Usuário não autenticado.' };
  }

  const type = normalizeType(body.type);
  if (!type) {
    return {
      ok: false,
      error: 'Tipo inválido. Use "expense" (despesa/gasto/saída) ou "income" (entrada/receita/ganho).',
    };
  }

  const val = parsePtBrNumber(body.val);
  if (!Number.isFinite(val) || val <= 0 || val > MAX_TRANSACTION_VALUE) {
    return {
      ok: false,
      error: `Valor inválido. Informe um número maior que 0 e até ${MAX_TRANSACTION_VALUE}.`,
    };
  }

  if (typeof body.desc !== 'string') {
    return { ok: false, error: 'Descrição obrigatória (texto de 1 a 120 caracteres).' };
  }
  const desc = body.desc.trim();
  if (!desc || desc.length > MAX_DESC_LENGTH) {
    return { ok: false, error: `Descrição obrigatória (entre 1 e ${MAX_DESC_LENGTH} caracteres).` };
  }

  const walletResult = resolveWallet(body.wallet ?? body.walletId, wallets, uid);
  if (!walletResult.ok) {
    return { ok: false, error: walletResult.error };
  }
  const targetWallet = walletResult.wallet;

  const refNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  let dateFields;

  const hasExplicitDate = body.date !== undefined && body.date !== null && String(body.date).trim() !== '';
  if (hasExplicitDate) {
    if (typeof body.date !== 'string') {
      return { ok: false, error: 'Data inválida. Use o formato AAAA-MM-DD (ex.: 2026-04-15).' };
    }
    const safeNoon = new Date(2000, 0, 1, 12, 0, 0, 0);
    const parsedDate = parseLocalDateInput(body.date.trim(), safeNoon);
    if (!parsedDate) {
      return { ok: false, error: 'Data inválida. Use o formato AAAA-MM-DD com uma data existente.' };
    }
    dateFields = transactionDateFields(parsedDate);
  } else {
    const sp = getSaoPauloCalendarDate(refNow);
    dateFields = {
      ...transactionDateFields(refNow),
      month: sp.monthIndex,
      year: sp.year,
    };
  }

  const cat = resolveCategory(body.cat, type, categories);
  const resolvedGroupId = targetWallet.shared ? (groupId || uid) : null;

  const payload = {
    uid,
    desc,
    val,
    type,
    cat,
    walletId: targetWallet.id || PERSONAL_WALLET_ID,
    groupId: resolvedGroupId,
    ...dateFields,
  };

  return {
    ok: true,
    payload,
    wallet: targetWallet,
  };
}

/**
 * Monta o contexto resumido (carteiras, categorias, resumo do mês e últimos 10 lançamentos)
 * para o Meta Muse consultar antes de lançar ou responder dúvidas financeiras.
 *
 * `month` segue a convenção humana 1-12 (1 = Janeiro, 12 = Dezembro).
 */
export function buildMuseContext({
  transactions = [],
  wallets = [],
  categories = [],
  month,
  year,
  now = new Date(),
} = {}) {
  const sp = getSaoPauloCalendarDate(now);
  const resolvedMonth = Number.isInteger(month) && month >= 1 && month <= 12 ? month : sp.month;
  const resolvedYear = Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : sp.year;
  const monthIndex = resolvedMonth - 1;

  const periodTxs = (Array.isArray(transactions) ? transactions : []).filter((tx) => {
    if (!tx || (tx.type !== 'income' && tx.type !== 'expense')) return false;
    if (typeof tx.month === 'number' && typeof tx.year === 'number') {
      return tx.month === monthIndex && tx.year === resolvedYear;
    }
    if (tx.date) {
      const txSp = getSaoPauloCalendarDate(new Date(tx.date));
      return txSp.monthIndex === monthIndex && txSp.year === resolvedYear;
    }
    return false;
  });

  let income = 0;
  let expense = 0;
  const expenseByCat = new Map();

  for (const tx of periodTxs) {
    const amount = Number(tx.val) || 0;
    if (tx.type === 'income') {
      income += amount;
    } else if (tx.type === 'expense') {
      expense += amount;
      const catName = tx.cat || DEFAULT_EXPENSE_CATEGORY;
      expenseByCat.set(catName, (expenseByCat.get(catName) || 0) + amount);
    }
  }

  const topCategories = [...expenseByCat.entries()]
    .map(([cat, total]) => ({
      cat,
      total: roundCurrency(total),
      percent: expense > 0 ? Math.round((total / expense) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 5);

  const recentTransactions = [...periodTxs]
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, 10)
    .map((tx) => ({
      id: tx.id,
      desc: tx.desc || '',
      val: roundCurrency(tx.val),
      type: tx.type,
      cat: tx.cat || DEFAULT_EXPENSE_CATEGORY,
      walletId: tx.walletId || PERSONAL_WALLET_ID,
      date: tx.date || '',
    }));

  const normalizedWallets = (Array.isArray(wallets) && wallets.length > 0
    ? wallets
    : [{ id: PERSONAL_WALLET_ID, name: 'Pessoal', shared: false }]
  ).map((w) => ({
    id: w.id,
    name: w.name,
    shared: Boolean(w.shared),
  }));

  const normalizedCategories = mergeCategories(categories);

  return {
    month: resolvedMonth,
    year: resolvedYear,
    monthName: MONTHS[monthIndex] || '',
    wallets: normalizedWallets,
    categories: normalizedCategories,
    summary: {
      income: roundCurrency(income),
      expense: roundCurrency(expense),
      balance: roundCurrency(income - expense),
      count: periodTxs.length,
      topCategories,
    },
    recentTransactions,
  };
}

/**
 * Gera a especificação OpenAPI 3.1.0 para o Conector Personalizado do Meta Muse.
 */
export function buildOpenApiSpec(baseUrl = DEFAULT_BASE_URL) {
  const cleanUrl = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;

  return {
    openapi: '3.1.0',
    info: {
      title: 'FinControl Web — Meta Muse API',
      version: '1.0.0',
      description:
        'API oficial do FinControl Web para registrar entradas e despesas, consultar resumo mensal, '
        + 'carteiras disponíveis (pessoal e compartilhadas) e desfazer lançamentos via WhatsApp/Meta Muse. '
        + 'Sempre chame getContext primeiro quando tiver dúvida sobre carteiras ou categorias do usuário, '
        + 'e responda sempre em português confirmando valor, descrição, categoria, carteira e data.',
    },
    servers: [
      {
        url: cleanUrl,
        description: 'Servidor FinControl Web',
      },
    ],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Token pessoal do FinControl armazenado no Secure Credentials Store do Meta Muse.',
        },
      },
      schemas: {
        CreateTransactionRequest: {
          type: 'object',
          required: ['type', 'val', 'desc'],
          properties: {
            type: {
              type: 'string',
              enum: ['expense', 'income'],
              description: 'Tipo do lançamento: "expense" para gasto/despesa/saída ou "income" para entrada/receita/ganho.',
            },
            val: {
              type: 'number',
              exclusiveMinimum: 0,
              maximum: MAX_TRANSACTION_VALUE,
              description: 'Valor em reais (ex.: 45.90). Sempre positivo.',
            },
            desc: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_DESC_LENGTH,
              description: 'Descrição curta do lançamento (ex.: "Almoço no restaurante", "Salário").',
            },
            cat: {
              type: 'string',
              description: 'Categoria do lançamento (ex.: "Alimentação", "Transporte", "Trabalho"). Se omitida, usa padrão automático.',
            },
            wallet: {
              type: 'string',
              description: 'Nome ou ID da carteira (ex.: "Pessoal", "Casa", "w-pessoal"). Se omitida, usa a carteira Pessoal.',
            },
            date: {
              type: 'string',
              format: 'date',
              description: 'Data opcional no formato AAAA-MM-DD (ex.: "2026-04-15"). Se omitida, usa a data atual no horário de Brasília.',
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', const: false },
            error: { type: 'string' },
          },
        },
      },
    },
    paths: {
      '/api/muse': {
        get: {
          operationId: 'getContext',
          summary: 'Consultar contexto financeiro do mês (carteiras, categorias, resumo e últimos lançamentos)',
          description:
            'Retorna as carteiras visíveis do usuário, categorias configuradas, resumo financeiro do mês '
            + '(entradas, despesas, saldo e top categorias) e os 10 lançamentos mais recentes. '
            + 'Chame esta operação primeiro sempre que precisar confirmar nomes de carteiras/categorias ou responder sobre gastos do mês.',
          parameters: [
            {
              name: 'action',
              in: 'query',
              required: false,
              description: 'Use "context" (padrão) para obter o contexto financeiro.',
              schema: { type: 'string', enum: ['context'], default: 'context' },
            },
            {
              name: 'month',
              in: 'query',
              required: false,
              description: 'Mês desejado de 1 (Janeiro) a 12 (Dezembro). Padrão: mês atual em Brasília.',
              schema: { type: 'integer', minimum: 1, maximum: 12 },
            },
            {
              name: 'year',
              in: 'query',
              required: false,
              description: 'Ano com 4 dígitos (ex.: 2026). Padrão: ano atual em Brasília.',
              schema: { type: 'integer', minimum: 2000, maximum: 2100 },
            },
          ],
          responses: {
            '200': {
              description: 'Contexto financeiro retornado com sucesso.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      month: { type: 'integer' },
                      year: { type: 'integer' },
                      monthName: { type: 'string' },
                      wallets: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            id: { type: 'string' },
                            name: { type: 'string' },
                            shared: { type: 'boolean' },
                          },
                        },
                      },
                      categories: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            name: { type: 'string' },
                            type: { type: 'string', enum: ['expense', 'income'] },
                          },
                        },
                      },
                      summary: {
                        type: 'object',
                        properties: {
                          income: { type: 'number' },
                          expense: { type: 'number' },
                          balance: { type: 'number' },
                          count: { type: 'integer' },
                          topCategories: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                cat: { type: 'string' },
                                total: { type: 'number' },
                                percent: { type: 'number' },
                              },
                            },
                          },
                        },
                      },
                      recentTransactions: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            id: { type: 'string' },
                            desc: { type: 'string' },
                            val: { type: 'number' },
                            type: { type: 'string' },
                            cat: { type: 'string' },
                            walletId: { type: 'string' },
                            date: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': { description: 'Parâmetros inválidos.' },
            '401': { description: 'Token de autenticação ausente ou inválido.' },
          },
        },
        post: {
          operationId: 'createTransaction',
          summary: 'Registrar uma nova receita ou despesa no FinControl',
          description:
            'Cria um lançamento financeiro no FinControl. Se não tiver certeza da carteira ou categoria do usuário, '
            + 'chame getContext antes. Após registrar, responda em português confirmando valor, descrição, categoria, carteira e data.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateTransactionRequest' },
              },
            },
          },
          responses: {
            '201': {
              description: 'Lançamento registrado com sucesso.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      message: { type: 'string' },
                      transaction: {
                        type: 'object',
                        properties: {
                          id: { type: 'string' },
                          uid: { type: 'string' },
                          desc: { type: 'string' },
                          val: { type: 'number' },
                          type: { type: 'string' },
                          cat: { type: 'string' },
                          walletId: { type: 'string' },
                          groupId: { type: ['string', 'null'] },
                          date: { type: 'string' },
                          month: { type: 'integer' },
                          year: { type: 'integer' },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': {
              description: 'Dados inválidos ou carteira não encontrada.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '401': { description: 'Token de autenticação ausente ou inválido.' },
          },
        },
        delete: {
          operationId: 'deleteTransaction',
          summary: 'Excluir um lançamento por ID ou desfazer o último lançamento do usuário',
          description:
            'Remove um lançamento criado pelo usuário autenticado. Passe "id" (obtido em getContext) '
            + 'ou "last=true" para desfazer imediatamente o lançamento mais recente.',
          parameters: [
            {
              name: 'id',
              in: 'query',
              required: false,
              description: 'ID do lançamento a ser excluído.',
              schema: { type: 'string' },
            },
            {
              name: 'last',
              in: 'query',
              required: false,
              description: 'Defina como true para desfazer o lançamento mais recente criado pelo usuário.',
              schema: { type: 'boolean' },
            },
          ],
          responses: {
            '200': {
              description: 'Lançamento excluído com sucesso.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      message: { type: 'string' },
                      deleted: {
                        type: 'object',
                        properties: {
                          id: { type: 'string' },
                          desc: { type: 'string' },
                          val: { type: 'number' },
                          type: { type: 'string' },
                          cat: { type: 'string' },
                          walletId: { type: 'string' },
                          date: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': { description: 'Informe "id" ou "last=true".' },
            '401': { description: 'Token de autenticação ausente ou inválido.' },
            '403': { description: 'Sem permissão para excluir lançamento de outro usuário.' },
            '404': { description: 'Lançamento não encontrado.' },
          },
        },
      },
    },
  };
}
