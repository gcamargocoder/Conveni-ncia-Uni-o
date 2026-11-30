"use server";

import { verificarAcessoPlataforma } from "@/lib/plataforma/servidor";
import { aceiteIntegro, listarAceitesPlataforma, obterAceitePlataforma, pdfDoAceite, type AceitePlataforma } from "@/services/licenca/aceite.service";
import { calcularDescontinuacaoDaAssinatura, calcularMultaDaAssinatura, type DescontinuacaoCalculada, type MultaCalculada } from "@/services/licenca/calculos-contrato.service";
import { LicencaErro } from "@/services/licenca/erro";

/**
 * Contratos aceitos e demonstrativos — painel da PLATAFORMA (SYSGC). Autorização SÓ pela sessão da plataforma
 * (`verificarAcessoPlataforma`): nenhum usuário de conveniência, administrador da loja inclusive, passa daqui. Lê apenas dados de
 * licenciamento (contratos, valores, versões, datas), nunca vendas, estoque ou caixa. Nada aqui chama o Asaas.
 */

export interface ResultadoContratosAdmin {
  sucesso: boolean;
  erro?: string;
}

function erroSeguro(e: unknown, acao: string): string {
  if (e instanceof LicencaErro) return e.message;
  console.error(`[contrato-admin] ${acao}: ${(e as Error).name}`);
  return "Não foi possível concluir a operação.";
}

export async function listarContratosAceitosPlataformaAction(entrada?: { busca?: string }): Promise<ResultadoContratosAdmin & { contratos?: AceitePlataforma[] }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    return { sucesso: true, contratos: await listarAceitesPlataforma({ busca: typeof entrada?.busca === "string" ? entrada.busca : "" }) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "listar") };
  }
}

export interface ContratoAberto {
  id: string;
  versao: string;
  titulo: string;
  texto: string;
  sha256: string;
  /** O texto guardado confere com o hash gravado? */
  integro: boolean;
  aceiteEm: string;
  usuario: { nome: string | null; email: string | null };
  organizacaoId: string;
  contratante: { nome: string; documento: string };
}

/** Abre a cópia EXATA aceita (texto integral gravado), para leitura na tela. */
export async function abrirContratoAceitoPlataformaAction(aceiteId: string): Promise<ResultadoContratosAdmin & { contrato?: ContratoAberto }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const a = await obterAceitePlataforma(String(aceiteId ?? ""));
    if (!a) return { sucesso: false, erro: "Contrato não encontrado." };
    return {
      sucesso: true,
      contrato: {
        id: a.id,
        versao: a.versao_contrato,
        titulo: `Contrato SYSGC - versão ${a.versao_contrato}`,
        texto: a.conteudo,
        sha256: a.conteudo_sha256,
        integro: aceiteIntegro(a),
        aceiteEm: a.aceite_em.toISOString(),
        usuario: { nome: a.usuario_nome, email: a.usuario_email },
        organizacaoId: a.organizacao_id,
        contratante: { nome: a.contratante_nome, documento: a.contratante_documento },
      },
    };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "abrir") };
  }
}

export async function baixarContratoAceitoPlataformaAction(aceiteId: string): Promise<ResultadoContratosAdmin & { arquivo?: { nome: string; tipo: "application/pdf"; base64: string } }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const a = await obterAceitePlataforma(String(aceiteId ?? ""));
    if (!a) return { sucesso: false, erro: "Contrato não encontrado." };
    const { nomeArquivo, bytes } = pdfDoAceite(a);
    return { sucesso: true, arquivo: { nome: nomeArquivo, tipo: "application/pdf", base64: Buffer.from(bytes).toString("base64") } };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "baixar") };
  }
}

/** Demonstrativo da multa de 20% por rescisão antecipada. Só calcula e informa; NÃO cria cobrança. */
export async function calcularMultaRescisaoPlataformaAction(entrada: { assinaturaId: string; dataEfetiva: string }): Promise<ResultadoContratosAdmin & { demonstrativo?: MultaCalculada }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    return { sucesso: true, demonstrativo: await calcularMultaDaAssinatura({ assinaturaId: String(entrada?.assinaturaId ?? ""), dataEfetiva: String(entrada?.dataEfetiva ?? ""), adminId: acesso.sessao.administrador.id }) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "multa") };
  }
}

/** Efeitos da descontinuação definitiva (Cláusula 14). Só calcula e informa; NÃO restitui nem cobra. */
export async function calcularDescontinuacaoPlataformaAction(entrada: { assinaturaId: string; dataEncerramento: string }): Promise<ResultadoContratosAdmin & { demonstrativo?: DescontinuacaoCalculada }> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    return { sucesso: true, demonstrativo: await calcularDescontinuacaoDaAssinatura({ assinaturaId: String(entrada?.assinaturaId ?? ""), dataEncerramento: String(entrada?.dataEncerramento ?? ""), adminId: acesso.sessao.administrador.id }) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "descontinuação") };
  }
}
