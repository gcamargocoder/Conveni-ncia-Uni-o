import { describe, it, expect, vi } from "vitest";
import { AsaasErro, corpoDoCheckout, criarAsaasApi, type EntradaCheckout } from "@/services/licenca/asaas.client";
import { configAsaas } from "../config";
import { dadosDoCheckout } from "../checkout";
import { camposFaltantes, decidirCliente, motivoDeNaoServir, normalizarNome, type CadastroAsaas } from "../cliente-asaas";

const CHAVE = "$aact_hmlg_000000000000000000000000000000000000000000000000";
const cfg = () => configAsaas({ ASAAS_AMBIENTE: "sandbox", ASAAS_API_KEY: CHAVE } as unknown as NodeJS.ProcessEnv);
const json = (corpo: unknown, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { "Content-Type": "application/json" } });

const contratante = { documento: "529.982.247-25", nome: "Conveniência União Ltda" };
const cad = (o: Partial<CadastroAsaas> = {}): CadastroAsaas => ({
  id: "cus_1",
  name: "Conveniencia  Uniao LTDA",
  cpfCnpj: "52998224725",
  phone: "47999990000",
  mobilePhone: null,
  address: "Rua Teste",
  addressNumber: "S/N",
  postalCode: "89201001",
  province: "Centro",
  deleted: false,
  ...o,
});

const nenhuma: ReadonlySet<string> = new Set();

