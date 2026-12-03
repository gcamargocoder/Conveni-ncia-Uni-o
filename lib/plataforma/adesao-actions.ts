"use server";

import { verificarAcessoPlataforma } from "@/lib/plataforma/servidor";
import { concederCortesiaAdesao } from "@/services/licenca/adesao.service";
import { listarAdesoesPlataforma, type LinhaAdesaoPlataforma } from "@/services/licenca/adesao-plataforma.service";
import { LicencaErro } from "@/services/licenca/erro";

/**
 * Adesão obrigatória — painel da PLATAFORMA (SYSGC). Autorização SÓ pela sessão da plataforma: o administrador da loja nunca passa daqui,
 * então ninguém concede cortesia a si mesmo. O responsável é sempre o da sessão. Nada aqui chama o Asaas nem toca em cobrança.
 */

function erroSeguro(e: unknown, acao: string): string {
  if (e instanceof LicencaErro) return e.message;
  console.error(`[adesao-admin] ${acao}: ${(e as Error).name}`);
  return "Não foi possível concluir a operação.";
}

export async function listarAdesaoPlataformaAction(): Promise<{ sucesso: boolean; erro?: string; linhas?: LinhaAdesaoPlataforma[] }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    return { sucesso: true, linhas: await listarAdesoesPlataforma() };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "listar") };
  }
}

export async function concederCortesiaAdesaoAction(entrada: { organizacaoId: string; dias: number; justificativa: string }): Promise<{ sucesso: boolean; erro?: string; limiteResultante?: string }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const r = await concederCortesiaAdesao({ organizacaoId: String(entrada?.organizacaoId), dias: Number(entrada?.dias), justificativa: String(entrada?.justificativa ?? ""), adminId: acesso.sessao.administrador.id });
    return { sucesso: true, limiteResultante: r.limiteResultante.toISOString() };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "cortesia de adesão") };
  }
}
