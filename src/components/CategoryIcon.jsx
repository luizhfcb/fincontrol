import { useApp } from '../context/AppContext.jsx';
import './CategoryIcon.css';
import Icon from './Icon.jsx';

/** Paleta sólida refinada com alto contraste para ícones brancos (estilo Apple Card). */
export const CURATED_CATEGORY_COLORS = {
  Alimentação: '#059669',
  Transporte: '#0284C7',
  Saúde: '#EA580C',
  Lazer: '#7C3AED',
  Casa: '#DB2777',
  Trabalho: '#D97706',
  Assinaturas: '#4F46E5',
  'Despesa Fixa': '#E11D48',
  Combustível: '#B45309',
  Manutenção: '#4338CA',
  Fornecedor: '#15803D',
  'Venda de Água': '#0891B2',
  Entrega: '#2563EB',
  Outros: '#0D9488',
};

const PALETTE = [
  '#4F46E5', '#059669', '#0284C7', '#D97706',
  '#E11D48', '#7C3AED', '#0D9488', '#EA580C',
  '#2563EB', '#DB2777', '#0891B2', '#9333EA',
];

export const CATEGORY_ICON_CHOICES = [
  { key: '', label: 'Auto' },
  { key: 'utensils', label: 'Alimentação' },
  { key: 'car', label: 'Carro' },
  { key: 'truck', label: 'Caminhão' },
  { key: 'fuel', label: 'Combustível' },
  { key: 'wrench', label: 'Manutenção' },
  { key: 'home', label: 'Casa' },
  { key: 'heart', label: 'Saúde' },
  { key: 'gamepad', label: 'Lazer' },
  { key: 'briefcase', label: 'Trabalho' },
  { key: 'creditCard', label: 'Assinatura' },
  { key: 'receipt', label: 'Conta fixa' },
  { key: 'droplet', label: 'Água' },
  { key: 'box', label: 'Estoque' },
  { key: 'wallet', label: 'Financeiro' },
  { key: 'target', label: 'Meta' },
  { key: 'sparkles', label: 'Extras' },
];

function fold(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

const FIXED_LOWER = Object.fromEntries(
  Object.entries(CURATED_CATEGORY_COLORS).map(([k, v]) => [fold(k), v]),
);

/** Garante que cores hex explícitas muito claras escureçam para preservar contraste com ícone branco. */
function ensureWhiteIconContrast(color, fallback) {
  if (!color || typeof color !== 'string') return fallback;
  const hex = color.trim();
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) return hex;
  const int = parseInt(match[1], 16);
  const r = (int >> 16) & 255;
  const g = (int >> 8) & 255;
  const b = int & 255;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  if (lum <= 0.56) return hex;
  const scale = 0.68;
  const toHex = (v) => Math.round(v * scale).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** Cor estável por categoria (mapa refinado ou hash consistente para personalizadas). */
export function getCategoryColor(name, type) {
  const key = fold(name);
  if (FIXED_LOWER[key]) return FIXED_LOWER[key];
  if (!key) return type === 'income' ? '#059669' : '#0284C7';
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

/** Mapeamento semântico de categoria para ícone vetorial (null se não houver correspondência). */
export function getCategoryIconName(name, explicitIcon) {
  if (explicitIcon) return explicitIcon;
  const k = fold(name);
  if (/aliment|mercad|almoc|jant|lanch|cafe|restaur|comid|padar|supermerc/.test(k)) return 'utensils';
  if (/caminha|entreg|frete|carga/.test(k)) return 'truck';
  if (/combust|gasolin|etanol|diesel|posto|abastec/.test(k)) return 'fuel';
  if (/motor|manutenc|oficin|peca|mecan|repar|consert/.test(k)) return 'wrench';
  if (/transport|uber|carro|moto|onibus|passag|estacion|pedag/.test(k)) return 'car';
  if (/saud|farmac|medic|hospit|dentist|exame|academia|clinic/.test(k)) return 'heart';
  if (/lazer|cinem|jogo|viag|fest|show|bar|passei|entret/.test(k)) return 'gamepad';
  if (/casa|alugu|luz|energ|internet|condomin|morad|imovel/.test(k)) return 'home';
  if (/trabalh|salar|freel|vend|rend|comiss|empres|client/.test(k)) return 'briefcase';
  if (/assinat|stream|spotif|netfl|prime|cartao|fatura/.test(k)) return 'creditCard';
  if (/fixa|conta|bolet|impost|taxa|tribut/.test(k)) return 'receipt';
  if (/agua|bebid|galao/.test(k)) return 'droplet';
  if (/forneced|estoqu|outro|divers/.test(k)) return 'box';
  if (/invest|poupanc|reserv|banco|meta/.test(k)) return 'wallet';
  return null;
}

/** Monograma limpo (1–2 letras) para categorias customizadas sem ícone definido. */
function getMonogram(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '•';
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return words[0].slice(0, 2).toUpperCase();
}

/**
 * Badge squircle sólido estilo Apple Card para categorias.
 * Fundo saturado curado com ícone vetorial branco nítido ou monograma tipográfico.
 */
export default function CategoryBadge({ cat, type, icon, color, size = 'md' }) {
  const ctx = useApp();
  const savedIcon = icon || ctx?.modules?.categories?.find(
    (c) => fold(c.name) === fold(cat),
  )?.icon;

  const baseColor = getCategoryColor(cat, type);
  const resolvedColor = color ? ensureWhiteIconContrast(color, baseColor) : baseColor;
  const iconName = getCategoryIconName(cat, savedIcon);
  const px = size === 'sm' ? 14 : size === 'xs' ? 12 : 18;

  return (
    <span
      className={`cat-badge cat-badge-solid cat-badge-${size}`}
      style={{ backgroundColor: resolvedColor }}
      aria-hidden="true"
    >
      {iconName ? (
        <Icon name={iconName} size={px} />
      ) : (
        <span className="cat-monogram">{getMonogram(cat)}</span>
      )}
    </span>
  );
}
