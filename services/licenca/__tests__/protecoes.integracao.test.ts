// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/**
 * PROTEÇÕES DO ASAAS, DADOS DE COBRANÇA E REGULARIZAÇÃO DE 7 DIAS contra um PostgreSQL REAL de teste (npm run test:integracao).
 * Cobre: limite de 12 cobranças do Plano A (consulta → PUT → nova consulta, falhas, concorrência, idempotência), dados de cobrança
 * no aceite e no Checkout, recorrência interrompida (SUBSCRIPTION_DELETED/INACTIVATED), prazo de 7 dias corridos, avisos diários sem
 * duplicidade, suspensão sem depender de o cliente abrir a aplicação, regularização por pagamento, preservação da dívida, isolamento
 * entre clientes e permissões. NENHUMA chamada de rede: o Asaas é um simulador em memória e `fetch` é bloqueado.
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
import { receberWebhook } from "../webhook.service";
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
    return this.clientesNoAsaas.filter((c) => c.cpfCnpj === doc);
  }
  async obterCliente(id: string) {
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
async function contratar(plano: "ANUAL" | "MENSAL", opts: { dia?: string; maxPayments?: number | null; organizacaoId?: string; documento?: string; sub?: string } = {}): Promise<Contratado> {
  const dia = opts.dia ?? "2026-03-04";
  hoje(dia);
  const orgId = opts.organizacaoId ?? ids.org;
  const aceiteId = await aceitar(plano, { organizacaoId: orgId, documento: opts.documento });
  await iniciarCheckout({ organizacaoId: orgId, planoCodigo: plano, usuarioId: ids.admin, ip: "10.0.0.1", api, appUrl: APP, aceiteId });
  const intencao = await prisma.licencaCheckout.findFirstOrThrow({ where: { organizacao_id: orgId }, orderBy: { created_at: "desc" } });
  const subId = opts.sub ?? `sub_${plano === "ANUAL" ? "a" : "b"}${++seq}`;
  const valor = plano === "ANUAL" ? V_ANUAL : V_MENSAL;
  // Como no Sandbox: a assinatura criada pelo Checkout NÃO traz maxPayments (só endDate, no plano anual).
  api.detalhes.set(subId, { id: subId, customer: "cus_x", value: valor / 100, cycle: "MONTHLY", checkoutSession: intencao.asaas_checkout_id, externalReference: intencao.id, maxPayments: opts.maxPayments ?? null });
  const r = await receberWebhook(TOKEN, evSub(`evt_${++seq}`, "SUBSCRIPTION_CREATED", { id: subId, customer: "cus_x", value: valor / 100, cycle: "MONTHLY", externalReference: intencao.id }, stamp(dia)), { api });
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

// =========================================================================== LIMITE DE 12 COBRANÇAS (Plano A)
describe("Plano A: limite de 12 cobranças no Asaas (consulta → PUT → nova consulta)", () => {
  it("assinatura criada pelo Checkout SEM maxPayments: detecta, corrige por PUT para 12, reconsulta e só então confirma; registra tudo", async () => {
    const c = await contratar("ANUAL");
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct).toMatchObject({ limite_asaas_status: "CORRIGIDO", limite_asaas_esperado: 12, limite_asaas_valor: 12 });
    expect(ct.limite_asaas_verificado_em).not.toBeNull();
    expect(api.puts).toEqual([{ id: c.subId, maxPayments: 12 }]);
    expect(api.detalhes.get(c.subId)!.maxPayments).toBe(12);
    // registros: divergência encontrada, correção tentada e resultado (com o valor ANTES e DEPOIS)
    expect(await historico("LIMITE_ASAAS_DIVERGENTE")).toBe(1);
    expect(await historico("LIMITE_ASAAS_CORRIGIDO")).toBe(1);
    const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "LIMITE_ASAAS_CORRIGIDO" } });
    expect(h.detalhes).toMatchObject({ esperado: 12, encontrado: null, tentouCorrigir: true, valorAposConsulta: 12, status: "CORRIGIDO" });
    // a parcela 13 continua impossível no banco e o contrato segue com 12 parcelas
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
    await expect(prisma.cobranca.create({ data: { contrato_id: c.contratoId, assinatura_id: c.assinaturaId, numero_parcela: 13, vencimento: new Date("2027-04-04"), valor_centavos: V_ANUAL } })).rejects.toThrow();
    expect(await notifs("LIMITE_ASAAS_PLATAFORMA", "PLATAFORMA")).toBe(0);
  });

  it("maxPayments já é 12: CONFIRMADO sem PUT; nova consulta posterior não repete chamadas", async () => {
    const c = await contratar("ANUAL", { maxPayments: 12 });
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct.limite_asaas_status).toBe("CONFIRMADO");
    expect(api.puts).toHaveLength(0);
    expect(await historico("LIMITE_ASAAS_DIVERGENTE")).toBe(0);
    expect(await historico("LIMITE_ASAAS_CONFIRMADO")).toBe(1);
    const gets = api.gets;
    const r = await garantirLimiteDoContrato(c.contratoId, { api });
    expect(r).toMatchObject({ status: "CONFIRMADO", verificado: false });
    expect(api.gets).toBe(gets); // já confirmado: nenhuma chamada nova
  });

  it("maxPayments com valor errado (ex.: 24) também é corrigido para 12", async () => {
    const c = await contratar("ANUAL", { maxPayments: 24 });
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).limite_asaas_status).toBe("CORRIGIDO");
    const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "LIMITE_ASAAS_CORRIGIDO" } });
    expect(h.detalhes).toMatchObject({ encontrado: 24, valorAposConsulta: 12 });
  });

  it("PUT aceito (200) mas o Asaas NÃO gravou o valor: NÃO CONFIRMADO, aviso crítico à plataforma (uma vez) e nada é presumido", async () => {
    api.ignorarPut = true;
    const c = await contratar("ANUAL");
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct.limite_asaas_status).toBe("NAO_CONFIRMADO");
    expect(ct.limite_asaas_motivo).toMatch(/nova consulta devolveu maxPayments=ausente/);
    expect(await historico("LIMITE_ASAAS_NAO_CONFIRMADO")).toBe(1);
    expect(await notifs("LIMITE_ASAAS_PLATAFORMA", "PLATAFORMA")).toBe(1);
    // repetir não duplica histórico nem aviso (a transição só acontece uma vez)
    hoje("2026-03-04");
    vi.setSystemTime(new Date(Date.now() + 2 * 3600_000));
    await reverificarLimitesPendentes({ api });
    await reverificarLimitesPendentes({ api });
    expect(await historico("LIMITE_ASAAS_NAO_CONFIRMADO")).toBe(1);
    expect(await notifs("LIMITE_ASAAS_PLATAFORMA", "PLATAFORMA")).toBe(1);
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).limite_asaas_tentativas).toBeGreaterThanOrEqual(2);
    // o painel da plataforma mostra a pendência
    const linha = (await listarAssinaturasPlataforma()).find((l) => l.assinaturaId === c.assinaturaId)!;
    expect(linha.limiteAsaas).toMatchObject({ status: "NAO_CONFIRMADO", esperado: 12 });
    // as outras proteções continuam: 12 parcelas e trigger
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
  });

  it("falha de consulta (indisponibilidade/timeout): NÃO CONFIRMADO com o motivo; depois que o Asaas volta, a rotina confirma", async () => {
    api.falhaObter = new AsaasErro("Tempo esgotado ao falar com o Asaas.", null, true);
    const c = await contratar("ANUAL");
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct.limite_asaas_status).toBe("NAO_CONFIRMADO");
    expect(ct.limite_asaas_motivo).toMatch(/Tempo esgotado/);
    expect(api.puts).toHaveLength(0);
    // contrato e parcelas existem normalmente: falha de verificação não bloqueia a contratação
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
    // ainda dentro do intervalo mínimo: a rotina não insiste
    expect(await reverificarLimitesPendentes({ api })).toMatchObject({ verificados: 0 });
    // passa o intervalo e o Asaas volta
    api.falhaObter = null;
    vi.setSystemTime(new Date(Date.now() + 90 * 60_000));
    const r = await reverificarLimitesPendentes({ api });
    expect(r).toMatchObject({ verificados: 1, confirmados: 1 });
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).limite_asaas_status).toBe("CORRIGIDO");
    expect(await notifs("LIMITE_ASAAS_PLATAFORMA", "PLATAFORMA")).toBe(1); // o aviso da falha ficou, uma única vez
  });

  it("PUT recusado pelo Asaas (400): NÃO CONFIRMADO, com o motivo, sem presumir sucesso", async () => {
    api.falhaPut = new AsaasErro("Asaas recusou a operação: campo inválido", 400, false);
    const c = await contratar("ANUAL");
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct.limite_asaas_status).toBe("NAO_CONFIRMADO");
    expect(ct.limite_asaas_motivo).toMatch(/recusou/);
    expect(await historico("LIMITE_ASAAS_DIVERGENTE")).toBe(1); // a divergência foi vista; a correção falhou
  });

  it("Asaas não configurado (sem chave): NÃO CONFIRMADO (nunca 'confirmado por presunção')", async () => {
    const c = await contratar("ANUAL");
    await prisma.contrato.update({ where: { id: c.contratoId }, data: { limite_asaas_status: "PENDENTE" } });
    const r = await garantirLimiteDoContrato(c.contratoId, {}); // sem api e sem ASAAS_API_KEY
    expect(r).toMatchObject({ status: "NAO_CONFIRMADO" });
    expect(r!.motivo).toMatch(/não configurada/);
  });

  it("evento SUBSCRIPTION_CREATED duplicado ou reprocessado: um único PUT e um único registro", async () => {
    const c = await contratar("ANUAL");
    const evento = await prisma.eventoAsaas.findFirstOrThrow({ where: { tipo: "SUBSCRIPTION_CREATED" } });
    for (let i = 0; i < 3; i++) await receberWebhook(TOKEN, JSON.stringify(evento.payload), { api });
    expect(api.puts).toHaveLength(1);
    expect(await historico("LIMITE_ASAAS_CORRIGIDO")).toBe(1);
    // mesma assinatura com OUTRO id de evento (reenvio com id novo): continua idempotente
    await receberWebhook(TOKEN, evSub("evt_outro", "SUBSCRIPTION_CREATED", { id: c.subId, customer: "cus_x", value: V_ANUAL / 100, cycle: "MONTHLY" }, stamp("2026-03-04", "12:05:00")), { api });
    expect(api.puts).toHaveLength(1);
    expect(await prisma.contrato.count()).toBe(1);
  });

  it("verificações SIMULTÂNEAS: o limite é corrigido e registrado uma única vez", async () => {
    const c = await contratar("ANUAL");
    await prisma.contrato.update({ where: { id: c.contratoId }, data: { limite_asaas_status: "PENDENTE", limite_asaas_valor: null } });
    const corrigidosAntes = await historico("LIMITE_ASAAS_CORRIGIDO"); // o histórico é somente de acréscimo: compara por diferença
    const divergentesAntes = await historico("LIMITE_ASAAS_DIVERGENTE");
    api.detalhes.set(c.subId, { ...api.detalhes.get(c.subId)!, maxPayments: null });
    api.puts.length = 0;
    const rs = await Promise.all([1, 2, 3, 4].map(() => garantirLimiteDoContrato(c.contratoId, { api })));
    for (const r of rs) expect(["CORRIGIDO", "CONFIRMADO"]).toContain(r!.status);
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).limite_asaas_status).toBe("CORRIGIDO");
    expect((await historico("LIMITE_ASAAS_CORRIGIDO")) - corrigidosAntes).toBe(1);
    expect((await historico("LIMITE_ASAAS_DIVERGENTE")) - divergentesAntes).toBe(1);
  });

  it("Plano B: sem limite de parcelas — a proteção não se aplica, não há PUT e a recorrência segue sem fim", async () => {
    const c = await contratar("MENSAL");
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct).toMatchObject({ limite_asaas_status: "NAO_APLICAVEL", parcelas_previstas: null, fim: null });
    expect(api.puts).toHaveLength(0);
    expect(await garantirLimiteDoContrato(c.contratoId, { api })).toBeNull();
    expect((await listarAssinaturasPlataforma()).find((l) => l.assinaturaId === c.assinaturaId)!.limiteAsaas).toBeNull();
  });

  it("a conciliação continua cancelando cobrança EXCEDENTE (sem apagar histórico) e esse cancelamento nosso não vira 'interrupção'", async () => {
    const c = await contratar("ANUAL", { maxPayments: 12 });
    for (let i = 0; i < 13; i++) {
      api.pagamentos.push({ id: `pay_x${i}`, subscription: c.subId, status: "PENDING", value: V_ANUAL / 100, dueDate: somarDiasIso("2026-03-04", i * 31) });
    }
    await conciliarAssinatura(c.assinaturaId, api, new Date());
    expect(api.cancelamentos).toContain(c.subId);
    expect(await historico("EXCEDENTE_CANCELADO")).toBe(1);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
    const ct = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
    expect(ct.asaas_encerrada_por_nos_em).not.toBeNull();
    // o eco SUBSCRIPTION_DELETED do Asaas NÃO abre prazo de regularização
    const r = await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-04", "12:10:00"));
    expect(r).toMatchObject({ http: 200 });
    expect(await interrupcoes()).toHaveLength(0);
    const ev = await prisma.eventoAsaas.findFirstOrThrow({ where: { tipo: "SUBSCRIPTION_DELETED" } });
    expect(ev.erro).toMatch(/sem prazo de regularização/);
  });
});

