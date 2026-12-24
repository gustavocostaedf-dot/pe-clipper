// Envio do codigo de acesso para quem comprou.
//
// Variaveis de ambiente:
//   GMAIL_USUARIO   o endereco que envia (ex.: fulano@gmail.com)
//   GMAIL_SENHA_APP a senha de app de 16 letras gerada no Google
//   EMAIL_RESPONDER  opcional, endereco de resposta/suporte. Se nao vier,
//                    usa o proprio GMAIL_USUARIO.
//
// Se as variaveis nao estiverem configuradas, enviar() devolve
// {enviado:false, motivo:'nao_configurado'} e NAO derruba o webhook: a licenca
// ja foi criada e o codigo pode ser entregue a mao.

const nodemailer = require('nodemailer');

const APP = 'https://pe-clipper.vercel.app';

function configurado() {
  return Boolean(process.env.GMAIL_USUARIO && process.env.GMAIL_SENHA_APP);
}

function transporte() {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: process.env.GMAIL_USUARIO,
      pass: String(process.env.GMAIL_SENHA_APP || '').replace(/\s+/g, ''),
    },
  });
}

function escapar(t) {
  return String(t == null ? '' : t).replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])
  );
}

const NOME_DO_PLANO = { essencial: 'Essencial', pro: 'Pro', cortesia: 'Cortesia' };

function corpoTexto({ nome, codigo, plano, limite }) {
  const p = NOME_DO_PLANO[plano] || plano;
  return [
    `Oi${nome ? ', ' + nome.split(' ')[0] : ''}!`,
    '',
    'Seu acesso ao PE.CLIPPER está liberado. Este é o seu código:',
    '',
    `    ${codigo}`,
    '',
    'Como começar:',
    `1. No computador, abra ${APP} no Google Chrome ou no Microsoft Edge.`,
    '2. Arraste o vídeo da sua live para a tela.',
    '3. Clique em "Encontrar melhores cortes" e cole o código quando ele for pedido.',
    '',
    'Você só cola o código uma vez por navegador. Para ver ou trocar depois,',
    'use o botão "Meu acesso" no topo da página.',
    '',
    `Seu plano: ${p}${limite && limite < 9999 ? ` — ${limite} análises por mês` : ''}.`,
    '',
    'O editor roda no computador (Chrome ou Edge). Não funciona em celular,',
    'nem no Safari, nem no Firefox, porque a exportação do vídeo depende de',
    'recursos que só esses dois navegadores têm.',
    '',
    'Qualquer dúvida, é só responder este e-mail.',
    '',
    'PE.CLIPPER',
  ].join('\n');
}

function corpoHtml({ nome, codigo, plano, limite }) {
  const p = NOME_DO_PLANO[plano] || plano;
  const saudacao = nome ? `Oi, ${escapar(nome.split(' ')[0])}!` : 'Oi!';
  return `<!doctype html><html lang="pt-BR"><body style="margin:0;padding:0;background:#120d2b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#120d2b;padding:28px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#1b1342;border-radius:16px;padding:30px;font-family:Arial,Helvetica,sans-serif;color:#ede9ff">
  <tr><td style="font-size:20px;font-weight:bold;color:#2ff3e0;letter-spacing:.5px">PE.CLIPPER</td></tr>
  <tr><td style="padding-top:22px;font-size:16px;line-height:1.5">${saudacao}<br><br>Seu acesso está liberado. Este é o seu código:</td></tr>
  <tr><td align="center" style="padding:24px 0">
    <div style="display:inline-block;background:#120d2b;border:1.5px solid #2ff3e0;border-radius:12px;padding:16px 26px;
      font-family:'Courier New',monospace;font-size:26px;font-weight:bold;color:#2ff3e0;letter-spacing:2px">${escapar(codigo)}</div>
  </td></tr>
  <tr><td style="font-size:15px;line-height:1.65;color:#ede9ff">
    <b>Como começar</b><br>
    1. No computador, abra <a href="${APP}" style="color:#2ff3e0">pe-clipper.vercel.app</a> no Chrome ou no Edge.<br>
    2. Arraste o vídeo da sua live para a tela.<br>
    3. Clique em <b>Encontrar melhores cortes</b> e cole o código quando ele for pedido.
  </td></tr>
  <tr><td style="padding-top:18px;font-size:14px;line-height:1.6;color:#a69dd6">
    Você cola o código uma vez por navegador. Para ver ou trocar depois, use o botão <b>Meu acesso</b> no topo da página.<br><br>
    Seu plano: <b style="color:#ffd54a">${escapar(p)}</b>${limite && limite < 9999 ? ` — ${limite} análises por mês` : ''}.
  </td></tr>
  <tr><td style="padding-top:18px;font-size:13px;line-height:1.55;color:#a69dd6;border-top:1px solid #352a73">
    O editor roda no computador, no Google Chrome ou no Microsoft Edge. Não funciona em celular, nem no Safari, nem no Firefox — a exportação do vídeo depende de recursos que só esses dois navegadores têm.<br><br>
    Qualquer dúvida, é só responder este e-mail.
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
}

// Manda o codigo. Nunca lanca: devolve o que aconteceu, para o webhook
// registrar e seguir em frente.
async function enviarCodigo({ para, nome, codigo, plano, limite }) {
  if (!configurado()) return { enviado: false, motivo: 'nao_configurado' };
  if (!para || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(para))) {
    return { enviado: false, motivo: 'email_invalido' };
  }
  const dados = { nome, codigo, plano, limite };
  try {
    const r = await transporte().sendMail({
      from: `PE.CLIPPER <${process.env.GMAIL_USUARIO}>`,
      replyTo: process.env.EMAIL_RESPONDER || process.env.GMAIL_USUARIO,
      to: para,
      subject: `Seu acesso ao PE.CLIPPER: ${codigo}`,
      text: corpoTexto(dados),
      html: corpoHtml(dados),
    });
    return { enviado: true, id: r && r.messageId };
  } catch (e) {
    console.error('falha ao enviar o codigo:', e && e.message);
    return { enviado: false, motivo: 'falha_no_envio', erro: e && e.message };
  }
}

module.exports = { configurado, enviarCodigo, corpoTexto, corpoHtml };
