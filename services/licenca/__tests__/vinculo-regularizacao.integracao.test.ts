// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/**
 * VÍNCULO CHECKOUT → ASSINATURA → CONTRATO (por `checkoutSession`), CLIENTE DO ASAAS SEM DUPLICAÇÃO E CHECKOUT DE REGULARIZAÇÃO contra um
 * PostgreSQL REAL de teste (npm run test:integracao). Os cenários reproduzem o que o Sandbox comprovou: a assinatura e a cobrança criadas pelo
 * Checkout trazem `checkoutSession` (= id do Checkout) e `externalReference` NULO; `customerData` cria cliente novo; `maxPayments` não é
 * legível. NENHUMA chamada de rede: o Asaas é um simulador em memória e `fetch` é bloqueado.
 */

const ambiente = vi.hoisted(() => ({ cookies: new Map<string, string>(), cabecalhos: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (ambiente.cookies.has(n) ? { name: n, value: ambiente.cookies.get(n)! } : undefined),
    set: (n: string, v: string) => (v === "" ? ambiente.cookies.delete(n) : ambiente.cookies.set(n, v)),
  }),
  headers: async () => ({ get: (n: string) => ambiente.cabecalhos.get(n.toLowerCase()) ?? null }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// created_at do contrato é carimbado pelo motor do Prisma com o relógio REAL (o Date simulado não o alcança). Para os testes da cobrança inicial,
// cuja regra compara "agora" com created_at, o carimbo passa a vir do relógio simulado (só nesses testes; nenhum código de produção muda).
const relogioContrato = vi.hoisted(() => ({ simulado: false }));
vi.mock("@/services/prisma/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/services/prisma/client")>();
  return {
    ...real,
    prisma: real.prisma.$extends({
      query: {
        contrato: {
          create({ args, query }) {
            const data = args.data as { created_at?: Date };
            if (relogioContrato.simulado && data.created_at === undefined) data.created_at = new Date();
            return query(args);
          },
        },
      },
    }),
  };
});
vi.mock("next/navigation", () => ({
  redirect: (d: string) => {
    throw new Error(`REDIRECT:${d}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/services/prisma/client";
import { autenticar } from "@/services/auth/auth.service";
import { criarUsuarioDeTeste } from "@/services/auth/__tests__/fixtures-usuarios";
import { COOKIE_SESSAO } from "@/lib/auth/constantes";
import { somarDiasIso } from "@/lib/licenca/cronograma";
import { AsaasErro, corpoDoCheckout, type AsaasApi, type AssinaturaAsaasDetalhe, type EntradaAssinatura, type EntradaCheckout, type PagamentoAsaasApi, type ClienteAsaasDetalhe } from "../asaas.client";
import { iniciarCheckout } from "../checkout.service";
import { iniciarCheckoutRegularizacao } from "../regularizacao-checkout.service";
import { regularizarRecorrenciaAction } from "@/lib/licenca/actions";
import { receberWebhook, reprocessarEventosComErro } from "../webhook.service";
import { persistirAvaliacao } from "../nucleo";
import { conciliarAssinatura } from "../conciliacao.service";
import { garantirLimiteDoContrato, reverificarLimitesPendentes } from "../limite-asaas.service";
import { avaliarInterrupcoesAbertas, registrarInterrupcao } from "../regularizacao.service";
import { rotinaDiariaLicenca } from "../rotina.service";
import { listarAssinaturasPlataforma } from "../admin.service";
import { obterPainel } from "../painel.service";
import { registrarAceite, montarPreviaContratacao } from "../aceite.service";
import { LicencaErro } from "../erro";
import { dadosDoCheckout } from "@/lib/licenca/checkout";
import { consultarCepAction } from "@/lib/licenca/contrato-actions";
import { obterPainelAssinaturaAction } from "@/lib/licenca/actions";
import { dataBR } from "@/lib/licenca/politica";
import { COBRANCA_TESTE } from "./dados-cobranca-teste";

const SENHA = "Cafe-com-Leite-42";
const TOKEN = "t".repeat(40);
const APP = "https://app.teste.local";
const DOC = "52998224725";
const DOC2 = "11222333000181";
const V_ANUAL = 9900;
const V_MENSAL = 14900;

const noon = (dia: string) => new Date(`${dia}T15:00:00Z`); // 12:00 em São Paulo
const hoje = (dia: string) => vi.setSystemTime(noon(dia));

// --------------------------------------------------------------------------- Asaas simulado
class FakeAsaas implements AsaasApi {
  /** Cadastros de clientes que "já existem" no Asaas simulado (consulta por documento e por id; nunca altera). */
  clientesNoAsaas: ClienteAsaasDetalhe[] = [];
  async buscarClientesPorDocumento(doc: string) {
    if (this.falhaBuscaCliente) throw this.falhaBuscaCliente;
    return this.clientesNoAsaas.filter((c) => c.cpfCnpj === doc);
  }
  async obterCliente(id: string) {
    if (this.falhaObterCliente) throw this.falhaObterCliente;
    const c = this.clientesNoAsaas.find((x) => x.id === id);
    if (!c) throw new AsaasErro("cliente não encontrado", 404, false);
    return c;
  }
  checkouts: { id: string; entrada: EntradaCheckout }[] = [];
  detalhes = new Map<string, AssinaturaAsaasDetalhe>();
  pagamentos: PagamentoAsaasApi[] = [];
  puts: { id: string; maxPayments: number }[] = [];
  cancelamentos: string[] = [];
  gets = 0;
  falhaObter: AsaasErro | null = null;
  falhaBuscaCliente: AsaasErro | null = null;
  falhaObterCliente: AsaasErro | null = null;
  criouClientes = 0;
  falhaPut: AsaasErro | null = null;
  /** PUT responde 200 mas não grava (simula um limite que não "pega"). */
  ignorarPut = false;
  async criarCheckout(entrada: EntradaCheckout) {
    const id = `chk_${this.checkouts.length + 1}`;
    this.checkouts.push({ id, entrada });
    return { id, link: `https://sandbox.asaas.com/checkoutSession/show/${id}`, status: "ACTIVE" };
  }
  async cancelarCheckout() {
    return { status: "CANCELED" };
  }
  async obterAssinatura(id: string) {
    this.gets++;
    if (this.falhaObter) throw this.falhaObter;
    const d = this.detalhes.get(id);
    if (!d) throw new AsaasErro("assinatura não encontrada", 404, false);
    return { ...d };
  }
  async atualizarAssinatura(id: string, dados: { maxPayments: number }) {
    if (this.falhaPut) throw this.falhaPut;
    this.puts.push({ id, maxPayments: dados.maxPayments });
    const d = this.detalhes.get(id);
    if (!d) throw new AsaasErro("assinatura não encontrada", 404, false);
    const novo = { ...d, maxPayments: this.ignorarPut ? d.maxPayments : dados.maxPayments };
    this.detalhes.set(id, novo);
    return { ...novo };
  }
  async criarCliente() {
    this.criouClientes++;
    return { id: "cus_x" };
  }
  async criarAssinatura(_e: EntradaAssinatura) {
    return { id: "sub_direta", status: "ACTIVE" };
  }
  async listarCobrancasDaAssinatura(id: string) {
    return this.pagamentos.filter((p) => p.subscription === id);
  }
  async obterCobranca(id: string) {
    return this.pagamentos.find((p) => p.id === id)!;
  }
  async cancelarAssinatura(id: string) {
    this.cancelamentos.push(id);
  }
}

// --------------------------------------------------------------------------- fixtures
const ids = { org: "", admin: "", operador: "" };
let api: FakeAsaas;
let fetchBloqueado: { mock: unknown; mockRestore: () => void };
let seq = 0;
const dadosCliente = { nome: "Conveniência União Ltda", documento: DOC, email: "loja@exemplo.com", ...COBRANCA_TESTE };

async function limpar() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "licenca_interrupcoes", "contrato_aceites", "auditoria_plataforma", "sessoes_plataforma", "administradores_plataforma", "licenca_notificacoes", "licenca_historico", "eventos_asaas", "cobrancas", "licenca_checkouts", "contratos", "assinaturas", "licenca_cortesias", "organizacoes", "planos", "sessoes", "tokens_recuperacao", "limites_tentativa", "usuarios", "clientes", "tentativas_pin" RESTART IDENTITY CASCADE'
  );
  await prisma.plano.createMany({
    data: [
      { codigo: "ANUAL", nome: "Plano A", meses_contrato: 12, valor_centavos: V_ANUAL },
      { codigo: "MENSAL", nome: "Plano B", valor_centavos: V_MENSAL },
    ],
  });
}

async function entrarComo(email: string) {
  const r = await autenticar({ email, senha: SENHA, ip: "10.0.0.1" });
  if (!r.ok) throw new Error("login de teste falhou");
  ambiente.cookies.set(COOKIE_SESSAO, r.token);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  hoje("2026-03-04");
  fetchBloqueado = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("REDE BLOQUEADA NOS TESTES"));
  process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
  process.env.APP_URL = APP;
  process.env.LICENCIAMENTO_ATIVO = "false";
  delete process.env.ASAAS_API_KEY;
  api = new FakeAsaas();
  seq = 0;
  ambiente.cookies.clear();
  ambiente.cabecalhos.clear();
  await limpar();
  ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
  ids.admin = (await criarUsuarioDeTeste({ nome: "Admin Loja", email: "admin@loja.com", senha: SENHA, papel: "admin" })).id;
  ids.operador = (await criarUsuarioDeTeste({ nome: "Operador", email: "op@loja.com", senha: SENHA, papel: "operador" })).id;
});

