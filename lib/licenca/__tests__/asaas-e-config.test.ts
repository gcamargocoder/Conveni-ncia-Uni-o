import { describe, it, expect, vi } from "vitest";
import { acaoDoEventoDeCobranca, centavosDoValor, instanteDoEvento, statusInternoDoPagamento, validarCorpoWebhook } from "../asaas-eventos";
import { configAsaas, emailAutorizadoPlataforma, emailsAdminPlataforma, licenciamentoAtivo, tokenDoWebhook, URL_BASE_ASAAS } from "../config";
import { cnpjValido, cpfValido, documentoValido } from "../documento";
import { AsaasErro, criarAsaasApi } from "@/services/licenca/asaas.client";

describe("webhook do Asaas — forma do corpo", () => {
  it("aceita o corpo documentado e ignora campos desconhecidos", () => {
    const r = validarCorpoWebhook({ id: "evt_1", event: "PAYMENT_CONFIRMED", dateCreated: "2026-11-28 14:05:00", payment: { id: "pay_1", status: "CONFIRMED" }, campoNovo: { x: 1 } });
    expect(r.ok).toBe(true);
  });
  it.each([null, [], "texto", 5, {}, { id: "", event: "PAYMENT_CONFIRMED" }, { id: "e", event: "pagamento confirmado" }, { id: "e", event: "PAYMENT_CONFIRMED", payment: "x" }, { id: 1, event: "PAYMENT_CONFIRMED" }])("rejeita %j", (corpo) => {
    expect(validarCorpoWebhook(corpo).ok).toBe(false);
  });
  it("dateCreated do Asaas (horário de Brasília) vira instante correto; inválido → null", () => {
    expect(instanteDoEvento("2026-11-28 14:05:00")?.toISOString()).toBe("2026-11-28T17:05:00.000Z");
    expect(instanteDoEvento("lixo")).toBeNull();
    expect(instanteDoEvento(undefined)).toBeNull();
  });
});

