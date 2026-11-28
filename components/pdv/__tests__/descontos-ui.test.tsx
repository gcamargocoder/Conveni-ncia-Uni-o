import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// O Modal real usa efeitos/foco: aqui só interessa o conteúdo que a tela entrega a ele.
vi.mock("@/components/ui/Modal", () => ({
  Modal: (props: { titulo: string; children: unknown; rodape?: unknown }) => (
    <section data-titulo={props.titulo}>
      {props.children as never}
      <footer>{props.rodape as never}</footer>
    </section>
  ),
}));

import { CarrinhoView } from "../CarrinhoView";
import { DescontoModal } from "../DescontoModal";
import { ReciboTermico } from "../ReciboTermico";
import type { ItemCarrinho } from "@/lib/vendas/carrinho";
import type { VendaCompleta } from "@/services/vendas.service";

const itens: ItemCarrinho[] = [
  { produto_id: "cerveja", nome: "Cerveja Antarctica 350 ml", preco_unitario: 5, quantidade: 3, desconto: { tipo: "valor", valor: 1 } },
  { produto_id: "coca", nome: "Coca-Cola 2 L", preco_unitario: 10, quantidade: 1 },
];

describe("CarrinhoView — desconto por produto", () => {
  it("mostra preço original riscado, preço final, desconto unitário e o total da linha; o produto sem desconto fica intacto", () => {
    const html = renderToStaticMarkup(<CarrinhoView itens={itens} onAlterarQuantidade={() => {}} onRemover={() => {}} modoDesconto="ITEM" onDesconto={() => {}} />);
    expect(html).toContain("line-through");
    expect(html).toContain("R$ 5.00"); // original riscado
    expect(html).toContain("R$ 4,00 / un"); // final
    expect(html).toContain("− R$ 1,00"); // desconto unitário
    expect(html).toContain("R$ 12,00"); // total da linha: 3 × 4,00
    expect(html).toContain("R$ 10.00 / un"); // coca, preço original, sem risco
    expect(html).toContain("R$ 10,00");
  });

  it("modalidade SALE: os botões de desconto por produto ficam desabilitados e explicam o motivo", () => {
    const semDesconto = itens.map((i) => ({ ...i, desconto: null }));
    const html = renderToStaticMarkup(<CarrinhoView itens={semDesconto} onAlterarQuantidade={() => {}} onRemover={() => {}} modoDesconto="SALE" onDesconto={() => {}} />);
    const botoes = html.match(/<button[^>]*aria-label="Aplicar desconto em[^"]*"[^>]*>/g) ?? [];
    expect(botoes).toHaveLength(2);
    for (const b of botoes) {
      expect(b).toContain('disabled=""');
      expect(b).toContain("Esta venda usa desconto no total");
    }
  });

  it("modalidade ITEM/NONE: os botões de desconto ficam habilitados", () => {
    const html = renderToStaticMarkup(<CarrinhoView itens={itens} onAlterarQuantidade={() => {}} onRemover={() => {}} modoDesconto="ITEM" onDesconto={() => {}} />);
    const botoes = html.match(/<button[^>]*aria-label="(Aplicar|Editar) desconto[^"]*"[^>]*>/g) ?? [];
    expect(botoes).toHaveLength(2);
    expect(botoes.some((b) => b.includes('disabled=""'))).toBe(false);
  });

  it("sem a ação de desconto (onDesconto ausente) a tela não oferece o botão", () => {
    const html = renderToStaticMarkup(<CarrinhoView itens={itens} onAlterarQuantidade={() => {}} onRemover={() => {}} />);
    expect(html).not.toContain("desconto");
  });
});

