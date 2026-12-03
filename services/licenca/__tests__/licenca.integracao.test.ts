// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/**
 * Licenciamento contra um PostgreSQL REAL de teste (npm run test:integracao, TEST_DATABASE_URL terminado em _test).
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
  async cancelarCheckout(id: string) {
    if (this.falha) throw this.falha;
    const c = this.checkouts.find((x) => x.id === id);
    if (!c) throw new AsaasErro("não encontrado", 404, false);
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

// =========================================================================== contratação
describe("contratação anual", () => {
  it("cria assinatura, contrato de 12 meses, 12 cobranças, cliente e assinatura no Asaas (maxPayments 12 + endDate)", async () => {
    const c = await contratar("ANUAL");
    expect(c.integracao).toBe("OK");
    const a = await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } });
    expect(a.estado).toBe("PAGAMENTO_PENDENTE"); // a 1ª parcela vence no próprio dia da contratação
    expect(a.asaas_customer_id).toBe("cus_1");

    expect(c.contrato).toMatchObject({ tipo: "ANUAL", parcelas_previstas: 12, valor_mensal_centavos: VALOR_ANUAL, ciclo_numero: 1, aceite_usuario_id: ids.usuarioAdmin });
    const inicio = c.contrato.inicio.toISOString().slice(0, 10);
    expect(inicio).toBe("2026-03-01"); // a âncora é o DIA DA CONTRATAÇÃO (sem "hoje + 3 dias")
    expect(c.contrato.fim!.toISOString().slice(0, 10)).toBe(somarMeses(inicio, 12));

    const cobs = await prisma.cobranca.findMany({ where: { contrato_id: c.contratoId }, orderBy: { numero_parcela: "asc" } });
    expect(cobs).toHaveLength(12);
    expect(cobs[0].vencimento.toISOString().slice(0, 10)).toBe("2026-03-01"); // 1ª parcela NO dia da contratação
    expect(cobs[11].vencimento.toISOString().slice(0, 10)).toBe("2027-02-01");
    expect(cobs.every((x) => x.valor_centavos === VALOR_ANUAL && x.status === "PENDENTE")).toBe(true);

    const enviado = api.assinaturas.get(c.subId)!.entrada;
    expect(enviado).toMatchObject({ cycle: "MONTHLY", value: VALOR_ANUAL / 100, maxPayments: 12, endDate: "2027-02-01", nextDueDate: "2026-03-01", billingType: "UNDEFINED", externalReference: c.contratoId });
    expect(api.clientes).toBe(1);
    expect(await prisma.licencaHistorico.count({ where: { assinatura_id: c.assinaturaId, acao: "CONTRATAR" } })).toBe(1);
  });

  it("plano sem preço definido NÃO pode ser contratado (nenhum valor é presumido)", async () => {
    await prisma.plano.update({ where: { codigo: "ANUAL" }, data: { valor_centavos: null } });
    await expect(contratar("ANUAL")).rejects.toMatchObject({ codigo: "PRECO_NAO_DEFINIDO" });
    expect(await prisma.assinatura.count()).toBe(0);
    expect(api.clientes).toBe(0);
  });

  it("documento inválido e nome vazio são recusados antes de gravar", async () => {
    const base = { organizacaoId: ids.org, planoCodigo: "ANUAL" as const, nome: "Loja", documento: DOC, usuarioId: ids.usuarioAdmin, ip: null, api, aceiteId: randomUUID() };
    await expect(contratarPlano({ ...base, documento: "12345678900" })).rejects.toMatchObject({ codigo: "DOCUMENTO_INVALIDO" });
    await expect(contratarPlano({ ...base, nome: " " })).rejects.toMatchObject({ codigo: "NOME_INVALIDO" });
    expect(await prisma.assinatura.count()).toBe(0);
  });

  it("contratações SIMULTÂNEAS na mesma organização geram uma única assinatura (sem cobrança duplicada)", async () => {
    const resultados = await Promise.allSettled([contratar("ANUAL"), contratar("ANUAL"), contratar("ANUAL"), contratar("ANUAL")]);
    expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(resultados.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof LicencaErro)).toBe(true);
    expect(await prisma.assinatura.count()).toBe(1);
    expect(await prisma.contrato.count()).toBe(1);
    expect(await prisma.cobranca.count()).toBe(12);
    expect(api.assinaturas.size).toBe(1);
  });

  it("Asaas fora do ar na contratação: registros internos existem, integração fica PENDENTE e pode ser retomada sem duplicar", async () => {
    api.falha = transitorio();
    const c = await contratar("ANUAL");
    expect(c.integracao).toBe("PENDENTE");
    expect(c.erroIntegracao).toMatch(/comunicação/);
    expect(await prisma.cobranca.count()).toBe(12);
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).asaas_subscription_id).toBeNull();
    // o acesso NÃO foi afetado e nada foi cobrado
    expect((await avaliarOrganizacao(ids.org, { conciliar: false })).resultado!.acesso).toBe("LIBERADO");
    expect(api.assinaturas.size).toBe(0);

    api.falha = null;
    process.env.ASAAS_API_KEY = "chave-de-teste";
    expect((await integrarContrato(c.contratoId, api)).integracao).toBe("OK");
    expect((await integrarContrato(c.contratoId, api)).integracao).toBe("OK"); // idempotente
    expect(api.assinaturas.size).toBe(1);
    expect(api.clientes).toBe(1);
  });
});

describe("recontratação não apaga dívida", () => {
  it("assinatura cancelada com cobrança VENCIDA: nova contratação é recusada até regularizar; a recontratação vence no dia em que for celebrada", async () => {
    const c = await contratar("ANUAL", "2026-03-04"); // plano fechado: o cancelamento é decidido pela plataforma
    hoje("2026-03-20"); // 1ª parcela vencida há 16 dias (suspensa)
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "cancelando para fugir da dívida", cienteDaMulta: true, api });
    await aprovarCancelamento({ assinaturaId: c.assinaturaId, adminId: await adminDaPlataforma(), efetivoEm: "2026-03-20", justificativa: "acordo comercial registrado", api });
    expect(await prisma.cobranca.count({ where: { assinatura_id: c.assinaturaId, status: "PENDENTE", vencimento: { lt: new Date("2026-03-20") } } })).toBe(1); // a vencida continua devendo
    hoje("2026-03-21");
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(await estadoDaAssinatura(c.assinaturaId)).toBe("CANCELADA");
    await expect(contratar("MENSAL")).rejects.toMatchObject({ codigo: "DEBITO_PENDENTE" });
    expect(await prisma.assinatura.count()).toBe(1);

    // quitada a dívida (webhook), pode recontratar; a âncora e a 1ª parcela são o dia da nova contratação
    hoje("2026-03-22");
    await pagar(c.subId, 1, "2026-03-04", VALOR_ANUAL / 100);
    const nova = await contratar("MENSAL");
    expect(nova.contrato.inicio.toISOString().slice(0, 10)).toBe("2026-03-22");
    expect(await prisma.assinatura.count()).toBe(2);
  });
});

describe("contratação mensal", () => {
  it("recorrência contínua: 1 cobrança inicial, sem prazo final, sem maxPayments no Asaas", async () => {
    const c = await contratar("MENSAL");
    expect(c.contrato).toMatchObject({ tipo: "MENSAL", parcelas_previstas: null, fim: null, valor_mensal_centavos: VALOR_MENSAL });
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(1);
    const enviado = api.assinaturas.get(c.subId)!.entrada;
    expect(enviado.maxPayments).toBeUndefined();
    expect(enviado.endDate).toBeUndefined();
  });

  it("não encerra no 12º mês: cada pagamento confirmado projeta a próxima parcela (14 pagamentos seguidos)", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    for (let n = 1; n <= 14; n++) {
      const venc = somarMeses("2026-03-04", n - 1);
      hoje(venc);
      expect((await pagar(c.subId, n, venc, VALOR_MENSAL / 100)).http).toBe(200);
    }
    const cobs = await prisma.cobranca.findMany({ where: { contrato_id: c.contratoId }, orderBy: { numero_parcela: "asc" } });
    expect(cobs.filter((x) => x.status === "CONFIRMADA")).toHaveLength(14);
    expect(cobs[14]).toMatchObject({ numero_parcela: 15, status: "PENDENTE" }); // a próxima já está projetada
    hoje("2027-05-01");
    const av = await avaliarOrganizacao(ids.org, { conciliar: false });
    expect(av.resultado).toMatchObject({ parcelasPagas: 14, parcelasPrevistas: null, avisoRenovacao: false });
    expect(av.resultado!.estado).not.toBe("ENCERRADA");
  });
});

// =========================================================================== as 12 cobranças e o encerramento
describe("plano anual: doze cobranças, encerramento e renovação", () => {
  it("12 pagamentos confirmados quitam o contrato; um 13º do Asaas é recusado (trigger e serviço) e a assinatura remota é cancelada na conciliação", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    for (let n = 1; n <= 12; n++) {
      const venc = somarMeses("2026-03-04", n - 1);
      hoje(venc);
      expect((await pagar(c.subId, n, venc)).http).toBe(200);
    }
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: "CONFIRMADA" } })).toBe(12);

    // 13º pagamento (não deveria existir): fica registrado como ERRO e NENHUMA 13ª cobrança é criada
    const r = await pagar(c.subId, 13, "2027-03-04", VALOR_ANUAL / 100, { eventoId: "evt_13" });
    expect(r).toMatchObject({ http: 200, status: "erro_registrado" });
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
    expect((await prisma.eventoAsaas.findUniqueOrThrow({ where: { asaas_event_id: "evt_13" } })).erro).toMatch(/12 cobranças/);
    // e o banco recusa de qualquer forma (defesa em profundidade)
    await expect(prisma.cobranca.create({ data: { contrato_id: c.contratoId, assinatura_id: c.assinaturaId, numero_parcela: 13, vencimento: new Date("2027-03-04"), valor_centavos: VALOR_ANUAL } })).rejects.toThrow(/prevê 12/);

    // conciliação: o Asaas lista 13 → usa 12 e cancela a assinatura remota (nunca cobrar a 13ª)
    process.env.ASAAS_API_KEY = "k";
    api.pagamentos = Array.from({ length: 13 }, (_, i) => ({ id: `pay_${c.subId}_${i + 1}`, subscription: c.subId, status: "RECEIVED", value: VALOR_ANUAL / 100, dueDate: somarMeses("2026-03-04", i) }));
    expect((await conciliarAssinatura(c.assinaturaId, api)).ok).toBe(true);
    expect(api.cancelamentos).toContain(c.subId);
    expect(await prisma.licencaHistorico.count({ where: { assinatura_id: c.assinaturaId, acao: "EXCEDENTE_CANCELADO" } })).toBe(1);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
  });

  it("após o fim do contrato sem renovação: ENCERRADA, com carência de 10 dias; a recorrência não recomeça sozinha", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    for (let n = 1; n <= 12; n++) {
      hoje(somarMeses("2026-03-04", n - 1));
      await pagar(c.subId, n, somarMeses("2026-03-04", n - 1));
    }
    hoje("2027-03-04"); // fim do contrato
    let av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(av.resultado).toMatchObject({ estado: "ENCERRADA", acesso: "LIBERADO" });
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).status).toBe("ENCERRADO");
    hoje("2027-03-14");
    av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(av.resultado).toMatchObject({ estado: "ENCERRADA", acesso: "SOMENTE_ASSINATURA" });
    expect(await prisma.contrato.count({ where: { assinatura_id: c.assinaturaId } })).toBe(1); // nada de novo ciclo automático
    expect(api.assinaturas.size).toBe(1);
  });

  it("avisos de renovação: 30, 15 e 7 dias antes do fim — cada um uma única vez, mesmo com várias avaliações", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    for (let n = 1; n <= 12; n++) {
      hoje(somarMeses("2026-03-04", n - 1));
      await pagar(c.subId, n, somarMeses("2026-03-04", n - 1));
    }
    // o 12º pagamento foi em 2027-02-04 (28 dias antes do fim, 2027-03-04): o aviso de 30 dias já nasceu, uma vez
    expect((await notifs(c.assinaturaId)).filter((t) => t === "RENOVACAO_30_DIAS")).toHaveLength(1);
    for (const dia of ["2027-02-04", "2027-02-04", "2027-02-17", "2027-02-17", "2027-02-17", "2027-02-25", "2027-02-26"]) {
      hoje(dia);
      await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    }
    const tipos = await notifs(c.assinaturaId);
    expect(tipos.filter((t) => t === "RENOVACAO_30_DIAS")).toHaveLength(1);
    expect(tipos.filter((t) => t === "RENOVACAO_15_DIAS")).toHaveLength(1);
    expect(tipos.filter((t) => t === "RENOVACAO_ULTIMA_SEMANA")).toHaveLength(1);
  });

  it("renovação: só com aceite, só na janela de 30 dias, cria o ciclo 2 com 12 novas cobranças e nunca duplica", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    for (let n = 1; n <= 12; n++) {
      hoje(somarMeses("2026-03-04", n - 1));
      await pagar(c.subId, n, somarMeses("2026-03-04", n - 1));
    }
    hoje("2026-12-01"); // 93 dias antes do fim: fora da janela
    await expect(renovarContrato({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, ip: null, api, aceiteId: await aceitarRenovacao(c.assinaturaId) })).rejects.toMatchObject({ codigo: "FORA_DA_JANELA" });

    hoje("2027-02-10"); // 22 dias antes do fim
    const aceiteRenovacao = await aceitarRenovacao(c.assinaturaId);
    const resultados = await Promise.allSettled([1, 2, 3].map(() => renovarContrato({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, ip: "1.1.1.1", api, aceiteId: aceiteRenovacao })).map((p) => p));
    expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const contratos = await prisma.contrato.findMany({ where: { assinatura_id: c.assinaturaId }, orderBy: { ciclo_numero: "asc" } });
    expect(contratos.map((x) => x.ciclo_numero)).toEqual([1, 2]);
    expect(contratos[1].inicio.toISOString().slice(0, 10)).toBe("2027-03-04"); // começa quando o atual termina
    expect(contratos[1].fim!.toISOString().slice(0, 10)).toBe("2028-03-04");
    expect(await prisma.cobranca.count({ where: { contrato_id: contratos[1].id } })).toBe(12);
    expect(contratos[1].asaas_subscription_id).not.toBeNull();
    expect(api.assinaturas.get(contratos[1].asaas_subscription_id!)!.entrada.maxPayments).toBe(12);
    expect(await notifs(c.assinaturaId)).toContain("RENOVACAO_CONFIRMADA");
    expect(await prisma.licencaHistorico.count({ where: { assinatura_id: c.assinaturaId, acao: "RENOVAR" } })).toBe(1);

    // renovar de novo (já renovado): recusado
    await expect(renovarContrato({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, ip: null, api, aceiteId: await aceitarRenovacao(c.assinaturaId) })).rejects.toBeInstanceOf(LicencaErro);
    // no dia do fim do ciclo 1 o contrato NÃO fica ENCERRADA (foi renovado) e o ciclo 2 vira o vigente
    hoje("2027-03-04");
    const av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(av.contrato!.ciclo_numero).toBe(2);
    expect(av.resultado!.estado).not.toBe("ENCERRADA");
  });

  it("renovação com o contrato JÁ vencido (depois do fim) também é possível e recomeça o ciclo", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    for (let n = 1; n <= 12; n++) {
      hoje(somarMeses("2026-03-04", n - 1));
      await pagar(c.subId, n, somarMeses("2026-03-04", n - 1));
    }
    hoje("2027-03-08");
    const r = await renovarContrato({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, ip: null, api, aceiteId: await aceitarRenovacao(c.assinaturaId) });
    const novo = await prisma.contrato.findUniqueOrThrow({ where: { id: r.contratoId } });
    expect(novo.ciclo_numero).toBe(2);
    expect(novo.inicio.toISOString().slice(0, 10)).toBe("2027-03-08"); // nova contratação celebrada hoje: âncora e 1ª parcela hoje
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.estado).not.toBe("ENCERRADA");
  });
});