afterEach(() => {
  expect((fetchBloqueado as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
  fetchBloqueado.mockRestore();
  vi.useRealTimers();
});

afterAll(async () => {
  await limpar();
  await prisma.$disconnect();
});

// --------------------------------------------------------------------------- helpers de cenário
const usuario = async (id: string) => prisma.usuario.findUniqueOrThrow({ where: { id }, select: { id: true, nome: true, email: true } });

async function aceitar(plano: "ANUAL" | "MENSAL", o: { organizacaoId?: string; documento?: string; nome?: string; cobranca?: Record<string, string> } = {}): Promise<string> {
  const d = { planoCodigo: plano, nome: o.nome ?? dadosCliente.nome, documento: o.documento ?? DOC, email: dadosCliente.email, ...COBRANCA_TESTE, ...(o.cobranca ?? {}) };
  const previa = await montarPreviaContratacao(d);
  const r = await registrarAceite({ organizacaoId: o.organizacaoId ?? ids.org, finalidade: "CONTRATACAO", ...d, usuario: await usuario(ids.admin), ip: "198.51.100.5", userAgent: "UA", versaoExibida: previa.versao, hashExibido: previa.sha256, checkboxMarcado: true });
  return r.aceiteId;
}

const evSub = (id: string, event: string, sub: Record<string, unknown>, dateCreated: string) => JSON.stringify({ id, event, dateCreated, subscription: { object: "subscription", ...sub } });
const evPag = (id: string, event: string, p: { id: string; subscription: string; status: string; value: number; dueDate: string }, dateCreated: string) =>
  JSON.stringify({ id, event, dateCreated, payment: { object: "payment", invoiceUrl: `https://sandbox.asaas.com/i/${p.id}`, billingType: "CREDIT_CARD", ...p } });
const stamp = (dia: string, hora = "12:00:00") => `${dia} ${hora}`;

interface Contratado {
  subId: string;
  contratoId: string;
  assinaturaId: string;
  intencaoId: string;
}

/** Contrata pelo Checkout (fluxo real): aceite → Checkout → o Asaas cria a assinatura (SUBSCRIPTION_CREATED). */
async function contratar(plano: "ANUAL" | "MENSAL", opts: { dia?: string; maxPayments?: number | null; organizacaoId?: string; documento?: string; sub?: string; endDate?: string } = {}): Promise<Contratado> {
  const dia = opts.dia ?? "2026-03-04";
  hoje(dia);
  const orgId = opts.organizacaoId ?? ids.org;
  const aceiteId = await aceitar(plano, { organizacaoId: orgId, documento: opts.documento });
  await iniciarCheckout({ organizacaoId: orgId, planoCodigo: plano, usuarioId: ids.admin, ip: "10.0.0.1", api, appUrl: APP, aceiteId });
  const intencao = await prisma.licencaCheckout.findFirstOrThrow({ where: { organizacao_id: orgId }, orderBy: { created_at: "desc" } });
  const subId = opts.sub ?? `sub_${plano === "ANUAL" ? "a" : "b"}${++seq}`;
  const valor = plano === "ANUAL" ? V_ANUAL : V_MENSAL;
  // Como no Sandbox: a assinatura criada pelo Checkout NÃO traz maxPayments (só endDate, no plano anual).
  api.detalhes.set(subId, { id: subId, customer: "cus_x", value: valor / 100, cycle: "MONTHLY", checkoutSession: intencao.asaas_checkout_id, externalReference: null, maxPayments: opts.maxPayments ?? null, ...(opts.endDate ? { endDate: opts.endDate } : {}) });
  const r = await receberWebhook(TOKEN, evSub(`evt_${++seq}`, "SUBSCRIPTION_CREATED", { id: subId, customer: "cus_x", value: valor / 100, cycle: "MONTHLY", externalReference: null }, stamp(dia)), { api });
  expect(r.http).toBe(200);
  const contrato = await prisma.contrato.findUniqueOrThrow({ where: { asaas_subscription_id: subId } });
  return { subId, contratoId: contrato.id, assinaturaId: contrato.assinatura_id, intencaoId: intencao.id };
}

async function pagar(c: Contratado, plano: "ANUAL" | "MENSAL", vencimento: string, quando: string, evento = "PAYMENT_CONFIRMED", status = "CONFIRMED", eventoId?: string) {
  const valor = (plano === "ANUAL" ? V_ANUAL : V_MENSAL) / 100;
  return receberWebhook(TOKEN, evPag(eventoId ?? `evt_${++seq}`, evento, { id: `pay_${c.subId}_${vencimento}`, subscription: c.subId, status, value: valor, dueDate: vencimento }, quando), { api });
}

const eventoSubscription = (c: Contratado, tipo: "SUBSCRIPTION_DELETED" | "SUBSCRIPTION_INACTIVATED", quando: string, eventoId?: string) =>
  receberWebhook(TOKEN, evSub(eventoId ?? `evt_${++seq}`, tipo, { id: c.subId, deleted: tipo === "SUBSCRIPTION_DELETED", status: "INACTIVE" }, quando), { api });

const interrupcoes = () => prisma.licencaInterrupcao.findMany({ orderBy: { created_at: "asc" } });
const notifs = async (tipo: string, destino = "CLIENTE") => prisma.licencaNotificacao.count({ where: { tipo, destino } });
const historico = (acao: string) => prisma.licencaHistorico.count({ where: { acao } });
const estado = async (assinaturaId: string) => (await prisma.assinatura.findUniqueOrThrow({ where: { id: assinaturaId } })).estado;
const parcelas = (contratoId: string) => prisma.cobranca.findMany({ where: { contrato_id: contratoId }, orderBy: { numero_parcela: "asc" }, select: { numero_parcela: true, status: true, valor_centavos: true, vencimento: true, asaas_payment_id: true } });

// --------------------------------------------------------------------------- helpers desta suíte
const diaAtual = () => new Date().toISOString().slice(0, 10);
const evCheckout = (id: string, event: string, checkoutId: string, dateCreated: string) =>
  JSON.stringify({ id, event, dateCreated, checkout: { id: checkoutId, link: `https://sandbox.asaas.com/checkoutSession/show/${checkoutId}` } });

/** Cadastro de cliente COMPLETO e igual ao contratante, como existiria no Asaas depois de um Checkout com customerData. */
const cadastro = (over: Partial<ClienteAsaasDetalhe> = {}): ClienteAsaasDetalhe => ({
  id: "cus_x",
  name: dadosCliente.nome,
  cpfCnpj: DOC,
  email: dadosCliente.email,
  phone: "47999990000",
  mobilePhone: null,
  address: "Rua Teste",
  addressNumber: "100",
  postalCode: "89201001",
  province: "Centro",
  deleted: false,
  ...over,
});

/** Inicia o Checkout de contratação e devolve a intenção, SEM o Asaas criar a assinatura ainda. */
async function iniciarSemAssinatura(plano: "ANUAL" | "MENSAL", opts: { dia?: string } = {}) {
  hoje(opts.dia ?? "2026-03-04");
  const aceiteId = await aceitar(plano);
  await iniciarCheckout({ organizacaoId: ids.org, planoCodigo: plano, usuarioId: ids.admin, ip: "10.0.0.1", api, appUrl: APP, aceiteId });
  const intencao = await prisma.licencaCheckout.findFirstOrThrow({ where: { organizacao_id: ids.org }, orderBy: { created_at: "desc" } });
  const subId = `sub_o${++seq}`;
  const valor = (plano === "ANUAL" ? V_ANUAL : V_MENSAL) / 100;
  api.detalhes.set(subId, { id: subId, customer: "cus_x", value: valor, cycle: "MONTHLY", checkoutSession: intencao.asaas_checkout_id, externalReference: null, maxPayments: null });
  return { intencao, subId, valor };
}
const eventoCriada = (subId: string, valor: number, quando: string, customer: string | null = "cus_x") =>
  receberWebhook(TOKEN, evSub(`evt_${++seq}`, "SUBSCRIPTION_CREATED", { id: subId, customer, value: valor, cycle: "MONTHLY", externalReference: null }, quando), { api });
const eventoPagamento = (subId: string, valor: number, pagId: string, vencimento: string, quando: string, evento = "PAYMENT_CONFIRMED", status = "CONFIRMED", eventoId?: string) =>
  receberWebhook(TOKEN, evPag(eventoId ?? `evt_${++seq}`, evento, { id: pagId, subscription: subId, status, value: valor, dueDate: vencimento }, quando), { api });

/**
 * Contrato com a 1ª parcela paga (04/03), a parcela 2 já "viva" no Asaas (cobrança pendente com id remoto) e a recorrência interrompida
 * em 20/03. O cliente do Asaas (cus_x) existe, completo e igual ao contratante.
 */
async function cenarioInterrompido(plano: "ANUAL" | "MENSAL") {
  const c = await contratar(plano);
  api.clientesNoAsaas = [cadastro()];
  await pagar(c, plano, "2026-03-04", stamp("2026-03-04", "12:30:00"));
  await pagar(c, plano, "2026-04-04", stamp("2026-03-10", "09:00:00"), "PAYMENT_CREATED", "PENDING");
  hoje("2026-03-20");
  await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
  return c;
}
const estruturaDeParcelas = async (contratoId: string) => (await parcelas(contratoId)).map((p) => ({ n: p.numero_parcela, valor: p.valor_centavos, venc: p.vencimento.toISOString().slice(0, 10) }));
const checkoutDe = (finalidade: "CONTRATACAO" | "REGULARIZACAO") => prisma.licencaCheckout.findFirstOrThrow({ where: { finalidade }, orderBy: { created_at: "desc" } });
const historicoDoContrato = (contratoId: string) => prisma.contratoAssinaturaAsaas.findMany({ where: { contrato_id: contratoId }, orderBy: { created_at: "asc" } });
const regularizar = () => iniciarCheckoutRegularizacao({ organizacaoId: ids.org, usuarioId: ids.admin, api, appUrl: APP });
const detalheNovo = (id: string, ckId: string | null, valorCentavos: number, extra: Partial<AssinaturaAsaasDetalhe> = {}): AssinaturaAsaasDetalhe => ({ id, customer: "cus_x", value: valorCentavos / 100, cycle: "MONTHLY", checkoutSession: ckId, externalReference: null, maxPayments: null, ...extra });

// =========================================================================== 1–4. VÍNCULO POR checkoutSession
describe("vínculo Checkout → assinatura → contrato pelo checkoutSession (externalReference nulo, como no Sandbox)", () => {
  it("a assinatura traz externalReference NULO e checkoutSession: o contrato nasce ligado ao Checkout certo, com o histórico da assinatura do Asaas", async () => {
    const c = await contratar("MENSAL");
    const ck = await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: c.intencaoId } });
    expect(ck).toMatchObject({ status: "CONCLUIDO", finalidade: "CONTRATACAO", contrato_id: c.contratoId, asaas_subscription_id: c.subId });
    expect(ck.asaas_checkout_id).toMatch(/^chk_/); // o id do Checkout foi gravado ANTES de o cliente pagar
    const h = await historicoDoContrato(c.contratoId);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ asaas_subscription_id: c.subId, asaas_checkout_id: ck.asaas_checkout_id, asaas_customer_id: "cus_x", origem: "CONTRATACAO", estado: "VIVA" });
    expect(api.detalhes.get(c.subId)!.externalReference).toBeNull();
    expect(await prisma.contrato.count()).toBe(1);
    expect(await prisma.cobranca.count()).toBe(1);
  });

  it("assinatura de OUTRO checkout (checkoutSession diferente) não cria contrato nem é ligada por CPF, valor ou horário", async () => {
    const { intencao, subId, valor } = await iniciarSemAssinatura("MENSAL");
    api.detalhes.set(subId, detalheNovo(subId, "chk_de_outro_lugar", valor * 100));
    const r = await eventoCriada(subId, valor, stamp("2026-03-04"));
    expect(r).toMatchObject({ http: 200, status: "ignorado" });
    expect(await prisma.contrato.count()).toBe(0);
    expect(await prisma.contratoAssinaturaAsaas.count()).toBe(0);
    expect((await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: intencao.id } })).contrato_id).toBeNull();
  });

  it("sem checkoutSession (e sem externalReference): NADA é associado; o evento fica pendente e a conciliação posterior pela API liga quando o dado aparece", async () => {
    const { intencao, subId, valor } = await iniciarSemAssinatura("MENSAL");
    api.detalhes.set(subId, detalheNovo(subId, null, valor * 100));
    const r = await eventoCriada(subId, valor, stamp("2026-03-04"));
    expect(r).toMatchObject({ http: 200, status: "erro_registrado" });
    expect(await prisma.contrato.count()).toBe(0);
    const ev = await prisma.eventoAsaas.findFirstOrThrow({ where: { tipo: "SUBSCRIPTION_CREATED" } });
    expect(ev.status).toBe("ERRO");
    expect(ev.erro).toMatch(/sem checkoutSession/);
    // reprocessar sem o dado: continua pendente, sem criar nada
    expect(await reprocessarEventosComErro({ api })).toBe(0);
    expect(await prisma.contrato.count()).toBe(0);
    // o Asaas passa a informar a sessão: o reprocessamento liga
    api.detalhes.set(subId, { ...api.detalhes.get(subId)!, checkoutSession: intencao.asaas_checkout_id });
    expect(await reprocessarEventosComErro({ api })).toBe(1);
    expect(await prisma.contrato.count()).toBe(1);
    expect((await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: intencao.id } })).status).toBe("CONCLUIDO");
  });

  it("eventos duplicados, repetidos e simultâneos não criam contrato, parcela, assinatura nem histórico em duplicidade", async () => {
    const c = await contratar("ANUAL");
    const valor = V_ANUAL / 100;
    const rs = await Promise.all([
      eventoCriada(c.subId, valor, stamp("2026-03-04")),
      eventoCriada(c.subId, valor, stamp("2026-03-04")),
      pagar(c, "ANUAL", "2026-03-04", stamp("2026-03-04", "13:00:00"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_pg_1"),
      pagar(c, "ANUAL", "2026-03-04", stamp("2026-03-04", "13:00:00"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_pg_1"),
      pagar(c, "ANUAL", "2026-03-04", stamp("2026-03-04", "13:00:01"), "PAYMENT_RECEIVED", "RECEIVED"),
    ]);
    for (const r of rs) expect(r.http).toBe(200);
    expect(await prisma.contrato.count()).toBe(1);
    expect(await prisma.cobranca.count()).toBe(12);
    expect(await prisma.assinatura.count()).toBe(1);
    expect(await prisma.contratoAssinaturaAsaas.count()).toBe(1);
    expect(await historico("CONTRATAR")).toBe(1);
    expect((await parcelas(c.contratoId)).filter((p) => p.status === "CONFIRMADA")).toHaveLength(1);
  });

  it("evento FORA DE ORDEM: o pagamento (e o CHECKOUT_PAID) chegam antes do SUBSCRIPTION_CREATED e o vínculo não se perde", async () => {
    const { intencao, subId, valor } = await iniciarSemAssinatura("MENSAL");
    const p = await eventoPagamento(subId, valor, "pay_fo_1", "2026-03-04", stamp("2026-03-04", "12:30:00"));
    expect(p).toMatchObject({ http: 200, status: "processado" });
    const contrato = await prisma.contrato.findUniqueOrThrow({ where: { asaas_subscription_id: subId } });
    expect((await parcelas(contrato.id))[0]).toMatchObject({ status: "CONFIRMADA", asaas_payment_id: "pay_fo_1" });
    // CHECKOUT_PAID tardio não desfaz o desfecho nem rebaixa o estado
    await receberWebhook(TOKEN, evCheckout(`evt_${++seq}`, "CHECKOUT_PAID", intencao.asaas_checkout_id!, stamp("2026-03-04", "12:29:00")), { api });
    expect((await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: intencao.id } })).status).toBe("CONCLUIDO");
    // o SUBSCRIPTION_CREATED atrasado não duplica nada
    await eventoCriada(subId, valor, stamp("2026-03-04", "12:00:00"));
    expect(await prisma.contrato.count()).toBe(1);
    expect(await prisma.contratoAssinaturaAsaas.count()).toBe(1);
    expect(await prisma.cobranca.count()).toBe(2);
  });
});

