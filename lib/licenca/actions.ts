"use server";

import { verificarAcesso, obterIp } from "@/lib/auth/servidor";
import { prisma } from "@/services/prisma/client";
import { obterPainel, type PainelAssinatura } from "@/services/licenca/painel.service";
import { organizacaoAtualOuCriar, organizacaoDaInstalacao } from "@/services/licenca/avaliacao.service";
import { demonstrarCancelamento, integrarContrato, LicencaErro, renovarContrato, solicitarCancelamento, type DemonstrativoCancelamento } from "@/services/licenca/contratacao.service";
import { cancelarCheckoutDoCliente, iniciarCheckout } from "@/services/licenca/checkout.service";
import { iniciarCheckoutRegularizacao } from "@/services/licenca/regularizacao-checkout.service";
import { conciliarAssinatura } from "@/services/licenca/conciliacao.service";
import { criarAsaasApi } from "@/services/licenca/asaas.client";
import { contratacaoRealFechada, MENSAGEM_CONTRATACAO_FECHADA } from "@/lib/licenca/config";

/**
 * Ações do CLIENTE na tela Assinatura. Todas usam `licenca: "isento"`: continuam funcionando com a assinatura SUSPENSA
 * (é por elas que o cliente regulariza). Operações que mudam contrato exigem administrador da loja.
 * Mensagens de erro: só as de regra de negócio (LicencaErro) chegam à tela; falhas internas viram texto genérico.
 */

export interface ResultadoLicenca {
  sucesso: boolean;
  erro?: string;
}

function erroSeguro(e: unknown, acao: string): string {
  if (e instanceof LicencaErro) return e.message;
  console.error(`[licenca] ${acao}: ${(e as Error).name}`);
  return "Não foi possível concluir a operação. Tente novamente em instantes ou fale com o suporte.";
}

/** Avisos financeiros da recorrência (prazo de regularização, suspensão): só o administrador da loja os lê; o operador não os recebe. */
const TIPOS_FINANCEIROS_PRIVADOS = new Set(["REGULARIZACAO_RECORRENCIA", "SUSPENSAO_RECORRENCIA", "RECORRENCIA_REGULARIZADA"]);

export async function obterPainelAssinaturaAction(): Promise<{ sucesso: boolean; erro?: string; painel?: PainelAssinatura; ehAdmin?: boolean }> {
  const acesso = await verificarAcesso("usuario", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const ehAdmin = acesso.sessao.usuario.papel === "admin";
    const painel = await obterPainel();
    if (!ehAdmin) painel.notificacoes = painel.notificacoes.filter((n) => !TIPOS_FINANCEIROS_PRIVADOS.has(n.tipo));
    // Pré-cadastro traz CPF/CNPJ, e-mail, telefone e endereço do contratante: só o administrador da loja os recebe (o operador nem os vê).
    if (!ehAdmin) painel.preCadastro = null;
    // Contratos aceitos trazem nome e CPF/CNPJ do contratante e só aparecem para o administrador na tela: o operador também não os recebe na resposta.
    if (!ehAdmin) painel.contratosAceitos = [];
    return { sucesso: true, painel, ehAdmin };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "painel") };
  }
}

export interface EntradaContratarAction {
  planoCodigo: "ANUAL" | "MENSAL";
  /**
   * Id do ACEITE do contrato (registrado antes por aceitarContratoAction). É a única coisa que libera o Checkout: nome,
   * documento e e-mail do contratante vêm do aceite gravado, não desta chamada.
   */
  aceiteId: string;
}

/**
 * Inicia a contratação pelo Asaas Checkout hospedado e devolve o link para onde o navegador deve ir. NÃO cria contrato nem
 * libera nada: o contrato nasce quando o Asaas cria a assinatura, e o acesso só muda por confirmação de cobrança.
 * Plano, valor e identificadores são decididos aqui, no servidor; o navegador só informa o código do plano e o id do aceite.
 * Sem um ACEITE DO CONTRATO válido (registrado antes, no servidor, pelo mesmo usuário) o Asaas nunca é chamado.
 */
export async function contratarPlanoAction(entrada: EntradaContratarAction): Promise<ResultadoLicenca & { checkoutUrl?: string; reaproveitado?: boolean }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  // Portão da contratação real, na própria Server Action (e de novo em iniciarCheckout): fechado por padrão.
  if (contratacaoRealFechada()) return { sucesso: false, erro: MENSAGEM_CONTRATACAO_FECHADA };
  if (!entrada || (entrada.planoCodigo !== "ANUAL" && entrada.planoCodigo !== "MENSAL")) return { sucesso: false, erro: "Escolha um plano." };
  if (typeof entrada.aceiteId !== "string" || entrada.aceiteId.length === 0) return { sucesso: false, erro: "É preciso ler e aceitar o contrato para contratar." };
  try {
    const org = await organizacaoAtualOuCriar();
    const r = await iniciarCheckout({
      organizacaoId: org.id,
      planoCodigo: entrada.planoCodigo,
      aceiteId: entrada.aceiteId,
      usuarioId: acesso.sessao.usuario.id,
      ip: await obterIp(),
    });
    return { sucesso: true, checkoutUrl: r.link, reaproveitado: r.reaproveitado };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "contratar") };
  }
}

/**
 * Regulariza a recorrência interrompida: Checkout hospedado para uma NOVA cobrança recorrente ligada ao contrato que já existe. Não cria
 * contrato nem parcela, não exige novo aceite e usa o cliente do Asaas já ligado (nunca duplica o cadastro). O pagamento só regulariza
 * quando o Asaas confirmar a cobrança.
 */
