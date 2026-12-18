// Sessão do comprador: cookie assinado com HMAC. Funciona no Edge e no Node (Web Crypto).
const enc = new TextEncoder();
export const COOKIE = 'pc_sess';
const DIAS = 30;

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));

async function chave(segredo) {
  return crypto.subtle.importKey('raw', enc.encode(segredo), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function assinar(texto, segredo) {
  return b64url(await crypto.subtle.sign('HMAC', await chave(segredo), enc.encode(texto)));
}
export async function hashCodigo(codigo) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(String(codigo).trim().toUpperCase()))).slice(0, 22);
}
// Lista de códigos válidos em PECLIPPER_LICENCAS (separados por vírgula ou quebra de linha).
export async function licencasValidas(env) {
  const lista = String(env.PECLIPPER_LICENCAS || '').split(/[\s,;]+/).filter(Boolean);
  return new Set(await Promise.all(lista.map(hashCodigo)));
}
export async function criarSessao(codigo, env) {
  const payload = b64url(enc.encode(JSON.stringify({ l: await hashCodigo(codigo), exp: Date.now() + DIAS * 864e5 })));
  return payload + '.' + (await assinar(payload, env.PECLIPPER_SEGREDO));
}
export function lerCookie(req, nome = COOKIE) {
  const h = req.headers.get('cookie') || '';
  const m = h.match(new RegExp('(?:^|;\\s*)' + nome + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
// Devolve o hash da licença se a sessão for válida e a licença continuar na lista; senão null.
export async function validarSessao(req, env) {
  if (!env.PECLIPPER_SEGREDO) return null;
  const tok = lerCookie(req);
  if (!tok || !tok.includes('.')) return null;
  const [payload, sig] = tok.split('.');
  if ((await assinar(payload, env.PECLIPPER_SEGREDO)) !== sig) return null;
  let dados;
  try { dados = JSON.parse(fromB64url(payload)); } catch { return null; }
  if (!dados || !dados.l || !(dados.exp > Date.now())) return null;
  if (!(await licencasValidas(env)).has(dados.l)) return null; // licença removida = acesso cortado
  return dados.l;
}
export function cookieSessao(valor, maxAgeSeg = DIAS * 86400) {
  return `${COOKIE}=${encodeURIComponent(valor)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeg}`;
}
