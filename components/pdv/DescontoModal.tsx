"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { descontoUnitarioCentavos, moedaCentavos, totalLinhaCentavos, type DescontoInformado, type TipoDesconto } from "@/lib/vendas/desconto";

interface DescontoModalProps {
  titulo: string;
  escopo: "item" | "venda";
  /** Preço unitário ORIGINAL (escopo item) ou subtotal da venda (escopo venda), em centavos. */
  baseCentavos: number;
  /** Escopo item: quantidade do produto na venda (para mostrar o total da linha). */
  quantidade?: number;
  nomeProduto?: string;
  inicial?: DescontoInformado | null;
  onAplicar: (desconto: DescontoInformado) => void;
  onRemover?: () => void;
  onFechar: () => void;
}

/**
 * Mesmo modal para o desconto de um produto e para o desconto no total. Mostra, ANTES de aplicar, o preço original,
 * o desconto e o valor final. Nada é aplicado sem o clique em "Aplicar desconto". A validação final é a do servidor;
 * esta tela usa as mesmas funções puras (`lib/vendas/desconto`) para o operador ver o resultado exato.
 */
export function DescontoModal({ titulo, escopo, baseCentavos, quantidade = 1, nomeProduto, inicial, onAplicar, onRemover, onFechar }: DescontoModalProps) {
  const [tipo, setTipo] = useState<TipoDesconto>(inicial?.tipo ?? "valor");
  const [texto, setTexto] = useState(inicial ? String(inicial.valor).replace(".", ",") : "");

  const numero = Number(texto.replace(",", "."));
  const preenchido = texto.trim() !== "" && Number.isFinite(numero) && numero > 0;
  const bruto: DescontoInformado = { tipo, valor: Number.isFinite(numero) ? numero : 0 };
  const calculo = preenchido ? descontoUnitarioCentavos(baseCentavos, bruto) : null;
  const erro =
    calculo && !calculo.ok
      ? escopo === "venda" && calculo.erro.includes("maior que o preço")
        ? "O desconto não pode ser maior que o subtotal da venda."
        : calculo.erro
      : null;
  const descontoCentavos = calculo && calculo.ok ? calculo.centavos : 0;
  const finalCentavos = baseCentavos - descontoCentavos;
  const podeAplicar = preenchido && !erro && descontoCentavos > 0;

  function aplicar() {
    if (podeAplicar) onAplicar(bruto);
  }

  return (
    <Modal
      aberto
      titulo={titulo}
      onFechar={onFechar}
      rodape={
        <>
          {inicial && onRemover && (
            <Button variante="danger" tamanho="sm" onClick={onRemover}>
              Remover desconto
            </Button>
          )}
          <Button variante="secondary" tamanho="sm" onClick={onFechar}>
            Voltar
          </Button>
          <Button tamanho="sm" disabled={!podeAplicar} onClick={aplicar}>
            Aplicar desconto
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {nomeProduto && <p className="font-medium text-slate-900">{nomeProduto}</p>}

        <div role="group" aria-label="Tipo de desconto" className="grid grid-cols-2 gap-2">
          {(["valor", "percentual"] as const).map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={tipo === t}
              onClick={() => setTipo(t)}
              className={`h-11 rounded-xl border text-sm font-semibold transition-colors ${
                tipo === t ? "bg-brand-700 text-white border-brand-700" : "bg-white text-slate-600 border-slate-200 hover:border-brand-600"
              }`}
            >
              {t === "valor" ? (escopo === "item" ? "R$ por unidade" : "Em reais (R$)") : "Percentual (%)"}
            </button>
          ))}
        </div>

        <Input
          rotulo={tipo === "valor" ? (escopo === "item" ? "Desconto em reais, por unidade" : "Desconto em reais") : "Desconto em %"}
          type="number"
          step="0.01"
          placeholder="0,00"
          autoFocus
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              aplicar();
            }
          }}
          erro={erro ?? undefined}
        />

        <dl className="rounded-xl bg-slate-50 p-3 text-sm flex flex-col gap-1 tabular-nums">
          <div className="flex justify-between">
            <dt className="text-slate-500">{escopo === "item" ? "Preço original (un.)" : "Subtotal original"}</dt>
            <dd>{moedaCentavos(baseCentavos)}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-slate-500">{escopo === "item" ? "Desconto (un.)" : "Desconto"}</dt>
            <dd>{descontoCentavos > 0 ? `− ${moedaCentavos(descontoCentavos)}` : "—"}</dd>
          </div>
          <div className="flex justify-between font-semibold text-slate-900">
            <dt>{escopo === "item" ? "Preço final (un.)" : "Total final"}</dt>
            <dd>{moedaCentavos(finalCentavos)}</dd>
          </div>
          {escopo === "item" && (
            <>
              <div className="flex justify-between">
                <dt className="text-slate-500">Quantidade</dt>
                <dd>{quantidade}</dd>
              </div>
              <div className="flex justify-between font-semibold text-slate-900">
                <dt>Total da linha</dt>
                <dd>{moedaCentavos(totalLinhaCentavos(finalCentavos, Math.round(quantidade * 1000)))}</dd>
              </div>
            </>
          )}
        </dl>
      </div>
    </Modal>
  );
}
