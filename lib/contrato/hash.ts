import { createHash } from "node:crypto";

/**
 * Impressão digital (SHA-256, hexadecimal minúsculo) do texto do contrato em UTF-8. É a MESMA conta que o PostgreSQL faz na
 * restrição de `contrato_aceites` (`encode(sha256(convert_to(conteudo, 'UTF8')), 'hex')`): o banco recusa um aceite cujo hash
 * não confira com o texto gravado. Só no servidor (usa node:crypto).
 */
export function sha256Hex(texto: string): string {
  return createHash("sha256").update(texto, "utf8").digest("hex");
}
