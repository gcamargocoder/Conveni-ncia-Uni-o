import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { configAsaas } from "@/lib/licenca/config";
import { dadosDoCheckout, MINUTOS_EXPIRACAO_CHECKOUT } from "@/lib/licenca/checkout";
import { motivoDeNaoServir } from "@/lib/licenca/cliente-asaas";
import { AsaasErro, criarAsaasApi, type AsaasApi } from "./asaas.client";
import { baseDoApp, cancelarCheckoutAberto, EM_ANDAMENTO, encerrarCheckoutsAbandonados, enviarCheckout, type ResultadoCheckout } from "./checkout.service";
import { LicencaErro } from "./erro";
import { registrarHistorico, paraDate } from "./nucleo";

/**
 * CHECKOUT DE REGULARIZAÇÃO: o cliente cuja recorrência foi interrompida (prazo de 7 dias) contrata uma NOVA recorrência no Checkout
 * hospedado do Asaas, ligada ao contrato que JÁ existe. Regras (todas decididas aqui, no servidor):
 *  - só existe com uma interrupção ABERTA da assinatura viva do contrato; não cria contrato, não cria parcela, não exige novo aceite;
 *  - usa o cliente do Asaas JÁ ligado à assinatura (`customer`), nunca `customerData` (que duplicaria o cadastro) — e só depois de
 *    conferir que o cadastro continua servindo (documento, nome e dados completos); se não servir, interrompe com mensagem clara;
 *  - o valor é o do contrato (snapshot), nunca o do navegador; a 1ª cobrança é HOJE (o Asaas recusa data passada) e, no Plano A,
 *    o `endDate` fecha na última parcela que falta (nunca além das 12 do contrato); Plano B continua sem fim;
 *  - criar o Checkout, voltar pela successUrl ou CHECKOUT_PAID não regulariza nada: só a cobrança CONFIRMADA/RECEBIDA pelo Asaas
 *    (com o valor esperado) quita a parcela, regulariza a interrupção e devolve o acesso;
 *  - sem pagar, nada muda: contrato, parcelas, dívida e prazo de 7 dias seguem como estavam;
 *  - a multa por rompimento antecipado NÃO é cobrada aqui (continua cobrança manual, fora do sistema).
 */

export interface ResultadoCheckoutRegularizacao extends ResultadoCheckout {
  contratoId: string;
  parcelasEmAberto: number;
}

