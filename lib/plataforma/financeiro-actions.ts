"use server";

import { verificarAcessoPlataforma } from "@/lib/plataforma/servidor";
import {
  abrirRestituicaoDeDescontinuacao,
  abrirRestituicaoManual,
  aprovarRestituicao,
  cancelarRestituicao,
  executarRestituicao,
  listarControleFinanceiro,
  perdoarMulta,
  registrarRecebimentoMulta,
  type LinhaHistoricoFinanceiro,
  type LinhaMulta,
  type LinhaRestituicao,
} from "@/services/licenca/financeiro-admin.service";
import { LicencaErro } from "@/services/licenca/erro";

/**
 * Controle administrativo de MULTAS e RESTITUIÇÕES — painel da PLATAFORMA (SYSGC). Autorização SÓ pela sessão da plataforma
 * (`verificarAcessoPlataforma`): nenhum usuário de conveniência passa daqui. Só REGISTRA o que a SYSGC decide e executa
 * manualmente, fora do sistema: nada aqui cobra, estorna, chama o Asaas ou envia mensagem. Valida tudo no servidor; o
 * responsável gravado é sempre o administrador da SESSÃO (nunca um valor vindo da tela).
 */

export interface ResultadoFinanceiro {
  sucesso: boolean;
  erro?: string;
}

function erroSeguro(e: unknown, acao: string): string {
  if (e instanceof LicencaErro) return e.message;
  console.error(`[financeiro-admin] ${acao}: ${(e as Error).name}`);
  return "Não foi possível concluir a operação.";
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export async function listarControleFinanceiroAction(): Promise<ResultadoFinanceiro & { multas?: LinhaMulta[]; restituicoes?: LinhaRestituicao[]; historico?: LinhaHistoricoFinanceiro[] }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    return { sucesso: true, ...(await listarControleFinanceiro()) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "listar") };
  }
}

export async function registrarRecebimentoMultaAction(entrada: { multaId: string; valorCentavos: number; recebidoEm: string; comprovanteRef?: string; observacao?: string; chave: string; confirmar: boolean }): Promise<ResultadoFinanceiro & { repetido?: boolean; estado?: string; saldoCentavos?: number }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    const r = await registrarRecebimentoMulta({ multaId: str(e.multaId), adminId: acesso.sessao.administrador.id, valorCentavos: e.valorCentavos as number, recebidoEm: str(e.recebidoEm), comprovanteRef: str(e.comprovanteRef), observacao: str(e.observacao), chave: str(e.chave), confirmar: e.confirmar === true });
    return { sucesso: true, repetido: r.repetido, estado: r.estado, saldoCentavos: r.saldoCentavos };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "recebimento de multa") };
  }
}

export async function perdoarMultaAction(entrada: { multaId: string; justificativa: string; dataPerdao?: string; confirmar: boolean }): Promise<ResultadoFinanceiro> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    await perdoarMulta({ multaId: str(e.multaId), adminId: acesso.sessao.administrador.id, justificativa: str(e.justificativa), dataPerdao: str(e.dataPerdao) || null, confirmar: e.confirmar === true });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "perdão de multa") };
  }
}

export async function abrirRestituicaoDescontinuacaoAction(entrada: { assinaturaId: string; dataEncerramento: string }): Promise<ResultadoFinanceiro & { id?: string; repetido?: boolean }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    const r = await abrirRestituicaoDeDescontinuacao({ assinaturaId: str(e.assinaturaId), dataEncerramento: str(e.dataEncerramento), adminId: acesso.sessao.administrador.id });
    return { sucesso: true, id: r.id, repetido: r.repetido };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "restituição de descontinuação") };
  }
}

export async function abrirRestituicaoManualAction(entrada: { assinaturaId: string; valorCentavos: number; motivo: string; chave: string; confirmar: boolean }): Promise<ResultadoFinanceiro & { id?: string; repetido?: boolean }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    const r = await abrirRestituicaoManual({ assinaturaId: str(e.assinaturaId), adminId: acesso.sessao.administrador.id, valorCentavos: e.valorCentavos as number, motivo: str(e.motivo), chave: str(e.chave), confirmar: e.confirmar === true });
    return { sucesso: true, id: r.id, repetido: r.repetido };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "restituição manual") };
  }
}

export async function aprovarRestituicaoAction(entrada: { id: string; valorAprovadoCentavos: number; justificativa?: string; confirmar: boolean }): Promise<ResultadoFinanceiro> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    await aprovarRestituicao({ id: str(e.id), adminId: acesso.sessao.administrador.id, valorAprovadoCentavos: e.valorAprovadoCentavos as number, justificativa: str(e.justificativa), confirmar: e.confirmar === true });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "aprovar restituição") };
  }
}

export async function executarRestituicaoAction(entrada: { id: string; valorRestituidoCentavos: number; executadaEm: string; comprovanteRef?: string; observacoes?: string; confirmar: boolean }): Promise<ResultadoFinanceiro> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    await executarRestituicao({ id: str(e.id), adminId: acesso.sessao.administrador.id, valorRestituidoCentavos: e.valorRestituidoCentavos as number, executadaEm: str(e.executadaEm), comprovanteRef: str(e.comprovanteRef), observacoes: str(e.observacoes), confirmar: e.confirmar === true });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "executar restituição") };
  }
}

export async function cancelarRestituicaoAction(entrada: { id: string; justificativa: string; confirmar: boolean }): Promise<ResultadoFinanceiro> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const e = obj(entrada);
    await cancelarRestituicao({ id: str(e.id), adminId: acesso.sessao.administrador.id, justificativa: str(e.justificativa), confirmar: e.confirmar === true });
    return { sucesso: true };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "cancelar restituição") };
  }
}
