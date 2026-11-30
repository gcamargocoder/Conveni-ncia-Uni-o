import type { ContratoAceite, Prisma } from "@prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { VERSAO_VIGENTE } from "@/lib/contrato";
import { validarDadosCobranca, type DadosCobranca } from "@/lib/licenca/dados-cobranca";
import { LicencaErro } from "./erro";

/**
 * USO do aceite numa contratação: toda contratação (Checkout, renovação ou a criação direta de contrato) só pode prosseguir
 * com um aceite VÁLIDO, registrado antes no servidor. Este módulo não conhece o Asaas e não importa nenhum outro serviço de
 * licenciamento (para não criar importação circular). Roda DENTRO da transação de quem vai usar o aceite.
 */

/** Quanto tempo um aceite fica valendo para iniciar a contratação (depois disso é preciso ler e aceitar de novo). */
export const JANELA_ACEITE_MS = 60 * 60 * 1000;

export type FinalidadeAceite = "CONTRATACAO" | "RENOVACAO";

export interface CondicoesAceite {
  planoCodigo: "ANUAL" | "MENSAL";
  mesesCompromisso: number;
  parcelas: number | null;
  /** Dia civil da contratação (âncora): 1º vencimento. O texto aceito afirma esta data; ao usar o aceite ela tem de ser a mesma. */
  ancora: string;
  toleranciaDias: number;
  multaRescisaoPercentual: number;
  precoFixo: boolean;
  avisoDescontinuacaoDias: number;
}

export interface ParametrosUsoAceite {
  aceiteId: string;
  organizacaoId: string;
  /** Quem está usando o aceite: tem de ser o MESMO usuário que aceitou. */
  usuarioId: string | null;
  finalidade: FinalidadeAceite;
  planoCodigo: "ANUAL" | "MENSAL";
  /** Valor vigente do plano agora (centavos): se mudou desde o aceite, o aceite não vale. */
  valorMensalCentavos: number;
  /** Âncora (dia civil) que a contratação vai usar agora. */
  ancora: string;
  agora: Date;
  /** Já consumido por ESTE checkout aberto: permite devolver de novo o mesmo link sem novo aceite. */
  reutilizarDoCheckoutId?: string | null;
}

const MSG_RELER = "O contrato precisa ser lido e aceito novamente.";

/**
 * Carrega o aceite e confere, no servidor, que ele serve para ESTA contratação. Nunca confia no navegador: o aceite é
 * localizado pelo id mas validado contra a organização, o usuário, o plano, o valor, a versão e a data do próprio banco.
 */
export async function validarAceiteParaUso(tx: Prisma.TransactionClient, p: ParametrosUsoAceite): Promise<ContratoAceite> {
  if (typeof p.aceiteId !== "string" || !/^[0-9a-f-]{36}$/i.test(p.aceiteId)) {
    throw new LicencaErro("É preciso ler e aceitar o contrato antes de contratar.", "ACEITE_OBRIGATORIO");
  }
  const aceite = await tx.contratoAceite.findUnique({ where: { id: p.aceiteId } });
  // organização diferente = mesma resposta de "não existe": ninguém descobre aceites de outro cliente
  if (!aceite || aceite.organizacao_id !== p.organizacaoId) throw new LicencaErro("Aceite do contrato não encontrado. Leia e aceite o contrato para contratar.", "ACEITE_INEXISTENTE");
  if (aceite.finalidade !== p.finalidade) throw new LicencaErro("Este aceite não é para esta operação.", "ACEITE_FINALIDADE");
  if (aceite.plano_codigo !== p.planoCodigo) throw new LicencaErro("O plano aceito não é o plano que está sendo contratado.", "ACEITE_PLANO");
  if (p.usuarioId && aceite.usuario_id !== p.usuarioId) throw new LicencaErro("O aceite foi registrado por outro usuário.", "ACEITE_OUTRO_USUARIO");

  const reuso = !!p.reutilizarDoCheckoutId && aceite.checkout_id === p.reutilizarDoCheckoutId;
  if (reuso) return aceite; // o mesmo checkout aberto continua; nada novo é criado

  if (aceite.checkout_id || aceite.contrato_id) throw new LicencaErro("Este aceite já foi usado numa contratação.", "ACEITE_JA_USADO");
  if (p.agora.getTime() - aceite.aceite_em.getTime() > JANELA_ACEITE_MS) throw new LicencaErro(`${MSG_RELER} O aceite anterior expirou.`, "ACEITE_EXPIRADO");
  if (aceite.versao_contrato !== VERSAO_VIGENTE) throw new LicencaErro(`${MSG_RELER} Há uma nova versão do contrato.`, "ACEITE_VERSAO");
  if (aceite.valor_mensal_centavos !== p.valorMensalCentavos) throw new LicencaErro(`${MSG_RELER} O valor do plano mudou.`, "ACEITE_VALOR");
  const cond = aceite.condicoes as unknown as CondicoesAceite;
  if (cond?.ancora !== p.ancora) throw new LicencaErro(`${MSG_RELER} A data da contratação mudou.`, "ACEITE_DATA");
  return aceite;
}

