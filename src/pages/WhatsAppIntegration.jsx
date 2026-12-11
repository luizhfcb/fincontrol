import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import ConfirmDialog from '../components/ConfirmDialog.jsx';
import EmptyState from '../components/EmptyState.jsx';
import Icon from '../components/Icon.jsx';
import { useApp } from '../context/AppContext.jsx';
import {
  DEFAULT_PUBLIC_ORIGIN,
  buildMuseSetupPrompt,
  resolvePublicBaseUrl,
} from '../core/browser-token.js';
import { api } from '../services/index.js';

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

function formatDateTime(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function copyToClipboard(text) {
  if (!text) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback abaixo
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export default function WhatsAppIntegration() {
  const { user, isFirebase, toast } = useApp();
  const uid = user?.uid;

  const [tokens, setTokens] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState(null); // { id, rawToken, label }
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(null);
  const [revokingId, setRevokingId] = useState(null);

  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : DEFAULT_PUBLIC_ORIGIN;
  const publicBaseUrl = useMemo(() => resolvePublicBaseUrl(currentOrigin), [currentOrigin]);
  const setupPrompt = useMemo(() => buildMuseSetupPrompt(currentOrigin), [currentOrigin]);
  const usingFallbackOrigin = publicBaseUrl !== currentOrigin;

  const loadTokens = useCallback(async () => {
    if (!uid) {
      setTokens([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadErr('');
    try {
      const list = await api.listApiTokens(uid);
      setTokens(Array.isArray(list) ? list : []);
    } catch (ex) {
      setLoadErr(ex?.message || 'Não foi possível carregar suas chaves de conexão.');
    } finally {
      setLoading(false);
    }
  }, [uid]);

  useEffect(() => {
    loadTokens();
  }, [loadTokens]);

  const handleCreate = async (e) => {
    if (e?.preventDefault) e.preventDefault();
    if (!uid || creating) return;
    setCreating(true);
    try {
      const cleanLabel = label.trim() || 'Meta Muse / WhatsApp';
      const { rawToken, token } = await api.createApiToken(uid, cleanLabel);
      setTokens((prev) => [token, ...prev.filter((item) => item.id !== token.id)]);
      setRevealed({ id: token.id, rawToken, label: token.label });
      setCopiedKey(false);
      setLabel('');
      toast('Chave de conexão gerada!');
    } catch (ex) {
      toast(ex?.message || 'Erro ao gerar chave de conexão.', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleCopyKey = async () => {
    if (!revealed?.rawToken) return;
    const ok = await copyToClipboard(revealed.rawToken);
    if (ok) {
      setCopiedKey(true);
      toast('Chave copiada para a área de transferência!', 'info');
      setTimeout(() => setCopiedKey(false), 2200);
    } else {
      toast('Não foi possível copiar automaticamente. Selecione e copie a chave manualmente.', 'error');
    }
  };

  const handleCopyPrompt = async () => {
    const ok = await copyToClipboard(setupPrompt);
    if (ok) {
      setCopiedPrompt(true);
      toast('Prompt copiado! Cole no chat do Meta Muse.', 'info');
      setTimeout(() => setCopiedPrompt(false), 2200);
    } else {
      toast('Não foi possível copiar o prompt.', 'error');
    }
  };

  const handleRevoke = async (token) => {
    if (!token?.id) return;
    setRevokingId(token.id);
    try {
      await api.revokeApiToken(token.id);
      setTokens((prev) => prev.filter((item) => item.id !== token.id));
      if (revealed?.id === token.id) {
        setRevealed(null);
        setCopiedKey(false);
      }
      toast('Chave revogada com sucesso.', 'info');
    } catch (ex) {
      toast(ex?.message || 'Erro ao revogar chave.', 'error');
    } finally {
      setRevokingId(null);
    }
  };

  const steps = [
    {
      num: '1',
      title: 'Conecte o WhatsApp no Meta Muse',
      desc: 'Abra o Meta Muse e vincule sua conta do WhatsApp nas integrações.',
    },
    {
      num: '2',
      title: 'Cole o prompt e informe sua chave com segurança',
      desc: 'Envie o prompt abaixo no chat do Muse e salve a chave gerada ao lado somente no Secure Credentials Store.',
    },
    {
      num: '3',
      title: 'Envie gastos e consulte seu mês pelo WhatsApp',
      desc: 'Experimente mensagens como "Gastei 45,90 no mercado hoje" ou "Qual meu resumo do mês?".',
    },
  ];

  return (
    <>
      <Link to="/mais" className="back back-mobile">
        <Icon name="left" size={16} /> Voltar aos módulos
      </Link>

      {!isFirebase && (
        <section
          className="card"
          role="status"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 12,
            background: 'var(--amber-bg)',
            borderColor: 'var(--amber-border)',
          }}
        >
          <span className="ico tone-amber" style={{ width: 38, height: 38 }}>
            <Icon name="shield" size={18} />
          </span>
          <div style={{ minWidth: 0 }}>
            <b style={{ display: 'block', marginBottom: 2 }}>Modo demonstração ativo</b>
            <p className="muted tiny">
              Neste modo, as chaves de conexão são simuladas apenas no seu navegador. Para usar a integração real com WhatsApp e Meta Muse, entre com sua conta Google no aplicativo online.
            </p>
          </div>
        </section>
      )}

      <div className="grid-2">
        {/* Card 1: Sua chave de conexão */}
        <section className="card">
          <div className="card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className="ico tone-green">
                <Icon name="shield" />
              </span>
              <div style={{ minWidth: 0 }}>
                <h3>Sua chave de conexão</h3>
                <small className="muted">Acesso pessoal e isolado à sua conta FinControl</small>
              </div>
            </div>
            {!loading && (
              <span
                className={`badge ${tokens.length > 0 ? 'good' : 'neutral'} num`}
                style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
              >
                {tokens.length} {tokens.length === 1 ? 'ativa' : 'ativas'}
              </span>
            )}
          </div>

          <form onSubmit={handleCreate} style={{ marginTop: 14 }}>
            <div className="field">
              <label htmlFor="muse-token-label">Identificação da chave (opcional)</label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  id="muse-token-label"
                  className="input"
                  style={{ flex: '1 1 200px' }}
                  maxLength={60}
                  placeholder="Ex.: Meta Muse / WhatsApp"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <button type="submit" className="btn" disabled={creating || !uid}>
                  <Icon name="plus" size={17} />
                  {creating
                    ? 'Gerando...'
                    : (tokens.length > 0 ? 'Gerar nova chave' : 'Gerar chave de conexão')}
                </button>
              </div>
            </div>
          </form>

          {revealed && (
            <div
              role="region"
              aria-label="Chave recém-gerada"
              style={{
                marginTop: 12,
                marginBottom: 16,
                padding: 14,
                borderRadius: 14,
                background: 'var(--green-bg)',
                border: '1px solid var(--green-border)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                <span className="badge good">Nova chave gerada</span>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    setRevealed(null);
                    setCopiedKey(false);
                  }}
                >
                  Ocultar
                </button>
              </div>

              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--input-bg)',
                  border: '1px solid var(--border-strong)',
                  fontFamily: MONO_FONT,
                  fontSize: 13,
                  lineHeight: 1.45,
                  wordBreak: 'break-all',
                  userSelect: 'all',
                  color: 'var(--text)',
                }}
              >
                {revealed.rawToken}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
                <p className="warn-txt tiny" style={{ flex: '1 1 220px', fontWeight: 500 }}>
                  Esta chave aparece apenas agora. Salve-a no Secure Credentials Store do Meta Muse.
                </p>
                <button type="button" className="btn sm" onClick={handleCopyKey}>
                  <Icon name={copiedKey ? 'check' : 'sparkles'} size={15} />
                  {copiedKey ? 'Chave copiada!' : 'Copiar chave'}
                </button>
              </div>
            </div>
          )}

          <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
            <span className="eyebrow-sm" style={{ marginBottom: 8 }}>Chaves ativas</span>

            {loading ? (
              <p className="muted tiny" style={{ padding: '14px 0' }}>Carregando suas chaves...</p>
            ) : loadErr ? (
              <div style={{ padding: '12px 0' }}>
                <p className="neg tiny" role="alert" style={{ marginBottom: 8 }}>{loadErr}</p>
                <button type="button" className="btn ghost sm" onClick={loadTokens}>
                  Tentar novamente
                </button>
              </div>
            ) : tokens.length === 0 ? (
              <EmptyState
                compact
                icon="shield"
                title="Nenhuma chave ativa"
                description="Gere uma chave de conexão acima para autorizar o Meta Muse a lançar gastos na sua conta."
              />
            ) : (
              <div>
                {tokens.map((t) => {
                  const createdLabel = formatDateTime(t.createdAt);
                  const lastUsedLabel = formatDateTime(t.lastUsedAt);
                  return (
                    <div className="row" key={t.id}>
                      <span className="ico tone-accent" style={{ width: 38, height: 38 }}>
                        <Icon name="shield" size={18} />
                      </span>
                      <div className="grow">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <b>{t.label || 'Meta Muse / WhatsApp'}</b>
                          <span className="badge good">Ativa</span>
                        </div>
                        <div className="row-meta" style={{ marginTop: 4 }}>
                          <span className="meta-tag" style={{ fontFamily: MONO_FONT }}>{t.prefix}</span>
                          {createdLabel && <span>Criada em {createdLabel}</span>}
                          <span>{lastUsedLabel ? `Último uso: ${lastUsedLabel}` : 'Ainda não utilizada'}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn danger sm"
                        disabled={revokingId === t.id}
                        onClick={() => setConfirmRevoke(t)}
                      >
                        {revokingId === t.id ? 'Revogando...' : 'Revogar'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Card 2: Como conectar no Meta Muse */}
        <section className="card">
          <div className="card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className="ico tone-purple">
                <Icon name="sparkles" />
              </span>
              <div style={{ minWidth: 0 }}>
                <h3>Como conectar no Meta Muse</h3>
                <small className="muted">Configure em 3 passos e registre pelo WhatsApp</small>
              </div>
            </div>
            <span className="badge neutral" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>3 passos</span>
          </div>

          <ol
            style={{
              listStyle: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              margin: '14px 0 18px',
            }}
          >
            {steps.map((step) => (
              <li
                key={step.num}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 10,
                  padding: '10px 12px',
                  borderRadius: 12,
                  background: 'var(--card2)',
                  border: '1px solid var(--border)',
                }}
              >
                <span
                  className="num"
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 8,
                    background: 'var(--accent-bg)',
                    border: '1px solid var(--border2)',
                    color: 'var(--accent)',
                    display: 'grid',
                    placeItems: 'center',
                    fontSize: 12,
                    fontWeight: 700,
                    flex: 'none',
                    marginTop: 1,
                  }}
                >
                  {step.num}
                </span>
                <div style={{ minWidth: 0 }}>
                  <b style={{ display: 'block', fontSize: 13.5 }}>{step.title}</b>
                  <span className="muted tiny">{step.desc}</span>
                </div>
              </li>
            ))}
          </ol>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
            <span className="eyebrow-sm" style={{ margin: 0 }}>Prompt pronto para colar no Meta Muse</span>
            <button type="button" className="btn sm" onClick={handleCopyPrompt}>
              <Icon name={copiedPrompt ? 'check' : 'sparkles'} size={15} />
              {copiedPrompt ? 'Prompt copiado!' : 'Copiar prompt'}
            </button>
          </div>

          <pre
            style={{
              margin: 0,
              padding: 14,
              borderRadius: 14,
              background: 'var(--input-bg)',
              border: '1px solid var(--border-strong)',
              fontFamily: MONO_FONT,
              fontSize: 12.5,
              lineHeight: 1.55,
              color: 'var(--text)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: 280,
              overflowY: 'auto',
            }}
          >
            {setupPrompt}
          </pre>

          <p className="muted tiny" style={{ marginTop: 10 }}>
            OpenAPI:{' '}
            <code style={{ fontFamily: MONO_FONT, color: 'var(--accent)', wordBreak: 'break-all' }}>
              {publicBaseUrl}/api/muse?action=openapi
            </code>
            {usingFallbackOrigin && (
              <> · Em ambiente local, o prompt usa automaticamente a URL pública HTTPS de produção para o Meta Muse conseguir acessar.</>
            )}
          </p>
        </section>
      </div>

      <ConfirmDialog
        open={Boolean(confirmRevoke)}
        title="Revogar chave de conexão"
        message={confirmRevoke
          ? `Deseja revogar a chave "${confirmRevoke.label || 'Meta Muse / WhatsApp'}" (${confirmRevoke.prefix})? O Meta Muse perderá acesso imediato à sua conta com esta chave.`
          : ''}
        confirmLabel="Revogar"
        cancelLabel="Cancelar"
        danger
        onConfirm={() => {
          const target = confirmRevoke;
          setConfirmRevoke(null);
          if (target) handleRevoke(target);
        }}
        onCancel={() => setConfirmRevoke(null)}
      />
    </>
  );
}
