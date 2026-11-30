import type { ContratoAceite, Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { ehDataIso, MESES_CONTRATO_ANUAL } from "@/lib/licenca/cronograma";
import { VERSAO_VIGENTE, contratoDaVersaoVigente, dataContrato, limparCampoContrato, ROTULO_PLANO_CONTRATO, textoCheckboxAceite, type ContextoContrato } from "@/lib/contrato";
import { sha256Hex } from "@/lib/contrato/hash";
import { gerarPdfContrato, nomeArquivoContrato } from "@/lib/contrato/pdf";
import { planoTemPrecoFixo, PERCENTUAL_MULTA_RESCISAO, DIAS_AVISO_DESCONTINUACAO } from "@/lib/contrato/regras";
import { DIAS_TOLERANCIA } from "@/lib/licenca/politica";
import { LicencaErro } from "./erro";
import { planoContratavel } from "./contratacao.service";
import { primeiroErro, validarDadosCobranca, type DadosCobranca, type DadosCobrancaEntrada } from "@/lib/licenca/dados-cobranca";
import { JANELA_ACEITE_MS, type CondicoesAceite, type FinalidadeAceite } from "./aceite-uso";
import { iso, registrarHistorico } from "./nucleo";

/**
 * ACEITE DO CONTRATO ELETRÔNICO (servidor). O texto, o plano, o valor, as datas e a identidade do contratante são montados
 * AQUI; do navegador só chegam o código do plano, os dados cadastrais digitados, o "hash" que a tela mostrou e a marcação da
 * caixa. O registro grava o texto integral exato, o hash SHA-256 (conferido de novo pelo banco), o usuário, a data e a versão,
 * e é imutável. Nenhuma função daqui fala com o Asaas.
 */

export interface PreviaContrato {
  finalidade: FinalidadeAceite;
  versao: string;
  dataVersao: string;
  titulo: string;
  texto: string;
  sha256: string;
  checkboxTexto: string;
  plano: { codigo: "ANUAL" | "MENSAL"; nome: string; valorMensalCentavos: number };
  contratante: { nome: string; documento: string; email: string | null };
  /**
   * Dados de cobrança (telefone e endereço) que ficam gravados COM o aceite e vão ao Checkout. Não fazem parte do texto do contrato
   * (a versão e o hash do texto não mudam); null na renovação (usa o cadastro da organização).
   */
  dadosCobranca: DadosCobranca | null;
  /** Dia civil (America/Sao_Paulo) que o texto afirma como data da contratação. */
  dataContratacao: string;
}

function condicoesDoPlano(codigo: "ANUAL" | "MENSAL", ancora: string): CondicoesAceite {
  return {
    planoCodigo: codigo,
    mesesCompromisso: MESES_CONTRATO_ANUAL,
    parcelas: codigo === "ANUAL" ? MESES_CONTRATO_ANUAL : null,
    ancora,
    toleranciaDias: DIAS_TOLERANCIA,
    multaRescisaoPercentual: PERCENTUAL_MULTA_RESCISAO,
    precoFixo: planoTemPrecoFixo(codigo),
    avisoDescontinuacaoDias: DIAS_AVISO_DESCONTINUACAO,
  };
}

function montarPrevia(finalidade: FinalidadeAceite, ctx: ContextoContrato): PreviaContrato {
  const c = contratoDaVersaoVigente(ctx);
  return {
    finalidade,
    versao: c.versao,
    dataVersao: c.dataVersao,
    titulo: c.titulo,
    texto: c.texto,
    sha256: sha256Hex(c.texto),
    checkboxTexto: textoCheckboxAceite(c.versao),
    plano: { codigo: ctx.plano.codigo, nome: ROTULO_PLANO_CONTRATO[ctx.plano.codigo].nome, valorMensalCentavos: ctx.plano.valorMensalCentavos },
    contratante: ctx.contratante,
    dadosCobranca: null,
    dataContratacao: ctx.dataContratacao,
  };
}

/** Contrato integral para o cliente LER antes de aceitar (nova contratação). Valida os dados e o plano no servidor. */
export type EntradaPreviaContratacao = DadosCobrancaEntrada & { planoCodigo: string; agora?: Date };

/** Valida, NO SERVIDOR, o contratante e os dados de cobrança (todos obrigatórios, exceto complemento). Nada é presumido nem preenchido. */
export function validarCobrancaDoAceite(e: DadosCobrancaEntrada): DadosCobranca {
  // O que o cliente digita é LIMPO antes de validar e de gravar: sem quebras de linha nem caracteres de controle (nem U+0000, que o
  // PostgreSQL não aceita). O que é validado, mostrado, aceito e gravado é sempre a MESMA versão limpa.
  const v = validarDadosCobranca({ ...e, nome: limparCampoContrato(String(e.nome ?? "")), email: limparCampoContrato(String(e.email ?? ""), 254) });
  if (!v.ok) {
    // códigos estáveis para os três campos que já existiam; os demais (telefone e endereço) usam o código geral
    const codigo = v.erros.nome ? "NOME_INVALIDO" : v.erros.documento ? "DOCUMENTO_INVALIDO" : v.erros.email ? "EMAIL_INVALIDO" : "DADOS_COBRANCA_INVALIDOS";
    throw new LicencaErro(primeiroErro(v.erros), codigo);
  }
  return v.dados;
}

export async function montarPreviaContratacao(e: EntradaPreviaContratacao): Promise<PreviaContrato> {
  if (e.planoCodigo !== "ANUAL" && e.planoCodigo !== "MENSAL") throw new LicencaErro("Escolha um plano.", "PLANO_INVALIDO");
  const dados = validarCobrancaDoAceite(e);
  const { valor } = await planoContratavel(e.planoCodigo);
  const agora = e.agora ?? new Date();
  const previa = montarPrevia("CONTRATACAO", {
    plano: { codigo: e.planoCodigo, valorMensalCentavos: valor },
    contratante: { nome: dados.nome, documento: dados.documento, email: dados.email },
    dataContratacao: hojeLocal(agora),
  });
  return { ...previa, dadosCobranca: dados };
}

/** Início do novo contrato numa renovação: no fim do atual (continuidade) ou hoje, se o atual já terminou. */
const inicioDaRenovacao = (fim: string, hoje: string): string => (fim > hoje ? fim : hoje);

/** Contrato integral para a RENOVAÇÃO do Plano A (novo contrato de 12 meses). Dados do contratante vêm do cadastro da organização. */
export async function montarPreviaRenovacao(e: { assinaturaId: string; agora?: Date }): Promise<PreviaContrato> {
  const agora = e.agora ?? new Date();
  const a = await prisma.assinatura.findUnique({ where: { id: e.assinaturaId }, include: { plano: true, organizacao: true, contratos: { orderBy: { ciclo_numero: "asc" } } } });
  if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
  const ultimo = a.contratos[a.contratos.length - 1];
  if (!ultimo || ultimo.tipo !== "ANUAL" || !ultimo.fim) throw new LicencaErro("Apenas contratos anuais têm renovação.", "SEM_RENOVACAO");
  if (!a.plano.ativo || a.plano.valor_centavos === null) throw new LicencaErro("O valor do plano anual ainda não foi definido. Fale com o suporte.", "PRECO_NAO_DEFINIDO");
  if (!a.organizacao.documento) throw new LicencaErro("Cadastro do contratante incompleto. Fale com o suporte.", "CADASTRO_INCOMPLETO");
  return montarPrevia("RENOVACAO", {
    plano: { codigo: "ANUAL", valorMensalCentavos: a.plano.valor_centavos },
    contratante: { nome: a.organizacao.nome, documento: a.organizacao.documento, email: a.organizacao.email_cobranca },
    dataContratacao: inicioDaRenovacao(iso(ultimo.fim), hojeLocal(agora)),
  });
}

export interface EntradaAceite extends DadosCobrancaEntrada {
  organizacaoId: string;
  finalidade: FinalidadeAceite;
  planoCodigo: string;
  nome: string;
  documento: string;
  email?: string | null;
  /** Só na renovação: a assinatura que está sendo renovada. */
  assinaturaId?: string;
  /** Quem aceita (login autenticado da loja, vindo da sessão no servidor). */
  usuario: { id: string; nome: string; email: string };
  ip: string | null;
  userAgent: string | null;
  /** Versão e hash que a TELA mostrou: servem só para detectar contrato mudado/adulterado entre a leitura e o aceite. */
  versaoExibida: string;
  hashExibido: string;
  /** A caixa de seleção. Só `true` conta. */
  checkboxMarcado: boolean;
  agora?: Date;
}

export interface ResultadoAceite {
  aceiteId: string;
  sha256: string;
  versao: string;
  /** true = cliques repetidos: devolveu o aceite que já existia (nenhum duplicado foi gravado). */
  reaproveitado: boolean;
}

/**
 * Registra o aceite. Falha (sem gravar nada) se a caixa não estiver marcada, se o contrato exibido não for exatamente o que o
 * servidor monta agora (versão, plano, valor, data ou contratante diferentes) ou se os dados não passarem na validação.
 * Idempotente por (organização, usuário, plano, finalidade, texto): cliques simultâneos geram UM registro só.
 */
export async function registrarAceite(e: EntradaAceite): Promise<ResultadoAceite> {
  if (e.checkboxMarcado !== true) throw new LicencaErro("Para continuar, marque a caixa confirmando a leitura e o aceite do contrato.", "ACEITE_OBRIGATORIO");
  const agora = e.agora ?? new Date();

  const previa = e.finalidade === "RENOVACAO" ? await montarPreviaRenovacao({ assinaturaId: String(e.assinaturaId ?? ""), agora }) : await montarPreviaContratacao({ ...e, planoCodigo: e.planoCodigo, agora });
  if (previa.plano.codigo !== e.planoCodigo) throw new LicencaErro("O plano do contrato não confere com o plano escolhido.", "ACEITE_PLANO");
  if (e.versaoExibida !== previa.versao) throw new LicencaErro("O contrato foi atualizado. Leia a nova versão antes de aceitar.", "CONTRATO_ATUALIZADO");
  if (typeof e.hashExibido !== "string" || e.hashExibido.toLowerCase() !== previa.sha256) throw new LicencaErro("O contrato exibido não confere com o contrato atual (plano, valor, data ou dados mudaram). Releia antes de aceitar.", "CONTRATO_DIVERGENTE");

  const org = await prisma.organizacao.findUnique({ where: { id: e.organizacaoId }, select: { id: true } });
  if (!org) throw new LicencaErro("Organização não encontrada.", "ORGANIZACAO_INEXISTENTE");
  if (e.finalidade === "RENOVACAO") {
    const a = await prisma.assinatura.findUnique({ where: { id: String(e.assinaturaId) }, select: { organizacao_id: true } });
    if (!a || a.organizacao_id !== org.id) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
  }

  const dados: Prisma.ContratoAceiteUncheckedCreateInput = {
    organizacao_id: org.id,
    finalidade: e.finalidade,
    usuario_id: e.usuario.id,
    usuario_nome: e.usuario.nome.slice(0, 200),
    usuario_email: e.usuario.email.slice(0, 254),
    contratante_nome: previa.contratante.nome,
    contratante_documento: previa.contratante.documento,
    contratante_email: previa.contratante.email,
    contratante_telefone: previa.dadosCobranca?.telefone ?? null,
    contratante_cep: previa.dadosCobranca?.cep ?? null,
    contratante_logradouro: previa.dadosCobranca?.logradouro ?? null,
    contratante_numero: previa.dadosCobranca?.numero ?? null,
    contratante_complemento: previa.dadosCobranca?.complemento ?? null,
    contratante_bairro: previa.dadosCobranca?.bairro ?? null,
    contratante_cidade: previa.dadosCobranca?.cidade ?? null,
    contratante_uf: previa.dadosCobranca?.uf ?? null,
    plano_codigo: previa.plano.codigo,
    valor_mensal_centavos: previa.plano.valorMensalCentavos,
    condicoes: condicoesDoPlano(previa.plano.codigo, previa.dataContratacao) as unknown as Prisma.InputJsonValue,
    versao_contrato: previa.versao,
    conteudo: previa.texto,
    conteudo_sha256: previa.sha256,
    checkbox_marcado: true,
    checkbox_texto: previa.checkboxTexto,
    aceite_em: agora,
    data_referencia: new Date(`${hojeLocal(agora)}T00:00:00.000Z`),
    ip: e.ip?.slice(0, 64) ?? null,
    user_agent: e.userAgent?.slice(0, 300) ?? null,
  };

  // Cliques repetidos/simultâneos: uma trava por (organização, usuário, plano, finalidade, texto) serializa os pedidos; quem chega
  // depois encontra o aceite recém-registrado (ainda dentro da janela de validade) e o reaproveita. Um aceite ANTIGO, fora da
  // janela, nunca é devolvido no lugar de um novo: o cliente que aceita de novo gera uma nova prova.
  // Os dados de cobrança entram na chave e na busca: um aceite com OUTRO endereço/telefone nunca reaproveita o anterior.
  const chave = [org.id, e.usuario.id, previa.plano.codigo, e.finalidade, previa.sha256, sha256Hex(JSON.stringify(previa.dadosCobranca))].join("|");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${chave}, 0))`;
    const existente = await tx.contratoAceite.findFirst({
      where: { organizacao_id: org.id, usuario_id: e.usuario.id, plano_codigo: previa.plano.codigo, finalidade: e.finalidade, conteudo_sha256: previa.sha256, checkout_id: null, contrato_id: null, aceite_em: { gte: new Date(agora.getTime() - JANELA_ACEITE_MS) },
        contratante_telefone: dados.contratante_telefone, contratante_cep: dados.contratante_cep, contratante_logradouro: dados.contratante_logradouro, contratante_numero: dados.contratante_numero,
        contratante_complemento: dados.contratante_complemento, contratante_bairro: dados.contratante_bairro, contratante_cidade: dados.contratante_cidade, contratante_uf: dados.contratante_uf },
      orderBy: { aceite_em: "desc" },
      select: { id: true },
    });
    if (existente) return { aceiteId: existente.id, sha256: previa.sha256, versao: previa.versao, reaproveitado: true };

    const c = await tx.contratoAceite.create({ data: dados, select: { id: true } });
    await registrarHistorico(tx, {
      organizacaoId: org.id,
      assinaturaId: e.finalidade === "RENOVACAO" ? e.assinaturaId : null,
      tipo: "ACAO",
      origem: "CLIENTE",
      acao: "CONTRATO_ACEITO",
      usuarioId: e.usuario.id,
      motivo: `Contrato versão ${previa.versao} aceito (${e.finalidade === "RENOVACAO" ? "renovação" : "contratação"}, plano ${previa.plano.codigo}, ${previa.plano.valorMensalCentavos} centavos/mês). Aceite ${c.id}, hash ${previa.sha256.slice(0, 16)}…. Ainda NÃO é pagamento.`,
      detalhes: { aceiteId: c.id, versao: previa.versao, sha256: previa.sha256 },
    });
    return { aceiteId: c.id, sha256: previa.sha256, versao: previa.versao, reaproveitado: false };
  });
}

// =========================================================================== consulta e cópia (PDF)

export interface AceiteResumo {
  id: string;
  finalidade: string;
  versao: string;
  planoCodigo: string;
  planoNome: string;
  valorMensalCentavos: number;
  aceiteEm: string;
  dataReferencia: string;
  sha256: string;
  contratante: { nome: string; documento: string };
  /** Situação do aceite: ainda sem uso, em checkout, ou ligado a um contrato. */
  situacao: "AGUARDANDO_USO" | "EM_CHECKOUT" | "EM_CONTRATO";
  contratoId: string | null;
  assinaturaId: string | null;
}

const resumir = (a: ContratoAceite): AceiteResumo => ({
  id: a.id,
  finalidade: a.finalidade,
  versao: a.versao_contrato,
  planoCodigo: a.plano_codigo,
  planoNome: ROTULO_PLANO_CONTRATO[a.plano_codigo as "ANUAL" | "MENSAL"]?.nome ?? a.plano_codigo,
  valorMensalCentavos: a.valor_mensal_centavos,
  aceiteEm: a.aceite_em.toISOString(),
  dataReferencia: iso(a.data_referencia),
  sha256: a.conteudo_sha256,
  contratante: { nome: a.contratante_nome, documento: a.contratante_documento },
  situacao: a.contrato_id ? "EM_CONTRATO" : a.checkout_id ? "EM_CHECKOUT" : "AGUARDANDO_USO",
  contratoId: a.contrato_id,
  assinaturaId: a.assinatura_id,
});

/** Aceites DA ORGANIZAÇÃO (nunca de outra), do mais novo para o mais antigo. Sem o texto integral (só metadados). */
export async function listarAceitesDaOrganizacao(organizacaoId: string, limite = 50): Promise<AceiteResumo[]> {
  const itens = await prisma.contratoAceite.findMany({ where: { organizacao_id: organizacaoId }, orderBy: { aceite_em: "desc" }, take: Math.min(Math.max(limite, 1), 200) });
  return itens.map(resumir);
}

/** O aceite SÓ se for da organização informada; senão `null` (igual a "não existe"). */
export async function obterAceiteDaOrganizacao(organizacaoId: string, aceiteId: string): Promise<ContratoAceite | null> {
  if (!/^[0-9a-f-]{36}$/i.test(String(aceiteId))) return null;
  const a = await prisma.contratoAceite.findUnique({ where: { id: aceiteId } });
  return a && a.organizacao_id === organizacaoId ? a : null;
}

export interface AceitePlataforma extends AceiteResumo {
  organizacao: { id: string; nome: string };
  usuario: { nome: string | null; email: string | null };
}

/** Painel SYSGC: aceites de todos os clientes, com busca por nome/documento do contratante. Só metadados. */
export async function listarAceitesPlataforma(p: { busca?: string; limite?: number } = {}): Promise<AceitePlataforma[]> {
  const busca = (p.busca ?? "").trim().slice(0, 100);
  const digitos = busca.replace(/\D/g, "");
  const itens = await prisma.contratoAceite.findMany({
    where: busca
      ? { OR: [{ contratante_nome: { contains: busca, mode: "insensitive" } }, ...(digitos.length >= 3 ? [{ contratante_documento: { contains: digitos } }] : []), { organizacao: { nome: { contains: busca, mode: "insensitive" } } }] }
      : undefined,
    orderBy: { aceite_em: "desc" },
    take: Math.min(Math.max(p.limite ?? 100, 1), 300),
    include: { organizacao: { select: { id: true, nome: true } } },
  });
  return itens.map((a) => ({ ...resumir(a), organizacao: a.organizacao, usuario: { nome: a.usuario_nome, email: a.usuario_email } }));
}

export async function obterAceitePlataforma(aceiteId: string): Promise<ContratoAceite | null> {
  if (!/^[0-9a-f-]{36}$/i.test(String(aceiteId))) return null;
  return prisma.contratoAceite.findUnique({ where: { id: aceiteId } });
}

/** Confere que o texto guardado continua sendo exatamente o que foi aceito (hash recalculado). */
export const aceiteIntegro = (a: Pick<ContratoAceite, "conteudo" | "conteudo_sha256">): boolean => sha256Hex(a.conteudo) === a.conteudo_sha256;

/** PDF da CÓPIA EXATA aceita: gerado do texto gravado (não do modelo atual), com identificação no cabeçalho e no rodapé. */
export function pdfDoAceite(a: ContratoAceite): { nomeArquivo: string; bytes: Uint8Array } {
  if (!aceiteIntegro(a)) throw new LicencaErro("A integridade do contrato aceito não pôde ser confirmada. Fale com o suporte.", "ACEITE_CORROMPIDO");
  const quando = a.aceite_em;
  const bytes = gerarPdfContrato({
    texto: a.conteudo,
    titulo: `Contrato SYSGC - versao ${a.versao_contrato} - ${ROTULO_PLANO_CONTRATO[a.plano_codigo as "ANUAL" | "MENSAL"]?.nome ?? a.plano_codigo}`,
    rodape: `Contrato ${a.id} - versao ${a.versao_contrato} - aceito em ${dataContrato(iso(a.data_referencia))} - SHA-256 ${a.conteudo_sha256.slice(0, 32)}`,
    dataCriacao: ehDataIso(iso(a.data_referencia)) ? iso(a.data_referencia) : undefined,
  });
  void quando;
  return { nomeArquivo: nomeArquivoContrato({ versao: a.versao_contrato, plano: a.plano_codigo, aceiteId: a.id }), bytes };
}

/** PDF da versão apresentada ANTES do aceite (prévia): identificada como tal, sem número de aceite. */
export function pdfDaPrevia(p: PreviaContrato): { nomeArquivo: string; bytes: Uint8Array } {
  const bytes = gerarPdfContrato({
    texto: p.texto,
    titulo: `Contrato SYSGC - versao ${p.versao} - ${p.plano.nome} - PREVIA (ainda nao aceito)`,
    rodape: `PREVIA, ainda nao aceito - versao ${p.versao} - SHA-256 ${p.sha256.slice(0, 32)}`,
  });
  return { nomeArquivo: nomeArquivoContrato({ versao: p.versao, plano: `${p.plano.codigo}-previa`, aceiteId: p.sha256 }), bytes };
}

export { VERSAO_VIGENTE };
