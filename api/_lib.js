// Helpers compartilhados pelos endpoints do PE.CLIPPER.
// Arquivos com _ na frente nao viram rota no Vercel.

const URL_BASE = () => String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const CHAVE = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';

function configurado() {
  return Boolean(URL_BASE() && CHAVE());
}

async function sb(caminho, opcoes) {
  opcoes = opcoes || {};
  const r = await fetch(`${URL_BASE()}/rest/v1/${caminho}`, {
    method: opcoes.method || 'GET',
    headers: {
      apikey: CHAVE(),
      authorization: `Bearer ${CHAVE()}`,
      'content-type': 'application/json',
      ...(opcoes.headers || {}),
    },
    body: opcoes.body ? JSON.stringify(opcoes.body) : undefined,
  });
  const texto = await r.text();
  if (!r.ok) {
    const e = new Error(`supabase ${r.status}: ${texto.slice(0, 300)}`);
    e.status = r.status;
    throw e;
  }
  return texto ? JSON.parse(texto) : null;
}

// Busca a licenca pelo codigo, sem diferenciar maiuscula de minuscula.
async function buscarLicenca(codigo) {
  const c = encodeURIComponent(String(codigo || '').trim());
  if (!c) return null;
  const linhas = await sb(`licencas?codigo=ilike.${c}&select=*&limit=1`);
  return linhas && linhas[0] ? linhas[0] : null;
}

// Licenca vale se esta ativa e nao venceu.
function licencaVale(l) {
  if (!l || l.status !== 'ativa') return false;
  if (l.expira_em && new Date(l.expira_em).getTime() < Date.now()) return false;
  return true;
}

async function usoDoMes(licencaId, tipo) {
  const r = await sb('rpc/uso_do_mes', {
    method: 'POST',
    body: { p_licenca: licencaId, p_tipo: tipo || 'viralizar' },
  });
  return typeof r === 'number' ? r : 0;
}

async function registrarUso(registro) {
  await sb('usos', {
    method: 'POST',
    headers: { prefer: 'return=minimal' },
    body: registro,
  });
}

// Codigo no formato PEC-XXXX-XXXX, sem letras que se confundem com numeros.
function novoCodigo() {
  const alfabeto = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bloco = () =>
    Array.from({ length: 4 }, () => alfabeto[Math.floor(Math.random() * alfabeto.length)]).join('');
  return `PEC-${bloco()}-${bloco()}`;
}

// Precos em USD por milhao de tokens, para registrar o custo de cada chamada.
const PRECOS = {
  'claude-sonnet-5-6': { entrada: 2, saida: 10 },
  'claude-haiku-5-5': { entrada: 0.1, saida: 0.5 },
};

function custoUsd(modelo, entrada, saida) {
  const p = PRECOS[modelo];
  if (!p) return null;
  return +(((entrada || 0) * p.entrada + (saida || 0) * p.saida) / 1e6).toFixed(6);
}

module.exports = {
  sb,
  configurado,
  buscarLicenca,
  licencaVale,
  usoDoMes,
  registrarUso,
  novoCodigo,
  custoUsd,
};
