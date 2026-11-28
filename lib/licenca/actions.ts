"use server";

import { verificarAcesso, obterIp } from "@/lib/auth/servidor";
import { ehAdminPlataforma } from "@/lib/licenca/config";
import { prisma } from "@/services/prisma/client";
import { obterPainel, type PainelAssinatura } from "@/services/licenca/painel.service";
import { organizacaoAtualOuCriar, organizacaoDaInstalacao } from "@/services/licenca/avaliacao.service";
import { integrarContrato, LicencaErro, renovarContrato, solicitarCancelamento } from "@/services/licenca/contratacao.service";
import { cancelarCheckoutDoCliente, iniciarCheckout } from "@/services/licenca/checkout.service";
import { conciliarAssinatura } from "@/services/licenca/conciliacao.service";
import { criarAsaasApi } from "@/services/licenca/asaas.client";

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

export async function obterPainelAssinaturaAction(): Promise<{ sucesso: boolean; erro?: string; painel?: PainelAssinatura; ehAdmin?: boolean; ehPlataforma?: boolean }> {
  const acesso = await verificarAcesso("usuario", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    return { sucesso: true, painel: await obterPainel(), ehAdmin: acesso.sessao.usuario.papel === "admin", ehPlataforma: ehAdminPlataforma(acesso.sessao.usuario) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "painel") };
  }
}

export interface EntradaContratarAction {
  planoCodigo: "ANUAL" | "MENSAL";
  nome: string;
  documento: string;
  email?: string;
  aceiteCondicoes: boolean;
}

/**
 * Inicia a contratação pelo Asaas Checkout hospedado e devolve o link para onde o navegador deve ir. NÃO cria contrato nem
 * libera nada: o contrato nasce quando o Asaas cria a assinatura, e o acesso só muda por confirmação de cobrança.
 * Plano, valor e identificadores são decididos aqui, no servidor; o navegador só escolhe o código do plano.
 */
export async function contratarPlanoAction(entrada: EntradaContratarAction): Promise<ResultadoLicenca & { checkoutUrl?: string; reaproveitado?: boolean }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!entrada || (entrada.planoCodigo !== "ANUAL" && entrada.planoCodigo !== "MENSAL")) return { sucesso: false, erro: "Escolha um plano." };
  if (entrada.aceiteCondicoes !== true) return { sucesso: false, erro: "É preciso aceitar as condições contratuais para contratar." };
  try {
    const org = await organizacaoAtualOuCriar();
    const r = await iniciarCheckout({
      organizacaoId: org.id,
      planoCodigo: entrada.planoCodigo,
      nome: String(entrada.nome ?? ""),
      documento: String(entrada.documento ?? ""),
      email: entrada.email ? String(entrada.email) : null,
      usuarioId: acesso.sessao.usuario.id,
      ip: await obterIp(),
    });
    return { sucesso: true, checkoutUrl: r.link, reaproveitado: r.reaproveitado };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "contratar") };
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

export async function renovarContratoAction(aceiteRenovacao: boolean): Promise<ResultadoLicenca> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (aceiteRenovacao !== true) return { sucesso: false, erro: "A renovação precisa do seu aceite explícito." };
  try {
    const org = await organizacaoDaInstalacao();
    const a = org ? await prisma.assinatura.findFirst({ where: { organizacao_id: org.id }, orderBy: { created_at: "desc" } }) : null;
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    await renovarContrato({ assinaturaId: a.id, usuarioId: acesso.sessao.usuario.id, ip: await obterIp() });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "renovar") };
  }
}

export async function solicitarCancelamentoAction(motivo: string): Promise<ResultadoLicenca & { efetivadoEm?: string | null }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    const a = org ? await prisma.assinatura.findFirst({ where: { organizacao_id: org.id }, orderBy: { created_at: "desc" } }) : null;
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    const r = await solicitarCancelamento({ assinaturaId: a.id, usuarioId: acesso.sessao.usuario.id, motivo: String(motivo ?? "") });
    return { sucesso: true, efetivadoEm: r.efetivadoEm };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "cancelar") };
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