// =========================================================================== tolerância: 0, 5 e 10 dias
describe("cobrança vencida: vencimento, tolerância de 7 dias e regularização", () => {
  async function comParcela1Vencendo() {
    const c = await contratar("MENSAL", "2026-03-04");
    return c;
  }
  const dia = async (id: string, d: string) => {
    hoje(d);
    return persistirAvaliacao(id, "SISTEMA");
  };

  it("percorre o calendário: vence dia 4; 5 a 11 tolerância; suspende dia 12 (histórico e notificações únicos)", async () => {
    const c = await comParcela1Vencendo();
    expect((await dia(c.assinaturaId, "2026-03-04")).resultado).toMatchObject({ estado: "PAGAMENTO_PENDENTE", acesso: "LIBERADO", avisoNivel: 1, suspensaoEm: "2026-03-12" });
    expect((await dia(c.assinaturaId, "2026-03-05")).resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", avisoNivel: 2, diasRestantesParaSuspensao: 7 });
    expect((await dia(c.assinaturaId, "2026-03-11")).resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", diasRestantesParaSuspensao: 1 });
    expect((await dia(c.assinaturaId, "2026-03-12")).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", avisoNivel: 3 });
    // reavaliar várias vezes não duplica nada
    for (let i = 0; i < 4; i++) await dia(c.assinaturaId, "2026-03-12");

    expect(await notifs(c.assinaturaId)).toEqual(["PAGAMENTO_PENDENTE", "SEGUNDO_AVISO", "SUSPENSAO"]);
    const estados = await prisma.licencaHistorico.findMany({ where: { assinatura_id: c.assinaturaId, tipo: "ESTADO" }, orderBy: { created_at: "asc" } });
    expect(estados.map((h) => h.para_estado)).toEqual(["PAGAMENTO_PENDENTE", "EM_TOLERANCIA", "SUSPENSA"]); // AGUARDANDO já era o inicial
    expect(await estadoDaAssinatura(c.assinaturaId)).toBe("SUSPENSA");
  });

  it("pagamento confirmado ANTES do bloqueio (dia 7): regulariza, sem suspensão, com notificação de pagamento", async () => {
    const c = await comParcela1Vencendo();
    await dia(c.assinaturaId, "2026-03-09");
    hoje("2026-03-11");
    await pagar(c.subId, 1, "2026-03-04", VALOR_MENSAL / 100);
    const av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(av.resultado).toMatchObject({ acesso: "LIBERADO", avisoNivel: 0 });
    expect(av.resultado!.estado).toMatch(/ATIVA|PROXIMA/);
    hoje("2026-03-20"); // passaria do 10º dia se não tivesse pago
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.acesso).toBe("LIBERADO");
    expect(await notifs(c.assinaturaId)).toContain("PAGAMENTO_CONFIRMADO");
    expect(await notifs(c.assinaturaId)).not.toContain("SUSPENSAO");
  });

  it("pagamento confirmado DEPOIS do bloqueio: desbloqueio automático, notificação de reativação, histórico SUSPENSA → ativa", async () => {
    const c = await comParcela1Vencendo();
    await dia(c.assinaturaId, "2026-03-15");
    expect(await estadoDaAssinatura(c.assinaturaId)).toBe("SUSPENSA");
    hoje("2026-03-16");
    expect((await pagar(c.subId, 1, "2026-03-04", VALOR_MENSAL / 100)).http).toBe(200); // o webhook reavalia sozinho
    const a = await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } });
    expect(a.estado).toMatch(/ATIVA|PROXIMA/);
    const tipos = await notifs(c.assinaturaId);
    expect(tipos).toEqual(expect.arrayContaining(["SUSPENSAO", "PAGAMENTO_CONFIRMADO", "REATIVACAO"]));
    const hist = await prisma.licencaHistorico.findMany({ where: { assinatura_id: c.assinaturaId, tipo: "ESTADO" }, orderBy: { created_at: "asc" } });
    expect(hist[hist.length - 1].de_estado).toBe("SUSPENSA");
    expect(hist[hist.length - 1].origem).toBe("WEBHOOK");
  });

  it("Asaas configurado e FORA DO AR no 10º dia: a suspensão é adiada (falha de comunicação não é inadimplência)", async () => {
    process.env.ASAAS_API_KEY = "k";
    const c = await comParcela1Vencendo();
    api.falha = transitorio();
    const okAntes = (await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).conciliada_ok_em; // conciliação feita na contratação
    hoje("2026-03-14");
    const av = await avaliarOrganizacao(ids.org, { api });
    expect(av.resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", suspensaoAdiadaPorVerificacao: true });
    const depois = await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } });
    expect(depois.conciliada_ok_em).toEqual(okAntes); // a falha NÃO conta como verificação (continua a de 13 dias atrás)
    expect(depois.conciliacao_tentada_em!.toISOString()).toBe("2026-03-14T15:00:00.000Z"); // mas a tentativa ficou registrada
    expect(await notifs(c.assinaturaId)).not.toContain("SUSPENSAO");
  });

  it("Asaas configurado e respondendo que a cobrança segue em aberto: suspende; respondendo que foi PAGA: regulariza sem suspender", async () => {
    process.env.ASAAS_API_KEY = "k";
    const c = await comParcela1Vencendo();
    api.pagamentos = [{ id: "pay_x", subscription: c.subId, status: "OVERDUE", value: VALOR_MENSAL / 100, dueDate: "2026-03-04" }];
    hoje("2026-03-14");
    expect((await avaliarOrganizacao(ids.org, { api })).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });

    // outro cenário: o webhook foi perdido, mas o Asaas diz que já foi paga → a conciliação recupera ANTES de suspender
    await limpar();
    ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
    api = new FakeAsaas();
    hoje("2026-03-01");
    const c2 = await contratar("MENSAL", "2026-03-04");
    api.pagamentos = [{ id: "pay_y", subscription: c2.subId, status: "RECEIVED", value: VALOR_MENSAL / 100, dueDate: "2026-03-04", paymentDate: "2026-03-10" }];
    hoje("2026-03-14");
    const av = await avaliarOrganizacao(ids.org, { api });
    expect(av.resultado!.acesso).toBe("LIBERADO");
    expect(await prisma.cobranca.count({ where: { assinatura_id: c2.assinaturaId, status: "CONFIRMADA" } })).toBe(1);
    expect(await notifs(c2.assinaturaId)).not.toContain("SUSPENSAO");
  });

  it("o prazo é calculado pelo dia civil de São Paulo, não pelo UTC (23h30 de São Paulo ainda é o dia anterior em UTC+0 do dia seguinte)", async () => {
    const c = await comParcela1Vencendo();
    vi.setSystemTime(new Date("2026-03-12T02:30:00Z")); // 23h30 do dia 11 em São Paulo: ainda no sétimo dia de tolerância
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.estado).toBe("EM_TOLERANCIA");
    vi.setSystemTime(new Date("2026-03-12T03:00:00Z")); // 00h00 do dia 12: suspensão
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.estado).toBe("SUSPENSA");
  });
});

// =========================================================================== webhook
describe("webhook do Asaas", () => {
  it("autenticação: sem token configurado 503; sem cabeçalho ou token errado 401; nada é gravado", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    const corpo = evento("evt_a", "PAYMENT_RECEIVED", { id: "p", subscription: c.subId, status: "RECEIVED", value: 150, dueDate: "2026-03-04" });
    expect(await receberWebhook(null, corpo)).toMatchObject({ http: 401 });
    expect(await receberWebhook("errado", corpo)).toMatchObject({ http: 401 });
    expect(await receberWebhook(TOKEN.slice(0, -1), corpo)).toMatchObject({ http: 401 });
    delete process.env.ASAAS_WEBHOOK_TOKEN;
    expect(await receberWebhook(TOKEN, corpo)).toMatchObject({ http: 503 });
    process.env.ASAAS_WEBHOOK_TOKEN = "curto";
    expect(await receberWebhook("curto", corpo)).toMatchObject({ http: 503 });
    expect(await prisma.eventoAsaas.count()).toBe(0);
  });

  it("corpo inválido: JSON quebrado, sem id/evento, vazio, enorme → 400 e nada gravado", async () => {
    for (const corpo of ["", "{", "[]", JSON.stringify({ event: "PAYMENT_RECEIVED" }), JSON.stringify({ id: "x" }), "x".repeat(1_100_000)]) {
      expect(await receberWebhook(TOKEN, corpo), corpo.slice(0, 20)).toMatchObject({ http: 400 });
    }
    expect(await prisma.eventoAsaas.count()).toBe(0);
  });

  it("evento DUPLICADO (mesmo id, várias vezes e em paralelo): um registro, uma confirmação, uma notificação", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    hoje("2026-03-05");
    const rs = await Promise.all(Array.from({ length: 6 }, () => pagar(c.subId, 1, "2026-03-04", VALOR_MENSAL / 100, { eventoId: "evt_dup" })));
    expect(rs.every((r) => r.http === 200)).toBe(true);
    expect(await prisma.eventoAsaas.count({ where: { asaas_event_id: "evt_dup" } })).toBe(1);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: "CONFIRMADA" } })).toBe(1);
    expect((await notifs(c.assinaturaId)).filter((t) => t === "PAGAMENTO_CONFIRMADO")).toHaveLength(1);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(2); // parcela 1 + a próxima projetada (uma só)
    // reenviar depois do processamento: "duplicado", sem efeito
    expect(await pagar(c.subId, 1, "2026-03-04", VALOR_MENSAL / 100, { eventoId: "evt_dup" })).toMatchObject({ http: 200, status: "duplicado" });
  });

  it("eventos DIFERENTES do mesmo pagamento (CONFIRMED depois RECEIVED) não duplicam a confirmação", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    hoje("2026-03-05");
    await pagar(c.subId, 1, "2026-03-04", 150, { evento: "PAYMENT_CONFIRMED", status: "CONFIRMED", quando: "2026-03-05 10:00:00" });
    await pagar(c.subId, 1, "2026-03-04", 150, { evento: "PAYMENT_RECEIVED", status: "RECEIVED", quando: "2026-03-06 10:00:00" });
    expect((await notifs(c.assinaturaId)).filter((t) => t === "PAGAMENTO_CONFIRMADO")).toHaveLength(1);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, numero_parcela: 1, status: "CONFIRMADA" } })).toBe(1);
  });

  it("evento de pagamento cujo status NÃO é de pagamento efetuado é ignorado (não confirma só pelo nome do evento)", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    const r = await pagar(c.subId, 1, "2026-03-04", 150, { evento: "PAYMENT_CONFIRMED", status: "PENDING" });
    expect(r).toMatchObject({ http: 200, status: "ignorado" });
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: "CONFIRMADA" } })).toBe(0);
  });

  it("valor pago diferente do contratado NÃO confirma: evento fica em ERRO para revisão, a cobrança continua pendente", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    const r = await pagar(c.subId, 1, "2026-03-04", 1.5); // R$ 1,50 em vez de R$ 150,00
    expect(r).toMatchObject({ http: 200, status: "erro_registrado" });
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: "CONFIRMADA" } })).toBe(0);
    const ev = await prisma.eventoAsaas.findFirstOrThrow();
    expect(ev.status).toBe("ERRO");
    expect(ev.erro).toMatch(/valor pago/);
  });

  it("ATRASADO / fora de ordem: um evento mais antigo não desfaz o que é mais novo (e vice-versa)", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    hoje("2026-03-06");
    await pagar(c.subId, 1, "2026-03-04", 150, { evento: "PAYMENT_RECEIVED", status: "RECEIVED", quando: "2026-03-05 12:00:00", eventoId: "evt_novo" });
    // chega DEPOIS, mas foi gerado ANTES (vencimento): não pode reverter a confirmação
    const a = await pagar(c.subId, 1, "2026-03-04", 150, { evento: "PAYMENT_OVERDUE", status: "OVERDUE", quando: "2026-03-05 00:05:00", eventoId: "evt_velho1" });
    expect(a.http).toBe(200);
    // estorno ANTIGO (anterior à confirmação) chegando atrasado: ignorado
    const b = await pagar(c.subId, 1, "2026-03-04", 150, { evento: "PAYMENT_REFUNDED", status: "REFUNDED", quando: "2026-03-04 08:00:00", eventoId: "evt_velho2" });
    expect(b).toMatchObject({ http: 200, status: "ignorado" });
    const cob = await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId, numero_parcela: 1 } });
    expect(cob.status).toBe("CONFIRMADA");
    expect(cob.asaas_status).toBe("RECEIVED"); // o OVERDUE atrasado também não sobrescreveu o retrato
    // estorno NOVO (posterior): vale e a cobrança volta a dever
    await pagar(c.subId, 1, "2026-03-04", 150, { evento: "PAYMENT_REFUNDED", status: "REFUNDED", quando: "2026-03-07 09:00:00", eventoId: "evt_estorno" });
    expect((await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId, numero_parcela: 1 } })).status).toBe("ESTORNADA");
  });

  it("pagamento de assinatura que não é nossa é ignorado; assinatura encerrada no Asaas gera aviso de auditoria", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    const estadoAntes = await estadoDaAssinatura(c.assinaturaId);
    expect(await pagar("sub_de_outro_cliente", 1, "2026-03-04", 150)).toMatchObject({ http: 200, status: "ignorado" });
    const r = await receberWebhook(TOKEN, JSON.stringify({ id: "evt_sd", event: "SUBSCRIPTION_DELETED", subscription: { id: c.subId, deleted: true } }));
    expect(r.http).toBe(200);
    expect(await prisma.licencaHistorico.count({ where: { assinatura_id: c.assinaturaId, acao: "ASSINATURA_ENCERRADA_NO_ASAAS" } })).toBe(1);
    expect(await estadoDaAssinatura(c.assinaturaId)).toBe(estadoAntes); // não muda o acesso sozinho
  });

  it("evento em ERRO pode ser reprocessado com segurança (idempotente)", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    await pagar(c.subId, 1, "2026-03-04", 1.5, { eventoId: "evt_err" });
    const ev = await prisma.eventoAsaas.findUniqueOrThrow({ where: { asaas_event_id: "evt_err" } });
    expect(ev.status).toBe("ERRO");
    expect(await reprocessarEvento({ eventoId: ev.id, adminId: ids.usuarioAdmin })).toBe("ERRO"); // continua inválido
    expect((await prisma.eventoAsaas.findUniqueOrThrow({ where: { id: ev.id } })).tentativas).toBe(2);
    expect(await prisma.licencaHistorico.count({ where: { acao: "REPROCESSAR_EVENTO" } })).toBe(1);
  });
});

// =========================================================================== conciliação e falhas
describe("conciliação e falhas de comunicação", () => {
  it("recupera notificações perdidas: pagamentos pagos no Asaas viram CONFIRMADA e a licença é regularizada", async () => {
    process.env.ASAAS_API_KEY = "k";
    const c = await contratar("ANUAL", "2026-03-04");
    api.pagamentos = [1, 2, 3].map((n) => ({ id: `pay_${n}`, subscription: c.subId, status: "RECEIVED", value: VALOR_ANUAL / 100, dueDate: somarMeses("2026-03-04", n - 1), invoiceUrl: `https://sandbox.asaas.com/i/${n}` }));
    hoje("2026-05-20");
    const r = await conciliarAssinatura(c.assinaturaId, api);
    expect(r.ok).toBe(true);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: "CONFIRMADA" } })).toBe(3);
    expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).conciliada_ok_em).not.toBeNull();
    // idempotente
    await conciliarAssinatura(c.assinaturaId, api);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
  });

  it("falha de comunicação: conciliação devolve ok=false/transitório, não altera cobranças nem estado, não registra 'conciliada'", async () => {
    process.env.ASAAS_API_KEY = "k";
    const c = await contratar("MENSAL", "2026-03-04");
    api.falha = transitorio();
    const antes = await prisma.cobranca.findMany();
    const okAntes = (await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).conciliada_ok_em;
    hoje("2026-03-20");
    const r = await conciliarAssinatura(c.assinaturaId, api);
    expect(r).toMatchObject({ ok: false, transitorio: true });
    expect(await prisma.cobranca.findMany()).toEqual(antes);
    const a = await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } });
    expect(a.conciliada_ok_em).toEqual(okAntes);
    expect(a.conciliacao_tentada_em!.toISOString()).toBe("2026-03-20T15:00:00.000Z");
  });
});

// =========================================================================== cancelamento
/** Plano B contratado em `dia`, com as 12 parcelas pagas no vencimento; devolve com o relógio NO FIM DO PRAZO MÍNIMO. */
async function mensalPronta(dia = "2026-03-04") {
  const c = await contratar("MENSAL", dia);
  for (let n = 1; n <= 12; n++) {
    const venc = somarMeses(dia, n - 1);
    hoje(venc);
    await pagar(c.subId, n, venc, VALOR_MENSAL / 100);
  }
  hoje(prazoMinimoAte(dia));
  return c;
}

