import { CONTRATO_V1 } from "./versoes/v1";
import { montarContrato } from "./montar";
import type { ContextoContrato, ContratoMontado, ModeloContrato } from "./tipos";

export * from "./tipos";
export { montarContrato, limparCampoContrato, ROTULO_PLANO_CONTRATO } from "./montar";
export { reaisContrato, dataContrato, documentoContrato } from "./formatar";
export { PENDENCIAS_REVISAO_JURIDICA } from "./versoes/v1";

/**
 * Registro das versões do contrato. Versão publicada nunca é editada: uma mudança cria um arquivo novo
 * (versoes/v2.ts), entra aqui e passa a ser a VERSAO_VIGENTE. Aceites antigos continuam apontando para o texto que foi aceito.
 */
export const VERSOES_CONTRATO: Readonly<Record<string, ModeloContrato>> = { [CONTRATO_V1.versao]: CONTRATO_V1 };
export const VERSAO_VIGENTE = CONTRATO_V1.versao;

/** Texto da caixa de seleção (inicialmente desmarcada). Gravado junto com o aceite como evidência do que foi marcado. */
export const textoCheckboxAceite = (versao: string) =>
  `Li o contrato integral acima (versão ${versao}) e aceito todas as suas cláusulas e condições, inclusive o plano, o valor e as regras de cobrança, suspensão e rescisão.`;

export function modeloDaVersao(versao: string): ModeloContrato {
  const m = VERSOES_CONTRATO[versao];
  if (!m) throw new Error(`Versão de contrato desconhecida: ${versao}`);
  return m;
}

/** Monta o contrato da versão vigente (ou de uma versão informada) para o contexto dado. */
export function contratoDaVersaoVigente(ctx: ContextoContrato, versao: string = VERSAO_VIGENTE): ContratoMontado {
  return montarContrato(modeloDaVersao(versao), ctx);
}
