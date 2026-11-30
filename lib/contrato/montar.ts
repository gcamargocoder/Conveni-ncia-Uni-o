import { SYSGC } from "@/lib/sysgc";
import { dataContrato, documentoContrato, reaisContrato } from "./formatar";
import type { ClausulaContrato, CodigoPlanoContrato, ContextoContrato, ContratoMontado, ModeloContrato } from "./tipos";

export const ROTULO_PLANO_CONTRATO: Record<CodigoPlanoContrato, { nome: string; duracao: string }> = {
  ANUAL: { nome: "Plano A — Anual Fechado", duracao: "12 meses (12 mensalidades), sem renovação automática" },
  MENSAL: { nome: "Plano B — Anual com Recorrência Contínua", duracao: "mínimo de 12 meses; depois, recorrência mensal contínua até o cancelamento" },
};

/**
 * Texto livre digitado pelo cliente (nome, e-mail) entra no contrato: tira quebras de linha e caracteres de controle para que
 * ninguém consiga "forjar" cláusulas ou campos dentro do texto aceito. Também remove U+0000 (o PostgreSQL não o grava).
 */
export function limparCampoContrato(valor: string, max = 200): string {
  return String(valor ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Monta o texto INTEGRAL do contrato a partir do modelo versionado e dos dados decididos no servidor. Função pura e determinística. */
export function montarContrato(modelo: ModeloContrato, ctx: ContextoContrato): ContratoMontado {
  const plano = ROTULO_PLANO_CONTRATO[ctx.plano.codigo];
  const clausulas: ClausulaContrato[] = modelo.clausulas(ctx);
  const nome = limparCampoContrato(ctx.contratante.nome);
  const email = ctx.contratante.email ? limparCampoContrato(ctx.contratante.email, 254) : "";

  const linhas: string[] = [
    modelo.titulo,
    `${SYSGC.name} — Sistema Conveniência União`,
    `Versão ${modelo.versao} — ${dataContrato(modelo.dataVersao)}`,
    "",
    modelo.avisoJuridico,
    "",
    "CONTRATANTE",
    `Nome ou razão social: ${nome}`,
    `CPF/CNPJ: ${documentoContrato(ctx.contratante.documento)}`,
    `E-mail de cobrança: ${email || "não informado"}`,
    "",
    "PLANO CONTRATADO",
    `Plano: ${plano.nome}`,
    `Valor da mensalidade: ${reaisContrato(ctx.plano.valorMensalCentavos)}`,
    `Duração: ${plano.duracao}`,
    `Data da contratação (horário de Brasília): ${dataContrato(ctx.dataContratacao)}`,
    `Vencimento da primeira mensalidade: ${dataContrato(ctx.dataContratacao)}`,
  ];

  for (const c of clausulas) {
    linhas.push("", `CLÁUSULA ${c.numero} — ${c.titulo.toUpperCase()}`);
    c.itens.forEach((item, i) => linhas.push(`${c.numero}.${i + 1} ${item}`));
  }
  linhas.push("", `Fim do contrato — versão ${modelo.versao}.`);

  return { versao: modelo.versao, dataVersao: modelo.dataVersao, titulo: modelo.titulo, texto: linhas.join("\n"), clausulas };
}