// =========================================================================== 5–6. CLIENTE DO ASAAS (sem duplicar e SEM vazar entre organizações)
/** Liga, no NOSSO banco, um cliente do Asaas a uma organização (assinatura antiga já encerrada: não impede nova contratação). */
async function ligarCliente(organizacaoId: string, customerId: string) {
  const plano = await prisma.plano.findUniqueOrThrow({ where: { codigo: "ANUAL" } });
  return prisma.assinatura.create({ data: { organizacao_id: organizacaoId, plano_id: plano.id, estado: "CANCELADA", asaas_customer_id: customerId } });
}
const tentarContratar = async (plano: "ANUAL" | "MENSAL" = "MENSAL") => {
  const aceiteId = await aceitar(plano);
  return iniciarCheckout({ organizacaoId: ids.org, planoCodigo: plano, usuarioId: ids.admin, ip: "10.0.0.1", api, appUrl: APP, aceiteId });
};
const outraOrganizacao = async () => (await prisma.organizacao.create({ data: { nome: "Outra Loja Ficticia Ltda", documento: DOC2 } })).id;

describe("cliente do Asaas: reaproveita só cadastro LIGADO à organização e nunca duplica nem vaza entre organizações", () => {
  it("sem vínculo e sem nenhum cadastro com o documento: o Checkout cria o cliente pelo customerData (nada a reaproveitar)", async () => {
    await iniciarSemAssinatura("MENSAL");
    const e = api.checkouts[0].entrada;
    expect(e.customerId).toBeUndefined();
    expect(e.customerData).toMatchObject({ cpfCnpj: DOC });
    expect(corpoDoCheckout(e)).toHaveProperty("customerData");
    expect(corpoDoCheckout(e)).not.toHaveProperty("customer");
  });

  it("MESMO documento e MESMA organização, com vínculo válido no nosso banco: usa `customer` (sem customerData) e não cria nada; a busca por documento nem é feita", async () => {
    await ligarCliente(ids.org, "cus_existente");
    api.clientesNoAsaas = [cadastro({ id: "cus_existente" })];
    api.falhaBuscaCliente = new AsaasErro("a busca por documento não deveria ser usada com vínculo", 500, false);
    await iniciarSemAssinatura("MENSAL");
    const e = api.checkouts[0].entrada;
    expect(e.customerId).toBe("cus_existente");
    expect(e.customerData).toBeUndefined();
    const corpo = corpoDoCheckout(e) as Record<string, unknown>;
    expect(corpo.customer).toBe("cus_existente");
    expect(corpo).not.toHaveProperty("customerData");
    expect(api.criouClientes).toBe(0);
  });

  it("o vínculo também vale quando vem do histórico de assinaturas do contrato ou de um Checkout anterior da mesma organização", async () => {
    const plano = await prisma.plano.findUniqueOrThrow({ where: { codigo: "MENSAL" } });
    const a = await prisma.assinatura.create({ data: { organizacao_id: ids.org, plano_id: plano.id, estado: "CANCELADA" } });
    const ct = await prisma.contrato.create({ data: { assinatura_id: a.id, ciclo_numero: 1, tipo: "MENSAL", valor_mensal_centavos: V_MENSAL, inicio: new Date("2025-01-04"), status: "CANCELADO", aceite_em: new Date("2025-01-04") } });
    await prisma.contratoAssinaturaAsaas.create({ data: { contrato_id: ct.id, asaas_subscription_id: "sub_historica", asaas_customer_id: "cus_do_historico", origem: "DIRETA", estado: "SUBSTITUIDA" } });
    api.clientesNoAsaas = [cadastro({ id: "cus_do_historico" })];
    await iniciarSemAssinatura("MENSAL");
    expect(api.checkouts[0].entrada.customerId).toBe("cus_do_historico");
  });

  it("MESMO documento em OUTRA organização: o cadastro dela NÃO é usado; o Checkout não é criado e a mensagem não revela a outra organização", async () => {
    const outra = await outraOrganizacao();
    await ligarCliente(outra, "cus_da_outra");
    api.clientesNoAsaas = [cadastro({ id: "cus_da_outra" })];
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "CLIENTE_ASAAS_NAO_REUTILIZAVEL", message: expect.not.stringMatching(/outra/i) });
    expect(api.checkouts).toHaveLength(0);
    expect(api.criouClientes).toBe(0);
    const ck = await prisma.licencaCheckout.findFirstOrThrow({ where: { organizacao_id: ids.org } });
    expect(ck.status).toBe("FALHA");
    expect(ck.motivo).toMatch(/outra organização/); // o motivo fica só na auditoria interna
    expect(await prisma.contrato.count()).toBe(0);
  });

  it("cadastro compartilhado: ligado a esta organização E a outra ⇒ bloqueia (mesmo sendo o vínculo da própria organização)", async () => {
    const outra = await outraOrganizacao();
    await ligarCliente(ids.org, "cus_compartilhado");
    await ligarCliente(outra, "cus_compartilhado");
    api.clientesNoAsaas = [cadastro({ id: "cus_compartilhado" })];
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "CLIENTE_ASAAS_NAO_REUTILIZAVEL" });
    expect(api.checkouts).toHaveLength(0);
    expect((await prisma.licencaCheckout.findFirstOrThrow({ where: { organizacao_id: ids.org } })).motivo).toMatch(/compartilhado/);
  });

  it("CLIENTE SEM VÍNCULO: existe cadastro igual (mesmo documento, nome e dados completos) mas nada o liga a esta organização ⇒ bloqueia, não reaproveita", async () => {
    api.clientesNoAsaas = [cadastro({ id: "cus_sem_vinculo" })];
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "CLIENTE_ASAAS_NAO_REUTILIZAVEL" });
    expect(api.checkouts).toHaveLength(0);
    expect(api.criouClientes).toBe(0);
    const ck = await prisma.licencaCheckout.findFirstOrThrow({ where: { organizacao_id: ids.org } });
    expect(ck.status).toBe("FALHA");
    expect(ck.motivo).toMatch(/sem vínculo comprovado/);
    expect(await historico("CHECKOUT_CLIENTE_BLOQUEADO")).toBe(1);
    expect(await prisma.contrato.count()).toBe(0);
  });

  it("MAIS DE UM cadastro correspondente (sem vínculo) ⇒ bloqueia; dois cadastros diferentes ligados à organização ⇒ bloqueia", async () => {
    api.clientesNoAsaas = [cadastro({ id: "cus_a" }), cadastro({ id: "cus_b" })];
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "CLIENTE_ASAAS_NAO_REUTILIZAVEL" });
    expect(api.checkouts).toHaveLength(0);
    await ligarCliente(ids.org, "cus_a");
    await ligarCliente(ids.org, "cus_b");
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "CLIENTE_ASAAS_NAO_REUTILIZAVEL" });
    expect(api.checkouts).toHaveLength(0);
    expect(api.criouClientes).toBe(0);
  });

  it.each([
    ["incompleto (sem telefone e endereço)", { phone: null, address: null, addressNumber: null }],
    ["com nome diferente do contratante", { name: "Outra Pessoa Ltda" }],
  ])("cadastro LIGADO à organização que não serve (%s): o Checkout NÃO é criado e nada é duplicado", async (_nome, defeito) => {
    await ligarCliente(ids.org, "cus_ligado");
    api.clientesNoAsaas = [cadastro({ id: "cus_ligado", ...defeito })];
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "CLIENTE_ASAAS_NAO_REUTILIZAVEL" });
    expect(api.checkouts).toHaveLength(0);
    expect(api.criouClientes).toBe(0);
    expect((await prisma.licencaCheckout.findFirstOrThrow({ where: { organizacao_id: ids.org } })).status).toBe("FALHA");
  });

  it("cadastro ligado que NÃO existe mais no Asaas (404) deixa de contar: sem cadastro com o documento, o Checkout cria pelo customerData", async () => {
    await ligarCliente(ids.org, "cus_sumiu");
    api.clientesNoAsaas = [];
    await iniciarSemAssinatura("MENSAL");
    expect(api.checkouts[0].entrada.customerData).toMatchObject({ cpfCnpj: DOC });
    expect(api.checkouts[0].entrada.customerId).toBeUndefined();
  });

  it("CONSULTA INDISPONÍVEL ou inconclusiva (busca por documento ou consulta do cadastro ligado): o Checkout não é criado, a falha é registrada e a nova tentativa funciona", async () => {
    // sem vínculo: a busca por documento falha
    api.falhaBuscaCliente = new AsaasErro("fora do ar", 503, true);
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "ASAAS_INDISPONIVEL" });
    expect(api.checkouts).toHaveLength(0);
    // com vínculo: a consulta do cadastro ligado falha (5xx) ou vem sem informação utilizável
    api.falhaBuscaCliente = null;
    await ligarCliente(ids.org, "cus_ligado");
    api.clientesNoAsaas = [cadastro({ id: "cus_ligado" })];
    api.falhaObterCliente = new AsaasErro("limite de requisições", 429, true);
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "ASAAS_INDISPONIVEL" });
    api.falhaObterCliente = new AsaasErro("resposta sem o id do cliente", null, false);
    await expect(tentarContratar()).rejects.toMatchObject({ codigo: "ASAAS_INDISPONIVEL" });
    expect(api.checkouts).toHaveLength(0);
    expect(api.criouClientes).toBe(0);
    expect(await prisma.licencaCheckout.count({ where: { status: "FALHA" } })).toBe(3);
    // voltou ao ar: funciona
    api.falhaObterCliente = null;
    const r = await tentarContratar();
    expect(r.link).toMatch(/^https:\/\/sandbox\.asaas\.com\//);
    expect(api.checkouts[0].entrada.customerId).toBe("cus_ligado");
  });

  it("o cadastro NÃO é alterado: o simulador só recebe consultas (nenhum cliente criado, completado ou apagado)", async () => {
    await ligarCliente(ids.org, "cus_intocado");
    api.clientesNoAsaas = [cadastro({ id: "cus_intocado" })];
    const antes = JSON.stringify(api.clientesNoAsaas);
    await iniciarSemAssinatura("ANUAL");
    expect(JSON.stringify(api.clientesNoAsaas)).toBe(antes);
    expect(api.criouClientes).toBe(0);
  });
});

