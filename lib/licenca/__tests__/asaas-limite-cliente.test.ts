import { describe, it, expect, vi } from "vitest";
import { AsaasErro, corpoDoCheckout, criarAsaasApi } from "@/services/licenca/asaas.client";
import { configAsaas } from "../config";
import { dadosDoCheckout } from "../checkout";

const CHAVE = "$aact_hmlg_000000000000000000000000000000000000000000000000";
const cfg = () => configAsaas({ ASAAS_AMBIENTE: "sandbox", ASAAS_API_KEY: CHAVE } as unknown as NodeJS.ProcessEnv);
const json = (corpo: unknown, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { "Content-Type": "application/json" } });

describe("cliente do Asaas: PUT /subscriptions/{id} (limite) e leitura de maxPayments/deleted", () => {
  it("PUT envia SÓ { maxPayments } para o endereço da assinatura, autenticado e sem expor a chave", async () => {
    const f = vi.fn(async () => json({ id: "sub_1", status: "ACTIVE", maxPayments: 12, endDate: "2027-10-29" }));
    const r = await criarAsaasApi(cfg(), f as unknown as typeof fetch).atualizarAssinatura("sub_1", { maxPayments: 12 });
    expect(r).toMatchObject({ id: "sub_1", maxPayments: 12, endDate: "2027-10-29" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api-sandbox.asaas.com/v3/subscriptions/sub_1");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ maxPayments: 12 });
    expect((init.headers as Record<string, string>).access_token).toBe(CHAVE);
    expect((init.headers as Record<string, string>)["User-Agent"]).toBeTruthy();
  });
  it("o id da assinatura é codificado na URL (nada injeta caminho)", async () => {
    const f = vi.fn(async () => json({ id: "x" }));
    await criarAsaasApi(cfg(), f as unknown as typeof fetch).atualizarAssinatura("../customers/1?x=1", { maxPayments: 12 });
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe("https://api-sandbox.asaas.com/v3/subscriptions/..%2Fcustomers%2F1%3Fx%3D1");
  });
  it("GET lê maxPayments, endDate e deleted (assinatura removida: status INACTIVE, deleted true)", async () => {
    const f = vi.fn(async () => json({ id: "sub_1", status: "INACTIVE", deleted: true, maxPayments: 12, endDate: "2027-10-29", nextDueDate: "2026-12-29", value: 99, cycle: "MONTHLY" }));
    expect(await criarAsaasApi(cfg(), f as unknown as typeof fetch).obterAssinatura("sub_1")).toMatchObject({ status: "INACTIVE", deleted: true, maxPayments: 12, endDate: "2027-10-29" });
    const g = vi.fn(async () => json({ id: "sub_2", status: "ACTIVE", deleted: false }));
    const d = await criarAsaasApi(cfg(), g as unknown as typeof fetch).obterAssinatura("sub_2");
    expect(d.maxPayments).toBeNull(); // assinatura criada pelo Checkout: o Asaas não devolve maxPayments
    expect(d.deleted).toBe(false);
  });
  it("erros do PUT: 400 não é transitório; 5xx/429 são; timeout vira erro transitório; a chave nunca aparece na mensagem", async () => {
    const recusa = criarAsaasApi(cfg(), (async () => json({ errors: [{ description: "campo inválido" }] }, 400)) as unknown as typeof fetch);
    await expect(recusa.atualizarAssinatura("s", { maxPayments: 12 })).rejects.toMatchObject({ status: 400, transitorio: false });
    for (const st of [429, 500, 503]) {
      await expect(criarAsaasApi(cfg(), (async () => json({}, st)) as unknown as typeof fetch).atualizarAssinatura("s", { maxPayments: 12 })).rejects.toMatchObject({ status: st, transitorio: true });
    }
    const rede = criarAsaasApi(cfg(), (async () => {
      throw new TypeError(`falha com ${CHAVE}`);
    }) as unknown as typeof fetch);
    const e = (await rede.atualizarAssinatura("s", { maxPayments: 12 }).catch((x) => x)) as unknown as AsaasErro;
    expect(e).toBeInstanceOf(AsaasErro);
    expect(e.transitorio).toBe(true);
    expect(e.message).not.toContain(CHAVE);
  });
  it("sem chave configurada o cliente não chama a rede", async () => {
    const f = vi.fn();
    const api = criarAsaasApi(configAsaas({} as NodeJS.ProcessEnv), f as unknown as typeof fetch);
    await expect(api.atualizarAssinatura("s", { maxPayments: 12 })).rejects.toBeInstanceOf(AsaasErro);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("corpo do Checkout: customerData com telefone e endereço; Plano A com endDate; Plano B sem; nunca maxPayments nem cartão", () => {
  const base = { intencaoId: "11111111-1111-4111-8111-111111111111", valorCentavos: 9900, ancora: "2026-03-04", minutos: 60, base: "https://app.exemplo.com", nome: "Loja X", documento: "52998224725", email: "l@x.com", endereco: { telefone: "47999990000", cep: "89201001", logradouro: "Rua das Flores", numero: "S/N", complemento: null, bairro: "Centro" } };
  it("Plano A: endDate = vencimento da 12ª parcela; customerData completo", () => {
    const c = corpoDoCheckout(dadosDoCheckout({ ...base, planoCodigo: "ANUAL" })) as { subscription: Record<string, unknown>; customerData: Record<string, unknown> };
    expect(c.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04", endDate: "2027-02-04" });
    expect(c.customerData).toEqual({ name: "Loja X", cpfCnpj: "52998224725", email: "l@x.com", phone: "47999990000", address: "Rua das Flores", addressNumber: "S/N", postalCode: "89201001", province: "Centro" });
    expect(JSON.stringify(c)).not.toMatch(/maxPayments|creditCard|ccv/i);
  });
  it("Plano B: sem endDate (recorrência por prazo indeterminado depois do compromisso inicial)", () => {
    const c = corpoDoCheckout(dadosDoCheckout({ ...base, planoCodigo: "MENSAL" })) as { subscription: Record<string, unknown> };
    expect(c.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04" });
  });
});
