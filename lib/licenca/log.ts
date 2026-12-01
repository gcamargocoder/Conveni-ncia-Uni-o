/**
 * Log ESTRUTURADO do licenciamento: uma linha JSON por ocorrência, com os identificadores de correlação (intenção, Checkout, assinatura,
 * cobrança, evento do Asaas) e NUNCA segredos, tokens, documentos, e-mails, telefones, endereços ou dados de cartão.
 * Só aceita campos simples (texto curto, número, booleano) de uma lista fechada: qualquer outro campo é descartado.
 * Em testes fica em silêncio (defina LICENCA_LOG=1 para ver). Em produção vai para a saída padrão, onde o Railway guarda e permite filtrar.
 */
export type NivelLog = "info" | "warn" | "error";

const CAMPOS = new Set([
  "intencaoId", "checkoutId", "assinaturaId", "contratoId", "subscriptionId", "paymentId", "eventoId", "eventoTipo", "organizacaoId",
  "pendenciaId", "tipo", "situacao", "status", "resultado", "tentativas", "codigo", "http", "duracaoMs", "etapa", "total", "dia",
]);

export function logLicenca(nivel: NivelLog, evento: string, campos: Record<string, string | number | boolean | null | undefined> = {}): void {
  if (process.env.VITEST && process.env.LICENCA_LOG !== "1") return;
  const limpo: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(campos)) {
    if (!CAMPOS.has(k) || v === undefined) continue;
    limpo[k] = typeof v === "string" ? v.slice(0, 120) : v;
  }
  const linha = JSON.stringify({ ts: new Date().toISOString(), nivel, modulo: "licenca", evento, ...limpo });
  if (nivel === "error") console.error(linha);
  else if (nivel === "warn") console.warn(linha);
  else console.log(linha);
}
