import { describe, it, expect } from "vitest";
import { avaliarLicenca, type ContratoPolitica } from "../politica";
import { DEFASAGEM_RELOGIO_MS, JANELA_CONFIRMACAO_INICIAL_MS, notificacoesDevidas, pagamentoInicialEmConfirmacao } from "../notificacoes";

/**
 * Aviso "pagamento pendente" da COBRANÇA INICIAL da contratação: adiado enquanto o Checkout hospedado ainda está confirmando o pagamento
 * (o Asaas cria a cobrança e a confirma ~1 s depois). Regra pura; a integração com banco está em
 * services/licenca/__tests__/vinculo-regularizacao.integracao.test.ts.
 */

const CRIADO = new Date("2026-03-04T15:00:00Z");
const base = { numeroParcela: 1, status: "PENDENTE", vencimento: "2026-03-04", contratoInicio: "2026-03-04", cicloNumero: 1, contratoCriadoEm: CRIADO };
const apos = (ms: number) => new Date(CRIADO.getTime() + ms);

describe("pagamentoInicialEmConfirmacao", () => {
  it("parcela 1 do ciclo 1, vencida no dia da contratação, logo após a criação: em confirmação", () => {
    expect(pagamentoInicialEmConfirmacao({ ...base, agora: apos(1000) })).toBe(true);
    expect(pagamentoInicialEmConfirmacao({ ...base, agora: apos(JANELA_CONFIRMACAO_INICIAL_MS) })).toBe(true);
  });
  it("passada a janela deixa de valer (o aviso nasce normalmente)", () => {
    expect(pagamentoInicialEmConfirmacao({ ...base, agora: apos(JANELA_CONFIRMACAO_INICIAL_MS + 1) })).toBe(false);
    expect(pagamentoInicialEmConfirmacao({ ...base, agora: apos(24 * 3600 * 1000) })).toBe(false);
  });
  it("defasagem pequena de relógio é tolerada; relógio muito anterior à criação não adia nada", () => {
    expect(pagamentoInicialEmConfirmacao({ ...base, agora: apos(-DEFASAGEM_RELOGIO_MS) })).toBe(true);
    expect(pagamentoInicialEmConfirmacao({ ...base, agora: apos(-DEFASAGEM_RELOGIO_MS - 1) })).toBe(false);
  });
  it("não vale para cobrança recorrente (parcela 2+), renovação (ciclo 2+), recusada ou com vencimento diferente do início", () => {
    const agora = apos(1000);
    expect(pagamentoInicialEmConfirmacao({ ...base, numeroParcela: 2, vencimento: "2026-04-04", agora })).toBe(false);
    expect(pagamentoInicialEmConfirmacao({ ...base, cicloNumero: 2, agora })).toBe(false);
    expect(pagamentoInicialEmConfirmacao({ ...base, status: "RECUSADA", agora })).toBe(false);
    expect(pagamentoInicialEmConfirmacao({ ...base, status: "CONFIRMADA", agora })).toBe(false);
    expect(pagamentoInicialEmConfirmacao({ ...base, vencimento: "2026-03-05", agora })).toBe(false);
  });
});

describe("notificacoesDevidas: o aviso de pendência só é adiado, nunca suprimido nem alterado", () => {
  const MENSAL: ContratoPolitica = { tipo: "MENSAL", status: "AGUARDANDO_PAGAMENTO", inicio: "2026-03-04", fim: null, parcelas_previstas: null };
  const r = avaliarLicenca({ hoje: "2026-03-04", contrato: MENSAL, cobrancas: [{ id: "c1", numero_parcela: 1, vencimento: "2026-03-04", status: "PENDENTE" }] });
  const ctx = { contratoId: "k1", contratoTipo: "MENSAL" as const, cobranca: { numero_parcela: 1, vencimento: "2026-03-04", valor_centavos: 500, status: "PENDENTE" } };

  it("em confirmação: nenhum aviso; fora dela: o mesmo aviso de sempre, com a mesma chave", () => {
    expect(r.estado).toBe("PAGAMENTO_PENDENTE"); // a política não mudou: o estado e a mensagem de tela continuam os mesmos
    expect(notificacoesDevidas(r, { ...ctx, pagamentoInicialEmConfirmacao: true })).toEqual([]);
    const normal = notificacoesDevidas(r, { ...ctx, pagamentoInicialEmConfirmacao: false });
    expect(normal.map((n) => n.tipo)).toEqual(["PAGAMENTO_PENDENTE"]);
    expect(normal[0].chave).toBe("venc:c1");
    expect(notificacoesDevidas(r, ctx)).toEqual(normal); // sem a marca = comportamento anterior
  });
  it("atraso real continua sendo avisado (segundo aviso e inadimplência da plataforma) mesmo com a marca", () => {
    const atrasada = avaliarLicenca({ hoje: "2026-03-08", contrato: MENSAL, cobrancas: [{ id: "c1", numero_parcela: 1, vencimento: "2026-03-04", status: "PENDENTE" }] });
    const tipos = notificacoesDevidas(atrasada, { ...ctx, organizacao: "Loja", pagamentoInicialEmConfirmacao: true }).map((n) => n.tipo);
    expect(tipos).toEqual(["SEGUNDO_AVISO", "INADIMPLENCIA_PLATAFORMA"]);
  });
  it("cobrança recusada continua gerando a falha de pagamento", () => {
    const rec = avaliarLicenca({ hoje: "2026-03-04", contrato: MENSAL, cobrancas: [{ id: "c1", numero_parcela: 1, vencimento: "2026-03-04", status: "RECUSADA" }] });
    const tipos = notificacoesDevidas(rec, { ...ctx, cobranca: { ...ctx.cobranca, status: "RECUSADA" }, pagamentoInicialEmConfirmacao: false }).map((n) => n.tipo);
    expect(tipos).toContain("FALHA_PAGAMENTO");
  });
});
