export const DEFAULT_PUBLIC_ORIGIN = 'https://controlfin1.vercel.app';

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Gera um token pessoal de API no formato `fc_<43 chars base64url>` (32 bytes aleatórios).
 * Compatível com navegadores modernos e Node 22+ via Web Crypto API (zero imports `node:*`).
 */
export function generateApiToken() {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error('Web Crypto API indisponível neste ambiente.');
  }
  const bytes = new Uint8Array(32);
  cryptoApi.getRandomValues(bytes);
  return `fc_${bytesToBase64Url(bytes)}`;
}

/**
 * Calcula o digest SHA-256 em hexadecimal minúsculo (64 caracteres) usando Web Crypto Subtle API.
 */
export async function sha256Hex(text) {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle?.digest) {
    throw new Error('Web Crypto Subtle API indisponível (acesse via HTTPS ou localhost).');
  }
  const encoded = new TextEncoder().encode(String(text ?? ''));
  const buffer = await cryptoApi.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Retorna um prefixo mascarado seguro para exibição (ex.: `fc_a8f2c...91b4`, máx. 32 chars).
 */
export function formatTokenPrefix(rawToken) {
  const value = String(rawToken || '').trim();
  if (!value) return 'fc_...';
  if (value.length <= 15) return value.slice(0, 32);
  return `${value.slice(0, 8)}...${value.slice(-4)}`.slice(0, 32);
}

/**
 * Resolve a URL base pública HTTPS para o Meta Muse.
 * Quando executado em localhost/127.0.0.1 ou HTTP, usa a URL de produção por padrão.
 */
export function resolvePublicBaseUrl(origin) {
  const raw = String(origin || '').trim();
  if (!raw) return DEFAULT_PUBLIC_ORIGIN;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || host === '0.0.0.0'
      || host.endsWith('.local');
    if (isLocal || parsed.protocol !== 'https:') {
      return DEFAULT_PUBLIC_ORIGIN;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_PUBLIC_ORIGIN;
  }
}

/**
 * Monta o prompt em português pronto para colar no Meta Muse apontando para o OpenAPI do FinControl.
 */
export function buildMuseSetupPrompt(origin) {
  const baseUrl = resolvePublicBaseUrl(origin);
  const openApiUrl = `${baseUrl}/api/muse?action=openapi`;

  return [
    'Quero conectar minha conta do FinControl ao Meta Muse usando a especificação OpenAPI abaixo:',
    openApiUrl,
    '',
    'Configurações e regras obrigatórias:',
    '1. Autenticação: use Bearer Token (header Authorization: Bearer <chave>) salvando minha chave pessoal EXCLUSIVAMENTE no Secure Credentials Store do Meta Muse. Nunca guarde nem repita a chave no chat ou na memória comum.',
    '2. Lançamentos pelo WhatsApp: quando eu descrever um gasto ou entrada (ex.: "Gastei 45,90 no mercado hoje" ou "Recebi 1500 de salário"), consulte meu contexto para escolher a categoria e carteira adequadas, registre na API do FinControl e confirme valor, categoria, carteira e data.',
    '3. Consultas e resumos: quando eu perguntar meu saldo, gastos do mês ou extrato (ex.: "Qual meu resumo do mês?"), consulte a API do FinControl e responda de forma clara em português (R$).',
    '4. Segurança em exclusões: antes de apagar qualquer lançamento, sempre peça minha confirmação explícita.',
    '',
    'Pode configurar a integração com essa OpenAPI agora e solicitar minha chave pelo Secure Credentials Store.',
  ].join('\n');
}
