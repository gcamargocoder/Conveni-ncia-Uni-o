/** Formatação PURA usada no texto do contrato e no PDF (sem dependências de servidor ou de interface). */

/** 9900 → "R$ 99,00". Usa só ASCII e o ponto/vírgula brasileiros, para o texto ser idêntico em qualquer ambiente. */
export function reaisContrato(centavos: number): string {
  const negativo = centavos < 0;
  const abs = Math.abs(Math.trunc(centavos));
  const inteiro = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const frac = String(abs % 100).padStart(2, "0");
  return `${negativo ? "-" : ""}R$ ${inteiro},${frac}`;
}

/** "2026-03-04" → "04/03/2026". */
export function dataContrato(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}

/** CPF (11 dígitos) ou CNPJ (14) formatados; qualquer outro tamanho volta como veio. */
export function documentoContrato(doc: string): string {
  const d = doc.replace(/\D/g, "");
  if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  return doc;
}