describe("cancelamento", () => {
  it("Plano B: ANTES de 12 meses o pedido de cancelamento antecipado é REGISTRADO como PENDENTE, com a multa de 20% calculada e informada — nada é encerrado, cobrado nem enviado ao Asaas", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    await pagar(c.subId, 1, "2026-03-04", VALOR_MENSAL / 100);
    hoje("2026-08-10");
    const cobrancasAntes = await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" } });
    const contratosAntes = await prisma.contrato.findMany();
    const pedido = { assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "quero sair", api };

    // sem a ciência do demonstrativo da multa não se registra nada
    await expect(solicitarCancelamento(pedido)).rejects.toMatchObject({ codigo: "CIENCIA_MULTA_OBRIGATORIA" });
    expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).cancelamento_pedido_em).toBeNull();

    const r = await solicitarCancelamento({ ...pedido, cienteDaMulta: true });
    const multa = Math.floor((6 * VALOR_MENSAL * 20 + 50) / 100); // parcelas 7 a 12 ainda vencem depois de 10/08: 20% do saldo
    expect(r).toMatchObject({ pendente: true, efetivadoEm: null, tipo: "RESCISAO_ANTECIPADA", repetido: false, multaCentavos: multa });
    expect(r.demonstrativo).toMatchObject({ percentual: 20, saldoCentavos: 6 * VALOR_MENSAL, multaCentavos: multa, cobrancaAutomatica: false });

    const a = await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } });
    expect(a).toMatchObject({ cancelamento_tipo: "RESCISAO_ANTECIPADA", cancelamento_multa_centavos: multa, cancelamento_efetivo_em: null });
    expect(a.cancelamento_pedido_em).not.toBeNull();
    // NADA foi encerrado, cobrado ou enviado ao Asaas
    expect(await prisma.contrato.findMany()).toEqual(contratosAntes);
    expect(await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" } })).toEqual(cobrancasAntes);
    expect(api.cancelamentos).toEqual([]);
    expect(api.assinaturas.size).toBe(1);
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ cancelamentoAgendado: false });
    // auditoria
    const h = await prisma.licencaHistorico.findMany({ where: { acao: "CANCELAMENTO_SOLICITADO" } });
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ origem: "CLIENTE", usuario_id: ids.usuarioAdmin, assinatura_id: c.assinaturaId });
    expect(h[0].detalhes).toMatchObject({ tipo: "RESCISAO_ANTECIPADA", multaCentavos: multa, saldoCentavos: 6 * VALOR_MENSAL, cobrancaAutomatica: false, cienteDaMulta: true, parcelasRestantes: [7, 8, 9, 10, 11, 12] });
    // a administração é avisada para tratar a multa MANUALMENTE; o cliente também
    const plat = await prisma.licencaNotificacao.findMany({ where: { assinatura_id: c.assinaturaId, destino: "PLATAFORMA", tipo: "CANCELAMENTO_PEDIDO_PLATAFORMA" } });
    expect(plat).toHaveLength(1);
    expect(plat[0].mensagem).toContain("MANUALMENTE");
    expect(await notifs(c.assinaturaId)).toContain("CANCELAMENTO");
  });

  it("Plano B: a Server Action exige a ciência da multa, registra o pedido pendente e o painel mostra o demonstrativo; o operador é negado", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    hoje("2026-10-10");
    await entrarComo("admin@loja.com");
    const antes = (await obterPainel()).assinatura!;
    expect(antes).toMatchObject({ recorrente: true, prazoMinimoAte: "2027-03-04", podeCancelar: true, rescisaoAntecipada: true, cancelamento: null });
    const sem = await solicitarCancelamentoAction("quero cancelar já");
    expect(sem.sucesso).toBe(false);
    expect(sem.erro).toMatch(/demonstrativo da multa de 20%/);
    expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).cancelamento_pedido_em).toBeNull();

    const r = await solicitarCancelamentoAction("quero cancelar já", { cienteDaMulta: true });
    expect(r).toMatchObject({ sucesso: true, pendente: true, efetivadoEm: null, tipo: "RESCISAO_ANTECIPADA", repetido: false });
    expect(r.multaCentavos).toBe(Math.floor((4 * VALOR_MENSAL * 20 + 50) / 100)); // parcelas 9 a 12 (a 8ª venceu em 04/10)
    expect(r.memoria!.join(" ")).toContain("nenhuma cobrança é criada automaticamente");
    expect(api.cancelamentos).toEqual([]);
    const depois = (await obterPainel()).assinatura!;
    expect(depois).toMatchObject({ podeCancelar: false, cancelamentoSolicitado: true, cancelamentoEfetivoEm: null });
    expect(depois.cancelamento).toMatchObject({ tipo: "RESCISAO_ANTECIPADA", multaCentavos: r.multaCentavos, efetivoEm: null });
    expect(depois.cancelamento!.memoria.length).toBeGreaterThan(3);
    // operador: negado por papel
    await entrarComo("op@loja.com");
    expect((await solicitarCancelamentoAction("quero cancelar", { cienteDaMulta: true })).sucesso).toBe(false);
  });
  it("Plano B: DEPOIS dos 12 meses o cancelamento é permitido, interrompe só as cobranças FUTURAS e preserva contratos, parcelas, pagamentos e histórico", async () => {
    const c = await mensalPronta("2026-03-04"); // relógio em 2027-03-04
    const antes = await prisma.cobranca.findMany({ where: { contrato_id: c.contratoId }, orderBy: { numero_parcela: "asc" } });
    const confirmadasAntes = antes.filter((x) => x.status === "CONFIRMADA");
    expect(confirmadasAntes).toHaveLength(12);
    const historicoAntes = await prisma.licencaHistorico.count();

    const r = await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "fim do prazo mínimo", api });
    expect(r.efetivadoEm).toBe("2027-03-04"); // a 12ª parcela (04/02/2027) cobre até 04/03/2027
    expect(api.cancelamentos).toEqual([c.subId]);

    const depois = await prisma.cobranca.findMany({ where: { contrato_id: c.contratoId }, orderBy: { numero_parcela: "asc" } });
    expect(depois).toHaveLength(antes.length); // nada apagado
    expect(depois.filter((x) => x.status === "CONFIRMADA")).toEqual(confirmadasAntes); // pagamentos confirmados INTACTOS (inclusive updated_at)
    expect(depois[12]).toMatchObject({ numero_parcela: 13, status: "CANCELADA" }); // a futura foi interrompida
    expect(await prisma.contrato.count({ where: { assinatura_id: c.assinaturaId } })).toBe(1);
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).status).toBe("CANCELADO");
    expect(await prisma.licencaHistorico.count()).toBeGreaterThan(historicoAntes); // só se acrescenta
    expect(await prisma.licencaHistorico.count({ where: { acao: "CANCELAR" } })).toBe(1);

    // acesso até o fim do período já pago; depois, restrito
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ acesso: "LIBERADO", cancelamentoAgendado: true });
    hoje("2027-03-05");
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ estado: "CANCELADA", acesso: "SOMENTE_ASSINATURA" });
    await expect(solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: null, motivo: "de novo", api })).rejects.toBeInstanceOf(LicencaErro);
  });

  it("Plano B: no PRIMEIRO dia em que o prazo termina o cancelamento já é possível pela Server Action (e pela tela)", async () => {
    await mensalPronta("2026-03-04");
    await entrarComo("admin@loja.com");
    expect((await obterPainel()).assinatura).toMatchObject({ podeCancelar: true, prazoMinimoAte: "2027-03-04" });
    const r = await solicitarCancelamentoAction("fim do prazo mínimo, encerrando");
    expect(r).toMatchObject({ sucesso: true, efetivadoEm: "2027-03-04" });
  });

  it("Plano B com o Asaas fora do ar: o cancelamento fica registrado e a conciliação repassa depois", async () => {
    const c = await mensalPronta("2026-03-04");
    process.env.ASAAS_API_KEY = "k";
    api.falha = transitorio();
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "encerrando", api });
    expect(api.cancelamentos).toEqual([]);
    expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).cancelamento_pedido_em).not.toBeNull();
    api.falha = null;
    await conciliarAssinatura(c.assinaturaId, api);
    expect(api.cancelamentos).toEqual([c.subId]);
  });

  it("ANUAL: o pedido é REGISTRADO como pendente com a MESMA multa de 20% (acesso e cobranças intactos) até a plataforma decidir; a multa não vira cobrança", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    hoje("2026-03-04");
    await pagar(c.subId, 1, "2026-03-04");
    hoje("2026-04-04");
    await pagar(c.subId, 2, "2026-04-04");
    hoje("2026-04-10");
    const totalAntes = await prisma.cobranca.count();
    const r = await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "quero sair", cienteDaMulta: true, api });
    const multa = Math.floor((10 * VALOR_ANUAL * 20 + 50) / 100); // parcelas 3 a 12
    expect(r).toMatchObject({ efetivadoEm: null, pendente: true, tipo: "RESCISAO_ANTECIPADA", multaCentavos: multa });
    expect(await prisma.cobranca.count()).toBe(totalAntes); // nenhuma cobrança da multa
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: "CANCELADA" } })).toBe(0);
    expect(api.cancelamentos).toEqual([]);
    expect(await prisma.cobranca.aggregate({ where: { contrato_id: c.contratoId }, _sum: { valor_centavos: true } })).toMatchObject({ _sum: { valor_centavos: 12 * VALOR_ANUAL } });
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.acesso).toBe("LIBERADO");

    await expect(aprovarCancelamento({ assinaturaId: c.assinaturaId, adminId: await adminDaPlataforma(), efetivoEm: "2026-05-01", justificativa: "curta" })).rejects.toMatchObject({ codigo: "JUSTIFICATIVA_OBRIGATORIA" });
    await aprovarCancelamento({ assinaturaId: c.assinaturaId, adminId: await adminDaPlataforma(), efetivoEm: "2026-05-01", justificativa: "acordo comercial registrado", api });
    expect(api.cancelamentos).toEqual([c.subId]);
    const aprov = await prisma.licencaHistorico.findMany({ where: { acao: "CANCELAMENTO_APROVADO" } });
    expect(aprov).toHaveLength(1);
    // o tratamento registra a multa FINAL (com a data efetiva) para a cobrança MANUAL; nenhuma cobrança é criada
    expect(aprov[0].detalhes).toMatchObject({ tipo: "RESCISAO_ANTECIPADA", multaPedidoCentavos: multa, multaFinalCentavos: Math.floor((10 * VALOR_ANUAL * 20 + 50) / 100), cobrancaAutomatica: false });
    expect(String((aprov[0].detalhes as { tratamentoDaMulta: string }).tratamentoDaMulta)).toContain("manual");
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: { notIn: ["PENDENTE", "CONFIRMADA", "CANCELADA"] } } })).toBe(0);
    hoje("2026-05-02");
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.estado).toBe("CANCELADA");
  });
});

// =========================================================================== ações da plataforma
describe("ações administrativas: permissão, justificativa e auditoria", () => {
  it("suspensão e liberação manuais exigem justificativa, prazo máximo e deixam rastro imutável", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    await expect(aplicarOverrideManual({ assinaturaId: c.assinaturaId, estado: "SUSPENSA", motivo: "curto", adminId: ids.usuarioAdmin })).rejects.toMatchObject({ codigo: "JUSTIFICATIVA_OBRIGATORIA" });
    await aplicarOverrideManual({ assinaturaId: c.assinaturaId, estado: "SUSPENSA", motivo: "fraude confirmada na cobrança", adminId: ids.usuarioAdmin });
    expect((await avaliarOrganizacao(ids.org, { conciliar: false })).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", suspensoManualmente: true });

    await expect(aplicarOverrideManual({ assinaturaId: c.assinaturaId, estado: "LIBERADA", motivo: "cliente pediu prazo para pagar", adminId: ids.usuarioAdmin })).rejects.toMatchObject({ codigo: "DATA_LIMITE_INVALIDA" });
    await expect(aplicarOverrideManual({ assinaturaId: c.assinaturaId, estado: "LIBERADA", motivo: "cliente pediu prazo para pagar", ate: "2026-06-01", adminId: ids.usuarioAdmin })).rejects.toMatchObject({ codigo: "DATA_LIMITE_INVALIDA" }); // > 30 dias
    await aplicarOverrideManual({ assinaturaId: c.assinaturaId, estado: "LIBERADA", motivo: "cliente pediu prazo para pagar", ate: "2026-03-10", adminId: ids.usuarioAdmin });
    expect((await avaliarOrganizacao(ids.org, { conciliar: false })).resultado!.acesso).toBe("LIBERADO");

    const acoes = await prisma.licencaHistorico.findMany({ where: { assinatura_id: c.assinaturaId, tipo: "ACAO", origem: "ADMIN" }, orderBy: { created_at: "asc" } });
    expect(acoes.map((a) => a.acao)).toEqual(["SUSPENDER_MANUAL", "LIBERAR_MANUAL"]);
    expect(acoes.every((a) => a.usuario_id === ids.usuarioAdmin && (a.motivo ?? "").length >= 10)).toBe(true);
    await expect(prisma.licencaHistorico.update({ where: { id: acoes[0].id }, data: { motivo: "alterado" } })).rejects.toThrow(/somente de acréscimo/);
    await expect(prisma.licencaHistorico.delete({ where: { id: acoes[0].id } })).rejects.toThrow(/somente de acréscimo/);
    // liberação vence na data limite
    hoje("2026-03-11");
    await removerOverrideManual({ assinaturaId: c.assinaturaId, motivo: "encerrando a liberação manual", adminId: ids.usuarioAdmin });
    expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).override_estado).toBeNull();
  });

  it("o banco recusa ação manual sem justificativa/autor (constraint)", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    await expect(prisma.assinatura.update({ where: { id: c.assinaturaId }, data: { override_estado: "SUSPENSA", override_motivo: "x", override_por: ids.usuarioAdmin } })).rejects.toThrow();
    await expect(prisma.assinatura.update({ where: { id: c.assinaturaId }, data: { override_estado: "LIBERADA", override_motivo: "justificativa longa o bastante", override_por: ids.usuarioAdmin } })).rejects.toThrow(); // sem data limite
  });

  it("alterar preço de plano é auditado e NÃO altera contratos já existentes (snapshot)", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    await definirPlano({ codigo: "ANUAL", valorCentavos: 99900, adesaoCentavos: 5000, adminId: ids.usuarioAdmin, motivo: "reajuste aprovado pela diretoria" });
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).valor_mensal_centavos).toBe(VALOR_ANUAL);
    expect((await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId } })).valor_centavos).toBe(VALOR_ANUAL);
    const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "PLANO_ALTERADO" } });
    expect(h.assinatura_id).toBeNull();
    expect(h.detalhes).toMatchObject({ plano: "ANUAL", antes: { valor: VALOR_ANUAL }, depois: { valor: 99900 } });
  });
});

// =========================================================================== bloqueio por API
describe("bloqueio no servidor: nenhuma chamada direta contorna a suspensão", () => {
  async function suspender() {
    const c = await contratar("MENSAL", "2026-03-04");
    hoje("2026-03-20");
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(await estadoDaAssinatura(c.assinaturaId)).toBe("SUSPENSA");
    return c;
  }
  const payloadVenda = (produtoId: string, caixaId: string, funcionarioId: string) => ({
    funcionario_id: funcionarioId,
    forma_pagamento: "pix" as const,
    total: 10,
    caixa_id: caixaId,
    dispositivo: "term-1",
    itens: [{ produto_id: produtoId, quantidade: 1, preco_unitario: 10 }],
  });
  async function lojaComCaixa() {
    const cat = await prisma.categoria.create({ data: { nome: "Bebidas" } });
    const prod = await prisma.produto.create({ data: { nome: "Água", categoria_id: cat.id, preco_venda: 10, preco_custo: 4 } });
    const func = await prisma.funcionario.create({ data: { nome: "Maria", cargo: "caixa", pin_hash: "x" } });
    const ger = await prisma.funcionario.create({ data: { nome: "Gil", cargo: "gerente", pin_hash: "x" } });
    const caixaId = randomUUID();
    await prisma.caixa.create({ data: { id: caixaId, terminal_id: "term-1", fundo_inicial_centavos: 10000, aberto_em: new Date(), aberto_por_funcionario_id: func.id, origem_abertura: "online" } });
    await prisma.movimentacaoEstoque.create({ data: { produto_id: prod.id, tipo: "entrada", quantidade: 50, funcionario_id: ger.id } });
    return { prod: prod.id, func: func.id, caixaId };
  }

  it("com a assinatura SUSPENSA: venda sincronizada, venda online, leituras e ações administrativas são recusadas; nada é gravado", async () => {
    const loja = await lojaComCaixa();
    await suspender();
    await entrarComo("op@loja.com");

    const venda = await sincronizarVendaAction(randomUUID(), payloadVenda(loja.prod, loja.caixaId, loja.func));
    expect(venda).toMatchObject({ sucesso: false, licencaSuspensa: true });
    expect(venda.requerLogin).toBeFalsy(); // não é "sessão expirada"
    expect(await prisma.venda.count()).toBe(0);

    const online = await finalizarVendaAction([{ produto_id: loja.prod, nome: "Água", preco_unitario: 10, quantidade: 1 }], "pix", "1234", loja.caixaId);
    expect(online.sucesso).toBe(false);
    expect(online.erroGeral).toMatch(/suspensa/i);
    expect(await prisma.venda.count()).toBe(0);

    await expect(criarProdutoAction({ nome: "Novo", categoria_id: randomUUID(), preco_venda: 1, preco_custo: 1 } as never, "1234")).resolves.toMatchObject({ sucesso: false });
    await entrarComo("admin@loja.com");
    await expect(listarCaixasAction({})).rejects.toThrow(/suspensa/i);
  });

  it("durante a suspensão continuam permitidos: login/sessão, tela Assinatura, cobranças, contratação/pagamento e sair", async () => {
    await suspender();
    await entrarComo("admin@loja.com");
    expect((await verificarSessaoAction()).autenticado).toBe(true);
    const painel = await obterPainelAssinaturaAction();
    expect(painel.sucesso).toBe(true);
    expect(painel.painel!.assinatura).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });
    expect(painel.painel!.cobrancas.length).toBeGreaterThan(0);
    expect((await atualizarSituacao()).sucesso).toBeDefined();
    await logoutAction();
  });

  it("o operador também consulta a tela Assinatura suspensa (somente leitura), mas não contrata, renova nem cancela", async () => {
    await suspender();
    await entrarComo("op@loja.com");
    expect((await obterPainelAssinaturaAction()).sucesso).toBe(true);
    expect((await solicitarCancelamentoAction("quero cancelar")).sucesso).toBe(false);
    expect((await contratarPlanoAction({ planoCodigo: "ANUAL", aceiteId: randomUUID() })).sucesso).toBe(false);
  });

  it("pagamento confirmado DESBLOQUEIA sozinho: a mesma venda recusada antes é aceita depois, sem duplicar", async () => {
    const loja = await lojaComCaixa();
    const c = await suspender();
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const p = payloadVenda(loja.prod, loja.caixaId, loja.func);
    expect(await sincronizarVendaAction(id, p)).toMatchObject({ sucesso: false, licencaSuspensa: true });

    hoje("2026-03-21");
    await pagar(c.subId, 1, "2026-03-04", VALOR_MENSAL / 100);
    await entrarComo("op@loja.com"); // 20 dias depois a sessão de teste expirou por inatividade (regra normal do sistema)
    const depois = await sincronizarVendaAction(id, p);
    expect(depois, JSON.stringify(depois)).toMatchObject({ sucesso: true });
    expect(await sincronizarVendaAction(id, p)).toMatchObject({ sucesso: true, jaExistia: true });
    expect(await prisma.venda.count()).toBe(1);
    expect(await prisma.movimentacaoEstoque.count({ where: { tipo: "venda" } })).toBe(1);
  });

  it("licenciamento DESLIGADO (padrão): nunca bloqueia, mesmo com atraso; sem assinatura registrada também não bloqueia", async () => {
    const loja = await lojaComCaixa();
    delete process.env.LICENCIAMENTO_ATIVO;
    await suspender();
    await entrarComo("op@loja.com");
    expect((await sincronizarVendaAction(randomUUID(), payloadVenda(loja.prod, loja.caixaId, loja.func))).sucesso).toBe(true);

    process.env.LICENCIAMENTO_ATIVO = "true";
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "licenca_notificacoes", "licenca_historico", "cobrancas", "contratos", "assinaturas" CASCADE');
    expect((await sincronizarVendaAction(randomUUID(), payloadVenda(loja.prod, loja.caixaId, loja.func))).sucesso).toBe(true);
  });

  it("suspensão e regularização NÃO apagam nem alteram vendas, estoque, caixa, usuários ou funcionários existentes", async () => {
    const loja = await lojaComCaixa();
    const c = await contratar("MENSAL", "2026-03-04");
    await entrarComo("op@loja.com"); // login DEPOIS de ajustar o relógio (a sessão expira por inatividade)
    expect((await sincronizarVendaAction(randomUUID(), payloadVenda(loja.prod, loja.caixaId, loja.func))).sucesso).toBe(true);
    const foto = async () => ({
      vendas: await prisma.venda.findMany({ orderBy: { id: "asc" } }),
      itens: await prisma.itemVenda.findMany({ orderBy: { id: "asc" } }),
      mov: await prisma.movimentacaoEstoque.count(),
      caixa: await prisma.movimentoCaixa.count(),
      usuarios: await prisma.usuario.findMany({ orderBy: { id: "asc" }, select: { id: true, email: true, papel: true, ativo: true, senha_hash: true } }),
      funcionarios: await prisma.funcionario.findMany({ orderBy: { id: "asc" } }),
      produtos: await prisma.produto.findMany({ orderBy: { id: "asc" } }),
    });
    const antes = await foto();
    hoje("2026-03-20");
    await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(await estadoDaAssinatura(c.assinaturaId)).toBe("SUSPENSA");
    expect(await foto()).toEqual(antes);
    hoje("2026-03-21");
    await pagar(c.subId, 1, "2026-03-04", VALOR_MENSAL / 100);
    expect(await foto()).toEqual(antes);
  });
});

