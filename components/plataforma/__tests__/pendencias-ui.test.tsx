import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/components/ui/Modal", () => ({
  Modal: (p: { aberto: boolean; titulo: string; children: unknown }) => (p.aberto ? <section data-modal={p.titulo}>{p.children as never}</section> : null),
}));
vi.mock("@/lib/plataforma/pendencias-actions", () => ({
  listarPendenciasAction: vi.fn(async () => ({ sucesso: true, pendencias: [] })),
  iniciarAnalisePendenciaAction: vi.fn(),
  registrarDecisaoPendenciaAction: vi.fn(),
}));

import { PendenciasPlataforma, ROTULO_DECISAO, ROTULO_SITUACAO_PENDENCIA, ROTULO_TIPO_PENDENCIA } from "../PendenciasPlataforma";

describe("painel SYSGC — pendências de conciliação", () => {
  it("só registra análise e decisão: o texto avisa que nada é estornado/cobrado e não há botão de estorno automático", () => {
    const html = renderToStaticMarkup(<PendenciasPlataforma />);
    expect(html).toContain("Pendências de conciliação");
    expect(html).toContain("nada é estornado, cancelado ou cobrado pelo sistema");
    expect(html).not.toMatch(/Estornar|Reembolsar|Cobrar agora/i);
  });
  it("todos os tipos, situações e decisões do servidor têm rótulo (e as decisões não executam dinheiro)", () => {
    expect(Object.keys(ROTULO_TIPO_PENDENCIA).sort()).toEqual(["ASSINATURA_COM_CONTRATO_VIGENTE", "ASSINATURA_DIVERGENTE", "ASSINATURA_FORA_DA_JANELA", "CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA", "CHECKOUT_PAGO_SEM_CONTRATO"]);
    expect(Object.keys(ROTULO_SITUACAO_PENDENCIA).sort()).toEqual(["ABERTA", "DESCARTADA_COM_JUSTIFICATIVA", "EM_ANALISE", "RESOLVIDA"]);
    expect(Object.keys(ROTULO_DECISAO).sort()).toEqual(["APROVEITAR_COMO_CONTRATACAO", "MANTER_CONTRATO_VIGENTE", "SEM_ACAO_NECESSARIA", "TRATADA_FORA_DO_SISTEMA"]);
  });
});
