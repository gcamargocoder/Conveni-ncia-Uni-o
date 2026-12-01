// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/**
 * CONTROLE ADMINISTRATIVO de multas e restituições, contra um PostgreSQL REAL de teste.
 * Pedido ≠ tratamento ≠ encerramento ≠ cancelamento da recorrência. A multa de 20% só é CALCULADA e INFORMADA (cobrança manual,
 * fora do sistema). NENHUMA chamada de rede: o Asaas é um simulador em memória e `fetch` é bloqueado.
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

import { prisma } from "@/services/prisma/client";
import { criarUsuarioDeTeste } from "@/services/auth/__tests__/fixtures-usuarios";
import { autenticarPlataforma } from "@/services/plataforma/auth.service";
import { gerarHashSenha } from "@/lib/auth/senha";
import { COOKIE_PLATAFORMA } from "@/lib/plataforma/constantes";
import { AsaasErro, type AsaasApi, type AssinaturaAsaasDetalhe, type EntradaAssinatura, type EntradaCheckout, type PagamentoAsaasApi, type ClienteAsaasDetalhe } from "../asaas.client";
import { aprovarCancelamento, contratarPlano, demonstrarCancelamento, LicencaErro, solicitarCancelamento } from "../contratacao.service";
import { listarAssinaturasPlataforma } from "../admin.service";
import { persistirAvaliacao } from "../nucleo";
import { montarPreviaContratacao, registrarAceite } from "../aceite.service";
import { COBRANCA_TESTE } from "./dados-cobranca-teste";
import { calcularDescontinuacaoPlataformaAction } from "@/lib/plataforma/contratos-actions";
import {
  abrirRestituicaoDescontinuacaoAction,
  abrirRestituicaoManualAction,
  aprovarRestituicaoAction,
  cancelarRestituicaoAction,
  executarRestituicaoAction,
  listarControleFinanceiroAction,
  perdoarMultaAction,
  registrarRecebimentoMultaAction,
} from "@/lib/plataforma/financeiro-actions";
import { listarControleFinanceiro } from "../financeiro-admin.service";

const SENHA = "Cafe-com-Leite-42";
const SENHA_PLAT = "Plataforma-Segura-2026";
const DOC = "52998224725";
const V_A = 9900;
const V_B = 14900;
const mult20 = (restantes: number, valor: number) => Math.floor((restantes * valor * 20 + 50) / 100);

const noon = (dia: string) => new Date(`${dia}T15:00:00Z`);
const hoje = (dia: string) => vi.setSystemTime(noon(dia));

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
  chamadas = 0;
  cancelamentos: string[] = [];
  assinaturas = new Map<string, EntradaAssinatura>();
  clientes = 0;
  async criarCliente() {
    this.chamadas++;
    return { id: `cus_${++this.clientes}` };
  }
  async criarAssinatura(e: EntradaAssinatura) {
    this.chamadas++;
    const id = `sub_${this.assinaturas.size + 1}`;
    this.assinaturas.set(id, e);
    return { id, status: "ACTIVE" };
  }
  async listarCobrancasDaAssinatura(): Promise<PagamentoAsaasApi[]> {
    this.chamadas++;
    return [];
  }
  async obterCobranca(): Promise<PagamentoAsaasApi> {
    this.chamadas++;
    throw new AsaasErro("n/a", 404, false);
  }
  async cancelarAssinatura(id: string) {
    this.chamadas++;
    this.cancelamentos.push(id);
  }
  async criarCheckout(_e: EntradaCheckout): Promise<{ id: string; link: string; status: string }> {
    this.chamadas++;
    throw new Error("não usado");
  }
  async cancelarCheckout() {
    this.chamadas++;
    return { status: "CANCELED" };
  }
  async atualizarAssinatura(): Promise<AssinaturaAsaasDetalhe> {
    throw new AsaasErro("atualização de assinatura não simulada neste teste", 404, false);
  }
  async obterAssinatura(): Promise<AssinaturaAsaasDetalhe> {
    this.chamadas++;
    throw new AsaasErro("n/a", 404, false);
  }
}

const ids = { org: "", admin: "", dono: "" };
let api: FakeAsaas;
let fetchSpy: { mock: { calls: unknown[] }; mockRestore: () => void };

async function limpar() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "financeiro_historico", "multa_recebimentos", "multas_cancelamento", "restituicoes", "contrato_aceites", "auditoria_plataforma", "sessoes_plataforma", "administradores_plataforma", "licenca_notificacoes", "licenca_historico", "eventos_asaas", "cobrancas", "licenca_checkouts", "contratos", "assinaturas", "licenca_cortesias", "organizacoes", "planos", "sessoes", "tokens_recuperacao", "limites_tentativa", "usuarios", "clientes", "tentativas_pin" RESTART IDENTITY CASCADE'
  );
  await prisma.plano.createMany({
    data: [
      { codigo: "ANUAL", nome: "Plano A", meses_contrato: 12, valor_centavos: V_A },
      { codigo: "MENSAL", nome: "Plano B", valor_centavos: V_B },
    ],
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  hoje("2026-03-04");
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("REDE BLOQUEADA NOS TESTES")) as unknown as typeof fetchSpy;
  process.env.LICENCIAMENTO_ATIVO = "false";
  process.env.PLATAFORMA_ADMIN_EMAILS = "dono@sysgc.com";
  delete process.env.ASAAS_API_KEY;
  api = new FakeAsaas();
  ambiente.cookies.clear();
  ambiente.cabecalhos.clear();
  await limpar();
  ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
  ids.admin = (await criarUsuarioDeTeste({ nome: "Admin Loja", email: "admin@loja.com", senha: SENHA, papel: "admin" })).id;
  ids.dono = (await prisma.administradorPlataforma.create({ data: { nome: "Dono SYSGC", email: "dono@sysgc.com", senha_hash: await gerarHashSenha(SENHA_PLAT), senha_alterada_em: new Date() } })).id;
});

