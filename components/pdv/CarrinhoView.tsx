"use client";

import { Minus, Plus, Trash2, ShoppingCart, BadgePercent } from "lucide-react";
import { ItemCarrinho } from "@/lib/vendas/carrinho";
import { calcularVenda, moedaCentavos, MENSAGEM_BLOQUEIO_VENDA, type ModoDesconto } from "@/lib/vendas/desconto";
import { EmptyState } from "@/components/ui/EmptyState";

interface CarrinhoViewProps {
  itens: ItemCarrinho[];
  onAlterarQuantidade: (produtoId: string, quantidade: number) => void;
  onRemover: (produtoId: string) => void;
  /** Modalidade de desconto ativa na venda. Com "SALE" o desconto por produto fica bloqueado (e explica por quê). */
  modoDesconto?: ModoDesconto;
  /** Abre o desconto do produto. Ausente = a tela não oferece desconto por produto. */
  onDesconto?: (produtoId: string) => void;
}

export function CarrinhoView({ itens, onAlterarQuantidade, onRemover, modoDesconto = "NONE", onDesconto }: CarrinhoViewProps) {
  const calculo = calcularVenda(itens);
  if (itens.length === 0) {
    return <EmptyState icone={ShoppingCart} modulo="pdv" titulo="Carrinho vazio" descricao="Busque um produto para começar a venda." />;
  }

  return (
    <ul className="flex flex-col divide-y divide-slate-100">
      {itens.map((item, idx) => {
        const linha = calculo.linhas[idx];
        const comDesconto = linha.desconto_unitario_centavos > 0;
        const bloqueado = modoDesconto === "SALE";
        return (
        <li key={item.produto_id} className="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-2 py-3 px-1">
          <div className="flex-1 min-w-0 basis-40">
            <p className="font-medium text-slate-900 truncate">{item.nome}</p>
            {comDesconto ? (
              <p className="text-sm tabular-nums">
                <span className="text-slate-400 line-through">R$ {item.preco_unitario.toFixed(2)}</span>{" "}
                <span className="text-success-700 font-semibold">{moedaCentavos(linha.preco_final_centavos)} / un</span>{" "}
                <span className="text-success-700 text-xs">(− {moedaCentavos(linha.desconto_unitario_centavos)})</span>
              </p>
            ) : (
              <p className="text-slate-500 text-sm">R$ {item.preco_unitario.toFixed(2)} / un</p>
            )}
          </div>

          {onDesconto && (
            <button
              onClick={() => onDesconto(item.produto_id)}
              disabled={bloqueado}
              title={bloqueado ? MENSAGEM_BLOQUEIO_VENDA : comDesconto ? "Editar desconto do produto" : "Aplicar desconto no produto"}
              aria-label={comDesconto ? `Editar desconto de ${item.nome}` : `Aplicar desconto em ${item.nome}`}
              className={`shrink-0 h-8 px-2.5 rounded-full text-xs font-semibold inline-flex items-center gap-1 ring-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                comDesconto ? "bg-success-50 text-success-700 ring-success-600/30" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-slate-100"
              }`}
            >
              <BadgePercent className="w-3.5 h-3.5" />
              {comDesconto ? "Desconto" : "Desc."}
            </button>
          )}

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => onAlterarQuantidade(item.produto_id, item.quantidade - 1)}
              aria-label="Diminuir quantidade"
              className="group w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 hover:-translate-y-0.5 hover:shadow-lg hover:ring-2 hover:ring-brand-200 flex items-center justify-center transition-all duration-300"
            >
              <Minus className="w-3.5 h-3.5 text-rose-500 transition-transform duration-300 group-hover:scale-110" />
            </button>
            <span className="w-6 text-center text-sm font-semibold tabular-nums">{item.quantidade}</span>
            <button
              onClick={() => onAlterarQuantidade(item.produto_id, item.quantidade + 1)}
              aria-label="Aumentar quantidade"
              className="group w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 hover:-translate-y-0.5 hover:shadow-lg hover:ring-2 hover:ring-brand-200 flex items-center justify-center transition-all duration-300"
            >
              <Plus className="w-3.5 h-3.5 text-teal-500 transition-transform duration-300 group-hover:scale-110" />
            </button>
          </div>

          <p className="w-20 text-right font-semibold text-slate-900 tabular-nums shrink-0">
            {moedaCentavos(linha.total_final_centavos)}
          </p>

          <button
            onClick={() => onRemover(item.produto_id)}
            aria-label={`Remover ${item.nome}`}
            className="group shrink-0 w-8 h-8 rounded-full bg-rose-50 ring-1 ring-rose-100 flex items-center justify-center transition-all duration-300 hover:bg-rose-100 hover:ring-rose-200 hover:-translate-y-0.5 hover:shadow-lg"
          >
            <Trash2 className="w-4 h-4 text-rose-500 transition-transform duration-300 group-hover:scale-110" />
          </button>
        </li>
        );
      })}
    </ul>
  );
}