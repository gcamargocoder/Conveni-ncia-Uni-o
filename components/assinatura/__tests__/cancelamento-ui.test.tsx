import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";

vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/components/ui/Modal", () => ({
  Modal: (p: { aberto: boolean; titulo: string; children: unknown; rodape?: unknown }) => (p.aberto ? <section data-modal={p.titulo}>{p.children as never}{p.rodape as never}</section> : null),
}));
vi.mock("@/lib/licenca/actions", () => ({ simularCancelamentoAction: vi.fn(), solicitarCancelamentoAction: vi.fn() }));

import { DemonstrativoMultaView, ModalCancelamento, podeConfirmarCancelamento } from "../ModalCancelamento";
import { calcularMultaRescisao } from "@/lib/contrato/regras";
import type { DemonstrativoCancelamento } from "@/services/licenca/contratacao.service";

const demo = (dataEfetiva = "2026-08-10", valor = 9900): DemonstrativoCancelamento => ({
  situacao: "ANTES_DO_PRAZO_MINIMO",
  prazoMinimoAte: "2027-03-04",
  arrependimentoAte: null,
  multa: calcularMultaRescisao({ valorMensalCentavos: valor, inicio: "2026-03-04", dataEfetiva }),
});
const desescapar = (h: string) => h.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

describe("demonstrativo da multa de 20% mostrado ao cliente", () => {
  it("lista cada mensalidade restante com número, vencimento e valor, o saldo e a multa", () => {
    const h = desescapar(renderToStaticMarkup(<DemonstrativoMultaView demonstrativo={demo()} />));
    for (const n of [7, 8, 9, 10, 11, 12]) expect(h).toContain(`Mensalidade nº ${n} — vence em`);
    expect(h).toContain("Mensalidade nº 7 — vence em 04/09/2026");
    expect(h).toContain("Mensalidade nº 12 — vence em 04/02/2027");
    expect(h).not.toContain("Mensalidade nº 6 —");
    expect(h).toMatch(/Saldo das mensalidades restantes<\/span><span class="tabular-nums">R\$\s594,00/);
    expect(h).toMatch(/Multa de 20%<\/span><span class="tabular-nums" data-testid="valor-multa">R\$\s118,80/);
  });

  it("deixa explícito que o valor só é calculado e informado: não é cobrado automaticamente", () => {
    const h = desescapar(renderToStaticMarkup(<DemonstrativoMultaView demonstrativo={demo()} />));
    expect(h).toContain("não é cobrado automaticamente");
    expect(h).toContain("fora das cobranças das mensalidades");
    expect(h).toContain("O compromisso inicial vai até 04/03/2027");
  });

  it("sem mensalidades restantes não há multa e o demonstrativo diz isso", () => {
    const h = renderToStaticMarkup(<DemonstrativoMultaView demonstrativo={demo("2027-03-04")} />);
    expect(h).toContain("não há multa");
    expect(h).not.toContain('data-testid="valor-multa"');
  });
});

describe("confirmar o cancelamento: motivo e ciência da multa são obrigatórios", () => {
  const base = { motivo: "quero sair", tipo: "RESCISAO_ANTECIPADA" as const, multaCentavos: 11880, ciente: true, pendente: false };
  it("com multa, só habilita depois de marcar a ciência do demonstrativo", () => {
    expect(podeConfirmarCancelamento({ ...base, ciente: false })).toBe(false);
    expect(podeConfirmarCancelamento(base)).toBe(true);
  });
  it("direito de arrependimento (sem multa) não exige ciência de multa", () => {
    expect(podeConfirmarCancelamento({ ...base, tipo: "ARREPENDIMENTO", multaCentavos: 0, ciente: false })).toBe(true);
  });
  it("sem multa a pagar (nada restante) também não exige", () => {
    expect(podeConfirmarCancelamento({ ...base, multaCentavos: 0, ciente: false })).toBe(true);
  });
  it("exige motivo e não habilita durante a operação em andamento", () => {
    expect(podeConfirmarCancelamento({ ...base, motivo: "  " })).toBe(false);
    expect(podeConfirmarCancelamento({ ...base, motivo: "ab" })).toBe(false);
    expect(podeConfirmarCancelamento({ ...base, pendente: true })).toBe(false);
  });
  it("só o booleano true conta como ciência", () => {
    for (const falso of ["true", 1, "on", null, undefined]) expect(podeConfirmarCancelamento({ ...base, ciente: falso as unknown as boolean })).toBe(false);
  });
});

describe("modal de cancelamento", () => {
  it("fechado não renderiza; aberto mostra que o demonstrativo está sendo calculado (nada é pedido antes)", () => {
    expect(renderToStaticMarkup(<ModalCancelamento aberto={false} onFechar={() => {}} onConcluido={() => {}} recorrente />)).toBe("");
    const h = renderToStaticMarkup(<ModalCancelamento aberto onFechar={() => {}} onConcluido={() => {}} recorrente />);
    expect(h).toContain("Calculando o demonstrativo");
    expect(h).not.toContain('data-testid="ciente-multa"');
  });

  it("código-fonte: o demonstrativo é pedido ANTES e a ciência da multa só vai ao servidor quando marcada; a tela nunca calcula a multa sozinha", () => {
    const fonte = fs.readFileSync(path.resolve(__dirname, "../ModalCancelamento.tsx"), "utf8");
    expect(fonte).toContain("simularCancelamentoAction()");
    expect(fonte).toContain("solicitarCancelamentoAction(motivo, antes ? { tipo, cienteDaMulta: ciente } : {})");
    expect(fonte).not.toMatch(/calcularMultaRescisao|\* 20|0\.2/); // o cálculo é do servidor
  });
});
