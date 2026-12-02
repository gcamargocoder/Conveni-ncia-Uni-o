// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/**
 * CANCELAMENTO ANTECIPADO dos dois planos e RESTITUIÇÃO INTEGRAL na descontinuação, contra um PostgreSQL REAL de teste.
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
import { aprovarCancelamentoAction } from "@/lib/plataforma/assinaturas-actions";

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
    'TRUNCATE TABLE "contrato_aceites", "auditoria_plataforma", "sessoes_plataforma", "administradores_plataforma", "licenca_notificacoes", "licenca_historico", "eventos_asaas", "cobrancas", "licenca_checkouts", "contratos", "assinaturas", "licenca_cortesias", "organizacoes", "planos", "sessoes", "tokens_recuperacao", "limites_tentativa", "usuarios", "clientes", "tentativas_pin" RESTART IDENTITY CASCADE'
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

// =========================================================================== cancelamento antecipado
describe("cancelamento antecipado: os DOIS planos, antes dos 12 meses", () => {
  it.each([
    ["ANUAL", V_A],
    ["MENSAL", V_B],
  ] as const)("Plano %s: o pedido é registrado como PENDENTE com a multa de 20% sobre as mensalidades restantes; nada é encerrado, cobrado ou enviado ao Asaas", async (plano, valor) => {
    const c = await contratar(plano);
    hoje("2026-08-10"); // parcelas 7 a 12 ainda vencem
    const antes = await contagens();
    const chamadas = api.chamadas;

    const r = await solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }));
    expect(r).toMatchObject({ pendente: true, efetivadoEm: null, tipo: "RESCISAO_ANTECIPADA", repetido: false, multaCentavos: mult20(6, valor) });
    expect(r.demonstrativo).toMatchObject({ percentual: 20, saldoCentavos: 6 * valor, cobrancaAutomatica: false });
    expect(r.demonstrativo!.parcelasRestantes.map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);

    const a = await assinatura(c.assinaturaId);
    expect(a).toMatchObject({ cancelamento_tipo: "RESCISAO_ANTECIPADA", cancelamento_multa_centavos: mult20(6, valor), cancelamento_efetivo_em: null });
    expect(a.cancelamento_pedido_em).not.toBeNull();
    expect(await contagens()).toEqual(antes); // nenhuma cobrança (da multa ou das mensalidades) criada ou cancelada
    expect((await prisma.contrato.findFirstOrThrow()).status).not.toBe("CANCELADO"); // não encerrou
    expect(await prisma.cobranca.count({ where: { status: "CANCELADA" } })).toBe(0);
    expect(api.chamadas).toBe(chamadas); // nem uma chamada ao Asaas
    expect(api.cancelamentos).toEqual([]); // a recorrência segue
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado).toMatchObject({ cancelamentoAgendado: false }); // o pedido não agenda nem encerra nada
  });

  it("a multa é a MESMA conta nos dois planos: depende só de valor, início e data (demonstrativo igual ao do pedido)", async () => {
    const a = await contratar("ANUAL");
    hoje("2026-08-10");
    const antes = await demonstrarCancelamento({ assinaturaId: a.assinaturaId });
    expect(antes).toMatchObject({ situacao: "ANTES_DO_PRAZO_MINIMO", prazoMinimoAte: "2027-03-04", arrependimentoAte: null });
    expect(antes.multa.multaCentavos).toBe(mult20(6, V_A));
    const gravado = await solicitarCancelamento(pedido(a.assinaturaId, { cienteDaMulta: true }));
    expect(gravado.multaCentavos).toBe(antes.multa.multaCentavos); // o que a tela mostrou é o que foi registrado
    expect(await prisma.licencaHistorico.count({ where: { acao: "CANCELAMENTO_SOLICITADO" } })).toBe(1); // o demonstrativo não grava nada
  });

  it("exige a CIÊNCIA do demonstrativo quando há multa; sem ela nada é gravado (nem aceitando valores 'parecidos')", async () => {
    const c = await contratar("MENSAL");
    hoje("2026-08-10");
    for (const ciente of [undefined, false, "true", 1] as unknown[]) {
      await expect(solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: ciente as boolean }))).rejects.toMatchObject({ codigo: "CIENCIA_MULTA_OBRIGATORIA" });
    }
    expect((await assinatura(c.assinaturaId)).cancelamento_pedido_em).toBeNull();
    expect(await prisma.licencaHistorico.count({ where: { acao: "CANCELAMENTO_SOLICITADO" } })).toBe(0);
    await expect(solicitarCancelamento(pedido(c.assinaturaId, { motivo: "x", cienteDaMulta: true }))).rejects.toMatchObject({ codigo: "MOTIVO_OBRIGATORIO" });
    await expect(solicitarCancelamento(pedido(c.assinaturaId, { tipo: "OUTRO" as never, cienteDaMulta: true }))).rejects.toMatchObject({ codigo: "TIPO_INVALIDO" });
  });

  it("registro e auditoria: histórico imutável com tipo, multa, saldo, parcelas e usuário; avisos ao cliente e à SYSGC (tratar a multa MANUALMENTE)", async () => {
    const c = await contratar("MENSAL");
    hoje("2026-08-10");
    await solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }));
    const h = await prisma.licencaHistorico.findMany({ where: { acao: "CANCELAMENTO_SOLICITADO" } });
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ origem: "CLIENTE", usuario_id: ids.admin, assinatura_id: c.assinaturaId, motivo: "quero sair" });
    expect(h[0].detalhes).toMatchObject({ tipo: "RESCISAO_ANTECIPADA", multaCentavos: mult20(6, V_B), saldoCentavos: 6 * V_B, parcelasRestantes: [7, 8, 9, 10, 11, 12], dataCalculo: "2026-08-10", cienteDaMulta: true, cobrancaAutomatica: false });
    await expect(prisma.licencaHistorico.updateMany({ data: { motivo: "adulterado" } })).rejects.toThrow(); // somente de acréscimo
    const cliente = await prisma.licencaNotificacao.findMany({ where: { destino: "CLIENTE", tipo: "CANCELAMENTO" } });
    expect(cliente).toHaveLength(1);
    expect(cliente[0].mensagem).toContain("fora das cobranças automáticas");
    const plat = await prisma.licencaNotificacao.findMany({ where: { destino: "PLATAFORMA", tipo: "CANCELAMENTO_PEDIDO_PLATAFORMA" } });
    expect(plat).toHaveLength(1);
    expect(plat[0].mensagem).toContain("MANUALMENTE");
    // a administração vê o tipo e a multa na lista de assinaturas
    const linha = (await listarAssinaturasPlataforma()).find((x) => x.assinaturaId === c.assinaturaId)!;
    expect(linha).toMatchObject({ cancelamentoSolicitado: true, cancelamentoTipo: "RESCISAO_ANTECIPADA", cancelamentoMultaCentavos: mult20(6, V_B) });
  });

  it("IDEMPOTENTE: pedido repetido devolve o mesmo pedido, sem novo histórico, aviso ou multa (nem sem a ciência)", async () => {
    const c = await contratar("MENSAL");
    hoje("2026-08-10");
    const a = await solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }));
    const b = await solicitarCancelamento(pedido(c.assinaturaId)); // repetido, até sem a ciência
    expect(a.repetido).toBe(false);
    expect(b).toMatchObject({ repetido: true, pendente: true, tipo: "RESCISAO_ANTECIPADA", multaCentavos: a.multaCentavos });
    hoje("2026-09-20"); // e dias depois: a multa NÃO é recalculada
    expect((await solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }))).multaCentavos).toBe(a.multaCentavos);
    expect(await prisma.licencaHistorico.count({ where: { acao: "CANCELAMENTO_SOLICITADO" } })).toBe(1);
    expect(await prisma.licencaNotificacao.count({ where: { tipo: "CANCELAMENTO_PEDIDO_PLATAFORMA" } })).toBe(1);
    expect((await assinatura(c.assinaturaId)).cancelamento_multa_centavos).toBe(a.multaCentavos);
  });

  it("pedidos SIMULTÂNEOS (cliques duplicados) geram UM único registro", async () => {
    const c = await contratar("ANUAL");
    hoje("2026-08-10");
    const todos = await Promise.all(Array.from({ length: 8 }, () => solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }))));
    expect(todos.filter((r) => !r.repetido)).toHaveLength(1);
    expect(new Set(todos.map((r) => r.multaCentavos)).size).toBe(1);
    expect(await prisma.licencaHistorico.count({ where: { acao: "CANCELAMENTO_SOLICITADO" } })).toBe(1);
    expect(await prisma.licencaNotificacao.count({ where: { tipo: "CANCELAMENTO", assinatura_id: c.assinaturaId } })).toBe(1);
  });
});

