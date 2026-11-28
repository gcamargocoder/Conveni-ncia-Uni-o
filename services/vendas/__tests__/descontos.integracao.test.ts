// @vitest-environment node
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

/**
 * Descontos do PDV contra um PostgreSQL REAL de teste (npm run test:integracao, exige TEST_DATABASE_URL _test).
 * Cobre: gravação das duas modalidades, exclusividade (API, sincronização, banco, requisições simultâneas),
 * estoque pela quantidade, pagamento misto/fiado com total descontado, estorno, idempotência, revisão e relatórios.
 */

const ambiente = vi.hoisted(() => ({ cookies: new Map<string, string>(), cabecalhos: new Map<string, string>() }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (nome: string) => (ambiente.cookies.has(nome) ? { name: nome, value: ambiente.cookies.get(nome)! } : undefined),
    set: (nome: string, valor: string) => {
      if (valor === "") ambiente.cookies.delete(nome);
      else ambiente.cookies.set(nome, valor);
    },
  }),
  headers: async () => ({ get: (nome: string) => ambiente.cabecalhos.get(nome.toLowerCase()) ?? null }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (destino: string) => {
    throw new Error(`REDIRECT:${destino}`);
  },
}));

import { randomUUID } from "node:crypto";
import { prisma } from "@/services/prisma/client";
import { autenticar } from "@/services/auth/auth.service";
import { criarUsuarioDeTeste as criarUsuario } from "../../auth/__tests__/fixtures-usuarios";
import { gerarHashPin } from "@/lib/auth/pin";
import { COOKIE_SESSAO } from "@/lib/auth/constantes";
import { sincronizarVendaAction, type PayloadVendaFila } from "@/lib/offline-sync/sincronizar-venda-action";
import { aprovarVendaRevisaoAction } from "@/lib/vendas/revisao-actions";
import { registrarVenda, buscarVendaCompleta } from "@/services/vendas.service";
import { listarVendasDetalhadas } from "@/services/relatorios.service";
import { estornar, registrarAutorizacao, resumoDoCaixa } from "@/services/caixa.service";
import { lerFiltroVendas } from "@/lib/relatorios/filtro";

const SENHA = "Cafe-com-Leite-42";
const TERMINAL = "terminal-desc-1";
const ids = { cerveja: "", coca: "", caixa: "", gerente: "", cliente: "", caixaAberto: "" };

async function limparTudo() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "auditoria_caixa", "movimentos_caixa", "caixa_conflitos", "caixas", "vendas_revisao", "recebimentos", "contas_receber", "movimentacoes_estoque", "itens_venda", "vendas", "produtos", "categorias", "funcionarios", "clientes", "sessoes", "tokens_recuperacao", "limites_tentativa", "usuarios", "tentativas_pin" RESTART IDENTITY CASCADE'
  );
}

async function entrarComo(email: string) {
  const r = await autenticar({ email, senha: SENHA, ip: "10.0.0.1" });
  if (!r.ok) throw new Error("login de teste falhou");
  ambiente.cookies.set(COOKIE_SESSAO, r.token);
}

async function estoqueDe(produtoId: string): Promise<number> {
  const linhas = await prisma.$queryRaw<{ q: string }[]>`SELECT quantidade_atual::text AS q FROM estoque_atual WHERE produto_id = ${produtoId}::uuid`;
  return Number(linhas[0]?.q ?? 0);
}

const CERVEJA = (extra: object = {}) => ({ produto_id: ids.cerveja, quantidade: 3, preco_unitario: 5, ...extra });
const COCA = (extra: object = {}) => ({ produto_id: ids.coca, quantidade: 1, preco_unitario: 10, ...extra });

function payload(sobrescrever: Partial<PayloadVendaFila> = {}): PayloadVendaFila {
  return {
    funcionario_id: ids.caixa,
    forma_pagamento: "pix",
    total: 25,
    caixa_id: ids.caixaAberto,
    dispositivo: TERMINAL,
    itens: [CERVEJA(), COCA()],
    ...sobrescrever,
  };
}

