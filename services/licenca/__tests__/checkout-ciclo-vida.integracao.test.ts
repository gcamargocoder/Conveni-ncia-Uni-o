// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/**
 * CICLO DE VIDA DO CHECKOUT (cancelamento seguro, troca de plano, expiração, pagamento tardio e pendências de conciliação) contra um PostgreSQL REAL de teste (npm run test:integracao, TEST_DATABASE_URL terminado em _test).
 * Nenhuma chamada ao Asaas: a API é substituída por um simulador em memória e o webhook recebe corpos montados aqui.
 * O relógio é controlado (só `Date`) para percorrer o calendário de cobrança dia a dia.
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
}));

import { randomUUID } from "node:crypto";
import { prisma } from "@/services/prisma/client";
import { autenticar } from "@/services/auth/auth.service";
import { criarUsuarioDeTeste } from "../../auth/__tests__/fixtures-usuarios";
import { COOKIE_SESSAO } from "@/lib/auth/constantes";
import { COOKIE_PLATAFORMA } from "@/lib/plataforma/constantes";
import { autenticarPlataforma } from "@/services/plataforma/auth.service";
import { gerarHashSenha } from "@/lib/auth/senha";
import { AsaasErro, corpoDoCheckout, type AsaasApi, type AssinaturaAsaasDetalhe, type EntradaAssinatura, type EntradaCheckout, type PagamentoAsaasApi, type ClienteAsaasDetalhe } from "../asaas.client";
import { cancelarCheckoutDoCliente, iniciarCheckout } from "../checkout.service";
import { iniciarAnalisePendencia, registrarDecisaoPendencia } from "../pendencia.service";
import { rotinaDiariaLicenca } from "../rotina.service";
import { iniciarAnalisePendenciaAction, listarPendenciasAction, registrarDecisaoPendenciaAction } from "@/lib/plataforma/pendencias-actions";
import { contratarPlano, demonstrarCancelamento, integrarContrato, renovarContrato, solicitarCancelamento, aprovarCancelamento, LicencaErro } from "../contratacao.service";
import { receberWebhook, reprocessarEventosComErro } from "../webhook.service";
import { avaliarOrganizacao } from "../avaliacao.service";
import { montarPreviaContratacao, montarPreviaRenovacao, registrarAceite } from "../aceite.service";
import { COBRANCA_TESTE } from "./dados-cobranca-teste";
import { conciliarAssinatura } from "../conciliacao.service";
import { aplicarOverrideManual, concederCortesia, definirPlano, listarAssinaturasPlataforma, reprocessarEvento, removerOverrideManual } from "../admin.service";
import { persistirAvaliacao } from "../nucleo";
import { obterPainel } from "../painel.service";
import { fimDoContratoAnual, gerarCronograma, somarMeses } from "@/lib/licenca/cronograma";
import { prazoMinimoAte } from "@/lib/licenca/contrato";
import { sincronizarVendaAction } from "@/lib/offline-sync/sincronizar-venda-action";
import { finalizarVendaAction } from "@/lib/vendas/actions";
import { criarProdutoAction } from "@/lib/produtos/actions";
import { listarCaixasAction } from "@/lib/caixa/actions";
import { obterPainelAssinaturaAction, contratarPlanoAction, marcarNotificacoesLidasAction, solicitarCancelamentoAction } from "@/lib/licenca/actions";
import { definirPlanoAction, aplicarOverrideAction, concederCortesiaAction, listarPlataformaAction } from "@/lib/plataforma/assinaturas-actions";
import { logoutAction, verificarSessaoAction } from "@/lib/auth/sessao-actions";

const SENHA = "Cafe-com-Leite-42";
const TOKEN = "t".repeat(40);
const DOC = "52998224725"; // CPF válido de teste
const VALOR_ANUAL = 120000; // centavos (valor de TESTE; o preço real ainda não foi definido)
const VALOR_MENSAL = 15000;

// --------------------------------------------------------------------------- relógio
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
  falha: AsaasErro | null = null;
  clientes = 0;
  assinaturas = new Map<string, { entrada: EntradaAssinatura; cancelada: boolean }>();
  pagamentos: PagamentoAsaasApi[] = [];
  cancelamentos: string[] = [];
  checkouts: { id: string; entrada: EntradaCheckout; cancelado: boolean }[] = [];
  falhaCheckout: AsaasErro | null = null;
  linkForcado: string | null = null;
  detalhes = new Map<string, AssinaturaAsaasDetalhe>();
  async criarCheckout(entrada: EntradaCheckout) {
    if (this.falhaCheckout) throw this.falhaCheckout;
    if (this.falha) throw this.falha;
    const id = `chk_${this.checkouts.length + 1}`;
    this.checkouts.push({ id, entrada, cancelado: false });
    return { id, link: this.linkForcado ?? `https://sandbox.asaas.com/checkoutSession/show/${id}`, status: "ACTIVE" };
  }
  chamadasCancelamento = 0;
  webhooks: { id: string; enabled: boolean; interrupted: boolean }[] = [];
  async listarWebhooks() {
    return this.webhooks;
  }
  /** Como o Asaas responde ao cancelamento (padrão: 200 CANCELED). Um AsaasErro é lançado; um objeto é a resposta 200. */
  respostaCancelamento: AsaasErro | { status: string | null } | null = null;
  async cancelarCheckout(id: string) {
    if (this.falha) throw this.falha;
    const c = this.checkouts.find((x) => x.id === id);
    if (!c) throw new AsaasErro("não encontrado", 404, false);
    this.chamadasCancelamento++;
    if (this.respostaCancelamento instanceof AsaasErro) throw this.respostaCancelamento;
    if (this.respostaCancelamento) {
      if (this.respostaCancelamento.status === "CANCELED") c.cancelado = true;
      return this.respostaCancelamento;
    }
    c.cancelado = true;
    return { status: "CANCELED" };
  }
  /** Quando true o PUT é aceito (200) mas NÃO altera o que o Asaas guarda (simula limite que não "pega"). */
  ignorarPut = false;
  puts: { id: string; maxPayments: number }[] = [];
  async atualizarAssinatura(id: string, dados: { maxPayments: number }) {
    if (this.falha) throw this.falha;
    this.puts.push({ id, maxPayments: dados.maxPayments });
    const d = this.detalhes.get(id);
    if (!d) throw new AsaasErro("assinatura não encontrada", 404, false);
    const novo = { ...d, maxPayments: this.ignorarPut ? d.maxPayments : dados.maxPayments };
    this.detalhes.set(id, novo);
    return novo;
  }
  async obterAssinatura(id: string) {
    if (this.falha) throw this.falha;
    const d = this.detalhes.get(id);
    if (!d) throw new AsaasErro("assinatura não encontrada", 404, false);
    return d;
  }
  async criarCliente() {
    if (this.falha) throw this.falha;
    return { id: `cus_${++this.clientes}` };
  }
  async criarAssinatura(entrada: EntradaAssinatura) {
    if (this.falha) throw this.falha;
    const id = `sub_${this.assinaturas.size + 1}`;
    this.assinaturas.set(id, { entrada, cancelada: false });
    return { id, status: "ACTIVE" };
  }
  async listarCobrancasDaAssinatura(id: string) {
    if (this.falha) throw this.falha;
    return this.pagamentos.filter((p) => p.subscription === id);
  }
  async obterCobranca(id: string) {
    if (this.falha) throw this.falha;
    return this.pagamentos.find((p) => p.id === id)!;
  }
  async cancelarAssinatura(id: string) {
    if (this.falha) throw this.falha;
    this.cancelamentos.push(id);
    const a = this.assinaturas.get(id);
    if (a) a.cancelada = true;
  }
}
const transitorio = () => new AsaasErro("Falha de comunicação com o Asaas.", null, true);