describe("depois do compromisso inicial", () => {
  it("Plano B: ao completar 12 meses cancela SEM multa, interrompe só as cobranças futuras e pede o cancelamento da recorrência", async () => {
    const c = await contratar("MENSAL");
    hoje("2027-03-03"); // um dia antes: ainda é rescisão antecipada, agora sem parcela restante (multa zero), e fica pendente
    const d = await demonstrarCancelamento({ assinaturaId: c.assinaturaId });
    expect(d).toMatchObject({ situacao: "ANTES_DO_PRAZO_MINIMO" });
    expect(d.multa.multaCentavos).toBe(0);
    hoje("2027-03-04");
    expect((await demonstrarCancelamento({ assinaturaId: c.assinaturaId })).situacao).toBe("PRAZO_MINIMO_CUMPRIDO");
    const r = await solicitarCancelamento(pedido(c.assinaturaId));
    expect(r).toMatchObject({ pendente: false, tipo: "APOS_PRAZO_MINIMO", multaCentavos: 0, repetido: false, demonstrativo: null });
    expect(r.efetivadoEm).toBe("2027-03-04");
    expect(await assinatura(c.assinaturaId)).toMatchObject({ cancelamento_tipo: "APOS_PRAZO_MINIMO", cancelamento_multa_centavos: 0 });
    expect(api.cancelamentos).toEqual([c.subId]); // só aqui a recorrência é cancelada
    expect((await prisma.contrato.findFirstOrThrow()).status).toBe("CANCELADO");
    expect(await prisma.licencaHistorico.count({ where: { acao: "CANCELAR" } })).toBe(1);
    const repetido = await solicitarCancelamento(pedido(c.assinaturaId));
    expect(repetido.repetido).toBe(true);
    expect(api.cancelamentos).toEqual([c.subId]); // repetir NÃO cancela de novo no Asaas
  });

  it("Plano A: continua encerrando sozinho após as 12 parcelas (sem renovação automática); depois disso não há o que cancelar nem multa", async () => {
    const c = await contratar("ANUAL");
    await prisma.cobranca.updateMany({ where: { contrato_id: c.contratoId }, data: { status: "CONFIRMADA" } });
    hoje("2027-03-08");
    const av = await persistirAvaliacao(c.assinaturaId, "SISTEMA");
    expect(av.resultado!.estado).toBe("ENCERRADA");
    await expect(solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }))).rejects.toMatchObject({ codigo: "JA_ENCERRADA" });
    expect(await prisma.contrato.count()).toBe(1); // nenhuma renovação automática
    expect(await prisma.cobranca.count()).toBe(12); // nenhuma 13ª cobrança
    expect((await assinatura(c.assinaturaId)).cancelamento_pedido_em).toBeNull();
    expect(api.cancelamentos).toEqual([]);
  });
});

