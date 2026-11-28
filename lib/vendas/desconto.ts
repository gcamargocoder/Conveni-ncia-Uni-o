/**
 * Descontos do PDV — lógica PURA (sem banco, sem React), usada pelo navegador (PDV e fila offline) e pelo servidor.
 *
 * Duas modalidades MUTUAMENTE EXCLUSIVAS:
 *  - "ITEM": desconto por produto (por unidade) em uma ou mais linhas;
 *  - "SALE": desconto sobre o subtotal da venda.
 * A modalidade nunca é informada como verdade: é DERIVADA do que existe na venda (`modoDaVenda`). Se existirem os
 * dois tipos ao mesmo tempo, o cálculo devolve erro e a venda não é gravada.
 *
 * Aritmética SEMPRE em inteiros (centavos / milésimos / pontos-base), nunca em ponto flutuante acumulado:
 *  - desconto por unidade: valor fixo (centavos) ou round(preço × pontos-base / 10 000);
 *  - total da linha: round((preço − desconto) × quantidade_em_milésimos / 1000);
 *  - desconto no total: valor fixo ou round(subtotal × pontos-base / 10 000).
 * Arredondamento = meio para cima, em centavos.
 */

export type ModoDesconto = "NONE" | "ITEM" | "SALE";
export type TipoDesconto = "valor" | "percentual";

/** O que o operador digitou: reais (valor) ou percentual (0–100, até 2 casas). */
export interface DescontoInformado {
  tipo: TipoDesconto;
  valor: number;
}

export interface ItemParaCalculo {
  preco_unitario: number;
  quantidade: number;
  desconto?: DescontoInformado | null;
}

export const MAX_VALOR_CENTAVOS = 99_999_999_99;

/** Converte para centavos inteiros; null se não for número finito com no máximo 2 casas. */
export function paraCentavos(valor: unknown): number | null {
  if (typeof valor !== "number" || !Number.isFinite(valor)) return null;
  const c = Math.round(valor * 100);
  return Math.abs(valor * 100 - c) < 1e-6 ? c : null;
}

/** Converte para milésimos inteiros; null se não for número finito com no máximo 3 casas. */
export function paraMilesimos(valor: unknown): number | null {
  if (typeof valor !== "number" || !Number.isFinite(valor)) return null;
  const m = Math.round(valor * 1000);
  return Math.abs(valor * 1000 - m) < 1e-6 ? m : null;
}

/** Normaliza o desconto digitado: ausente ou zero = sem desconto. `null` com erro quando malformado. */
type Normalizado = { ok: true; desconto: null | { tipo: TipoDesconto; centavos: number; pontosBase: number } } | { ok: false; erro: string };

function normalizar(bruto: unknown): Normalizado {
  if (bruto === undefined || bruto === null) return { ok: true, desconto: null };
  if (typeof bruto !== "object") return { ok: false, erro: "Desconto inválido." };
  const d = bruto as Record<string, unknown>;
  if (d.tipo !== "valor" && d.tipo !== "percentual") return { ok: false, erro: "Tipo de desconto inválido." };
  if (typeof d.valor !== "number" || !Number.isFinite(d.valor)) return { ok: false, erro: "Valor do desconto inválido." };
  if (d.valor < 0) return { ok: false, erro: "O desconto não pode ser negativo." };
  if (d.valor === 0) return { ok: true, desconto: null };

  if (d.tipo === "valor") {
    const centavos = paraCentavos(d.valor);
    if (centavos === null || centavos <= 0 || centavos > MAX_VALOR_CENTAVOS) return { ok: false, erro: "Valor do desconto inválido (use até 2 casas decimais)." };
    return { ok: true, desconto: { tipo: "valor", centavos, pontosBase: 0 } };
  }
  const pontosBase = paraCentavos(d.valor); // percentual com até 2 casas = pontos-base inteiros
  if (pontosBase === null || pontosBase <= 0) return { ok: false, erro: "Percentual inválido (use até 2 casas decimais)." };
  if (pontosBase > 10_000) return { ok: false, erro: "O desconto percentual não pode passar de 100%." };
  return { ok: true, desconto: { tipo: "percentual", centavos: 0, pontosBase } };
}

/** Desconto de uma UNIDADE em centavos, ou erro (nunca passa do preço). */
export function descontoUnitarioCentavos(precoCentavos: number, bruto: unknown): { ok: true; centavos: number } | { ok: false; erro: string } {
  const n = normalizar(bruto);
  if (!n.ok) return n;
  if (!n.desconto) return { ok: true, centavos: 0 };
  const efetivo = n.desconto.tipo === "valor" ? n.desconto.centavos : Math.round((precoCentavos * n.desconto.pontosBase) / 10_000);
  if (efetivo > precoCentavos) return { ok: false, erro: "O desconto não pode ser maior que o preço do produto." };
  return { ok: true, centavos: efetivo };
}