const vendaItem = (extra: Partial<PayloadVendaFila> = {}) =>
  payload({ total: 22, desconto_modo: "ITEM", itens: [CERVEJA({ desconto: { tipo: "valor", valor: 1 } }), COCA()], ...extra });
const vendaTotal = (extra: Partial<PayloadVendaFila> = {}) =>
  payload({ total: 22.5, desconto_modo: "SALE", desconto_venda: { tipo: "percentual", valor: 10 }, ...extra });

beforeEach(async () => {
  await limparTudo();
  ambiente.cookies.clear();
  ambiente.cabecalhos.clear();
  ambiente.cabecalhos.set("x-real-ip", "203.0.113.7");

  await criarUsuario({ nome: "Admin", email: "admin@loja.com", senha: SENHA, papel: "admin" });
  await criarUsuario({ nome: "Operador", email: "op@loja.com", senha: SENHA, papel: "operador" });

  const categoria = await prisma.categoria.create({ data: { nome: "Bebidas" } });
  ids.cerveja = (await prisma.produto.create({ data: { nome: "Cerveja Antarctica 350 ml", categoria_id: categoria.id, preco_venda: 5, preco_custo: 2 } })).id;
  ids.coca = (await prisma.produto.create({ data: { nome: "Coca-Cola 2 L", categoria_id: categoria.id, preco_venda: 10, preco_custo: 5 } })).id;

  const pin = await gerarHashPin("1234");
  ids.caixa = (await prisma.funcionario.create({ data: { nome: "Maria Caixa", cargo: "caixa", pin_hash: pin } })).id;
  ids.gerente = (await prisma.funcionario.create({ data: { nome: "Gil Gerente", cargo: "gerente", pin_hash: pin } })).id;
  ids.cliente = (await prisma.cliente.create({ data: { nome: "Cliente Fiado" } })).id;

  ids.caixaAberto = randomUUID();
  await prisma.caixa.create({
    data: { id: ids.caixaAberto, terminal_id: TERMINAL, fundo_inicial_centavos: 10000, aberto_em: new Date(), aberto_por_funcionario_id: ids.caixa, origem_abertura: "online" },
  });
  for (const produto_id of [ids.cerveja, ids.coca]) {
    await prisma.movimentacaoEstoque.create({ data: { produto_id, tipo: "entrada", quantidade: 100, funcionario_id: ids.gerente } });
  }
});

afterAll(async () => {
  await limparTudo();
  await prisma.$disconnect();
});