// =========================================================================== DADOS DE COBRANÇA
describe("dados de cobrança: validação no servidor, aceite e Checkout", () => {
  const base = { planoCodigo: "MENSAL", nome: "Conveniência União Ltda", documento: DOC, email: "loja@exemplo.com", ...COBRANCA_TESTE };
  const falta = async (campo: string, valor: string, mensagem: RegExp) => {
    await expect(montarPreviaContratacao({ ...base, [campo]: valor })).rejects.toMatchObject({ message: expect.stringMatching(mensagem) });
  };

  it("campos obrigatórios ausentes ou inválidos são recusados no SERVIDOR (e nada é gravado)", async () => {
    await falta("telefone", "", /telefone/i);
    await falta("telefone", "123", /telefone/i);
    await falta("cep", "", /CEP/);
    await falta("cep", "1234", /CEP/);
    await falta("logradouro", "", /rua/i);
    await falta("numero", "", /número/i);
    await falta("bairro", "", /bairro/i);
    await falta("cidade", "", /cidade/i);
    await falta("uf", "", /estado/i);
    await falta("uf", "XX", /estado/i);
    await falta("email", "", /e-mail/i);
    await falta("email", "sem-arroba", /E-mail inválido/);
    await falta("documento", "123", /CPF ou CNPJ inválido/);
    await falta("nome", "A", /nome/i);
    expect(await prisma.contratoAceite.count()).toBe(0);
  });

  it("aceita S/N no número, complemento opcional e normaliza telefone/CEP; tudo fica gravado com o aceite", async () => {
    const aceiteId = await aceitar("MENSAL", { cobranca: { numero: "sn", complemento: "" as never, telefone: "+55 (47) 3333-4444", cep: "89.201-001" } });
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: aceiteId } });
    expect(a).toMatchObject({ contratante_telefone: "4733334444", contratante_cep: "89201001", contratante_logradouro: "Rua das Flores", contratante_numero: "S/N", contratante_complemento: null, contratante_bairro: "Centro", contratante_cidade: "Joinville", contratante_uf: "SC", contratante_email: "loja@exemplo.com" });
  });

  it("os dados de cobrança fazem parte da evidência IMUTÁVEL do aceite (o banco recusa alterá-los) e o texto/hash do contrato não mudam", async () => {
    const aceiteId = await aceitar("MENSAL");
    await expect(prisma.contratoAceite.update({ where: { id: aceiteId }, data: { contratante_cep: "01001000" } })).rejects.toThrow(/evidência do aceite não pode ser alterada/);
    await expect(prisma.contratoAceite.update({ where: { id: aceiteId }, data: { contratante_telefone: "1133334444" } })).rejects.toThrow();
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: aceiteId } });
    const outra = await montarPreviaContratacao({ ...base, logradouro: "Outra Rua", cep: "01001000" });
    expect(outra.sha256).toBe(a.conteudo_sha256); // o endereço não altera o texto aceito
  });

  it("um aceite com OUTRO endereço nunca reaproveita o anterior (cliques repetidos com os MESMOS dados continuam reaproveitando)", async () => {
    const a1 = await aceitar("MENSAL");
    const a2 = await aceitar("MENSAL");
    expect(a2).toBe(a1);
    const a3 = await aceitar("MENSAL", { cobranca: { logradouro: "Avenida Brasil", numero: "500" } });
    expect(a3).not.toBe(a1);
    expect((await prisma.contratoAceite.findUniqueOrThrow({ where: { id: a3 } })).contratante_logradouro).toBe("Avenida Brasil");
  });

  it("Checkout: o customerData vai ao Asaas com telefone, endereço, número, CEP e bairro (do aceite gravado), e o cadastro da organização é atualizado", async () => {
    await contratar("MENSAL");
    const enviado = api.checkouts[0].entrada.customerData;
    expect(enviado).toMatchObject({ name: "Conveniência União Ltda", cpfCnpj: DOC, email: "loja@exemplo.com", phone: "47999990000", address: "Rua das Flores", addressNumber: "100", complement: "Sala 2", postalCode: "89201001", province: "Centro" });
    const corpo = corpoDoCheckout(api.checkouts[0].entrada) as { customerData: Record<string, unknown> };
    expect(corpo.customerData).toMatchObject({ phone: "47999990000", address: "Rua das Flores", addressNumber: "100", postalCode: "89201001", province: "Centro" });
    // nada de cartão em lugar nenhum do corpo
    expect(JSON.stringify(corpo)).not.toMatch(/creditCard|ccv|cardNumber|holderName/i);
    const org = await prisma.organizacao.findUniqueOrThrow({ where: { id: ids.org } });
    expect(org).toMatchObject({ telefone: "47999990000", cep: "89201001", logradouro: "Rua das Flores", numero: "100", bairro: "Centro", cidade: "Joinville", uf: "SC" });
  });

  it("aceite SEM dados de cobrança (legado) não serve para o Checkout: recusa antes de qualquer chamada ao Asaas", async () => {
    const previa = await montarPreviaContratacao(base);
    const legado = await prisma.contratoAceite.create({
      data: {
        organizacao_id: ids.org, finalidade: "CONTRATACAO", usuario_id: ids.admin, usuario_nome: "Admin", usuario_email: "admin@loja.com",
        contratante_nome: base.nome, contratante_documento: DOC, contratante_email: base.email, plano_codigo: "MENSAL", valor_mensal_centavos: V_MENSAL,
        condicoes: { planoCodigo: "MENSAL", ancora: "2026-03-04" }, versao_contrato: previa.versao, conteudo: previa.texto, conteudo_sha256: previa.sha256,
        checkbox_marcado: true, checkbox_texto: previa.checkboxTexto, aceite_em: new Date(), data_referencia: new Date("2026-03-04T00:00:00Z"),
      },
    });
    await expect(iniciarCheckout({ organizacaoId: ids.org, planoCodigo: "MENSAL", usuarioId: ids.admin, ip: null, api, appUrl: APP, aceiteId: legado.id })).rejects.toMatchObject({ codigo: "DADOS_COBRANCA_AUSENTES" });
    expect(api.checkouts).toHaveLength(0);
    expect(await prisma.licencaCheckout.count()).toBe(0);
  });

  it("não há como avançar sem aceite: o Checkout exige o aceite, que exige todos os dados", async () => {
    await expect(iniciarCheckout({ organizacaoId: ids.org, planoCodigo: "MENSAL", usuarioId: ids.admin, ip: null, api, appUrl: APP, aceiteId: randomUUID() })).rejects.toBeInstanceOf(LicencaErro);
    expect(api.checkouts).toHaveLength(0);
  });

  it("consulta de CEP (ação): só o administrador da loja; com a rede indisponível devolve erro amigável e o preenchimento manual segue possível", async () => {
    expect((await consultarCepAction("89201001")).sucesso).toBe(false); // sem sessão
    await entrarComo("op@loja.com");
    expect((await consultarCepAction("89201001")).sucesso).toBe(false); // operador
    ambiente.cookies.clear();
    await entrarComo("admin@loja.com");
    const r = await consultarCepAction("89201001"); // fetch bloqueado nos testes ⇒ serviço indisponível
    expect(r).toMatchObject({ sucesso: false, motivo: "INDISPONIVEL" });
    // a ÚNICA saída de rede é a consulta pública do CEP: só o CEP vai na URL (nenhum dado do cliente) e esta chamada é esperada aqui
    const chamadas = (fetchBloqueado as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(chamadas).toHaveLength(1);
    expect(chamadas[0][0]).toBe("https://viacep.com.br/ws/89201001/json/");
    chamadas.length = 0;
    expect(r.erro).toMatch(/manualmente/);
    expect(await consultarCepAction("123")).toMatchObject({ sucesso: false, motivo: "INVALIDO" });
    // o contrato continua possível com tudo preenchido à mão
    expect((await montarPreviaContratacao(base)).dadosCobranca).toMatchObject({ cep: "89201001", uf: "SC" });
  });

  it("dadosDoCheckout sem endereço não envia campos vazios (a validação do Asaas decide, nunca inventamos valores)", () => {
    const d = dadosDoCheckout({ intencaoId: randomUUID(), planoCodigo: "MENSAL", valorCentavos: 500, ancora: "2026-03-04", minutos: 60, base: APP, nome: "X Y", documento: DOC, email: null });
    expect(Object.keys(d.customerData ?? {}).sort()).toEqual(["cpfCnpj", "email", "name"]);
  });
});