// =========================================================================== 7–8. PLANO A (12) E PLANO B
describe("Plano A (12 parcelas) e Plano B: datas e término enviados ao Checkout", () => {
  it("Plano A: 1º vencimento na data do contrato e endDate no 12º vencimento (11 meses depois); contrato e parcelas batem", async () => {
    const c = await contratar("ANUAL", { dia: "2026-03-04" });
    const e = api.checkouts[0].entrada;
    expect(e.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04", endDate: "2027-02-04" });
    const ps = await parcelas(c.contratoId);
    expect(ps).toHaveLength(12);
    expect(ps[0].vencimento.toISOString().slice(0, 10)).toBe("2026-03-04");
    expect(ps[11].vencimento.toISOString().slice(0, 10)).toBe("2027-02-04");
  });

  it("Plano A com âncora no dia 31: o endDate respeita o calendário civil e coincide com o 12º vencimento do contrato", async () => {
    const c = await contratar("ANUAL", { dia: "2026-01-31" });
    const ps = await parcelas(c.contratoId);
    expect(api.checkouts[0].entrada.subscription.endDate).toBe(ps[11].vencimento.toISOString().slice(0, 10));
  });

  it("Plano A: PUT de maxPayments tentado; se o GET nunca devolve o campo mas o endDate confere, o estado é ENDDATE_CONFIRMADO (e NÃO 'confirmado')", async () => {
    api.ignorarPut = true; // o PUT responde 200 e o GET continua sem maxPayments (como no Checkout do Sandbox)
    const c = await contratar("ANUAL", { endDate: "2027-02-04" });
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct).toMatchObject({ limite_asaas_status: "ENDDATE_CONFIRMADO", limite_asaas_esperado: 12, limite_asaas_valor: null });
    expect(api.puts).toEqual([{ id: c.subId, maxPayments: 12 }]);
    const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "LIMITE_ASAAS_ENDDATE_CONFIRMADO" } });
    expect(h.motivo).toMatch(/NÃO pôde ser confirmado/);
    expect(h.motivo).toMatch(/NÃO prova/);
    expect(h.detalhes).toMatchObject({ esperado: 12, encontrado: null, tentouCorrigir: true, valorAposConsulta: null, endDateNoAsaas: "2027-02-04", endDateEsperado: "2027-02-04" });
    expect(await historico("LIMITE_ASAAS_CONFIRMADO")).toBe(0);
    // estado final: não repete chamadas
    const gets = api.gets;
    expect(await garantirLimiteDoContrato(c.contratoId, { api })).toMatchObject({ status: "ENDDATE_CONFIRMADO", verificado: false });
    expect(api.gets).toBe(gets);
  });

  it("Plano A: se o endDate do Asaas NÃO confere com o 12º vencimento, nada é confirmado (NAO_CONFIRMADO + alerta da plataforma)", async () => {
    api.ignorarPut = true;
    const c = await contratar("ANUAL", { endDate: "2027-05-04" });
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).limite_asaas_status).toBe("NAO_CONFIRMADO");
    expect(await notifs("LIMITE_ASAAS_PLATAFORMA", "PLATAFORMA")).toBe(1);
  });

  it("Plano B: sem endDate, sem maxPayments, sem PUT e sem verificação de limite (comportamento inalterado)", async () => {
    const c = await contratar("MENSAL");
    expect(api.checkouts[0].entrada.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04" });
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct).toMatchObject({ tipo: "MENSAL", parcelas_previstas: null, fim: null, limite_asaas_status: "NAO_APLICAVEL" });
    expect(api.puts).toHaveLength(0);
  });
});

