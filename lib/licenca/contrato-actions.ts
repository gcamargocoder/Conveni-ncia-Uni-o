"use server";

import { verificarAcesso, obterIp, obterUserAgent } from "@/lib/auth/servidor";
import { prisma } from "@/services/prisma/client";
import { organizacaoAtualOuCriar, organizacaoDaInstalacao } from "@/services/licenca/avaliacao.service";
import { LicencaErro } from "@/services/licenca/erro";
import { contratacaoRealFechada, MENSAGEM_CONTRATACAO_FECHADA } from "@/lib/licenca/config";
import { salvarPreCadastro, type SituacaoPreCadastro } from "@/services/licenca/precadastro.service";
import { consultarCep, type EnderecoDoCep } from "@/lib/licenca/cep";
import {
  listarAceitesDaOrganizacao,
  montarPreviaContratacao,
  montarPreviaRenovacao,
  obterAceiteDaOrganizacao,
  pdfDaPrevia,
  pdfDoAceite,
  registrarAceite,
  type AceiteResumo,
  type PreviaContrato,
} from "@/services/licenca/aceite.service";

/**
 * Contrato eletrônico — ações do CLIENTE (área Assinatura). Todas exigem o administrador da loja e continuam disponíveis com a
 * assinatura SUSPENSA (a cópia do contrato aceito e a renovação/contratação ficam na tela Assinatura). Nada aqui chama o Asaas.
 * O texto, o plano, o valor, as datas e a identidade são montados no servidor; do navegador chegam só os campos digitados, o
 * hash que a tela exibiu (para detectar contrato mudado) e a marcação da caixa.
 */

export interface ResultadoContratoAction {
  sucesso: boolean;
  erro?: string;
}

export interface ArquivoBaixado {
  nome: string;
  tipo: "application/pdf";
  base64: string;
}

function erroSeguro(e: unknown, acao: string): string {
  if (e instanceof LicencaErro) return e.message;
  console.error(`[contrato] ${acao}: ${(e as Error).name}`);
  return "Não foi possível concluir a operação. Tente novamente em instantes ou fale com o suporte.";
}

const paraBase64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/**
 * Dados da contratação: plano + dados de cobrança. TUDO é revalidado no servidor (a tela só ajuda). Telefone, CEP, rua, número,
 * bairro, cidade e estado são obrigatórios; complemento é opcional. Nada de cartão passa por aqui.
 */
export interface EntradaContrato {
  planoCodigo: string;
  nome: string;
  documento: string;
  email?: string;
  telefone?: string;
  cep?: string;
  logradouro?: string;
  numero?: string;
  complemento?: string;
  bairro?: string;
  cidade?: string;
  uf?: string;
}

const texto = (v: unknown): string => String(v ?? "");

/** Só os campos conhecidos, sempre como texto (nada mais do navegador chega ao serviço). */
function dadosDaEntrada(e: EntradaContrato) {
  return {
    planoCodigo: texto(e?.planoCodigo),
    nome: texto(e?.nome),
    documento: texto(e?.documento),
    email: texto(e?.email),
    telefone: texto(e?.telefone),
    cep: texto(e?.cep),
    logradouro: texto(e?.logradouro),
    numero: texto(e?.numero),
    complemento: texto(e?.complemento),
    bairro: texto(e?.bairro),
    cidade: texto(e?.cidade),
    uf: texto(e?.uf),
  };
}

/** Consulta de CEP para preencher o endereço (conveniência; o servidor revalida tudo no aceite). Só administrador da loja logado. */
export async function consultarCepAction(cep: string): Promise<ResultadoContratoAction & { endereco?: EnderecoDoCep; motivo?: string }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  const r = await consultarCep(cep);
  return r.ok ? { sucesso: true, endereco: r.endereco } : { sucesso: false, erro: r.mensagem, motivo: r.motivo };
}

/**
 * Salva (ou completa) o PRÉ-CADASTRO da organização: dados do contratante e de cobrança, aos poucos. Não é aceite, não é contratação e não
 * cria nada no Asaas. Só administrador da loja; continua disponível com o acesso suspenso por falta de contratação (é por aqui que se regulariza).
 */
export async function salvarPreCadastroAction(entrada: Omit<EntradaContrato, "planoCodigo">): Promise<ResultadoContratoAction & { preCadastro?: SituacaoPreCadastro }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoAtualOuCriar();
    const { nome, documento, email, telefone, cep, logradouro, numero, complemento, bairro, cidade, uf } = dadosDaEntrada({ planoCodigo: "", ...entrada });
    const preCadastro = await salvarPreCadastro({ organizacaoId: org.id, entrada: { nome, documento, email, telefone, cep, logradouro, numero, complemento, bairro, cidade, uf }, usuarioId: acesso.sessao.usuario.id });
    return { sucesso: true, preCadastro };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "pré-cadastro") };
  }
}

/** Contrato INTEGRAL para o cliente ler antes de aceitar (contratação). Ler/baixar não é aceitar e não grava nada. */
export async function prepararContratoAction(entrada: EntradaContrato): Promise<ResultadoContratoAction & { contrato?: PreviaContrato }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const contrato = await montarPreviaContratacao(dadosDaEntrada(entrada));
    return { sucesso: true, contrato };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "preparar") };
  }
}

export interface EntradaAceitarContrato extends EntradaContrato {
  /** Versão e hash exibidos na tela: só servem para o servidor detectar que o contrato mudou entre a leitura e o aceite. */
  versao: string;
  hash: string;
  /** A caixa de seleção. Só `true` conta. */
  aceite: boolean;
}

