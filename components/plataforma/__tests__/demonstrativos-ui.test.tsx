import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/lib/plataforma/contratos-actions", () => ({
  abrirContratoAceitoPlataformaAction: vi.fn(),
  baixarContratoAceitoPlataformaAction: vi.fn(),
  calcularDescontinuacaoPlataformaAction: vi.fn(),
  calcularMultaRescisaoPlataformaAction: vi.fn(),
  listarContratosAceitosPlataformaAction: vi.fn(() => new Promise(() => {})),
}));

import { Demonstrativos, MENSAGEM_SEM_ASSINATURAS, validarDemonstrativo } from "../ContratosPlataforma";

const ASSINATURAS = [
  { assinaturaId: "11111111-1111-1111-1111-111111111111", organizacao: "Loja Alfa", plano: "Anual" },
  { assinaturaId: "22222222-2222-2222-2222-222222222222", organizacao: "Loja Beta", plano: "Mensal" },
];

describe("card Demonstrativos de contrato — estado vazio", () => {
  const html = renderToStaticMarkup(<Demonstrativos assinaturas={[]} />);
  it("explica por que não há opções, em vez de mostrar só um seletor aparentemente quebrado", () => {
    expect(html).toContain(MENSAGEM_SEM_ASSINATURAS);
    expect(html).toContain('data-testid="demonstrativos-vazio"');
    expect(html).toContain("Sem assinaturas");
  });
  it("desabilita seletor, data e os dois botões", () => {
    const desabilitados = html.match(/disabled=""/g) ?? [];
    expect(html).toMatch(/<select[^>]* disabled=""/);
    expect(html).toMatch(/<input[^>]*type="date"[^>]* disabled=""|<input[^>]* disabled=""[^>]*type="date"/);
    expect(desabilitados.length).toBe(4); // select + input + 2 botões
  });
  it("continua dizendo que só calcula (sem cobrança, estorno ou Asaas)", () => {
    expect(html).toContain("nenhuma cobrança, estorno ou chamada ao Asaas");
  });
});

describe("card Demonstrativos de contrato — com assinaturas", () => {
  const html = renderToStaticMarkup(<Demonstrativos assinaturas={ASSINATURAS} />);
  it("lista cada assinatura como opção selecionável, com o id como valor", () => {
    for (const a of ASSINATURAS) {
      expect(html).toContain(`value="${a.assinaturaId}"`);
      expect(html).toContain(`${a.organizacao} — ${a.plano}`);
    }
    expect(html).toContain("Escolha…");
  });
  it("não mostra a mensagem de vazio e o seletor fica habilitado", () => {
    expect(html).not.toContain(MENSAGEM_SEM_ASSINATURAS);
    expect(html).not.toContain('data-testid="demonstrativos-vazio"');
    expect(html).not.toMatch(/<select[^>]* disabled=""/);
  });
  it("usa campo de data nativo (type=date) e os botões só habilitam após escolher assinatura e data", () => {
    expect(html).toContain('type="date"');
    expect(html.match(/<button[^>]* disabled=""/g)?.length).toBe(2);
  });
  it("nenhum resultado aparece antes de calcular", () => {
    expect(html).not.toContain('data-testid="memoria-calculo"');
  });
});

describe("validarDemonstrativo (só conveniência; o servidor revalida)", () => {
  const id = ASSINATURAS[0].assinaturaId;
  it("exige assinatura e data", () => {
    expect(validarDemonstrativo("", "2027-03-04")).toMatch(/assinatura/i);
    expect(validarDemonstrativo(id, "")).toMatch(/data/i);
    expect(validarDemonstrativo(id, "   ")).toMatch(/data/i);
  });
  it("recusa formatos e datas impossíveis", () => {
    for (const ruim of ["04/03/2027", "2027-3-4", "2027-02-30", "2027-13-01", "abc", "2027-03-04T00:00"]) expect(validarDemonstrativo(id, ruim), ruim).toMatch(/inválida/);
  });
  it("aceita data ISO válida (inclusive 29/02 de ano bissexto)", () => {
    expect(validarDemonstrativo(id, "2027-03-04")).toBeNull();
    expect(validarDemonstrativo(id, "2028-02-29")).toBeNull();
    expect(validarDemonstrativo(id, "2027-02-29")).toMatch(/inválida/);
  });
});
