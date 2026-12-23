// Webhook da Cakto: libera e corta o acesso sozinho.
//
// Variaveis de ambiente:
//   CAKTO_WEBHOOK_SECRET  o "secret" que a Cakto manda no corpo do evento
//   CAKTO_OFERTAS         opcional, JSON ligando id da oferta ao plano.
//                         Ex.: {"yxAaYp5":"pro","abc1234":"essencial"}
//
// Os nomes dos eventos abaixo seguem a documentacao da Cakto. Todo evento que
// chega e gravado em eventos_cakto, inclusive os desconhecidos, para conferir
// no banco o que a Cakto realmente envia e ajustar sem adivinhacao.

const lib = require('./_lib');

const LIMITES = { essencial: 15, pro: 60, cortesia: 9999 };

const LIBERA = ['purchase_approved', 'subscription_created', 'subscription_renewed'];
const CORTA = {
  subscription_canceled: 'cancelada',
  subscription_cancelled: 'cancelada',
  subscription_expired: 'cancelada',
  refund: 'reembolsada',
  purchase_refunded: 'reembolsada',
  chargeback: 'reembolsada',
  purchase_chargeback: 'reembolsada',
  subscription_late: 'atrasada',
  purchase_declined: 'atrasada',
};

const DIAS_DE_FOLGA = 5; // tolerancia depois da data do proximo pagamento

// A Cakto manda next_payment_date na assinatura. Usar essa data e mais exato
// que supor um mes; se nao vier, cai em 30 dias a partir de agora.
function validadeAte(dados) {
  const prox = dados && dados.subscription && dados.subscription.next_payment_date;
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
    return res.status(400).json({ erro: 'corpo_invalido', mensagem: e.message });
  }

  const esperado = process.env.CAKTO_WEBHOOK_SECRET;
  if (!esperado || String(corpo.secret || '') !== esperado) {
    return res.status(403).json({ erro: 'segredo_invalido' });
  }

  const evento = String(corpo.event || '');
  const dados = corpo.data || {};
  const assinaturaId = String(
    (dados.subscription && dados.subscription.id) || dados.id || dados.refId || ''
  );

  // Guarda o evento cru antes de qualquer decisao.
  try {
    await lib.sb('eventos_cakto', {
      method: 'POST',
      headers: { prefer: 'return=minimal' },
      body: { evento, assinatura_id: assinaturaId || null, payload: corpo },
    });
  } catch (e) {
    console.error('nao consegui gravar o evento:', e.message);
  }

  if (!assinaturaId) {
    return res.status(200).json({ ok: true, acao: 'ignorado', motivo: 'evento sem identificador' });
  }

  const cliente = dados.customer || {};

  try {
    const achadas = await lib.sb(
      `licencas?assinatura_id=eq.${encodeURIComponent(assinaturaId)}&select=*&limit=1`
    );
    const atual = achadas && achadas[0] ? achadas[0] : null;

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
        });
      }

      const codigo = lib.novoCodigo();
      await lib.sb('licencas', {
        method: 'POST',
        headers: { prefer: 'return=minimal' },
        body: {
          codigo,
          email: cliente.email || null,
          nome: cliente.name || null,
          plano,
          limite_mensal: LIMITES[plano] || 15,
          status: 'ativa',
          origem: 'cakto',
          assinatura_id: assinaturaId,
          expira_em: expira,
        },
      });
      return res.status(200).json({ ok: true, acao: 'criada', codigo, plano });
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