async function atualizarSituacao() {
  const { atualizarSituacaoPagamentoAction } = await import("@/lib/licenca/actions");
  return atualizarSituacaoPagamentoAction();
}

// =========================================================================== área da plataforma (permissões)
describe("área da plataforma e permissões", () => {
  it("só o administrador da PLATAFORMA (sessão própria) acessa; administrador da loja e operador, mesmo logados, não", async () => {
    await contratar("MENSAL", "2026-03-04");
    await entrarComo("op@loja.com");
    expect((await listarPlataformaAction()).sucesso).toBe(false);
    await entrarComo("admin@loja.com");
    expect(await listarPlataformaAction()).toMatchObject({ sucesso: false, erro: expect.stringMatching(/plataforma/i) });
    expect((await definirPlanoAction({ codigo: "ANUAL", valorCentavos: 1, motivo: "tentando mudar o preço" })).sucesso).toBe(false);
    const a = await prisma.assinatura.findFirstOrThrow();
    expect((await aplicarOverrideAction({ assinaturaId: a.id, estado: "LIBERADA", motivo: "liberar a própria assinatura", ate: "2026-03-10" })).sucesso).toBe(false);
    expect(await prisma.licencaHistorico.count({ where: { origem: "ADMIN" } })).toBe(0);

    ambiente.cookies.clear();
    await entrarComoPlataforma();
    const r = await listarPlataformaAction();
    expect(r.sucesso).toBe(true);
    expect(r.assinaturas).toHaveLength(1);
    expect((await aplicarOverrideAction({ assinaturaId: a.id, estado: "SUSPENSA", motivo: "inadimplência recorrente comprovada" })).sucesso).toBe(true);
    expect(await prisma.licencaHistorico.count({ where: { origem: "ADMIN", acao: "SUSPENDER_MANUAL" } })).toBe(1);
  });

  it("sem PLATAFORMA_ADMIN_EMAILS configurado, ninguém é administrador da plataforma (nem com sessão já aberta)", async () => {
    await entrarComoPlataforma();
    expect((await listarPlataformaAction()).sucesso).toBe(true);
    delete process.env.PLATAFORMA_ADMIN_EMAILS; // a lista é conferida a CADA validação: remover o e-mail tira o acesso na hora
    expect((await listarPlataformaAction()).sucesso).toBe(false);
    ambiente.cookies.clear();
    expect(await autenticarPlataforma({ email: "dono@sysgc.com", senha: SENHA, ip: "10.0.0.2" })).toMatchObject({ ok: false, motivo: "credenciais" });
  });
});

// =========================================================================== isolamento entre clientes
describe("isolamento entre clientes (organizações)", () => {
  it("a situação, as cobranças e as notificações de uma organização não vazam nem afetam a outra", async () => {
    const a = await contratar("MENSAL", "2026-03-04");
    const org2 = (await prisma.organizacao.create({ data: { nome: "Outro Cliente" } })).id;
    hoje("2026-03-18"); // a outra organização contrata depois: 1ª parcela vence em 18/03
    const b0 = await contratarPlano({ organizacaoId: org2, planoCodigo: "ANUAL", nome: "Outro Cliente", documento: "11222333000181", usuarioId: null, ip: null, api, aceiteId: await aceitar("ANUAL", { organizacaoId: org2, nome: "Outro Cliente", documento: "11222333000181" }) });
    const b = { ...b0, subId: (await prisma.contrato.findUniqueOrThrow({ where: { id: b0.contratoId } })).asaas_subscription_id! };

    hoje("2026-03-20"); // A está suspensa (16 dias); B está no 2º dia de atraso (tolerância)
    const avA = await avaliarOrganizacao(ids.org, { conciliar: false });
    const avB = await avaliarOrganizacao(org2, { conciliar: false });
    expect(avA.resultado!.estado).toBe("SUSPENSA");
    expect(avB.resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO" });
    expect(avA.contexto!.cobrancas.every((x) => x.assinatura_id === a.assinaturaId)).toBe(true);
    expect(avB.contexto!.cobrancas).toHaveLength(12);
    expect(avB.contexto!.cobrancas.every((x) => x.assinatura_id === b.assinaturaId)).toBe(true);
    expect(await notifs(b.assinaturaId)).not.toContain("SUSPENSAO"); // sem suspensão: o atraso da A não contamina a B
    expect(await notifs(b.assinaturaId)).toContain("SEGUNDO_AVISO");
    expect(await notifs(a.assinaturaId)).toContain("SUSPENSAO");

    // pagamento da B nunca toca na A
    await receberWebhook(TOKEN, evento("evt_b1", "PAYMENT_RECEIVED", { id: "pay_b1", subscription: b.subId, status: "RECEIVED", value: VALOR_ANUAL / 100, dueDate: "2026-03-18" }));
    expect(await prisma.cobranca.count({ where: { assinatura_id: a.assinaturaId, status: "CONFIRMADA" } })).toBe(0);
    expect(await estadoDaAssinatura(a.assinaturaId)).toBe("SUSPENSA");

    // cada organização tem no máximo uma assinatura vigente
    await expect(prisma.assinatura.create({ data: { organizacao_id: ids.org, plano_id: (await prisma.plano.findFirstOrThrow()).id } })).rejects.toThrow();

    // a área da plataforma enxerga as duas; o painel do cliente só a da instalação
    const todas = await listarAssinaturasPlataforma();
    expect(todas.map((x) => x.organizacao).sort()).toEqual(["Conveniência União", "Outro Cliente"]);
    expect((await obterPainel()).organizacao!.nome).toBe("Conveniência União");
  });

  it("marcar avisos como lidos só afeta a organização da instalação (ids de outra organização são ignorados)", async () => {
    const a = await contratar("MENSAL", "2026-03-04");
    const org2 = (await prisma.organizacao.create({ data: { nome: "Outro Cliente" } })).id;
    const b = await contratarPlano({ organizacaoId: org2, planoCodigo: "MENSAL", nome: "Outro Cliente", documento: "11222333000181", usuarioId: null, ip: null, api, aceiteId: await aceitar("MENSAL", { organizacaoId: org2, nome: "Outro Cliente", documento: "11222333000181" }) });
    hoje("2026-03-10");
    await avaliarOrganizacao(ids.org, { conciliar: false });
    await avaliarOrganizacao(org2, { conciliar: false });
    const dela = await prisma.licencaNotificacao.findMany({ where: { assinatura_id: b.assinaturaId, destino: "CLIENTE" } });
    const minha = await prisma.licencaNotificacao.findMany({ where: { assinatura_id: a.assinaturaId, destino: "CLIENTE" } });
    expect(dela.length).toBeGreaterThan(0);
    await entrarComo("admin@loja.com");
    await marcarNotificacoesLidasAction([...dela.map((n) => n.id), ...minha.map((n) => n.id)]);
    expect((await prisma.licencaNotificacao.findMany({ where: { assinatura_id: a.assinaturaId, destino: "CLIENTE" } })).every((n) => n.lida_em !== null)).toBe(true);
    expect((await prisma.licencaNotificacao.findMany({ where: { assinatura_id: b.assinaturaId } })).every((n) => n.lida_em === null)).toBe(true);
    // avisos da plataforma nunca são marcados pelo cliente, nem pelo id
    const plat = await prisma.licencaNotificacao.findMany({ where: { assinatura_id: a.assinaturaId, destino: "PLATAFORMA" } });
    await marcarNotificacoesLidasAction(plat.map((n) => n.id));
    expect((await prisma.licencaNotificacao.findMany({ where: { assinatura_id: a.assinaturaId, destino: "PLATAFORMA" } })).every((n) => n.lida_em === null)).toBe(true);
  });
});

// =========================================================================== notificações sem fingir e-mail
describe("notificações dentro do sistema (sem fingir e-mail)", () => {
  it("o canal externo fica NAO_CONFIGURADO: nenhuma notificação é marcada como enviada por e-mail", async () => {
    const c = await contratar("MENSAL", "2026-03-04");
    for (const d of ["2026-03-04", "2026-03-09", "2026-03-14"]) {
      hoje(d);
      await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    }
    const todas = await prisma.licencaNotificacao.findMany({ where: { assinatura_id: c.assinaturaId } });
    expect(todas.filter((n) => n.destino === "CLIENTE")).toHaveLength(3);
    expect(todas.filter((n) => n.destino === "PLATAFORMA").map((n) => n.tipo).sort()).toEqual(["INADIMPLENCIA_PLATAFORMA", "SUSPENSAO_PLATAFORMA"]);
    expect(todas.every((n) => n.email_status === "NAO_CONFIGURADO")).toBe(true);
    const painel = await obterPainel();
    expect(painel.notificacoes).toHaveLength(3); // o painel do cliente não mostra os avisos da plataforma
    expect(painel.notificacoes.every((n) => n.email === "NAO_CONFIGURADO")).toBe(true);
  });
});

// =========================================================================== migration
// =========================================================================== regras dos dois contratos
async function reiniciarLicenca() {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "licenca_notificacoes","licenca_historico","eventos_asaas","cobrancas","contratos","assinaturas","organizacoes" RESTART IDENTITY CASCADE');
  api = new FakeAsaas();
  ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
}
const dia = (d: Date) => d.toISOString().slice(0, 10);
const vencimentosDe = async (contratoId: string) => (await prisma.cobranca.findMany({ where: { contrato_id: contratoId }, orderBy: { numero_parcela: "asc" } })).map((c) => dia(c.vencimento));

describe("os dois planos têm contrato inicial de 12 meses", () => {
  it("Plano A (anual fechado): 12 parcelas, termina em 12 meses, sem recorrência; Plano B: mínimo de 12 meses, sem fim, recorrência contínua", async () => {
    const a = await contratar("ANUAL", "2026-03-15");
    expect(a.contrato).toMatchObject({ tipo: "ANUAL", parcelas_previstas: 12 });
    expect(dia(a.contrato.fim!)).toBe("2027-03-15");
    expect(api.assinaturas.get(a.subId)!.entrada).toMatchObject({ maxPayments: 12, endDate: "2027-02-15" });
    const painelA = (await obterPainel()).assinatura!;
    expect(painelA).toMatchObject({ recorrente: false, prazoMinimoAte: "2027-03-15", planoNome: "Plano anual fechado", parcelasPrevistas: 12 });

    await reiniciarLicenca();
    const b = await contratar("MENSAL", "2026-03-15");
    expect(b.contrato).toMatchObject({ tipo: "MENSAL", parcelas_previstas: null, fim: null });
    expect(api.assinaturas.get(b.subId)!.entrada.maxPayments).toBeUndefined();
    expect(api.assinaturas.get(b.subId)!.entrada.endDate).toBeUndefined();
    const painelB = (await obterPainel()).assinatura!;
    expect(painelB).toMatchObject({ recorrente: true, prazoMinimoAte: "2027-03-15", podeCancelar: true, rescisaoAntecipada: true, planoNome: "Plano anual com recorrência contínua", parcelasPrevistas: null });

    const painel = await obterPainel();
    expect(painel.planos.map((p) => [p.codigo, p.nome, p.mesesContrato])).toEqual([["ANUAL", "Plano anual fechado", 12], ["MENSAL", "Plano anual com recorrência contínua", 12]]);
  });

  it("Plano A: após a 12ª parcela o contrato termina e NENHUMA cobrança nem assinatura nova é criada; continuar exige aceite expresso de novo contrato", async () => {
    const c = await contratar("ANUAL", "2026-03-04");
    for (let n = 1; n <= 12; n++) {
      const venc = somarMeses("2026-03-04", n - 1);
      hoje(venc);
      await pagar(c.subId, n, venc);
    }
    hoje("2027-03-04");
    const av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(av.resultado!.estado).toBe("ENCERRADA");
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).status).toBe("ENCERRADO");
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(12);
    expect(await prisma.contrato.count()).toBe(1);
    expect(api.assinaturas.size).toBe(1);
    expect(api.cancelamentos).toEqual([]);
    // só o aceite expresso cria o novo contrato
    await renovarContrato({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, ip: null, api, aceiteId: await aceitarRenovacao(c.assinaturaId) });
    expect(await prisma.contrato.count()).toBe(2);
  });

  it("Plano B: depois da 12ª parcela a recorrência CONTINUA (contrato ativo, próxima parcela projetada, assinatura do Asaas intacta, sem novo contrato)", async () => {
    const c = await mensalPronta("2026-03-04"); // 12 pagas; relógio no fim do prazo mínimo
    expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).status).toBe("ATIVO");
    const treze = await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId, numero_parcela: 13 } });
    expect(treze).toMatchObject({ status: "PENDENTE" });
    expect(dia(treze.vencimento)).toBe("2027-03-04");
    expect(api.cancelamentos).toEqual([]);
    expect(api.assinaturas.get(c.subId)!.cancelada).toBe(false);

    const av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(av.resultado).toMatchObject({ parcelasPagas: 12, parcelasPrevistas: null, avisoRenovacao: false, diasParaFimContrato: null });
    expect(av.resultado!.estado).not.toBe("ENCERRADA");
    expect(av.contrato!.fim).toBeNull();

    // e o ciclo segue: 13ª e 14ª pagas, 15ª já projetada; continua sendo um único contrato
    hoje("2027-03-04");
    await pagar(c.subId, 13, "2027-03-04", VALOR_MENSAL / 100);
    hoje("2027-04-04");
    await pagar(c.subId, 14, "2027-04-04", VALOR_MENSAL / 100);
    expect(dia((await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId, numero_parcela: 15 } })).vencimento)).toBe("2027-05-04");
    expect(await prisma.contrato.count()).toBe(1);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId, status: "CONFIRMADA" } })).toBe(14);
  });

  it("contrato MENSAL já existente (gravado antes desta regra): o prazo mínimo parte do início gravado, sem alterar nenhum registro", async () => {
    const plano = await prisma.plano.findUniqueOrThrow({ where: { codigo: "MENSAL" } });
    const a = await prisma.assinatura.create({ data: { organizacao_id: ids.org, plano_id: plano.id } });
    const k = await prisma.contrato.create({ data: { assinatura_id: a.id, ciclo_numero: 1, tipo: "MENSAL", valor_mensal_centavos: VALOR_MENSAL, inicio: new Date("2026-03-04T00:00:00Z"), aceite_em: new Date() } });
    await prisma.cobranca.create({ data: { contrato_id: k.id, assinatura_id: a.id, numero_parcela: 1, vencimento: new Date("2026-03-04T00:00:00Z"), valor_centavos: VALOR_MENSAL, status: "CONFIRMADA" } });
    const imutaveis = async () => (await prisma.contrato.findMany()).map(({ status: _s, updated_at: _u, ...resto }) => resto); // o status é derivado (aguardando → ativo) e pode ser reavaliado
    const antes = await imutaveis();
    hoje("2026-12-01");
    expect((await obterPainel()).assinatura).toMatchObject({ prazoMinimoAte: "2027-03-04", podeCancelar: true, rescisaoAntecipada: true, recorrente: true });
    expect((await demonstrarCancelamento({ assinaturaId: a.id })).situacao).toBe("ANTES_DO_PRAZO_MINIMO"); // só calcula: nada é gravado
    expect(await imutaveis()).toEqual(antes); // início (âncora), valor, tipo, ciclo e aceite permanecem como gravados
    hoje("2027-03-04");
    expect((await solicitarCancelamento({ assinaturaId: a.id, usuarioId: null, motivo: "prazo cumprido", api })).efetivadoEm).toBe("2027-03-04"); // período já pago (parcela 1) terminou há muito: efetiva hoje
  });
});

