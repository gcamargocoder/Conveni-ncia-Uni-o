/**
 * Datas de calendário do licenciamento. Tudo é "YYYY-MM-DD" (dia civil da loja, America/Sao_Paulo), nunca um instante:
 * assim o prazo não muda com o fuso do servidor (UTC no Railway) nem com o relógio do navegador.
 */

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export function ehDataIso(valor: unknown): valor is string {
  if (typeof valor !== "string") return false;
  const m = ISO.exec(valor);
  if (!m) return false;
  const [a, mes, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(a, mes - 1, d));
  return dt.getUTCFullYear() === a && dt.getUTCMonth() === mes - 1 && dt.getUTCDate() === d;
}

function partes(iso: string): [number, number, number] {
  const m = ISO.exec(iso);
  if (!m) throw new Error(`Data inválida: ${iso}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

const doisDigitos = (n: number) => String(n).padStart(2, "0");
const diasNoMes = (ano: number, mes: number) => new Date(Date.UTC(ano, mes, 0)).getUTCDate(); // mes: 1-12

/** Soma meses mantendo o dia de ÂNCORA; se o mês não tem o dia (31 → fevereiro), usa o último dia do mês. */
export function somarMeses(iso: string, meses: number): string {
  const [a, m, d] = partes(iso);
  const total = a * 12 + (m - 1) + meses;
  const ano = Math.floor(total / 12);
  const mes = (total % 12) + 1;
  return `${ano}-${doisDigitos(mes)}-${doisDigitos(Math.min(d, diasNoMes(ano, mes)))}`;
}

export function somarDiasIso(iso: string, dias: number): string {
  const [a, m, d] = partes(iso);
  const dt = new Date(Date.UTC(a, m - 1, d + dias));
  return `${dt.getUTCFullYear()}-${doisDigitos(dt.getUTCMonth() + 1)}-${doisDigitos(dt.getUTCDate())}`;
}

/** Diferença em dias corridos (b − a). Positivo quando b é depois de a. */
export function diferencaDias(a: string, b: string): number {
  const [aa, am, ad] = partes(a);
  const [ba, bm, bd] = partes(b);
  return Math.round((Date.UTC(ba, bm - 1, bd) - Date.UTC(aa, am - 1, ad)) / 86_400_000);
}

export interface ParcelaPrevista {
  numero: number;
  vencimento: string;
}

/**
 * Cronograma mensal ancorado no dia da primeira cobrança: parcela n vence em `somarMeses(inicio, n-1)`.
 * (Ancorar no início evita o "arrasto" de 31→28→28: março volta ao dia 31.)
 */
export function gerarCronograma(inicio: string, quantidade: number): ParcelaPrevista[] {
  return Array.from({ length: quantidade }, (_, i) => ({ numero: i + 1, vencimento: somarMeses(inicio, i) }));
}

/** Fim do contrato anual = início + 12 meses (o último mês pago cobre até aqui). A 12ª cobrança vence 1 mês antes. */
export const fimDoContratoAnual = (inicio: string): string => somarMeses(inicio, 12);

export const MESES_CONTRATO_ANUAL = 12;