// ===========================================================================
describe("desconto por produto — gravação e estoque", () => {
  it("grava o snapshot (original, desconto, final), o total R$ 22 e baixa o estoque pela QUANTIDADE (3)", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const r = await sincronizarVendaAction(id, vendaItem());
    expect(r).toMatchObject({ sucesso: true, jaExistia: false });

    const venda = await prisma.venda.findUniqueOrThrow({ where: { id }, include: { itens: true } });
    expect(venda).toMatchObject({ desconto_modo: "ITEM", desconto_tipo: null, desconto_informado: null });
    expect(Number(venda.total)).toBe(22);
    expect(Number(venda.subtotal)).toBe(25);
    expect(Number(venda.desconto)).toBe(3);

    const cerveja = venda.itens.find((i) => i.produto_id === ids.cerveja)!;
    expect(Number(cerveja.preco_original)).toBe(5);
    expect(Number(cerveja.desconto_unitario)).toBe(1);
    expect(Number(cerveja.preco_unitario)).toBe(4);
    expect(cerveja).toMatchObject({ desconto_tipo: "valor" });
    const coca = venda.itens.find((i) => i.produto_id === ids.coca)!;
    expect(Number(coca.preco_unitario)).toBe(10);
    expect(Number(coca.desconto_unitario)).toBe(0);
    expect(coca.desconto_tipo).toBeNull();

    // Estoque: -3 cervejas, -1 coca; uma movimentação por item, nenhuma por causa do desconto.
    expect(await estoqueDe(ids.cerveja)).toBe(97);
    expect(await estoqueDe(ids.coca)).toBe(99);
    expect(await prisma.movimentacaoEstoque.count({ where: { venda_id: id } })).toBe(2);
    expect(await prisma.movimentacaoEstoque.count({ where: { venda_id: id, tipo: { not: "venda" } } })).toBe(0);
  });

  it("desconto percentual por produto", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const r = await sincronizarVendaAction(id, payload({ total: 23.5, itens: [CERVEJA({ desconto: { tipo: "percentual", valor: 10 } }), COCA()] }));
    expect(r.sucesso).toBe(true);
    const item = await prisma.itemVenda.findFirstOrThrow({ where: { venda_id: id, produto_id: ids.cerveja } });
    expect(Number(item.desconto_unitario)).toBe(0.5);
    expect(Number(item.desconto_informado)).toBe(10);
    expect(item.desconto_tipo).toBe("percentual");
  });

  it("o caixa registra o total FINAL (não o subtotal)", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    await sincronizarVendaAction(id, vendaItem());
    const mov = await prisma.movimentoCaixa.findMany({ where: { venda_id: id } });
    expect(mov.reduce((s, m) => s + m.valor_centavos, 0)).toBe(2200);
    const resumo = await resumoDoCaixa(ids.caixaAberto);
    expect(resumo!.por_forma.pix.saldo_centavos).toBe(2200);
  });
});

describe("desconto no total — gravação", () => {
  it("grava modo SALE com o informado, mantém os preços dos itens e baixa o estoque normalmente", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const r = await sincronizarVendaAction(id, vendaTotal());
    expect(r.sucesso).toBe(true);
    const venda = await prisma.venda.findUniqueOrThrow({ where: { id }, include: { itens: true } });
    expect(venda).toMatchObject({ desconto_modo: "SALE", desconto_tipo: "percentual" });
    expect(Number(venda.desconto_informado)).toBe(10);
    expect(Number(venda.subtotal)).toBe(25);
    expect(Number(venda.desconto)).toBe(2.5);
    expect(Number(venda.total)).toBe(22.5);
    for (const i of venda.itens) {
      expect(Number(i.desconto_unitario)).toBe(0);
      expect(i.desconto_tipo).toBeNull();
      expect(Number(i.preco_unitario)).toBe(Number(i.preco_original));
    }
    expect(await estoqueDe(ids.cerveja)).toBe(97);
  });
});

