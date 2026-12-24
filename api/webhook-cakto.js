// Webhook da Cakto: libera e corta o acesso sozinho.
//
// Variaveis de ambiente:
//   CAKTO_WEBHOOK_SECRET  o "secret" que a Cakto manda no corpo do evento
//   CAKTO_OFERTAS         JSON ligando o id da oferta ao plano.
//                         Ex.: {"yxAaYp5":"pro","abc1234":"essencial"}
//
// Os nomes dos eventos seguem a lista oficial da Cakto
// (docs.cakto.com.br/api-reference/webhooks/create). Todo evento que chega e
// gravado em eventos_cakto, inclusive os desconhecidos, para conferir no banco
// o que a Cakto realmente envia e ajustar sem adivinhacao.

const lib = require('./_lib');
const email = require('./_email');

const LIMITES = { essencial: 15, pro: 60, cortesia: 9999 };

// Eventos que dao ou devolvem acesso. subscription_late_recovered e
// subscription_resumed sao essenciais: sem eles, quem atrasa e depois paga
// fica trancado para sempre, pagando em dia.
const LIBERA = [
  'purchase_approved',
  'subscription_created',
  'subscription_renewed',
  'subscription_late_recovered',
  'subscription_resumed',
];

// Eventos que tiram o acesso, e o status que cada um grava.
const CORTA = {
  subscription_canceled: 'cancelada',
  subscription_paused: 'cancelada',
  refund: 'reembolsada',
  chargeback: 'reembolsada',
  subscription_late: 'atrasada',
  subscription_renewal_refused: 'atrasada',
  purchase_refused: 'atrasada',
};

const DIAS_DE_FOLGA = 5; // tolerancia depois da data do proximo pagamento

// A Cakto manda next_payment_date na assinatura. Usar essa data e mais exato
// que supor um mes; se nao vier, cai em 30 dias a partir de agora.
function validadeAte(dados) {
  const assinatura = (dados && dados.subscription) || {};
  const prox = assinatura.next_payment_date || assinatura.nextPaymentDate;
  const base = prox ? Date.parse(prox) : NaN;
  const quando = Number.isFinite(base) ? base : Date.now() + 30 * 86400000;
  return new Date(quando + DIAS_DE_FOLGA * 86400000).toISOString();
}