describe("vencimentos acompanham o dia da contratação", () => {
  const casos: [string, Record<number, string>][] = [
    ["2026-01-15", { 0: "2026-01-15", 1: "2026-02-15", 11: "2026-12-15" }],
    ["2026-01-30", { 0: "2026-01-30", 1: "2026-02-28", 2: "2026-03-30", 3: "2026-04-30", 4: "2026-05-30" }],
    ["2026-01-31", { 0: "2026-01-31", 1: "2026-02-28", 2: "2026-03-31", 3: "2026-04-30", 10: "2026-11-30", 11: "2026-12-31" }],
    ["2028-01-31", { 1: "2028-02-29", 2: "2028-03-31" }], // ano bissexto
    ["2028-01-30", { 1: "2028-02-29", 2: "2028-03-30" }],
    ["2026-12-31", { 1: "2027-01-31", 2: "2027-02-28", 3: "2027-03-31" }], // virada de ano
  ];
  it.each(casos)("contratação em %s (Plano A): 12 cobranças ancoradas, 1ª na data, Asaas recebe a mesma âncora e a 12ª como endDate", async (diaContrato, pontos) => {
    await reiniciarLicenca();
    const c = await contratar("ANUAL", diaContrato);
    const venc = await vencimentosDe(c.contratoId);
    expect(venc).toEqual(gerarCronograma(diaContrato, 12).map((p) => p.vencimento));
    expect(venc[0]).toBe(diaContrato); // 1ª parcela NA data da contratação
    for (const [i, esperado] of Object.entries(pontos)) expect(venc[Number(i)], `parcela ${Number(i) + 1}`).toBe(esperado);
    expect(dia(c.contrato.inicio)).toBe(diaContrato);
    expect(dia(c.contrato.fim!)).toBe(fimDoContratoAnual(diaContrato));
    const enviado = api.assinaturas.get(c.subId)!.entrada;
    expect(enviado.nextDueDate).toBe(diaContrato);
    expect(enviado.endDate).toBe(venc[11]); // coerente com o calendário interno
    expect(enviado.maxPayments).toBe(12);
  });

  it("não há deslocamento por UTC: contratar às 23h30 em São Paulo (02h30 UTC do dia seguinte) ancora no dia de São Paulo", async () => {
    await reiniciarLicenca();
    vi.setSystemTime(new Date("2026-03-01T02:30:00Z")); // 28/02 23h30 em São Paulo
    const c1 = await contratar("ANUAL");
    expect(dia(c1.contrato.inicio)).toBe("2026-02-28");
    expect((await vencimentosDe(c1.contratoId)).slice(0, 3)).toEqual(["2026-02-28", "2026-03-28", "2026-04-28"]);
    expect(api.assinaturas.get(c1.subId)!.entrada.nextDueDate).toBe("2026-02-28");

    await reiniciarLicenca();
    vi.setSystemTime(new Date("2026-03-01T03:00:00Z")); // 00h00 de 01/03 em São Paulo
    const c2 = await contratar("ANUAL");
    expect(dia(c2.contrato.inicio)).toBe("2026-03-01");

    await reiniciarLicenca();
    vi.setSystemTime(new Date("2027-01-01T01:00:00Z")); // 31/12 22h em São Paulo (virada de ano em UTC)
    const c3 = await contratar("MENSAL");
    expect(dia(c3.contrato.inicio)).toBe("2026-12-31");
    expect((await vencimentosDe(c3.contratoId))[0]).toBe("2026-12-31");
  });

  it("Plano B: a próxima parcela projetada parte SEMPRE da âncora original (31/01 → 28/02 → 31/03 → 30/04), inclusive em ano bissexto", async () => {
    await reiniciarLicenca();
    const c = await contratar("MENSAL", "2026-01-31");
    const esperado = ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30"];
    expect(await vencimentosDe(c.contratoId)).toEqual([esperado[0]]); // a 1ª, no dia da contratação
    for (let n = 1; n < esperado.length; n++) {
      hoje(esperado[n - 1]);
      await pagar(c.subId, n, esperado[n - 1], VALOR_MENSAL / 100);
      expect((await vencimentosDe(c.contratoId))[n], `parcela ${n + 1}`).toBe(esperado[n]);
    }
    await reiniciarLicenca();
    const b = await contratar("MENSAL", "2028-01-31");
    hoje("2028-01-31");
    await pagar(b.subId, 1, "2028-01-31", VALOR_MENSAL / 100);
    hoje("2028-02-29");
    await pagar(b.subId, 2, "2028-02-29", VALOR_MENSAL / 100);
    expect((await vencimentosDe(b.contratoId)).slice(0, 3)).toEqual(["2028-01-31", "2028-02-29", "2028-03-31"]);
  });

  it("se o Asaas informar outro vencimento, o dele vale para a cobrança, a divergência fica REGISTRADA e a âncora interna não muda", async () => {
    await reiniciarLicenca();
    const c = await contratar("MENSAL", "2026-01-31");
    hoje("2026-01-31");
    await pagar(c.subId, 1, "2026-01-31", VALOR_MENSAL / 100);
    // o Asaas gera a 2ª cobrança com vencimento diferente do calendário interno (28/02)
    await receberWebhook(TOKEN, evento("evt_div", "PAYMENT_CREATED", { id: "pay_div2", subscription: c.subId, status: "PENDING", value: VALOR_MENSAL / 100, dueDate: "2026-03-02" }, "2026-02-01 10:00:00"));
    const p2 = await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId, numero_parcela: 2 } });
    expect(dia(p2.vencimento)).toBe("2026-03-02");
    expect(p2.asaas_payment_id).toBe("pay_div2");
    const reg = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "VENCIMENTO_AJUSTADO_PELO_ASAAS" } });
    expect(reg.detalhes).toEqual({ de: "2026-02-28", para: "2026-03-02" });
    expect(dia((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } })).inicio)).toBe("2026-01-31"); // âncora permanente
    hoje("2026-03-02");
    await receberWebhook(TOKEN, evento("evt_div_pg", "PAYMENT_RECEIVED", { id: "pay_div2", subscription: c.subId, status: "RECEIVED", value: VALOR_MENSAL / 100, dueDate: "2026-03-02" }, "2026-03-02 10:00:00"));
    expect(dia((await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId, numero_parcela: 3 } })).vencimento)).toBe("2026-03-31"); // volta ao dia original
  });
});

describe("estrutura do banco", () => {
  it("planos nascem SEM preço e as tabelas novas têm constraints de integridade", async () => {
    const constraints = await prisma.$queryRaw<{ conname: string }[]>`SELECT conname FROM pg_constraint WHERE conname IN ('assinaturas_estado_check','cobrancas_status_check','contratos_anual_check','assinaturas_override_check','planos_tolerancia_check')`;
    expect(constraints).toHaveLength(5);
    await expect(prisma.assinatura.create({ data: { organizacao_id: ids.org, plano_id: (await prisma.plano.findFirstOrThrow()).id, estado: "QUALQUER" } })).rejects.toThrow();
    await expect(prisma.plano.update({ where: { codigo: "ANUAL" }, data: { dias_aviso_atraso: 10, dias_suspensao: 5 } })).rejects.toThrow();
    await expect(prisma.cobranca.create({ data: { contrato_id: randomUUID(), assinatura_id: randomUUID(), numero_parcela: 1, vencimento: new Date(), valor_centavos: 1 } })).rejects.toThrow(); // FK
  });
});

