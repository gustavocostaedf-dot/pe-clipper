import { cookieSessao } from '../lib/sessao.js';

export function GET(request) {
  return new Response(null, { status: 303, headers: { location: '/entrar.html', 'set-cookie': cookieSessao('', 0) } });
}