function lerCorpo(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    let bruto = '';
    req.on('data', (p) => {
      bruto += p;
      if (bruto.length > 2 * 1024 * 1024) reject(new Error('corpo grande demais'));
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

// Na Webhook V2 da Cakto o "data" chega como array.
function dadosDo(corpo) {
  const d = corpo && corpo.data;
  if (Array.isArray(d)) return d[0] || {};
  if (d && typeof d === 'object') return d;
  return {};
}

// Devolve { plano, certo }. certo=true so quando o id da oferta esta em
// CAKTO_OFERTAS. Fora disso e chute pelo preco, e o chute nunca pode
// rebaixar quem ja esta num plano melhor.
function planoDe(dados) {
  const oferta = (dados && dados.offer) || {};
  try {
    const mapa = JSON.parse(process.env.CAKTO_OFERTAS || '{}');
    for (const id of [oferta.id, oferta.short_id, dados && dados.offer_id]) {
      if (id && mapa[id]) return { plano: mapa[id], certo: true };
    }
  } catch (e) {
    console.error('CAKTO_OFERTAS invalido');
  }
  // A Cakto pode mandar o preco em reais ou em centavos.
  const bruto = Number(oferta.price) || 0;
  const reais = bruto > 500 ? bruto / 100 : bruto;
  // Essencial 29,90 / Fundador 39,90 / Pro 59,90 -> o corte fica em 35.
  const plano = reais >= 35 ? 'pro' : 'essencial';
  console.error(
    'oferta fora de CAKTO_OFERTAS, plano chutado pelo preco:',
    JSON.stringify({ id: oferta.id || null, price: oferta.price, plano })
  );
  return { plano, certo: false };
}

// Cria a licenca tentando outros codigos se houver colisao (unique violation).
async function criarLicenca(campos) {
  for (let i = 0; i < 5; i++) {
    const codigo = lib.novoCodigo();
    try {
      await lib.sb('licencas', {
        method: 'POST',
        headers: { prefer: 'return=minimal' },
        body: Object.assign({ codigo }, campos),
      });
      return codigo;
    } catch (e) {
      const dup = /duplicate key|23505/i.test(String(e && e.message));
      if (!dup) throw e;
      // Se o conflito foi na assinatura, e nao no codigo, outra entrega ja criou.
      if (/assinatura/i.test(String(e.message))) return null;
    }
  }
  throw new Error('nao consegui gerar um codigo livre');
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ erro: 'metodo_nao_permitido' });
  }
  if (!lib.configurado()) {
    return res.status(503).json({ erro: 'supabase_nao_configurado' });
  }

  let corpo;
  try {
    corpo = await lerCorpo(req);
  } catch (e) {
    return res.status(400).json({ erro: 'corpo_invalido' });
  }

  const esperado = process.env.CAKTO_WEBHOOK_SECRET;
  if (!esperado || String(corpo.secret || '') !== esperado) {
    return res.status(403).json({ erro: 'segredo_invalido' });
  }

  const evento = String(corpo.event || '');
  const dados = dadosDo(corpo);
  const cliente = dados.customer || {};

  // A chave da assinatura e SEMPRE o id da assinatura. dados.id e o id do
  // PEDIDO: ele muda a cada cobranca, entao usa-lo criaria uma licenca nova
  // por mes e deixaria o cliente trancado quando a antiga vencesse.
  const assinaturaId = String((dados.subscription && dados.subscription.id) || '');
  const emailCliente = String(cliente.email || dados.customerEmail || '').trim().toLowerCase();

  // Guarda o evento cru antes de qualquer decisao, sem o segredo dentro.
  const semSegredo = Object.assign({}, corpo);
  delete semSegredo.secret;
  try {
    await lib.sb('eventos_cakto', {
      method: 'POST',
      headers: { prefer: 'return=minimal' },
      body: {
        evento,
        assinatura_id: assinaturaId || (dados.id ? `pedido:${dados.id}` : null),
        payload: semSegredo,
      },
    });
  } catch (e) {
    console.error('nao consegui gravar o evento:', e.message);
  }

  if (!assinaturaId && !emailCliente) {
    return res.status(200).json({ ok: true, acao: 'ignorado', motivo: 'evento sem assinatura e sem e-mail' });
  }

  try {
    // Procura primeiro pela assinatura; depois pelo e-mail, para o caso de o
    // purchase_approved ter chegado antes do subscription_created.
    let atual = null;
    if (assinaturaId) {
      const r = await lib.sb(`licencas?assinatura_id=eq.${encodeURIComponent(assinaturaId)}&select=*&limit=1`);
      atual = (r && r[0]) || null;
    }
    let adotar = false;
    if (!atual && emailCliente) {
      const r = await lib.sb(
        `licencas?email=eq.${encodeURIComponent(emailCliente)}&origem=eq.cakto&select=*&order=criada_em.desc&limit=1`
      );
      atual = (r && r[0]) || null;
      adotar = !!(atual && assinaturaId && atual.assinatura_id !== assinaturaId);
    }

    if (LIBERA.includes(evento)) {
      const { plano, certo } = planoDe(dados);
      const expira = validadeAte(dados);

      if (atual) {
        // Numa renovacao o payload costuma vir sem a oferta. Mexer no plano
        // com base num chute rebaixaria um Pro para 15 analises em silencio.
        const mudanca = { status: 'ativa', expira_em: expira };
        if (certo) {
          mudanca.plano = plano;
          mudanca.limite_mensal = LIMITES[plano] || 15;
        }
        if (adotar) mudanca.assinatura_id = assinaturaId;
        await lib.sb(`licencas?id=eq.${atual.id}`, {
          method: 'PATCH',
          headers: { prefer: 'return=minimal' },
          body: mudanca,
        });
        return res.status(200).json({
          ok: true,
          acao: 'renovada',
          codigo: atual.codigo,
          plano: certo ? plano : atual.plano,
          email: atual.email,
        });
      }

      const codigo = await criarLicenca({
        email: emailCliente || null,
        nome: cliente.name || dados.customerName || null,
        plano,
        limite_mensal: LIMITES[plano] || 15,
        status: 'ativa',
        origem: 'cakto',
        assinatura_id: assinaturaId || null,
        expira_em: expira,
      });
      if (!codigo) return res.status(200).json({ ok: true, acao: 'ja_existia' });

      // Manda o codigo para quem comprou. Se falhar, a licenca continua
      // criada e o resultado do envio fica registrado, para entrega a mao.
      const envio = await email.enviarCodigo({
        para: emailCliente,
        nome: cliente.name || dados.customerName || null,
        codigo,
        plano,
        limite: LIMITES[plano] || 15,
      });
      if (envio.enviado) {
        try {
          await lib.sb(`licencas?codigo=eq.${encodeURIComponent(codigo)}`, {
            method: 'PATCH',
            headers: { prefer: 'return=minimal' },
            body: { codigo_enviado_em: new Date().toISOString() },
          });
        } catch (e) {
          console.error('nao consegui marcar o envio:', e.message);
        }
      } else {
        console.error('CODIGO NAO ENVIADO', JSON.stringify({ codigo, para: emailCliente, motivo: envio.motivo }));
      }
      return res.status(200).json({
        ok: true,
        acao: 'criada',
        codigo,
        plano,
        email: emailCliente || null,
        enviado: envio.enviado,
        motivo: envio.motivo || null,
      });
    }

    if (CORTA[evento]) {
      if (!atual) return res.status(200).json({ ok: true, acao: 'ignorado', motivo: 'licenca nao encontrada' });
      await lib.sb(`licencas?id=eq.${atual.id}`, {
        method: 'PATCH',
        headers: { prefer: 'return=minimal' },
        body: { status: CORTA[evento] },
      });
      return res.status(200).json({ ok: true, acao: CORTA[evento], codigo: atual.codigo });
    }

    return res.status(200).json({ ok: true, acao: 'registrado', evento });
  } catch (e) {
    console.error('webhook cakto:', e.message);
    return res.status(500).json({ erro: 'falha' });
  }
};
