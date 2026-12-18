// Só quem tem um código de compra válido abre o editor.
import { validarSessao } from './lib/sessao.js';

export const config = {
  matcher: ['/((?!entrar\\.html|api/entrar|api/sair|favicon\\.ico).*)'],
};

export default async function middleware(request) {
  if (await validarSessao(request, process.env)) return; // segue para o editor
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) {
    return new Response(JSON.stringify({ erro: 'sem_acesso' }), { status: 401, headers: { 'content-type': 'application/json' } });
  }
  return Response.redirect(new URL('/entrar.html', request.url), 307);
}