afterEach(() => {
  expect(fetchSpy.mock.calls).toHaveLength(0); // nenhuma rede, em nenhum teste
  fetchSpy.mockRestore();
  vi.useRealTimers();
});

afterAll(async () => {
  await limpar();
  await prisma.$disconnect();
});

async function contratar(plano: "ANUAL" | "MENSAL", dia = "2026-03-04") {
  hoje(dia);
  const dados = { planoCodigo: plano, nome: "Conveniência União Ltda", documento: DOC, email: "loja@exemplo.com", ...COBRANCA_TESTE };
  const previa = await montarPreviaContratacao(dados);
  const u = await prisma.usuario.findUniqueOrThrow({ where: { id: ids.admin }, select: { id: true, nome: true, email: true } });
  const aceite = await registrarAceite({ organizacaoId: ids.org, finalidade: "CONTRATACAO", ...dados, usuario: u, ip: null, userAgent: null, versaoExibida: previa.versao, hashExibido: previa.sha256, checkboxMarcado: true });
  const r = await contratarPlano({ organizacaoId: ids.org, planoCodigo: plano, nome: dados.nome, documento: DOC, email: dados.email, usuarioId: ids.admin, ip: null, api, aceiteId: aceite.aceiteId });
  const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: r.contratoId } });
  return { ...r, subId: contrato.asaas_subscription_id! };
}

const pedido = (assinaturaId: string, extra: Partial<Parameters<typeof solicitarCancelamento>[0]> = {}) => ({ assinaturaId, usuarioId: ids.admin, motivo: "quero sair", api, ...extra });
const contagens = async () => ({ cobrancas: await prisma.cobranca.count(), contratos: await prisma.contrato.count(), assinaturas: await prisma.assinatura.count() });
const assinatura = (id: string) => prisma.assinatura.findUniqueOrThrow({ where: { id } });