describe("reaproveitamento de cliente do Asaas: decisão pura, com isolamento entre organizações", () => {
  it("nome é comparado sem acento, caixa e espaços repetidos", () => {
    expect(normalizarNome("  Conveniência   União LTDA ")).toBe("conveniencia uniao ltda");
    expect(normalizarNome(null)).toBe("");
  });

  it("campos obrigatórios do cadastro existente: telefone (fixo OU celular), endereço, número, CEP e bairro; o número S/N serve", () => {
    expect(camposFaltantes(cad())).toEqual([]);
    expect(camposFaltantes(cad({ phone: null, mobilePhone: "47988887777" }))).toEqual([]);
    expect(camposFaltantes(cad({ phone: null, address: null, addressNumber: null, postalCode: null, province: null }))).toEqual(["telefone", "endereço", "número", "CEP", "bairro"]);
  });

  it("sem vínculo nosso e sem nenhum cadastro com o documento: CRIAR (o Checkout cria pelo customerData)", () => {
    expect(decidirCliente({ contratante, vinculados: [], encontrados: [], idsDeOutraOrganizacao: nenhuma })).toEqual({ tipo: "CRIAR" });
    // cadastro removido no Asaas não conta como existente
    expect(decidirCliente({ contratante, vinculados: [], encontrados: [cad({ deleted: true })], idsDeOutraOrganizacao: nenhuma })).toEqual({ tipo: "CRIAR" });
    // cadastro de OUTRO documento nem entra na decisão
    expect(decidirCliente({ contratante, vinculados: [], encontrados: [cad({ cpfCnpj: "11144477735" })], idsDeOutraOrganizacao: nenhuma })).toEqual({ tipo: "CRIAR" });
  });

  it("MESMO documento e MESMA organização, com vínculo válido (único, nome e documento conferem, dados completos): REUTILIZAR", () => {
    expect(decidirCliente({ contratante, vinculados: [cad({ id: "cus_lig" })], encontrados: [], idsDeOutraOrganizacao: nenhuma })).toEqual({ tipo: "REUTILIZAR", clienteId: "cus_lig", origem: "VINCULADO" });
    // cadastros irmãos com o mesmo documento, NÃO ligados a ninguém, não atrapalham o vínculo comprovado
    expect(decidirCliente({ contratante, vinculados: [cad({ id: "cus_lig" })], encontrados: [cad({ id: "cus_irmao" })], idsDeOutraOrganizacao: nenhuma })).toMatchObject({ tipo: "REUTILIZAR", clienteId: "cus_lig" });
  });

  it("MESMO documento em OUTRA organização: o cadastro dela nunca é usado (BLOQUEAR), nem quando é o único com o documento", () => {
    const outra = new Set(["cus_da_outra"]);
    const d = decidirCliente({ contratante, vinculados: [], encontrados: [cad({ id: "cus_da_outra" })], idsDeOutraOrganizacao: outra });
    expect(d.tipo).toBe("BLOQUEAR");
    if (d.tipo === "BLOQUEAR") {
      expect(d.motivo).toMatch(/outra organiza/);
      expect(d.mensagem).not.toMatch(/outra organiza/i); // a mensagem ao usuário não revela nada de outra organização
      expect(d.mensagem).toMatch(/suporte/);
    }
    // cadastro ligado a esta organização mas TAMBÉM a outra (compartilhado): bloqueia
    const comp = decidirCliente({ contratante, vinculados: [cad({ id: "cus_comp" })], encontrados: [], idsDeOutraOrganizacao: new Set(["cus_comp"]) });
    expect(comp.tipo).toBe("BLOQUEAR");
    if (comp.tipo === "BLOQUEAR") expect(comp.motivo).toMatch(/compartilhado/);
  });

  it("CLIENTE SEM VÍNCULO: existe cadastro com o documento no Asaas (mesmo nome e completo), mas nada o liga a esta organização ⇒ BLOQUEAR", () => {
    const d = decidirCliente({ contratante, vinculados: [], encontrados: [cad()], idsDeOutraOrganizacao: nenhuma });
    expect(d.tipo).toBe("BLOQUEAR");
    if (d.tipo === "BLOQUEAR") {
      expect(d.motivo).toMatch(/sem vínculo comprovado/);
      expect(d.mensagem).toMatch(/suporte/);
      expect(d.mensagem).toMatch(/duplicidade/);
    }
  });

  it("MAIS DE UM cadastro correspondente: sem vínculo ⇒ BLOQUEAR (ambíguo); vários ligados à organização ⇒ BLOQUEAR", () => {
    const sem = decidirCliente({ contratante, vinculados: [], encontrados: [cad({ id: "a" }), cad({ id: "b" })], idsDeOutraOrganizacao: nenhuma });
    expect(sem.tipo).toBe("BLOQUEAR");
    if (sem.tipo === "BLOQUEAR") expect(sem.motivo).toMatch(/ambíguo/);
    const lig = decidirCliente({ contratante, vinculados: [cad({ id: "a" }), cad({ id: "b" })], encontrados: [], idsDeOutraOrganizacao: nenhuma });
    expect(lig.tipo).toBe("BLOQUEAR");
    if (lig.tipo === "BLOQUEAR") expect(lig.motivo).toMatch(/ambíguo/);
  });

  it.each([
    ["incompleto", cad({ phone: null, mobilePhone: null }), /incompleto.*telefone/],
    ["com nome diferente", cad({ name: "Outra Empresa" }), /nome do cadastro não confere/],
    ["com documento diferente", cad({ cpfCnpj: "11144477735" }), /documento do cadastro é diferente/],
  ])("cadastro LIGADO à organização que não serve (%s): BLOQUEAR, sem cair em criar outro nem em outro cadastro", (_n, c, motivo) => {
    const d = decidirCliente({ contratante, vinculados: [c], encontrados: [cad({ id: "cus_outro" })], idsDeOutraOrganizacao: nenhuma });
    expect(d.tipo).toBe("BLOQUEAR");
    if (d.tipo === "BLOQUEAR") expect(d.motivo).toMatch(motivo);
  });

  it("cadastro ligado que foi REMOVIDO no Asaas deixa de contar (não há o que duplicar): segue pela busca por documento", () => {
    expect(decidirCliente({ contratante, vinculados: [cad({ id: "cus_lig", deleted: true })], encontrados: [], idsDeOutraOrganizacao: nenhuma })).toEqual({ tipo: "CRIAR" });
  });

  it("a mensagem ao usuário é sempre a mesma, genérica e segura (não diferencia os motivos internos)", () => {
    const msgs = new Set<string>();
    for (const d of [
      decidirCliente({ contratante, vinculados: [], encontrados: [cad()], idsDeOutraOrganizacao: nenhuma }),
      decidirCliente({ contratante, vinculados: [], encontrados: [cad({ id: "x" })], idsDeOutraOrganizacao: new Set(["x"]) }),
      decidirCliente({ contratante, vinculados: [cad({ phone: null, mobilePhone: null })], encontrados: [], idsDeOutraOrganizacao: nenhuma }),
    ]) if (d.tipo === "BLOQUEAR") msgs.add(d.mensagem);
    expect(msgs.size).toBe(1);
  });
});