// =========================================================================== 9–12. REGULARIZAÇÃO PELO CLIENTE
describe("Checkout de regularização: nova assinatura ligada ao MESMO contrato (sem contrato, parcela ou cliente duplicados)", () => {
  it("cria o Checkout com o cliente já ligado (customer), valor do contrato, 1ª cobrança hoje e SEM endDate no Plano B; reaproveita o link em clique repetido", async () => {
    const c = await cenarioInterrompido("MENSAL");
    hoje("2026-03-22");
    const r = await regularizar();
    expect(r).toMatchObject({ reaproveitado: false, contratoId: c.contratoId, parcelasEmAberto: 1 });
    expect(r.link).toMatch(/^https:\/\/sandbox\.asaas\.com\//);
    const e = api.checkouts[api.checkouts.length - 1].entrada;
    expect(e.customerId).toBe("cus_x");
    expect(e.customerData).toBeUndefined();
    expect(e.valor).toBe(V_MENSAL / 100);
    expect(e.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-22" });
    expect(e.nomeItem).toBe("Regularização da assinatura");
    const ck = await checkoutDe("REGULARIZACAO");
    expect(ck).toMatchObject({ status: "ABERTO", contrato_alvo_id: c.contratoId, contrato_id: null, parcelas_restantes: 1, valor_centavos: V_MENSAL });
    expect(ck.interrupcao_id).toBe((await interrupcoes())[0].id);
    expect(ck.proximo_vencimento!.toISOString().slice(0, 10)).toBe("2026-03-22");
    // clique repetido: o MESMO link, sem novo Checkout
    const r2 = await regularizar();
    expect(r2).toMatchObject({ reaproveitado: true, link: r.link });
    expect(api.checkouts.filter((x) => x.entrada.nomeItem === "Regularização da assinatura")).toHaveLength(1);
    // nenhum contrato, assinatura ou parcela novos
    expect(await prisma.contrato.count()).toBe(1);
    expect(await prisma.assinatura.count()).toBe(1);
    expect(await prisma.cobranca.count()).toBe(2);
    expect(api.criouClientes).toBe(0);
  });

  it("Plano A: o endDate fecha na ÚLTIMA parcela que falta (11 restantes ⇒ 10 meses depois), nunca além das 12 do contrato", async () => {
    await cenarioInterrompido("ANUAL");
    const r = await regularizar();
    expect(r.parcelasEmAberto).toBe(11);
    const e = api.checkouts[api.checkouts.length - 1].entrada;
    expect(e.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-20", endDate: "2027-01-20" });
    expect(e.customerId).toBe("cus_x");
  });

  it("sem interrupção aberta não há o que regularizar: nenhum Checkout é criado", async () => {
    await contratar("MENSAL");
    await expect(regularizar()).rejects.toMatchObject({ codigo: "SEM_INTERRUPCAO" });
    expect(api.checkouts).toHaveLength(1); // só o da contratação
  });

  it("cadastro do cliente no Asaas incompleto/diferente: a regularização é interrompida, sem criar cadastro novo e sem tocar em contrato/parcelas", async () => {
    await cenarioInterrompido("MENSAL");
    api.clientesNoAsaas = [cadastro({ phone: null, mobilePhone: null })];
    const antes = api.checkouts.length;
    await expect(regularizar()).rejects.toMatchObject({ codigo: "CLIENTE_ASAAS_NAO_REUTILIZAVEL" });
    expect(api.checkouts).toHaveLength(antes);
    expect(api.criouClientes).toBe(0);
    expect((await checkoutDe("REGULARIZACAO")).status).toBe("FALHA");
    expect(await historico("CHECKOUT_REGULARIZACAO_BLOQUEADO")).toBe(1);
    expect((await interrupcoes())[0].estado).toBe("ABERTA"); // o prazo de 7 dias segue como estava
  });

  it("a assinatura nova (checkoutSession, externalReference nulo) é ligada ao MESMO contrato: histórico da anterior, cobranças mortas desvinculadas, parcelas e dívida intactas, SEM liberar o acesso", async () => {
    const c = await cenarioInterrompido("MENSAL");
    hoje("2026-03-29");
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
    const antes = await estruturaDeParcelas(c.contratoId);
    const parcela2Antes = (await parcelas(c.contratoId))[1];
    expect(parcela2Antes.asaas_payment_id).toBe(`pay_${c.subId}_2026-04-04`); // a cobrança remota que o Asaas removeu com a assinatura

    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    // CHECKOUT_PAID chega primeiro e SOZINHO: não libera nada
    await receberWebhook(TOKEN, evCheckout(`evt_${++seq}`, "CHECKOUT_PAID", ck.asaas_checkout_id!, stamp("2026-03-29", "14:00:00")), { api });
    expect((await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: ck.id } })).status).toBe("PAGO");
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");

    // a assinatura nova aparece, ligada pelo checkoutSession
    const subNova = "sub_regul_1";
    api.detalhes.set(subNova, detalheNovo(subNova, ck.asaas_checkout_id, V_MENSAL));
    const r = await eventoCriada(subNova, V_MENSAL / 100, stamp("2026-03-29", "14:01:00"));
    expect(r).toMatchObject({ http: 200, status: "processado" });

    const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(contrato.asaas_subscription_id).toBe(subNova);
    expect(await prisma.contrato.count()).toBe(1);
    expect(await prisma.assinatura.count()).toBe(1);
    const h = await historicoDoContrato(c.contratoId);
    expect(h.map((x) => [x.asaas_subscription_id, x.estado, x.origem])).toEqual([[c.subId, "SUBSTITUIDA", "CONTRATACAO"], [subNova, "VIVA", "REGULARIZACAO"]]);
    expect(h[0].substituida_por).toBe(subNova);
    expect(h[0].pagamentos_anteriores).toEqual([{ parcela: 2, asaasPaymentId: `pay_${c.subId}_2026-04-04`, status: "PENDENTE", asaasStatus: "PENDING" }]);
    expect(h[1].asaas_checkout_id).toBe(ck.asaas_checkout_id);
    // dívida e parcelas: mesmas parcelas, mesmos valores e vencimentos; só a cobrança remota morta foi desvinculada
    expect(await estruturaDeParcelas(c.contratoId)).toEqual(antes);
    expect((await parcelas(c.contratoId))[1]).toMatchObject({ status: "PENDENTE", asaas_payment_id: null });
    expect((await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: ck.id } })).status).toBe("CONCLUIDO");
    expect(await historico("REGULARIZACAO_ASSINATURA_VINCULADA")).toBe(1);
    // criar a assinatura NÃO regulariza: continua suspenso e a interrupção continua aberta
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
    expect((await interrupcoes())[0].estado).toBe("ABERTA");
    expect((await obterPainel()).assinatura!.acesso).toBe("SOMENTE_ASSINATURA");
  });

  it("pagamento CONFIRMADO da recorrência nova, mesmo depois da suspensão, quita a parcela devida em ORDEM (vencimento original preservado), regulariza e devolve o acesso; eventos repetidos não duplicam", async () => {
    const c = await cenarioInterrompido("MENSAL");
    hoje("2026-03-29");
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    const subNova = "sub_regul_2";
    api.detalhes.set(subNova, detalheNovo(subNova, ck.asaas_checkout_id, V_MENSAL));
    await eventoCriada(subNova, V_MENSAL / 100, stamp("2026-03-29", "14:01:00"));
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");

    const valor = V_MENSAL / 100;
    const r1 = await eventoPagamento(subNova, valor, "pay_nova_1", "2026-03-29", stamp("2026-03-29", "16:00:00"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_pagou_1");
    expect(r1).toMatchObject({ http: 200, status: "processado" });
    // repetidos: mesmo evento, evento novo do mesmo pagamento e RECEIVED
    await eventoPagamento(subNova, valor, "pay_nova_1", "2026-03-29", stamp("2026-03-29", "16:00:00"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_pagou_1");
    await eventoPagamento(subNova, valor, "pay_nova_1", "2026-03-29", stamp("2026-03-29", "16:00:05"), "PAYMENT_RECEIVED", "RECEIVED");

    const ps = await parcelas(c.contratoId);
    expect(ps.map((p) => [p.numero_parcela, p.status])).toEqual([[1, "CONFIRMADA"], [2, "CONFIRMADA"], [3, "PENDENTE"]]); // a 3ª é a próxima projetada do Plano B; sem duplicidade
    expect(ps[1].vencimento.toISOString().slice(0, 10)).toBe("2026-04-04"); // vencimento ORIGINAL da parcela, não o da nova recorrência
    expect(ps[1].asaas_payment_id).toBe("pay_nova_1");
    expect(await prisma.contrato.count()).toBe(1);
    const [i] = await interrupcoes();
    expect(i.estado).toBe("REGULARIZADA");
    expect(await historico("RECORRENCIA_REGULARIZADA")).toBe(1);
    expect(await estado(c.assinaturaId)).not.toBe("SUSPENSA");
    expect((await obterPainel()).assinatura!.acesso).toBe("LIBERADO");
    // as parcelas anteriores pagas continuam como estavam
    expect(ps[0]).toMatchObject({ status: "CONFIRMADA", asaas_payment_id: `pay_${c.subId}_2026-03-04` });
  });

  it("Plano A: as cobranças da recorrência nova quitam as parcelas devidas EM ORDEM (2, 3…) sem criar parcela além das 12; limite esperado = o que falta", async () => {
    const c = await cenarioInterrompido("ANUAL");
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    const subNova = "sub_regul_a";
    api.detalhes.set(subNova, detalheNovo(subNova, ck.asaas_checkout_id, V_ANUAL, { endDate: "2027-01-20" }));
    await eventoCriada(subNova, V_ANUAL / 100, stamp("2026-03-20", "11:00:00"));
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct).toMatchObject({ asaas_subscription_id: subNova, limite_asaas_esperado: 11, limite_asaas_status: "CORRIGIDO", limite_asaas_valor: 11 });
    expect(api.puts).toContainEqual({ id: subNova, maxPayments: 11 });
    const valor = V_ANUAL / 100;
    await eventoPagamento(subNova, valor, "pay_a_1", "2026-03-20", stamp("2026-03-20", "12:00:00"));
    await eventoPagamento(subNova, valor, "pay_a_2", "2026-04-20", stamp("2026-04-20", "12:00:00"));
    const ps = await parcelas(c.contratoId);
    expect(ps).toHaveLength(12);
    expect(ps.slice(0, 3).map((p) => [p.numero_parcela, p.status, p.asaas_payment_id])).toEqual([[1, "CONFIRMADA", `pay_${c.subId}_2026-03-04`], [2, "CONFIRMADA", "pay_a_1"], [3, "CONFIRMADA", "pay_a_2"]]);
    expect(ps[1].vencimento.toISOString().slice(0, 10)).toBe("2026-04-04");
    expect(ps[2].vencimento.toISOString().slice(0, 10)).toBe("2026-05-04");
    expect(ps.filter((p) => p.status === "PENDENTE")).toHaveLength(9);
    await expect(prisma.cobranca.create({ data: { contrato_id: c.contratoId, assinatura_id: c.assinaturaId, numero_parcela: 13, vencimento: new Date("2027-04-04"), valor_centavos: V_ANUAL } })).rejects.toThrow();
  });

  it("o eco tardio de SUBSCRIPTION_DELETED da assinatura ANTERIOR não reabre interrupção; pagamento da cobrança morta antiga não mexe nas parcelas", async () => {
    const c = await cenarioInterrompido("MENSAL");
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    const subNova = "sub_regul_3";
    api.detalhes.set(subNova, detalheNovo(subNova, ck.asaas_checkout_id, V_MENSAL));
    await eventoCriada(subNova, V_MENSAL / 100, stamp("2026-03-20", "11:00:00"));
    const antes = await parcelas(c.contratoId);
    const r = await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "11:30:00"));
    expect(r).toMatchObject({ http: 200, status: "ignorado" });
    const morta = await pagar(c, "MENSAL", "2026-04-04", stamp("2026-03-20", "11:40:00"), "PAYMENT_CONFIRMED", "CONFIRMED");
    expect(morta).toMatchObject({ http: 200, status: "ignorado" });
    expect(await interrupcoes()).toHaveLength(1);
    expect(await parcelas(c.contratoId)).toEqual(antes);
  });

  it("segunda assinatura com o mesmo checkoutSession (ou reenvio) não troca de novo a recorrência: uma só viva por contrato", async () => {
    const c = await cenarioInterrompido("MENSAL");
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    api.detalhes.set("sub_regul_4", detalheNovo("sub_regul_4", ck.asaas_checkout_id, V_MENSAL));
    await eventoCriada("sub_regul_4", V_MENSAL / 100, stamp("2026-03-20", "11:00:00"));
    api.detalhes.set("sub_regul_dup", detalheNovo("sub_regul_dup", ck.asaas_checkout_id, V_MENSAL));
    await eventoCriada("sub_regul_dup", V_MENSAL / 100, stamp("2026-03-20", "11:05:00"));
    await eventoCriada("sub_regul_4", V_MENSAL / 100, stamp("2026-03-20", "11:00:00"));
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).asaas_subscription_id).toBe("sub_regul_4");
    const vivas = (await historicoDoContrato(c.contratoId)).filter((x) => x.estado === "VIVA");
    expect(vivas.map((v) => v.asaas_subscription_id)).toEqual(["sub_regul_4"]);
    // o banco também impede duas vivas
    await expect(prisma.contratoAssinaturaAsaas.create({ data: { contrato_id: c.contratoId, asaas_subscription_id: "sub_forcada", origem: "REGULARIZACAO", estado: "VIVA" } })).rejects.toThrow();
  });

  it("assinatura nova de OUTRO cliente do Asaas não é ligada ao contrato: recusada, registrada uma única vez, contrato intacto", async () => {
    const c = await cenarioInterrompido("MENSAL");
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    api.detalhes.set("sub_outro_cliente", detalheNovo("sub_outro_cliente", ck.asaas_checkout_id, V_MENSAL, { customer: "cus_outro" }));
    for (let n = 0; n < 3; n++) {
      const r = await eventoCriada("sub_outro_cliente", V_MENSAL / 100, stamp("2026-03-20", "11:00:00"), "cus_outro");
      expect(r.http).toBe(200);
      await reprocessarEventosComErro({ api });
    }
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).asaas_subscription_id).toBe(c.subId);
    expect(await historico("REGULARIZACAO_RECUSADA")).toBe(1);
    expect((await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: ck.id } })).status).not.toBe("CONCLUIDO");
  });

  it("valor diferente do contrato na assinatura nova: nada é ligado (divergência registrada)", async () => {
    const c = await cenarioInterrompido("MENSAL");
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    api.detalhes.set("sub_valor_errado", detalheNovo("sub_valor_errado", ck.asaas_checkout_id, 100));
    const r = await eventoCriada("sub_valor_errado", 1, stamp("2026-03-20", "11:00:00"));
    expect(r).toMatchObject({ http: 200, status: "processado" }); // vira pendência de conciliação (não é reprocessado em vão)
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).asaas_subscription_id).toBe(c.subId);
    expect(await historico("ASSINATURA_DIVERGENTE")).toBe(1);
    expect(await prisma.pendenciaConciliacao.count({ where: { tipo: "ASSINATURA_DIVERGENTE", asaas_subscription_id: "sub_valor_errado" } })).toBe(1);
  });

  it("os 7 dias seguem valendo com o Checkout de regularização aberto e SEM pagamento: liberado até o 7º dia, suspenso no 8º (28/03), dívida e parcelas preservadas", async () => {
    const c = await cenarioInterrompido("MENSAL"); // interrupção em 20/03 ⇒ última data liberada 27/03
    hoje("2026-03-22");
    await regularizar();
    const antes = await estruturaDeParcelas(c.contratoId);
    vi.setSystemTime(new Date("2026-03-28T01:00:00Z")); // 27/03 22:00 em São Paulo
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("EM_TOLERANCIA");
    vi.setSystemTime(new Date("2026-03-28T03:30:00Z")); // 28/03 00:30 em São Paulo: 8º dia
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
    expect(await estruturaDeParcelas(c.contratoId)).toEqual(antes);
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).status).toBe("ATIVO");
    expect((await interrupcoes())[0].estado).toBe("ABERTA");
  });

  it("CHECKOUT_PAID sozinho (sem assinatura nem cobrança confirmada) nunca libera o acesso suspenso", async () => {
    const c = await cenarioInterrompido("MENSAL");
    hoje("2026-03-29");
    await rotinaDiariaLicenca({ api });
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    const r = await receberWebhook(TOKEN, evCheckout(`evt_${++seq}`, "CHECKOUT_PAID", ck.asaas_checkout_id!, stamp("2026-03-29", "14:00:00")), { api });
    expect(r.http).toBe(200);
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
    expect((await obterPainel()).assinatura!.acesso).toBe("SOMENTE_ASSINATURA");
    expect((await interrupcoes())[0].estado).toBe("ABERTA");
    expect((await parcelas(c.contratoId)).map((p) => p.status)).toEqual(["CONFIRMADA", "PENDENTE"]);
  });

  it("confirmação com valor diferente do esperado NÃO regulariza (revisão manual), mesmo na recorrência nova", async () => {
    const c = await cenarioInterrompido("MENSAL");
    await regularizar();
    const ck = await checkoutDe("REGULARIZACAO");
    api.detalhes.set("sub_regul_v", detalheNovo("sub_regul_v", ck.asaas_checkout_id, V_MENSAL));
    await eventoCriada("sub_regul_v", V_MENSAL / 100, stamp("2026-03-20", "11:00:00"));
    const r = await eventoPagamento("sub_regul_v", 1, "pay_v_1", "2026-03-20", stamp("2026-03-20", "12:00:00"));
    expect(r).toMatchObject({ http: 200, status: "erro_registrado" });
    expect((await interrupcoes())[0].estado).toBe("ABERTA");
    expect((await parcelas(c.contratoId))[1].status).toBe("PENDENTE");
  });

  it("a ação do cliente exige administrador da loja e não chama o Asaas sem integração configurada", async () => {
    await cenarioInterrompido("MENSAL");
    await entrarComo("op@loja.com");
    expect((await regularizarRecorrenciaAction()).sucesso).toBe(false);
    await entrarComo("admin@loja.com");
    const r = await regularizarRecorrenciaAction();
    expect(r.sucesso).toBe(false);
    expect(r.erro).toMatch(/Asaas ainda não configurada/);
  });
});

