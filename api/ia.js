// Sugestões de IA para compradores: o editor chama esta rota quando não está aberto pelo Claude.
// A chave da Anthropic fica só no servidor (ANTHROPIC_API_KEY), nunca no navegador.
import Anthropic from '@anthropic-ai/sdk';
import { validarSessao } from '../lib/sessao.js';

let client = null; // criado no primeiro pedido; lê ANTHROPIC_API_KEY
const MODELO = process.env.PECLIPPER_MODELO || 'claude-haiku-5-5';
const ESFORCO = process.env.PECLIPPER_ESFORCO || 'low';
const LIMITE_MES = parseInt(process.env.PECLIPPER_LIMITE_MES || '0', 10); // 0 = sem limite
const COM_FALLBACK = /^claude-(opus-5|sonnet-5-5|fable-5)/.test(MODELO); // Haiku não tem fallback no servidor
const TIPOS_IMG = new Set(['image/jpeg', 'image/png', 'image/webp']);

// Contador mensal opcional por licença (Upstash Redis, via REST). Sem as variáveis, não conta.
async function contarUso(licenca) {
  const url = process.env.UPSTASH_REDIS_REST_URL, tok = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!LIMITE_MES || !url || !tok) return { ok: true };
  const chave = `pc:uso:${licenca}:${new Date().toISOString().slice(0, 7)}`;
  const r = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify([['INCR', chave], ['EXPIRE', chave, 3456000]]),
  });
  if (!r.ok) return { ok: true }; // se o contador cair, não trava o comprador
  const [{ result: usados }] = await r.json();
  return { ok: usados <= LIMITE_MES, usados };
}

export async function POST(request) {
  const licenca = await validarSessao(request, process.env);
  if (!licenca) return Response.json({ erro: 'not_granted' }, { status: 401 });
  if (!process.env.ANTHROPIC_API_KEY) return Response.json({ erro: 'ia_nao_configurada' }, { status: 503 });
  client ??= new Anthropic();

  let corpo;
  try { corpo = await request.json(); } catch { return Response.json({ erro: 'pedido_invalido' }, { status: 400 }); }
  const prompt = String(corpo.prompt || '').slice(0, 200000);
  if (!prompt) return Response.json({ erro: 'pedido_invalido' }, { status: 400 });
  const imagens = (Array.isArray(corpo.imagens) ? corpo.imagens : [])
    .filter((i) => i && TIPOS_IMG.has(i.media_type) && typeof i.data === 'string' && i.data.length < 1_500_000)
    .slice(0, 6);

  const uso = await contarUso(licenca);
  if (!uso.ok) return Response.json({ erro: 'limite_mes' }, { status: 429 });

  const params = {
    model: MODELO,
    max_tokens: 16000,
    output_config: { effort: ESFORCO },
    messages: [{
      role: 'user',
      content: [
        ...imagens.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.media_type, data: i.data } })),
        { type: 'text', text: prompt + '\n\nResponda só com o JSON pedido, sem texto antes ou depois.' },
      ],
    }],
  };
  try {
    const resp = COM_FALLBACK
      ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : await client.messages.create(params);
    if (resp.stop_reason === 'refusal') return Response.json({ erro: 'recusado' }, { status: 422 });
    const texto = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    return Response.json({ texto });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return Response.json({ erro: 'rate_limited' }, { status: 429 });
    if (e instanceof Anthropic.AuthenticationError) return Response.json({ erro: 'ia_nao_configurada' }, { status: 503 });
    if (e instanceof Anthropic.APIError) return Response.json({ erro: 'ia_indisponivel' }, { status: 502 });
    return Response.json({ erro: 'ia_indisponivel' }, { status: 502 });
  }
}