// =========================================================================== tolerância de 7 dias e cortesia administrativa
describe("tolerância de 7 dias, falha de cartão e cortesia administrativa", () => {
  // Parcela 1 vence 2026-03-04 → tolerância 05 a 11/03 → suspensão em 12/03.
  const VENC = "2026-03-04";
  const dia = async (id: string, d: string) => {
    hoje(d);
    return persistirAvaliacao(id, "SISTEMA");
  };
  const donoId = async () => (await prisma.administradorPlataforma.findUniqueOrThrow({ where: { email: "dono@sysgc.com" } })).id;
  const notifsPlat = async (assinaturaId: string) => (await prisma.licencaNotificacao.findMany({ where: { assinatura_id: assinaturaId, destino: "PLATAFORMA" }, orderBy: { created_at: "asc" } })).map((n) => n.tipo);
  const cobranca1 = (contratoId: string) => prisma.cobranca.findFirstOrThrow({ where: { contrato_id: contratoId, numero_parcela: 1 } });
  const cortesias = (assinaturaId: string) => prisma.licencaCortesia.findMany({ where: { assinatura_id: assinaturaId }, orderBy: { created_at: "asc" } });
  const recusar = (subId: string, eventoId: string, quando = "2026-03-04 10:00:00") =>
    pagar(subId, 1, VENC, VALOR_MENSAL / 100, { evento: "PAYMENT_CREDIT_CARD_CAPTURE_REFUSED", status: "PENDING", eventoId, quando });

  async function suspensa(plano: "ANUAL" | "MENSAL" = "MENSAL") {
    const c = await contratar(plano, VENC);
    await dia(c.assinaturaId, "2026-03-12");
    expect(await estadoDaAssinatura(c.assinaturaId)).toBe("SUSPENSA");
    return c;
  }

  describe("a regra dos 7 dias", () => {
    it.each(["MENSAL", "ANUAL"] as const)("%s: vence dia 4 → 05 a 11 liberado, 12 suspensa; a parcela segue devida", async (plano) => {
      const c = await contratar(plano, VENC);
      const valor = plano === "MENSAL" ? VALOR_MENSAL : VALOR_ANUAL;
      expect((await dia(c.assinaturaId, VENC)).resultado).toMatchObject({ estado: "PAGAMENTO_PENDENTE", acesso: "LIBERADO", suspensaoEm: "2026-03-12" });
      for (const d of ["05", "08", "11"]) expect((await dia(c.assinaturaId, `2026-03-${d}`)).resultado, d).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO" });
      expect((await dia(c.assinaturaId, "2026-03-12")).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", fimTolerancia: "2026-03-11" });
      const cob = await cobranca1(c.contratoId);
      expect(cob).toMatchObject({ status: "PENDENTE", valor_centavos: valor });
    });
    it("a tolerância é fixa para todos os planos: as colunas antigas (5/10 dias) não são mais lidas", async () => {
      await prisma.plano.update({ where: { codigo: "MENSAL" }, data: { dias_aviso_atraso: 1, dias_suspensao: 2 } });
      const c = await contratar("MENSAL", VENC);
      expect((await dia(c.assinaturaId, "2026-03-11")).resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO" });
    });
    it("pagamento confirmado no sétimo dia regulariza; confirmado depois da suspensão desbloqueia sozinho, com histórico", async () => {
      const c = await contratar("MENSAL", VENC);
      await dia(c.assinaturaId, "2026-03-11");
      expect((await pagar(c.subId, 1, VENC, VALOR_MENSAL / 100, { quando: "2026-03-11 09:00:00" })).http).toBe(200);
      expect((await dia(c.assinaturaId, "2026-03-12")).resultado!.acesso).toBe("LIBERADO");

      await reiniciarLicenca();
      const d = await contratar("MENSAL", VENC);
      await dia(d.assinaturaId, "2026-03-20");
      expect(await estadoDaAssinatura(d.assinaturaId)).toBe("SUSPENSA");
      hoje("2026-03-21");
      await pagar(d.subId, 1, VENC, VALOR_MENSAL / 100, { quando: "2026-03-21 09:00:00" });
      expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: d.assinaturaId } })).estado).not.toBe("SUSPENSA");
      expect(await notifs(d.assinaturaId)).toEqual(expect.arrayContaining(["SUSPENSAO", "PAGAMENTO_CONFIRMADO", "REATIVACAO"]));
    });
  });

  describe("cartão recusado, cancelado, expirado ou cobrança automática que falhou", () => {
    it("recusa é FALHA DE PAGAMENTO: o contrato e a recorrência continuam; a parcela fica pendente; nada é cancelado ou apagado", async () => {
      const c = await contratar("MENSAL", VENC);
      expect((await recusar(c.subId, "evt_rec1")).http).toBe(200);
      const cob = await cobranca1(c.contratoId);
      expect(cob.status).toBe("RECUSADA");
      const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
      expect(contrato.status).not.toBe("CANCELADO");
      expect(contrato.asaas_subscription_id).toBe(c.subId);
      expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).estado).not.toBe("CANCELADA");
      expect(api.cancelamentos).toEqual([]); // nada foi cancelado no Asaas
      expect(await prisma.cobranca.count({ where: { contrato_id: c.contratoId } })).toBe(1); // nada apagado nem criado
      hoje("2026-03-06");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO" });
      hoje("2026-03-12");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ estado: "SUSPENSA" });
      expect((await cobranca1(c.contratoId)).status).toBe("RECUSADA"); // a dívida continua
    });

    it("cliente é orientado (vencimento, valor, 7 dias, data exata da suspensão) e a plataforma é avisada; sem duplicar com evento repetido", async () => {
      const c = await contratar("MENSAL", VENC);
      await recusar(c.subId, "evt_rec1");
      await recusar(c.subId, "evt_rec1"); // mesmo id: idempotente
      await recusar(c.subId, "evt_rec2", "2026-03-04 10:00:00"); // outro id, mesmo fato
      for (let i = 0; i < 3; i++) await dia(c.assinaturaId, "2026-03-06");
      const n = await prisma.licencaNotificacao.findMany({ where: { assinatura_id: c.assinaturaId } });
      const falha = n.filter((x) => x.tipo === "FALHA_PAGAMENTO");
      expect(falha).toHaveLength(1);
      expect(falha[0].destino).toBe("CLIENTE");
      expect(falha[0].mensagem).toMatch(/04\/03\/2026/);
      expect(falha[0].mensagem).toMatch(/R\$ 150,00/);
      expect(falha[0].mensagem).toMatch(/7 dias corridos/);
      expect(falha[0].mensagem).toMatch(/12\/03\/2026/);
      expect(falha[0].mensagem).toMatch(/Atualize o cartão/);
      const plat = n.filter((x) => x.destino === "PLATAFORMA" && x.tipo === "INADIMPLENCIA_PLATAFORMA");
      expect(plat).toHaveLength(1);
      expect(plat[0].mensagem).toMatch(/Conveniência União/);
      expect(plat[0].mensagem).toMatch(/parcela 1/);
      expect(plat[0].mensagem).toMatch(/recusada/);
      expect(plat[0].mensagem).toMatch(/sem prazo de cortesia/);
      expect(n.every((x) => x.email_status === "NAO_CONFIGURADO")).toBe(true);
    });

    it("tentativa de cobrança, cadastro/atualização de cartão e eventos informativos NUNCA quitam nem desbloqueiam", async () => {
      const c = await suspensa();
      hoje("2026-03-13");
      await recusar(c.subId, "evt_rec1", "2026-03-13 09:00:00");
      await pagar(c.subId, 1, VENC, VALOR_MENSAL / 100, { evento: "PAYMENT_UPDATED", status: "PENDING", quando: "2026-03-13 09:05:00" });
      await pagar(c.subId, 1, VENC, VALOR_MENSAL / 100, { evento: "PAYMENT_OVERDUE", status: "OVERDUE", quando: "2026-03-13 09:06:00" });
      await pagar(c.subId, 1, VENC, VALOR_MENSAL / 100, { evento: "PAYMENT_CONFIRMED", status: "PENDING", quando: "2026-03-13 09:07:00" }); // evento "de pagamento" sem status de pago
      const cob = await cobranca1(c.contratoId);
      expect(cob.status).not.toBe("CONFIRMADA");
      expect(cob.paga_em).toBeNull();
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });
    });

    it("webhook fora de ordem: recusa ATRASADA não desfaz um pagamento já confirmado", async () => {
      const c = await contratar("MENSAL", VENC);
      hoje("2026-03-05");
      await pagar(c.subId, 1, VENC, VALOR_MENSAL / 100, { quando: "2026-03-05 10:05:00" });
      await recusar(c.subId, "evt_velho", "2026-03-05 10:00:00"); // chega depois, mas é mais antigo
      expect((await cobranca1(c.contratoId)).status).toBe("CONFIRMADA");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.acesso).toBe("LIBERADO");
    });

    it("pagamento confirmado pelo Asaas depois da recusa (cartão novo) quita e desbloqueia, preservando o histórico", async () => {
      const c = await contratar("MENSAL", VENC);
      await recusar(c.subId, "evt_rec1");
      await dia(c.assinaturaId, "2026-03-12");
      expect(await estadoDaAssinatura(c.assinaturaId)).toBe("SUSPENSA");
      hoje("2026-03-13");
      await pagar(c.subId, 1, VENC, VALOR_MENSAL / 100, { quando: "2026-03-13 09:00:00" });
      expect((await cobranca1(c.contratoId)).status).toBe("CONFIRMADA");
      expect((await prisma.assinatura.findUniqueOrThrow({ where: { id: c.assinaturaId } })).estado).not.toBe("SUSPENSA");
      expect(await notifs(c.assinaturaId)).toEqual(expect.arrayContaining(["FALHA_PAGAMENTO", "SUSPENSAO", "PAGAMENTO_CONFIRMADO", "REATIVACAO"]));
    });

    it("falha de comunicação com o Asaas no 8º dia: suspensão adiada; webhook atrasado depois recupera o pagamento", async () => {
      process.env.ASAAS_API_KEY = "k";
      const c = await contratar("MENSAL", VENC);
      api.falha = transitorio();
      hoje("2026-03-12");
      expect((await avaliarOrganizacao(ids.org, { api })).resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", suspensaoAdiadaPorVerificacao: true });
      expect((await cobranca1(c.contratoId)).status).toBe("PENDENTE"); // nem paga nem inadimplência presumida
      api.falha = null;
      api.pagamentos = [{ id: "pay_r", subscription: c.subId, status: "RECEIVED", value: VALOR_MENSAL / 100, dueDate: VENC, paymentDate: "2026-03-10" }];
      hoje("2026-03-13");
      const av = await avaliarOrganizacao(ids.org, { api });
      expect(av.resultado!.acesso).toBe("LIBERADO");
      expect((await cobranca1(c.contratoId)).status).toBe("CONFIRMADA"); // conciliação de pagamento aprovado com webhook atrasado
    });
  });

  describe("prazo adicional de cortesia", () => {
    it("ANTES do fim da tolerância: nova data-limite, auditoria imutável, notificação ao cliente; nada financeiro muda", async () => {
      const c = await contratar("MENSAL", VENC);
      await dia(c.assinaturaId, "2026-03-10");
      const antes = { cob: await cobranca1(c.contratoId), contrato: await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } }), total: await prisma.cobranca.count({ where: { assinatura_id: c.assinaturaId } }) };
      const dono = await donoId();
      const r = await concederCortesia({ assinaturaId: c.assinaturaId, dias: 5, justificativa: "cliente pediu mais prazo para trocar o cartão", adminId: dono });
      expect(r).toMatchObject({ limiteAnterior: "2026-03-11", limiteResultante: "2026-03-16", suspensaoEfetivaEm: "2026-03-17" });
      expect((await dia(c.assinaturaId, "2026-03-16")).resultado).toMatchObject({ acesso: "LIBERADO", cortesiaAte: "2026-03-16", suspensaoEm: "2026-03-17", suspensaoPadraoEm: "2026-03-12" });
      expect((await dia(c.assinaturaId, "2026-03-17")).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });

      const [linha] = await cortesias(c.assinaturaId);
      expect(linha).toMatchObject({ dias: 5, concedida_por: dono, justificativa: "cliente pediu mais prazo para trocar o cartão" });
      expect(dia_(linha.vencimento_original)).toBe(VENC);
      expect(dia_(linha.fim_tolerancia)).toBe("2026-03-11");
      const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "CORTESIA_CONCEDIDA" } });
      expect(h).toMatchObject({ origem: "ADMIN", usuario_id: dono, assinatura_id: c.assinaturaId });
      expect(h.motivo).toMatch(/trocar o cartão/);
      expect(await notifs(c.assinaturaId)).toContain("CORTESIA");
      const msg = (await prisma.licencaNotificacao.findFirstOrThrow({ where: { assinatura_id: c.assinaturaId, tipo: "CORTESIA" } })).mensagem;
      expect(msg).toMatch(/16\/03\/2026/);
      expect(msg).toMatch(/17\/03\/2026/);
      expect(msg).toMatch(/não quita/);

      // a cortesia não tocou em dívida, valor, vencimento, contrato, parcelas nem Asaas
      const depois = await cobranca1(c.contratoId);
      expect(depois).toMatchObject({ status: antes.cob.status, valor_centavos: antes.cob.valor_centavos, vencimento: antes.cob.vencimento, asaas_payment_id: antes.cob.asaas_payment_id });
      const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
      expect(contrato).toMatchObject({ inicio: antes.contrato.inicio, fim: antes.contrato.fim, valor_mensal_centavos: antes.contrato.valor_mensal_centavos, asaas_subscription_id: antes.contrato.asaas_subscription_id });
      expect(contrato.status).not.toBe("CANCELADO");
      expect(await prisma.cobranca.count({ where: { assinatura_id: c.assinaturaId } })).toBe(antes.total);
      expect(api.cancelamentos).toEqual([]);
      // e não é pagamento
      expect(await notifs(c.assinaturaId)).not.toContain("PAGAMENTO_CONFIRMADO");
    });

    it("DEPOIS da suspensão: restabelece o acesso pelos dias concedidos sem pagar a parcela; ao expirar, suspende de novo", async () => {
      const c = await suspensa();
      const dono = await donoId();
      hoje("2026-03-20");
      const r = await concederCortesia({ assinaturaId: c.assinaturaId, dias: 3, justificativa: "negociação de pagamento em andamento", adminId: dono });
      expect(r.limiteAnterior).toBe("2026-03-11");
      expect(r.limiteResultante).toBe("2026-03-23"); // a base é HOJE: a cortesia tem efeito real
      const av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
      expect(av.resultado).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", cortesiaVigente: true });
      expect((await cobranca1(c.contratoId)).status).toBe("PENDENTE");
      const reativ = await prisma.licencaNotificacao.findFirstOrThrow({ where: { assinatura_id: c.assinaturaId, tipo: "REATIVACAO" } });
      expect(reativ.mensagem).toMatch(/cortesia/);
      expect(reativ.mensagem).not.toMatch(/pagamento foi confirmado/);
      expect((await dia(c.assinaturaId, "2026-03-23")).resultado!.acesso).toBe("LIBERADO");
      expect((await dia(c.assinaturaId, "2026-03-24")).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });
      expect((await cobranca1(c.contratoId)).status).toBe("PENDENTE"); // dívida intacta
    });

    it("concessões sucessivas preservam cada registro e acumulam a data-limite", async () => {
      const c = await contratar("MENSAL", VENC);
      const dono = await donoId();
      hoje("2026-03-10");
      await concederCortesia({ assinaturaId: c.assinaturaId, dias: 2, justificativa: "primeira concessão de teste", adminId: dono });
      hoje("2026-03-12");
      const r2 = await concederCortesia({ assinaturaId: c.assinaturaId, dias: 4, justificativa: "segunda concessão de teste", adminId: dono });
      expect(r2).toMatchObject({ limiteAnterior: "2026-03-13", limiteResultante: "2026-03-17" });
      const todas = await cortesias(c.assinaturaId);
      expect(todas.map((x) => [x.dias, dia_(x.limite_anterior), dia_(x.limite_resultante)])).toEqual([
        [2, "2026-03-11", "2026-03-13"],
        [4, "2026-03-13", "2026-03-17"],
      ]);
      expect((await dia(c.assinaturaId, "2026-03-17")).resultado!.acesso).toBe("LIBERADO");
      expect((await dia(c.assinaturaId, "2026-03-18")).resultado!.acesso).toBe("SOMENTE_ASSINATURA");
      expect(await prisma.licencaHistorico.count({ where: { acao: "CORTESIA_CONCEDIDA" } })).toBe(2);
    });

    it("pagamento durante a cortesia quita normalmente; a cortesia e a auditoria permanecem", async () => {
      const c = await contratar("MENSAL", VENC);
      const dono = await donoId();
      hoje("2026-03-11");
      await concederCortesia({ assinaturaId: c.assinaturaId, dias: 5, justificativa: "prazo para o cliente regularizar", adminId: dono });
      hoje("2026-03-14");
      await pagar(c.subId, 1, VENC, VALOR_MENSAL / 100, { quando: "2026-03-14 09:00:00" });
      expect((await cobranca1(c.contratoId)).status).toBe("CONFIRMADA");
      expect((await dia(c.assinaturaId, "2026-03-30")).resultado!.acesso).toBe("LIBERADO"); // a próxima parcela só vence em abril
      expect(await cortesias(c.assinaturaId)).toHaveLength(1);
      expect(await prisma.licencaHistorico.count({ where: { acao: "CORTESIA_CONCEDIDA" } })).toBe(1);
    });

    it("justificativa obrigatória, dias válidos, só para parcela vencida e ainda devida", async () => {
      const c = await contratar("ANUAL", VENC);
      const dono = await donoId();
      hoje("2026-03-10");
      await expect(concederCortesia({ assinaturaId: c.assinaturaId, dias: 3, justificativa: "curta", adminId: dono })).rejects.toMatchObject({ codigo: "JUSTIFICATIVA_OBRIGATORIA" });
      await expect(concederCortesia({ assinaturaId: c.assinaturaId, dias: 3, justificativa: "          ", adminId: dono })).rejects.toMatchObject({ codigo: "JUSTIFICATIVA_OBRIGATORIA" });
      for (const dias of [0, -2, 1.5, 366, Number.NaN]) {
        await expect(concederCortesia({ assinaturaId: c.assinaturaId, dias, justificativa: "justificativa suficiente aqui", adminId: dono }), String(dias)).rejects.toMatchObject({ codigo: "DIAS_INVALIDOS" });
      }
      const futura = await prisma.cobranca.findFirstOrThrow({ where: { contrato_id: c.contratoId, numero_parcela: 2 } });
      await expect(concederCortesia({ assinaturaId: c.assinaturaId, cobrancaId: futura.id, dias: 3, justificativa: "justificativa suficiente aqui", adminId: dono })).rejects.toMatchObject({ codigo: "PARCELA_NAO_VENCIDA" });
      await pagar(c.subId, 1, VENC, VALOR_ANUAL / 100, { quando: "2026-03-10 09:00:00" });
      const paga = await cobranca1(c.contratoId);
      await expect(concederCortesia({ assinaturaId: c.assinaturaId, cobrancaId: paga.id, dias: 3, justificativa: "justificativa suficiente aqui", adminId: dono })).rejects.toMatchObject({ codigo: "SEM_DIVIDA" });
      await expect(concederCortesia({ assinaturaId: randomUUID(), dias: 3, justificativa: "justificativa suficiente aqui", adminId: dono })).rejects.toMatchObject({ codigo: "ASSINATURA_INEXISTENTE" });
      expect(await cortesias(c.assinaturaId)).toHaveLength(0);
      expect(await prisma.licencaHistorico.count({ where: { acao: "CORTESIA_CONCEDIDA" } })).toBe(0);
    });

    it("auditoria IMUTÁVEL: o banco recusa alterar ou apagar uma concessão e justificativa vazia", async () => {
      const c = await contratar("MENSAL", VENC);
      hoje("2026-03-10");
      await concederCortesia({ assinaturaId: c.assinaturaId, dias: 3, justificativa: "concessão para teste de imutabilidade", adminId: await donoId() });
      const [x] = await cortesias(c.assinaturaId);
      await expect(prisma.licencaCortesia.update({ where: { id: x.id }, data: { dias: 99 } })).rejects.toThrow();
      await expect(prisma.licencaCortesia.delete({ where: { id: x.id } })).rejects.toThrow();
      await expect(prisma.licencaCortesia.deleteMany({})).rejects.toThrow();
      await expect(prisma.licencaCortesia.create({ data: { assinatura_id: c.assinaturaId, cobranca_id: x.cobranca_id, dias: 1, justificativa: "  curta ", concedida_por: x.concedida_por, vencimento_original: x.vencimento_original, fim_tolerancia: x.fim_tolerancia, limite_anterior: x.limite_resultante, limite_resultante: x.limite_resultante } })).rejects.toThrow();
      expect((await cortesias(c.assinaturaId))[0]).toMatchObject({ dias: 3 });
    });

    it("permissão: só o administrador da PLATAFORMA (sessão própria) concede; o responsável gravado é o da SESSÃO", async () => {
      const c = await contratar("MENSAL", VENC);
      hoje("2026-03-10");
      const entrada = { assinaturaId: c.assinaturaId, dias: 2, justificativa: "tentativa de concessão de teste" };
      await entrarComo("op@loja.com");
      expect((await concederCortesiaAction(entrada)).sucesso).toBe(false);
      await entrarComo("admin@loja.com"); // administrador da LOJA não pode dar cortesia à própria assinatura
      expect(await concederCortesiaAction(entrada)).toMatchObject({ sucesso: false, erro: expect.stringMatching(/plataforma/i) });
      expect(await cortesias(c.assinaturaId)).toHaveLength(0);
      ambiente.cookies.clear();
      await entrarComoPlataforma();
      const r = await concederCortesiaAction({ ...entrada, concedidaPor: "outra-pessoa" } as typeof entrada);
      expect(r).toMatchObject({ sucesso: true, suspensaoEfetivaEm: "2026-03-14" });
      expect((await cortesias(c.assinaturaId))[0].concedida_por).toBe(await donoId());
      expect(await concederCortesiaAction({ ...entrada, justificativa: "x" })).toMatchObject({ sucesso: false });
    });

    it("fronteiras ACEITAS: justificativa de exatamente 10 caracteres, 1 dia e 365 dias; 9 caracteres é recusado", async () => {
      const c = await contratar("MENSAL", VENC);
      const dono = await donoId();
      hoje("2026-03-10");
      await expect(concederCortesia({ assinaturaId: c.assinaturaId, dias: 1, justificativa: "123456789", adminId: dono })).rejects.toMatchObject({ codigo: "JUSTIFICATIVA_OBRIGATORIA" });
      const um = await concederCortesia({ assinaturaId: c.assinaturaId, dias: 1, justificativa: "1234567890", adminId: dono });
      expect(um).toMatchObject({ limiteAnterior: "2026-03-11", limiteResultante: "2026-03-12" });
      const max = await concederCortesia({ assinaturaId: c.assinaturaId, dias: 365, justificativa: "prazo máximo permitido por concessão", adminId: dono });
      expect(max).toMatchObject({ limiteAnterior: "2026-03-12", limiteResultante: "2027-03-12" });
      expect(await cortesias(c.assinaturaId)).toHaveLength(2);
    });

    it("CENÁRIO B (primeiro acesso): antes do 1º vencimento o acesso já é liberado sem cortesia; vencida e não paga, a cortesia libera por dias SEM registrar pagamento nem mexer em valor", async () => {
      const c = await contratar("MENSAL", VENC);
      const dono = await donoId();
      expect((await dia(c.assinaturaId, "2026-03-03")).resultado).toMatchObject({ estado: "AGUARDANDO_PAGAMENTO", acesso: "LIBERADO" });
      hoje("2026-03-03");
      await expect(concederCortesia({ assinaturaId: c.assinaturaId, dias: 5, justificativa: "ainda nem venceu a primeira", adminId: dono })).rejects.toMatchObject({ codigo: "PARCELA_NAO_VENCIDA" });

      const antes = await cobranca1(c.contratoId);
      expect((await dia(c.assinaturaId, "2026-03-12")).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });
      expect(await prisma.cobranca.count({ where: { assinatura_id: c.assinaturaId, status: "CONFIRMADA" } })).toBe(0);
      await concederCortesia({ assinaturaId: c.assinaturaId, dias: 5, justificativa: "primeira contratação, cartão em troca", adminId: dono });
      expect((await dia(c.assinaturaId, "2026-03-12")).resultado).toMatchObject({ acesso: "LIBERADO", cortesiaAte: "2026-03-17" });
      expect((await dia(c.assinaturaId, "2026-03-18")).resultado).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });

      const depois = await cobranca1(c.contratoId);
      expect(depois.status).toBe("PENDENTE"); // a dívida continua; nada virou "pago"
      expect(depois.valor_centavos).toBe(antes.valor_centavos);
      expect(dia_(depois.vencimento)).toBe(dia_(antes.vencimento));
      expect(await prisma.cobranca.count({ where: { assinatura_id: c.assinaturaId, status: "CONFIRMADA" } })).toBe(0);
    });

    it("duas concessões ao mesmo tempo não se perdem nem se sobrepõem: ficam as duas, em sequência, e o limite acumula", async () => {
      const c = await contratar("MENSAL", VENC);
      const dono = await donoId();
      hoje("2026-03-10");
      const [a, b] = await Promise.all([
        concederCortesia({ assinaturaId: c.assinaturaId, dias: 5, justificativa: "primeira concessão simultânea", adminId: dono }),
        concederCortesia({ assinaturaId: c.assinaturaId, dias: 5, justificativa: "segunda concessão simultânea", adminId: dono }),
      ]);
      expect([a.limiteResultante, b.limiteResultante].sort()).toEqual(["2026-03-16", "2026-03-21"]);
      expect(await cortesias(c.assinaturaId)).toHaveLength(2);
      expect(await prisma.licencaHistorico.count({ where: { acao: "CORTESIA_CONCEDIDA", assinatura_id: c.assinaturaId } })).toBe(2);
    });

    it("não altera o prazo mínimo de 12 meses do Plano B nem libera o cancelamento", async () => {
      const c = await contratar("MENSAL", VENC);
      hoje("2026-03-10");
      await concederCortesia({ assinaturaId: c.assinaturaId, dias: 30, justificativa: "prazo para regularização do cartão", adminId: await donoId() });
      const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contratoId } });
      expect(prazoMinimoAte(dia_(contrato.inicio))).toBe("2027-03-04");
      const d = await demonstrarCancelamento({ assinaturaId: c.assinaturaId });
      expect(d.situacao).toBe("ANTES_DO_PRAZO_MINIMO"); // a cortesia não libera o cancelamento sem multa
      expect(d.multa.multaCentavos).toBeGreaterThan(0);
    });

    it("a área da plataforma mostra os 4 marcos (vencimento, fim da tolerância, cortesia, suspensão), quem concedeu, e os avisos; o cliente não vê os avisos da plataforma", async () => {
      const c = await contratar("MENSAL", VENC);
      await recusar(c.subId, "evt_rec1");
      hoje("2026-03-10");
      await persistirAvaliacao(c.assinaturaId, "SISTEMA");
      await concederCortesia({ assinaturaId: c.assinaturaId, dias: 5, justificativa: "cliente trocando o cartão no banco", adminId: await donoId() });
      const [linha] = await listarAssinaturasPlataforma();
      expect(linha.inadimplencia).toMatchObject({
        parcela: 1, recusada: true, vencimento: VENC, diasAtraso: 6, diasTolerancia: 7, fimTolerancia: "2026-03-11", cortesiaAte: "2026-03-16", suspensaoEfetivaEm: "2026-03-17", suspensa: false,
      });
      expect(linha.inadimplencia!.cortesias).toHaveLength(1);
      expect(linha.inadimplencia!.cortesias[0]).toMatchObject({ dias: 5, concedidaPorNome: "Dono SYSGC", limiteResultante: "2026-03-16" });

      await entrarComoPlataforma();
      const r = await listarPlataformaAction();
      expect(r.notificacoes!.map((n) => n.tipo)).toContain("INADIMPLENCIA_PLATAFORMA");
      expect(r.notificacoes!.every((n) => n.organizacao === "Conveniência União")).toBe(true);

      const painel = await obterPainel();
      expect(painel.notificacoes.map((n) => n.tipo)).toEqual(expect.arrayContaining(["FALHA_PAGAMENTO", "CORTESIA"]));
      expect(painel.notificacoes.some((n) => n.tipo.endsWith("_PLATAFORMA"))).toBe(false);
      expect(painel.assinatura).toMatchObject({ fimTolerancia: "2026-03-11", cortesiaAte: "2026-03-16", suspensaoEm: "2026-03-17", cobrancaRecusada: true });
      expect(await notifsPlat(c.assinaturaId)).toEqual(["INADIMPLENCIA_PLATAFORMA"]);
    });

    it("dados existentes: contrato legado sem nenhuma cortesia segue a regra normal", async () => {
      const c = await contratar("ANUAL", VENC);
      expect(await cortesias(c.assinaturaId)).toHaveLength(0);
      expect((await dia(c.assinaturaId, "2026-03-12")).resultado).toMatchObject({ estado: "SUSPENSA", cortesiaAte: null, cortesiaVigente: false });
    });
  });
});

