// Endpoint de sugestoes do PE.CLIPPER.
// Confere a licenca no Supabase, aplica o teto mensal do plano, chama a API da
// Anthropic com a chave que fica so no servidor e registra o uso.
//
// Variaveis de ambiente:
//   ANTHROPIC_API_KEY           chave da API (obrigatoria)
//   SUPABASE_URL                url do projeto Supabase
//   SUPABASE_SERVICE_ROLE_KEY   chave service role do Supabase

const lib = require('./_lib');

const MODELOS = {
  quick: 'claude-haiku-5-5',
  default: 'claude-sonnet-5-6',
};

const MAX_PROMPT = 200000;
const MAX_IMAGENS = 6;

// O modelo e o teto sao decididos AQUI, pelo recurso pedido. O cliente nao
// escolhe modelo: se escolhesse, bastaria pedir Sonnet num tipo sem teto.
// Invariante: Sonnet so roda no viralizar, e todo viralizar conta no teto.
const RECURSOS = {
  viralizar: { modelo: MODELOS.default, maxTokens: 8000, conta: true },
  legendas: { modelo: MODELOS.quick, maxTokens: 4000, conta: false },
  titulos: { modelo: MODELOS.quick, maxTokens: 2000, conta: false },
  post: { modelo: MODELOS.quick, maxTokens: 2000, conta: false },
  outro: { modelo: MODELOS.quick, maxTokens: 2000, conta: false },
};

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

  const tipo = Object.prototype.hasOwnProperty.call(RECURSOS, corpo.tipo) ? corpo.tipo : 'outro';
  const recurso = RECURSOS[tipo];
  const modelo = recurso.modelo;
  const maxTokens = recurso.maxTokens;

  // --- Licenca e teto ---
  if (!lib.configurado()) {
    console.error('SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY ausentes');
    return res.status(503).json({ erro: 'indisponivel', mensagem: 'Servico indisponivel no momento.' });
  }

  let licenca = null;
  try {
    licenca = await lib.buscarLicenca(codigo);
  } catch (e) {
    console.error('falha ao buscar licenca:', e.message);
    return res.status(503).json({
      erro: 'falha_no_banco',
      mensagem: 'Nao consegui validar seu acesso agora. Tente de novo em instantes.',
    });
  }
  if (!licenca) {
    return res.status(403).json({
      erro: 'licenca_invalida',
      mensagem: 'Nao reconheci esse codigo de acesso.',
    });
  }
  if (!lib.licencaVale(licenca)) {
    return res.status(403).json({
      erro: 'assinatura_inativa',
      status: licenca.status,
      mensagem: 'Sua assinatura esta cancelada ou com pagamento pendente.',
    });
  }

  const limite = Number(licenca.limite_mensal);
  if (recurso.conta) {
    let usados;
    try {
      usados = await lib.usoDoMes(licenca.id, 'viralizar');
    } catch (e) {
      console.error('falha ao contar uso:', e.message);
      return res.status(503).json({
        erro: 'falha_no_banco',
        mensagem: 'Nao consegui conferir o seu uso do mes agora. Tente de novo em instantes.',
      });
    }
    if (!Number.isFinite(limite) || usados >= limite) {
      return res.status(429).json({
        erro: 'limite_do_plano',
        mensagem: `Voce usou ${usados} de ${limite} analises do seu plano neste mes.`,
        plano: licenca.plano,
        usados,
        limite,
      });
    }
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

  const corta = new AbortController();
  const relogio = setTimeout(() => corta.abort(), 240000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: corta.signal,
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
      console.error('anthropic', r.status, detalhe.slice(0, 500));
      const status = r.status === 429 ? 429 : r.status === 401 ? 503 : 502;
      return res.status(status).json({
        erro: r.status === 429 ? 'limite_de_uso' : 'falha_na_api',
        mensagem:
          r.status === 429
            ? 'Muitos pedidos ao mesmo tempo. Tente de novo em alguns segundos.'
            : 'A geracao falhou agora. Tente de novo em instantes.',
      });
    }

    const dados = await r.json();
    const texto = (dados.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');

    const json = extrairJSON(texto);
    if (!json) {
      console.error('resposta fora do formato:', texto.slice(0, 500));
      return res.status(502).json({
        erro: 'resposta_fora_do_formato',
        mensagem: 'A IA respondeu fora do formato esperado. Clique de novo para tentar.',
      });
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
      if (recurso.conta) {
        json._plano = {
          plano: licenca.plano,
          usados: await lib.usoDoMes(licenca.id, 'viralizar').catch(() => null),
          limite,
        };
      }
    }

    json._uso = { modelo, entrada: u.input_tokens, saida: u.output_tokens };

    res.setHeader('cache-control', 'no-store');
    return res.status(200).json(json);
  } catch (e) {
    console.error('falha na chamada:', e && e.message);
    return res.status(502).json({
      erro: 'falha_na_chamada',
      mensagem: 'A geracao falhou agora. Tente de novo em instantes.',
    });
  } finally {
    clearTimeout(relogio);
  }
};
