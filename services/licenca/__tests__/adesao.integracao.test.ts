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
import { avaliarAdesaoParaAcesso, concederCortesiaAdesao, consultarAdesao } from "../adesao.service";
import { listarAdesoesPlataforma } from "../adesao-plataforma.service";
import { salvarPreCadastro, obterPreCadastro } from "../precadastro.service";
import { estadoDaLicenca } from "@/lib/licenca/guarda";
import { exigirSessao, verificarAcesso } from "@/lib/auth/servidor";
import { concederCortesiaAdesaoAction, listarAdesaoPlataformaAction } from "@/lib/plataforma/adesao-actions";
import { salvarPreCadastroAction } from "@/lib/licenca/contrato-actions";
import { adesaoObrigatoriaAtiva } from "@/lib/licenca/config";
import { MS_DIA } from "@/lib/licenca/adesao";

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


// =========================================================================== adesão obrigatória
const emDias = (n: number, ms = 0) => vi.setSystemTime(new Date(noon("2026-03-01").getTime() + n * MS_DIA + ms));
const T0 = () => noon("2026-03-01");
const SUSP = /suspens/i;

const payloadVenda = (produtoId: string, caixaId: string, funcionarioId: string) => ({
  caixa_id: caixaId,
  funcionario_id: funcionarioId,
  forma_pagamento: "pix" as const,
  total: 10,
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

describe("adesão obrigatória: prazo de cinco dias", () => {
  beforeEach(() => {
    process.env.ADESAO_OBRIGATORIA_ATIVA = "true";
    process.env.LICENCIAMENTO_ATIVO = "false";
    delete process.env.ASAAS_AMBIENTE;
    delete process.env.CONTRATACAO_REAL_ATIVA;
  });
  afterEach(() => {
    delete process.env.ADESAO_OBRIGATORIA_ATIVA;
    delete process.env.ASAAS_AMBIENTE;
    delete process.env.CONTRATACAO_REAL_ATIVA;
  });

  it("política desligada (padrão): nada é contado, nada é gravado e o guarda não bloqueia", async () => {
    delete process.env.ADESAO_OBRIGATORIA_ATIVA;
    const s = await avaliarAdesaoParaAcesso(ids.org);
    expect(s.situacao).toBe("INATIVA");
    expect(await prisma.licencaAdesao.count()).toBe(0);
    emDias(30);
    expect((await estadoDaLicenca()).bloqueado).toBe(false);
    expect(await prisma.licencaAdesao.count()).toBe(0);
  });

  it("em produção com a contratação real FECHADA a política não vale (ninguém é cobrado por prazo sem poder pagar)", async () => {
    process.env.ASAAS_AMBIENTE = "production";
    expect(adesaoObrigatoriaAtiva()).toBe(false);
    expect((await avaliarAdesaoParaAcesso(ids.org)).situacao).toBe("INATIVA");
    expect(await prisma.licencaAdesao.count()).toBe(0);
    process.env.CONTRATACAO_REAL_ATIVA = "true";
    expect(adesaoObrigatoriaAtiva()).toBe(true);
  });

  it("a primeira apresentação grava início e prazo (exatos 5 dias corridos) e o histórico; usa a hora do servidor, não a criação da organização", async () => {
    await prisma.organizacao.update({ where: { id: ids.org }, data: { created_at: new Date("2025-01-01T00:00:00Z") } });
    const s = await avaliarAdesaoParaAcesso(ids.org);
    expect(s.situacao).toBe("EM_PRAZO");
    expect(s.exibirModal).toBe(true);
    const linha = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: ids.org } });
    expect(linha.exigida_em.getTime()).toBe(T0().getTime());
    expect(linha.prazo_original_ate.getTime()).toBe(T0().getTime() + 5 * MS_DIA);
    expect(s.diasRestantes).toBe(5);
    expect(await prisma.licencaHistorico.count({ where: { organizacao_id: ids.org, acao: "ADESAO_PRAZO_INICIADO" } })).toBe(1);
  });

  it("o prazo não reinicia (novos acessos, login de outro usuário, outro dia) e o guarda não duplica nada", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    const antes = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: ids.org } });
    emDias(2);
    await entrarComo("admin@loja.com");
    await estadoDaLicenca();
    await logoutAction();
    await entrarComo("op@loja.com");
    const g = await estadoDaLicenca();
    const depois = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: ids.org } });
    expect(depois.exigida_em.getTime()).toBe(antes.exigida_em.getTime());
    expect(depois.prazo_original_ate.getTime()).toBe(antes.prazo_original_ate.getTime());
    expect(g.bloqueado).toBe(false);
    expect(g.adesao?.exibirModal).toBe(true);
    expect(g.adesao?.diasRestantes).toBe(3);
    expect(await prisma.licencaAdesao.count()).toBe(1);
    expect(await prisma.licencaHistorico.count({ where: { acao: "ADESAO_PRAZO_INICIADO" } })).toBe(1);
  });

  it("acessos simultâneos criam um único prazo", async () => {
    await Promise.all(Array.from({ length: 12 }, () => avaliarAdesaoParaAcesso(ids.org)));
    expect(await prisma.licencaAdesao.count()).toBe(1);
    expect(await prisma.licencaHistorico.count({ where: { acao: "ADESAO_PRAZO_INICIADO" } })).toBe(1);
  });

  it("durante o prazo o sistema funciona normalmente (guarda, páginas, ações e PDV liberados) e o aviso/modal é exigido a cada acesso", async () => {
    const loja = await lojaComCaixa();
    await entrarComo("op@loja.com");
    for (const dia of [0, 1, 4]) {
      emDias(dia);
      const g = await estadoDaLicenca();
      expect(g.bloqueado).toBe(false);
      expect(g.estado).toBe("ADESAO_EM_PRAZO");
      expect(g.adesao?.exibirModal).toBe(true);
      expect(g.mensagem).toMatch(/Contratação obrigatória/);
    }
    emDias(2);
    await entrarComo("op@loja.com"); // sessão nova: a anterior expiraria por inatividade
    const acesso = await verificarAcesso("usuario");
    expect(acesso.ok).toBe(true);
    await expect(exigirSessao()).resolves.toBeTruthy();
    const venda = await sincronizarVendaAction(randomUUID(), payloadVenda(loja.prod, loja.caixaId, loja.func));
    expect(venda.sucesso).toBe(true);
  });

  it("no instante do vencimento o acesso operacional é suspenso (1 ms antes ainda funciona)", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    emDias(5, -1);
    expect((await estadoDaLicenca()).bloqueado).toBe(false);
    emDias(5);
    const g = await estadoDaLicenca();
    expect(g.bloqueado).toBe(true);
    expect(g.estado).toBe("SUSPENSA_FALTA_CONTRATACAO");
    expect(g.adesao?.exibirModal).toBe(false);
  });

  it("depois do prazo: ações, páginas, PDV e sincronização offline são recusados NO SERVIDOR; dados preservados; login, Assinatura, pré-cadastro e saída continuam", async () => {
    const loja = await lojaComCaixa();
    await avaliarAdesaoParaAcesso(ids.org);
    emDias(6);
    await entrarComo("op@loja.com");

    const acesso = await verificarAcesso("usuario");
    expect(acesso).toMatchObject({ ok: false, codigo: "LICENCA_SUSPENSA" });
    expect((acesso as { erro: string }).erro).toMatch(SUSP);
    expect((acesso as { erro: string }).erro).toMatch(/prazo para contratar/);
    await expect(exigirSessao()).rejects.toThrow("REDIRECT:/assinatura");
    await expect(exigirSessao({ permitirSuspensa: true })).resolves.toBeTruthy();

    const venda = await sincronizarVendaAction(randomUUID(), payloadVenda(loja.prod, loja.caixaId, loja.func));
    expect(venda).toMatchObject({ sucesso: false, licencaSuspensa: true });
    expect(venda.requerLogin).toBeFalsy();
    expect(await prisma.venda.count()).toBe(0);
    const online = await finalizarVendaAction([{ produto_id: loja.prod, nome: "Água", preco_unitario: 10, quantidade: 1 }], "pix", "1234", loja.caixaId);
    expect(online.sucesso).toBe(false);
    expect(online.erroGeral).toMatch(SUSP);
    await entrarComo("admin@loja.com");
    await expect(listarCaixasAction({})).rejects.toThrow(SUSP);

    // dados preservados
    expect(await prisma.produto.count()).toBe(1);
    expect(await prisma.caixa.count()).toBe(1);
    expect(await prisma.usuario.count()).toBe(2);

    // continua permitido: tela Assinatura, pré-cadastro e sair
    const painel = await obterPainelAssinaturaAction();
    expect(painel.sucesso).toBe(true);
    expect(painel.painel?.adesao?.situacao).toBe("SUSPENSA_FALTA_CONTRATACAO");
    const pre = await salvarPreCadastroAction({ nome: "Conveniência União Ltda", documento: DOC });
    expect(pre.sucesso).toBe(true);
    await logoutAction();
  });

  it("cliente antigo (organização e usuários já existentes): o prazo começa na primeira apresentação, sem cobrança retroativa", async () => {
    await prisma.organizacao.update({ where: { id: ids.org }, data: { created_at: new Date("2025-06-01T00:00:00Z") } });
    await prisma.usuario.updateMany({ data: { created_at: new Date("2025-06-01T00:00:00Z") } });
    emDias(40);
    const s = await avaliarAdesaoParaAcesso(ids.org);
    expect(s.bloqueado).toBe(false);
    expect(s.situacao).toBe("EM_PRAZO");
    expect(s.diasRestantes).toBe(5);
    const linha = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: ids.org } });
    expect(linha.exigida_em.getTime()).toBe(T0().getTime() + 40 * MS_DIA);
  });

  it("cliente novo (nenhuma organização): o guarda cria a única organização e inicia o prazo uma vez", async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "licenca_adesoes", "organizacoes" RESTART IDENTITY CASCADE');
    await estadoDaLicenca();
    await estadoDaLicenca();
    expect(await prisma.organizacao.count()).toBe(1);
    expect(await prisma.licencaAdesao.count()).toBe(1);
  });

  it("o banco protege o prazo: início e fim imutáveis, sem apagar, e só o intervalo exato de 5 dias é aceito", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    await expect(prisma.$executeRawUnsafe(`UPDATE "licenca_adesoes" SET "prazo_original_ate" = "prazo_original_ate" + INTERVAL '1 day'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE "licenca_adesoes" SET "exigida_em" = "exigida_em" + INTERVAL '1 day'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`DELETE FROM "licenca_adesoes"`)).rejects.toThrow();
    const outra = (await prisma.organizacao.create({ data: { nome: "Outra" } })).id;
    await expect(prisma.$executeRawUnsafe(`INSERT INTO "licenca_adesoes" ("organizacao_id","exigida_em","prazo_original_ate") VALUES ('${outra}', now(), now() + INTERVAL '6 days')`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`INSERT INTO "licenca_adesoes" ("organizacao_id","exigida_em","prazo_original_ate") VALUES ('${ids.org}', now(), now() + INTERVAL '5 days')`)).rejects.toThrow(); // uma por organização
  });
});

describe("adesão obrigatória: cortesia administrativa", () => {
  beforeEach(() => {
    process.env.ADESAO_OBRIGATORIA_ATIVA = "true";
    process.env.LICENCIAMENTO_ATIVO = "false";
    delete process.env.ASAAS_AMBIENTE;
  });
  afterEach(() => {
    delete process.env.ADESAO_OBRIGATORIA_ATIVA;
  });
  const conceder = async (dias: number, justificativa = "Cliente em implantação aprovada") => concederCortesiaAdesao({ organizacaoId: ids.org, dias, justificativa, adminId: await adminDaPlataforma() });

  it("com o prazo em andamento: soma ao limite atual, preserva o prazo original e suspende o modal e a obrigação até o novo limite", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    emDias(3);
    const r = await conceder(10);
    expect(r.limiteResultante.getTime()).toBe(T0().getTime() + 15 * MS_DIA); // max(dia 5, hoje) + 10
    expect(r.prazoOriginalAte?.getTime()).toBe(T0().getTime() + 5 * MS_DIA);
    emDias(12);
    const s = await avaliarAdesaoParaAcesso(ids.org);
    expect(s.situacao).toBe("CORTESIA_INICIAL");
    expect(s.exibirModal).toBe(false);
    expect(s.bloqueado).toBe(false);
    expect(s.prorrogado).toBe(true);
    expect(s.prazoOriginalAte?.getTime()).toBe(T0().getTime() + 5 * MS_DIA);
    const g = await estadoDaLicenca();
    expect(g.bloqueado).toBe(false);
    expect(g.adesao?.exibirModal).toBe(false);
    expect(g.avisoNivel).toBe(0);
  });

  it("depois de expirar a cortesia a exigência volta a valer: suspensão imediata se o prazo original já passou", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    emDias(3);
    await conceder(10);
    emDias(15, -1);
    expect((await avaliarAdesaoParaAcesso(ids.org)).bloqueado).toBe(false);
    emDias(15);
    const s = await avaliarAdesaoParaAcesso(ids.org);
    expect(s.situacao).toBe("SUSPENSA_FALTA_CONTRATACAO");
    expect(s.bloqueado).toBe(true);
  });

  it("cortesia dada depois da suspensão restabelece o acesso pelos dias concedidos (a partir de hoje)", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    emDias(7);
    expect((await avaliarAdesaoParaAcesso(ids.org)).bloqueado).toBe(true);
    const r = await conceder(5);
    expect(r.limiteResultante.getTime()).toBe(T0().getTime() + 12 * MS_DIA);
    emDias(8);
    expect((await estadoDaLicenca()).bloqueado).toBe(false);
    emDias(12);
    expect((await estadoDaLicenca()).bloqueado).toBe(true);
  });

  it("cortesia antes da exigência começar: o prazo de 5 dias só nasce quando a cortesia termina, na primeira apresentação", async () => {
    const r = await conceder(10);
    expect(r.prazoOriginalAte).toBeNull();
    expect(r.limiteResultante.getTime()).toBe(T0().getTime() + 10 * MS_DIA);
    emDias(5);
    expect((await avaliarAdesaoParaAcesso(ids.org)).situacao).toBe("CORTESIA_INICIAL");
    expect(await prisma.licencaAdesao.count()).toBe(0);
    emDias(10);
    const s = await avaliarAdesaoParaAcesso(ids.org); // a primeira apresentação após a cortesia grava o início e já devolve o prazo em curso
    expect(s.situacao).toBe("EM_PRAZO");
    expect(s.bloqueado).toBe(false);
    const linha = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: ids.org } });
    expect(linha.exigida_em.getTime()).toBe(T0().getTime() + 10 * MS_DIA);
    emDias(14);
    expect((await avaliarAdesaoParaAcesso(ids.org)).situacao).toBe("EM_PRAZO");
    emDias(15);
    expect((await avaliarAdesaoParaAcesso(ids.org)).bloqueado).toBe(true);
  });

  it("concessões somam sem apagar as anteriores; cada uma fica na tabela imutável e no histórico com o administrador", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    const a = await conceder(10);
    const b = await conceder(20, "Segunda prorrogação autorizada");
    expect(b.limiteAnterior?.getTime()).toBe(a.limiteResultante.getTime());
    expect(b.limiteResultante.getTime()).toBe(a.limiteResultante.getTime() + 20 * MS_DIA);
    const linhas = await prisma.licencaAdesaoCortesia.findMany({ where: { organizacao_id: ids.org } });
    expect(linhas).toHaveLength(2);
    await expect(prisma.$executeRawUnsafe(`UPDATE "licenca_adesao_cortesias" SET "dias" = 1`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`DELETE FROM "licenca_adesao_cortesias"`)).rejects.toThrow();
    const hist = await prisma.licencaHistorico.findMany({ where: { acao: "ADESAO_CORTESIA_CONCEDIDA" } });
    expect(hist).toHaveLength(2);
    expect(hist[0].usuario_id).toBe(await adminDaPlataforma());
    expect(hist[0].origem).toBe("ADMIN");
    expect(hist[0].motivo!.length).toBeGreaterThanOrEqual(10);
  });

  it("validações: 1 a 365 dias inteiros e justificativa de pelo menos 10 caracteres", async () => {
    for (const d of [0, -1, 366, 1.5, NaN]) await expect(conceder(d)).rejects.toMatchObject({ codigo: "DIAS_INVALIDOS" });
    for (const j of ["", "         ", "curto 9 c"]) await expect(conceder(5, j)).rejects.toMatchObject({ codigo: "JUSTIFICATIVA_CURTA" });
    expect(await prisma.licencaAdesaoCortesia.count()).toBe(0);
    await expect(conceder(1, "dez chars!")).resolves.toBeTruthy();
    await expect(conceder(365, "justificativa válida")).resolves.toBeTruthy();
  });

  it("não paga, não cria assinatura/contrato/cobrança, não altera planos nem valores", async () => {
    const planosAntes = JSON.stringify(await prisma.plano.findMany({ orderBy: { codigo: "asc" } }));
    await avaliarAdesaoParaAcesso(ids.org);
    await conceder(10);
    expect(await prisma.assinatura.count()).toBe(0);
    expect(await prisma.contrato.count()).toBe(0);
    expect(await prisma.cobranca.count()).toBe(0);
    expect(await prisma.licencaCheckout.count()).toBe(0);
    expect(JSON.stringify(await prisma.plano.findMany({ orderBy: { codigo: "asc" } }))).toBe(planosAntes);
    expect((await consultarAdesao(ids.org)).situacao).toBe("CORTESIA_INICIAL"); // continua sem contratação
  });

  it("só o superadministrador concede: sem sessão, administrador da loja e operador são recusados; o responsável gravado é o da sessão", async () => {
    const entrada = { organizacaoId: ids.org, dias: 5, justificativa: "Justificativa suficiente" };
    expect((await concederCortesiaAdesaoAction(entrada)).sucesso).toBe(false);
    await entrarComo("admin@loja.com");
    expect((await concederCortesiaAdesaoAction(entrada)).sucesso).toBe(false);
    expect((await listarAdesaoPlataformaAction()).sucesso).toBe(false);
    await logoutAction();
    await entrarComo("op@loja.com");
    expect((await concederCortesiaAdesaoAction(entrada)).sucesso).toBe(false);
    expect(await prisma.licencaAdesaoCortesia.count()).toBe(0);
    ambiente.cookies.clear();
    await entrarComoPlataforma();
    const ok = await concederCortesiaAdesaoAction({ ...entrada, concedidaPor: "outro" } as never);
    expect(ok.sucesso).toBe(true);
    const c = await prisma.licencaAdesaoCortesia.findFirstOrThrow();
    expect(c.concedida_por).toBe(await adminDaPlataforma());
  });

  it("cliente que já contratou não recebe cortesia de adesão", async () => {
    const c = await contratar("MENSAL", "2026-03-01");
    await pagar(c.subId, 1, "2026-03-01", VALOR_MENSAL / 100);
    await avaliarAdesaoParaAcesso(ids.org);
    await expect(conceder(5)).rejects.toMatchObject({ codigo: "JA_CONTRATADO" });
  });
});

describe("adesão obrigatória: pagamento confirmado, webhook e transição para o licenciamento normal", () => {
  beforeEach(() => {
    process.env.ADESAO_OBRIGATORIA_ATIVA = "true";
    process.env.LICENCIAMENTO_ATIVO = "true";
    delete process.env.ASAAS_AMBIENTE;
  });
  afterEach(() => {
    delete process.env.ADESAO_OBRIGATORIA_ATIVA;
  });

  it("contratar sem confirmação de pagamento NÃO libera: depois do prazo continua suspenso", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    const c = await contratar("MENSAL", "2026-03-02"); // assinatura e parcela criadas, mas nada pago
    expect(c.integracao).toBe("OK");
    emDias(8);
    const g = await estadoDaLicenca();
    expect(g.bloqueado).toBe(true);
    expect(g.estado).toBe("SUSPENSA_FALTA_CONTRATACAO");
    expect((await consultarAdesao(ids.org)).situacao).toBe("SUSPENSA_FALTA_CONTRATACAO");
  });

  it("evento inválido (token errado, status não pago, corpo inválido) não confirma nada; evento repetido não duplica", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    const c = await contratar("MENSAL", "2026-03-02");
    const corpo = evento("evt_x1", "PAYMENT_RECEIVED", { id: `pay_${c.subId}_1`, subscription: c.subId, status: "RECEIVED", value: VALOR_MENSAL / 100, dueDate: "2026-03-02" });
    const recusado = await receberWebhook("token-errado".padEnd(40, "x"), corpo);
    expect(JSON.stringify(recusado)).not.toMatch(/"ok":true/);
    await pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100, { evento: "PAYMENT_RECEIVED", status: "PENDING" }); // nome do evento sem status de pagamento
    await receberWebhook(TOKEN, "{ não é json");
    expect((await consultarAdesao(ids.org)).situacao).not.toBe("CONTRATADA");
    expect(await prisma.cobranca.count({ where: { status: "CONFIRMADA" } })).toBe(0);

    await pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100, { eventoId: "evt_dup" });
    await pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100, { eventoId: "evt_dup" }); // redelivery
    expect(await prisma.cobranca.count({ where: { status: "CONFIRMADA" } })).toBe(1);
    expect(await prisma.eventoAsaas.count({ where: { asaas_event_id: "evt_dup" } })).toBe(1);
    await avaliarAdesaoParaAcesso(ids.org);
    await avaliarAdesaoParaAcesso(ids.org);
    expect(await prisma.licencaHistorico.count({ where: { acao: "ADESAO_CONCLUIDA" } })).toBe(1);
  });

  it("o mesmo evento entregue em paralelo e eventos fora de ordem não duplicam cobrança nem registro", async () => {
    const c = await contratar("MENSAL", "2026-03-02");
    await Promise.all([
      pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100, { eventoId: "evt_par" }),
      pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100, { eventoId: "evt_par" }),
      pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100, { eventoId: "evt_par" }),
    ]);
    expect(await prisma.eventoAsaas.count({ where: { asaas_event_id: "evt_par" } })).toBe(1);
    expect(await prisma.cobranca.count({ where: { status: "CONFIRMADA" } })).toBe(1);
    // chegada atrasada de um evento antigo (criada/pendente) depois do pagamento não desfaz o pagamento
    await pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100, { evento: "PAYMENT_CREATED", status: "PENDING", eventoId: "evt_atrasado", quando: "2026-03-01 08:00:00" });
    expect(await prisma.cobranca.count({ where: { status: "CONFIRMADA" } })).toBe(1);
    expect((await consultarAdesao(ids.org)).situacao).toBe("CONTRATADA");
  });

  it("pagamento confirmado libera quem estava suspenso, encerra o modal e passa ao licenciamento normal", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    const c = await contratar("MENSAL", "2026-03-02");
    emDias(8);
    expect((await estadoDaLicenca()).bloqueado).toBe(true);

    await pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100);
    const g = await estadoDaLicenca();
    expect(g.bloqueado).toBe(false);
    expect(g.adesao?.situacao).toBe("CONTRATADA");
    expect(g.adesao?.exibirModal).toBe(false);
    expect(g.estado).not.toBe("SUSPENSA_FALTA_CONTRATACAO");
    const a = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: ids.org } });
    expect(a.concluida_em).not.toBeNull();
    const painel = await obterPainel();
    expect(painel.adesao ?? null).toBeNull();
  });

  it("depois de contratado, a inadimplência segue a política normal (7 dias), com mensagem própria — não a da falta de contratação", async () => {
    const c = await contratar("ANUAL", "2026-03-01");
    await pagar(c.subId, 1, "2026-03-01");
    await avaliarAdesaoParaAcesso(ids.org);
    hoje("2026-04-20"); // parcela 2 venceu em 01/04 e nada foi pago; tolerância de 7 dias esgotada
    const g = await estadoDaLicenca();
    expect(g.bloqueado).toBe(true);
    expect(g.estado).toBe("SUSPENSA");
    expect(g.mensagemAcao ?? null).toBeNull();
    expect((await consultarAdesao(ids.org)).situacao).toBe("CONTRATADA");
  });

  it("abrir ou voltar do Checkout não libera; só o pagamento informado pelo Asaas segura a suspensão (aguardando confirmação)", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    const aceiteId = await aceitar("MENSAL");
    const r = await iniciarCheckout({ organizacaoId: ids.org, planoCodigo: "MENSAL", aceiteId, usuarioId: ids.usuarioAdmin, ip: "10.0.0.1", api, appUrl: "https://app.exemplo.com" });
    expect(r.link).toContain("checkoutSession");
    emDias(6);
    expect((await estadoDaLicenca()).bloqueado).toBe(true); // checkout ABERTO não libera
    await prisma.licencaCheckout.updateMany({ data: { status: "PAGO" } }); // o Asaas informou o pagamento, ainda sem contrato
    const s = await consultarAdesao(ids.org);
    expect(s.situacao).toBe("PAGAMENTO_EM_CONFIRMACAO");
    expect(s.bloqueado).toBe(false);
    expect(await prisma.cobranca.count({ where: { status: "CONFIRMADA" } })).toBe(0);
    expect(await prisma.assinatura.count()).toBe(0);
  });

  it("estorno ou cancelamento depois de contratar não reabre a adesão nem a suspende; o licenciamento existente decide", async () => {
    await avaliarAdesaoParaAcesso(ids.org);
    const c = await contratar("MENSAL", "2026-03-02");
    await pagar(c.subId, 1, "2026-03-02", VALOR_MENSAL / 100);
    await avaliarAdesaoParaAcesso(ids.org);
    await prisma.cobranca.updateMany({ data: { status: "ESTORNADA" } });
    await prisma.contrato.updateMany({ data: { status: "CANCELADO" } });
    emDias(30);
    const s = await consultarAdesao(ids.org);
    expect(s.situacao).toBe("CONTRATADA");
    expect(s.bloqueado).toBe(false);
    expect(await prisma.licencaAdesao.count({ where: { organizacao_id: ids.org, concluida_em: null } })).toBe(0);
  });

  it("isolamento: prazo, cortesia e pagamento de uma organização não afetam outra", async () => {
    const outra = (await prisma.organizacao.create({ data: { nome: "Outra Loja" } })).id;
    await avaliarAdesaoParaAcesso(ids.org);
    emDias(2);
    await avaliarAdesaoParaAcesso(outra);
    const a = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: ids.org } });
    const b = await prisma.licencaAdesao.findUniqueOrThrow({ where: { organizacao_id: outra } });
    expect(b.exigida_em.getTime() - a.exigida_em.getTime()).toBe(2 * MS_DIA);
    await concederCortesiaAdesao({ organizacaoId: ids.org, dias: 30, justificativa: "Somente a primeira loja", adminId: await adminDaPlataforma() });
    emDias(6);
    expect((await consultarAdesao(ids.org)).bloqueado).toBe(false);
    expect((await consultarAdesao(outra)).bloqueado).toBe(false); // ainda em prazo (dia 6 < dia 2 + 5 = 7)
    emDias(8);
    expect((await consultarAdesao(outra)).bloqueado).toBe(true);
    expect((await consultarAdesao(ids.org)).bloqueado).toBe(false);
    expect(await prisma.licencaAdesaoCortesia.count({ where: { organizacao_id: outra } })).toBe(0);
  });
});

describe("pré-cadastro", () => {
  const completo = { nome: "Conveniência União Ltda", documento: "529.982.247-25", email: "Loja@Exemplo.com", ...COBRANCA_TESTE };

  it("salva aos poucos, sem apagar o que já existe, e normaliza; completo só quando tudo obrigatório é válido", async () => {
    const a = await salvarPreCadastro({ organizacaoId: ids.org, entrada: { nome: "Loja Teste", documento: DOC }, usuarioId: ids.usuarioAdmin });
    expect(a.completo).toBe(false);
    expect(a.faltando).toEqual(expect.arrayContaining(["email", "telefone", "cep", "logradouro", "numero", "bairro", "cidade", "uf"]));
    const b = await salvarPreCadastro({ organizacaoId: ids.org, entrada: { email: "Loja@Exemplo.com", telefone: "(47) 99999-0000" }, usuarioId: ids.usuarioAdmin });
    expect(b.dados.nome).toBe("Loja Teste");
    expect(b.dados.email).toBe("loja@exemplo.com");
    expect(b.dados.telefone).toBe("47999990000");
    const c = await salvarPreCadastro({ organizacaoId: ids.org, entrada: completo, usuarioId: ids.usuarioAdmin });
    expect(c.completo).toBe(true);
    expect(c.dados.documento).toBe(DOC);
    expect((await obterPreCadastro(ids.org)).completo).toBe(true);
    expect(await prisma.licencaHistorico.count({ where: { acao: "PRECADASTRO_SALVO" } })).toBe(3);
  });

  it("valida no servidor: campo informado e inválido recusa tudo; vazio recusa; não cria organização nem contratação", async () => {
    await expect(salvarPreCadastro({ organizacaoId: ids.org, entrada: { documento: "123" }, usuarioId: null })).rejects.toMatchObject({ codigo: "PRECADASTRO_INVALIDO" });
    await expect(salvarPreCadastro({ organizacaoId: ids.org, entrada: { email: "sem-arroba" }, usuarioId: null })).rejects.toMatchObject({ codigo: "PRECADASTRO_INVALIDO" });
    await expect(salvarPreCadastro({ organizacaoId: ids.org, entrada: { uf: "XX" }, usuarioId: null })).rejects.toMatchObject({ codigo: "PRECADASTRO_INVALIDO" });
    await expect(salvarPreCadastro({ organizacaoId: ids.org, entrada: {}, usuarioId: null })).rejects.toMatchObject({ codigo: "PRECADASTRO_VAZIO" });
    await salvarPreCadastro({ organizacaoId: ids.org, entrada: completo, usuarioId: null });
    expect(await prisma.organizacao.count()).toBe(1);
    expect(await prisma.contratoAceite.count()).toBe(0);
    expect(await prisma.assinatura.count()).toBe(0);
    expect(await prisma.licencaCheckout.count()).toBe(0);
    expect(await prisma.cobranca.count()).toBe(0);
  });

  it("impede cadastro duplicado: o mesmo CPF/CNPJ em outra organização é recusado", async () => {
    const outra = (await prisma.organizacao.create({ data: { nome: "Outra" } })).id;
    await salvarPreCadastro({ organizacaoId: ids.org, entrada: { documento: DOC }, usuarioId: null });
    await expect(salvarPreCadastro({ organizacaoId: outra, entrada: { documento: DOC }, usuarioId: null })).rejects.toMatchObject({ codigo: "DOCUMENTO_DUPLICADO" });
    await expect(salvarPreCadastro({ organizacaoId: ids.org, entrada: { documento: DOC, nome: "Nome corrigido" }, usuarioId: null })).resolves.toBeTruthy();
  });

  it("a ação do cliente exige administrador da loja (operador e visitante são recusados)", async () => {
    expect((await salvarPreCadastroAction(completo)).sucesso).toBe(false);
    await entrarComo("op@loja.com");
    expect((await salvarPreCadastroAction(completo)).sucesso).toBe(false);
    await logoutAction();
    await entrarComo("admin@loja.com");
    const r = await salvarPreCadastroAction(completo);
    expect(r.sucesso).toBe(true);
    expect(r.preCadastro?.completo).toBe(true);
  });

  it("os dados do pré-cadastro (CPF/CNPJ, e-mail, telefone, endereço) só chegam ao administrador da loja; o operador não os recebe", async () => {
    await salvarPreCadastro({ organizacaoId: ids.org, entrada: completo, usuarioId: null });
    await entrarComo("op@loja.com");
    const op = await obterPainelAssinaturaAction();
    expect(op.sucesso).toBe(true);
    expect(op.painel?.preCadastro ?? null).toBeNull();
    expect(JSON.stringify(op)).not.toContain(DOC);
    expect(JSON.stringify(op)).not.toContain("loja@exemplo.com");
    expect(JSON.stringify(op)).not.toContain("Rua das Flores");
    expect(op.painel?.contratosAceitos).toEqual([]);
    await logoutAction();
    await entrarComo("admin@loja.com");
    await prisma.contratoAceite.count(); // (o aceite do administrador é verificado nos testes de contrato; aqui só a ausência para o operador)
    const adm = await obterPainelAssinaturaAction();
    expect(adm.painel?.preCadastro?.dados.documento).toBe(DOC);
  });

  it("pré-cadastro incompleto não passa para a contratação: o aceite exige todos os dados e o Checkout nunca é chamado", async () => {
    await salvarPreCadastro({ organizacaoId: ids.org, entrada: { nome: "Loja Teste", documento: DOC }, usuarioId: null });
    const dados = { planoCodigo: "MENSAL" as const, nome: "Loja Teste", documento: DOC, email: "loja@exemplo.com", telefone: "", cep: "", logradouro: "", numero: "", bairro: "", cidade: "", uf: "" };
    const tentativa = async () => {
      const p = await montarPreviaContratacao(dados as never);
      return registrarAceite({ organizacaoId: ids.org, finalidade: "CONTRATACAO", ...dados, usuario: { id: ids.usuarioAdmin, nome: "Admin", email: "admin@loja.com" }, ip: null, userAgent: "t", versaoExibida: p.versao, hashExibido: p.sha256, checkboxMarcado: true } as never);
    };
    await expect(tentativa()).rejects.toBeTruthy();
    expect(api.checkouts).toHaveLength(0);
    expect(await prisma.contratoAceite.count()).toBe(0);
  });
});

describe("painel SYSGC: situação comercial dos clientes", () => {
  beforeEach(() => {
    process.env.ADESAO_OBRIGATORIA_ATIVA = "true";
    process.env.LICENCIAMENTO_ATIVO = "true";
    delete process.env.ASAAS_AMBIENTE;
  });
  afterEach(() => {
    delete process.env.ADESAO_OBRIGATORIA_ATIVA;
  });
  const etapa = async () => (await listarAdesoesPlataforma()).find((l) => l.organizacaoId === ids.org)!;

  it("percorre as etapas: pré-cadastro pendente → prazo não iniciado → em andamento → contratação iniciada → suspensão → cortesia", async () => {
    expect((await etapa()).etapa).toBe("PRECADASTRO_PENDENTE");
    await salvarPreCadastro({ organizacaoId: ids.org, entrada: { nome: "Loja", documento: DOC, email: "a@b.co", ...COBRANCA_TESTE }, usuarioId: null });
    expect((await etapa()).etapa).toBe("PRAZO_NAO_INICIADO");
    await avaliarAdesaoParaAcesso(ids.org);
    const l = await etapa();
    expect(l.etapa).toBe("ADESAO_EM_ANDAMENTO");
    expect(l.diasRestantes).toBe(5);
    expect(l.prazoOriginalAte).toBe(new Date(T0().getTime() + 5 * MS_DIA).toISOString());

    const aceiteId = await aceitar("MENSAL");
    await iniciarCheckout({ organizacaoId: ids.org, planoCodigo: "MENSAL", aceiteId, usuarioId: ids.usuarioAdmin, ip: null, api, appUrl: "https://app.exemplo.com" });
    expect((await etapa()).etapa).toBe("CONTRATACAO_INICIADA");
    await prisma.licencaCheckout.updateMany({ data: { status: "PAGO" } });
    expect((await etapa()).etapa).toBe("PAGAMENTO_AGUARDANDO_CONFIRMACAO");
    await prisma.licencaCheckout.updateMany({ data: { status: "CANCELADO" } });

    emDias(6);
    expect((await etapa()).etapa).toBe("SUSPENSA_FALTA_CONTRATACAO");
    await concederCortesiaAdesao({ organizacaoId: ids.org, dias: 10, justificativa: "Prorrogação de implantação", adminId: await adminDaPlataforma() });
    const c = await etapa();
    expect(c.etapa).toBe("CORTESIA_INICIAL_ATIVA");
    expect(c.prorrogado).toBe(true);
    expect(c.cortesias).toHaveLength(1);
    expect(c.historico.map((h) => h.acao)).toEqual(expect.arrayContaining(["ADESAO_PRAZO_INICIADO", "ADESAO_CORTESIA_CONCEDIDA"]));
  });

  it("com assinatura: assinatura regular, suspensão por inadimplência e cortesia de ASSINATURA são etapas distintas da adesão", async () => {
    const c = await contratar("ANUAL", "2026-03-01");
    expect((await etapa()).etapa).not.toBe("ASSINATURA_REGULAR"); // nada pago ainda
    await pagar(c.subId, 1, "2026-03-01");
    await avaliarOrganizacao(ids.org);
    expect((await etapa()).etapa).toBe("ASSINATURA_REGULAR");
    expect((await etapa()).situacaoPagamento).toMatch(/1 parcela/);
    hoje("2026-04-20");
    await avaliarOrganizacao(ids.org);
    expect((await etapa()).etapa).toBe("SUSPENSA_INADIMPLENCIA");
    const parcela = await prisma.cobranca.findFirstOrThrow({ where: { numero_parcela: 2 } });
    await concederCortesia({ assinaturaId: c.assinaturaId, cobrancaId: parcela.id, dias: 10, justificativa: "Cortesia da parcela vencida", adminId: await adminDaPlataforma() });
    await avaliarOrganizacao(ids.org);
    expect((await etapa()).etapa).toBe("CORTESIA_ASSINATURA");
  });

  it("política desligada: o painel informa que nada é contado", async () => {
    delete process.env.ADESAO_OBRIGATORIA_ATIVA;
    const l = await etapa();
    expect(l.politicaAtiva).toBe(false);
    expect(l.exigidaEm).toBeNull();
    await entrarComoPlataforma();
    const r = await listarAdesaoPlataformaAction();
    expect(r.sucesso).toBe(true);
    expect(r.linhas![0].politicaAtiva).toBe(false);
  });
});

