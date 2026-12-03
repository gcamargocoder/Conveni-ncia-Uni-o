import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/lib/plataforma/assinaturas-actions", () => ({
  aplicarOverrideAction: vi.fn(),
  aprovarCancelamentoAction: vi.fn(),
  concederCortesiaAction: vi.fn(),
  conciliarAssinaturaAction: vi.fn(),
  definirPlanoAction: vi.fn(),
  listarPlataformaAction: vi.fn(() => new Promise(() => {})),
  reprocessarEventoAction: vi.fn(),
  removerOverrideAction: vi.fn(),
}));
vi.mock("@/lib/plataforma/sessao-actions", () => ({ logoutPlataformaAction: vi.fn() }));

import { CORTESIA_MAX_DIAS, CORTESIA_MIN_DIAS, JUSTIFICATIVA_MIN, MENSAGEM_SEM_INADIMPLENCIA, validarCortesia } from "../PlataformaAdmin";

const fonte = fs.readFileSync(path.resolve(__dirname, "../PlataformaAdmin.tsx"), "utf8").replace(/\r\n/g, "\n");
const JUST_OK = "justificativa suficiente";

describe("limites da cortesia na tela (os mesmos do servidor: 1 a 365 dias, justificativa de 10+ caracteres)", () => {
  it("espelha as constantes do servidor", () => {
    expect([CORTESIA_MIN_DIAS, CORTESIA_MAX_DIAS, JUSTIFICATIVA_MIN]).toEqual([1, 365, 10]);
  });
  it("aceita 1 e 365 dias com justificativa válida", () => {
    expect(validarCortesia("1", JUST_OK)).toBeNull();
    expect(validarCortesia("365", JUST_OK)).toBeNull();
  });
  it("recusa 0, 366, negativos, decimais, vazio e texto — com mensagem que diz o intervalo", () => {
    for (const ruim of ["0", "366", "-1", "1.5", "", "  ", "abc", "1e2x"]) expect(validarCortesia(ruim, JUST_OK), ruim).toMatch(/1 a 365/);
  });
  it("justificativa: 9 caracteres falha (e diz quantos faltam), 10 passa; espaços não contam", () => {
    expect(validarCortesia("5", "123456789")).toMatch(/9\/10/);
    expect(validarCortesia("5", "1234567890")).toBeNull();
    expect(validarCortesia("5", "   12345   ")).toMatch(/5\/10/);
  });
});

describe("o card de cortesia não some nem engole erros", () => {
  it("o card de inadimplência/cortesia aparece sempre que a lista foi carregada (não depende de haver inadimplente)", () => {
    expect(fonte).not.toMatch(/dados\.assinaturas\.some\(\(a\) => a\.inadimplencia\) && \(\s*<Card/);
    expect(fonte).toContain('data-testid="inadimplencia"');
    expect(fonte).toContain('data-testid="cortesia-vazio"');
  });
  it("sem inadimplente explica a regra (só parcela vencida; primeiro pagamento já tem acesso)", () => {
    expect(MENSAGEM_SEM_INADIMPLENCIA).toMatch(/parcela vencida/);
    expect(MENSAGEM_SEM_INADIMPLENCIA).toMatch(/primeiro pagamento/);
  });
  it("o modal mostra o motivo pelo qual não dá para confirmar e o erro do servidor DENTRO dele", () => {
    expect(fonte).toContain('data-testid="cortesia-pendencia"');
    expect(fonte).toContain('data-testid="erro-modal"');
    expect(fonte).toContain('data-testid="cortesia-resumo"');
    expect(fonte).toMatch(/setErroModal\(r\.erro/);
  });
  it("o resumo deixa claro que a cortesia não quita, não altera valor e fica na auditoria", () => {
    expect(fonte).toMatch(/não quita a parcela, não altera vencimento nem valor/);
    expect(fonte).toMatch(/registrada na auditoria/);
  });
  it("abrir um modal limpa justificativa, dias e erro de uso anterior", () => {
    const abrir = fonte.slice(fonte.indexOf("function abrirModal"), fonte.indexOf("function fecharModal"));
    for (const campo of ["setJustificativa(\"\")", "setDiasCortesia(\"\")", "setErroModal(null)"]) expect(abrir).toContain(campo);
    expect(fonte.match(/onClick=\{\(\) => setModal\(\{/g)).toBeNull(); // todas as aberturas passam por abrirModal
  });
  it("a confirmação da cortesia exige validação completa", () => {
    expect(fonte).toMatch(/modal\?\.tipo === "CORTESIA" && validarCortesia\(diasCortesia, justificativa\) !== null/);
  });
});