// ---------------------------------------------------------------------------------------------------- apoio
const ESTADO_COBRANCAS = async () => (await prisma.cobranca.findMany({ orderBy: [{ contrato_id: "asc" }, { numero_parcela: "asc" }], select: { id: true, status: true, valor_centavos: true } }));
const pagar = (contratoId: string, ate: number) => prisma.cobranca.updateMany({ where: { contrato_id: contratoId, numero_parcela: { lte: ate } }, data: { status: "CONFIRMADA", paga_em: new Date() } });
const chave = () => `k-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const historicoDe = (id: string) => prisma.financeiroHistorico.findMany({ where: { entidade_id: id }, orderBy: { created_at: "asc" } });
const eventosFinanceiros = () => prisma.auditoriaPlataforma.findMany({ where: { evento: "FINANCEIRO_ACAO" }, orderBy: { criado_em: "asc" } });

async function entrarComoPlataforma() {
  const r = await autenticarPlataforma({ email: "dono@sysgc.com", senha: SENHA_PLAT, ip: "10.0.0.2" });
  if (!r.ok) throw new Error("login da plataforma");
  ambiente.cookies.set(COOKIE_PLATAFORMA, r.token);
}

/** Plano B contratado, 4 mensalidades já tratadas: pedido de rescisão em 10/08 (parcelas 7–12) aprovado com data efetiva 04/09 (parcelas 9–12 restantes... conforme o cálculo). */
async function multaTratada(plano: "ANUAL" | "MENSAL" = "MENSAL") {
  const c = await contratar(plano);
  hoje("2026-08-10");
  await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "quero sair", cienteDaMulta: true, api });
  const pedido = await prisma.multaCancelamento.findUniqueOrThrow({ where: { assinatura_id: c.assinaturaId } });
  await aprovarCancelamento({ assinaturaId: c.assinaturaId, adminId: ids.dono, efetivoEm: "2026-09-04", justificativa: "acordo de cancelamento", api });
  const m = await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: pedido.id } });
  hoje("2026-09-10"); // os recebimentos/perdões/execuções acontecem depois do tratamento
  return { c, m };
}
const receber = (multaId: string, valor: number, extra: Record<string, unknown> = {}) =>
  registrarRecebimentoMultaAction({ multaId, valorCentavos: valor, recebidoEm: "2026-09-10", chave: chave(), confirmar: true, ...extra } as never);

// =========================================================================== multa
describe("multa: calculada ≠ tratada ≠ recebida (nunca recebida só porque foi calculada)", () => {
  it("o pedido de rescisão cria a multa PENDENTE com valor, data e parcelas; nada é recebido, cobrado ou chamado", async () => {
    const c = await contratar("MENSAL");
    hoje("2026-08-10");
    const antes = await ESTADO_COBRANCAS();
    const chamadas = api.chamadas;
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "quero sair", cienteDaMulta: true, api });
    const m = await prisma.multaCancelamento.findUniqueOrThrow({ where: { assinatura_id: c.assinaturaId } });
    expect(m).toMatchObject({ estado: "PENDENTE", valor_calculado_centavos: mult20(6, V_B), recebido_centavos: 0, perdoado_centavos: 0, valor_final_centavos: null, tratada_em: null, tratada_por: null });
    expect(m.data_calculo.toISOString().slice(0, 10)).toBe("2026-08-10");
    expect((m.parcelas as { numero: number }[]).map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(await prisma.multaRecebimento.count()).toBe(0);
    expect(await ESTADO_COBRANCAS()).toEqual(antes);
    expect(api.chamadas).toBe(chamadas);
    const h = await historicoDe(m.id);
    expect(h.map((x) => x.operacao)).toEqual(["MULTA_CALCULADA"]);
    expect(h[0]).toMatchObject({ ator_tipo: "CLIENTE", ator_id: ids.admin, estado_novo: "PENDENTE" });
    // repetir o pedido (idempotente) não cria outra multa
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "quero sair", cienteDaMulta: true, api });
    expect(await prisma.multaCancelamento.count()).toBe(1);
  });

  it("sem tratamento (cancelamento não aprovado) não há valor final: recebimento e perdão são recusados", async () => {
    const c = await contratar("ANUAL");
    hoje("2026-08-10");
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "quero sair", cienteDaMulta: true, api });
    const m = await prisma.multaCancelamento.findUniqueOrThrow({ where: { assinatura_id: c.assinaturaId } });
    hoje("2026-09-10");
    await entrarComoPlataforma();
    expect(await receber(m.id, 100)).toMatchObject({ sucesso: false, erro: expect.stringContaining("não foi tratada") });
    expect(await perdoarMultaAction({ multaId: m.id, justificativa: "perdão sem tratamento", confirmar: true })).toMatchObject({ sucesso: false });
    expect((await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: m.id } })).estado).toBe("PENDENTE");
  });

  it("a aprovação grava o valor FINAL recalculado com a data efetiva e o responsável; a multa segue PENDENTE (aguardando recebimento)", async () => {
    const { m } = await multaTratada();
    expect(m).toMatchObject({ estado: "PENDENTE", valor_final_centavos: mult20(5, V_B), tratada_por: ids.dono, valor_calculado_centavos: mult20(6, V_B), recebido_centavos: 0 });
    expect(m.tratada_em).not.toBeNull();
    const h = await historicoDe(m.id);
    expect(h.map((x) => x.operacao)).toEqual(["MULTA_CALCULADA", "MULTA_TRATADA"]);
    expect(h[1]).toMatchObject({ ator_tipo: "ADMIN", ator_id: ids.dono });
    expect(h[1].valores_novos).toMatchObject({ valorFinalCentavos: mult20(5, V_B), valorCalculadoCentavos: mult20(6, V_B) });
  });

  it("recebimento TOTAL: exige confirmação, valor e data válidos; grava valor, data e responsável; vira RECEBIDA e depois não aceita mais nada", async () => {
    const { m } = await multaTratada();
    const final = m.valor_final_centavos!;
    await entrarComoPlataforma();
    const sem = await registrarRecebimentoMultaAction({ multaId: m.id, valorCentavos: final, recebidoEm: "2026-09-10", chave: chave(), confirmar: false });
    expect(sem).toMatchObject({ sucesso: false });
    for (const ruim of [0, -5, 10.5, Number.NaN, "100" as unknown as number, null as unknown as number, 1e12]) expect((await receber(m.id, ruim)).sucesso, String(ruim)).toBe(false);
    expect((await receber(m.id, final, { recebidoEm: "2999-01-01" })).sucesso).toBe(false); // futura
    expect((await receber(m.id, final, { recebidoEm: "10/09/2026" })).sucesso).toBe(false); // formato
    expect((await receber(m.id, final, { recebidoEm: "2026-08-01" })).sucesso).toBe(false); // antes do cálculo
    expect((await receber(m.id, final + 1)).sucesso).toBe(false); // excede o saldo
    expect(await prisma.multaRecebimento.count()).toBe(0);
    expect((await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: m.id } })).estado).toBe("PENDENTE"); // nada mudou

    const ok = await receber(m.id, final, { comprovanteRef: "PIX 123", observacao: "recebida na conta" });
    expect(ok).toMatchObject({ sucesso: true, estado: "RECEBIDA", saldoCentavos: 0 });
    const depois = await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: m.id }, include: { recebimentos: true } });
    expect(depois).toMatchObject({ estado: "RECEBIDA", recebido_centavos: final });
    expect(depois.recebimentos).toHaveLength(1);
    expect(depois.recebimentos[0]).toMatchObject({ valor_centavos: final, registrado_por: ids.dono, comprovante_ref: "PIX 123" });
    expect(depois.recebimentos[0].recebido_em.toISOString().slice(0, 10)).toBe("2026-09-10");
    expect((await receber(m.id, 1)).sucesso).toBe(false); // encerrada
    expect((await perdoarMultaAction({ multaId: m.id, justificativa: "tentando perdoar depois", confirmar: true })).sucesso).toBe(false);
  });

  it("recebimento PARCIAL com saldo e histórico por recebimento; só quita (RECEBIDA) quando a soma fecha o valor final", async () => {
    const { m } = await multaTratada("ANUAL");
    const final = m.valor_final_centavos!;
    await entrarComoPlataforma();
    const p1 = await receber(m.id, 5000);
    expect(p1).toMatchObject({ sucesso: true, estado: "PENDENTE", saldoCentavos: final - 5000 });
    const p2 = await receber(m.id, 3000);
    expect(p2).toMatchObject({ sucesso: true, estado: "PENDENTE", saldoCentavos: final - 8000 });
    expect((await receber(m.id, final - 8000 + 1)).sucesso).toBe(false);
    const p3 = await receber(m.id, final - 8000);
    expect(p3).toMatchObject({ sucesso: true, estado: "RECEBIDA", saldoCentavos: 0 });
    const linhas = await prisma.multaRecebimento.findMany({ where: { multa_id: m.id }, orderBy: { created_at: "asc" } });
    expect(linhas.map((l) => l.valor_centavos)).toEqual([5000, 3000, final - 8000]);
    expect(linhas.reduce((t, l) => t + l.valor_centavos, 0)).toBe(final);
    expect((await historicoDe(m.id)).map((x) => x.operacao)).toEqual(["MULTA_CALCULADA", "MULTA_TRATADA", "MULTA_RECEBIMENTO_PARCIAL", "MULTA_RECEBIMENTO_PARCIAL", "MULTA_RECEBIDA"]);
  });

  it("IDEMPOTENTE e SEM DUPLICIDADE: o mesmo envio repetido grava uma vez; envios simultâneos nunca recebem mais que o saldo", async () => {
    const { m } = await multaTratada();
    const final = m.valor_final_centavos!;
    await entrarComoPlataforma();
    const k = chave();
    const a = await registrarRecebimentoMultaAction({ multaId: m.id, valorCentavos: 4000, recebidoEm: "2026-09-10", chave: k, confirmar: true });
    const b = await registrarRecebimentoMultaAction({ multaId: m.id, valorCentavos: 4000, recebidoEm: "2026-09-10", chave: k, confirmar: true });
    expect(a).toMatchObject({ sucesso: true, repetido: false });
    expect(b).toMatchObject({ sucesso: true, repetido: true });
    expect(await prisma.multaRecebimento.count()).toBe(1);

    // 6 pedidos simultâneos, cada um com o saldo inteiro e chave própria: exatamente UM passa
    const rs = await Promise.all(Array.from({ length: 6 }, () => receber(m.id, final - 4000)));
    expect(rs.filter((r) => r.sucesso)).toHaveLength(1);
    const depois = await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: m.id } });
    expect(depois).toMatchObject({ estado: "RECEBIDA", recebido_centavos: final });
    expect(await prisma.multaRecebimento.count()).toBe(2);
  });

  it("perdão: exige justificativa, data e responsável; quita o saldo (inclusive depois de recebimento parcial) e encerra a multa", async () => {
    const { m } = await multaTratada();
    const final = m.valor_final_centavos!;
    await entrarComoPlataforma();
    expect((await perdoarMultaAction({ multaId: m.id, justificativa: "curta", confirmar: true })).sucesso).toBe(false);
    expect((await perdoarMultaAction({ multaId: m.id, justificativa: "justificativa longa o bastante", confirmar: false })).sucesso).toBe(false);
    expect((await perdoarMultaAction({ multaId: m.id, justificativa: "justificativa longa o bastante", dataPerdao: "2999-01-01", confirmar: true })).sucesso).toBe(false);
    expect((await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: m.id } })).estado).toBe("PENDENTE");
    await receber(m.id, 2000);
    expect((await perdoarMultaAction({ multaId: m.id, justificativa: "cliente antigo, relação comercial", dataPerdao: "2026-09-09", confirmar: true })).sucesso).toBe(true);
    const d = await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: m.id } });
    expect(d).toMatchObject({ estado: "PERDOADA", recebido_centavos: 2000, perdoado_centavos: final - 2000, perdoada_por: ids.dono, justificativa_perdao: "cliente antigo, relação comercial" });
    expect(d.data_perdao!.toISOString().slice(0, 10)).toBe("2026-09-09");
    expect((await perdoarMultaAction({ multaId: m.id, justificativa: "perdoar duas vezes não pode", confirmar: true })).sucesso).toBe(false);
    expect((await receber(m.id, 1)).sucesso).toBe(false);
    const h = await historicoDe(m.id);
    expect(h[h.length - 1]).toMatchObject({ operacao: "MULTA_PERDOADA", ator_id: ids.dono, justificativa: "cliente antigo, relação comercial", estado_anterior: "PENDENTE", estado_novo: "PERDOADA" });
    expect(h[h.length - 1].valores_anteriores).toMatchObject({ perdoadoCentavos: 0, saldoCentavos: final - 2000 });
    expect(h[h.length - 1].valores_novos).toMatchObject({ perdoadoCentavos: final - 2000, saldoCentavos: 0 });
  });

  it("o banco recusa apagar ou alterar multa finalizada, recebimentos e histórico (mesmo por SQL direto)", async () => {
    const { m } = await multaTratada();
    await entrarComoPlataforma();
    await receber(m.id, m.valor_final_centavos!);
    const rec = await prisma.multaRecebimento.findFirstOrThrow();
    const hist = await prisma.financeiroHistorico.findFirstOrThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE multas_cancelamento SET recebido_centavos = 0 WHERE id = '${m.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`DELETE FROM multas_cancelamento WHERE id = '${m.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE multa_recebimentos SET valor_centavos = 1 WHERE id = '${rec.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`DELETE FROM multa_recebimentos WHERE id = '${rec.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE financeiro_historico SET justificativa = 'x' WHERE id = '${hist.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`DELETE FROM financeiro_historico WHERE id = '${hist.id}'`)).rejects.toThrow();
  });

  it("o banco impede estados incoerentes por SQL direto: RECEBIDA sem valor, valor recebido acima do final, perdão sem justificativa", async () => {
    const { m } = await multaTratada();
    await expect(prisma.$executeRawUnsafe(`UPDATE multas_cancelamento SET estado = 'RECEBIDA' WHERE id = '${m.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE multas_cancelamento SET recebido_centavos = ${m.valor_final_centavos! + 1} WHERE id = '${m.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE multas_cancelamento SET estado = 'PERDOADA', perdoado_centavos = ${m.valor_final_centavos}, perdoada_em = now(), perdoada_por = '${ids.dono}', data_perdao = current_date WHERE id = '${m.id}'`)).rejects.toThrow();
    expect((await prisma.multaCancelamento.findUniqueOrThrow({ where: { id: m.id } })).estado).toBe("PENDENTE");
  });
});

// =========================================================================== restituição
describe("restituição: PENDENTE → APROVADA → EXECUTADA (ou CANCELADA), sem estorno real", () => {
  async function restituicaoPendente(valorPago = 2) {
    const c = await contratar("MENSAL");
    await pagar(c.contratoId, valorPago);
    await entrarComoPlataforma();
    const r = await abrirRestituicaoManualAction({ assinaturaId: c.assinaturaId, valorCentavos: V_B, motivo: "cobrança indevida em duplicidade", chave: chave(), confirmar: true });
    expect(r.sucesso).toBe(true);
    return { c, id: r.id! };
  }

  it("fluxo completo: valores calculado/aprovado/restituído e data, responsável e comprovante de cada etapa; histórico com valores anteriores/novos", async () => {
    const { c, id } = await restituicaoPendente();
    const aprovada = await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B, confirmar: true });
    expect(aprovada.sucesso).toBe(true);
    const ex = await executarRestituicaoAction({ id, valorRestituidoCentavos: V_B, executadaEm: "2026-03-04", comprovanteRef: "TED 987", observacoes: "devolvido por transferência", confirmar: true });
    expect(ex.sucesso).toBe(true);
    const r = await prisma.restituicao.findUniqueOrThrow({ where: { id } });
    expect(r).toMatchObject({ estado: "EXECUTADA", origem: "OUTRO", valor_calculado_centavos: V_B, valor_aprovado_centavos: V_B, valor_restituido_centavos: V_B, aprovada_por: ids.dono, executada_por: ids.dono, comprovante_ref: "TED 987", solicitada_por_tipo: "ADMIN", solicitada_por: ids.dono });
    expect(r.aprovada_em).not.toBeNull();
    expect(r.executada_em!.toISOString().slice(0, 10)).toBe("2026-03-04");
    const h = await historicoDe(id);
    expect(h.map((x) => x.operacao)).toEqual(["RESTITUICAO_SOLICITADA", "RESTITUICAO_APROVADA", "RESTITUICAO_EXECUTADA"]);
    expect(h.map((x) => x.estado_novo)).toEqual(["PENDENTE", "APROVADA", "EXECUTADA"]);
    expect(h[2].valores_anteriores).toMatchObject({ valorAprovadoCentavos: V_B, valorRestituidoCentavos: null });
    expect(h[2].valores_novos).toMatchObject({ valorRestituidoCentavos: V_B, executadaEm: "2026-03-04" });
    expect(h.every((x) => x.ator_id === ids.dono && x.ator_tipo === "ADMIN")).toBe(true);
    // a auditoria da plataforma tem uma linha por operação, com o administrador
    const ev = await eventosFinanceiros();
    expect(ev.map((e) => (e.detalhes as { operacao: string }).operacao)).toEqual(["RESTITUICAO_SOLICITADA", "RESTITUICAO_APROVADA", "RESTITUICAO_EXECUTADA"]);
    expect(ev.every((e) => e.administrador_id === ids.dono)).toBe(true);
    // estorno real? nenhum: cobranças intactas e nenhuma chamada externa
    expect(await prisma.cobranca.count({ where: { status: "ESTORNADA" } })).toBe(0);
    expect((await prisma.cobranca.findMany({ where: { contrato_id: c.contratoId, numero_parcela: { lte: 2 } } })).every((x) => x.status === "CONFIRMADA")).toBe(true);
    expect(api.cancelamentos).toEqual([]);
  });

  it("não executa sem confirmação, sem aprovar, com valor/data inválidos, acima do aprovado — e nada é gravado", async () => {
    const { id } = await restituicaoPendente();
    const exec = (extra: Record<string, unknown> = {}) => executarRestituicaoAction({ id, valorRestituidoCentavos: V_B, executadaEm: "2026-03-04", confirmar: true, ...extra } as never);
    expect((await exec()).sucesso).toBe(false); // ainda PENDENTE (não aprovada)
    expect((await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B, confirmar: false })).sucesso).toBe(false);
    expect((await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B + 1, confirmar: true })).sucesso).toBe(false); // acima do calculado
    expect((await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B - 100, confirmar: true })).sucesso).toBe(false); // menos que o calculado exige justificativa
    expect((await prisma.restituicao.findUniqueOrThrow({ where: { id } })).estado).toBe("PENDENTE");
    expect((await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B - 100, justificativa: "desconto da tarifa bancária", confirmar: true })).sucesso).toBe(true);
    expect((await exec({ confirmar: false })).sucesso).toBe(false);
    expect((await exec({ valorRestituidoCentavos: 0 })).sucesso).toBe(false);
    expect((await exec({ valorRestituidoCentavos: V_B })).sucesso).toBe(false); // acima do aprovado
    expect((await exec({ valorRestituidoCentavos: 10.5 })).sucesso).toBe(false);
    expect((await exec({ executadaEm: "2999-01-01" })).sucesso).toBe(false);
    expect((await exec({ executadaEm: "ontem" })).sucesso).toBe(false);
    expect((await exec({ executadaEm: "2020-01-01", valorRestituidoCentavos: V_B - 100 })).sucesso).toBe(false); // antes da solicitação
    const r = await prisma.restituicao.findUniqueOrThrow({ where: { id } });
    expect(r).toMatchObject({ estado: "APROVADA", valor_restituido_centavos: null, executada_em: null, executada_por: null, valor_aprovado_centavos: V_B - 100 });
  });

  it("EXECUÇÃO DUPLICADA: a segunda é recusada; execuções simultâneas gravam UMA só", async () => {
    const { id } = await restituicaoPendente();
    await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B, confirmar: true });
    const rs = await Promise.all(Array.from({ length: 6 }, () => executarRestituicaoAction({ id, valorRestituidoCentavos: V_B, executadaEm: "2026-03-04", comprovanteRef: "X", confirmar: true })));
    expect(rs.filter((r) => r.sucesso)).toHaveLength(1);
    const seq = await executarRestituicaoAction({ id, valorRestituidoCentavos: V_B, executadaEm: "2026-03-04", confirmar: true });
    expect(seq).toMatchObject({ sucesso: false, erro: expect.stringContaining("já foi executada") });
    expect((await historicoDe(id)).filter((h) => h.operacao === "RESTITUICAO_EXECUTADA")).toHaveLength(1);
    expect(await eventosFinanceiros().then((e) => e.filter((x) => (x.detalhes as { operacao: string }).operacao === "RESTITUICAO_EXECUTADA"))).toHaveLength(1);
  });

  it("aprovações e cancelamentos simultâneos: uma única transição vence e o registro nunca fica incoerente", async () => {
    const { id } = await restituicaoPendente();
    const rs = await Promise.all([
      aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B, confirmar: true }),
      aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B, confirmar: true }),
      cancelarRestituicaoAction({ id, justificativa: "cancelada por engano do operador", confirmar: true }),
      cancelarRestituicaoAction({ id, justificativa: "cancelada por engano do operador", confirmar: true }),
    ]);
    expect(rs.filter((r) => r.sucesso).length).toBeGreaterThanOrEqual(1);
    const r = await prisma.restituicao.findUniqueOrThrow({ where: { id } });
    expect(["APROVADA", "CANCELADA"]).toContain(r.estado);
    const h = await historicoDe(id);
    expect(h.filter((x) => x.operacao === "RESTITUICAO_APROVADA").length).toBeLessThanOrEqual(1);
    expect(h.filter((x) => x.operacao === "RESTITUICAO_CANCELADA").length).toBeLessThanOrEqual(1);
  });

  it("cancelar: exige justificativa e confirmação; só PENDENTE/APROVADA; depois de EXECUTADA ou CANCELADA nada mais muda (também no banco)", async () => {
    const { id } = await restituicaoPendente();
    expect((await cancelarRestituicaoAction({ id, justificativa: "curta", confirmar: true })).sucesso).toBe(false);
    expect((await cancelarRestituicaoAction({ id, justificativa: "justificativa suficiente", confirmar: false })).sucesso).toBe(false);
    expect((await cancelarRestituicaoAction({ id, justificativa: "pedido feito por engano", confirmar: true })).sucesso).toBe(true);
    const r = await prisma.restituicao.findUniqueOrThrow({ where: { id } });
    expect(r).toMatchObject({ estado: "CANCELADA", cancelada_por: ids.dono, justificativa: "pedido feito por engano" });
    expect((await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B, confirmar: true })).sucesso).toBe(false);
    expect((await cancelarRestituicaoAction({ id, justificativa: "cancelar de novo não pode", confirmar: true })).sucesso).toBe(false);
    await expect(prisma.$executeRawUnsafe(`UPDATE restituicoes SET estado = 'PENDENTE' WHERE id = '${id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`DELETE FROM restituicoes WHERE id = '${id}'`)).rejects.toThrow();
  });

  it("registro executado é imutável e o banco recusa EXECUTADA incompleta ou valores acima do aprovado", async () => {
    const { id } = await restituicaoPendente();
    await expect(prisma.$executeRawUnsafe(`UPDATE restituicoes SET estado = 'EXECUTADA' WHERE id = '${id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE restituicoes SET estado = 'APROVADA', valor_aprovado_centavos = 100 WHERE id = '${id}'`)).rejects.toThrow(); // sem aprovada_em/por
    await aprovarRestituicaoAction({ id, valorAprovadoCentavos: V_B, confirmar: true });
    await expect(prisma.$executeRawUnsafe(`UPDATE restituicoes SET estado = 'EXECUTADA', valor_restituido_centavos = ${V_B + 1}, executada_em = current_date, executada_registrada_em = now(), executada_por = '${ids.dono}' WHERE id = '${id}'`)).rejects.toThrow();
    await executarRestituicaoAction({ id, valorRestituidoCentavos: V_B, executadaEm: "2026-03-04", confirmar: true });
    await expect(prisma.$executeRawUnsafe(`UPDATE restituicoes SET valor_restituido_centavos = 1 WHERE id = '${id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE restituicoes SET valor_calculado_centavos = 1 WHERE id = '${id}'`)).rejects.toThrow();
  });

  it("restituição manual: limitada ao total JÁ PAGO e idempotente pela chave", async () => {
    const c = await contratar("MENSAL");
    await pagar(c.contratoId, 1);
    await entrarComoPlataforma();
    const k = chave();
    const base = { assinaturaId: c.assinaturaId, motivo: "cobrança indevida em duplicidade", confirmar: true };
    expect((await abrirRestituicaoManualAction({ ...base, valorCentavos: V_B + 1, chave: chave() })).sucesso).toBe(false); // mais que o pago
    expect((await abrirRestituicaoManualAction({ ...base, valorCentavos: V_B, chave: k, confirmar: false })).sucesso).toBe(false);
    expect((await abrirRestituicaoManualAction({ ...base, valorCentavos: V_B, motivo: "curto", chave: chave() })).sucesso).toBe(false);
    const a = await abrirRestituicaoManualAction({ ...base, valorCentavos: V_B, chave: k });
    const b = await abrirRestituicaoManualAction({ ...base, valorCentavos: V_B, chave: k });
    expect(a).toMatchObject({ sucesso: true, repetido: false });
    expect(b).toMatchObject({ sucesso: true, repetido: true, id: a.id });
    expect(await prisma.restituicao.count()).toBe(1);
    // o pago já está coberto: outra restituição manual não pode devolver o mesmo dinheiro de novo
    expect((await abrirRestituicaoManualAction({ ...base, valorCentavos: 100, chave: chave() })).sucesso).toBe(false);
    // a assinatura nunca paga não tem o que restituir
    const nova = await prisma.restituicao.findMany();
    expect(nova).toHaveLength(1);
  });
});

