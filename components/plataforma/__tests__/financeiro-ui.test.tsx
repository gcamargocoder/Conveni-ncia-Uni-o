import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";

vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/lib/plataforma/financeiro-actions", () => ({
  abrirRestituicaoDescontinuacaoAction: vi.fn(),
  abrirRestituicaoManualAction: vi.fn(),
  aprovarRestituicaoAction: vi.fn(),
  cancelarRestituicaoAction: vi.fn(),
  executarRestituicaoAction: vi.fn(),
  listarControleFinanceiroAction: vi.fn(() => new Promise(() => {})),
  perdoarMultaAction: vi.fn(),
  registrarRecebimentoMultaAction: vi.fn(),
}));

import { FinanceiroPlataforma, ROTULO_ESTADO_MULTA, ROTULO_ESTADO_RESTITUICAO, ROTULO_ORIGEM, paraCentavos, validarPasso } from "../FinanceiroPlataforma";
import type { LinhaMulta, LinhaRestituicao } from "@/services/licenca/financeiro-admin.service";

const RAIZ = path.resolve(__dirname, "../../..");
const ler = (rel: string) => fs.readFileSync(path.join(RAIZ, rel), "utf8");

describe("conversão de valores digitados (só conveniência da tela; o servidor revalida)", () => {
  it("aceita formatos brasileiros e devolve centavos inteiros", () => {
    expect(paraCentavos("118,80")).toBe(11880);
    expect(paraCentavos("R$ 1.118,80")).toBe(111880);
    expect(paraCentavos("118.80")).toBe(11880);
    expect(paraCentavos("99")).toBe(9900);
    expect(paraCentavos("0,5")).toBe(50);
    expect(paraCentavos("1.000")).toBe(100000);
  });
  it("recusa vazio, zero, negativo, texto e valores absurdos", () => {
    for (const ruim of ["", "0", "0,00", "-5", "abc", "1,234", "1e5", "10,5,3", "R$", "99999999999999999999"]) expect(paraCentavos(ruim), ruim).toBeNull();
  });
});

describe("rótulos: nada aparece como recebido/pago antes do registro confirmado", () => {
  it("multa calculada e não tratada é PENDENTE, nunca recebida", () => {
    expect(ROTULO_ESTADO_MULTA.PENDENTE_DE_TRATAMENTO).toMatch(/^Pendente/);
    expect(ROTULO_ESTADO_MULTA.AGUARDANDO_RECEBIMENTO).toMatch(/^Pendente/);
    expect(ROTULO_ESTADO_MULTA.RECEBIDA).toBe("Recebida");
    expect(ROTULO_ESTADO_MULTA.PERDOADA).toBe("Perdoada");
  });
  it("restituição só é Executada no estado final; aprovada ainda falta executar", () => {
    expect(ROTULO_ESTADO_RESTITUICAO.PENDENTE).toBe("Pendente");
    expect(ROTULO_ESTADO_RESTITUICAO.APROVADA).toContain("falta executar");
    expect(ROTULO_ESTADO_RESTITUICAO.EXECUTADA).toBe("Executada");
    expect(ROTULO_ORIGEM.ARREPENDIMENTO).toBe("Direito de arrependimento");
    expect(ROTULO_ORIGEM.DESCONTINUACAO).toContain("SYSGC");
  });
});

describe("a tela só deixa confirmar com a confirmação marcada e dados coerentes", () => {
  const multa = { saldoCentavos: 10000 } as LinhaMulta;
  const rest = { valorCalculadoCentavos: 9900, valorAprovadoCentavos: 9000 } as LinhaRestituicao;
  const f = { data: "2026-09-10", justificativa: "", confirmar: true, modo: "OUTRO", motivo: "", encerramento: "", assinaturaId: "a" };
  const v = (p: unknown, ff = f, valor: number | null = null) => validarPasso(p as never, ff, valor);

  it("sem a caixa de confirmação marcada nada é permitido", () => {
    expect(v({ tipo: "RECEBER", multa }, { ...f, confirmar: false }, 100)).toMatch(/confirmação/);
    expect(v({ tipo: "EXECUTAR", rest }, { ...f, confirmar: false }, 100)).toMatch(/confirmação/);
  });
  it("recebimento: valor obrigatório, não excede o saldo, data obrigatória", () => {
    expect(v({ tipo: "RECEBER", multa }, f, null)).toMatch(/valor/i);
    expect(v({ tipo: "RECEBER", multa }, f, 10001)).toMatch(/excede/);
    expect(v({ tipo: "RECEBER", multa }, { ...f, data: "" }, 100)).toMatch(/data/i);
    expect(v({ tipo: "RECEBER", multa }, f, 10000)).toBeNull();
  });
  it("perdão e cancelamento exigem justificativa de ao menos 10 caracteres", () => {
    expect(v({ tipo: "PERDOAR", multa }, { ...f, justificativa: "curta" })).toMatch(/justificativa/i);
    expect(v({ tipo: "PERDOAR", multa }, { ...f, justificativa: "motivo suficiente" })).toBeNull();
    expect(v({ tipo: "CANCELAR", rest }, { ...f, justificativa: "" })).toMatch(/justificativa/i);
  });
  it("aprovação: não excede o calculado e, se menor, exige justificativa", () => {
    expect(v({ tipo: "APROVAR", rest }, f, 9901)).toMatch(/exceder/);
    expect(v({ tipo: "APROVAR", rest }, f, 9000)).toMatch(/justificativa/i);
    expect(v({ tipo: "APROVAR", rest }, { ...f, justificativa: "tarifa bancária descontada" }, 9000)).toBeNull();
    expect(v({ tipo: "APROVAR", rest }, f, 9900)).toBeNull();
  });
  it("execução: valor e data obrigatórios, não excede o aprovado", () => {
    expect(v({ tipo: "EXECUTAR", rest }, f, 9001)).toMatch(/excede/);
    expect(v({ tipo: "EXECUTAR", rest }, { ...f, data: "" }, 9000)).toMatch(/data/i);
    expect(v({ tipo: "EXECUTAR", rest }, f, 9000)).toBeNull();
  });
  it("abertura: descontinuação pede a data; outro motivo pede valor e motivo", () => {
    expect(v({ tipo: "ABRIR" }, { ...f, modo: "DESCONTINUACAO" })).toMatch(/encerramento/);
    expect(v({ tipo: "ABRIR" }, { ...f, modo: "DESCONTINUACAO", encerramento: "2026-09-20" })).toBeNull();
    expect(v({ tipo: "ABRIR" }, { ...f, modo: "OUTRO", motivo: "curto" }, 100)).toMatch(/valor e motivo/);
    expect(v({ tipo: "ABRIR" }, { ...f, modo: "OUTRO", motivo: "cobrança indevida em duplicidade" }, 100)).toBeNull();
  });
});