// --------------------------------------------------------------------------- fixtures
const ids = { org: "", usuarioAdmin: "", operador: "" };

/** Quem trata cancelamentos é o administrador da PLATAFORMA (tabela própria); o banco exige essa identidade nas multas. */
async function adminDaPlataforma(): Promise<string> {
  const e = await prisma.administradorPlataforma.findFirst({ select: { id: true } });
  if (e) return e.id;
  return (await prisma.administradorPlataforma.create({ data: { nome: "Dono SYSGC", email: "dono@sysgc.com", senha_hash: "x".repeat(20), senha_alterada_em: new Date() } })).id;
}


async function limpar() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "auditoria_plataforma", "sessoes_plataforma", "administradores_plataforma", "licenca_notificacoes", "licenca_historico", "eventos_asaas", "cobrancas", "contratos", "assinaturas", "organizacoes", "planos", "auditoria_caixa", "movimentos_caixa", "caixa_conflitos", "caixas", "vendas_revisao", "recebimentos", "contas_receber", "movimentacoes_estoque", "itens_venda", "vendas", "produtos", "categorias", "funcionarios", "clientes", "sessoes", "tokens_recuperacao", "limites_tentativa", "usuarios", "tentativas_pin" RESTART IDENTITY CASCADE'
  );
  await prisma.plano.createMany({
    data: [
      { codigo: "ANUAL", nome: "Plano anual (contrato de 12 meses)", meses_contrato: 12, valor_centavos: VALOR_ANUAL },
      { codigo: "MENSAL", nome: "Plano mensal (recorrência contínua)", valor_centavos: VALOR_MENSAL },
    ],
  });
}

async function entrarComo(email: string) {
  const r = await autenticar({ email, senha: SENHA, ip: "10.0.0.1" });
  if (!r.ok) throw new Error("login de teste falhou");
  ambiente.cookies.set(COOKIE_SESSAO, r.token);
}

/** Login do administrador da PLATAFORMA (identidade e cookie próprios; não usa nenhuma sessão de conveniência). */
async function entrarComoPlataforma(email = "dono@sysgc.com") {
  const r = await autenticarPlataforma({ email, senha: SENHA, ip: "10.0.0.2" });
  if (!r.ok) throw new Error("login de teste da plataforma falhou");
  ambiente.cookies.set(COOKIE_PLATAFORMA, r.token);
}

/**
 * Aceite do contrato registrado no SERVIDOR antes de qualquer contratação, como no fluxo real (texto montado pelo servidor,
 * hash do que a tela exibiu e caixa marcada). Devolve o id do aceite.
 */
async function aceitar(plano: "ANUAL" | "MENSAL", o: { nome?: string; documento?: string; email?: string | null; organizacaoId?: string; agora?: Date } = {}): Promise<string> {
  const u = await prisma.usuario.findUnique({ where: { id: ids.usuarioAdmin }, select: { id: true, nome: true, email: true } }).then((x) => x ?? { id: ids.usuarioAdmin, nome: "Admin Loja", email: "admin@loja.com" }); // alguns testes limpam o banco no meio
  const dados = { planoCodigo: plano, nome: o.nome ?? "Conveniência União", documento: o.documento ?? DOC, email: o.email === undefined ? "loja@exemplo.com" : o.email, ...COBRANCA_TESTE, agora: o.agora };
  const previa = await montarPreviaContratacao(dados);
  const r = await registrarAceite({ organizacaoId: o.organizacaoId ?? ids.org, finalidade: "CONTRATACAO", ...dados, usuario: u, ip: "10.0.0.1", userAgent: "teste", versaoExibida: previa.versao, hashExibido: previa.sha256, checkboxMarcado: true });
  return r.aceiteId;
}

/** Aceite do contrato da RENOVAÇÃO (novo contrato de 12 meses do Plano A). */
async function aceitarRenovacao(assinaturaId: string): Promise<string> {
  const u = await prisma.usuario.findUnique({ where: { id: ids.usuarioAdmin }, select: { id: true, nome: true, email: true } }).then((x) => x ?? { id: ids.usuarioAdmin, nome: "Admin Loja", email: "admin@loja.com" }); // alguns testes limpam o banco no meio
  const a = await prisma.assinatura.findUniqueOrThrow({ where: { id: assinaturaId } });
  const org = await prisma.organizacao.findUniqueOrThrow({ where: { id: a.organizacao_id } });
  const previa = await montarPreviaRenovacao({ assinaturaId });
  const r = await registrarAceite({ organizacaoId: org.id, finalidade: "RENOVACAO", assinaturaId, planoCodigo: "ANUAL", nome: org.nome, documento: org.documento ?? "", email: org.email_cobranca, usuario: u, ip: null, userAgent: "teste", versaoExibida: previa.versao, hashExibido: previa.sha256, checkboxMarcado: true });
  return r.aceiteId;
}

let api: FakeAsaas;

/** Contrata NO DIA informado (o relógio vai para esse dia): a data da contratação é a âncora e a 1ª parcela vence nela. */
async function contratar(plano: "ANUAL" | "MENSAL" = "ANUAL", diaDaContratacao?: string) {
  if (diaDaContratacao) hoje(diaDaContratacao);
  const aceiteId = await aceitar(plano);
  const r = await contratarPlano({ organizacaoId: ids.org, planoCodigo: plano, nome: "Conveniência União", documento: DOC, email: "loja@exemplo.com", usuarioId: ids.usuarioAdmin, ip: "10.0.0.1", api, aceiteId });
  const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: r.contratoId } });
  return { ...r, subId: contrato.asaas_subscription_id!, contrato };
}

const evento = (id: string, event: string, p: { id: string; subscription: string; status: string; value: number; dueDate: string }, dateCreated = "2026-03-10 10:00:00") =>
  JSON.stringify({ id, event, dateCreated, payment: { object: "payment", invoiceUrl: `https://sandbox.asaas.com/i/${p.id}`, billingType: "PIX", ...p } });

let seq = 0;
async function pagar(subId: string, parcela: number, vencimento: string, valorReais = VALOR_ANUAL / 100, opts: { evento?: string; status?: string; quando?: string; eventoId?: string } = {}) {
  return receberWebhook(TOKEN, evento(opts.eventoId ?? `evt_${++seq}`, opts.evento ?? "PAYMENT_RECEIVED", { id: `pay_${subId}_${parcela}`, subscription: subId, status: opts.status ?? "RECEIVED", value: valorReais, dueDate: vencimento }, opts.quando));
}

const estadoDaAssinatura = async (id: string) => (await prisma.assinatura.findUniqueOrThrow({ where: { id } })).estado;
/** Notificações DO CLIENTE (as da administração da plataforma têm destino próprio). */
const notifs = async (assinaturaId: string) => (await prisma.licencaNotificacao.findMany({ where: { assinatura_id: assinaturaId, destino: "CLIENTE" }, orderBy: { created_at: "asc" } })).map((n) => n.tipo);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  hoje("2026-03-01");
  process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
  process.env.LICENCIAMENTO_ATIVO = "true";
  delete process.env.ASAAS_API_KEY; // sem chave: conciliação não se aplica (política normal)
  process.env.PLATAFORMA_ADMIN_EMAILS = "dono@sysgc.com";
  api = new FakeAsaas();
  ambiente.cookies.clear();
  ambiente.cabecalhos.clear();
  await limpar();
  const admin = await criarUsuarioDeTeste({ nome: "Admin Loja", email: "admin@loja.com", senha: SENHA, papel: "admin" });
  // O administrador da PLATAFORMA é uma identidade independente (tabela própria), nunca um usuário de conveniência.
  const dono = await prisma.administradorPlataforma.create({ data: { nome: "Dono SYSGC", email: "dono@sysgc.com", senha_hash: await gerarHashSenha(SENHA), senha_alterada_em: new Date() } });
  const op = await criarUsuarioDeTeste({ nome: "Operador", email: "op@loja.com", senha: SENHA, papel: "operador" });
  ids.usuarioAdmin = admin.id;
  ids.operador = op.id;
  void dono;
  ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await limpar();
  await prisma.$disconnect();
});


