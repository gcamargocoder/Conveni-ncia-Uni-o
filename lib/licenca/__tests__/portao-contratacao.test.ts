import { afterEach, describe, expect, it, vi } from "vitest";

const { organizacaoAtualOuCriar } = vi.hoisted(() => ({ organizacaoAtualOuCriar: vi.fn() }));
vi.mock("@/lib/auth/servidor", () => ({
  verificarAcesso: vi.fn(async () => ({ ok: true, sessao: { usuario: { id: "u1", nome: "Admin", email: "a@b.c", papel: "admin" } } })),
  obterIp: vi.fn(async () => "127.0.0.1"),
  obterUserAgent: vi.fn(async () => "teste"),
}));
vi.mock("@/services/licenca/avaliacao.service", async (orig) => ({ ...(await orig<object>()), organizacaoAtualOuCriar }));

import { contratacaoRealAtiva, contratacaoRealFechada } from "../config";
import { contratarPlanoAction } from "../actions";
import { aceitarContratoAction } from "../contrato-actions";
import { iniciarCheckout } from "@/services/licenca/checkout.service";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  organizacaoAtualOuCriar.mockReset();
});

describe("portão da contratação real (CONTRATACAO_REAL_ATIVA)", () => {
  it("fechado por padrão em produção: ausente, vazio ou qualquer valor diferente de \"true\"", () => {
    for (const v of [undefined, "", "false", "TRUE", "1", "sim", " true"]) {
      expect(contratacaoRealAtiva({ CONTRATACAO_REAL_ATIVA: v } as unknown as NodeJS.ProcessEnv)).toBe(false);
      expect(contratacaoRealFechada({ ASAAS_AMBIENTE: "production", CONTRATACAO_REAL_ATIVA: v } as unknown as NodeJS.ProcessEnv)).toBe(true);
    }
  });
  it("só o valor exato \"true\" abre; Sandbox nunca é bloqueado pelo portão", () => {
    expect(contratacaoRealFechada({ ASAAS_AMBIENTE: "production", CONTRATACAO_REAL_ATIVA: "true" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(contratacaoRealFechada({ ASAAS_AMBIENTE: "sandbox" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(contratacaoRealFechada({} as unknown as NodeJS.ProcessEnv)).toBe(false);
  });
  it("é independente de LICENCIAMENTO_ATIVO", () => {
    expect(contratacaoRealFechada({ ASAAS_AMBIENTE: "production", LICENCIAMENTO_ATIVO: "true" } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(contratacaoRealFechada({ ASAAS_AMBIENTE: "production", LICENCIAMENTO_ATIVO: "false", CONTRATACAO_REAL_ATIVA: "true" } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });

  it("iniciarCheckout fechado: recusa ANTES de ler plano/banco e SEM nenhuma chamada de rede ao Asaas", async () => {
    const fetchEspiao = vi.fn();
    vi.stubGlobal("fetch", fetchEspiao);
    vi.stubEnv("ASAAS_AMBIENTE", "production");
    vi.stubEnv("ASAAS_API_KEY", "$aact_prod_chave_de_teste");
    vi.stubEnv("CONTRATACAO_REAL_ATIVA", "");
    await expect(iniciarCheckout({ organizacaoId: "o1", planoCodigo: "ANUAL", aceiteId: "a1", usuarioId: "u1", ip: null })).rejects.toMatchObject({ codigo: "CONTRATACAO_FECHADA" });
    expect(fetchEspiao).not.toHaveBeenCalled();
  });
  it("mesmo com CONTRATACAO_REAL_ATIVA=true, execução sob testes continua sem abrir a produção (trava já existente)", async () => {
    const fetchEspiao = vi.fn();
    vi.stubGlobal("fetch", fetchEspiao);
    vi.stubEnv("ASAAS_AMBIENTE", "production");
    vi.stubEnv("ASAAS_API_KEY", "$aact_prod_chave_de_teste");
    vi.stubEnv("CONTRATACAO_REAL_ATIVA", "true");
    await expect(iniciarCheckout({ organizacaoId: "o1", planoCodigo: "ANUAL", aceiteId: "a1", usuarioId: "u1", ip: null })).rejects.toBeTruthy();
    expect(fetchEspiao).not.toHaveBeenCalled();
  });

  it("contratarPlanoAction (chamada direta da Server Action) fechada: erro claro, nada tocado", async () => {
    vi.stubEnv("ASAAS_AMBIENTE", "production");
    vi.stubEnv("CONTRATACAO_REAL_ATIVA", "false");
    const r = await contratarPlanoAction({ planoCodigo: "MENSAL", aceiteId: "qualquer" });
    expect(r.sucesso).toBe(false);
    expect(r.erro).toContain("contratação online ainda não está aberta");
    expect(organizacaoAtualOuCriar).not.toHaveBeenCalled();
  });
  it("aceitarContratoAction fechada: não grava aceite de contratação", async () => {
    vi.stubEnv("ASAAS_AMBIENTE", "production");
    const r = await aceitarContratoAction({ aceite: true } as never);
    expect(r.sucesso).toBe(false);
    expect(r.erro).toContain("contratação online ainda não está aberta");
    expect(organizacaoAtualOuCriar).not.toHaveBeenCalled();
  });
});