describe("exclusividade — API, sincronização e requisições simultâneas", () => {
  it("sincronização com as duas modalidades: NÃO grava, fica retida como bloqueante, estoque intacto", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const r = await sincronizarVendaAction(id, payload({ total: 20, itens: [CERVEJA({ desconto: { tipo: "valor", valor: 1 } }), COCA()], desconto_venda: { tipo: "valor", valor: 2 } }));
    expect(r.sucesso).toBe(false);
    expect(r.retida).toBe("em_revisao");
    expect(r.motivos?.join(" ")).toMatch(/não podem ser usados na mesma venda/);
    expect(await prisma.venda.count()).toBe(0);
    expect(await estoqueDe(ids.cerveja)).toBe(100);
    expect((await prisma.vendaRevisao.findUniqueOrThrow({ where: { id } })).bloqueante).toBe(true);
  });

  it("o administrador NÃO consegue aprovar uma venda com as duas modalidades (bloqueante)", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    await sincronizarVendaAction(id, payload({ total: 20, itens: [CERVEJA({ desconto: { tipo: "valor", valor: 1 } }), COCA()], desconto_venda: { tipo: "valor", valor: 2 } }));
    await entrarComo("admin@loja.com");
    const a = await aprovarVendaRevisaoAction(id);
    expect(a.sucesso).toBe(false);
    expect(await prisma.venda.count()).toBe(0);
  });

  it("chamada direta a registrarVenda (sem passar pela validação do payload) também recusa as duas modalidades", async () => {
    const id = randomUUID();
    await expect(
      registrarVenda({
        id,
        funcionario_id: ids.caixa,
        forma_pagamento: "pix",
        caixa_id: ids.caixaAberto,
        dispositivo: TERMINAL,
        itens: [{ produto_id: ids.cerveja, nome: "x", quantidade: 3, preco_unitario: 5, desconto: { tipo: "valor", valor: 1 } }],
        desconto_venda: { tipo: "valor", valor: 2 },
      })
    ).rejects.toThrow(/não podem ser usados na mesma venda/);
    expect(await prisma.venda.count()).toBe(0);
    expect(await prisma.itemVenda.count()).toBe(0);
    expect(await estoqueDe(ids.cerveja)).toBe(100);
  });

  it("desconto acima do preço, do subtotal ou total zerado: nada é gravado", async () => {
    await entrarComo("op@loja.com");
    const casos: Partial<PayloadVendaFila>[] = [
      { total: 0, itens: [CERVEJA({ desconto: { tipo: "valor", valor: 6 } }), COCA()] },
      { total: 0, desconto_venda: { tipo: "valor", valor: 26 } },
      { total: 0, desconto_venda: { tipo: "percentual", valor: 100 } },
      { total: 25, itens: [CERVEJA({ desconto: { tipo: "percentual", valor: -5 } }), COCA()] },
    ];
    for (const c of casos) {
      const r = await sincronizarVendaAction(randomUUID(), payload(c));
      expect(r.sucesso).toBe(false);
    }
    expect(await prisma.venda.count()).toBe(0);
    expect(await estoqueDe(ids.cerveja)).toBe(100);
  });

  it("total adulterado (informado ≠ recalculado pelo servidor) fica retido, nunca gravado", async () => {
    await entrarComo("op@loja.com");
    const r = await sincronizarVendaAction(randomUUID(), vendaItem({ total: 1 }));
    expect(r.retida).toBe("em_revisao");
    expect(await prisma.venda.count()).toBe(0);
  });

  it("requisições SIMULTÂNEAS do mesmo id (uma ITEM, outra SALE): uma única venda, uma baixa de estoque, modalidades nunca misturadas", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const envios = [vendaItem(), vendaTotal(), vendaItem(), vendaTotal(), vendaItem(), vendaTotal()].map((p) => sincronizarVendaAction(id, p));
    const resultados = await Promise.all(envios);
    expect(resultados.filter((r) => r.sucesso).length).toBeGreaterThanOrEqual(1);

    expect(await prisma.venda.count({ where: { id } })).toBe(1);
    const venda = await prisma.venda.findUniqueOrThrow({ where: { id }, include: { itens: true } });
    const descontoEmItens = venda.itens.filter((i) => Number(i.desconto_unitario) > 0).length;
    if (venda.desconto_modo === "ITEM") {
      expect(descontoEmItens).toBe(1);
      expect(venda.desconto_tipo).toBeNull();
      expect(Number(venda.total)).toBe(22);
    } else {
      expect(venda.desconto_modo).toBe("SALE");
      expect(descontoEmItens).toBe(0);
      expect(Number(venda.total)).toBe(22.5);
    }
    expect(await prisma.movimentacaoEstoque.count({ where: { venda_id: id, tipo: "venda" } })).toBe(2);
    expect(await estoqueDe(ids.cerveja)).toBe(97);
    expect(await prisma.movimentoCaixa.count({ where: { venda_id: id } })).toBe(1);
  });

  it("vendas diferentes simultâneas, cada uma com a sua modalidade, ficam íntegras", async () => {
    await entrarComo("op@loja.com");
    const pares = Array.from({ length: 6 }, (_, n) => ({ id: randomUUID(), p: n % 2 === 0 ? vendaItem() : vendaTotal() }));
    await Promise.all(pares.map(({ id, p }) => sincronizarVendaAction(id, p)));
    for (const [n, { id }] of pares.entries()) {
      const v = await prisma.venda.findUniqueOrThrow({ where: { id }, include: { itens: true } });
      expect(v.desconto_modo).toBe(n % 2 === 0 ? "ITEM" : "SALE");
      expect(v.itens.some((i) => Number(i.desconto_unitario) > 0)).toBe(n % 2 === 0);
    }
    expect(await estoqueDe(ids.cerveja)).toBe(100 - 3 * 6);
  });
});