// =========================================================================== origens: descontinuação e arrependimento
describe("origens da restituição e separação entre arrependimento e cancelamento antecipado", () => {
  it("DESCONTINUAÇÃO: abre a restituição com o valor INTEGRAL calculado (sem proporcional); repetir não duplica; sem nada pago não abre", async () => {
    const c = await contratar("ANUAL");
    await entrarComoPlataforma();
    expect(await abrirRestituicaoDescontinuacaoAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-09-20" })).toMatchObject({ sucesso: false, erro: expect.stringContaining("nada a restituir") });
    await pagar(c.contratoId, 8); // a 8ª (vence 04/10) foi paga e o período não será disponibilizado
    const a = await abrirRestituicaoDescontinuacaoAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-09-20" });
    expect(a).toMatchObject({ sucesso: true, repetido: false });
    const r = await prisma.restituicao.findUniqueOrThrow({ where: { id: a.id } });
    expect(r).toMatchObject({ origem: "DESCONTINUACAO", estado: "PENDENTE", valor_calculado_centavos: V_A, solicitada_por_tipo: "ADMIN", solicitada_por: ids.dono });
    expect(r.detalhes).toMatchObject({ proporcionalPorDia: false, multaCentavos: 0, indenizacaoCentavos: 0, dataEncerramento: "2026-09-20" });
    const rs = await Promise.all(Array.from({ length: 5 }, () => abrirRestituicaoDescontinuacaoAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-09-20" })));
    expect(rs.every((x) => x.sucesso && x.repetido)).toBe(true);
    expect(await prisma.restituicao.count()).toBe(1);
    expect(await prisma.multaCancelamento.count()).toBe(0); // descontinuação não gera multa
  });

  it("DESCONTINUAÇÃO simultânea: cinco aberturas ao mesmo tempo geram UMA restituição", async () => {
    const c = await contratar("ANUAL");
    await pagar(c.contratoId, 9);
    await entrarComoPlataforma();
    const rs = await Promise.all(Array.from({ length: 5 }, () => abrirRestituicaoDescontinuacaoAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-08-15" })));
    expect(rs.every((x) => x.sucesso)).toBe(true);
    expect(rs.filter((x) => !x.repetido)).toHaveLength(1);
    expect(await prisma.restituicao.count()).toBe(1);
    expect((await prisma.restituicao.findFirstOrThrow()).valor_calculado_centavos).toBe(3 * V_A); // 7ª, 8ª e 9ª parcelas inteiras
  });

  it("ARREPENDIMENTO: abre a restituição PENDENTE do total pago, SEM multa, marcando o prazo como PENDENTE DE VALIDAÇÃO JURÍDICA e registrando as datas para análise", async () => {
    const c = await contratar("MENSAL");
    await pagar(c.contratoId, 1);
    hoje("2026-03-06");
    const r = await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "desisti da contratação", tipo: "ARREPENDIMENTO", api });
    expect(r).toMatchObject({ tipo: "ARREPENDIMENTO", multaCentavos: 0 });
    expect(await prisma.multaCancelamento.count()).toBe(0); // nunca multa
    const rest = await prisma.restituicao.findFirstOrThrow();
    expect(rest).toMatchObject({ origem: "ARREPENDIMENTO", estado: "PENDENTE", valor_calculado_centavos: V_B, solicitada_por_tipo: "CLIENTE", solicitada_por: ids.admin, valor_aprovado_centavos: null, valor_restituido_centavos: null });
    expect(rest.detalhes).toMatchObject({ marcoInicial: "DATA_DA_CONTRATACAO", validacaoJuridica: "PENDENTE_DE_VALIDACAO_JURIDICA" });
    const datas = (rest.detalhes as { datasParaAnalise: Record<string, string | null> }).datasParaAnalise;
    expect(datas).toMatchObject({ contratacao: "2026-03-04", solicitacao: "2026-03-06" });
    expect(datas.aceiteEm).not.toBeNull();
    expect(datas.assinaturaCriadaEm).not.toBeNull();
    expect(datas.primeiroPagamentoEm).not.toBeNull();
    const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "CANCELAMENTO_SOLICITADO" } });
    expect(h.detalhes).toMatchObject({ tipo: "ARREPENDIMENTO", multaCentavos: 0, validacaoJuridica: "PENDENTE_DE_VALIDACAO_JURIDICA" });
    // idempotente: repetir o pedido não cria outra restituição
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "desisti da contratação", tipo: "ARREPENDIMENTO", api });
    expect(await prisma.restituicao.count()).toBe(1);
    // a tela da SYSGC sinaliza a pendência jurídica e não considera nada devolvido
    await entrarComoPlataforma();
    const lista = await listarControleFinanceiroAction();
    expect(lista.restituicoes![0]).toMatchObject({ pendenteValidacaoJuridica: true, estado: "PENDENTE", valorRestituidoCentavos: null });
    expect(api.cancelamentos).toEqual([]);
  });

  it("ARREPENDIMENTO sem nenhum pagamento: nada a restituir, nenhum registro financeiro (e ainda sem multa)", async () => {
    const c = await contratar("ANUAL");
    hoje("2026-03-05");
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "desisti da contratação", tipo: "ARREPENDIMENTO", api });
    expect(await prisma.restituicao.count()).toBe(0);
    expect(await prisma.multaCancelamento.count()).toBe(0);
  });

  it("RESCISÃO ANTECIPADA gera multa e NUNCA restituição; ARREPENDIMENTO gera restituição e NUNCA multa", async () => {
    const c = await contratar("ANUAL");
    await pagar(c.contratoId, 1);
    hoje("2026-03-06");
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "quero sair", tipo: "RESCISAO_ANTECIPADA", cienteDaMulta: true, api });
    expect(await prisma.multaCancelamento.count()).toBe(1);
    expect(await prisma.restituicao.count()).toBe(0);
    expect((await prisma.multaCancelamento.findFirstOrThrow()).valor_calculado_centavos).toBe(mult20(11, V_A));
  });

  it("sem multa não há registro: rescisão com saldo zero não cria linha de multa", async () => {
    const c = await contratar("MENSAL");
    hoje("2027-03-03");
    await solicitarCancelamento({ assinaturaId: c.assinaturaId, usuarioId: ids.admin, motivo: "quero sair", cienteDaMulta: true, api });
    expect(await prisma.multaCancelamento.count()).toBe(0);
  });
});