/**
 * Registra o ACEITE (contratação). Só `aceite === true` vale. Devolve o id do aceite, que é a ÚNICA coisa que libera o passo
 * seguinte (Checkout). O aceite não é pagamento e não cria contrato.
 */
export async function aceitarContratoAction(entrada: EntradaAceitarContrato): Promise<ResultadoContratoAction & { aceiteId?: string; reaproveitado?: boolean }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  // Portão da contratação real: sem ele aberto não se grava aceite de contratação (não há contratação a registrar).
  if (contratacaoRealFechada()) return { sucesso: false, erro: MENSAGEM_CONTRATACAO_FECHADA };
  if (entrada?.aceite !== true) return { sucesso: false, erro: "Para continuar, marque a caixa confirmando a leitura e o aceite do contrato." };
  try {
    const org = await organizacaoAtualOuCriar();
    const u = acesso.sessao.usuario;
    const r = await registrarAceite({
      organizacaoId: org.id,
      finalidade: "CONTRATACAO",
      ...dadosDaEntrada(entrada),
      usuario: { id: u.id, nome: u.nome, email: u.email },
      ip: await obterIp(),
      userAgent: await obterUserAgent(),
      versaoExibida: String(entrada.versao ?? ""),
      hashExibido: String(entrada.hash ?? ""),
      checkboxMarcado: entrada.aceite === true,
    });
    return { sucesso: true, aceiteId: r.aceiteId, reaproveitado: r.reaproveitado };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "aceitar") };
  }
}

async function assinaturaMaisRecente() {
  const org = await organizacaoDaInstalacao();
  return org ? prisma.assinatura.findFirst({ where: { organizacao_id: org.id }, orderBy: { created_at: "desc" } }) : null;
}

/** Contrato integral da RENOVAÇÃO (novo contrato de 12 meses do Plano A), para ler antes de aceitar. */
export async function prepararRenovacaoAction(): Promise<ResultadoContratoAction & { contrato?: PreviaContrato }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const a = await assinaturaMaisRecente();
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    return { sucesso: true, contrato: await montarPreviaRenovacao({ assinaturaId: a.id }) };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "preparar renovação") };
  }
}

export async function aceitarRenovacaoAction(entrada: { versao: string; hash: string; aceite: boolean }): Promise<ResultadoContratoAction & { aceiteId?: string }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (entrada?.aceite !== true) return { sucesso: false, erro: "Para continuar, marque a caixa confirmando a leitura e o aceite do contrato." };
  try {
    const a = await assinaturaMaisRecente();
    if (!a) return { sucesso: false, erro: "Assinatura não encontrada." };
    const org = await prisma.organizacao.findUniqueOrThrow({ where: { id: a.organizacao_id } });
    const u = acesso.sessao.usuario;
    const r = await registrarAceite({
      organizacaoId: org.id,
      finalidade: "RENOVACAO",
      assinaturaId: a.id,
      planoCodigo: "ANUAL",
      nome: org.nome,
      documento: org.documento ?? "",
      email: org.email_cobranca,
      usuario: { id: u.id, nome: u.nome, email: u.email },
      ip: await obterIp(),
      userAgent: await obterUserAgent(),
      versaoExibida: String(entrada.versao ?? ""),
      hashExibido: String(entrada.hash ?? ""),
      checkboxMarcado: entrada.aceite === true,
    });
    return { sucesso: true, aceiteId: r.aceiteId };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "aceitar renovação") };
  }
}

/** PDF da versão apresentada ANTES do aceite (prévia). Não grava nada. */
export async function baixarPreviaContratoAction(entrada: EntradaContrato): Promise<ResultadoContratoAction & { arquivo?: ArquivoBaixado }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const previa = await montarPreviaContratacao(dadosDaEntrada(entrada));
    const { nomeArquivo, bytes } = pdfDaPrevia(previa);
    return { sucesso: true, arquivo: { nome: nomeArquivo, tipo: "application/pdf", base64: paraBase64(bytes) } };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "baixar prévia") };
  }
}

/** Contratos aceitos DESTA organização (vigente e histórico), sem o texto integral. Disponível durante a suspensão. */
export async function listarContratosAceitosAction(): Promise<ResultadoContratoAction & { contratos?: AceiteResumo[] }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    return { sucesso: true, contratos: org ? await listarAceitesDaOrganizacao(org.id) : [] };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "listar contratos") };
  }
}

/** Baixa a CÓPIA EXATA (PDF) do contrato aceito. Só aceites desta organização; qualquer outro id responde como "não encontrado". */
export async function baixarContratoAceitoAction(aceiteId: string): Promise<ResultadoContratoAction & { arquivo?: ArquivoBaixado }> {
  const acesso = await verificarAcesso("admin", { licenca: "isento" });
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  try {
    const org = await organizacaoDaInstalacao();
    const aceite = org ? await obterAceiteDaOrganizacao(org.id, String(aceiteId ?? "")) : null;
    if (!aceite) return { sucesso: false, erro: "Contrato não encontrado." };
    const { nomeArquivo, bytes } = pdfDoAceite(aceite);
    return { sucesso: true, arquivo: { nome: nomeArquivo, tipo: "application/pdf", base64: paraBase64(bytes) } };
  } catch (e) {
    return { sucesso: false, erro: erroSeguro(e, "baixar contrato") };
  }
}