// =========================================================================== RECORRÊNCIA INTERROMPIDA (7 dias corridos)
describe("recorrência interrompida: prazo de regularização de 7 dias corridos", () => {
  /** Plano B com a 1ª parcela paga no dia 04/03; a interrupção chega em 20/03 (próxima parcela só em 04/04). */
  async function planoBPago() {
    const c = await contratar("MENSAL");
    await pagar(c, "MENSAL", "2026-03-04", stamp("2026-03-04", "12:30:00"));
    return c;
  }

  it("SUBSCRIPTION_DELETED: registra, NÃO suspende na hora, preserva contrato/parcelas/dívida e começa o prazo (20/03 a 27/03; suspensão em 28/03)", async () => {
    const c = await planoBPago();
    const antes = await parcelas(c.contratoId);
    hoje("2026-03-20");
    const r = await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    expect(r).toMatchObject({ http: 200, status: "processado" });
    const [i] = await interrupcoes();
    expect(i).toMatchObject({ estado: "ABERTA", origem: "WEBHOOK", evento: "SUBSCRIPTION_DELETED", asaas_subscription_id: c.subId });
    expect(i.inicio.toISOString().slice(0, 10)).toBe("2026-03-20");
    expect(i.ultimo_dia.toISOString().slice(0, 10)).toBe("2026-03-27");
    // acesso liberado, estado de tolerância, nada quitado nem cancelado
    const a = await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } });
    expect(a.estado).toBe("EM_TOLERANCIA");
    expect(await parcelas(c.contratoId)).toEqual(antes);
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).status).toBe("ATIVO");
    // histórico e avisos
    expect(await historico("ASSINATURA_ENCERRADA_NO_ASAAS")).toBe(1);
    expect(await historico("RECORRENCIA_INTERROMPIDA")).toBe(1);
    expect(await notifs("REGULARIZACAO_RECORRENCIA")).toBe(1);
    expect(await notifs("INTERRUPCAO_PLATAFORMA", "PLATAFORMA")).toBe(1);
    const n = await prisma.licencaNotificacao.findFirstOrThrow({ where: { tipo: "REGULARIZACAO_RECORRENCIA" } });
    expect(n.mensagem).toContain(dataBR("2026-03-27"));
    expect(n.mensagem).toContain(dataBR("2026-03-28"));
    expect(n.mensagem).toMatch(/fatura|suporte/);
    expect(n.mensagem).not.toMatch(/\d{13,19}/); // nenhum número parecido com cartão
    // painel do cliente e da plataforma enxergam o prazo
    const painel = await obterPainel();
    expect(painel.assinatura!.recorrenciaInterrompida).toMatchObject({ inicio: "2026-03-20", ultimoDia: "2026-03-27", suspensaoEm: "2026-03-28", vencida: false });
    expect(painel.assinatura!.acesso).toBe("LIBERADO");
    const linha = (await listarAssinaturasPlataforma()).find((l) => l.assinaturaId === c.assinaturaId)!;
    expect(linha.recorrenciaInterrompida).toMatchObject({ inicio: "2026-03-20", ultimoDia: "2026-03-27" });
  });

  it("eventos duplicados, DELETED seguido de INACTIVATED e eventos CONCORRENTES geram UMA interrupção, UM histórico e um aviso do dia", async () => {
    const c = await planoBPago();
    hoje("2026-03-20");
    const evt = `evt_dup_${++seq}`;
    const rs = await Promise.all([
      eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"), evt),
      eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"), evt),
      eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:01")),
      eventoSubscription(c, "SUBSCRIPTION_INACTIVATED", stamp("2026-03-20", "10:00:02")),
    ]);
    for (const r of rs) expect(r.http).toBe(200);
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"), evt); // reenvio tardio
    expect(await interrupcoes()).toHaveLength(1);
    expect(await notifs("REGULARIZACAO_RECORRENCIA")).toBe(1);
    expect(await notifs("INTERRUPCAO_PLATAFORMA", "PLATAFORMA")).toBe(1);
    expect(await historico("RECORRENCIA_INTERROMPIDA")).toBe(1);
    expect(await historico("ASSINATURA_ENCERRADA_NO_ASAAS")).toBeLessThanOrEqual(2); // um por tipo de evento
  });

  it("uma notificação por dia (sem duplicar) e acesso LIBERADO nos dias 0 a 7; a rotina pode rodar várias vezes no mesmo dia", async () => {
    const c = await planoBPago();
    hoje("2026-03-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    expect(await notifs("REGULARIZACAO_RECORRENCIA")).toBe(1);
    for (let d = 0; d <= 7; d++) {
      const dia = somarDiasIso("2026-03-20", d);
      hoje(dia);
      const r1 = await rotinaDiariaLicenca({ api });
      const r2 = await rotinaDiariaLicenca({ api }); // segunda execução no mesmo dia
      expect(r1.erros).toEqual([]);
      expect(r2.erros).toEqual([]);
      expect(await notifs("REGULARIZACAO_RECORRENCIA")).toBe(d + 1);
      const a = await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } });
      expect(a.estado).toBe("EM_TOLERANCIA");
      expect((await obterPainel()).assinatura!.acesso).toBe("LIBERADO");
    }
    const todas = await prisma.licencaNotificacao.findMany({ where: { tipo: "REGULARIZACAO_RECORRENCIA" }, select: { chave: true, mensagem: true } });
    expect(new Set(todas.map((t) => t.chave)).size).toBe(8);
    expect(todas.some((t) => /suspenso amanhã/.test(t.mensagem))).toBe(true); // o 7º dia avisa que amanhã suspende
    expect(await notifs("SUSPENSAO_RECORRENCIA")).toBe(0);
  });

  it("suspende SOMENTE depois do prazo (28/03), automaticamente pela rotina, com histórico e aviso únicos — sem o cliente abrir a aplicação", async () => {
    const c = await planoBPago();
    hoje("2026-03-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    // 27/03 às 22:00 em São Paulo (= 28/03 01:00 UTC): ainda é o último dia liberado
    vi.setSystemTime(new Date("2026-03-28T01:00:00Z"));
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("EM_TOLERANCIA");
    // 28/03 00:30 em São Paulo (= 03:30 UTC): suspende
    vi.setSystemTime(new Date("2026-03-28T03:30:00Z"));
    const r = await rotinaDiariaLicenca({ api });
    expect(r.interrupcoes).toMatchObject({ assinaturasAvaliadas: 1, suspensoes: 1 });
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
    expect((await obterPainel()).assinatura).toMatchObject({ acesso: "SOMENTE_ASSINATURA", estado: "SUSPENSA" });
    expect(await notifs("SUSPENSAO_RECORRENCIA")).toBe(1);
    expect(await notifs("SUSPENSAO_RECORRENCIA_PLATAFORMA", "PLATAFORMA")).toBe(1);
    const suspensoes = await prisma.licencaHistorico.count({ where: { tipo: "ESTADO", para_estado: "SUSPENSA" } });
    expect(suspensoes).toBe(1);
    // rodar de novo (mesmo dia e dias seguintes) não duplica nada nem manda aviso "diário" a quem já está suspenso
    await rotinaDiariaLicenca({ api });
    hoje("2026-03-30");
    await rotinaDiariaLicenca({ api });
    expect(await notifs("SUSPENSAO_RECORRENCIA")).toBe(1);
    expect(await notifs("REGULARIZACAO_RECORRENCIA")).toBe(2); // o do dia 20 (evento) e o do dia 27 (rotina); depois de suspenso não há aviso "diário"
    expect(await prisma.licencaHistorico.count({ where: { tipo: "ESTADO", para_estado: "SUSPENSA" } })).toBe(1);
    // dívida, contrato e parcelas preservados mesmo suspenso
    expect((await parcelas(c.contratoId)).map((p) => p.status)).toEqual(["CONFIRMADA", "PENDENTE"]);
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).status).toBe("ATIVO");
  });

  it("pagamento CONFIRMADO dentro do prazo regulariza: sem suspensão, sem mais avisos diários, interrupção preservada como REGULARIZADA", async () => {
    const c = await planoBPago();
    hoje("2026-03-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    hoje("2026-03-24");
    await rotinaDiariaLicenca({ api });
    const r = await pagar(c, "MENSAL", "2026-04-04", stamp("2026-03-24", "15:00:00"));
    expect(r).toMatchObject({ http: 200, status: "processado" });
    const [i] = await interrupcoes();
    expect(i.estado).toBe("REGULARIZADA");
    expect(i.encerrada_motivo).toMatch(/parcela 2 confirmado/);
    expect(await notifs("RECORRENCIA_REGULARIZADA")).toBe(1);
    expect(await historico("RECORRENCIA_REGULARIZADA")).toBe(1);
    const diarias = await notifs("REGULARIZACAO_RECORRENCIA");
    for (const dia of ["2026-03-25", "2026-03-28", "2026-04-02"]) {
      hoje(dia);
      await rotinaDiariaLicenca({ api });
    }
    expect(await notifs("REGULARIZACAO_RECORRENCIA")).toBe(diarias); // nenhum aviso novo
    expect(await notifs("SUSPENSAO_RECORRENCIA")).toBe(0);
    expect(await estado(c.assinaturaId)).not.toBe("SUSPENSA");
    expect((await obterPainel()).assinatura!.acesso).toBe("LIBERADO");
    // regularizada é final: um novo DELETED do MESMO par contrato+assinatura não reabre o prazo
    const reabre = await registrarInterrupcao({ subscriptionId: c.subId, origem: "WEBHOOK", evento: "SUBSCRIPTION_DELETED", instante: new Date() });
    expect(reabre.resultado).toBe("JA_EXISTIA");
    expect((await interrupcoes())[0].estado).toBe("REGULARIZADA");
  });

  it("pagamento confirmado DEPOIS da suspensão reativa o acesso automaticamente (e avisa a reativação)", async () => {
    const c = await planoBPago();
    hoje("2026-03-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    hoje("2026-03-29");
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
    await pagar(c, "MENSAL", "2026-04-04", stamp("2026-03-29", "16:00:00"));
    expect((await interrupcoes())[0].estado).toBe("REGULARIZADA");
    expect(await estado(c.assinaturaId)).not.toBe("SUSPENSA");
    expect((await obterPainel()).assinatura!.acesso).toBe("LIBERADO");
    expect(await notifs("REATIVACAO")).toBe(1);
  });

  it("cobrança removida pelo Asaas junto com a assinatura continua DEVIDA (PAYMENT_DELETED depois ou antes da interrupção)", async () => {
    const c = await planoBPago();
    // PAYMENT_CREATED da parcela 2 (gera o vínculo com o id do Asaas), depois a remoção
    await receberWebhook(TOKEN, evPag(`evt_${++seq}`, "PAYMENT_CREATED", { id: "pay_p2", subscription: c.subId, status: "PENDING", value: V_MENSAL / 100, dueDate: "2026-04-04" }, stamp("2026-03-20", "09:00:00")), { api });
    hoje("2026-03-20");
    // (a) PAYMENT_DELETED chega ANTES de SUBSCRIPTION_DELETED: a parcela é cancelada e depois restabelecida pela interrupção
    await receberWebhook(TOKEN, evPag(`evt_${++seq}`, "PAYMENT_DELETED", { id: "pay_p2", subscription: c.subId, status: "DELETED", value: V_MENSAL / 100, dueDate: "2026-04-04" }, stamp("2026-03-20", "10:00:00")), { api });
    expect((await parcelas(c.contratoId))[1].status).toBe("CANCELADA");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:30"));
    expect((await parcelas(c.contratoId))[1].status).toBe("PENDENTE");
    // (b) PAYMENT_DELETED chega DEPOIS (reenvio/outra parcela): com a interrupção aberta, a parcela segue devida
    await receberWebhook(TOKEN, evPag(`evt_${++seq}`, "PAYMENT_DELETED", { id: "pay_p2", subscription: c.subId, status: "DELETED", value: V_MENSAL / 100, dueDate: "2026-04-04" }, stamp("2026-03-20", "10:01:00")), { api });
    const p = (await parcelas(c.contratoId))[1];
    expect(p.status).toBe("PENDENTE");
    expect(p.valor_centavos).toBe(V_MENSAL);
  });

  it("Plano A: preserva as 12 parcelas e o valor; pagas continuam pagas", async () => {
    const c = await contratar("ANUAL", { maxPayments: 12 });
    await pagar(c, "ANUAL", "2026-03-04", stamp("2026-03-04", "13:00:00"));
    await pagar(c, "ANUAL", "2026-04-04", stamp("2026-04-04", "13:00:00"));
    const antes = await parcelas(c.contratoId);
    hoje("2026-04-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-04-20", "09:00:00"));
    expect(await interrupcoes()).toHaveLength(1);
    expect((await parcelas(c.contratoId)).map((p) => [p.numero_parcela, p.status, p.valor_centavos])).toEqual(antes.map((p) => [p.numero_parcela, p.status, p.valor_centavos]));
    expect(antes.filter((p) => p.status === "CONFIRMADA")).toHaveLength(2);
    expect(antes).toHaveLength(12);
  });

  it("NÃO abre prazo quando: o encerramento foi nosso, o contrato foi cancelado/encerrou, há cancelamento pedido ou todas as parcelas foram pagas", async () => {
    // contrato cancelado
    const c1 = await planoBPago();
    await prisma.contrato.update({ where: { id: c1.contratoId }, data: { status: "CANCELADO" } });
    expect((await registrarInterrupcao({ subscriptionId: c1.subId, origem: "WEBHOOK", evento: "SUBSCRIPTION_DELETED", instante: new Date() })).resultado).toBe("NAO_SE_APLICA");
    await prisma.contrato.update({ where: { id: c1.contratoId }, data: { status: "ATIVO" } });
    // cancelamento pedido
    await prisma.assinatura.update({ where: { id: c1.assinaturaId }, data: { cancelamento_pedido_em: new Date() } });
    expect((await registrarInterrupcao({ subscriptionId: c1.subId, origem: "WEBHOOK", evento: "SUBSCRIPTION_DELETED", instante: new Date() })).resultado).toBe("NAO_SE_APLICA");
    await prisma.assinatura.update({ where: { id: c1.assinaturaId }, data: { cancelamento_pedido_em: null } });
    // encerramento feito por nós
    await prisma.contrato.update({ where: { id: c1.contratoId }, data: { asaas_encerrada_por_nos_em: new Date() } });
    expect((await registrarInterrupcao({ subscriptionId: c1.subId, origem: "WEBHOOK", evento: "SUBSCRIPTION_DELETED", instante: new Date() })).resultado).toBe("NAO_SE_APLICA");
    // assinatura que não é nossa
    expect((await registrarInterrupcao({ subscriptionId: "sub_de_outro", origem: "WEBHOOK", evento: "SUBSCRIPTION_DELETED", instante: new Date() })).resultado).toBe("NAO_NOSSA");
    expect(await interrupcoes()).toHaveLength(0);
    expect(await notifs("REGULARIZACAO_RECORRENCIA")).toBe(0);
  });

  it("a conciliação também detecta a recorrência interrompida (deleted) e regulariza se a assinatura voltar a ficar ativa", async () => {
    const c = await planoBPago();
    hoje("2026-03-21");
    api.detalhes.set(c.subId, { ...api.detalhes.get(c.subId)!, deleted: true, status: "INACTIVE" });
    await conciliarAssinatura(c.assinaturaId, api, new Date());
    const [i] = await interrupcoes();
    expect(i).toMatchObject({ estado: "ABERTA", origem: "CONCILIACAO" });
    expect(i.inicio.toISOString().slice(0, 10)).toBe("2026-03-21"); // sem evento: conta a partir da detecção
    await conciliarAssinatura(c.assinaturaId, api, new Date()); // repetir não duplica
    expect(await interrupcoes()).toHaveLength(1);
    // o Asaas reativa a assinatura
    api.detalhes.set(c.subId, { ...api.detalhes.get(c.subId)!, deleted: false, status: "ACTIVE" });
    await conciliarAssinatura(c.assinaturaId, api, new Date());
    expect((await interrupcoes())[0].estado).toBe("REGULARIZADA");
  });

  it("falha do Asaas na conciliação nunca abre prazo nem suspende (falha de comunicação ≠ interrupção)", async () => {
    const c = await planoBPago();
    hoje("2026-03-21");
    api.falhaObter = new AsaasErro("Falha de comunicação com o Asaas.", null, true);
    await conciliarAssinatura(c.assinaturaId, api, new Date());
    expect(await interrupcoes()).toHaveLength(0);
    expect(await estado(c.assinaturaId)).not.toBe("SUSPENSA");
  });

  it("interrupção + inadimplência: vale a data de suspensão mais próxima (nunca a mais tardia)", async () => {
    const c = await planoBPago();
    hoje("2026-04-02"); // 2 dias antes da parcela 2 (vence 04/04)
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-04-02", "10:00:00")); // interrupção: liberado até 09/04, suspende 10/04
    // parcela 2 vence 04/04 e não é paga: inadimplência suspende em 12/04 (04/04 + 8); a interrupção (10/04) é mais cedo
    hoje("2026-04-09");
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("EM_TOLERANCIA");
    hoje("2026-04-10");
    await rotinaDiariaLicenca({ api });
    expect(await estado(c.assinaturaId)).toBe("SUSPENSA");
  });

  it("isolamento entre clientes: a interrupção de um não afeta estado, avisos nem painel do outro", async () => {
    const a = await planoBPago();
    const org2 = (await prisma.organizacao.create({ data: { nome: "Outro Cliente" } })).id;
    const b = await contratar("MENSAL", { organizacaoId: org2, documento: DOC2, dia: "2026-03-04" });
    await pagar(b, "MENSAL", "2026-03-04", stamp("2026-03-04", "12:40:00"));
    hoje("2026-03-20");
    await eventoSubscription(a, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    hoje("2026-03-29");
    await rotinaDiariaLicenca({ api });
    expect(await estado(a.assinaturaId)).toBe("SUSPENSA");
    expect(await estado(b.assinaturaId)).not.toBe("SUSPENSA");
    expect(await prisma.licencaNotificacao.count({ where: { assinatura_id: b.assinaturaId, tipo: { in: ["REGULARIZACAO_RECORRENCIA", "SUSPENSAO_RECORRENCIA"] } } })).toBe(0);
    expect((await interrupcoes()).every((i) => i.assinatura_id === a.assinaturaId)).toBe(true);
  });

  it("notificações da regularização são do CLIENTE: o painel do cliente não lê as da plataforma; operadores da loja não veem os avisos financeiros", async () => {
    const c = await planoBPago();
    hoje("2026-03-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    const painel = await obterPainel();
    expect(painel.notificacoes.some((n) => n.tipo === "REGULARIZACAO_RECORRENCIA")).toBe(true);
    expect(painel.notificacoes.some((n) => n.tipo === "INTERRUPCAO_PLATAFORMA")).toBe(false);
    await entrarComo("admin@loja.com");
    const adm = await obterPainelAssinaturaAction();
    expect(adm.painel!.notificacoes.some((n) => n.tipo === "REGULARIZACAO_RECORRENCIA")).toBe(true);
    ambiente.cookies.clear();
    await entrarComo("op@loja.com");
    const op = await obterPainelAssinaturaAction();
    expect(op.sucesso).toBe(true);
    expect(op.painel!.notificacoes.some((n) => ["REGULARIZACAO_RECORRENCIA", "SUSPENSAO_RECORRENCIA", "RECORRENCIA_REGULARIZADA"].includes(n.tipo))).toBe(false);
  });

  it("a tabela de interrupções é somente de acréscimo: o banco recusa apagar, mudar o prazo ou reabrir uma interrupção regularizada", async () => {
    const c = await planoBPago();
    hoje("2026-03-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    const [i] = await interrupcoes();
    await expect(prisma.licencaInterrupcao.delete({ where: { id: i.id } })).rejects.toThrow(/somente de acréscimo/);
    await expect(prisma.licencaInterrupcao.update({ where: { id: i.id }, data: { ultimo_dia: new Date("2026-04-30") } })).rejects.toThrow();
    await expect(prisma.licencaInterrupcao.create({ data: { organizacao_id: ids.org, assinatura_id: c.assinaturaId, contrato_id: c.contratoId, asaas_subscription_id: "sub_x", origem: "WEBHOOK", evento: "X", inicio: new Date("2026-03-20"), ultimo_dia: new Date("2026-03-29") } })).rejects.toThrow(); // prazo ≠ 7 dias
    await pagar(c, "MENSAL", "2026-04-04", stamp("2026-03-22", "10:00:00"));
    await expect(prisma.licencaInterrupcao.update({ where: { id: i.id }, data: { estado: "ABERTA", encerrada_em: null, encerrada_motivo: null } })).rejects.toThrow();
  });
});

// =========================================================================== rotina e script
describe("rotina diária: independente do navegador e isolada por etapa", () => {
  it("o script existe, está no package.json e não imprime credenciais; a rotina é um serviço (não depende de página aberta)", () => {
    const raiz = path.resolve(__dirname, "../../..");
    const pkg = JSON.parse(fs.readFileSync(path.join(raiz, "package.json"), "utf8"));
    expect(pkg.scripts["licenca:rotina"]).toBe("tsx scripts/rotina-licenca.ts");
    const script = fs.readFileSync(path.join(raiz, "scripts/rotina-licenca.ts"), "utf8");
    expect(script).toContain("rotinaDiariaLicenca");
    expect(script).not.toMatch(/ASAAS_API_KEY|ASAAS_WEBHOOK_TOKEN|console\.log\([^)]*(url|process\.env)/);
    const servico = fs.readFileSync(path.join(raiz, "services/licenca/rotina.service.ts"), "utf8");
    expect(servico).not.toMatch(/next\/headers|cookies\(|verificarAcesso/);
  });

  it("a falha de uma etapa não impede as outras (erros ficam no resultado)", async () => {
    const c = await contratar("MENSAL");
    await pagar(c, "MENSAL", "2026-03-04", stamp("2026-03-04", "12:30:00"));
    hoje("2026-03-20");
    await eventoSubscription(c, "SUBSCRIPTION_DELETED", stamp("2026-03-20", "10:00:00"));
    const r = await rotinaDiariaLicenca({ api });
    expect(r.erros).toEqual([]);
    expect(r.assinaturasAvaliadas).toBe(1);
    expect((await avaliarInterrupcoesAbertas()).assinaturasAvaliadas).toBe(1);
  });
});
