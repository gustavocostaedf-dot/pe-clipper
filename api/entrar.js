import { criarSessao, licencasValidas, hashCodigo, cookieSessao } from '../lib/sessao.js';

export async function POST(request) {
  const env = process.env;
  if (!env.PECLIPPER_SEGREDO) return Response.json({ erro: 'nao_configurado' }, { status: 500 });
  let codigo = '';
  try { codigo = String((await request.json()).codigo || '').trim(); } catch {}
  if (!codigo || codigo.length > 64) return Response.json({ erro: 'codigo_invalido' }, { status: 400 });
  if (!(await licencasValidas(env)).has(await hashCodigo(codigo))) {
    await new Promise((r) => setTimeout(r, 800)); // freia tentativas seguidas
    return Response.json({ erro: 'codigo_invalido' }, { status: 401 });
  }
  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'content-type': 'application/json', 'set-cookie': cookieSessao(await criarSessao(codigo, env)) },
  });
}