describe("exclusividade — travas do próprio banco", () => {
  async function vendaNoBanco(modo: "NONE" | "ITEM" | "SALE") {
    const id = randomUUID();
    const base = { id, funcionario_id: ids.caixa, forma_pagamento: "pix", total: 12 };
    if (modo === "NONE") await prisma.venda.create({ data: base });
    if (modo === "ITEM") await prisma.venda.create({ data: { ...base, total: 12, subtotal: 15, desconto: 3, desconto_modo: "ITEM" } });
    if (modo === "SALE") await prisma.venda.create({ data: { ...base, total: 12, subtotal: 15, desconto: 3, desconto_modo: "SALE", desconto_tipo: "valor", desconto_informado: 3 } });
    return id;
  }
  const itemComDesconto = (venda_id: string) => ({ venda_id, produto_id: ids.cerveja, quantidade: 3, preco_unitario: 4, preco_original: 5, desconto_unitario: 1, desconto_tipo: "valor", desconto_informado: 1 });

  it("item com desconto numa venda SALE ou NONE é recusado pelo banco; em ITEM é aceito", async () => {
    await expect(prisma.itemVenda.create({ data: itemComDesconto(await vendaNoBanco("SALE")) })).rejects.toThrow(/desconto_modo = ITEM/);
    await expect(prisma.itemVenda.create({ data: itemComDesconto(await vendaNoBanco("NONE")) })).rejects.toThrow(/desconto_modo = ITEM/);
    await expect(prisma.itemVenda.create({ data: itemComDesconto(await vendaNoBanco("ITEM")) })).resolves.toBeTruthy();
  });

  it("a modalidade e os valores de desconto de uma venda gravada não podem ser alterados", async () => {
    const id = await vendaNoBanco("ITEM");
    await expect(prisma.venda.update({ where: { id }, data: { desconto_modo: "SALE" } })).rejects.toThrow(/não podem ser alterados/);
    await expect(prisma.venda.update({ where: { id }, data: { desconto: 1 } })).rejects.toThrow(/não podem ser alterados/);
    // campos de outro assunto continuam editáveis (cancelamento)
    await expect(prisma.venda.update({ where: { id }, data: { cancelada: true } })).resolves.toBeTruthy();
  });

  it("CHECKs: modo inválido, desconto sem modo, tipo informado fora do SALE e total ≠ subtotal − desconto", async () => {
    const f = ids.caixa;
    const mk = (data: object) => prisma.venda.create({ data: { id: randomUUID(), funcionario_id: f, forma_pagamento: "pix", total: 12, ...data } });
    await expect(mk({ desconto_modo: "XYZ" })).rejects.toThrow();
    await expect(mk({ desconto: 3 })).rejects.toThrow(); // modo NONE com desconto
    await expect(mk({ desconto_modo: "ITEM", desconto: 3, subtotal: 15, desconto_tipo: "valor", desconto_informado: 3 })).rejects.toThrow(); // tipo só vale no SALE
    await expect(mk({ desconto_modo: "ITEM", desconto: 3, subtotal: 16 })).rejects.toThrow(); // 16 − 3 ≠ 12
    await expect(mk({ desconto_modo: "ITEM", desconto: 3, subtotal: 15 })).resolves.toBeTruthy();
  });
});

