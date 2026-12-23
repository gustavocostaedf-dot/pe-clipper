// Endpoint de sugestoes do PE.CLIPPER.
// Confere a licenca no Supabase, aplica o teto mensal do plano, chama a API da
// Anthropic com a chave que fica so no servidor e registra o uso.
//
// Variaveis de ambiente:
//   ANTHROPIC_API_KEY           chave da API (obrigatoria)
//   SUPABASE_URL                url do projeto Supabase
//   SUPABASE_SERVICE_ROLE_KEY   chave service role do Supabase
//   PECLIPPER_LICENCAS          lista de codigos separados por virgula.
//                               So e usada se o Supabase nao estiver configurado.

const lib = require('./_lib');

const MODELOS = {
  quick: 'claude-haiku-5-5',
  default: 'claude-sonnet-5-6',
};

const MAX_PROMPT = 200000;
const MAX_IMAGENS = 6;

// So o Viralizar conta para o teto: ele usa Sonnet e e o que custa.
// As demais chamadas rodam no Haiku e custam fracoes de centavo.
const TIPOS_COM_TETO = ['viralizar'];

function lerCorpo(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    let bruto = '';
    req.on('data', (p) => {
      bruto += p;
      if (bruto.length > 12 * 1024 * 1024) reject(new Error('corpo grande demais'));
    });
    req.on('end', () => {
      try {
        resolve(bruto ? JSON.parse(bruto) : {});
      } catch (e) {
        reject(new Error('JSON invalido'));
      }
    });
    req.on('error', reject);
  });
}

function extrairJSON(texto) {
  const limpo = String(texto || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(limpo.trim());
  } catch (e) {
    /* tenta o bloco abaixo */
  }
  const ini = limpo.indexOf('{');
  const fim = limpo.lastIndexOf('}');
  if (ini >= 0 && fim > ini) {
    try {
      return JSON.parse(limpo.slice(ini, fim + 1));
    } catch (e) {
      /* desiste */
    }
  }
  return null;
}

// Enquanto o Supabase nao estiver ligado, cai na lista da variavel de ambiente.
function valeNaListaFixa(codigo) {
  const lista = String(process.env.PECLIPPER_LICENCAS || '')
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  return lista.length > 0 && lista.includes(String(codigo || '').trim().toUpperCase());
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'POST');
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ erro: 'metodo_nao_permitido' });
  }

  const codigo = String(req.headers['x-peclipper-licenca'] || '').trim();
  if (!codigo) {
    return res.status(403).json({ erro: 'licenca_invalida', mensagem: 'Informe o codigo de acesso.' });
  }

  let corpo;
  try {
    corpo = await lerCorpo(req);
  } catch (e) {
    return res.status(400).json({ erro: 'corpo_invalido', mensagem: e.message });
  }

  const prompt = String(corpo.prompt || '').slice(0, MAX_PROMPT);
  if (!prompt.trim()) return res.status(400).json({ erro: 'prompt_vazio' });

  const tipo = ['viralizar', 'titulos', 'legendas', 'post'].includes(corpo.tipo) ? corpo.tipo : 'outro';
  const modelo = MODELOS[corpo.modelTier] || MODELOS.default;
  const maxTokens = corpo.modelTier === 'quick' ? 2000 : 8000;

  // --- Licenca e teto ---
  let licenca = null;
  if (lib.configurado()) {
    try {
      licenca = await lib.buscarLicenca(codigo);
    } catch (e) {
      return res.status(503).json({ erro: 'falha_no_banco', mensagem: e.message });
    }
    if (!lib.licencaVale(licenca)) {
      return res.status(403).json({
        erro: 'licenca_invalida',
        mensagem: 'Codigo de acesso invalido, cancelado ou vencido.',
      });
    }
    if (TIPOS_COM_TETO.includes(tipo)) {
      const usados = await lib.usoDoMes(licenca.id, tipo);
      if (usados >= licenca.limite_mensal) {
        return res.status(429).json({
          erro: 'limite_do_plano',
          mensagem: `Voce usou ${usados} de ${licenca.limite_mensal} analises do seu plano neste mes.`,
          plano: licenca.plano,
          usados,
          limite: licenca.limite_mensal,
        });
      }
    }
  } else if (!valeNaListaFixa(codigo)) {
    return res.status(403).json({ erro: 'licenca_invalida', mensagem: 'Codigo de acesso invalido.' });
  }

  const chave = process.env.ANTHROPIC_API_KEY;
  if (!chave) {
    return res.status(503).json({ erro: 'sem_chave', mensagem: 'ANTHROPIC_API_KEY nao configurada.' });
  }

  // --- Chamada ---
  const conteudo = [];
  const imagens = Array.isArray(corpo.images) ? corpo.images.slice(0, MAX_IMAGENS) : [];
  for (const img of imagens) {
    if (typeof img !== 'string' || !img) continue;
    conteudo.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img } });
  }
  conteudo.push({ type: 'text', text: prompt });

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': chave,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: modelo,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: conteudo }],
      }),
    });

    if (!r.ok) {
      const detalhe = await r.text();
      const status = r.status === 429 ? 429 : r.status === 401 ? 503 : 502;
      return res.status(status).json({
        erro: r.status === 429 ? 'limite_de_uso' : 'falha_na_api',
        mensagem: detalhe.slice(0, 500),
      });
    }

    const dados = await r.json();
    const texto = (dados.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');

    const json = extrairJSON(texto);
    if (!json) {
      return res.status(502).json({ erro: 'resposta_fora_do_formato', mensagem: texto.slice(0, 500) });
    }

    // --- Registro do uso (nao derruba a resposta se falhar) ---
    const u = dados.usage || {};
    if (licenca) {
      try {
        await lib.registrarUso({
          licenca_id: licenca.id,
          tipo,
          modelo,
          tokens_entrada: u.input_tokens ?? null,
          tokens_saida: u.output_tokens ?? null,
          custo_usd: lib.custoUsd(modelo, u.input_tokens, u.output_tokens),
        });
      } catch (e) {
        console.error('nao consegui registrar o uso:', e.message);
      }
      if (TIPOS_COM_TETO.includes(tipo)) {
        json._plano = {
          plano: licenca.plano,
          usados: (await lib.usoDoMes(licenca.id, tipo).catch(() => null)),
          limite: licenca.limite_mensal,
        };
      }
    }

    json._uso = { modelo, entrada: u.input_tokens, saida: u.output_tokens };

    res.setHeader('cache-control', 'no-store');
    return res.status(200).json(json);
  } catch (e) {
    return res.status(502).json({ erro: 'falha_na_chamada', mensagem: String(e && e.message) });
  }
};