// =========================================================================== autorização e isolamento
describe("autorização: só o administrador da plataforma; o responsável é sempre o da sessão", () => {
  it("visitante e usuário da loja (inclusive administrador) são negados em TODAS as ações e nada é gravado", async () => {
    const { m } = await multaTratada();
    const c = await prisma.assinatura.findFirstOrThrow();
    const antes = { rec: await prisma.multaRecebimento.count(), rest: await prisma.restituicao.count(), hist: await prisma.financeiroHistorico.count(), aud: await prisma.auditoriaPlataforma.count() };
    const chamar = async () => [
      await listarControleFinanceiroAction(),
      await registrarRecebimentoMultaAction({ multaId: m.id, valorCentavos: 100, recebidoEm: "2026-09-10", chave: chave(), confirmar: true }),
      await perdoarMultaAction({ multaId: m.id, justificativa: "tentativa sem autorização", confirmar: true }),
      await abrirRestituicaoDescontinuacaoAction({ assinaturaId: c.id, dataEncerramento: "2026-09-20" }),
      await abrirRestituicaoManualAction({ assinaturaId: c.id, valorCentavos: 100, motivo: "tentativa sem autorização", chave: chave(), confirmar: true }),
      await aprovarRestituicaoAction({ id: m.id, valorAprovadoCentavos: 100, confirmar: true }),
      await executarRestituicaoAction({ id: m.id, valorRestituidoCentavos: 100, executadaEm: "2026-09-10", confirmar: true }),
      await cancelarRestituicaoAction({ id: m.id, justificativa: "tentativa sem autorização", confirmar: true }),
    ];
    for (const r of await chamar()) expect(r.sucesso).toBe(false); // visitante
    // administrador da loja com sessão operacional válida
    ambiente.cookies.set("sessao", "token-da-loja-sem-valor-na-plataforma");
    for (const r of await chamar()) expect(r.sucesso).toBe(false);
    expect({ rec: await prisma.multaRecebimento.count(), rest: await prisma.restituicao.count(), hist: await prisma.financeiroHistorico.count(), aud: await prisma.auditoriaPlataforma.count() }).toEqual(antes);
  });

  it("o responsável gravado vem da SESSÃO: valores de 'responsável' enviados pela tela são ignorados", async () => {
    const { m } = await multaTratada();
    await entrarComoPlataforma();
    const r = await registrarRecebimentoMultaAction({ multaId: m.id, valorCentavos: 1000, recebidoEm: "2026-09-10", chave: chave(), confirmar: true, registradoPor: ids.admin, adminId: ids.admin } as never);
    expect(r.sucesso).toBe(true);
    expect((await prisma.multaRecebimento.findFirstOrThrow()).registrado_por).toBe(ids.dono);
  });

  it("entradas malformadas (objeto nulo, ids que não são UUID, textos gigantes) falham sem erro interno e sem gravar", async () => {
    await multaTratada();
    await entrarComoPlataforma();
    for (const entrada of [null, undefined, 42, "x", [], {}]) {
      expect((await registrarRecebimentoMultaAction(entrada as never)).sucesso).toBe(false);
      expect((await executarRestituicaoAction(entrada as never)).sucesso).toBe(false);
    }
    expect((await receber("nao-e-uuid", 100)).sucesso).toBe(false);
    expect((await receber("00000000-0000-0000-0000-000000000000", 100)).sucesso).toBe(false);
    const { m } = { m: await prisma.multaCancelamento.findFirstOrThrow() };
    expect((await receber(m.id, 100, { comprovanteRef: "x".repeat(500) })).sucesso).toBe(false);
    expect((await receber(m.id, 100, { observacao: "x".repeat(5000) })).sucesso).toBe(false);
    expect((await receber(m.id, 100, { chave: "" })).sucesso).toBe(false);
    expect(await prisma.multaRecebimento.count()).toBe(0);
    // injeção de SQL em campos livres é apenas texto
    expect((await receber(m.id, 100, { comprovanteRef: "'; DROP TABLE multas_cancelamento; --" })).sucesso).toBe(true);
    expect(await prisma.multaCancelamento.count()).toBe(1);
  });

  it("a listagem mostra cada multa/restituição com valores, responsáveis, parcelas e histórico — e nada de segredo", async () => {
    const { m } = await multaTratada();
    await entrarComoPlataforma();
    await receber(m.id, 2000, { comprovanteRef: "PIX 1" });
    const r = await listarControleFinanceiroAction();
    expect(r.sucesso).toBe(true);
    const x = r.multas![0];
    expect(x).toMatchObject({ situacao: "AGUARDANDO_RECEBIMENTO", valorCalculadoCentavos: mult20(6, V_B), valorFinalCentavos: mult20(5, V_B), recebidoCentavos: 2000, saldoCentavos: mult20(5, V_B) - 2000, tratadaPor: "Dono SYSGC", organizacao: "Conveniência União Ltda" });
    expect(x.parcelas.map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(x.recebimentos[0]).toMatchObject({ valorCentavos: 2000, registradoPor: "Dono SYSGC", comprovanteRef: "PIX 1" });
    expect(r.historico!.map((h) => h.operacao)).toContain("MULTA_RECEBIMENTO_PARCIAL");
    const texto = JSON.stringify(r);
    expect(texto).not.toMatch(/senha|token|hash|cookie/i);
    // o serviço de leitura diretamente também coincide
    expect((await listarControleFinanceiro()).multas).toHaveLength(1);
  });
});

// =========================================================================== sem efeitos externos
describe("nenhuma operação financeira cobra, estorna ou chama serviço externo", () => {
  it("percorrer multa e restituição inteiras não cria cobrança, não altera as existentes e não toca o Asaas (fetch bloqueado em todos os testes)", async () => {
    const { c, m } = await multaTratada();
    await pagar(c.contratoId, 2);
    const cobrancasAntes = await ESTADO_COBRANCAS();
    const chamadasAntes = api.chamadas;
    await entrarComoPlataforma();
    await receber(m.id, 1000);
    await perdoarMultaAction({ multaId: m.id, justificativa: "negociação comercial aceita", confirmar: true });
    const rr = await abrirRestituicaoManualAction({ assinaturaId: c.assinaturaId, valorCentavos: V_B, motivo: "cobrança indevida em duplicidade", chave: chave(), confirmar: true });
    await aprovarRestituicaoAction({ id: rr.id!, valorAprovadoCentavos: V_B, confirmar: true });
    await executarRestituicaoAction({ id: rr.id!, valorRestituidoCentavos: V_B, executadaEm: "2026-09-10", confirmar: true });
    expect(await ESTADO_COBRANCAS()).toEqual(cobrancasAntes);
    expect(api.chamadas).toBe(chamadasAntes);
    expect(process.env.LICENCIAMENTO_ATIVO).toBe("false");
    // o afterEach confirma que fetch (Asaas/Resend) jamais foi chamado
  });
});