describe("pagamento misto, fiado e estorno com o total descontado", () => {
  it("venda parcialmente fiada: a conta a receber é só o restante do total JÁ descontado", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const r = await sincronizarVendaAction(
      id,
      vendaItem({
        forma_pagamento: "misto",
        cliente_id: ids.cliente,
        pagamentos: [
          { forma: "dinheiro", valor_centavos: 1000 },
          { forma: "fiado", valor_centavos: 1200 },
        ],
      })
    );
    expect(r.sucesso).toBe(true);
    const conta = await prisma.contaReceber.findFirstOrThrow({ where: { venda_id: id } });
    expect(Number(conta.valor_original)).toBe(12);
    expect(Number(conta.saldo_atual)).toBe(12);
    const movs = await prisma.movimentoCaixa.findMany({ where: { venda_id: id } });
    expect(movs.reduce((s, m) => s + m.valor_centavos, 0)).toBe(2200);
  });

  it("pagamentos que fecham com o SUBTOTAL (e não com o total descontado) são recusados", async () => {
    await entrarComo("op@loja.com");
    const r = await sincronizarVendaAction(randomUUID(), vendaItem({ pagamentos: [{ forma: "pix", valor_centavos: 2500 }] }));
    expect(r.sucesso).toBe(false);
    expect(await prisma.venda.count()).toBe(0);
  });

  it("estorno/cancelamento segue a regra existente: devolve o valor FINAL pago e marca a venda cancelada (estoque não é alterado)", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    await sincronizarVendaAction(id, vendaTotal());
    const estoqueAntes = await estoqueDe(ids.cerveja);
    const operacao = randomUUID();
    // O cancelamento exige a autorização prévia (PIN de gerente), como em qualquer estorno: a regra existente não muda.
    await registrarAutorizacao({ kind: "estorno", operacao_id: operacao, caixa_id: ids.caixaAberto, venda_id: id, movimento_id: null }, ids.gerente, null);
    const r = await estornar(
      { id: operacao, caixa_id: ids.caixaAberto, venda_id: id, justificativa: "cliente desistiu", ocorrido_em: new Date().toISOString() },
      { funcionario_id: ids.gerente, usuario_id: null, dispositivo: TERMINAL, origem: "online" }
    );
    expect(r).toMatchObject({ status: "ok" });
    expect((await prisma.venda.findUniqueOrThrow({ where: { id } })).cancelada).toBe(true);
    const originais = await prisma.movimentoCaixa.findMany({ where: { venda_id: id, tipo: "venda" } });
    const estornos = await prisma.movimentoCaixa.findMany({ where: { estorno_de_id: { in: originais.map((m) => m.id) } } });
    expect(estornos.reduce((s, m) => s + m.valor_centavos, 0)).toBe(2250);
    expect(await estoqueDe(ids.cerveja)).toBe(estoqueAntes); // a regra atual não devolve estoque no estorno; o desconto não muda isso
  });
});

describe("idempotência e reenvio", () => {
  it("reenviar a mesma venda com desconto não duplica venda, itens, caixa nem baixa de estoque", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    const a = await sincronizarVendaAction(id, vendaItem());
    const b = await sincronizarVendaAction(id, vendaItem());
    expect(a).toMatchObject({ sucesso: true, jaExistia: false });
    expect(b).toMatchObject({ sucesso: true, jaExistia: true });
    expect(await prisma.venda.count()).toBe(1);
    expect(await prisma.itemVenda.count()).toBe(2);
    expect(await prisma.movimentoCaixa.count({ where: { venda_id: id } })).toBe(1);
    expect(await estoqueDe(ids.cerveja)).toBe(97);
  });
});