describe("painel", () => {
  it("mostra o aviso de que só REGISTRA e as seções de multas e restituições; nenhum modal aberto por padrão", () => {
    const h = renderToStaticMarkup(<FinanceiroPlataforma assinaturas={[{ assinaturaId: "a", organizacao: "Loja", plano: "Plano B" }]} />);
    expect(h).toContain('data-testid="financeiro-plataforma"');
    expect(h).toContain("Multas e restituições");
    expect(h).toContain("registra</strong>");
    expect(h).toContain("Nada é cobrado, devolvido ou estornado por aqui");
    expect(h).toContain("0 operação(ões) pendente(s)");
    expect(h).not.toContain('data-testid="confirmar-financeiro"');
  });

  it("código-fonte: toda ação financeira passa por confirmação explícita e a tela nunca chama Asaas/Resend nem envia o responsável", () => {
    const f = ler("components/plataforma/FinanceiroPlataforma.tsx");
    expect(f).toContain("confirmar: true");
    expect(f).toContain('data-testid="confirmacao-financeira"');
    expect(f).toContain("disabled={pendente || !!validade}");
    expect(f).not.toMatch(/asaas|resend|fetch\(|adminId|registradoPor:/i);
  });
});

describe("garantias estruturais do serviço e das ações (sem efeitos externos)", () => {
  const servico = ler("services/licenca/financeiro-admin.service.ts");
  const acoes = ler("lib/plataforma/financeiro-actions.ts");

  it("nem o serviço nem as ações importam Asaas ou Resend, nem usam fetch", () => {
    for (const fonte of [servico, acoes]) {
      expect(fonte).not.toMatch(/asaas\.client|criarAsaasApi|resend|nodemailer|fetch\(|https?:\/\//i);
    }
    expect(servico).not.toMatch(/cobranca\.(create|update|delete)/); // nunca cria nem altera cobranças
  });
  it("toda ação chama verificarAcessoPlataforma() antes de qualquer outra coisa e o responsável vem da sessão", () => {
    const partes = acoes.split(/export async function (\w+)/);
    let total = 0;
    for (let i = 1; i < partes.length; i += 2) {
      total++;
      const corpo = partes[i + 1];
      expect(corpo, partes[i]).toContain("await verificarAcessoPlataforma()");
      expect(corpo.indexOf("verificarAcessoPlataforma()"), partes[i]).toBeLessThan(corpo.indexOf("try {"));
    }
    expect(total).toBe(8);
    expect(acoes.match(/acesso\.sessao\.administrador\.id/g)!.length).toBeGreaterThanOrEqual(7);
  });
  it("as transações travam a linha (FOR UPDATE) antes de ler o estado, para impedir duplicidade em requisições simultâneas", () => {
    expect(servico).toMatch(/FROM multas_cancelamento WHERE id = .* FOR UPDATE/);
    expect(servico).toMatch(/FROM restituicoes WHERE id = .* FOR UPDATE/);
    expect(servico).toContain("travarAssinatura(tx");
    expect((servico.match(/prisma\.\$transaction/g) ?? []).length).toBeGreaterThanOrEqual(6);
  });
  it("o serviço nunca apaga registros financeiros", () => {
    expect(servico).not.toMatch(/\.delete\(|deleteMany|DELETE FROM|TRUNCATE/);
  });
});