export async function iniciarCheckoutRegularizacao(e: { organizacaoId: string; usuarioId: string | null; agora?: Date; api?: AsaasApi; appUrl?: string }): Promise<ResultadoCheckoutRegularizacao> {
  const agora = e.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const api = e.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (!api) throw new LicencaErro("Integração com o Asaas ainda não configurada neste ambiente.", "ASAAS_NAO_CONFIGURADO");
  const base = baseDoApp(e.appUrl);

  // Fase 1 (sob a mesma trava da contratação): validações, limpeza de abandonados e reserva da intenção. O Asaas só é chamado FORA da transação.
  const fase = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210002)`;
    const org = await tx.organizacao.findUnique({ where: { id: e.organizacaoId } });
    if (!org) throw new LicencaErro("Organização não encontrada.", "ORGANIZACAO_INEXISTENTE");
    await encerrarCheckoutsAbandonados(tx, org.id, agora);

    const interrupcao = await tx.licencaInterrupcao.findFirst({ where: { organizacao_id: org.id, estado: "ABERTA" }, orderBy: { created_at: "desc" }, include: { contrato: { include: { assinatura: true } } } });
    if (!interrupcao) throw new LicencaErro("Não há cobrança recorrente interrompida a regularizar.", "SEM_INTERRUPCAO");
    const contrato = interrupcao.contrato;
    const a = contrato.assinatura;
    if (contrato.status === "CANCELADO" || contrato.status === "ENCERRADO" || a.estado === "CANCELADA" || a.estado === "ENCERRADA" || a.cancelamento_pedido_em) {
      throw new LicencaErro("Este contrato está cancelado, encerrado ou com cancelamento pedido. Fale com o suporte.", "CONTRATO_NAO_REGULARIZAVEL");
    }
    if (contrato.asaas_subscription_id !== interrupcao.asaas_subscription_id) throw new LicencaErro("A cobrança recorrente deste contrato já foi regularizada. Atualize a tela.", "JA_REGULARIZADA");
    if (!a.asaas_customer_id) throw new LicencaErro("Não encontramos o seu cadastro no Asaas para regularizar. Fale com o suporte.", "CLIENTE_ASAAS_AUSENTE");

    const ativa = await tx.licencaCheckout.findFirst({ where: { organizacao_id: org.id, status: { in: [...EM_ANDAMENTO] } } });
    if (ativa) {
      const mesmo = ativa.finalidade === "REGULARIZACAO" && ativa.contrato_alvo_id === contrato.id;
      if (mesmo && ativa.status === "ABERTO" && ativa.link && ativa.expira_em > agora) return { tipo: "reaproveitar" as const, intencao: ativa, contratoId: contrato.id };
      if (mesmo && ativa.status === "ABERTO") return { tipo: "trocar" as const, intencao: ativa, contratoId: contrato.id };
      if (ativa.status === "PAGO") throw new LicencaErro("Seu pagamento está sendo confirmado pelo Asaas. Aguarde alguns minutos e atualize a tela.", "CHECKOUT_PAGO_AGUARDANDO");
      if (ativa.status === "CRIANDO") throw new LicencaErro("Já há um pagamento sendo iniciado. Aguarde alguns instantes.", "CHECKOUT_EM_CRIACAO");
      if (!mesmo) throw new LicencaErro("Há outra contratação em andamento. Conclua ou cancele-a antes de regularizar.", "CHECKOUT_EM_ANDAMENTO");
      throw new LicencaErro("Não foi possível confirmar o checkout anterior. Aguarde a expiração dele (até uma hora) para tentar de novo, ou fale com o suporte.", "CHECKOUT_INCERTO");
    }

    // Parcelas devidas = as que o contrato JÁ tem e não foram pagas nem canceladas. Nenhuma é criada, apagada ou alterada.
    const emAberto = await tx.cobranca.count({ where: { contrato_id: contrato.id, status: { notIn: ["CONFIRMADA", "CANCELADA"] } } });
    if (emAberto === 0) throw new LicencaErro("Todas as parcelas deste contrato já estão pagas.", "SEM_PARCELA_EM_ABERTO");

    const intencao = await tx.licencaCheckout.create({
      data: {
        organizacao_id: org.id,
        plano_codigo: contrato.tipo,
        valor_centavos: contrato.valor_mensal_centavos,
        ancora: paraDate(hoje),
        expira_em: new Date(agora.getTime() + MINUTOS_EXPIRACAO_CHECKOUT * 60_000),
        usuario_id: e.usuarioId,
        aceite_em: contrato.aceite_em,
        aceite_ip: contrato.aceite_ip,
        finalidade: "REGULARIZACAO",
        contrato_alvo_id: contrato.id,
        interrupcao_id: interrupcao.id,
        parcelas_restantes: emAberto,
        proximo_vencimento: paraDate(hoje),
      },
    });
    return { tipo: "novo" as const, intencao, contratoId: contrato.id, org, contrato, clienteId: a.asaas_customer_id, emAberto };
  });

  if (fase.tipo === "reaproveitar") {
    return { checkoutId: fase.intencao.id, link: fase.intencao.link!, expiraEm: fase.intencao.expira_em.toISOString(), reaproveitado: true, contratoId: fase.contratoId, parcelasEmAberto: fase.intencao.parcelas_restantes ?? 0 };
  }
  if (fase.tipo === "trocar") {
    await cancelarCheckoutAberto(fase.intencao, api, "checkout de regularização expirado: novo link");
    return iniciarCheckoutRegularizacao(e);
  }

  const { intencao, org, contrato, clienteId, emAberto } = fase;
  const falhar = async (motivo: string, mensagem: string, codigo: string): Promise<never> => {
    await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: { status: "FALHA", motivo: motivo.slice(0, 300) } });
    await registrarHistorico(prisma, { assinaturaId: contrato.assinatura_id, organizacaoId: org.id, tipo: "ACAO", origem: "SISTEMA", acao: "CHECKOUT_REGULARIZACAO_BLOQUEADO", motivo: `Checkout de regularização não criado: ${motivo}. Nenhum cadastro foi criado, alterado ou apagado no Asaas; contrato e parcelas preservados.` });
    throw new LicencaErro(mensagem, codigo);
  };

  // O cadastro do cliente continua servindo? (só leitura; nada é corrigido nem completado)
  let motivoCadastro: string | null;
  try {
    const cadastro = await api.obterCliente(clienteId!);
    motivoCadastro = org.documento ? motivoDeNaoServir(cadastro, { documento: org.documento, nome: org.nome }) : "organização sem CPF/CNPJ";
  } catch (err) {
    if (err instanceof AsaasErro && err.status === 404) return falhar("cadastro do cliente não existe mais no Asaas", "O seu cadastro no Asaas não foi encontrado. Para não criar um cadastro em duplicidade, a regularização foi interrompida: fale com o suporte.", "CLIENTE_ASAAS_NAO_REUTILIZAVEL");
    return falhar("não foi possível conferir o cadastro do cliente no Asaas", "Não foi possível conferir seu cadastro no Asaas agora. Tente novamente em instantes.", "ASAAS_INDISPONIVEL");
  }
  if (motivoCadastro) return falhar(`cadastro do Asaas não reaproveitável: ${motivoCadastro}`, "Seu cadastro no Asaas não pode ser reaproveitado com segurança. Para não criar um cadastro em duplicidade, a regularização foi interrompida: fale com o suporte.", "CLIENTE_ASAAS_NAO_REUTILIZAVEL");

  const dados = {
    ...dadosDoCheckout({
      intencaoId: intencao.id,
      planoCodigo: contrato.tipo as "ANUAL" | "MENSAL",
      valorCentavos: contrato.valor_mensal_centavos,
      ancora: hoje,
      minutos: MINUTOS_EXPIRACAO_CHECKOUT,
      base,
      nome: org.nome,
      documento: org.documento ?? "",
      email: org.email_cobranca,
      clienteAsaasId: clienteId,
      restantes: emAberto,
    }),
    nomeItem: "Regularização da assinatura",
    descricaoItem: "Conveniência União: regularização das mensalidades em aberto do seu contrato. Não cria um novo contrato.",
  };
  const r = await enviarCheckout({
    intencao,
    dados,
    api,
    organizacaoId: org.id,
    usuarioId: e.usuarioId,
    historico: { acao: "CHECKOUT_REGULARIZACAO_CRIADO", motivo: `Checkout de regularização criado no Asaas para o contrato ${contrato.id.slice(0, 8)}… (${emAberto} parcela(s) em aberto, 1ª cobrança em ${hoje}). Ainda NÃO é pagamento.`, detalhes: { intencaoId: intencao.id, contratoId: contrato.id, parcelasEmAberto: emAberto } },
  });
  return { ...r, contratoId: contrato.id, parcelasEmAberto: emAberto };
}