describe("o que cada evento faz com a cobrança", () => {
  it("só pagamento EFETUADO (status do próprio pagamento) confirma: CONFIRMED, RECEIVED, RECEIVED_IN_CASH", () => {
    for (const st of ["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]) {
      expect(acaoDoEventoDeCobranca("PAYMENT_CONFIRMED", st)).toEqual({ tipo: "STATUS", status: "CONFIRMADA" });
      expect(acaoDoEventoDeCobranca("PAYMENT_RECEIVED", st)).toEqual({ tipo: "STATUS", status: "CONFIRMADA" });
    }
  });
  it("evento de pagamento com status que NÃO é de pagamento efetuado não confirma (nome do evento sozinho não basta)", () => {
    for (const st of ["PENDING", "OVERDUE", "", undefined]) {
      expect(acaoDoEventoDeCobranca("PAYMENT_CONFIRMED", st).tipo).toBe("IGNORAR");
    }
  });
  it("estorno, contestação, recusa, exclusão e restauração", () => {
    expect(acaoDoEventoDeCobranca("PAYMENT_REFUNDED", "REFUNDED")).toEqual({ tipo: "STATUS", status: "ESTORNADA" });
    expect(acaoDoEventoDeCobranca("PAYMENT_CHARGEBACK_REQUESTED", "CHARGEBACK_REQUESTED")).toEqual({ tipo: "STATUS", status: "ESTORNADA" });
    expect(acaoDoEventoDeCobranca("PAYMENT_CREDIT_CARD_CAPTURE_REFUSED", "PENDING")).toEqual({ tipo: "STATUS", status: "RECUSADA" });
    expect(acaoDoEventoDeCobranca("PAYMENT_DELETED", "PENDING")).toEqual({ tipo: "STATUS", status: "CANCELADA" });
    expect(acaoDoEventoDeCobranca("PAYMENT_RESTORED", "PENDING")).toEqual({ tipo: "STATUS", status: "PENDENTE" });
  });
  it("criação, atualização e vencimento só atualizam dados; evento desconhecido é ignorado", () => {
    for (const e of ["PAYMENT_CREATED", "PAYMENT_UPDATED", "PAYMENT_OVERDUE"]) expect(acaoDoEventoDeCobranca(e, "PENDING")).toEqual({ tipo: "SO_ATUALIZAR" });
    expect(acaoDoEventoDeCobranca("PAYMENT_BANK_SLIP_VIEWED", "PENDING").tipo).toBe("IGNORAR");
  });
  it("status consultado na conciliação e valor em centavos sem erro de ponto flutuante", () => {
    expect(statusInternoDoPagamento("RECEIVED")).toBe("CONFIRMADA");
    expect(statusInternoDoPagamento("REFUNDED")).toBe("ESTORNADA");
    expect(statusInternoDoPagamento("OVERDUE")).toBe("PENDENTE");
    expect(statusInternoDoPagamento("OUTRO")).toBeNull();
    expect(centavosDoValor(19.9)).toBe(1990);
    expect(centavosDoValor(0.1 + 0.2)).toBe(30);
    expect(centavosDoValor(-1)).toBeNull();
    expect(centavosDoValor("10")).toBeNull();
  });
});

describe("configuração: ambiente, segredos e administrador da plataforma", () => {
  it("licenciamento DESLIGADO por padrão (nunca bloqueia sem ativação explícita)", () => {
    expect(licenciamentoAtivo({} as NodeJS.ProcessEnv)).toBe(false);
    expect(licenciamentoAtivo({ LICENCIAMENTO_ATIVO: "1" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(licenciamentoAtivo({ LICENCIAMENTO_ATIVO: "true" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
  it("homologação (sandbox) é o padrão; produção só com valor explícito; sem chave = não configurado", () => {
    expect(configAsaas({} as NodeJS.ProcessEnv)).toMatchObject({ configurado: false, ambiente: "sandbox", baseUrl: URL_BASE_ASAAS.sandbox });
    expect(configAsaas({ ASAAS_API_KEY: "k", ASAAS_AMBIENTE: "qualquer" } as unknown as NodeJS.ProcessEnv).baseUrl).toBe("https://api-sandbox.asaas.com/v3");
    expect(configAsaas({ ASAAS_API_KEY: "k", ASAAS_AMBIENTE: "production" } as unknown as NodeJS.ProcessEnv)).toMatchObject({ configurado: true, baseUrl: "https://api.asaas.com/v3" });
    expect(configAsaas({ ASAAS_API_KEY: "   " } as unknown as NodeJS.ProcessEnv).configurado).toBe(false);
  });
  it("token do webhook precisa ter ao menos 32 caracteres", () => {
    expect(tokenDoWebhook({ ASAAS_WEBHOOK_TOKEN: "curto" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(tokenDoWebhook({ ASAAS_WEBHOOK_TOKEN: "x".repeat(40) } as unknown as NodeJS.ProcessEnv)).toBe("x".repeat(40));
  });
  it("e-mail autorizado da plataforma = consta em PLATAFORMA_ADMIN_EMAILS; sem a variável (ou vazia), ninguém", () => {
    const env = { PLATAFORMA_ADMIN_EMAILS: " Dono@Sysgc.com , outro@x.com " } as unknown as NodeJS.ProcessEnv;
    expect(emailsAdminPlataforma(env)).toEqual(["dono@sysgc.com", "outro@x.com"]);
    expect(emailAutorizadoPlataforma("dono@sysgc.com", env)).toBe(true);
    expect(emailAutorizadoPlataforma(" DONO@sysgc.com ", env)).toBe(true);
    expect(emailAutorizadoPlataforma("loja@loja.com", env)).toBe(false);
    expect(emailAutorizadoPlataforma("dono@sysgc.com", {} as NodeJS.ProcessEnv)).toBe(false);
    expect(emailAutorizadoPlataforma("dono@sysgc.com", { PLATAFORMA_ADMIN_EMAILS: "  ,  " } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(emailAutorizadoPlataforma("", env)).toBe(false);
    expect(emailAutorizadoPlataforma(null, env)).toBe(false);
    expect(emailAutorizadoPlataforma(undefined, env)).toBe(false);
  });
});

describe("CPF e CNPJ", () => {
  it("validam dígitos verificadores", () => {
    expect(cpfValido("529.982.247-25")).toBe(true);
    expect(cpfValido("111.111.111-11")).toBe(false);
    expect(cpfValido("529.982.247-24")).toBe(false);
    expect(cnpjValido("11.222.333/0001-81")).toBe(true);
    expect(cnpjValido("11.222.333/0001-80")).toBe(false);
    expect(documentoValido("123")).toBe(false);
  });
});

describe("cliente HTTP do Asaas (fetch simulado — nenhuma chamada real)", () => {
  const cfg = { configurado: true, ambiente: "sandbox" as const, baseUrl: URL_BASE_ASAAS.sandbox, apiKey: "CHAVE-SECRETA-123" };
  const resp = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });

  it("usa a URL do ambiente, o cabeçalho access_token e o corpo documentado", async () => {
    const f = vi.fn().mockResolvedValue(resp(200, { id: "sub_1", status: "ACTIVE" }));
    const api = criarAsaasApi(cfg, f as unknown as typeof fetch);
    await api.criarAssinatura({ customer: "cus_1", value: 120, nextDueDate: "2026-12-01", cycle: "MONTHLY", billingType: "UNDEFINED", description: "d", externalReference: "k1", maxPayments: 12, endDate: "2027-11-01" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api-sandbox.asaas.com/v3/subscriptions");
    expect((init.headers as Record<string, string>).access_token).toBe("CHAVE-SECRETA-123");
    expect(JSON.parse(init.body as string)).toMatchObject({ maxPayments: 12, endDate: "2027-11-01", cycle: "MONTHLY", value: 120 });
  });
  it("sem chave configurada, nem chega a chamar a rede", async () => {
    const f = vi.fn();
    const api = criarAsaasApi({ ...cfg, configurado: false, apiKey: null }, f as unknown as typeof fetch);
    await expect(api.obterCobranca("pay_1")).rejects.toMatchObject({ transitorio: false });
    expect(f).not.toHaveBeenCalled();
  });
  it("429, 5xx, rede e timeout são TRANSITÓRIOS; 4xx é definitivo; a chave nunca aparece na mensagem de erro", async () => {
    for (const [status, transitorio] of [[429, true], [500, true], [503, true], [400, false], [401, false], [404, false]] as const) {
      const api = criarAsaasApi(cfg, vi.fn().mockResolvedValue(resp(status, { errors: [{ description: "x" }] })) as unknown as typeof fetch);
      const e = (await api.obterCobranca("p").catch((x) => x)) as AsaasErro;
      expect(e).toBeInstanceOf(AsaasErro);
      expect(e.transitorio, String(status)).toBe(transitorio);
      expect(e.message).not.toContain("CHAVE-SECRETA-123");
    }
    const redeCaiu = criarAsaasApi(cfg, vi.fn().mockRejectedValue(new TypeError("fetch failed: CHAVE-SECRETA-123")) as unknown as typeof fetch);
    const e = (await redeCaiu.obterCobranca("p").catch((x) => x)) as AsaasErro;
    expect(e.transitorio).toBe(true);
    expect(e.message).not.toContain("CHAVE-SECRETA-123");
  });
  it("lista as cobranças de uma assinatura paginando enquanto hasMore", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(resp(200, { data: [{ id: "p1" }], hasMore: true }))
      .mockResolvedValueOnce(resp(200, { data: [{ id: "p2" }], hasMore: false }));
    const api = criarAsaasApi(cfg, f as unknown as typeof fetch);
    expect((await api.listarCobrancasDaAssinatura("sub_1")).map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(f.mock.calls[1][0]).toContain("offset=100");
  });

  describe("travas contra o ambiente errado e token do webhook", () => {
    const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
    it("sandbox é o padrão e usa a URL de sandbox", () => {
      expect(configAsaas(env({ ASAAS_API_KEY: "$aact_hmlg_abc" }))).toMatchObject({ configurado: true, ambiente: "sandbox", baseUrl: "https://api-sandbox.asaas.com/v3" });
    });
    it("chave de PRODUÇÃO em ambiente sandbox (e o inverso) é recusada: integração desligada, chave não exposta", () => {
      const a = configAsaas(env({ ASAAS_API_KEY: "$aact_prod_abc" }));
      expect(a).toMatchObject({ configurado: false, apiKey: null });
      expect(a.recusada).toMatch(/produc/);
      expect(JSON.stringify(a)).not.toContain("aact_prod_abc");
      expect(configAsaas(env({ ASAAS_API_KEY: "$aact_hmlg_abc", ASAAS_AMBIENTE: "production" }))).toMatchObject({ configurado: false, apiKey: null });
    });
    it("execução sob testes nunca fala com produção, mesmo com ASAAS_AMBIENTE=production", () => {
      expect(configAsaas(env({ ASAAS_API_KEY: "$aact_prod_abc", ASAAS_AMBIENTE: "production", VITEST: "true" }))).toMatchObject({ configurado: false });
      expect(configAsaas(env({ ASAAS_API_KEY: "$aact_prod_abc", ASAAS_AMBIENTE: "production", NODE_ENV: "test" }))).toMatchObject({ configurado: false });
      expect(configAsaas(env({ ASAAS_API_KEY: "$aact_prod_abc", ASAAS_AMBIENTE: "production" }))).toMatchObject({ configurado: true, baseUrl: "https://api.asaas.com/v3" });
    });
    it("token do webhook: 32 a 255 caracteres, sem espaços e diferente da chave da API", () => {
      expect(tokenDoWebhook(env({ ASAAS_WEBHOOK_TOKEN: "a".repeat(31) }))).toBeNull();
      expect(tokenDoWebhook(env({ ASAAS_WEBHOOK_TOKEN: "a".repeat(256) }))).toBeNull();
      expect(tokenDoWebhook(env({ ASAAS_WEBHOOK_TOKEN: `${"a".repeat(20)} ${"b".repeat(20)}` }))).toBeNull();
      expect(tokenDoWebhook(env({ ASAAS_WEBHOOK_TOKEN: "k".repeat(40), ASAAS_API_KEY: "k".repeat(40) }))).toBeNull();
      expect(tokenDoWebhook(env({ ASAAS_WEBHOOK_TOKEN: "k".repeat(40), ASAAS_API_KEY: "$aact_hmlg_x" }))).toBe("k".repeat(40));
    });
  });
});