export function totalLinhaCentavos(precoCentavos: number, quantidadeMilesimos: number): number {
  return Math.round((precoCentavos * quantidadeMilesimos) / 1000);
}

export interface LinhaCalculada {
  preco_original_centavos: number;
  desconto_unitario_centavos: number;
  preco_final_centavos: number;
  /** Total da linha SEM desconto / COM desconto de produto, e a diferença (desconto da linha). */
  total_original_centavos: number;
  total_final_centavos: number;
  desconto_linha_centavos: number;
  /** Desconto como foi digitado (normalizado), ou null. */
  informado: DescontoInformado | null;
}

export type CodigoErroDesconto =
  | "desconto_invalido"
  | "desconto_excede"
  | "desconto_combinado"
  | "item_invalido"
  | "total_zerado"
  | "total_excede_limite";

export interface ErroDesconto {
  codigo: CodigoErroDesconto;
  mensagem: string;
  /** Posição do item, quando o erro é de uma linha. */
  item?: number;
}

export interface CalculoVenda {
  modo: ModoDesconto;
  linhas: LinhaCalculada[];
  subtotal_centavos: number;
  /** Soma dos descontos por produto (modo ITEM). */
  desconto_itens_centavos: number;
  /** Desconto no total efetivo (modo SALE). */
  desconto_venda_centavos: number;
  /** Total descontado, de qualquer modalidade. */
  desconto_total_centavos: number;
  total_centavos: number;
  desconto_venda_informado: DescontoInformado | null;
  erros: ErroDesconto[];
}

function manter(d: unknown): DescontoInformado | null {
  const n = normalizar(d);
  if (!n.ok || !n.desconto) return null;
  const { desconto } = n;
  return desconto.tipo === "valor" ? { tipo: "valor", valor: desconto.centavos / 100 } : { tipo: "percentual", valor: desconto.pontosBase / 100 };
}

/**
 * Calcula a venda inteira: linhas, modalidade, descontos e total final. Não lança: tudo o que está errado vem em
 * `erros` (quem grava a venda DEVE recusá-la se `erros.length > 0`).
 */
export function calcularVenda(itens: readonly ItemParaCalculo[], descontoVenda?: DescontoInformado | null): CalculoVenda {
  const erros: ErroDesconto[] = [];
  const linhas: LinhaCalculada[] = [];
  let subtotal = 0;
  let descontoItens = 0;

  itens.forEach((item, i) => {
    const preco = paraCentavos(item.preco_unitario);
    const qtd = paraMilesimos(item.quantidade);
    if (preco === null || preco < 0 || preco > MAX_VALOR_CENTAVOS || qtd === null || qtd <= 0) {
      erros.push({ codigo: "item_invalido", mensagem: "Item com preço ou quantidade inválidos.", item: i });
      linhas.push({ preco_original_centavos: 0, desconto_unitario_centavos: 0, preco_final_centavos: 0, total_original_centavos: 0, total_final_centavos: 0, desconto_linha_centavos: 0, informado: null });
      return;
    }
    const desc = descontoUnitarioCentavos(preco, item.desconto);
    let descUnit = 0;
    if (!desc.ok) {
      erros.push({ codigo: desc.erro.includes("maior que o preço") ? "desconto_excede" : "desconto_invalido", mensagem: desc.erro, item: i });
    } else {
      descUnit = desc.centavos;
    }
    const final = preco - descUnit;
    const totalOriginal = totalLinhaCentavos(preco, qtd);
    const totalFinal = totalLinhaCentavos(final, qtd);
    subtotal += totalOriginal;
    descontoItens += totalOriginal - totalFinal;
    linhas.push({
      preco_original_centavos: preco,
      desconto_unitario_centavos: descUnit,
      preco_final_centavos: final,
      total_original_centavos: totalOriginal,
      total_final_centavos: totalFinal,
      desconto_linha_centavos: totalOriginal - totalFinal,
      informado: desc.ok && descUnit > 0 ? manter(item.desconto) : null,
    });
  });

  const nVenda = normalizar(descontoVenda);
  let descontoVendaCentavos = 0;
  if (!nVenda.ok) {
    erros.push({ codigo: "desconto_invalido", mensagem: nVenda.erro });
  } else if (nVenda.desconto) {
    const base = subtotal - descontoItens;
    descontoVendaCentavos = nVenda.desconto.tipo === "valor" ? nVenda.desconto.centavos : Math.round((base * nVenda.desconto.pontosBase) / 10_000);
    if (descontoVendaCentavos > base) {
      erros.push({ codigo: "desconto_excede", mensagem: "O desconto não pode ser maior que o subtotal da venda." });
    }
  }

  const temItem = linhas.some((l) => l.desconto_unitario_centavos > 0);
  const temVenda = descontoVendaCentavos > 0;
  if (temItem && temVenda) {
    erros.push({ codigo: "desconto_combinado", mensagem: "Desconto por produto e desconto no total não podem ser usados na mesma venda." });
  }

  const modo: ModoDesconto = temItem ? "ITEM" : temVenda ? "SALE" : "NONE";
  const total = subtotal - descontoItens - descontoVendaCentavos;
  if (total > MAX_VALOR_CENTAVOS) erros.push({ codigo: "total_excede_limite", mensagem: "Total da venda acima do limite." });
  if (modo !== "NONE" && total <= 0 && !erros.some((e) => e.codigo === "item_invalido")) {
    erros.push({ codigo: "total_zerado", mensagem: "O total final da venda precisa ser maior que zero." });
  }

  return {
    modo,
    linhas,
    subtotal_centavos: subtotal,
    desconto_itens_centavos: descontoItens,
    desconto_venda_centavos: descontoVendaCentavos,
    desconto_total_centavos: descontoItens + descontoVendaCentavos,
    total_centavos: total,
    desconto_venda_informado: temVenda ? manter(descontoVenda) : null,
    erros,
  };
}