const dia_ = (d: Date) => d.toISOString().slice(0, 10);

// =========================================================================== Asaas Checkout hospedado
describe("contratação pelo Asaas Checkout hospedado", () => {
  const APP = "https://app.teste.local";
  const dadosCliente = { nome: "Conveniência União", documento: DOC, email: "loja@exemplo.com" };
  /**
   * Como no fluxo real: primeiro o ACEITE do contrato é registrado no servidor (com os dados do contratante), depois o Checkout é
   * iniciado com o id do aceite. `nome`/`documento`/`email` em `extra` valem para o aceite; `aceiteId` em `extra` substitui o aceite.
   */
  const iniciar = async (plano: "ANUAL" | "MENSAL" = "MENSAL", extra: Partial<Parameters<typeof iniciarCheckout>[0]> & { nome?: string; documento?: string; email?: string | null } = {}) => {
    const { nome, documento, email, ...resto } = extra;
    const aceiteId = resto.aceiteId ?? (await aceitar(plano, { nome: nome ?? dadosCliente.nome, documento: documento ?? dadosCliente.documento, email: email === undefined ? dadosCliente.email : email, agora: resto.agora }));
    return iniciarCheckout({ organizacaoId: ids.org, planoCodigo: plano, usuarioId: ids.usuarioAdmin, ip: "10.0.0.1", api, appUrl: APP, ...resto, aceiteId });
  };
  const intencao = (id?: string) => prisma.licencaCheckout.findFirstOrThrow({ where: id ? { id } : { organizacao_id: ids.org }, orderBy: { created_at: "desc" } });
  const semContrato = async () => {
    expect(await prisma.contrato.count()).toBe(0);
    expect(await prisma.assinatura.count()).toBe(0);
    expect(await prisma.cobranca.count()).toBe(0);
  };
  const dados = { id: "", seq: 0 };
  /** O Asaas "cria a assinatura" do checkout: registra o detalhe consultável e devolve o id. */
  function assinaturaCriada(i: { asaas_checkout_id: string | null; valor_centavos: number }, valorCentavos = i.valor_centavos) {
    const id = `sub_ck${++dados.seq}`;
    api.detalhes.set(id, { id, customer: "cus_ck", value: valorCentavos / 100, cycle: "MONTHLY", checkoutSession: i.asaas_checkout_id });
    return id;
  }
  const evCheckout = (eid: string, event: string, checkoutId: string, ref?: string, dateCreated = "2026-03-04 10:00:00") =>
    JSON.stringify({ id: eid, event, dateCreated, checkout: { id: checkoutId, link: `https://sandbox.asaas.com/checkoutSession/show/${checkoutId}`, ...(ref ? { externalReference: ref } : {}) } });
  const evSub = (eid: string, subId: string, valorCentavos: number, extra: Record<string, unknown> = {}, dateCreated = "2026-03-04 10:00:00") =>
    JSON.stringify({ id: eid, event: "SUBSCRIPTION_CREATED", dateCreated, subscription: { id: subId, customer: "cus_ck", value: valorCentavos / 100, cycle: "MONTHLY", ...extra } });
  const enviar = (corpo: string) => receberWebhook(TOKEN, corpo, { api });

  beforeEach(() => {
    process.env.APP_URL = APP;
  });

  describe("criação do Checkout", () => {
    it("Plano B: cartão, recorrente, valor do SERVIDOR, sem endDate, âncora = hoje; nada de contrato, parcela ou assinatura ainda", async () => {
      hoje("2026-03-04");
      const r = await iniciar("MENSAL");
      expect(r.link).toMatch(/^https:\/\/sandbox\.asaas\.com\//);
      expect(api.checkouts).toHaveLength(1);
      const corpo = corpoDoCheckout(api.checkouts[0].entrada);
      expect(corpo).toMatchObject({ billingTypes: ["CREDIT_CARD"], chargeTypes: ["RECURRENT"], externalReference: r.checkoutId });
      expect(corpo.items[0].value).toBe(VALOR_MENSAL / 100);
      expect(corpo.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04" });
      expect(corpo.callback.successUrl).toBe(`${APP}/assinatura?checkout=sucesso`);
      const i = await intencao();
      expect(i).toMatchObject({ status: "ABERTO", plano_codigo: "MENSAL", valor_centavos: VALOR_MENSAL, asaas_checkout_id: "chk_1", usuario_id: ids.usuarioAdmin });
      expect(dia_(i.ancora)).toBe("2026-03-04");
      await semContrato();
    });

    it("Plano A: endDate = vencimento da 12ª mensalidade", async () => {
      hoje("2026-03-04");
      await iniciar("ANUAL");
      expect(corpoDoCheckout(api.checkouts[0].entrada).subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04", endDate: "2027-02-04" });
      expect((await intencao()).valor_centavos).toBe(VALOR_ANUAL);
    });

    it.each([
      ["2026-01-28", "2026-12-28"],
      ["2026-01-29", "2026-12-29"],
      ["2026-01-30", "2026-12-30"],
      ["2026-01-31", "2026-12-31"],
      ["2027-03-31", "2028-02-29"],
    ])("contratação em %s: nextDueDate = o dia e endDate (Plano A) = %s, igual ao cronograma interno", async (d, fim) => {
      hoje(d);
      await iniciar("ANUAL");
      const s = corpoDoCheckout(api.checkouts[0].entrada).subscription;
      expect(s).toMatchObject({ nextDueDate: d, endDate: fim });
      expect(gerarCronograma(d, 12)[11].vencimento).toBe(fim);
    });

    it("a âncora é o dia civil de São Paulo (23h30 em SP, já dia seguinte em UTC, ainda é o dia anterior)", async () => {
      vi.setSystemTime(new Date("2026-03-01T02:30:00Z")); // 28/02 23h30 em São Paulo
      await iniciar("MENSAL");
      expect(corpoDoCheckout(api.checkouts[0].entrada).subscription.nextDueDate).toBe("2026-02-28");
    });

    it("preço, plano e identificadores vêm do servidor: campos extras do navegador são ignorados", async () => {
      hoje("2026-03-04");
      await entrarComo("admin@loja.com");
      const entrada = { planoCodigo: "MENSAL", aceiteId: await aceitar("MENSAL"), valorCentavos: 1, valor: 0.01, organizacaoId: randomUUID(), externalReference: "x" } as unknown as Parameters<typeof contratarPlanoAction>[0];
      const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("rede bloqueada nos testes"));
      const r = await contratarPlanoAction(entrada); // sem chave do Asaas no ambiente de teste: não chega a falar com a rede
      expect(r.sucesso).toBe(false);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
      // pelo serviço (mesmo caminho da action), o valor é o do plano
      await iniciar("MENSAL");
      expect((await intencao()).valor_centavos).toBe(VALOR_MENSAL);
    });

    it("exige administrador da loja, aceite e APP_URL; sem APP_URL nada é criado", async () => {
      hoje("2026-03-04");
      await entrarComo("op@loja.com");
      expect((await contratarPlanoAction({ planoCodigo: "MENSAL", aceiteId: randomUUID() })).sucesso).toBe(false);
      await entrarComo("admin@loja.com");
      expect(await contratarPlanoAction({ planoCodigo: "MENSAL", aceiteId: "" })).toMatchObject({ sucesso: false });
      delete process.env.APP_URL;
      await expect(iniciar("MENSAL", { appUrl: undefined })).rejects.toMatchObject({ codigo: "APP_URL_AUSENTE" });
      expect(await prisma.licencaCheckout.count()).toBe(0);
      expect(api.checkouts).toHaveLength(0);
    });

    it("não cria checkout com dívida de assinatura anterior, com assinatura vigente nem com dados inválidos", async () => {
      hoje("2026-03-04");
      await expect(iniciar("MENSAL", { documento: "123" })).rejects.toMatchObject({ codigo: "DOCUMENTO_INVALIDO" });
      await expect(iniciar("MENSAL", { nome: "A" })).rejects.toMatchObject({ codigo: "NOME_INVALIDO" });
      await contratar("MENSAL", "2026-03-04");
      await expect(iniciar("MENSAL")).rejects.toMatchObject({ codigo: "JA_ASSINANTE" });
      await prisma.assinatura.updateMany({ data: { estado: "CANCELADA" } });
      hoje("2026-04-20"); // parcela 1 (04/03) vencida e não paga
      await expect(iniciar("MENSAL")).rejects.toMatchObject({ codigo: "DEBITO_PENDENTE" });
      expect(await prisma.licencaCheckout.count()).toBe(0);
      expect(api.checkouts).toHaveLength(0);
    });
  });

  describe("contratação duplicada e falhas de comunicação", () => {
    it("clique repetido devolve o MESMO link e cria um único checkout no Asaas", async () => {
      hoje("2026-03-04");
      const a = await iniciar("MENSAL");
      const b = await iniciar("MENSAL");
      expect(b).toMatchObject({ link: a.link, checkoutId: a.checkoutId, reaproveitado: true });
      expect(api.checkouts).toHaveLength(1);
      expect(await prisma.licencaCheckout.count()).toBe(1);
    });

    it("requisições CONCORRENTES criam no máximo um checkout (índice parcial + trava)", async () => {
      hoje("2026-03-04");
      const rs = await Promise.allSettled(Array.from({ length: 6 }, () => iniciar("MENSAL")));
      expect(api.checkouts).toHaveLength(1);
      expect(await prisma.licencaCheckout.count({ where: { status: { in: ["CRIANDO", "ABERTO", "INCERTO", "PAGO"] } } })).toBe(1);
      const links = new Set(rs.filter((x) => x.status === "fulfilled").map((x) => (x as PromiseFulfilledResult<{ link: string }>).value.link));
      expect(links.size).toBe(1); // quem passa recebe o mesmo link; os demais recebem "em criação"
    });

    it("o índice do banco recusa uma segunda tentativa em andamento mesmo sem passar pelo serviço", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      await expect(prisma.licencaCheckout.create({ data: { organizacao_id: ids.org, plano_codigo: "ANUAL", valor_centavos: 1000, ancora: i.ancora, expira_em: i.expira_em, aceite_em: new Date(), status: "ABERTO" } })).rejects.toThrow();
    });

    it("trocar de plano com checkout aberto cancela o anterior no Asaas e abre outro", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const r = await iniciar("ANUAL");
      expect(api.checkouts).toHaveLength(2);
      expect(api.checkouts[0].cancelado).toBe(true);
      expect(r.reaproveitado).toBe(false);
      expect((await prisma.licencaCheckout.findFirstOrThrow({ where: { asaas_checkout_id: "chk_1" } })).status).toBe("CANCELADO");
      expect((await intencao()).plano_codigo).toBe("ANUAL");
    });

    it("falha de comunicação (timeout): resultado INCERTO, nova tentativa bloqueada, nada de contrato; depois da expiração libera", async () => {
      hoje("2026-03-04");
      api.falhaCheckout = transitorio();
      await expect(iniciar("MENSAL")).rejects.toMatchObject({ codigo: "ASAAS_INDISPONIVEL" });
      expect((await intencao()).status).toBe("INCERTO");
      api.falhaCheckout = null;
      await expect(iniciar("MENSAL")).rejects.toMatchObject({ codigo: "CHECKOUT_INCERTO" });
      expect(api.checkouts).toHaveLength(0); // nenhum checkout duplicado
      await semContrato();
      vi.setSystemTime(new Date("2026-03-04T15:00:00Z").getTime() + 100 * 60_000); // 60 min de validade + carência
      const r = await iniciar("MENSAL");
      expect(r.reaproveitado).toBe(false);
      expect((await prisma.licencaCheckout.findFirstOrThrow({ where: { status: "EXPIRADO" } })).motivo).toMatch(/esgotado/); // expiração local: não depende do CHECKOUT_EXPIRED
    });

    it("checkout criado no Asaas cuja resposta se perdeu é recuperado pelo evento (externalReference) — sem criar outro", async () => {
      hoje("2026-03-04");
      api.falhaCheckout = transitorio();
      await expect(iniciar("MENSAL")).rejects.toBeInstanceOf(LicencaErro);
      api.falhaCheckout = null;
      const i = await intencao();
      expect((await enviar(evCheckout("evt_c1", "CHECKOUT_CREATED", "chk_perdido", i.id))).http).toBe(200);
      expect(await intencao(i.id)).toMatchObject({ status: "ABERTO", asaas_checkout_id: "chk_perdido" });
    });

    it("recusa do Asaas (4xx) marca FALHA e permite tentar de novo; 429 também", async () => {
      hoje("2026-03-04");
      api.falhaCheckout = new AsaasErro("Asaas recusou a operação: x", 400, false);
      await expect(iniciar("MENSAL")).rejects.toMatchObject({ codigo: "CHECKOUT_RECUSADO" });
      expect((await intencao()).status).toBe("FALHA");
      api.falhaCheckout = new AsaasErro("limite", 429, true);
      await expect(iniciar("MENSAL")).rejects.toMatchObject({ codigo: "CHECKOUT_RECUSADO" });
      api.falhaCheckout = null;
      await expect(iniciar("MENSAL")).resolves.toMatchObject({ reaproveitado: false });
    });

    it("link inválido devolvido pelo Asaas é recusado (nunca vai para o navegador)", async () => {
      hoje("2026-03-04");
      api.linkForcado = "https://evil.example.com/pagar";
      await expect(iniciar("MENSAL")).rejects.toBeInstanceOf(LicencaErro);
      expect((await intencao()).link).toBeNull();
    });
  });

  describe("abandono, cancelamento e expiração: nada contratado, nenhuma dívida", () => {
    it("checkout abandonado (sem eventos): depois da expiração vira EXPIRADO (sem depender do webhook) e não deixa contrato nem dívida", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      await entrarComo("admin@loja.com");
      vi.setSystemTime(new Date("2026-03-04T15:00:00Z").getTime() + 100 * 60_000);
      const painel = await obterPainel();
      expect(painel.checkout).toBeNull();
      expect((await intencao()).status).toBe("EXPIRADO");
      await semContrato();
      hoje("2026-04-30");
      await expect(iniciar("MENSAL")).resolves.toBeTruthy(); // sem DEBITO_PENDENTE: nunca houve parcela
    });

    it("CHECKOUT_CANCELED e CHECKOUT_EXPIRED encerram a intenção sem contrato", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      let i = await intencao();
      await enviar(evCheckout("evt_x1", "CHECKOUT_CANCELED", i.asaas_checkout_id!));
      expect((await intencao(i.id)).status).toBe("CANCELADO");
      await semContrato();
      await iniciar("MENSAL");
      i = await intencao();
      await enviar(evCheckout("evt_x2", "CHECKOUT_EXPIRED", i.asaas_checkout_id!));
      expect((await intencao(i.id)).status).toBe("EXPIRADO");
      await semContrato();
    });

    it("o cliente cancela a contratação em andamento: o checkout é cancelado no Asaas e nada é cobrado", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      await cancelarCheckoutDoCliente({ organizacaoId: ids.org, api });
      expect(api.checkouts[0].cancelado).toBe(true);
      expect((await intencao()).status).toBe("CANCELADO");
      await expect(cancelarCheckoutDoCliente({ organizacaoId: ids.org, api })).rejects.toMatchObject({ codigo: "SEM_CHECKOUT" });
      await semContrato();
    });

    it("retorno do navegador sem evento financeiro: o painel mostra checkout aberto e NENHUMA assinatura/acesso/pagamento", async () => {
      hoje("2026-03-04");
      await iniciar("ANUAL");
      await entrarComo("admin@loja.com");
      const p = await obterPainel();
      expect(p.assinatura).toBeNull();
      expect(p.checkout).toMatchObject({ status: "ABERTO", planoCodigo: "ANUAL" });
      expect(p.cobrancas).toEqual([]);
      await semContrato();
    });
  });

  describe("eventos: o contrato nasce da assinatura criada pelo Asaas; pagamento só por cobrança", () => {
    it("CHECKOUT_PAID sozinho NÃO cria contrato, parcela nem libera nada", async () => {
      hoje("2026-03-04");
      await iniciar("ANUAL");
      const i = await intencao();
      expect((await enviar(evCheckout("evt_p1", "CHECKOUT_PAID", i.asaas_checkout_id!))).http).toBe(200);
      expect((await intencao(i.id)).status).toBe("PAGO");
      await semContrato();
      vi.setSystemTime(new Date("2026-03-04T13:10:00Z")); // 10 min depois do evento (10:00 em São Paulo): ainda dentro do prazo de espera
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "CHECKOUT_PAGO_AGUARDANDO" });
      expect(await prisma.pendenciaConciliacao.count()).toBe(0);
    });

    it("CHECKOUT_PAID sem assinatura depois do prazo de espera: vira PENDÊNCIA (não bloqueia para sempre, não presume pagamento nem contrato)", async () => {
      hoje("2026-03-04");
      await iniciar("ANUAL");
      const i = await intencao();
      await enviar(evCheckout("evt_p2", "CHECKOUT_PAID", i.asaas_checkout_id!));
      vi.setSystemTime(new Date("2026-03-04T14:30:00Z")); // 90 min depois do evento
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "PAGAMENTO_EM_ANALISE" });
      expect((await intencao(i.id)).status).toBe("PENDENTE_CONCILIACAO");
      const pend = await prisma.pendenciaConciliacao.findMany();
      expect(pend).toHaveLength(1);
      expect(pend[0]).toMatchObject({ tipo: "CHECKOUT_PAGO_SEM_CONTRATO", situacao: "ABERTA", intencao_id: i.id, valor_centavos: null });
      await semContrato();
      // repetir a consulta não duplica a pendência
      await expect(iniciar("ANUAL")).rejects.toMatchObject({ codigo: "PAGAMENTO_EM_ANALISE" });
      expect(await prisma.pendenciaConciliacao.count()).toBe(1);
      // se a assinatura chegar depois, o contrato nasce normalmente e a pendência registra isso (o suporte confere e encerra)
      const sub = assinaturaCriada(i);
      expect(await enviar(evSub("evt_p2s", sub, i.valor_centavos, { externalReference: i.id }))).toMatchObject({ http: 200, status: "processado" });
      expect(await prisma.contrato.count()).toBe(1);
      expect((await intencao(i.id)).status).toBe("CONCLUIDO");
      expect(await prisma.pendenciaConciliacaoHistorico.count({ where: { acao: "COBRANCA_ASSOCIADA" } })).toBe(1);
    });

    it("SUBSCRIPTION_CREATED (com externalReference) cria o contrato do Plano A: 12 parcelas ancoradas, aceite e valor do servidor; parcela NÃO paga", async () => {
      hoje("2026-03-31");
      await iniciar("ANUAL");
      const i = await intencao();
      await enviar(evCheckout("evt_p1", "CHECKOUT_PAID", i.asaas_checkout_id!));
      const sub = assinaturaCriada(i);
      expect((await enviar(evSub("evt_s1", sub, i.valor_centavos, { externalReference: i.id }))).http).toBe(200);

      const contrato = await prisma.contrato.findFirstOrThrow({ include: { cobrancas: { orderBy: { numero_parcela: "asc" } } } });
      expect(contrato).toMatchObject({ tipo: "ANUAL", parcelas_previstas: 12, valor_mensal_centavos: VALOR_ANUAL, asaas_subscription_id: sub, aceite_usuario_id: ids.usuarioAdmin });
      expect(dia_(contrato.inicio)).toBe("2026-03-31");
      expect(contrato.cobrancas.map((c) => dia_(c.vencimento))).toEqual(gerarCronograma("2026-03-31", 12).map((p) => p.vencimento));
      expect(contrato.cobrancas).toHaveLength(12);
      expect(contrato.cobrancas.every((c) => c.status === "PENDENTE")).toBe(true);
      expect((await intencao(i.id))).toMatchObject({ status: "CONCLUIDO", contrato_id: contrato.id, asaas_subscription_id: sub });
      expect((await prisma.assinatura.findFirstOrThrow()).asaas_customer_id).toBe("cus_ck");
      expect(await notifs((await prisma.assinatura.findFirstOrThrow()).id)).toContain("CONTRATACAO");
    });

    it("sem externalReference no evento, a assinatura é ligada pelo checkoutSession consultado no Asaas", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i);
      await enviar(evSub("evt_s1", sub, i.valor_centavos));
      expect((await prisma.contrato.findFirstOrThrow()).asaas_subscription_id).toBe(sub);
      expect((await prisma.contrato.findFirstOrThrow()).tipo).toBe("MENSAL");
    });

    it("Asaas fora do ar ao ligar a assinatura: evento fica em ERRO (nunca 'não é nossa') e é retomado depois", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i);
      api.falha = transitorio();
      const r = await enviar(evSub("evt_s1", sub, i.valor_centavos));
      expect(r).toMatchObject({ http: 200, status: "erro_registrado" });
      await semContrato();
      expect((await prisma.eventoAsaas.findFirstOrThrow()).status).toBe("ERRO");
      api.falha = null;
      expect(await reprocessarEventosComErro({ api })).toBe(1);
      expect(await prisma.contrato.count()).toBe(1);
      expect((await prisma.eventoAsaas.findFirstOrThrow()).status).toBe("PROCESSADO");
    });

    it("eventos fora de ordem: SUBSCRIPTION_CREATED antes de CHECKOUT_CREATED/PAID, e CHECKOUT_PAID tardio não desfaz nada", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i);
      await enviar(evSub("evt_s1", sub, i.valor_centavos, { externalReference: i.id }, "2026-03-04 10:05:00"));
      expect((await intencao(i.id)).status).toBe("CONCLUIDO");
      await enviar(evCheckout("evt_p1", "CHECKOUT_PAID", i.asaas_checkout_id!, undefined, "2026-03-04 10:04:00"));
      await enviar(evCheckout("evt_c1", "CHECKOUT_CREATED", i.asaas_checkout_id!, undefined, "2026-03-04 10:00:00"));
      await enviar(evCheckout("evt_x1", "CHECKOUT_EXPIRED", i.asaas_checkout_id!, undefined, "2026-03-04 10:06:00"));
      expect((await intencao(i.id)).status).toBe("CONCLUIDO");
      expect(await prisma.contrato.count()).toBe(1);
    });

    it("evento de COBRANÇA antes do SUBSCRIPTION_CREATED: liga a assinatura e já registra o pagamento (a confirmação vem da cobrança)", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i);
      const corpo = evento("evt_pg1", "PAYMENT_RECEIVED", { id: `pay_${sub}_1`, subscription: sub, status: "RECEIVED", value: VALOR_MENSAL / 100, dueDate: "2026-03-04" }, "2026-03-04 10:10:00");
      expect((await enviar(corpo)).http).toBe(200);
      const cob = await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } });
      expect(cob.status).toBe("CONFIRMADA");
      expect((await prisma.contrato.findFirstOrThrow()).asaas_subscription_id).toBe(sub);
      expect((await intencao(i.id)).status).toBe("CONCLUIDO");
    });

    it("webhook duplicado (mesmo id) e evento repetido com outro id: um único contrato", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i);
      const corpo = evSub("evt_s1", sub, i.valor_centavos, { externalReference: i.id });
      expect((await enviar(corpo)).http).toBe(200);
      expect(await enviar(corpo)).toMatchObject({ http: 200, status: "duplicado" });
      await enviar(evSub("evt_s2", sub, i.valor_centavos, { externalReference: i.id }));
      expect(await prisma.contrato.count()).toBe(1);
      expect(await prisma.assinatura.count()).toBe(1);
      expect(await prisma.cobranca.count()).toBe(1);
    });

    it("assinatura com valor ou ciclo DIFERENTE do contratado não cria contrato (revisão manual, auditada)", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      const sub = assinaturaCriada(i, 100);
      const r = await enviar(evSub("evt_s1", sub, 100, { externalReference: i.id }));
      expect(r).toMatchObject({ http: 200, status: "processado" }); // tratado: vira pendência de conciliação, nada se perde nem é reprocessado em vão
      await semContrato();
      expect(await prisma.licencaHistorico.count({ where: { acao: "ASSINATURA_DIVERGENTE" } })).toBe(1);
      expect(await prisma.pendenciaConciliacao.findMany({ where: { tipo: "ASSINATURA_DIVERGENTE", asaas_subscription_id: sub } })).toHaveLength(1);
      await enviar(evSub("evt_s1", sub, 100, { externalReference: i.id })); // mesmo evento repetido
      expect(await prisma.pendenciaConciliacao.count()).toBe(1);
      const sub2 = assinaturaCriada(i);
      await enviar(JSON.stringify({ id: "evt_s2", event: "SUBSCRIPTION_CREATED", dateCreated: "2026-03-04 10:00:00", subscription: { id: sub2, value: VALOR_MENSAL / 100, cycle: "YEARLY", externalReference: i.id } }));
      await semContrato();
    });

    it("assinatura de outro checkout/cliente é ignorada; checkouts alheios também; sem token nada acontece", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      api.detalhes.set("sub_alheia", { id: "sub_alheia", customer: "cus_x", value: VALOR_MENSAL / 100, cycle: "MONTHLY", checkoutSession: "chk_de_outro" });
      expect(await enviar(evSub("evt_s1", "sub_alheia", VALOR_MENSAL))).toMatchObject({ http: 200, status: "ignorado" });
      expect(await enviar(evCheckout("evt_c9", "CHECKOUT_PAID", "chk_de_outro"))).toMatchObject({ http: 200, status: "ignorado" });
      await semContrato();
      expect((await intencao(i.id)).status).toBe("ABERTO");
      expect((await receberWebhook("token-errado", evCheckout("evt_f1", "CHECKOUT_PAID", i.asaas_checkout_id!), { api })).http).toBe(401);
      expect((await receberWebhook(null, evSub("evt_f2", "sub_x", 1), { api })).http).toBe(401);
      expect((await intencao(i.id)).status).toBe("ABERTO");
    });

    it("assinatura que aparece para um checkout já cancelado/expirado NÃO é descartada (haveria cobrança sem contrato)", async () => {
      hoje("2026-03-04");
      await iniciar("MENSAL");
      const i = await intencao();
      await enviar(evCheckout("evt_x1", "CHECKOUT_CANCELED", i.asaas_checkout_id!));
      const sub = assinaturaCriada(i);
      await enviar(evSub("evt_s1", sub, i.valor_centavos, { externalReference: i.id }));
      expect(await prisma.contrato.count()).toBe(1);
      expect(await prisma.licencaHistorico.count({ where: { acao: "CONTRATAR", motivo: { contains: "CANCELADO" } } })).toBe(1);
    });
  });

  describe("depois do contrato: cobrança, recusa, Plano A (12), Plano B (contínuo), conciliação", () => {
    async function contratoViaCheckout(plano: "ANUAL" | "MENSAL", dia0 = "2026-03-04") {
      hoje(dia0);
      await iniciar(plano);
      const i = await intencao();
      const sub = assinaturaCriada(i);
      await enviar(evSub(`evt_s_${sub}`, sub, i.valor_centavos, { externalReference: i.id }));
      const contrato = await prisma.contrato.findFirstOrThrow({ where: { asaas_subscription_id: sub } });
      return { sub, contrato, assinaturaId: contrato.assinatura_id, valor: i.valor_centavos / 100 };
    }

    it("pagamento confirmado (valor correto) quita a parcela e ativa; valor errado NÃO quita", async () => {
      const c = await contratoViaCheckout("MENSAL");
      await pagar(c.sub, 1, "2026-03-04", 1, { quando: "2026-03-04 10:00:00" }); // valor errado
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).toBe("PENDENTE");
      await pagar(c.sub, 1, "2026-03-04", c.valor, { quando: "2026-03-04 10:05:00" });
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).toBe("CONFIRMADA");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.estado).toMatch(/ATIVA|PROXIMA/);
    });

    it("pagamento recusado: parcela RECUSADA, contrato e recorrência intactos, 7 dias de tolerância", async () => {
      const c = await contratoViaCheckout("MENSAL");
      await pagar(c.sub, 1, "2026-03-04", c.valor, { evento: "PAYMENT_CREDIT_CARD_CAPTURE_REFUSED", status: "PENDING", quando: "2026-03-04 10:05:00" });
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).toBe("RECUSADA");
      expect((await prisma.contrato.findUniqueOrThrow({ where: { id: c.contrato.id } })).status).not.toBe("CANCELADO");
      hoje("2026-03-11");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ acesso: "LIBERADO", estado: "EM_TOLERANCIA" });
      hoje("2026-03-12");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.acesso).toBe("SOMENTE_ASSINATURA");
    });

    it("webhook de cobrança duplicado e fora de ordem depois do vínculo: sem efeito duplicado nem regressão", async () => {
      const c = await contratoViaCheckout("MENSAL");
      await pagar(c.sub, 1, "2026-03-04", c.valor, { eventoId: "evt_pg", quando: "2026-03-04 10:05:00" });
      await pagar(c.sub, 1, "2026-03-04", c.valor, { eventoId: "evt_pg", quando: "2026-03-04 10:05:00" });
      await pagar(c.sub, 1, "2026-03-04", c.valor, { evento: "PAYMENT_CREDIT_CARD_CAPTURE_REFUSED", status: "PENDING", quando: "2026-03-04 10:00:00" }); // mais antigo
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).toBe("CONFIRMADA");
      expect(await prisma.cobranca.count({ where: { contrato_id: c.contrato.id } })).toBe(2); // parcela 1 + a próxima projetada (uma só)
    });

    it("Plano A via Checkout: exatamente 12 cobranças; uma 13ª do Asaas é recusada e a assinatura remota é cancelada pela conciliação", async () => {
      const c = await contratoViaCheckout("ANUAL");
      const venc = gerarCronograma("2026-03-04", 12).map((p) => p.vencimento);
      expect(await prisma.cobranca.count({ where: { contrato_id: c.contrato.id } })).toBe(12);
      const r13 = await pagar(c.sub, 13, "2027-03-04", c.valor);
      expect(r13.http).toBe(200);
      expect(await prisma.cobranca.count({ where: { contrato_id: c.contrato.id } })).toBe(12);
      process.env.ASAAS_API_KEY = "k";
      api.pagamentos = [...venc, "2027-03-04"].map((d, n) => ({ id: `pay_x${n}`, subscription: c.sub, status: "PENDING", value: c.valor, dueDate: d }));
      await conciliarAssinatura(c.assinaturaId, api, noon("2026-03-05"));
      expect(api.cancelamentos).toContain(c.sub);
      expect(await prisma.cobranca.count({ where: { contrato_id: c.contrato.id } })).toBe(12);
    });

    it("Plano B via Checkout: continua depois do 12º mês (parcelas projetadas a partir da âncora, sem encerramento)", async () => {
      const c = await contratoViaCheckout("MENSAL", "2026-01-31");
      const venc = (n: number) => somarMeses("2026-01-31", n - 1);
      for (let n = 1; n <= 13; n++) {
        hoje(venc(n));
        await pagar(c.sub, n, venc(n), c.valor, { quando: `${venc(n)} 10:00:00` });
      }
      const cobs = await prisma.cobranca.findMany({ where: { contrato_id: c.contrato.id }, orderBy: { numero_parcela: "asc" } });
      expect(cobs).toHaveLength(14);
      expect(cobs[13].status).toBe("PENDENTE");
      expect(dia_(cobs[13].vencimento)).toBe(venc(14));
      const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contrato.id } });
      expect(contrato.fim).toBeNull();
      expect(contrato.status).not.toBe("ENCERRADO");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.acesso).toBe("LIBERADO");
      await expect(solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "quero cancelar", api })).resolves.toBeTruthy(); // depois do prazo mínimo
    });

    it("Plano B via Checkout: cancelamento ANTES de 12 meses é rescisão antecipada (pendente, com multa), nunca imediato", async () => {
      const c = await contratoViaCheckout("MENSAL");
      hoje("2026-09-04");
      await expect(solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "quero cancelar", api })).rejects.toMatchObject({ codigo: "CIENCIA_MULTA_OBRIGATORIA" });
      const r = await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.usuarioAdmin, motivo: "quero cancelar", cienteDaMulta: true, api });
      expect(r).toMatchObject({ pendente: true, efetivadoEm: null, tipo: "RESCISAO_ANTECIPADA" });
      expect(api.cancelamentos).toEqual([]);
    });

    it("conciliação posterior: webhooks perdidos, o pagamento confirmado no Asaas é recuperado e libera o acesso", async () => {
      process.env.ASAAS_API_KEY = "k";
      const c = await contratoViaCheckout("MENSAL");
      hoje("2026-03-20"); // já passou dos 7 dias: sem pagamento registrado, suspensa
      api.pagamentos = [{ id: "pay_c1", subscription: c.sub, status: "RECEIVED", value: c.valor, dueDate: "2026-03-04", paymentDate: "2026-03-10" }];
      const r = await conciliarAssinatura(c.assinaturaId, api, noon("2026-03-20"));
      expect(r.ok).toBe(true);
      expect((await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 1 } })).status).toBe("CONFIRMADA");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA", noon("2026-03-20"))).resultado!.acesso).toBe("LIBERADO");
    });

    it("tolerância de 7 dias e cortesia seguem valendo para contrato nascido do Checkout", async () => {
      const c = await contratoViaCheckout("ANUAL");
      hoje("2026-03-12");
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.acesso).toBe("SOMENTE_ASSINATURA");
      const dono = await prisma.administradorPlataforma.findUniqueOrThrow({ where: { email: "dono@sysgc.com" } });
      await concederCortesia({ assinaturaId: c.assinaturaId, dias: 3, justificativa: "negociando o pagamento da primeira", adminId: dono.id });
      expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ acesso: "LIBERADO", cortesiaVigente: true });
    });
  });
});
