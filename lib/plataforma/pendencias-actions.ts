"use server";

import { verificarAcessoPlataforma } from "@/lib/plataforma/servidor";
import { prisma } from "@/services/prisma/client";
import { sinalizarPagosSemContrato } from "@/services/licenca/checkout.service";
import { iniciarAnalisePendencia, listarPendencias, registrarDecisaoPendencia, type LinhaPendencia, type SituacaoPendencia } from "@/services/licenca/pendencia.service";
import { LicencaErro } from "@/services/licenca/erro";

/**
 * PENDÊNCIAS DE CONCILIAÇÃO — painel da PLATAFORMA (SYSGC). Autorização SÓ pela sessão da plataforma (`verificarAcessoPlataforma`):
 * nenhum usuário de conveniência passa daqui. Só REGISTRA a análise e a decisão do administrador: nada aqui estorna, cancela, cobra,
 * cria contrato, libera acesso ou chama o Asaas. O responsável gravado é sempre o administrador da SESSÃO (nunca um valor vindo da tela).
 */

export interface ResultadoPendencias {
  sucesso: boolean;
  erro?: string;
}

function erroSeguro(e: unknown, acao: string): string {
  if (e instanceof LicencaErro) return e.message;
  console.error(`[pendencias] ${acao}: ${(e as Error).name}`);
  return "Não foi possível concluir a operação.";
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export async function listarPendenciasAction(entrada?: { somenteAbertas?: boolean }): Promise<ResultadoPendencias & { pendencias?: LinhaPendencia[] }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    // Antes de listar, sinaliza os pagamentos de Checkout que ficaram sem contrato além do prazo (a plataforma vê sem depender do cliente abrir a tela).
    await sinalizarPagosSemContrato(prisma, null, new Date()).catch(() => 0);
    const situacoes: SituacaoPendencia[] | undefined = obj(entrada).somenteAbertas === false ? undefined : ["ABERTA", "EM_ANALISE"];
    return { sucesso: true, pendencias: await listarPendencias({ situacoes }) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "listar") };
  }
}

export async function iniciarAnalisePendenciaAction(entrada: { pendenciaId: string }): Promise<ResultadoPendencias> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    await iniciarAnalisePendencia({ pendenciaId: str(obj(entrada).pendenciaId), adminId: acesso.sessao.administrador.id });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "iniciar análise") };
  }
}

export async function registrarDecisaoPendenciaAction(entrada: { pendenciaId: string; decisao: string; justificativa: string; situacaoFinal: "RESOLVIDA" | "DESCARTADA_COM_JUSTIFICATIVA" }): Promise<ResultadoPendencias> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    await registrarDecisaoPendencia({
      pendenciaId: str(e.pendenciaId),
      adminId: acesso.sessao.administrador.id,
      decisao: str(e.decisao),
      justificativa: str(e.justificativa),
      situacaoFinal: e.situacaoFinal === "DESCARTADA_COM_JUSTIFICATIVA" ? "DESCARTADA_COM_JUSTIFICATIVA" : "RESOLVIDA",
    });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "registrar decisão") };
  }
}