describe("revisão pelo administrador preserva o desconto", () => {
  it("preço cadastrado mudou enquanto offline: retida; ao aprovar, grava o desconto e o preço original informado", async () => {
    await entrarComo("op@loja.com");
    const id = randomUUID();
    // o aparelho vendeu a cerveja a R$ 6,00 com R$ 1,00 de desconto; o cadastro diz R$ 5,00 → divergência de preço
    const r = await sincronizarVendaAction(id, payload({ total: 25, desconto_modo: "ITEM", itens: [CERVEJA({ preco_unitario: 6, desconto: { tipo: "valor", valor: 1 } }), COCA()] }));
    expect(r.retida).toBe("em_revisao");
    expect((await prisma.vendaRevisao.findUniqueOrThrow({ where: { id } })).bloqueante).toBe(false);

    await entrarComo("admin@loja.com");
    expect((await aprovarVendaRevisaoAction(id)).sucesso).toBe(true);
    const item = await prisma.itemVenda.findFirstOrThrow({ where: { venda_id: id, produto_id: ids.cerveja } });
    expect(Number(item.preco_original)).toBe(6);
    expect(Number(item.desconto_unitario)).toBe(1);
    expect(Number(item.preco_unitario)).toBe(5);
    const venda = await prisma.venda.findUniqueOrThrow({ where: { id } });
    expect(venda.desconto_modo).toBe("ITEM");
    expect(Number(venda.total)).toBe(25);
  });
});

describe("recibo, relatórios e vendas antigas", () => {
  it("buscarVendaCompleta e listarVendasDetalhadas expõem subtotal, desconto e modalidade sem duplicar o desconto", async () => {
    await entrarComo("op@loja.com");
    const idItem = randomUUID();
    const idTotal = randomUUID();
    await sincronizarVendaAction(idItem, vendaItem());
    await sincronizarVendaAction(idTotal, vendaTotal());

    const reciboItem = (await buscarVendaCompleta(idItem))!;
    expect(reciboItem).toMatchObject({ total: 22, subtotal: 25, desconto: 3, desconto_modo: "ITEM" });
    const linha = reciboItem.itens.find((i) => i.produto_nome.startsWith("Cerveja"))!;
    expect(linha).toMatchObject({ preco_unitario: 4, preco_original: 5, desconto_unitario: 1 });

    const reciboTotal = (await buscarVendaCompleta(idTotal))!;
    expect(reciboTotal).toMatchObject({ total: 22.5, subtotal: 25, desconto: 2.5, desconto_modo: "SALE", desconto_tipo: "percentual", desconto_informado: 10 });
    expect(reciboTotal.itens.every((i) => (i.desconto_unitario ?? 0) === 0)).toBe(true);

    const { vendas } = await listarVendasDetalhadas({ ...lerFiltroVendas({ periodo: "7dias" }).filtro, situacao: "todas" });
    const porId = new Map(vendas.map((v) => [v.id, v]));
    expect(porId.get(idItem)).toMatchObject({ total_centavos: 2200, subtotal_centavos: 2500, desconto_centavos: 300, desconto_modo: "ITEM" });
    expect(porId.get(idTotal)).toMatchObject({ total_centavos: 2250, subtotal_centavos: 2500, desconto_centavos: 250, desconto_modo: "SALE" });
    // faturamento = soma dos totais finais (descontos já abatidos, uma única vez)
    expect(vendas.reduce((s, v) => s + v.total_centavos, 0)).toBe(2200 + 2250);
  });

  it("venda antiga (gravada sem nenhum campo de desconto) continua exibida corretamente", async () => {
    const id = randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO vendas (id, funcionario_id, forma_pagamento, total) VALUES ('${id}', '${ids.caixa}', 'dinheiro', 15)`
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO itens_venda (venda_id, produto_id, quantidade, preco_unitario) VALUES ('${id}', '${ids.cerveja}', 3, 5)`
    );
    const recibo = (await buscarVendaCompleta(id))!;
    expect(recibo).toMatchObject({ total: 15, desconto_modo: "NONE", desconto: null, subtotal: null });
    expect(recibo.itens[0]).toMatchObject({ preco_unitario: 5, preco_original: null, desconto_unitario: 0 });
    const { vendas } = await listarVendasDetalhadas({ ...lerFiltroVendas({ periodo: "7dias" }).filtro, situacao: "todas" });
    expect(vendas.find((v) => v.id === id)).toMatchObject({ total_centavos: 1500, subtotal_centavos: 1500, desconto_centavos: 0, desconto_modo: "NONE" });
  });
});