// =========================================================================== cobrança INICIAL: aviso de pendência adiado
// Comprovado no Sandbox (2026-11-30): o Checkout cria a cobrança 1 e a confirma ~1 s depois. O aviso "pagamento pendente" não pode sair nesse intervalo.
describe("cobrança INICIAL da contratação: aviso de pendência adiado enquanto o Checkout confirma; recorrentes e atrasos seguem avisando", () => {
  const V = V_MENSAL / 100;
  /** Contrata no dia fixo do relógio simulado; o created_at do contrato vem desse mesmo relógio (ver relogioContrato): nada depende do relógio real. */
  async function contratarAgora() {
    const dia = "2026-03-04";
    const c = await contratar("MENSAL", { dia });
    return { c, dia };
  }
  beforeEach(() => {
    relogioContrato.simulado = true;
  });
  afterEach(() => {
    relogioContrato.simulado = false;
  });
  const criadaHa = (contratoId: string, ms: number) => prisma.contrato.update({ where: { id: contratoId }, data: { created_at: new Date(Date.now() - ms) } });
  const confirmadas = () => prisma.cobranca.count({ where: { status: "CONFIRMADA" } });

  it("1) pagamento inicial CONFIRMADO: nenhum aviso de pendência; só a confirmação; repetir o webhook não duplica nada", async () => {
    const { c, dia } = await contratarAgora();
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(0); // logo após o SUBSCRIPTION_CREATED (cobrança 1 já existe, pendente)
    expect(await estado(c.assinaturaId)).toBe("PAGAMENTO_PENDENTE"); // a política não mudou: o estado continua o mesmo
    await eventoPagamento(c.subId, V, "pay_ini_1", dia, stamp(dia, "00:00:01"), "PAYMENT_CREATED", "PENDING", "evt_ini_criada");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(0);
    const ok = await eventoPagamento(c.subId, V, "pay_ini_1", dia, stamp(dia, "00:00:02"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_ini_ok");
    expect(ok).toMatchObject({ http: 200, status: "processado" });
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(0);
    expect(await notifs("PAGAMENTO_CONFIRMADO")).toBe(1);
    expect(await estado(c.assinaturaId)).toBe("ATIVA");
    // repetição do mesmo evento e outro evento do mesmo pagamento (RECEIVED): nada em duplicidade
    expect(await eventoPagamento(c.subId, V, "pay_ini_1", dia, stamp(dia, "00:00:02"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_ini_ok")).toMatchObject({ http: 200, status: "duplicado" });
    await eventoPagamento(c.subId, V, "pay_ini_1", dia, stamp(dia, "00:00:03"), "PAYMENT_RECEIVED", "RECEIVED");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(0);
    expect(await notifs("PAGAMENTO_CONFIRMADO")).toBe(1);
    expect(await confirmadas()).toBe(1);
  });

  it("2) pagamento inicial que PERMANECE pendente: sem aviso na janela; depois dela o aviso nasce UMA vez; a confirmação posterior não duplica", async () => {
    const { c, dia } = await contratarAgora();
    await eventoPagamento(c.subId, V, "pay_ini_2", dia, stamp(dia, "00:00:01"), "PAYMENT_CREATED", "PENDING", "evt_ini2_criada");
    await criadaHa(c.contratoId, 14 * 60 * 1000); // ainda dentro da janela de 15 min
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(0);
    await criadaHa(c.contratoId, 16 * 60 * 1000); // janela vencida e a cobrança continua pendente: o aviso legítimo nasce
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(1);
    // reavaliar e repetir o webhook: a chave `venc:{cobrança}` impede um segundo aviso
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    await eventoPagamento(c.subId, V, "pay_ini_2", dia, stamp(dia, "00:00:01"), "PAYMENT_CREATED", "PENDING", "evt_ini2_criada");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(1);
    expect((await parcelas(c.contratoId))[0].status).toBe("PENDENTE");
    // 4) confirmação posterior: confirma uma única vez, regulariza e o aviso anterior permanece como histórico
    await eventoPagamento(c.subId, V, "pay_ini_2", dia, stamp(dia, "00:00:05"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_ini2_ok");
    await eventoPagamento(c.subId, V, "pay_ini_2", dia, stamp(dia, "00:00:05"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_ini2_ok");
    expect(await notifs("PAGAMENTO_CONFIRMADO")).toBe(1);
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(1);
    expect(await estado(c.assinaturaId)).toBe("ATIVA");
    expect(await confirmadas()).toBe(1);
  });

  it("3) cobrança RECORRENTE pendente (parcela 2) continua avisando normalmente, uma vez; a confirmação posterior não duplica", async () => {
    const { c, dia } = await contratarAgora();
    await eventoPagamento(c.subId, V, "pay_rec_1", dia, stamp(dia, "00:00:01"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_rec_1");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(0);
    const venc2 = (await parcelas(c.contratoId))[1].vencimento.toISOString().slice(0, 10);
    hoje(venc2); // chegou o dia do vencimento da parcela 2
    await criadaHa(c.contratoId, 1000); // contrato "recém-criado" de propósito: o que exclui a recorrente é ser a parcela 2, não a idade
    await eventoPagamento(c.subId, V, "pay_rec_2", venc2, stamp(venc2, "09:00:00"), "PAYMENT_CREATED", "PENDING", "evt_rec_2c");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(1);
    await eventoPagamento(c.subId, V, "pay_rec_2", venc2, stamp(venc2, "09:00:00"), "PAYMENT_CREATED", "PENDING", "evt_rec_2c"); // repetido
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(1);
    await eventoPagamento(c.subId, V, "pay_rec_2", venc2, stamp(venc2, "10:00:00"), "PAYMENT_CONFIRMED", "CONFIRMED", "evt_rec_2ok");
    expect(await notifs("PAGAMENTO_CONFIRMADO")).toBe(2);
    expect(await confirmadas()).toBe(2);
    expect(await estado(c.assinaturaId)).toBe("ATIVA");
  });

  it("atraso real da cobrança inicial NÃO é suprimido: depois do vencimento o segundo aviso e a inadimplência da plataforma nascem", async () => {
    const { c, dia } = await contratarAgora();
    await eventoPagamento(c.subId, V, "pay_ini_4", dia, stamp(dia, "00:00:01"), "PAYMENT_CREATED", "PENDING", "evt_ini4_criada");
    const d3 = somarDiasIso(dia, 3);
    hoje(d3);
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(await notifs("SEGUNDO_AVISO")).toBe(1);
    expect(await notifs("INADIMPLENCIA_PLATAFORMA", "PLATAFORMA")).toBe(1);
    expect(await notifs("PAGAMENTO_PENDENTE")).toBe(0); // o "vence hoje" já passou: o que vale agora é o atraso, e ele é avisado
  });
});