describe("cliente HTTP: consulta de clientes e Checkout com `customer` OU `customerData` (nunca os dois)", () => {
  it("GET /customers?cpfCnpj=… só lê, autenticado, com o documento codificado, e devolve os campos usados na decisão", async () => {
    const f = vi.fn(async () => json({ data: [{ id: "cus_9", name: "X", cpfCnpj: "52998224725", phone: "47999990000", address: "Rua", addressNumber: "S/N", postalCode: "89201001", province: "Centro", deleted: false, outroCampo: 1 }] }));
    const r = await criarAsaasApi(cfg(), f as unknown as typeof fetch).buscarClientesPorDocumento("529.982/247-25");
    expect(r).toEqual([{ id: "cus_9", name: "X", cpfCnpj: "52998224725", email: null, phone: "47999990000", mobilePhone: null, address: "Rua", addressNumber: "S/N", postalCode: "89201001", province: "Centro", deleted: false }]);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api-sandbox.asaas.com/v3/customers?cpfCnpj=529.982%2F247-25&limit=100");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>).access_token).toBe(CHAVE);
  });

  it("GET /customers/{id}: codifica o id, exige o id na resposta e propaga 404 como AsaasErro", async () => {
    const f = vi.fn(async () => json({ id: "cus_9", name: "X" }));
    expect(await criarAsaasApi(cfg(), f as unknown as typeof fetch).obterCliente("../x?y=1")).toMatchObject({ id: "cus_9", phone: null });
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe("https://api-sandbox.asaas.com/v3/customers/..%2Fx%3Fy%3D1");
    await expect(criarAsaasApi(cfg(), (async () => json({}, 404)) as unknown as typeof fetch).obterCliente("cus_0")).rejects.toMatchObject({ status: 404 });
    await expect(criarAsaasApi(cfg(), (async () => json({ semId: true })) as unknown as typeof fetch).obterCliente("cus_0")).rejects.toBeInstanceOf(AsaasErro);
  });

  const base: Omit<EntradaCheckout, "customerId" | "customerData"> = {
    nomeItem: "Item",
    descricaoItem: "Desc",
    valor: 5,
    externalReference: "ref",
    minutosParaExpirar: 60,
    successUrl: "https://x.test/s",
    cancelUrl: "https://x.test/c",
    expiredUrl: "https://x.test/e",
    subscription: { cycle: "MONTHLY", nextDueDate: "2026-03-04" },
  };

  it("corpo do Checkout: `customer` sozinho ou `customerData` sozinho; os dois juntos ou nenhum são recusados antes de ir ao Asaas", () => {
    const comCliente = corpoDoCheckout({ ...base, customerId: "cus_1" }) as Record<string, unknown>;
    expect(comCliente.customer).toBe("cus_1");
    expect(comCliente).not.toHaveProperty("customerData");
    const comDados = corpoDoCheckout({ ...base, customerData: { name: "A", cpfCnpj: "1" } }) as Record<string, unknown>;
    expect(comDados).toHaveProperty("customerData");
    expect(comDados).not.toHaveProperty("customer");
    expect(() => corpoDoCheckout({ ...base, customerId: "cus_1", customerData: { name: "A", cpfCnpj: "1" } })).toThrow(AsaasErro);
    expect(() => corpoDoCheckout({ ...base })).toThrow(AsaasErro);
  });

  it("dadosDoCheckout: com cliente existente vai `customerId` e NENHUM dado pessoal de customerData; sem ele, customerData como antes", () => {
    const p = { intencaoId: "11111111-1111-1111-1111-111111111111", planoCodigo: "MENSAL" as const, valorCentavos: 500, ancora: "2026-03-04", minutos: 60, base: "https://app.test", nome: "N", documento: "52998224725", email: "a@b.c" };
    const com = dadosDoCheckout({ ...p, clienteAsaasId: "cus_7" });
    expect(com.customerId).toBe("cus_7");
    expect(com.customerData).toBeUndefined();
    const sem = dadosDoCheckout(p);
    expect(sem.customerId).toBeUndefined();
    expect(sem.customerData).toMatchObject({ name: "N", cpfCnpj: "52998224725" });
  });

  it("dadosDoCheckout: Plano A fecha o endDate no 12º vencimento; na regularização, na última parcela que falta (nunca além de 12); Plano B nunca tem endDate", () => {
    const p = { intencaoId: "11111111-1111-1111-1111-111111111111", valorCentavos: 500, ancora: "2026-03-20", minutos: 60, base: "https://app.test", nome: "N", documento: "52998224725" };
    expect(dadosDoCheckout({ ...p, planoCodigo: "ANUAL" }).subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-20", endDate: "2027-02-20" });
    expect(dadosDoCheckout({ ...p, planoCodigo: "ANUAL", restantes: 11 }).subscription.endDate).toBe("2027-01-20");
    expect(dadosDoCheckout({ ...p, planoCodigo: "ANUAL", restantes: 1 }).subscription.endDate).toBe("2026-03-20");
    expect(dadosDoCheckout({ ...p, planoCodigo: "ANUAL", restantes: 99 }).subscription.endDate).toBe("2027-02-20");
    expect(dadosDoCheckout({ ...p, planoCodigo: "MENSAL" }).subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-20" });
    expect(dadosDoCheckout({ ...p, planoCodigo: "MENSAL", restantes: 3 }).subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-20" });
  });
});
