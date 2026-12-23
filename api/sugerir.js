// Endpoint de sugestoes do PE.CLIPPER.
// Recebe o prompt montado no navegador, chama a API da Anthropic com a chave
// que fica SO no servidor, e devolve o JSON pedido pelo prompt.
//
// Variaveis de ambiente usadas:
//   ANTHROPIC_API_KEY   - chave da API (obrigatoria)
//   PECLIPPER_LICENCAS  - codigos de licenca separados por virgula.
//                         Se estiver vazia, o endpoint recusa tudo.

const MODELOS = {
  quick: 'claude-haiku-5-5',
  default: 'claude-sonnet-5-6',
};

const MAX_PROMPT = 200000;
const MAX_IMAGENS = 6;

function licencasValidas() {
  return String(process.env.PECLIPPER_LICENCAS || '')
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
}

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

// Os prompts pedem "responda so JSON", mas o modelo pode cercar com texto ou
// com cerca de codigo. Pega o maior bloco {...} que der para parsear.
function extrairJSON(texto) {
  const limpo = String(texto || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(limpo.trim());
  } catch (e) {
    /* tenta achar o bloco abaixo */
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

  const codigos = licencasValidas();
  if (!codigos.length) {
    return res.status(503).json({
      erro: 'sem_licencas',
      mensagem: 'Nenhuma licenca cadastrada no servidor.',
    });
  }

  const enviado = String(req.headers['x-peclipper-licenca'] || '').trim().toUpperCase();
  if (!enviado || !codigos.includes(enviado)) {
    return res.status(403).json({
      erro: 'licenca_invalida',
      mensagem: 'Codigo de acesso invalido ou expirado.',
    });
  }

  const chave = process.env.ANTHROPIC_API_KEY;
  if (!chave) {
    return res.status(503).json({
      erro: 'sem_chave',
      mensagem: 'ANTHROPIC_API_KEY nao configurada no projeto.',
    });
  }

  let corpo;
  try {
    corpo = await lerCorpo(req);
  } catch (e) {
    return res.status(400).json({ erro: 'corpo_invalido', mensagem: e.message });
  }

  const prompt = String(corpo.prompt || '').slice(0, MAX_PROMPT);
  if (!prompt.trim()) {
    return res.status(400).json({ erro: 'prompt_vazio' });
  }

  const modelo = MODELOS[corpo.modelTier] || MODELOS.default;
  const maxTokens = corpo.modelTier === 'quick' ? 2000 : 8000;

  const conteudo = [];
  const imagens = Array.isArray(corpo.images) ? corpo.images.slice(0, MAX_IMAGENS) : [];
  for (const img of imagens) {
    if (typeof img !== 'string' || !img) continue;
    conteudo.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: img },
    });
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
      return res.status(502).json({
        erro: 'resposta_fora_do_formato',
        mensagem: texto.slice(0, 500),
      });
    }

    // Contagem de tokens da chamada, para medir custo. Chave com "_" para
    // nao colidir com os campos que o app le.
    if (dados.usage) {
      json._uso = {
        modelo: modelo,
        entrada: dados.usage.input_tokens,
        saida: dados.usage.output_tokens,
      };
    }

    res.setHeader('cache-control', 'no-store');
    return res.status(200).json(json);
  } catch (e) {
    return res.status(502).json({ erro: 'falha_na_chamada', mensagem: String(e && e.message) });
  }
};