// =========================================================================== ciclo de vida do Checkout, pagamento tardio e pendências
// O Asaas é SIMULADO (FakeAsaas): estes testes provam o comportamento da APLICAÇÃO diante de cada resposta; não provam o comportamento do Asaas
// (o do cancelamento foi medido à parte no Sandbox: evidencias/checkout-cancelamento-sandbox-2026-12-01/).
describe("ciclo de vida do Checkout: cancelamento seguro, troca de plano, expiração, pagamento tardio e pendências de conciliação", () => {
  const APP = "https://app.teste.local";
  const dadosCliente = { nome: "Conveniência União", documento: DOC, email: "loja@exemplo.com" };
  const iniciar = async (plano: "ANUAL" | "MENSAL" = "MENSAL", extra: Partial<Parameters<typeof iniciarCheckout>[0]> = {}) => {
    const aceiteId = extra.aceiteId ?? (await aceitar(plano, { ...dadosCliente, agora: extra.agora }));
    return iniciarCheckout({ organizacaoId: ids.org, planoCodigo: plano, usuarioId: ids.usuarioAdmin, ip: "10.0.0.1", api, appUrl: APP, ...extra, aceiteId });
  };
  const intencao = (id?: string) => prisma.licencaCheckout.findFirstOrThrow({ where: id ? { id } : { organizacao_id: ids.org }, orderBy: { created_at: "desc" } });
  const intencoes = () => prisma.licencaCheckout.findMany({ where: { organizacao_id: ids.org }, orderBy: { created_at: "asc" } });
  const emAndamento = () => prisma.licencaCheckout.count({ where: { organizacao_id: ids.org, status: { in: ["CRIANDO", "ABERTO", "INCERTO", "PAGO"] } } });
  const dados = { seq: 0 };
  function assinaturaCriada(i: { asaas_checkout_id: string | null; valor_centavos: number }, valorCentavos = i.valor_centavos) {
    const id = `sub_cv${++dados.seq}`;
    api.detalhes.set(id, { id, customer: "cus_ck", value: valorCentavos / 100, cycle: "MONTHLY", checkoutSession: i.asaas_checkout_id });
    return id;
  }
  const evCheckout = (eid: string, event: string, checkoutId: string, ref?: string, dateCreated = "2026-03-04 10:00:00") =>
    JSON.stringify({ id: eid, event, dateCreated, checkout: { id: checkoutId, link: `https://sandbox.asaas.com/checkoutSession/show/${checkoutId}`, ...(ref ? { externalReference: ref } : {}) } });
  const evSub = (eid: string, subId: string, valorCentavos: number, extra: Record<string, unknown> = {}, dateCreated = "2026-03-04 10:00:00") =>
    JSON.stringify({ id: eid, event: "SUBSCRIPTION_CREATED", dateCreated, subscription: { id: subId, customer: "cus_ck", value: valorCentavos / 100, cycle: "MONTHLY", ...extra } });
  const evPag = (eid: string, event: string, sub: string, status: string, valorCentavos: number, dueDate = "2026-03-04", dateCreated = "2026-03-04 10:10:00") =>
    evento(eid, event, { id: `pay_${sub}_1`, subscription: sub, status, value: valorCentavos / 100, dueDate }, dateCreated);
  const enviar = (corpo: string) => receberWebhook(TOKEN, corpo, { api });
  const pendencias = () => prisma.pendenciaConciliacao.findMany({ orderBy: { created_at: "asc" } });
  const histAcao = (acao: string) => prisma.licencaHistorico.count({ where: { acao } });
  /** Confere que nada duplicou: no máximo 1 contrato, 1 parcela 1 por contrato, 1 vínculo vivo e nenhuma notificação repetida. */
  async function semDuplicidade() {
    const contratos = await prisma.contrato.findMany();
    for (const c of contratos) {
      expect(await prisma.cobranca.count({ where: { contrato_id: c.id, numero_parcela: 1 } })).toBe(1);
      expect(await prisma.contratoAssinaturaAsaas.count({ where: { contrato_id: c.id, estado: "VIVA" } })).toBeLessThanOrEqual(1);
    }
    const nots = await prisma.licencaNotificacao.findMany({ select: { assinatura_id: true, chave: true } });
    expect(new Set(nots.map((n) => `${n.assinatura_id}|${n.chave}`)).size).toBe(nots.length);
    return contratos.length;
  }
  const apos = (min: number, base = "2026-03-04T15:00:00Z") => vi.setSystemTime(new Date(base).getTime() + min * 60_000);

  beforeEach(() => {
    process.env.APP_URL = APP;
  });

  describe("cancelamento seguro e troca de plano (B1, B2)", () => {
    it("mesmo plano com Checkout válido: reaproveita o link; nenhum cancelamento é chamado", async () => {
      hoje("2026-03-04");
      const a = await iniciar("MENSAL");
      const b = await iniciar("MENSAL");
      expect(b).toMatchObject({ link: a.link, reaproveitado: true });
      expect(api.chamadasCancelamento).toBe(0);
      expect(await emAndamento()).toBe(1);
    });

    it("troca de plano com cancelamento CONFIRMADO (200 CANCELED): a antiga vira CANCELADO e só então a nova nasce; nunca duas em andamento", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const antiga = await intencao();
      const r = await iniciar("ANUAL");
      expect(r.reaproveitado).toBe(false);
      expect((await intencao(antiga.id)).status).toBe("CANCELADO");
      expect(api.chamadasCancelamento).toBe(1);
      expect(await emAndamento()).toBe(1);
      expect((await intencao()).plano_codigo).toBe("ANUAL");
      expect(await histAcao("CHECKOUT_CANCELADO")).toBe(1);
    });

    it("cancelamento com HTTP 404: NÃO é cancelamento; a troca fica indisponível, a antiga continua ABERTO, nada novo é criado", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      api.respostaCancelamento = new AsaasErro("Asaas recusou a operação: HTTP 404", 404, false);
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_CANCELAMENTO_NAO_CONFIRMADO" });
      expect((await intencao()).status).toBe("ABERTO");
      expect(api.checkouts).toHaveLength(1);
      expect(await prisma.licencaCheckout.count({ where: { organizacao_id: ids.org } })).toBe(1);
      expect(await histAcao("CHECKOUT_CANCELAMENTO_NAO_CONFIRMADO")).toBeGreaterThanOrEqual(1);
    });

    it("cancelamento com 200 mas status ACTIVE: o Checkout continua ativo, então NÃO é cancelado nem trocado", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      api.respostaCancelamento = { status: "ACTIVE" };
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_CANCELAMENTO_NAO_CONFIRMADO" });
      expect((await intencao()).status).toBe("ABERTO");
      expect(api.checkouts).toHaveLength(1);
      await expect(cancelarCheckoutDoCliente({ organizacaoId: ids.org, api })).rejects.toMatchObject({ codigo: "CHECKOUT_CANCELAMENTO_NAO_CONFIRMADO" });
      expect((await intencao()).status).toBe("ABERTO");
    });

    it("cancelamento com 200 CANCELED pelo cliente: CANCELADO e nada contratado", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      await cancelarCheckoutDoCliente({ organizacaoId: ids.org, api });
      expect((await intencao()).status).toBe("CANCELADO");
      expect(await prisma.contrato.count()).toBe(0);
    });

    it("cancelamento de Checkout JÁ PAGO (200 PAID): não é cancelamento; a intenção vira PAGO, nada é criado ou liberado e o cliente é avisado", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      api.respostaCancelamento = { status: "PAID" };
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_PAGO_AGUARDANDO" });
      expect((await intencao()).status).toBe("PAGO");
      expect(api.checkouts).toHaveLength(1);
      expect(await prisma.contrato.count()).toBe(0);
      expect(await prisma.assinatura.count()).toBe(0);
    });

    it("cancelamento de Checkout NÃO ATIVO (400 invalid_action: já cancelado, expirado ou pago — o Asaas não diz qual): a sessão não aceita mais pagamento, a intenção vira ABANDONADO e a troca segue", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const antiga = await intencao();
      api.respostaCancelamento = new AsaasErro("Asaas recusou a operação: O Checkout não está ativo para ser cancelado.", 400, false, "invalid_action");
      const r = await iniciar("ANUAL");
      expect(r.reaproveitado).toBe(false);
      expect((await intencao(antiga.id)).status).toBe("ABANDONADO");
      expect(await emAndamento()).toBe(1);
      expect(await histAcao("CHECKOUT_NAO_ATIVO")).toBe(1);
    });

    it("cancelamento REPETIDO: a segunda tentativa não encontra Checkout aberto (SEM_CHECKOUT) e não chama o Asaas de novo", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      await cancelarCheckoutDoCliente({ organizacaoId: ids.org, api });
      await expect(cancelarCheckoutDoCliente({ organizacaoId: ids.org, api })).rejects.toMatchObject({ codigo: "SEM_CHECKOUT" });
      expect(api.chamadasCancelamento).toBe(1);
    });

    it("cancelamento com 200 EXPIRED: a intenção vira EXPIRADO (não CANCELADO)", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      api.respostaCancelamento = { status: "EXPIRED" };
      await iniciar("ANUAL");
      expect((await intencoes())[0].status).toBe("EXPIRADO");
    });

    it("timeout ou falha de rede no cancelamento: INCERTO, troca bloqueada, nenhum Checkout novo", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      api.respostaCancelamento = transitorio();
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_INCERTO" });
      expect((await intencao()).status).toBe("INCERTO");
      api.respostaCancelamento = null;
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_INCERTO" });
      expect(api.checkouts).toHaveLength(1);
      expect(await emAndamento()).toBe(1);
    });

    it("resposta do cancelamento sem status reconhecido: INCERTO e troca bloqueada", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      api.respostaCancelamento = { status: null };
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_INCERTO" });
      expect((await intencao()).status).toBe("INCERTO");
    });
  });

  describe("expiração sem depender do webhook (B3)", () => {
    it("depois do prazo (e da folga) a intenção vira EXPIRADO sozinha, o painel não oferece link e a nova contratação é liberada SEM chamar o cancelamento", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const antiga = await intencao();
      apos(61 + 2); // 60 min de validade + folga de 1 min
      await entrarComo("admin@loja.com");
      const painel = await obterPainel();
      expect(painel.checkout).toBeNull();
      expect(painel.checkoutExpirado).toMatchObject({ planoCodigo: "MENSAL" });
      expect((await intencao(antiga.id)).status).toBe("EXPIRADO");
      expect(await histAcao("CHECKOUT_EXPIRADO_LOCAL")).toBe(1);
      const r = await iniciar("MENSAL");
      expect(r.reaproveitado).toBe(false);
      expect(api.chamadasCancelamento).toBe(0);
      expect(await emAndamento()).toBe(1);
    });

    it("nos segundos entre o prazo e a folga: o painel já esconde o link vencido e o servidor recusa trocar sem chamar o Asaas", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      vi.setSystemTime(new Date("2026-03-04T15:00:00Z").getTime() + 60 * 60_000 + 30_000); // 30 s depois do prazo de 60 min
      await entrarComo("admin@loja.com");
      const painel = await obterPainel();
      expect(painel.checkout).toMatchObject({ status: "ABERTO", link: null, expirado: true });
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_EXPIRANDO" });
      expect(api.chamadasCancelamento).toBe(0);
    });

    it("CHECKOUT_EXPIRED chegando depois da expiração local é inofensivo (idempotente)", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      apos(70);
      await entrarComo("admin@loja.com");
      await obterPainel();
      expect((await intencao(i.id)).status).toBe("EXPIRADO");
      expect((await enviar(evCheckout("evt_e1", "CHECKOUT_EXPIRED", i.asaas_checkout_id!))).http).toBe(200);
      expect((await intencao(i.id)).status).toBe("EXPIRADO");
    });
  });

  describe("CHECKOUT_PAID e pagamento de Checkout antigo (C1, C2)", () => {
    it("CHECKOUT_PAID de intenção ANTIGA (cancelada) com outra ABERTA: não fere o índice, não perde o evento, não toca na nova; abre pendência (uma só, mesmo repetido)", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const antiga = await intencao();
      await iniciar("ANUAL"); // troca: a antiga vira CANCELADO
      const nova = await intencao();
      expect(nova.id).not.toBe(antiga.id);
      const corpo = evCheckout("evt_old_paid", "CHECKOUT_PAID", antiga.asaas_checkout_id!, antiga.id);
      expect(await enviar(corpo)).toMatchObject({ http: 200, status: "processado" });
      expect((await intencao(antiga.id)).status).toBe("CANCELADO"); // histórico original preservado
      expect((await intencao(nova.id)).status).toBe("ABERTO");
      expect(await emAndamento()).toBe(1);
      const p = await pendencias();
      expect(p).toHaveLength(1);
      expect(p[0]).toMatchObject({ tipo: "CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA", situacao: "ABERTA", intencao_id: antiga.id, organizacao_id: ids.org });
      expect(await histAcao("CHECKOUT_PAGO_TARDIO")).toBe(1);
      expect(await prisma.eventoAsaas.count({ where: { status: "ERRO" } })).toBe(0);
      // idempotência: o mesmo evento e um evento "novo" para a mesma intenção não duplicam nada
      expect(await enviar(corpo)).toMatchObject({ status: "duplicado" });
      await enviar(evCheckout("evt_old_paid_2", "CHECKOUT_PAID", antiga.asaas_checkout_id!, antiga.id));
      expect(await pendencias()).toHaveLength(1);
      expect(await histAcao("CHECKOUT_PAGO_TARDIO")).toBe(1);
      await semContratoNemAcesso();
    });

    it("com pendência de pagamento antigo aberta, uma nova contratação espera (evita cobrança em duplicidade) e a mensagem não acusa inadimplência", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const antiga = await intencao();
      await iniciar("ANUAL");
      await enviar(evCheckout("evt_old_paid", "CHECKOUT_PAID", antiga.asaas_checkout_id!, antiga.id));
      await cancelarCheckoutDoCliente({ organizacaoId: ids.org, api }); // o cliente desiste da nova
      await expect(iniciar("MENSAL")).rejects.toMatchObject({ codigo: "PAGAMENTO_EM_ANALISE" });
      await entrarComo("admin@loja.com");
      const painel = await obterPainel();
      expect(painel.pendenciaEmAnalise).toBe(true);
      expect(painel.assinatura).toBeNull();
    });

    it("pagamento tardio de intenção CANCELADA, sem outra em andamento: o contrato nasce da intenção original (aceite preservado) e o acesso só muda com cobrança CONFIRMADA", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const antiga = await intencao();
      await cancelarCheckoutDoCliente({ organizacaoId: ids.org, api });
      expect((await intencao(antiga.id)).status).toBe("CANCELADO");
      const sub = assinaturaCriada(antiga);
      expect(await enviar(evSub("evt_late_s", sub, antiga.valor_centavos, { externalReference: antiga.id }))).toMatchObject({ status: "processado" });
      const contrato = await prisma.contrato.findFirstOrThrow();
      expect(contrato.asaas_subscription_id).toBe(sub);
      expect((await intencao(antiga.id)).status).toBe("CONCLUIDO");
      const aceite = await prisma.contratoAceite.findFirstOrThrow({ where: { checkout_id: antiga.id } });
      expect(aceite.contrato_id).toBe(contrato.id);
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).not.toBe("CONFIRMADA");
      await enviar(evPag("evt_late_p", "PAYMENT_CONFIRMED", sub, "CONFIRMED", antiga.valor_centavos));
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).toBe("CONFIRMADA");
      expect(await semDuplicidade()).toBe(1);
      expect(await pendencias()).toHaveLength(0);
    });

    it("assinatura de Checkout antigo FORA da janela de 3 dias: não vira contrato sozinha, mas NÃO é descartada: pendência com identificadores", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      // o Prisma carimba created_at com o relógio REAL (o relógio simulado só vale para Date): fixa o carimbo no "agora" simulado
      await prisma.licencaCheckout.updateMany({ where: { organizacao_id: ids.org }, data: { created_at: new Date("2026-03-04T15:00:00Z") } });
      const antiga = await intencao();
      await cancelarCheckoutDoCliente({ organizacaoId: ids.org, api });
      const sub = assinaturaCriada(antiga);
      const tarde = "2026-03-10 10:00:00"; // 6 dias depois
      vi.setSystemTime(new Date("2026-03-10T15:00:00Z"));
      expect(await enviar(evSub("evt_far_s", sub, antiga.valor_centavos, { externalReference: antiga.id }, tarde))).toMatchObject({ http: 200, status: "processado" });
      await semContratoNemAcesso();
      const p = await pendencias();
      expect(p).toHaveLength(1);
      expect(p[0]).toMatchObject({ tipo: "ASSINATURA_FORA_DA_JANELA", asaas_subscription_id: sub, asaas_checkout_id: antiga.asaas_checkout_id, intencao_id: antiga.id, asaas_event_id: "evt_far_s" });
      // a cobrança dessa assinatura é associada à pendência (valor só quando confirmada), sem tocar em parcela nenhuma
      await enviar(evPag("evt_far_p", "PAYMENT_CONFIRMED", sub, "CONFIRMED", antiga.valor_centavos, "2026-03-10", tarde));
      const depois = await prisma.pendenciaConciliacao.findFirstOrThrow();
      expect(depois).toMatchObject({ asaas_payment_id: `pay_${sub}_1`, valor_centavos: antiga.valor_centavos });
      await semContratoNemAcesso();
      expect(await prisma.pendenciaConciliacaoHistorico.count({ where: { acao: "COBRANCA_ASSOCIADA" } })).toBe(1);
      // evento repetido não duplica
      await enviar(evPag("evt_far_p2", "PAYMENT_CONFIRMED", sub, "CONFIRMED", antiga.valor_centavos, "2026-03-10", tarde));
      expect(await prisma.pendenciaConciliacaoHistorico.count({ where: { acao: "COBRANCA_ASSOCIADA" } })).toBe(1);
      expect(await pendencias()).toHaveLength(1);
    });
  });

  describe("sessão antiga paga com outra sessão aberta", () => {
    it("o contrato nasce da sessão paga (A) e a sessão aberta (B) é encerrada no Asaas: nunca duas sessões pagáveis nem dois contratos", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const a = await intencao();
      api.respostaCancelamento = new AsaasErro("Asaas recusou a operação: HTTP 404", 404, false); // a troca não pôde ser confirmada...
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_CANCELAMENTO_NAO_CONFIRMADO" });
      expect((await intencao(a.id)).status).toBe("ABERTO");
      // ...o cliente pagou A mesmo assim: o contrato nasce de A
      api.respostaCancelamento = null;
      const sub = assinaturaCriada(a);
      await enviar(evSub("evt_a_s", sub, a.valor_centavos, { externalReference: a.id }));
      expect(await semDuplicidade()).toBe(1);
      expect((await intencao(a.id)).status).toBe("CONCLUIDO");
      expect(await emAndamento()).toBe(0);
    });

    it("quando a troca já tinha sido feita (B aberta) e a antiga (A, cancelada) é paga: o contrato nasce de A, B é cancelada no Asaas e nada duplica", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const a = await intencao();
      await iniciar("ANUAL"); // A cancelada, B aberta
      const b = await intencao();
      const sub = assinaturaCriada(a);
      await enviar(evSub("evt_a_s", sub, a.valor_centavos, { externalReference: a.id }));
      expect((await prisma.contrato.findFirstOrThrow()).asaas_subscription_id).toBe(sub);
      expect((await intencao(b.id)).status).toBe("CANCELADO");
      expect(api.checkouts.filter((c) => !c.cancelado)).toHaveLength(0);
      expect(await semDuplicidade()).toBe(1);
    });
  });

  describe("conflito com contrato vigente (C3)", () => {
    async function contratoVigenteEPagamentoAntigo() {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const a = await intencao();
      await iniciar("ANUAL"); // A é cancelada
      const b = await intencao();
      const subB = assinaturaCriada(b);
      await enviar(evSub("evt_b_s", subB, b.valor_centavos, { externalReference: b.id }));
      await enviar(evPag("evt_b_p", "PAYMENT_CONFIRMED", subB, "CONFIRMED", b.valor_centavos));
      return { a, b, subB };
    }

    it("pagamento da sessão antiga com contrato vigente: nenhum contrato novo, nenhum acesso novo, o pagamento NÃO é descartado (pendência com cobrança associada), nada duplica", async () => {
      const { a, b, subB } = await contratoVigenteEPagamentoAntigo();
      const parcelasAntes = await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" }, select: { id: true, status: true, updated_at: true } });
      const acessoAntes = (await avaliarOrganizacao(ids.org, { conciliar: false })).resultado!;
      const subA = assinaturaCriada(a);
      expect(await enviar(evSub("evt_a_s", subA, a.valor_centavos, { externalReference: a.id }))).toMatchObject({ http: 200, status: "processado" });
      await enviar(evPag("evt_a_p", "PAYMENT_CREATED", subA, "PENDING", a.valor_centavos));
      await enviar(evPag("evt_a_p2", "PAYMENT_CONFIRMED", subA, "CONFIRMED", a.valor_centavos));
      expect(await semDuplicidade()).toBe(1);
      expect((await prisma.contrato.findFirstOrThrow()).asaas_subscription_id).toBe(subB);
      const p = await pendencias();
      expect(p).toHaveLength(1);
      expect(p[0]).toMatchObject({ tipo: "ASSINATURA_COM_CONTRATO_VIGENTE", situacao: "ABERTA", asaas_subscription_id: subA, asaas_payment_id: `pay_${subA}_1`, valor_centavos: a.valor_centavos, intencao_id: a.id });
      expect((await intencao(a.id)).status).toBe("CANCELADO"); // o histórico original da intenção antiga é preservado
      expect((await intencao(b.id)).status).toBe("CONCLUIDO");
      const parcelasDepois = await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" }, select: { id: true, status: true, updated_at: true } });
      expect(parcelasDepois).toEqual(parcelasAntes); // nenhuma parcela do contrato vigente foi tocada
      const acessoDepois = (await avaliarOrganizacao(ids.org, { conciliar: false })).resultado!;
      expect(acessoDepois.acesso).toBe(acessoAntes.acesso);
      // idempotência
      await enviar(evSub("evt_a_s_outra", subA, a.valor_centavos, { externalReference: a.id }));
      await enviar(evPag("evt_a_p3", "PAYMENT_CONFIRMED", subA, "CONFIRMED", a.valor_centavos));
      expect(await pendencias()).toHaveLength(1);
      expect(await histAcao("ASSINATURA_COM_CONTRATO_VIGENTE")).toBe(1);
      expect(await semDuplicidade()).toBe(1);
    });

    it("fora de ordem: a cobrança da sessão antiga chega ANTES da assinatura e o resultado é o mesmo", async () => {
      const { a } = await contratoVigenteEPagamentoAntigo();
      const subA = assinaturaCriada(a);
      await enviar(evPag("evt_a_p", "PAYMENT_CONFIRMED", subA, "CONFIRMED", a.valor_centavos));
      await enviar(evSub("evt_a_s", subA, a.valor_centavos, { externalReference: a.id }));
      await enviar(evPag("evt_a_p0", "PAYMENT_CREATED", subA, "CONFIRMED", a.valor_centavos));
      const p = await pendencias();
      expect(p).toHaveLength(1);
      expect(p[0]).toMatchObject({ tipo: "ASSINATURA_COM_CONTRATO_VIGENTE", asaas_payment_id: `pay_${subA}_1`, valor_centavos: a.valor_centavos });
      expect(await semDuplicidade()).toBe(1);
      expect(await prisma.eventoAsaas.count({ where: { status: "ERRO" } })).toBe(0);
    });
  });

  describe("assinaturas sem vínculo confiável e eventos repetidos", () => {
    it("assinatura SEM checkoutSession e SEM referência: nada é associado (ERRO pendente); com checkoutSession de OUTRO Checkout: não é nossa, sem pendência", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      api.detalhes.set("sub_sem_vinculo", { id: "sub_sem_vinculo", customer: "cus_ck", value: i.valor_centavos / 100, cycle: "MONTHLY", checkoutSession: null });
      expect(await enviar(evSub("evt_sv", "sub_sem_vinculo", i.valor_centavos))).toMatchObject({ http: 200, status: "erro_registrado" });
      api.detalhes.set("sub_alheia", { id: "sub_alheia", customer: "cus_x", value: i.valor_centavos / 100, cycle: "MONTHLY", checkoutSession: "outro-checkout" });
      expect(await enviar(evSub("evt_al", "sub_alheia", i.valor_centavos))).toMatchObject({ http: 200, status: "ignorado" });
      await semContratoNemAcesso();
      expect(await pendencias()).toHaveLength(0);
      expect((await intencao(i.id)).status).toBe("ABERTO");
    });

    it("SUBSCRIPTION_CREATED e PAYMENT_CREATED/CONFIRMED repetidos ou fora de ordem: um contrato, uma parcela 1, um vínculo, sem notificação duplicada", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i);
      const c = evPag("evt_c", "PAYMENT_CONFIRMED", sub, "CONFIRMED", i.valor_centavos);
      const cr = evPag("evt_cr", "PAYMENT_CREATED", sub, "CONFIRMED", i.valor_centavos);
      const s = evSub("evt_s", sub, i.valor_centavos, { externalReference: i.id });
      await enviar(c); // confirmação ANTES de tudo
      await enviar(s);
      await enviar(cr);
      for (const corpo of [c, cr, s]) expect(await enviar(corpo)).toMatchObject({ status: "duplicado" });
      await enviar(evSub("evt_s2", sub, i.valor_centavos, { externalReference: i.id }));
      await enviar(evPag("evt_c2", "PAYMENT_CONFIRMED", sub, "CONFIRMED", i.valor_centavos));
      await enviar(evCheckout("evt_ck_paid", "CHECKOUT_PAID", i.asaas_checkout_id!, i.id));
      await enviar(evCheckout("evt_ck_paid2", "CHECKOUT_PAID", i.asaas_checkout_id!, i.id));
      await enviar(evCheckout("evt_ck_created", "CHECKOUT_CREATED", i.asaas_checkout_id!, i.id));
      expect(await semDuplicidade()).toBe(1);
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).toBe("CONFIRMADA");
      expect((await intencao(i.id)).status).toBe("CONCLUIDO");
      expect(await pendencias()).toHaveLength(0);
      expect(await prisma.eventoAsaas.count({ where: { status: "ERRO" } })).toBe(0);
    });

    it("CHECKOUT_CREATED, CHECKOUT_CANCELED e CHECKOUT_EXPIRED repetidos não mudam nada além do primeiro efeito", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      for (const [k, ev] of [["a", "CHECKOUT_CREATED"], ["b", "CHECKOUT_CANCELED"], ["c", "CHECKOUT_CANCELED"], ["d", "CHECKOUT_EXPIRED"], ["e", "CHECKOUT_EXPIRED"]] as const) await enviar(evCheckout(`evt_r${k}`, ev, i.asaas_checkout_id!, i.id));
      expect((await intencao(i.id)).status).toBe("CANCELADO");
      expect(await histAcao("CHECKOUT_CANCELADO")).toBe(1);
      await semContratoNemAcesso();
    });
  });

  describe("PAGO sem contrato (C4) e concorrência (D)", () => {
    it("CHECKOUT_PAID sem assinatura: no prazo continua aguardando; passado o prazo (configurável) vira pendência e a vaga é liberada; a pendência bloqueia nova contratação até ser tratada", async () => {
      hoje("2026-03-04");
      process.env.LICENCA_PAGO_SEM_CONTRATO_MIN = "30";
      try {
        await iniciar("MENSAL");
        const i = await intencao();
        await enviar(evCheckout("evt_p", "CHECKOUT_PAID", i.asaas_checkout_id!, i.id));
        vi.setSystemTime(new Date("2026-03-04T13:20:00Z")); // 20 min depois do evento (10:00 SP = 13:00Z)
        await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_PAGO_AGUARDANDO" });
        expect(await pendencias()).toHaveLength(0);
        vi.setSystemTime(new Date("2026-03-04T13:40:00Z")); // 40 min
        await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "PAGAMENTO_EM_ANALISE" });
        expect((await intencao(i.id)).status).toBe("PENDENTE_CONCILIACAO");
        expect(await emAndamento()).toBe(0);
        expect(await pendencias()).toHaveLength(1);
      } finally {
        delete process.env.LICENCA_PAGO_SEM_CONTRATO_MIN;
      }
    });

    it("duas solicitações concorrentes e duas abas com planos diferentes: no máximo UMA intenção em andamento e UM Checkout no Asaas", async () => {
      hoje("2026-03-04");
      const aceiteM = await aceitar("MENSAL", dadosCliente);
      const rs = await Promise.allSettled([
        iniciarCheckout({ organizacaoId: ids.org, planoCodigo: "MENSAL", usuarioId: ids.usuarioAdmin, ip: "10.0.0.1", api, appUrl: APP, aceiteId: aceiteM }),
        iniciarCheckout({ organizacaoId: ids.org, planoCodigo: "MENSAL", usuarioId: ids.usuarioAdmin, ip: "10.0.0.1", api, appUrl: APP, aceiteId: aceiteM }),
        iniciar("ANUAL"),
        iniciar("ANUAL"),
      ]);
      expect(rs.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
      expect(await emAndamento()).toBe(1);
      expect(api.checkouts.length).toBeLessThanOrEqual(2); // uma troca válida (cancelada) é possível, mas nunca duas sessões ativas
      expect(api.checkouts.filter((c) => !c.cancelado)).toHaveLength(1);
      await semContratoNemAcesso();
    });
  });

  describe("pendências: auditoria, decisão e acesso da plataforma (E)", () => {
    async function abrirPendencia() {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      await enviar(evCheckout("evt_p", "CHECKOUT_PAID", i.asaas_checkout_id!, i.id));
      vi.setSystemTime(new Date("2026-03-04T14:30:00Z"));
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "PAGAMENTO_EM_ANALISE" });
      return prisma.pendenciaConciliacao.findFirstOrThrow();
    }

    it("o administrador inicia a análise e registra a decisão com justificativa; tudo fica no histórico e na auditoria; depois a nova contratação é liberada", async () => {
      const p = await abrirPendencia();
      const admin = await adminDaPlataforma();
      await expect(registrarDecisaoPendencia({ pendenciaId: p.id, adminId: admin, decisao: "SEM_ACAO_NECESSARIA", justificativa: "curta", situacaoFinal: "RESOLVIDA" })).rejects.toMatchObject({ codigo: "JUSTIFICATIVA_CURTA" });
      await expect(registrarDecisaoPendencia({ pendenciaId: p.id, adminId: admin, decisao: "ESTORNAR_AGORA", justificativa: "justificativa suficiente", situacaoFinal: "RESOLVIDA" })).rejects.toMatchObject({ codigo: "DECISAO_INVALIDA" });
      expect(await iniciarAnalisePendencia({ pendenciaId: p.id, adminId: admin })).toEqual({ situacao: "EM_ANALISE" });
      expect(await iniciarAnalisePendencia({ pendenciaId: p.id, adminId: admin })).toEqual({ situacao: "EM_ANALISE" }); // idempotente
      expect(await prisma.pendenciaConciliacao.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ situacao: "EM_ANALISE", responsavel_id: admin });
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "PAGAMENTO_EM_ANALISE" }); // em análise ainda bloqueia
      expect(await registrarDecisaoPendencia({ pendenciaId: p.id, adminId: admin, decisao: "TRATADA_FORA_DO_SISTEMA", justificativa: "Pagamento conferido no Asaas e tratado fora do sistema.", situacaoFinal: "RESOLVIDA" })).toEqual({ situacao: "RESOLVIDA" });
      const fim = await prisma.pendenciaConciliacao.findUniqueOrThrow({ where: { id: p.id } });
      expect(fim).toMatchObject({ situacao: "RESOLVIDA", decisao: "TRATADA_FORA_DO_SISTEMA", responsavel_id: admin });
      expect(fim.resolvida_em).not.toBeNull();
      const hist = await prisma.pendenciaConciliacaoHistorico.findMany({ where: { pendencia_id: p.id }, orderBy: { created_at: "asc" } });
      expect(hist.map((h) => h.acao)).toEqual(["ABERTA_AUTOMATICAMENTE", "ANALISE_INICIADA", "DECISAO_REGISTRADA"]);
      expect(await prisma.auditoriaPlataforma.count({ where: { evento: "FINANCEIRO_ACAO", administrador_id: admin } })).toBeGreaterThanOrEqual(2);
      // encerrada: não aceita nova decisão e a nova contratação é liberada
      await expect(registrarDecisaoPendencia({ pendenciaId: p.id, adminId: admin, decisao: "SEM_ACAO_NECESSARIA", justificativa: "outra tentativa qualquer", situacaoFinal: "RESOLVIDA" })).rejects.toMatchObject({ codigo: "PENDENCIA_ENCERRADA" });
      await expect(iniciar("ANUAL")).resolves.toMatchObject({ reaproveitado: false });
    });

    it("o banco impede encerrar sem decisão/justificativa/responsável e impede alterar ou apagar o histórico", async () => {
      const p = await abrirPendencia();
      await expect(prisma.pendenciaConciliacao.update({ where: { id: p.id }, data: { situacao: "RESOLVIDA" } })).rejects.toThrow();
      await expect(prisma.pendenciaConciliacao.update({ where: { id: p.id }, data: { situacao: "RESOLVIDA", decisao: "SEM_ACAO_NECESSARIA", justificativa: "curta", resolvida_em: new Date(), responsavel_id: await adminDaPlataforma() } })).rejects.toThrow();
      const h = await prisma.pendenciaConciliacaoHistorico.findFirstOrThrow({ where: { pendencia_id: p.id } });
      await expect(prisma.pendenciaConciliacaoHistorico.update({ where: { id: h.id }, data: { justificativa: "adulterado" } })).rejects.toThrow();
      await expect(prisma.pendenciaConciliacaoHistorico.delete({ where: { id: h.id } })).rejects.toThrow();
    });

    it("duas análises concorrentes: só uma administradora assume; a outra recebe o aviso", async () => {
      const p = await abrirPendencia();
      const a1 = await adminDaPlataforma();
      const a2 = (await prisma.administradorPlataforma.create({ data: { nome: "Outro Admin", email: "outro@sysgc.com", senha_hash: "y".repeat(20), senha_alterada_em: new Date() } })).id;
      const rs = await Promise.allSettled([iniciarAnalisePendencia({ pendenciaId: p.id, adminId: a1 }), iniciarAnalisePendencia({ pendenciaId: p.id, adminId: a2 })]);
      expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(rs.filter((r) => r.status === "rejected").every((r) => ["PENDENCIA_EM_ANALISE", "PENDENCIA_CONCORRENTE"].includes((r as PromiseRejectedResult).reason.codigo))).toBe(true);
    });

    it("painel SYSGC: só a sessão da plataforma lista e trata pendências (usuário da loja e visitante são recusados); o responsável é o administrador da sessão", async () => {
      const p = await abrirPendencia();
      ambiente.cookies.clear();
      expect((await listarPendenciasAction()).sucesso).toBe(false);
      await entrarComo("admin@loja.com");
      expect((await listarPendenciasAction()).sucesso).toBe(false);
      expect((await iniciarAnalisePendenciaAction({ pendenciaId: p.id })).sucesso).toBe(false);
      expect((await registrarDecisaoPendenciaAction({ pendenciaId: p.id, decisao: "SEM_ACAO_NECESSARIA", justificativa: "tentativa sem permissão", situacaoFinal: "RESOLVIDA" })).sucesso).toBe(false);
      expect((await prisma.pendenciaConciliacao.findUniqueOrThrow({ where: { id: p.id } })).situacao).toBe("ABERTA");
      ambiente.cookies.clear();
      await entrarComoPlataforma();
      const lista = await listarPendenciasAction();
      expect(lista.sucesso).toBe(true);
      expect(lista.pendencias).toHaveLength(1);
      expect(lista.pendencias![0]).toMatchObject({ id: p.id, tipo: "CHECKOUT_PAGO_SEM_CONTRATO", situacao: "ABERTA" });
      expect((await iniciarAnalisePendenciaAction({ pendenciaId: p.id })).sucesso).toBe(true);
      expect((await registrarDecisaoPendenciaAction({ pendenciaId: p.id, decisao: "SEM_ACAO_NECESSARIA", justificativa: "Conferido: nada a fazer.", situacaoFinal: "DESCARTADA_COM_JUSTIFICATIVA", responsavel: "forjado" } as never)).sucesso).toBe(true);
      const fim = await prisma.pendenciaConciliacao.findUniqueOrThrow({ where: { id: p.id }, include: { responsavel: true } });
      expect(fim.situacao).toBe("DESCARTADA_COM_JUSTIFICATIVA");
      expect(fim.responsavel?.email).toBe("dono@sysgc.com");
      expect((await listarPendenciasAction()).pendencias).toHaveLength(0); // encerradas só aparecem sob pedido
      expect((await listarPendenciasAction({ somenteAbertas: false })).pendencias).toHaveLength(1);
    });

    it("a listagem da plataforma já sinaliza o CHECKOUT_PAID sem contrato vencido, mesmo que o cliente nunca abra a tela", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      await enviar(evCheckout("evt_p", "CHECKOUT_PAID", i.asaas_checkout_id!, i.id));
      vi.setSystemTime(new Date("2026-03-04T15:00:00Z")); // 2 h depois
      await entrarComoPlataforma();
      const lista = await listarPendenciasAction();
      expect(lista.pendencias).toHaveLength(1);
      expect(lista.pendencias![0].tipo).toBe("CHECKOUT_PAGO_SEM_CONTRATO");
      expect((await intencao(i.id)).status).toBe("PENDENTE_CONCILIACAO");
    });
  });

  describe("rotina diária: recuperação e monitoramento (idempotentes)", () => {
    it("expira o Checkout vencido SEM webhook e abre a pendência do CHECKOUT_PAID sem contrato; rodar de novo não repete nada", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const a = await intencao();
      apos(120);
      const r1 = await rotinaDiariaLicenca({ agora: new Date(), api });
      expect(r1.erros).toEqual([]);
      expect(r1.checkoutsResolvidos).toBe(1);
      expect((await intencao(a.id)).status).toBe("EXPIRADO");
      expect(api.chamadasCancelamento).toBe(0);
      const r2 = await rotinaDiariaLicenca({ agora: new Date(), api });
      expect(r2.checkoutsResolvidos).toBe(0);
      expect(await histAcao("CHECKOUT_EXPIRADO_LOCAL")).toBe(1);

      // um CHECKOUT_PAID sem assinatura vira pendência pela rotina, mesmo que ninguém abra a tela
      hoje("2026-03-05");
      await iniciar("MENSAL");
      const b = await intencao();
      await enviar(evCheckout("evt_pg", "CHECKOUT_PAID", b.asaas_checkout_id!, b.id, "2026-03-05 10:00:00"));
      vi.setSystemTime(new Date("2026-03-05T16:00:00Z")); // 3 h depois do evento
      const r3 = await rotinaDiariaLicenca({ agora: new Date(), api });
      expect(r3.checkoutsResolvidos).toBe(1);
      expect((await intencao(b.id)).status).toBe("PENDENTE_CONCILIACAO");
      expect(await pendencias()).toHaveLength(1);
      expect(r3.pendencias).toEqual({ abertas: 1, maisAntigaDias: 0 });
      expect((await rotinaDiariaLicenca({ agora: new Date(), api })).checkoutsResolvidos).toBe(0);
      expect(await pendencias()).toHaveLength(1);
      await semContratoNemAcesso();
    });

    it("alerta (sem falhar) quando uma pendência fica aberta por dias", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      await enviar(evCheckout("evt_pg", "CHECKOUT_PAID", i.asaas_checkout_id!, i.id));
      vi.setSystemTime(new Date("2026-03-04T16:00:00Z"));
      await rotinaDiariaLicenca({ agora: new Date(), api });
      // o created_at nasce com o relógio REAL do banco: fixa-o 4 dias antes do "agora" simulado
      await prisma.pendenciaConciliacao.updateMany({ data: { created_at: new Date("2026-02-28T16:00:00Z") } });
      const r = await rotinaDiariaLicenca({ agora: new Date(), api });
      expect(r.alertas.join(" ")).toMatch(/1 pendência\(s\) de conciliação em aberto; a mais antiga há 4 dia/);
      expect(r.erros).toEqual([]);
    });

    it("retoma o evento que ficou RECEBIDO (processo morreu antes de processar) e ignora o que acabou de chegar", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const corpo = JSON.parse(evCheckout("evt_parado", "CHECKOUT_CANCELED", i.asaas_checkout_id!, i.id));
      await prisma.eventoAsaas.create({ data: { asaas_event_id: "evt_parado", tipo: "CHECKOUT_CANCELED", recurso_id: i.asaas_checkout_id, payload: corpo, status: "RECEBIDO", recebido_em: new Date("2026-03-04T14:00:00Z") } });
      await prisma.eventoAsaas.create({ data: { asaas_event_id: "evt_novo", tipo: "CHECKOUT_CREATED", recurso_id: i.asaas_checkout_id, payload: JSON.parse(evCheckout("evt_novo", "CHECKOUT_CREATED", i.asaas_checkout_id!, i.id)), status: "RECEBIDO", recebido_em: new Date("2026-03-04T14:58:00Z") } });
      const r = await rotinaDiariaLicenca({ agora: new Date("2026-03-04T15:00:00Z"), api });
      expect(r.eventosReprocessados).toBe(1);
      expect((await prisma.eventoAsaas.findUniqueOrThrow({ where: { asaas_event_id: "evt_parado" } })).status).toBe("PROCESSADO");
      expect((await prisma.eventoAsaas.findUniqueOrThrow({ where: { asaas_event_id: "evt_novo" } })).status).toBe("RECEBIDO");
      expect((await intencao(i.id)).status).toBe("CANCELADO");
    });

    it("falha (código de saída 1) quando a fila do webhook no Asaas foi interrompida ou um evento esgotou as tentativas; sem esses problemas, nada", async () => {
      hoje("2026-03-04");
      api.webhooks = [{ id: "w1", enabled: true, interrupted: false }];
      expect((await rotinaDiariaLicenca({ agora: new Date(), api })).erros).toEqual([]);
      api.webhooks = [{ id: "w1", enabled: true, interrupted: true }];
      expect((await rotinaDiariaLicenca({ agora: new Date(), api })).erros.join(" ")).toMatch(/CRÍTICO: 1 webhook\(s\) do Asaas interrompido/);
      api.webhooks = [];
      await prisma.eventoAsaas.create({ data: { asaas_event_id: "evt_esgotado", tipo: "PAYMENT_CONFIRMED", payload: {}, status: "ERRO", tentativas: 20 } });
      expect((await rotinaDiariaLicenca({ agora: new Date(), api })).erros.join(" ")).toMatch(/CRÍTICO: 1 evento\(s\) do Asaas esgotaram/);
    });

    it("não mexe em contrato, parcela nem acesso: só resolve Checkouts, eventos e pendências", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i);
      await enviar(evSub("evt_s", sub, i.valor_centavos, { externalReference: i.id }));
      await enviar(evPag("evt_c", "PAYMENT_CONFIRMED", sub, "CONFIRMED", i.valor_centavos));
      const antes = await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" }, select: { id: true, status: true } });
      const r = await rotinaDiariaLicenca({ agora: new Date(), api });
      expect(r.erros).toEqual([]);
      expect(r.assinaturasAvaliadas).toBe(1);
      expect(await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" }, select: { id: true, status: true } })).toEqual(antes);
      expect(await semDuplicidade()).toBe(1);
    });
  });

  it("nenhuma ocorrência acima libera acesso sem cobrança CONFIRMADA: sem contrato não existe assinatura, e a pendência não cria parcela", async () => {
    hoje("2026-03-04");
    await iniciar("MENSAL");
    const i = await intencao();
    await enviar(evCheckout("evt_p", "CHECKOUT_PAID", i.asaas_checkout_id!, i.id));
    apos(120);
    await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "PAGAMENTO_EM_ANALISE" });
    await entrarComo("admin@loja.com");
    const painel = await obterPainel();
    expect(painel.assinatura).toBeNull();
    expect(painel.pendenciaEmAnalise).toBe(true);
    expect(painel.checkout).toBeNull();
    await semContratoNemAcesso();
  });
});

async function semContratoNemAcesso() {
  expect(await prisma.contrato.count()).toBe(0);
  expect(await prisma.assinatura.count()).toBe(0);
  expect(await prisma.cobranca.count()).toBe(0);
}