/** Modalidade ativa (derivada). Com as duas presentes devolve "ITEM": o chamador valida com `calcularVenda`. */
export function modoDoCarrinho(itens: readonly ItemParaCalculo[], descontoVenda?: DescontoInformado | null): ModoDesconto {
  return calcularVenda(itens, descontoVenda).modo;
}

// ---------------------------------------------------------------------------
// Operações de estado do carrinho (puras). Aplicam a exclusividade ANTES de gravar no estado.
// ---------------------------------------------------------------------------

export type ResultadoDesconto<T> = { ok: true; valor: T } | { ok: false; erro: string };

export const MENSAGEM_BLOQUEIO_ITEM = "Esta venda usa desconto por produto. Remova os descontos dos produtos para aplicar desconto no total.";
export const MENSAGEM_BLOQUEIO_VENDA = "Esta venda usa desconto no total. Remova o desconto no total para aplicar desconto em um produto.";

interface ItemComDesconto extends ItemParaCalculo {
  produto_id: string;
}

export function aplicarDescontoItem<T extends ItemComDesconto>(
  itens: readonly T[],
  descontoVenda: DescontoInformado | null | undefined,
  produtoId: string,
  desconto: DescontoInformado
): ResultadoDesconto<T[]> {
  const alvo = itens.find((i) => i.produto_id === produtoId);
  if (!alvo) return { ok: false, erro: "Produto não está na venda." };
  if (calcularVenda(itens, descontoVenda).modo === "SALE") return { ok: false, erro: MENSAGEM_BLOQUEIO_VENDA };

  const preco = paraCentavos(alvo.preco_unitario);
  if (preco === null) return { ok: false, erro: "Preço do produto inválido." };
  const r = descontoUnitarioCentavos(preco, desconto);
  if (!r.ok) return { ok: false, erro: r.erro };
  if (r.centavos <= 0) return { ok: false, erro: "Informe um desconto maior que zero." };
  return { ok: true, valor: itens.map((i) => (i.produto_id === produtoId ? { ...i, desconto: manter(desconto) } : i)) };
}

export function removerDescontoItem<T extends ItemComDesconto>(itens: readonly T[], produtoId: string): T[] {
  return itens.map((i) => (i.produto_id === produtoId ? { ...i, desconto: null } : i));
}

export function removerDescontosDosItens<T extends ItemComDesconto>(itens: readonly T[]): T[] {
  return itens.map((i) => ({ ...i, desconto: null }));
}

export function aplicarDescontoVenda(
  itens: readonly ItemComDesconto[],
  desconto: DescontoInformado
): ResultadoDesconto<DescontoInformado> {
  if (itens.some((i) => i.desconto && manter(i.desconto))) return { ok: false, erro: MENSAGEM_BLOQUEIO_ITEM };
  const calc = calcularVenda(itens, desconto);
  const erroDesconto = calc.erros.find((e) => e.codigo === "desconto_invalido" || e.codigo === "desconto_excede");
  if (erroDesconto) return { ok: false, erro: erroDesconto.mensagem };
  if (calc.desconto_venda_centavos <= 0) return { ok: false, erro: "Informe um desconto maior que zero." };
  const normalizado = manter(desconto);
  return normalizado ? { ok: true, valor: normalizado } : { ok: false, erro: "Desconto inválido." };
}

/** Formata centavos como "R$ 1,00" (para mensagens). */
export function moedaCentavos(c: number): string {
  return `R$ ${(c / 100).toFixed(2).replace(".", ",")}`;
}