/**
 * Dados de cobrança GRAVADOS no aceite (telefone e endereço), revalidados no servidor antes de irem ao Checkout. Aceite sem eles
 * (anterior a esta regra) não serve para contratar: o cliente refaz a etapa de dados e aceita de novo. Nada é presumido.
 */
export function dadosDeCobrancaDoAceite(a: ContratoAceite): DadosCobranca {
  const v = validarDadosCobranca({
    nome: a.contratante_nome,
    documento: a.contratante_documento,
    email: a.contratante_email,
    telefone: a.contratante_telefone,
    cep: a.contratante_cep,
    logradouro: a.contratante_logradouro,
    numero: a.contratante_numero,
    complemento: a.contratante_complemento,
    bairro: a.contratante_bairro,
    cidade: a.contratante_cidade,
    uf: a.contratante_uf,
  });
  if (!v.ok) throw new LicencaErro("Faltam os dados de cobrança (telefone e endereço) neste aceite. Preencha-os e aceite o contrato novamente.", "DADOS_COBRANCA_AUSENTES");
  return v.dados;
}

/** Liga o aceite ao checkout (uma vez, de NULL para um valor; o banco impede trocar). */
export async function vincularAceiteAoCheckout(tx: Prisma.TransactionClient, aceiteId: string, checkoutId: string): Promise<void> {
  const r = await tx.contratoAceite.updateMany({ where: { id: aceiteId, checkout_id: null, contrato_id: null }, data: { checkout_id: checkoutId } });
  if (r.count !== 1) throw new LicencaErro("Este aceite já foi usado numa contratação.", "ACEITE_JA_USADO");
}

/** Liga o aceite ao contrato criado (e à assinatura), dentro da MESMA transação que criou o contrato. */
export async function vincularAceiteAoContrato(tx: Prisma.TransactionClient, aceiteId: string, contratoId: string, assinaturaId: string): Promise<void> {
  const r = await tx.contratoAceite.updateMany({ where: { id: aceiteId, contrato_id: null }, data: { contrato_id: contratoId, assinatura_id: assinaturaId } });
  if (r.count !== 1) throw new LicencaErro("Este aceite já foi usado em outro contrato.", "ACEITE_JA_USADO");
}

/** Na criação do contrato a partir de um checkout: liga o aceite DAQUELE checkout ao contrato novo (se houver). */
export async function vincularAceiteDoCheckoutAoContrato(tx: Prisma.TransactionClient, checkoutId: string, contratoId: string, assinaturaId: string): Promise<void> {
  await tx.contratoAceite.updateMany({ where: { checkout_id: checkoutId, contrato_id: null }, data: { contrato_id: contratoId, assinatura_id: assinaturaId } });
}

/** Evita importar `hojeLocal` em quem só precisa do dia civil para a âncora. */
export const diaCivil = (d: Date): string => hojeLocal(d);