export async function regularizarRecorrenciaAction(): Promise<ResultadoLicenca & { checkoutUrl?: string; reaproveitado?: boolean }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    if (!org) return { sucesso: false, erro: "Organização não encontrada." };
    const r = await iniciarCheckoutRegularizacao({ organizacaoId: org.id, usuarioId: acesso.sessao.usuario.id });
    return { sucesso: true, checkoutUrl: r.link, reaproveitado: r.reaproveitado };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "regularizar recorrência") };
  }
}

export async function cancelarCheckoutAction(): Promise<ResultadoLicenca> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    if (!org) return { sucesso: false, erro: "Organização não encontrada." };
    await cancelarCheckoutDoCliente({ organizacaoId: org.id });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "cancelar checkout") };
  }
}

export async function retomarIntegracaoAction(): Promise<ResultadoLicenca> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    const contrato = org
      ? await prisma.contrato.findFirst({ where: { asaas_subscription_id: null, status: { not: "CANCELADO" }, assinatura: { organizacao_id: org.id } }, orderBy: { created_at: "desc" } })
      : null;
    if (!contrato) return { sucesso: false, erro: "Não há integração pendente." };
    const r = await integrarContrato(contrato.id);
    return r.integracao === "OK" ? { sucesso: true } : { sucesso: false, erro: r.erroIntegracao ?? "Integração ainda pendente." };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "retomar integração") };
  }
}

export async function renovarContratoAction(aceiteId: string): Promise<ResultadoLicenca> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (typeof aceiteId !== "string" || aceiteId.length === 0) return { sucesso: false, erro: "A renovação precisa do aceite do contrato." };
  try {
    const org = await organizacaoDaInstalacao();
    const a = org ? await prisma.assinatura.findFirst({ where: { organizacao_id: org.id }, orderBy: { created_at: "desc" } }) : null;
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    await renovarContrato({ assinaturaId: a.id, usuarioId: acesso.sessao.usuario.id, ip: await obterIp(), aceiteId });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "renovar") };
  }
}

export interface ResultadoCancelamentoAction extends ResultadoLicenca {
  /** Plano B depois dos 12 meses: dia em que o acesso termina. Nos demais casos o pedido fica PENDENTE (null). */
  efetivadoEm?: string | null;
  pendente?: boolean;
  tipo?: string;
  multaCentavos?: number;
  /** Clique duplicado: o pedido já existia e nada novo foi gravado. */
  repetido?: boolean;
  /** Demonstrativo da multa (passo a passo) para a tela. */
  memoria?: string[];
}

/**
 * Pedido de cancelamento (qualquer plano). Antes dos 12 meses é rescisão antecipada: exige `cienteDaMulta` (o cliente viu o
 * demonstrativo) e fica PENDENTE de tratamento da SYSGC; `tipo: "ARREPENDIMENTO"` é o direito legal (sem multa). Nada é cobrado.
 */
export async function solicitarCancelamentoAction(motivo: string, opcoes: { tipo?: "RESCISAO_ANTECIPADA" | "ARREPENDIMENTO"; cienteDaMulta?: boolean } = {}): Promise<ResultadoCancelamentoAction> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    const a = org ? await prisma.assinatura.findFirst({ where: { organizacao_id: org.id }, orderBy: { created_at: "desc" } }) : null;
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    const r = await solicitarCancelamento({
      assinaturaId: a.id,
      usuarioId: acesso.sessao.usuario.id,
      motivo: String(motivo ?? ""),
      tipo: opcoes?.tipo,
      cienteDaMulta: opcoes?.cienteDaMulta === true,
    });
    return { sucesso: true, efetivadoEm: r.efetivadoEm, pendente: r.pendente, tipo: r.tipo, multaCentavos: r.multaCentavos, repetido: r.repetido, memoria: r.demonstrativo?.memoria };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "cancelar") };
  }
}

/** Demonstrativo do cancelamento de HOJE (multa de 20%, prazo mínimo, arrependimento), sem gravar nada. */
export async function simularCancelamentoAction(): Promise<ResultadoLicenca & { demonstrativo?: DemonstrativoCancelamento }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    const a = org ? await prisma.assinatura.findFirst({ where: { organizacao_id: org.id }, orderBy: { created_at: "desc" } }) : null;
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    return { sucesso: true, demonstrativo: await demonstrarCancelamento({ assinaturaId: a.id }) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "simular cancelamento") };
  }
}

/** "Já paguei": consulta o Asaas agora (no máximo uma vez a cada 30 s) e devolve o painel atualizado. */
export async function atualizarSituacaoPagamentoAction(): Promise<{ sucesso: boolean; erro?: string; atualizado?: boolean }> {
  const acesso = await verificarAcesso("usuario", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    const a = org ? await prisma.assinatura.findFirst({ where: { organizacao_id: org.id }, orderBy: { created_at: "desc" } }) : null;
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    if (a.conciliacao_tentada_em && Date.now() - a.conciliacao_tentada_em.getTime() < 30_000) return { sucesso: true, atualizado: false };
    const r = await conciliarAssinatura(a.id, criarAsaasApi());
    return r.ok ? { sucesso: true, atualizado: true } : { sucesso: false, erro: "Não foi possível consultar o banco agora. Seu acesso não é afetado. Tente de novo em alguns minutos." };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "atualizar pagamento") };
  }
}

export async function marcarNotificacoesLidasAction(ids: string[]): Promise<ResultadoLicenca> {
  const acesso = await verificarAcesso("usuario", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    if (!org || !Array.isArray(ids)) return { sucesso: true };
    // Sempre filtrado pela organização da instalação: ninguém marca notificação de outro cliente.
    await prisma.licencaNotificacao.updateMany({ where: { organizacao_id: org.id, destino: "CLIENTE", id: { in: ids.filter((i) => typeof i === "string").slice(0, 100) }, lida_em: null }, data: { lida_em: new Date() } });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "notificações") };
  }
}