describe("DescontoModal — mostra o resultado ANTES de aplicar", () => {
  it("escopo produto com desconto inicial: preço original, desconto, preço final, quantidade e total da linha", () => {
    const html = renderToStaticMarkup(
      <DescontoModal titulo="Desconto no produto" escopo="item" nomeProduto="Cerveja" baseCentavos={500} quantidade={3} inicial={{ tipo: "valor", valor: 1 }} onAplicar={() => {}} onRemover={() => {}} onFechar={() => {}} />
    );
    expect(html).toContain("Preço original (un.)");
    expect(html).toContain("R$ 5,00");
    expect(html).toContain("− R$ 1,00");
    expect(html).toContain("R$ 4,00");
    expect(html).toContain("R$ 12,00");
    expect(html).toContain("Remover desconto"); // só quando já existe desconto
    expect(html).toContain("Aplicar desconto");
  });

  it("escopo venda com percentual: subtotal, desconto e total final", () => {
    const html = renderToStaticMarkup(
      <DescontoModal titulo="Desconto no total da venda" escopo="venda" baseCentavos={2500} inicial={{ tipo: "percentual", valor: 10 }} onAplicar={() => {}} onFechar={() => {}} />
    );
    expect(html).toContain("Subtotal original");
    expect(html).toContain("R$ 25,00");
    expect(html).toContain("− R$ 2,50");
    expect(html).toContain("Total final");
    expect(html).toContain("R$ 22,50");
    expect(html).not.toContain("Remover desconto"); // sem onRemover
  });

  it("desconto maior que o disponível: mensagem de erro e o botão Aplicar desabilitado", () => {
    const html = renderToStaticMarkup(<DescontoModal titulo="t" escopo="venda" baseCentavos={1500} inicial={{ tipo: "valor", valor: 20 }} onAplicar={() => {}} onFechar={() => {}} />);
    expect(html).toContain("não pode ser maior que o subtotal");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Aplicar desconto/);
  });
});

function venda(extra: Partial<VendaCompleta>): VendaCompleta {
  return {
    id: "aaaaaaaa-0000-4000-8000-000000000000",
    created_at: "2026-11-20T15:00:00.000Z",
    total: 22,
    forma_pagamento: "pix",
    cancelada: false,
    funcionario_nome: "Maria",
    itens: [
      { produto_nome: "Cerveja Antarctica 350 ml", quantidade: 3, preco_unitario: 4, preco_original: 5, desconto_unitario: 1 },
      { produto_nome: "Coca-Cola 2 L", quantidade: 1, preco_unitario: 10 },
    ],
    ...extra,
  };
}

describe("ReciboTermico — comprovante", () => {
  it("desconto por produto: linha do item com o desconto; subtotal original; 'Descontos nos produtos'; sem 'Desconto no total'", () => {
    const html = renderToStaticMarkup(<ReciboTermico venda={venda({ desconto: 3, desconto_modo: "ITEM", subtotal: 25 })} />);
    expect(html).toContain("3 x R$ 5.00");
    expect(html).toContain("Desconto: - R$ 1.00 / un");
    expect(html).toContain("Final: R$ 4.00 / un");
    expect(html).toContain("Subtotal");
    expect(html).toContain("R$ 25.00");
    expect(html).toContain("Descontos nos produtos");
    expect(html).toContain("- R$ 3.00");
    expect(html).not.toContain("Desconto no total");
    expect(html).toContain("R$ 22.00");
  });

  it("desconto no total: NÃO aparece como desconto individual nos produtos e mostra o percentual", () => {
    const v = venda({
      total: 22.5,
      desconto: 2.5,
      desconto_modo: "SALE",
      desconto_tipo: "percentual",
      desconto_informado: 10,
      subtotal: 25,
      itens: [
        { produto_nome: "Cerveja Antarctica 350 ml", quantidade: 3, preco_unitario: 5, preco_original: 5, desconto_unitario: 0 },
        { produto_nome: "Coca-Cola 2 L", quantidade: 1, preco_unitario: 10, preco_original: 10, desconto_unitario: 0 },
      ],
    });
    const html = renderToStaticMarkup(<ReciboTermico venda={v} />);
    expect(html).toContain("Desconto no total (10%)");
    expect(html).toContain("- R$ 2.50");
    expect(html).not.toContain("Desconto: - R$");
    expect(html).not.toContain("Descontos nos produtos");
    // o desconto aparece UMA vez
    expect(html.match(/- R\$ 2\.50/g)).toHaveLength(1);
  });

  it("venda antiga (sem nenhum campo de desconto) é exibida como sempre", () => {
    const antiga = venda({ total: 15, itens: [{ produto_nome: "Cerveja", quantidade: 3, preco_unitario: 5 }] });
    const html = renderToStaticMarkup(<ReciboTermico venda={antiga} />);
    expect(html).toContain("3 x R$ 5.00");
    expect(html).toContain("R$ 15.00");
    expect(html).not.toContain("Desconto");
  });
});
