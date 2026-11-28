import { calcularVenda, type DescontoInformado } from "./desconto";

export interface ItemCarrinho {
  produto_id: string;
  nome: string;
  /** Preço ORIGINAL (cadastro). O desconto nunca altera este campo. */
  preco_unitario: number;
  quantidade: number;
  /** Desconto por produto (por unidade). Ausente/null = sem desconto. Excludente com o desconto no total. */
  desconto?: DescontoInformado | null;
}

export function adicionarItem(
  carrinho: ItemCarrinho[],
  produto: { produto_id: string; nome: string; preco_unitario: number },
  quantidade = 1
): ItemCarrinho[] {
  const existente = carrinho.find((i) => i.produto_id === produto.produto_id);

  if (existente) {
    return carrinho.map((i) =>
      i.produto_id === produto.produto_id ? { ...i, quantidade: i.quantidade + quantidade } : i
    );
  }

  return [...carrinho, { ...produto, quantidade }];
}

export function removerItem(carrinho: ItemCarrinho[], produtoId: string): ItemCarrinho[] {
  return carrinho.filter((i) => i.produto_id !== produtoId);
}

export function alterarQuantidade(
  carrinho: ItemCarrinho[],
  produtoId: string,
  quantidade: number
): ItemCarrinho[] {
  if (quantidade <= 0) return removerItem(carrinho, produtoId);
  return carrinho.map((i) => (i.produto_id === produtoId ? { ...i, quantidade } : i));
}

/** Total final em reais (com descontos), calculado em centavos inteiros. */
export function calcularTotal(carrinho: ItemCarrinho[], descontoVenda?: DescontoInformado | null): number {
  return calcularVenda(carrinho, descontoVenda).total_centavos / 100;
}