// =========================================================================== direito de arrependimento
describe("direito de arrependimento NÃO é cancelamento antecipado: sem multa", () => {
  it("dentro dos 7 dias: pedido PENDENTE do tipo ARREPENDIMENTO, multa zero, sem exigir ciência de multa, nada encerrado ou cobrado", async () => {
    const c = await contratar("MENSAL");
    hoje("2026-03-11"); // 7º dia
    expect((await demonstrarCancelamento({ assinaturaId: c.assinaturaId })).arrependimentoAte).toBe("2026-03-11");
    const antes = await contagens();
    const r = await solicitarCancelamento(pedido(c.assinaturaId, { tipo: "ARREPENDIMENTO" })); // sem cienteDaMulta
    expect(r).toMatchObject({ pendente: true, efetivadoEm: null, tipo: "ARREPENDIMENTO", multaCentavos: 0, demonstrativo: null });
    expect(await assinatura(c.assinaturaId)).toMatchObject({ cancelamento_tipo: "ARREPENDIMENTO", cancelamento_multa_centavos: 0 });
    expect(await contagens()).toEqual(antes);
    expect(api.cancelamentos).toEqual([]);
    const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "CANCELAMENTO_SOLICITADO" } });
    expect(h.detalhes).toMatchObject({ tipo: "ARREPENDIMENTO", multaCentavos: 0, cobrancaAutomatica: false });
    expect((await listarAssinaturasPlataforma())[0]).toMatchObject({ cancelamentoTipo: "ARREPENDIMENTO", cancelamentoMultaCentavos: 0 });
  });

  it("o banco impede associar multa a arrependimento (ou a cancelamento depois do prazo mínimo), mesmo por SQL direto", async () => {
    const c = await contratar("MENSAL");
    hoje("2026-03-06");
    await solicitarCancelamento(pedido(c.assinaturaId, { tipo: "ARREPENDIMENTO" }));
    await expect(prisma.$executeRawUnsafe(`UPDATE assinaturas SET cancelamento_multa_centavos = 100 WHERE id = '${c.assinaturaId}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE assinaturas SET cancelamento_tipo = 'APOS_PRAZO_MINIMO', cancelamento_multa_centavos = 5 WHERE id = '${c.assinaturaId}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE assinaturas SET cancelamento_tipo = 'QUALQUER' WHERE id = '${c.assinaturaId}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`UPDATE assinaturas SET cancelamento_multa_centavos = -1, cancelamento_tipo = 'RESCISAO_ANTECIPADA' WHERE id = '${c.assinaturaId}'`)).rejects.toThrow();
  });

  it("passado o 7º dia o arrependimento é recusado (e o cliente é orientado ao cancelamento antecipado, COM multa); dentro dos 7 dias a rescisão escolhida tem multa", async () => {
    const c = await contratar("ANUAL");
    hoje("2026-03-12"); // 8º dia
    await expect(solicitarCancelamento(pedido(c.assinaturaId, { tipo: "ARREPENDIMENTO" }))).rejects.toMatchObject({ codigo: "ARREPENDIMENTO_FORA_DO_PRAZO" });
    expect((await demonstrarCancelamento({ assinaturaId: c.assinaturaId })).arrependimentoAte).toBeNull();
    expect((await assinatura(c.assinaturaId)).cancelamento_pedido_em).toBeNull();
    // e escolher "cancelamento antecipado" dentro dos 7 dias NÃO vira arrependimento: tem multa
    await limpar();
    ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
    ids.admin = (await criarUsuarioDeTeste({ nome: "Admin Loja", email: "admin@loja.com", senha: SENHA, papel: "admin" })).id;
    const d = await contratar("ANUAL");
    hoje("2026-03-06");
    const r = await solicitarCancelamento(pedido(d.assinaturaId, { tipo: "RESCISAO_ANTECIPADA", cienteDaMulta: true }));
    expect(r).toMatchObject({ tipo: "RESCISAO_ANTECIPADA", multaCentavos: mult20(11, V_A) });
  });
});

// =========================================================================== pedido ≠ tratamento ≠ encerramento ≠ recorrência
describe("integridade dos estados: pedido, tratamento da SYSGC, encerramento efetivo e cancelamento da recorrência", () => {
  it("o tratamento (aprovação) registra a multa FINAL para cobrança MANUAL, cancela a recorrência uma vez e só encerra no dia efetivo; nenhuma cobrança é criada", async () => {
    const c = await contratar("MENSAL");
    hoje("2026-08-10");
    await solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }));
    const cobrancas = await prisma.cobranca.count();
    expect(api.cancelamentos).toEqual([]); // 1) pedido: só registrado

    await aprovarCancelamento({ assinaturaId: c.assinaturaId, adminId: ids.dono, efetivoEm: "2026-09-04", justificativa: "acordo e cobrança manual da multa", api });
    expect(api.cancelamentos).toEqual([c.subId]); // 2) tratamento: recorrência cancelada (uma vez)
    const aprov = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "CANCELAMENTO_APROVADO" } });
    expect(aprov.detalhes).toMatchObject({ tipo: "RESCISAO_ANTECIPADA", multaPedidoCentavos: mult20(6, V_B), multaFinalCentavos: mult20(5, V_B), saldoFinalCentavos: 5 * V_B, cobrancaAutomatica: false, parcelasRestantes: [8, 9, 10, 11, 12] });
    expect(String((aprov.detalhes as { tratamentoDaMulta: string }).tratamentoDaMulta)).toContain("manual");
    await expect(aprovarCancelamento({ assinaturaId: c.assinaturaId, adminId: ids.dono, efetivoEm: "2026-09-04", justificativa: "de novo por engano", api })).rejects.toMatchObject({ codigo: "JA_APROVADO" });
    expect(api.cancelamentos).toEqual([c.subId]);

    hoje("2026-09-03"); // 3) encerramento efetivo: ainda não
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.estado).not.toBe("CANCELADA");
    hoje("2026-09-05");
    expect((await persistirAvaliacao(c.assinaturaId, "SISTEMA")).resultado!.estado).toBe("CANCELADA");
    // em nenhuma etapa houve cobrança nova, estorno ou cobrança da multa
    expect(await prisma.cobranca.count({ where: { status: { in: ["ESTORNADA"] } } })).toBe(0);
    expect(await prisma.cobranca.count()).toBe(cobrancas);
    expect(api.assinaturas.size).toBe(1);
  });

  it("a ação da SYSGC exige a sessão da plataforma; o administrador da loja não trata o próprio cancelamento", async () => {
    const c = await contratar("ANUAL");
    hoje("2026-08-10");
    await solicitarCancelamento(pedido(c.assinaturaId, { cienteDaMulta: true }));
    const entrada = { assinaturaId: c.assinaturaId, efetivoEm: "2026-09-04", justificativa: "tratamento do pedido" };
    expect((await aprovarCancelamentoAction(entrada)).sucesso).toBe(false); // visitante
    const r = await autenticarPlataforma({ email: "dono@sysgc.com", senha: SENHA_PLAT, ip: "10.0.0.2" });
    if (!r.ok) throw new Error("login da plataforma");
    ambiente.cookies.set(COOKIE_PLATAFORMA, r.token);
    expect((await aprovarCancelamentoAction(entrada)).sucesso).toBe(true);
    expect(await prisma.licencaHistorico.count({ where: { acao: "CANCELAMENTO_APROVADO", usuario_id: ids.dono } })).toBe(1);
  });

  it("sem pedido não há o que tratar", async () => {
    const c = await contratar("ANUAL");
    await expect(aprovarCancelamento({ assinaturaId: c.assinaturaId, adminId: ids.dono, efetivoEm: "2026-09-04", justificativa: "sem nenhum pedido", api })).rejects.toBeInstanceOf(LicencaErro);
  });
});

// =========================================================================== descontinuação pela SYSGC
describe("descontinuação pela SYSGC: restituição INTEGRAL do período pago e não disponibilizado (só cálculo e registro)", () => {
  async function entrarComoPlataforma() {
    const r = await autenticarPlataforma({ email: "dono@sysgc.com", senha: SENHA_PLAT, ip: "10.0.0.2" });
    if (!r.ok) throw new Error("login da plataforma");
    ambiente.cookies.set(COOKIE_PLATAFORMA, r.token);
  }
  const pagar = (contratoId: string, ate: number) => prisma.cobranca.updateMany({ where: { contrato_id: contratoId, numero_parcela: { lte: ate } }, data: { status: "CONFIRMADA" } });

  it("EXEMPLO: pagou a mensalidade do novo período e o sistema encerra antes de ele começar → devolve 100% daquela mensalidade (inteira, sem proporcional)", async () => {
    const c = await contratar("ANUAL");
    await pagar(c.contratoId, 8); // a 8ª (vence 04/10) foi paga
    await entrarComoPlataforma();
    const r = await calcularDescontinuacaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-09-20" });
    expect(r.demonstrativo).toMatchObject({ totalRestituirCentavos: V_A, multaCentavos: 0, indenizacaoCentavos: 0 });
    expect(r.demonstrativo!.restituir).toEqual([expect.objectContaining({ numero: 8, valorCentavos: V_A })]);
    expect(r.demonstrativo!.emCurso.map((p) => p.numero)).toEqual([7]); // o 7º período estava em curso: conta como utilizado, sem fração
    expect(r.demonstrativo!.utilizadas.map((p) => p.numero)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(r.demonstrativo!.dispensadas.map((p) => p.numero)).toEqual([9, 10, 11, 12]);
  });

  it("6 meses usados e encerramento antes do 7º: sem indenização pelos 6 futuros não pagos, nada devolvido por período utilizado, sem multa", async () => {
    const c = await contratar("ANUAL");
    await pagar(c.contratoId, 6);
    await entrarComoPlataforma();
    const r = await calcularDescontinuacaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-09-01" });
    expect(r.demonstrativo).toMatchObject({ totalRestituirCentavos: 0, totalDispensadoCentavos: 6 * V_A, multaCentavos: 0, indenizacaoCentavos: 0 });
    expect(r.demonstrativo!.restituir).toEqual([]);
    expect(r.demonstrativo!.dispensadas).toHaveLength(6);
    expect(r.demonstrativo!.utilizadas).toHaveLength(6);
  });

  it("registro para a futura execução administrativa: mensalidades inteiras, sem proporcional, pendente de execução manual; NADA é cobrado, estornado ou enviado ao Asaas", async () => {
    const c = await contratar("ANUAL");
    await pagar(c.contratoId, 9);
    await entrarComoPlataforma();
    const antes = await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" } });
    const chamadas = api.chamadas;
    const r = await calcularDescontinuacaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-08-15" }); // até a 6ª (04/08) o período já começou; 7ª, 8ª e 9ª foram pagas e não serão disponibilizadas
    expect(r.demonstrativo!.restituir.map((p) => p.numero)).toEqual([7, 8, 9]);
    expect(r.demonstrativo!.totalRestituirCentavos).toBe(3 * V_A);
    const h = await prisma.licencaHistorico.findFirstOrThrow({ where: { acao: "DESCONTINUACAO_CALCULADA" } });
    expect(h).toMatchObject({ origem: "ADMIN", usuario_id: ids.dono, assinatura_id: c.assinaturaId });
    expect(h.detalhes).toMatchObject({ totalRestituirCentavos: 3 * V_A, multaCentavos: 0, indenizacaoCentavos: 0, proporcionalPorDia: false, execucao: "pendente de execução administrativa manual" });
    expect((h.detalhes as { restituir: { valorCentavos: number }[] }).restituir.every((x) => x.valorCentavos === V_A)).toBe(true);
    expect(h.motivo).toContain("nada foi restituído nem cobrado");
    expect(await prisma.cobranca.findMany({ orderBy: { numero_parcela: "asc" } })).toEqual(antes); // nenhuma cobrança criada, alterada ou estornada
    expect(await prisma.cobranca.count({ where: { status: "ESTORNADA" } })).toBe(0);
    expect(api.chamadas).toBe(chamadas);
    expect(api.cancelamentos).toEqual([]);
  });

  it("para QUALQUER data de encerramento o total devolvido é um número inteiro de mensalidades (nunca uma fração)", async () => {
    const c = await contratar("ANUAL");
    await pagar(c.contratoId, 12);
    await entrarComoPlataforma();
    for (const dia of ["2026-03-04", "2026-03-20", "2026-06-17", "2026-09-04", "2026-11-30", "2027-02-04", "2027-02-05", "2027-03-10"]) {
      const r = await calcularDescontinuacaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEncerramento: dia });
      expect(r.demonstrativo!.totalRestituirCentavos % V_A, dia).toBe(0);
      for (const p of r.demonstrativo!.restituir) expect(p.valorCentavos, `${dia} #${p.numero}`).toBe(V_A);
    }
  });
});
