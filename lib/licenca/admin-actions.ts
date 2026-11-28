"use server";

import { verificarAcesso } from "@/lib/auth/servidor";
import { ehAdminPlataforma } from "@/lib/licenca/config";
import {
  aplicarOverrideManual,
  concederCortesia,
  conciliarPorAdmin,
  definirPlano,
  listarAssinaturasPlataforma,
  listarEventosAsaas,
  listarHistoricoPlataforma,
  listarNotificacoesPlataforma,
  removerOverrideManual,
  reprocessarEvento,
  type LinhaAssinaturaPlataforma,
} from "@/services/licenca/admin.service";
import { aprovarCancelamento, LicencaErro } from "@/services/licenca/contratacao.service";
import { prisma } from "@/services/prisma/client";
import { rotuloDoPlano } from "@/lib/licenca/contrato";

/**
 * Área do PROPRIETÁRIO DO SAAS (administrador da plataforma). Dupla barreira: papel `admin` (verificarAcesso) E e-mail
 * na lista PLATAFORMA_ADMIN_EMAILS. O administrador da loja, mesmo logado como admin, NÃO passa daqui — assim ninguém
 * libera ou suspende a própria assinatura. Toda ação manual exige justificativa e fica em licenca_historico.
 */

const NEGADO = "Acesso restrito ao administrador da plataforma.";

function erroSeguro(e: unknown, acao: string): string {
  if (e instanceof LicencaErro) return e.message;
  console.error(`[licenca-admin] ${acao}: ${(e as Error).name}`);
  return "Não foi possível concluir a operação.";
}

export interface ResultadoAdmin {
  sucesso: boolean;
  erro?: string;
}

export async function listarPlataformaAction(): Promise<{ sucesso: boolean; erro?: string; assinaturas?: LinhaAssinaturaPlataforma[]; eventos?: Awaited<ReturnType<typeof listarEventosAsaas>>; historico?: Awaited<ReturnType<typeof listarHistoricoPlataforma>>; notificacoes?: Awaited<ReturnType<typeof listarNotificacoesPlataforma>>; planos?: { codigo: string; nome: string; valor_centavos: number | null; adesao_centavos: number | null; politica_validada: boolean }[] }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    const [assinaturas, eventos, historico, notificacoes, planos] = await Promise.all([
      listarAssinaturasPlataforma(),
      listarEventosAsaas({ limite: 100 }),
      listarHistoricoPlataforma(100),
      listarNotificacoesPlataforma(50),
      prisma.plano.findMany({ orderBy: { codigo: "asc" }, select: { codigo: true, nome: true, valor_centavos: true, adesao_centavos: true, politica_validada: true } }),
    ]);
    return { sucesso: true, assinaturas, eventos, historico, notificacoes, planos: planos.map((p) => ({ ...p, nome: rotuloDoPlano(p.codigo) })) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "listar") };
  }
}

export async function definirPlanoAction(entrada: { codigo: "ANUAL" | "MENSAL"; valorCentavos: number | null; adesaoCentavos?: number | null; politicaValidada?: boolean; motivo: string }): Promise<ResultadoAdmin> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    if (entrada?.codigo !== "ANUAL" && entrada?.codigo !== "MENSAL") return { sucesso: false, erro: "Plano inválido." };
    await definirPlano({ ...entrada, motivo: String(entrada.motivo ?? ""), adminId: acesso.sessao.usuario.id });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "definir plano") };
  }
}

export async function aplicarOverrideAction(entrada: { assinaturaId: string; estado: "SUSPENSA" | "LIBERADA"; motivo: string; ate?: string | null }): Promise<ResultadoAdmin> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    if (entrada?.estado !== "SUSPENSA" && entrada?.estado !== "LIBERADA") return { sucesso: false, erro: "Ação inválida." };
    await aplicarOverrideManual({ assinaturaId: String(entrada.assinaturaId), estado: entrada.estado, motivo: String(entrada.motivo ?? ""), ate: entrada.ate ?? null, adminId: acesso.sessao.usuario.id });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "override") };
  }
}

/**
 * Concede dias adicionais de cortesia a uma parcela vencida e não paga. O administrador responsável é SEMPRE o da sessão
 * (nunca vem do corpo da chamada); a justificativa é obrigatória. Não quita, não altera vencimento/valor/contrato/Asaas.
 */
export async function concederCortesiaAction(entrada: { assinaturaId: string; cobrancaId?: string; dias: number; justificativa: string }): Promise<ResultadoAdmin & { suspensaoEfetivaEm?: string; limiteResultante?: string }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    const r = await concederCortesia({
      assinaturaId: String(entrada?.assinaturaId),
      cobrancaId: entrada?.cobrancaId ? String(entrada.cobrancaId) : undefined,
      dias: Number(entrada?.dias),
      justificativa: String(entrada?.justificativa ?? ""),
      adminId: acesso.sessao.usuario.id,
    });
    return { sucesso: true, suspensaoEfetivaEm: r.suspensaoEfetivaEm, limiteResultante: r.limiteResultante };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "cortesia") };
  }
}

export async function removerOverrideAction(entrada: { assinaturaId: string; motivo: string }): Promise<ResultadoAdmin> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    await removerOverrideManual({ assinaturaId: String(entrada.assinaturaId), motivo: String(entrada.motivo ?? ""), adminId: acesso.sessao.usuario.id });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "remover override") };
  }
}

export async function conciliarAssinaturaAction(assinaturaId: string): Promise<ResultadoAdmin> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    const r = await conciliarPorAdmin({ assinaturaId: String(assinaturaId), adminId: acesso.sessao.usuario.id });
    return r.ok ? { sucesso: true } : { sucesso: false, erro: `Conciliação não concluída: ${r.erro}` };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "conciliar") };
  }
}

export async function reprocessarEventoAction(eventoId: string): Promise<ResultadoAdmin & { status?: string }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    const status = await reprocessarEvento({ eventoId: String(eventoId), adminId: acesso.sessao.usuario.id });
    return { sucesso: true, status };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "reprocessar") };
  }
}

export async function aprovarCancelamentoAction(entrada: { assinaturaId: string; efetivoEm: string; justificativa: string }): Promise<ResultadoAdmin> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (!ehAdminPlataforma(acesso.sessao.usuario)) return { sucesso: false, erro: NEGADO };
  try {
    await aprovarCancelamento({ assinaturaId: String(entrada.assinaturaId), efetivoEm: String(entrada.efetivoEm), justificativa: String(entrada.justificativa ?? ""), adminId: acesso.sessao.usuario.id });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "aprovar cancelamento") };
  }
}
