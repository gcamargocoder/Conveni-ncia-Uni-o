// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/**
 * CONTRATO ELETRÔNICO contra um PostgreSQL REAL de teste (npm run test:integracao, banco *_test): apresentação, aceite no
 * servidor, prova imutável com hash conferido pelo banco, uso do aceite no Checkout/renovação/contratação direta, isolamento
 * entre clientes, downloads (cliente e SYSGC), acesso durante a suspensão e demonstrativos de multa/descontinuação.
 * NENHUMA chamada de rede: o Asaas é um simulador em memória e `fetch` é bloqueado (qualquer chamada derruba o teste).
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
import { prisma } from "@/services/prisma/client";
import { autenticar } from "@/services/auth/auth.service";
import { criarUsuarioDeTeste } from "@/services/auth/__tests__/fixtures-usuarios";
import { autenticarPlataforma } from "@/services/plataforma/auth.service";
import { gerarHashSenha } from "@/lib/auth/senha";
import { COOKIE_SESSAO } from "@/lib/auth/constantes";
import { COOKIE_PLATAFORMA } from "@/lib/plataforma/constantes";
import { AsaasErro, corpoDoCheckout, type AsaasApi, type AssinaturaAsaasDetalhe, type EntradaAssinatura, type EntradaCheckout, type PagamentoAsaasApi, type ClienteAsaasDetalhe } from "../asaas.client";
import { cancelarCheckoutDoCliente, iniciarCheckout } from "../checkout.service";
import { contratarPlano, renovarContrato, LicencaErro } from "../contratacao.service";
import { receberWebhook } from "../webhook.service";
import { aplicarOverrideManual, definirPlano } from "../admin.service";
import { persistirAvaliacao } from "../nucleo";
import { obterPainel } from "../painel.service";
import { COBRANCA_TESTE } from "./dados-cobranca-teste";
import { aceiteIntegro, listarAceitesDaOrganizacao, listarAceitesPlataforma, montarPreviaContratacao, montarPreviaRenovacao, obterAceiteDaOrganizacao, pdfDoAceite, registrarAceite } from "../aceite.service";
import { validarAceiteParaUso, JANELA_ACEITE_MS } from "../aceite-uso";
import { aceitarContratoAction, aceitarRenovacaoAction, baixarContratoAceitoAction, baixarPreviaContratoAction, listarContratosAceitosAction, prepararContratoAction, prepararRenovacaoAction } from "@/lib/licenca/contrato-actions";
import { contratarPlanoAction, obterPainelAssinaturaAction, renovarContratoAction } from "@/lib/licenca/actions";
import { abrirContratoAceitoPlataformaAction, baixarContratoAceitoPlataformaAction, calcularDescontinuacaoPlataformaAction, calcularMultaRescisaoPlataformaAction, listarContratosAceitosPlataformaAction } from "@/lib/plataforma/contratos-actions";
import { criarClienteAction } from "@/lib/clientes/actions";
import { VERSAO_VIGENTE } from "@/lib/contrato";
import { sha256Hex } from "@/lib/contrato/hash";
import { hojeLocal } from "@/lib/utils/fuso";

const SENHA = "Cafe-com-Leite-42";
const SENHA_PLAT = "Plataforma-Segura-2026";
const TOKEN = "t".repeat(40);
const APP = "https://app.teste.local";
const DOC = "52998224725"; // CPF válido de teste
const V_ANUAL = 9900;
const V_MENSAL = 14900;
const MIN = 60 * 1000;

// --------------------------------------------------------------------------- relógio
const noon = (dia: string) => new Date(`${dia}T15:00:00Z`); // 12:00 em São Paulo
const hoje = (dia: string) => vi.setSystemTime(noon(dia));

// --------------------------------------------------------------------------- Asaas simulado (só em memória)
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
  /** No instante da chamada ao Asaas, quantos aceites já estavam ligados a um checkout? (prova "aceite ANTES do Asaas") */
  aceitesLigadosNaChamada: number[] = [];
  clientes = 0;
  assinaturas = new Map<string, EntradaAssinatura>();
  pagamentos: PagamentoAsaasApi[] = [];
  detalhes = new Map<string, AssinaturaAsaasDetalhe>();
  chamadas = 0;
  async criarCheckout(entrada: EntradaCheckout) {
    this.chamadas++;
    this.aceitesLigadosNaChamada.push(await prisma.contratoAceite.count({ where: { checkout_id: { not: null } } }));
    const id = `chk_${this.checkouts.length + 1}`;
    this.checkouts.push({ id, entrada });
    return { id, link: `https://sandbox.asaas.com/checkoutSession/show/${id}`, status: "ACTIVE" };
  }
  async cancelarCheckout(id: string) {
    this.chamadas++;
    if (!this.checkouts.find((c) => c.id === id)) throw new AsaasErro("não encontrado", 404, false);
    return { status: "CANCELED" };
  }
  async atualizarAssinatura(): Promise<never> {
    throw new AsaasErro("atualização de assinatura não simulada neste teste", 404, false);
  }
  async obterAssinatura(id: string) {
    this.chamadas++;
    const d = this.detalhes.get(id);
    if (!d) throw new AsaasErro("assinatura não encontrada", 404, false);
    return d;
  }
  async criarCliente() {
    this.chamadas++;
    return { id: `cus_${++this.clientes}` };
  }
  async criarAssinatura(entrada: EntradaAssinatura) {
    this.chamadas++;
    const id = `sub_${this.assinaturas.size + 1}`;
    this.assinaturas.set(id, entrada);
    return { id, status: "ACTIVE" };
  }
  async listarCobrancasDaAssinatura(id: string) {
    this.chamadas++;
    return this.pagamentos.filter((p) => p.subscription === id);
  }
  async obterCobranca(id: string) {
    this.chamadas++;
    return this.pagamentos.find((p) => p.id === id)!;
  }
  async cancelarAssinatura() {
    this.chamadas++;
  }
}

// --------------------------------------------------------------------------- fixtures
const ids = { org: "", admin: "", operador: "", dono: "" };
let api: FakeAsaas;
let fetchBloqueado: { mock: unknown; mockRestore: () => void };
const dados = { nome: "Conveniência União Ltda", documento: DOC, email: "loja@exemplo.com", ...COBRANCA_TESTE };

async function limpar() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "contrato_aceites", "auditoria_plataforma", "sessoes_plataforma", "administradores_plataforma", "licenca_notificacoes", "licenca_historico", "eventos_asaas", "cobrancas", "licenca_checkouts", "contratos", "assinaturas", "licenca_cortesias", "organizacoes", "planos", "sessoes", "tokens_recuperacao", "limites_tentativa", "usuarios", "clientes", "tentativas_pin" RESTART IDENTITY CASCADE'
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
async function entrarComoPlataforma() {
  const r = await autenticarPlataforma({ email: "dono@sysgc.com", senha: SENHA_PLAT, ip: "10.0.0.2" });
  if (!r.ok) throw new Error("login da plataforma falhou");
  ambiente.cookies.set(COOKIE_PLATAFORMA, r.token);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  hoje("2026-03-04");
  fetchBloqueado = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("REDE BLOQUEADA NOS TESTES"));
  process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
  process.env.APP_URL = APP;
  process.env.LICENCIAMENTO_ATIVO = "false";
  process.env.PLATAFORMA_ADMIN_EMAILS = "dono@sysgc.com";
  delete process.env.ASAAS_API_KEY;
  api = new FakeAsaas();
  ambiente.cookies.clear();
  ambiente.cabecalhos.clear();
  ambiente.cabecalhos.set("user-agent", "TesteUA/1.0");
  ambiente.cabecalhos.set("x-real-ip", "203.0.113.7");
  await limpar();
  ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
  const admin = await criarUsuarioDeTeste({ nome: "Admin Loja", email: "admin@loja.com", senha: SENHA, papel: "admin" });
  const op = await criarUsuarioDeTeste({ nome: "Operador", email: "op@loja.com", senha: SENHA, papel: "operador" });
  ids.admin = admin.id;
  ids.operador = op.id;
  ids.dono = (await prisma.administradorPlataforma.create({ data: { nome: "Dono SYSGC", email: "dono@sysgc.com", senha_hash: await gerarHashSenha(SENHA_PLAT), senha_alterada_em: new Date() } })).id;
});

afterEach(() => {
  // NADA neste arquivo pode ter falado com a rede (Asaas, Resend ou qualquer outra)
  expect((fetchBloqueado as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
  fetchBloqueado.mockRestore();
  vi.useRealTimers();
});

afterAll(async () => {
  await limpar();
  await prisma.$disconnect();
});

// --------------------------------------------------------------------------- auxiliares de cenário
const usuario = async (id: string) => prisma.usuario.findUniqueOrThrow({ where: { id }, select: { id: true, nome: true, email: true } });

/** Aceite pelo SERVIÇO (como a ação faz): devolve o id. */
async function aceitar(plano: "ANUAL" | "MENSAL", o: { organizacaoId?: string; usuarioId?: string; nome?: string; documento?: string; agora?: Date } = {}) {
  const d = { planoCodigo: plano, nome: o.nome ?? dados.nome, documento: o.documento ?? dados.documento, email: dados.email, ...COBRANCA_TESTE, agora: o.agora };
  const previa = await montarPreviaContratacao(d);
  const r = await registrarAceite({ organizacaoId: o.organizacaoId ?? ids.org, finalidade: "CONTRATACAO", ...d, usuario: await usuario(o.usuarioId ?? ids.admin), ip: "198.51.100.5", userAgent: "UA-servico", versaoExibida: previa.versao, hashExibido: previa.sha256, checkboxMarcado: true });
  return r.aceiteId;
}

const iniciar = (plano: "ANUAL" | "MENSAL", aceiteId: string, extra: Record<string, unknown> = {}) =>
  iniciarCheckout({ organizacaoId: ids.org, planoCodigo: plano, aceiteId, usuarioId: ids.admin, ip: "10.0.0.1", api, appUrl: APP, ...extra });

const evSub = (subId: string, valorCentavos: number, ref: string) => JSON.stringify({ id: `evt_${subId}`, event: "SUBSCRIPTION_CREATED", dateCreated: "2026-03-04 10:00:00", subscription: { id: subId, customer: "cus_ck", value: valorCentavos / 100, cycle: "MONTHLY", externalReference: ref } });

/** Aceite → Checkout → Asaas "cria a assinatura" → webhook: nasce o contrato LIGADO ao aceite. */
async function contratoViaCheckout(plano: "ANUAL" | "MENSAL") {
  const aceiteId = await aceitar(plano);
  const r = await iniciar(plano, aceiteId);
  const intencao = await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: r.checkoutId } });
  const sub = `sub_ck${Math.random().toString(36).slice(2, 8)}`;
  api.detalhes.set(sub, { id: sub, customer: "cus_ck", value: intencao.valor_centavos / 100, cycle: "MONTHLY", checkoutSession: intencao.asaas_checkout_id });
  await receberWebhook(TOKEN, evSub(sub, intencao.valor_centavos, intencao.id), { api });
  const contrato = await prisma.contrato.findFirstOrThrow({ where: { asaas_subscription_id: sub } });
  return { aceiteId, checkoutId: r.checkoutId, contrato, assinaturaId: contrato.assinatura_id, sub };
}

/** Texto das linhas do PDF (decodifica os literais Tj, incluindo os escapes octais da WinAnsi). `tudo` inclui cabeçalho e rodapé. */
function textoDoPdf(bytes: Uint8Array, tudo = false): string {
  const pdf = Buffer.from(bytes).toString("latin1");
  const especiais: Record<number, string> = { 0x85: "…", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—" };
  const linhas: string[] = [];
  for (const m of pdf.matchAll(/Tm \((.*)\) Tj ET/g)) {
    let s = "";
    const c = m[1];
    for (let i = 0; i < c.length; i++) {
      if (c[i] !== "\\") {
        s += c[i];
        continue;
      }
      const n = c[++i];
      if (/[0-7]/.test(n)) {
        let o = n;
        while (o.length < 3 && /[0-7]/.test(c[i + 1] ?? "")) o += c[++i];
        const cod = parseInt(o, 8);
        s += especiais[cod] ?? String.fromCharCode(cod);
      } else s += n;
    }
    const pos = /1 0 0 1 ([\d.]+) ([\d.]+) Tm/.exec(pdf.slice(Math.max(0, m.index! - 40), m.index! + 2));
    const yy = pos ? Number(pos[2]) : 400;
    if (tudo || (yy > 66 && yy < 800)) linhas.push(s);
  }
  return linhas.join("\n");
}
const normaliza = (s: string) => s.replace(/\s+/g, " ").trim();
const deBase64 = (b64: string) => Uint8Array.from(Buffer.from(b64, "base64"));

// =========================================================================== 1. apresentação do contrato
describe("apresentação: ler o contrato integral e baixar a prévia (nada é gravado)", () => {
  it("devolve o contrato COMPLETO (15 cláusulas) montado no servidor, com plano, valor e data do servidor, e o hash do texto", async () => {
    await entrarComo("admin@loja.com");
    const r = await prepararContratoAction({ planoCodigo: "MENSAL", ...dados });
    expect(r.sucesso).toBe(true);
    const c = r.contrato!;
    expect(c.versao).toBe(VERSAO_VIGENTE);
    expect(c.sha256).toBe(sha256Hex(c.texto));
    for (let n = 1; n <= 15; n++) expect(c.texto).toContain(`CLÁUSULA ${n} — `);
    expect(c.texto).toContain("Plano: Plano B — Anual com Recorrência Contínua");
    expect(c.texto).toContain("Valor da mensalidade: R$ 149,00");
    expect(c.texto).toContain(`Data da contratação (horário de Brasília): 04/03/2026`);
    expect(c.plano).toMatchObject({ codigo: "MENSAL", valorMensalCentavos: V_MENSAL });
    expect(c.checkboxTexto).toContain("versão 1.0.0");
    // o valor veio do BANCO: mudar o preço muda o contrato exibido
    await prisma.plano.update({ where: { codigo: "MENSAL" }, data: { valor_centavos: 15500 } });
    const novo = (await prepararContratoAction({ planoCodigo: "MENSAL", ...dados })).contrato!;
    expect(novo.texto).toContain("Valor da mensalidade: R$ 155,00");
    expect(novo.sha256).not.toBe(c.sha256);
  });

  it("ler e baixar a prévia NÃO é aceitar: nenhuma linha em contrato_aceites, nenhum checkout, nenhuma chamada ao Asaas", async () => {
    await entrarComo("admin@loja.com");
    await prepararContratoAction({ planoCodigo: "ANUAL", ...dados });
    const pdf = await baixarPreviaContratoAction({ planoCodigo: "ANUAL", ...dados });
    expect(pdf.sucesso).toBe(true);
    expect(await prisma.contratoAceite.count()).toBe(0);
    expect(await prisma.licencaCheckout.count()).toBe(0);
    expect(api.chamadas).toBe(0);
  });

  it("a prévia em PDF é o mesmo texto, identificada como PRÉVIA (ainda não aceito)", async () => {
    await entrarComo("admin@loja.com");
    const previa = (await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).contrato!;
    const r = await baixarPreviaContratoAction({ planoCodigo: "ANUAL", ...dados });
    expect(r.arquivo!.tipo).toBe("application/pdf");
    expect(r.arquivo!.nome).toMatch(/^contrato-sysgc-v1\.0\.0-plano-anual-previa-[a-f0-9]{8}\.pdf$/);
    const texto = textoDoPdf(deBase64(r.arquivo!.base64), true);
    expect(texto).toContain("PREVIA, ainda nao aceito");
    expect(normaliza(texto)).toContain(normaliza(previa.texto.split("\n").slice(0, 3).join(" ")));
    expect(texto).toContain("Fim do contrato — versão 1.0.0.");
  });

  it("recusa plano inexistente, plano sem preço, documento/nome/e-mail inválidos; e só o administrador da loja vê o contrato", async () => {
    await entrarComo("admin@loja.com");
    expect((await prepararContratoAction({ planoCodigo: "OURO", ...dados })).sucesso).toBe(false);
    expect((await prepararContratoAction({ planoCodigo: "ANUAL", ...dados, documento: "123" })).erro).toMatch(/CPF ou CNPJ inválido/);
    expect((await prepararContratoAction({ planoCodigo: "ANUAL", ...dados, nome: "A" })).sucesso).toBe(false);
    expect((await prepararContratoAction({ planoCodigo: "ANUAL", ...dados, email: "sem-arroba" })).sucesso).toBe(false);
    await prisma.plano.update({ where: { codigo: "ANUAL" }, data: { valor_centavos: null } });
    expect((await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).erro).toMatch(/valor deste plano ainda não foi definido/);
    await prisma.plano.update({ where: { codigo: "ANUAL" }, data: { valor_centavos: V_ANUAL } });
    ambiente.cookies.clear();
    expect((await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).sucesso).toBe(false); // sem sessão
    await entrarComo("op@loja.com");
    expect((await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).sucesso).toBe(false); // operador
    expect((await baixarPreviaContratoAction({ planoCodigo: "ANUAL", ...dados })).sucesso).toBe(false);
  });
});

// =========================================================================== 2. aceite
describe("aceite: registrado no servidor, com prova completa", () => {
  const aceitarPelaTela = async (plano: "ANUAL" | "MENSAL" = "ANUAL", extra: Record<string, unknown> = {}) => {
    const c = (await prepararContratoAction({ planoCodigo: plano, ...dados })).contrato!;
    return aceitarContratoAction({ planoCodigo: plano, ...dados, versao: c.versao, hash: c.sha256, aceite: true, ...extra } as Parameters<typeof aceitarContratoAction>[0]);
  };

  it("sem a caixa marcada não existe aceite: false, ausente, string 'true', número 1 — nada é gravado", async () => {
    await entrarComo("admin@loja.com");
    const c = (await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).contrato!;
    for (const valor of [false, undefined, "true", 1, "on", null, {}]) {
      const r = await aceitarContratoAction({ planoCodigo: "ANUAL", ...dados, versao: c.versao, hash: c.sha256, aceite: valor as unknown as boolean });
      expect(r.sucesso, JSON.stringify(valor)).toBe(false);
    }
    expect(await prisma.contratoAceite.count()).toBe(0);
    // e o serviço também recusa
    await expect(registrarAceite({ organizacaoId: ids.org, finalidade: "CONTRATACAO", planoCodigo: "ANUAL", ...dados, usuario: await usuario(ids.admin), ip: null, userAgent: null, versaoExibida: c.versao, hashExibido: c.sha256, checkboxMarcado: "sim" as unknown as boolean })).rejects.toMatchObject({ codigo: "ACEITE_OBRIGATORIO" });
    expect(await prisma.contratoAceite.count()).toBe(0);
  });

  it("aceite válido grava TODA a prova: identificadores, plano, valor, condições, versão, texto exato, hash, datas, caixa, IP e navegador", async () => {
    await entrarComo("admin@loja.com");
    const r = await aceitarPelaTela("MENSAL");
    expect(r).toMatchObject({ sucesso: true, reaproveitado: false });
    const previa = (await prepararContratoAction({ planoCodigo: "MENSAL", ...dados })).contrato!;
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: r.aceiteId! } });
    expect(a).toMatchObject({
      organizacao_id: ids.org,
      finalidade: "CONTRATACAO",
      usuario_id: ids.admin,
      usuario_nome: "Admin Loja",
      usuario_email: "admin@loja.com",
      contratante_nome: dados.nome,
      contratante_documento: DOC,
      contratante_email: dados.email,
      plano_codigo: "MENSAL",
      valor_mensal_centavos: V_MENSAL,
      versao_contrato: "1.0.0",
      conteudo: previa.texto, // texto integral EXATO
      conteudo_sha256: previa.sha256,
      checkbox_marcado: true,
      ip: "203.0.113.7",
      user_agent: "TesteUA/1.0",
      checkout_id: null,
      assinatura_id: null,
      contrato_id: null,
    });
    expect(a.checkbox_texto).toBe(previa.checkboxTexto);
    expect(a.aceite_em.toISOString()).toBe(noon("2026-03-04").toISOString());
    expect(a.data_referencia.toISOString().slice(0, 10)).toBe("2026-03-04"); // dia civil em America/Sao_Paulo
    expect(a.condicoes).toMatchObject({ planoCodigo: "MENSAL", mesesCompromisso: 12, parcelas: null, ancora: "2026-03-04", toleranciaDias: 7, multaRescisaoPercentual: 20, precoFixo: false, avisoDescontinuacaoDias: 60 });
    // o PRÓPRIO BANCO conferiu o hash do texto gravado
    const [{ ok }] = await prisma.$queryRawUnsafe<{ ok: boolean }[]>(`SELECT conteudo_sha256 = encode(sha256(convert_to(conteudo, 'UTF8')), 'hex') AS ok FROM contrato_aceites WHERE id = '${a.id}'`);
    expect(ok).toBe(true);
    expect(aceiteIntegro(a)).toBe(true);
    // rastro de auditoria e nada além do aceite
    const h = await prisma.licencaHistorico.findMany({ where: { acao: "CONTRATO_ACEITO" } });
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ organizacao_id: ids.org, usuario_id: ids.admin, origem: "CLIENTE" });
    expect(h[0].motivo).toContain("Ainda NÃO é pagamento");
    expect(await prisma.licencaCheckout.count()).toBe(0);
    expect(await prisma.contrato.count()).toBe(0);
    expect(await prisma.assinatura.count()).toBe(0);
    expect(await prisma.cobranca.count()).toBe(0);
    expect(api.chamadas).toBe(0);
  });

  it("Plano A: preço fixo registrado nas condições do aceite", async () => {
    await entrarComo("admin@loja.com");
    const r = await aceitarPelaTela("ANUAL");
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: r.aceiteId! } });
    expect(a.condicoes).toMatchObject({ planoCodigo: "ANUAL", parcelas: 12, precoFixo: true });
    expect(a.conteudo).toContain("O preço mensal é fixo durante os 12 (doze) meses contratados");
  });

  it("falsificar o aceite pelo navegador não funciona: hash errado, versão errada, plano trocado, texto/valor/organização enviados à parte são ignorados", async () => {
    await entrarComo("admin@loja.com");
    const a = (await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).contrato!;
    const b = (await prepararContratoAction({ planoCodigo: "MENSAL", ...dados })).contrato!;
    const base = { ...dados, versao: a.versao, aceite: true as const };
    expect((await aceitarContratoAction({ ...base, planoCodigo: "ANUAL", hash: "0".repeat(64) })).sucesso).toBe(false);
    expect((await aceitarContratoAction({ ...base, planoCodigo: "ANUAL", hash: "" })).sucesso).toBe(false);
    expect((await aceitarContratoAction({ ...base, planoCodigo: "MENSAL", hash: a.sha256 })).sucesso).toBe(false); // hash do plano A para o plano B
    expect((await aceitarContratoAction({ ...base, planoCodigo: "ANUAL", hash: b.sha256 })).sucesso).toBe(false);
    expect((await aceitarContratoAction({ ...base, planoCodigo: "ANUAL", hash: a.sha256, versao: "0.0.1" })).erro).toMatch(/atualizado/);
    expect((await aceitarContratoAction({ ...base, planoCodigo: "ANUAL", hash: a.sha256, nome: "Outro Nome Ltda" })).erro).toMatch(/não confere/); // dados diferentes dos exibidos
    expect(await prisma.contratoAceite.count()).toBe(0);

    // campos extras que um navegador adulterado poderia mandar: nenhum chega ao registro
    const r = await aceitarContratoAction({ ...base, planoCodigo: "ANUAL", hash: a.sha256, valorCentavos: 1, valor_mensal_centavos: 1, organizacaoId: randomUUID(), conteudo: "texto falso", conteudo_sha256: "x", usuario_id: ids.operador, plano_codigo: "MENSAL", checkbox_marcado: false } as unknown as Parameters<typeof aceitarContratoAction>[0]);
    expect(r.sucesso).toBe(true);
    const gravado = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: r.aceiteId! } });
    expect(gravado).toMatchObject({ organizacao_id: ids.org, usuario_id: ids.admin, plano_codigo: "ANUAL", valor_mensal_centavos: V_ANUAL, conteudo: a.texto, conteudo_sha256: a.sha256, checkbox_marcado: true });
  });

  it("nome com quebras de linha e caracteres de controle não forja cláusulas dentro do texto aceito", async () => {
    await entrarComo("admin@loja.com");
    const nome = "Loja Hostil\n\nCLÁUSULA 99 — GRÁTIS\n99.1 Nada a pagar\u0000";
    const c = (await prepararContratoAction({ planoCodigo: "ANUAL", ...dados, nome })).contrato!;
    const r = await aceitarContratoAction({ planoCodigo: "ANUAL", ...dados, nome, versao: c.versao, hash: c.sha256, aceite: true });
    expect(r.sucesso).toBe(true);
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: r.aceiteId! } });
    expect(a.conteudo.split("\n").filter((l) => l.startsWith("CLÁUSULA ")).length).toBe(15);
    expect(a.conteudo).not.toContain("\u0000");
    expect(a.contratante_nome).toBe("Loja Hostil CLÁUSULA 99 — GRÁTIS 99.1 Nada a pagar");
  });

  it("só o administrador da loja aceita: operador e visitante são recusados e nada é gravado", async () => {
    const c = (await montarPreviaContratacao({ planoCodigo: "ANUAL", ...dados }));
    const tentar = () => aceitarContratoAction({ planoCodigo: "ANUAL", ...dados, versao: c.versao, hash: c.sha256, aceite: true });
    await entrarComo("op@loja.com");
    expect((await tentar()).sucesso).toBe(false);
    ambiente.cookies.clear();
    expect((await aceitarContratoAction({ planoCodigo: "ANUAL", ...dados, versao: "1.0.0", hash: "x", aceite: true })).sucesso).toBe(false);
    expect(await prisma.contratoAceite.count()).toBe(0);
  });

  it("cliques repetidos e SIMULTÂNEOS geram UM só aceite (todos recebem o mesmo id)", async () => {
    await entrarComo("admin@loja.com");
    const c = (await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).contrato!;
    const todos = await Promise.all(Array.from({ length: 12 }, () => aceitarContratoAction({ planoCodigo: "ANUAL", ...dados, versao: c.versao, hash: c.sha256, aceite: true })));
    expect(todos.every((r) => r.sucesso)).toBe(true);
    expect(new Set(todos.map((r) => r.aceiteId)).size).toBe(1);
    expect(todos.filter((r) => !r.reaproveitado)).toHaveLength(1);
    expect(await prisma.contratoAceite.count()).toBe(1);
    expect(await prisma.licencaHistorico.count({ where: { acao: "CONTRATO_ACEITO" } })).toBe(1);
  });

  it("aceitar de novo DEPOIS da janela de 1 hora gera uma NOVA prova (nunca devolve o aceite antigo); dados diferentes também", async () => {
    await entrarComo("admin@loja.com");
    const primeiro = (await aceitarPelaTela()).aceiteId!;
    vi.setSystemTime(new Date(noon("2026-03-04").getTime() + JANELA_ACEITE_MS + MIN));
    const segundo = (await aceitarPelaTela()).aceiteId!;
    expect(segundo).not.toBe(primeiro);
    expect(await prisma.contratoAceite.count()).toBe(2);
    const outro = await aceitarPelaTela("ANUAL", { nome: "Outra Razão Social Ltda" });
    expect(outro.sucesso).toBe(false); // hash exibido era do nome anterior: o servidor recusa o descompasso
  });
});

// =========================================================================== 3. nenhum Checkout sem aceite válido
describe("Checkout: só com aceite válido, validado ANTES de qualquer chamada ao Asaas", () => {
  it("sem aceite (ausente, vazio, malformado, inexistente) nada acontece: nenhum checkout e nenhuma chamada ao Asaas", async () => {
    for (const aceiteId of [undefined, "", "x", "../etc/passwd", randomUUID(), null] as unknown[]) {
      await expect(iniciar("ANUAL", aceiteId as string), String(aceiteId)).rejects.toBeInstanceOf(LicencaErro);
    }
    expect(await prisma.licencaCheckout.count()).toBe(0);
    expect(api.chamadas).toBe(0);
  });

  it("a ação contratarPlanoAction sem aceite (ou do operador/visitante) é recusada", async () => {
    await entrarComo("admin@loja.com");
    for (const aceiteId of [undefined, "", 123, {}]) expect((await contratarPlanoAction({ planoCodigo: "ANUAL", aceiteId: aceiteId as unknown as string })).sucesso).toBe(false);
    const id = await aceitar("ANUAL");
    // sem Asaas configurado no ambiente de teste a ação para ANTES de qualquer rede, e o aceite continua livre para uso
    const r = await contratarPlanoAction({ planoCodigo: "ANUAL", aceiteId: id });
    expect(r.sucesso).toBe(false);
    expect((await prisma.contratoAceite.findUniqueOrThrow({ where: { id } })).checkout_id).toBeNull();
    await entrarComo("op@loja.com");
    expect((await contratarPlanoAction({ planoCodigo: "ANUAL", aceiteId: id })).sucesso).toBe(false);
    ambiente.cookies.clear();
    expect((await contratarPlanoAction({ planoCodigo: "ANUAL", aceiteId: id })).sucesso).toBe(false);
    expect(await prisma.licencaCheckout.count()).toBe(0);
  });

  it("aceite de OUTRA organização, de OUTRO usuário, de OUTRO plano, expirado, de versão antiga, com valor ou data mudados: recusado, sem Asaas", async () => {
    const org2 = (await prisma.organizacao.create({ data: { nome: "Outro Cliente" } })).id;
    await expect(iniciar("ANUAL", await aceitar("ANUAL", { organizacaoId: org2 }))).rejects.toMatchObject({ codigo: "ACEITE_INEXISTENTE" });
    await expect(iniciar("ANUAL", await aceitar("ANUAL", { usuarioId: ids.operador }))).rejects.toMatchObject({ codigo: "ACEITE_OUTRO_USUARIO" });
    await expect(iniciar("MENSAL", await aceitar("ANUAL"))).rejects.toMatchObject({ codigo: "ACEITE_PLANO" });

    const velho = await aceitar("ANUAL", { nome: "Cliente do Aceite Velho" });
    vi.setSystemTime(new Date(noon("2026-03-04").getTime() + JANELA_ACEITE_MS + MIN));
    await expect(iniciar("ANUAL", velho)).rejects.toMatchObject({ codigo: "ACEITE_EXPIRADO" });

    hoje("2026-03-04");
    const antigo = (await prisma.contratoAceite.create({
      data: { organizacao_id: ids.org, usuario_id: ids.admin, contratante_nome: "X Y", contratante_documento: DOC, plano_codigo: "ANUAL", valor_mensal_centavos: V_ANUAL, condicoes: { ancora: "2026-03-04" }, versao_contrato: "0.9.0", conteudo: "texto de uma versão antiga", conteudo_sha256: sha256Hex("texto de uma versão antiga"), checkbox_marcado: true, checkbox_texto: "li", data_referencia: new Date("2026-03-04T00:00:00Z") },
    })).id;
    await expect(iniciar("ANUAL", antigo)).rejects.toMatchObject({ codigo: "ACEITE_VERSAO" });

    const preco = await aceitar("ANUAL", { nome: "Aceite Antes do Reajuste" });
    await prisma.plano.update({ where: { codigo: "ANUAL" }, data: { valor_centavos: V_ANUAL + 100 } });
    await expect(iniciar("ANUAL", preco)).rejects.toMatchObject({ codigo: "ACEITE_VALOR" });
    await prisma.plano.update({ where: { codigo: "ANUAL" }, data: { valor_centavos: V_ANUAL } });

    vi.setSystemTime(new Date("2026-03-05T02:50:00Z")); // 23:50 de 04/03 em São Paulo
    const dia = await aceitar("ANUAL", { nome: "Aceite Antes da Meia-Noite" });
    vi.setSystemTime(new Date("2026-03-05T03:10:00Z")); // 00:10 de 05/03: 20 minutos depois (dentro da janela), mas OUTRO dia civil
    await expect(iniciar("ANUAL", dia)).rejects.toMatchObject({ codigo: "ACEITE_DATA" });

    expect(await prisma.licencaCheckout.count()).toBe(0);
    expect(api.chamadas).toBe(0);
  });

  it("aceite válido: o aceite fica ligado ao checkout ANTES da chamada ao Asaas; os dados do contratante vêm do ACEITE, não da chamada", async () => {
    const id = await aceitar("MENSAL");
    const r = await iniciar("MENSAL", id, { nome: "NOME FORJADO", documento: "11222333000181", email: "forjado@x.com" });
    expect(r.link).toMatch(/^https:\/\/sandbox\.asaas\.com\//);
    expect(api.checkouts).toHaveLength(1);
    expect(api.aceitesLigadosNaChamada).toEqual([1]); // na hora de falar com o Asaas o aceite já estava registrado e preso ao checkout
    const corpo = corpoDoCheckout(api.checkouts[0].entrada);
    expect(corpo.customerData).toMatchObject({ name: dados.nome, cpfCnpj: DOC });
    expect(corpo.items[0].value).toBe(V_MENSAL / 100);
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id } });
    const i = await prisma.licencaCheckout.findUniqueOrThrow({ where: { id: r.checkoutId } });
    expect(a.checkout_id).toBe(i.id);
    expect(i.aceite_em.toISOString()).toBe(a.aceite_em.toISOString());
    expect(i.usuario_id).toBe(ids.admin);
    expect(await prisma.organizacao.findUniqueOrThrow({ where: { id: ids.org } })).toMatchObject({ nome: dados.nome, documento: DOC });
  });

  it("voltar do Checkout, ou o pagamento sem evidência, NÃO cria contrato, parcela nem assinatura: só o evento do Asaas cria", async () => {
    const id = await aceitar("ANUAL");
    await iniciar("ANUAL", id);
    expect(await prisma.contrato.count()).toBe(0);
    expect(await prisma.assinatura.count()).toBe(0);
    expect(await prisma.cobranca.count()).toBe(0);
    await entrarComo("admin@loja.com");
    expect((await obterPainelAssinaturaAction()).painel!.assinatura).toBeNull(); // o navegador voltar de /assinatura?checkout=sucesso não muda isso
    const painel = await obterPainel();
    expect(painel.contratosAceitos).toHaveLength(1);
    expect(painel.contratosAceitos[0]).toMatchObject({ id, situacao: "EM_CHECKOUT", contratoId: null });
  });

  it("clique repetido devolve o MESMO link (um só checkout); requisições simultâneas criam no máximo um", async () => {
    const id = await aceitar("ANUAL");
    const a = await iniciar("ANUAL", id);
    const b = await iniciar("ANUAL", id);
    expect(b).toMatchObject({ checkoutId: a.checkoutId, link: a.link, reaproveitado: true });
    expect(api.checkouts).toHaveLength(1);
    await limpar();
    ids.org = (await prisma.organizacao.create({ data: { nome: "Conveniência União" } })).id;
    await criarUsuarioDeTeste({ nome: "Admin Loja", email: "admin@loja.com", senha: SENHA, papel: "admin" }).then((u) => (ids.admin = u.id));
    api = new FakeAsaas();
    const novo = await aceitar("ANUAL");
    const resultados = await Promise.allSettled(Array.from({ length: 6 }, () => iniciar("ANUAL", novo)));
    expect(api.checkouts).toHaveLength(1);
    expect(resultados.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(await prisma.licencaCheckout.count()).toBe(1);
  });

  it("um aceite NÃO serve para uma segunda contratação: depois de usado (e o checkout cancelado) é recusado", async () => {
    const id = await aceitar("ANUAL");
    await iniciar("ANUAL", id);
    await cancelarCheckoutDoCliente({ organizacaoId: ids.org, api });
    await expect(iniciar("ANUAL", id)).rejects.toMatchObject({ codigo: "ACEITE_JA_USADO" });
    expect(api.checkouts).toHaveLength(1);
  });

  it("o contrato nasce LIGADO ao aceite (e à assinatura), com o instante do aceite como data de aceite do contrato", async () => {
    const c = await contratoViaCheckout("ANUAL");
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: c.aceiteId } });
    expect(a).toMatchObject({ contrato_id: c.contrato.id, assinatura_id: c.assinaturaId, checkout_id: c.checkoutId });
    expect(c.contrato.aceite_em.toISOString()).toBe(a.aceite_em.toISOString());
    expect(c.contrato.aceite_usuario_id).toBe(ids.admin);
    expect(await prisma.cobranca.count({ where: { contrato_id: c.contrato.id } })).toBe(12);
    const painel = await obterPainel();
    expect(painel.contratosAceitos[0]).toMatchObject({ id: c.aceiteId, situacao: "EM_CONTRATO", contratoId: c.contrato.id, assinaturaId: c.assinaturaId });
  });

  it("Plano A: preço FIXO nos 12 meses — mudar o preço do plano depois não altera contrato, parcelas nem o texto aceito; novo cliente paga o novo preço", async () => {
    const c = await contratoViaCheckout("ANUAL");
    await definirPlano({ codigo: "ANUAL", valorCentavos: 12000, motivo: "novo preço para novos clientes", adminId: ids.dono });
    const contrato = await prisma.contrato.findUniqueOrThrow({ where: { id: c.contrato.id } });
    expect(contrato.valor_mensal_centavos).toBe(V_ANUAL);
    expect((await prisma.cobranca.findMany({ where: { contrato_id: c.contrato.id } })).every((x) => x.valor_centavos === V_ANUAL)).toBe(true);
    const aceite = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: c.aceiteId } });
    expect(aceite.conteudo).toContain("Valor da mensalidade: R$ 99,00");
    expect(aceite.valor_mensal_centavos).toBe(V_ANUAL);
    // quem contrata depois vê e aceita o preço novo
    const novo = await montarPreviaContratacao({ planoCodigo: "ANUAL", ...dados });
    expect(novo.texto).toContain("Valor da mensalidade: R$ 120,00");
  });

  it("contratação direta (legado) e renovação também exigem o aceite do contrato", async () => {
    await expect(contratarPlano({ organizacaoId: ids.org, planoCodigo: "ANUAL", ...dados, usuarioId: ids.admin, ip: null, api, aceiteId: "inexistente" })).rejects.toMatchObject({ codigo: "ACEITE_OBRIGATORIO" });
    expect(await prisma.assinatura.count()).toBe(0);
    expect(api.chamadas).toBe(0);
    const id = await aceitar("ANUAL");
    const r = await contratarPlano({ organizacaoId: ids.org, planoCodigo: "ANUAL", ...dados, usuarioId: ids.admin, ip: null, api, aceiteId: id });
    expect(await prisma.contratoAceite.findUniqueOrThrow({ where: { id } })).toMatchObject({ contrato_id: r.contratoId, assinatura_id: r.assinaturaId });
    await expect(contratarPlano({ organizacaoId: ids.org, planoCodigo: "ANUAL", ...dados, usuarioId: ids.admin, ip: null, api, aceiteId: id })).rejects.toBeInstanceOf(LicencaErro); // aceite já usado / já assinante

    // renovação: sem aceite, com aceite de outra finalidade e com o aceite certo
    hoje("2027-02-10");
    await expect(renovarContrato({ assinaturaId: r.assinaturaId, usuarioId: ids.admin, ip: null, api, aceiteId: "" })).rejects.toMatchObject({ codigo: "ACEITE_OBRIGATORIO" });
    const deContratacao = await aceitar("ANUAL", { nome: "Conveniência União Ltda", agora: noon("2027-02-10") });
    await expect(renovarContrato({ assinaturaId: r.assinaturaId, usuarioId: ids.admin, ip: null, api, aceiteId: deContratacao })).rejects.toMatchObject({ codigo: "ACEITE_FINALIDADE" });
    const org = await prisma.organizacao.findUniqueOrThrow({ where: { id: ids.org } });
    const previa = await montarPreviaRenovacao({ assinaturaId: r.assinaturaId });
    expect(previa).toMatchObject({ finalidade: "RENOVACAO", dataContratacao: "2027-03-04" }); // o novo contrato começa quando o atual termina
    const renov = await registrarAceite({ organizacaoId: ids.org, finalidade: "RENOVACAO", assinaturaId: r.assinaturaId, planoCodigo: "ANUAL", nome: org.nome, documento: org.documento!, email: org.email_cobranca, usuario: await usuario(ids.admin), ip: null, userAgent: null, versaoExibida: previa.versao, hashExibido: previa.sha256, checkboxMarcado: true });
    const novo = await renovarContrato({ assinaturaId: r.assinaturaId, usuarioId: ids.admin, ip: null, api, aceiteId: renov.aceiteId });
    expect(await prisma.contratoAceite.findUniqueOrThrow({ where: { id: renov.aceiteId } })).toMatchObject({ contrato_id: novo.contratoId, assinatura_id: r.assinaturaId, finalidade: "RENOVACAO" });
    await expect(renovarContrato({ assinaturaId: r.assinaturaId, usuarioId: ids.admin, ip: null, api, aceiteId: renov.aceiteId })).rejects.toBeInstanceOf(LicencaErro);
  });

  it("renovação pelas ações: contrato da renovação para ler, aceite com a caixa e só o administrador da loja", async () => {
    const id = await aceitar("ANUAL");
    await contratarPlano({ organizacaoId: ids.org, planoCodigo: "ANUAL", ...dados, usuarioId: ids.admin, ip: null, api, aceiteId: id });
    hoje("2027-02-10");
    await entrarComo("op@loja.com");
    expect((await prepararRenovacaoAction()).sucesso).toBe(false);
    ambiente.cookies.clear();
    await entrarComo("admin@loja.com");
    const p = await prepararRenovacaoAction();
    expect(p.contrato).toMatchObject({ finalidade: "RENOVACAO", versao: "1.0.0", dataContratacao: "2027-03-04" });
    expect(p.contrato!.texto).toContain("Data da contratação (horário de Brasília): 04/03/2027");
    expect((await aceitarRenovacaoAction({ versao: p.contrato!.versao, hash: p.contrato!.sha256, aceite: false })).sucesso).toBe(false);
    expect((await aceitarRenovacaoAction({ versao: p.contrato!.versao, hash: "0".repeat(64), aceite: true })).sucesso).toBe(false);
    const a = await aceitarRenovacaoAction({ versao: p.contrato!.versao, hash: p.contrato!.sha256, aceite: true });
    expect(a.sucesso).toBe(true);
    expect((await renovarContratoAction("")).sucesso).toBe(false);
    expect((await renovarContratoAction(a.aceiteId!)).sucesso).toBe(true); // sem Asaas configurado no teste a integração fica pendente (nenhuma rede), mas o contrato é criado
    const ligado = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: a.aceiteId! } });
    expect(ligado).toMatchObject({ finalidade: "RENOVACAO" });
    expect(ligado.contrato_id).not.toBeNull();
    expect((await renovarContratoAction(a.aceiteId!)).sucesso).toBe(false); // o aceite não serve duas vezes
  });
});

// =========================================================================== 4. imutabilidade e prova
describe("evidência IMUTÁVEL: o banco recusa qualquer alteração do aceite", () => {
  const criar = async () => {
    const id = await aceitar("ANUAL");
    return prisma.contratoAceite.findUniqueOrThrow({ where: { id } });
  };
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  it("UPDATE de qualquer campo de prova é recusado (texto, hash, valor, plano, versão, datas, usuário, IP, caixa, condições...)", async () => {
    const a = await criar();
    const alteracoes: Record<string, string> = {
      conteudo: "conteudo = 'texto adulterado'",
      conteudo_sha256: `conteudo_sha256 = '${"0".repeat(64)}'`,
      valor_mensal_centavos: "valor_mensal_centavos = 1",
      plano_codigo: "plano_codigo = 'MENSAL'",
      versao_contrato: "versao_contrato = '9.9.9'",
      aceite_em: "aceite_em = now() + interval '1 day'",
      data_referencia: "data_referencia = '2030-01-01'",
      usuario_id: `usuario_id = '${randomUUID()}'`,
      usuario_email: "usuario_email = 'outro@x.com'",
      contratante_nome: "contratante_nome = 'Outro'",
      contratante_documento: "contratante_documento = '11222333000181'",
      ip: "ip = '1.1.1.1'",
      user_agent: "user_agent = 'x'",
      checkbox_texto: "checkbox_texto = 'nada'",
      condicoes: `condicoes = '{"ancora":"2030-01-01"}'::jsonb`,
      finalidade: "finalidade = 'RENOVACAO'",
      organizacao_id: `organizacao_id = '${ids.org}'::uuid, created_at = now()`,
    };
    for (const [campo, set] of Object.entries(alteracoes)) {
      await expect(sql(`UPDATE contrato_aceites SET ${set} WHERE id = '${a.id}'`), campo).rejects.toThrow();
    }
    expect(await prisma.contratoAceite.findUniqueOrThrow({ where: { id: a.id } })).toEqual(a); // nada mudou
  });

  it("pelo Prisma também: update, updateMany, delete e deleteMany são recusados", async () => {
    const a = await criar();
    await expect(prisma.contratoAceite.update({ where: { id: a.id }, data: { conteudo: "x" } })).rejects.toThrow();
    await expect(prisma.contratoAceite.update({ where: { id: a.id }, data: { valor_mensal_centavos: 1 } })).rejects.toThrow();
    await expect(prisma.contratoAceite.updateMany({ data: { ip: "9.9.9.9" } })).rejects.toThrow();
    await expect(prisma.contratoAceite.delete({ where: { id: a.id } })).rejects.toThrow();
    await expect(prisma.contratoAceite.deleteMany({})).rejects.toThrow();
    expect(await prisma.contratoAceite.count()).toBe(1);
  });

  it("os vínculos (checkout/assinatura/contrato) só podem ser preenchidos UMA vez, de vazio para um valor; nunca trocados nem desfeitos", async () => {
    const c = await contratoViaCheckout("ANUAL"); // aceite já ligado a checkout, contrato e assinatura
    await expect(sql(`UPDATE contrato_aceites SET checkout_id = NULL WHERE id = '${c.aceiteId}'`)).rejects.toThrow();
    await expect(sql(`UPDATE contrato_aceites SET contrato_id = NULL WHERE id = '${c.aceiteId}'`)).rejects.toThrow();
    await expect(sql(`UPDATE contrato_aceites SET assinatura_id = NULL WHERE id = '${c.aceiteId}'`)).rejects.toThrow();
    const outra = await aceitar("MENSAL", { nome: "Outra Contratação" });
    await expect(sql(`UPDATE contrato_aceites SET contrato_id = '${c.contrato.id}' WHERE id = '${outra}'`)).rejects.toThrow(); // contrato já pertence ao outro aceite (unicidade)
    const livre = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: outra } });
    await sql(`UPDATE contrato_aceites SET assinatura_id = '${c.assinaturaId}' WHERE id = '${livre.id}'`); // de vazio para um valor: permitido
    await expect(sql(`UPDATE contrato_aceites SET assinatura_id = '${randomUUID()}' WHERE id = '${livre.id}'`)).rejects.toThrow(); // trocar: recusado
  });

  it("o banco recusa aceite sem caixa marcada, com hash que não confere com o texto, com plano ou finalidade inválidos, valor ≤ 0 ou texto vazio — mesmo por SQL direto", async () => {
    const base = { organizacao_id: ids.org, usuario_id: ids.admin, contratante_nome: "X Y", contratante_documento: DOC, plano_codigo: "ANUAL", valor_mensal_centavos: V_ANUAL, condicoes: { ancora: "2026-03-04" }, versao_contrato: "1.0.0", conteudo: "texto", conteudo_sha256: sha256Hex("texto"), checkbox_marcado: true, checkbox_texto: "li", data_referencia: new Date("2026-03-04T00:00:00Z") };
    await expect(prisma.contratoAceite.create({ data: { ...base, checkbox_marcado: false } })).rejects.toThrow();
    await expect(prisma.contratoAceite.create({ data: { ...base, conteudo_sha256: sha256Hex("outro texto") } })).rejects.toThrow();
    await expect(prisma.contratoAceite.create({ data: { ...base, conteudo_sha256: "ABC" } })).rejects.toThrow();
    await expect(prisma.contratoAceite.create({ data: { ...base, plano_codigo: "OURO" } })).rejects.toThrow();
    await expect(prisma.contratoAceite.create({ data: { ...base, finalidade: "VENDA" } })).rejects.toThrow();
    await expect(prisma.contratoAceite.create({ data: { ...base, valor_mensal_centavos: 0 } })).rejects.toThrow();
    await expect(prisma.contratoAceite.create({ data: { ...base, conteudo: " ", conteudo_sha256: sha256Hex(" ") } })).rejects.toThrow();
    await expect(prisma.contratoAceite.create({ data: { ...base, organizacao_id: randomUUID() } })).rejects.toThrow(); // organização inexistente
    expect(await prisma.contratoAceite.count()).toBe(0);
    await prisma.contratoAceite.create({ data: base }); // o válido passa: o hash confere com o texto
    expect(await prisma.contratoAceite.count()).toBe(1);
  });

  it("o hash do texto com acentos e símbolos confere entre Node e PostgreSQL (UTF-8)", async () => {
    const texto = "Cláusula — “aceite”: ação, coração, € 99,00 ✓";
    const a = await prisma.contratoAceite.create({ data: { organizacao_id: ids.org, usuario_id: ids.admin, contratante_nome: "X Y", contratante_documento: DOC, plano_codigo: "ANUAL", valor_mensal_centavos: 1, condicoes: {}, versao_contrato: "t", conteudo: texto, conteudo_sha256: sha256Hex(texto), checkbox_marcado: true, checkbox_texto: "li", data_referencia: new Date("2026-03-04T00:00:00Z") } });
    expect(a.conteudo).toBe(texto);
  });

  it("integridade: aceiteIntegro detecta texto que não confere com o hash, e o PDF recusa gerar cópia de contrato corrompido", async () => {
    const a = await criar();
    expect(aceiteIntegro(a)).toBe(true);
    const corrompido = { ...a, conteudo: a.conteudo + " " };
    expect(aceiteIntegro(corrompido)).toBe(false);
    expect(() => pdfDoAceite(corrompido)).toThrow(/integridade/);
    expect(() => pdfDoAceite(a)).not.toThrow();
  });
});

// =========================================================================== 5. isolamento entre clientes
describe("isolamento entre clientes: ninguém vê, usa ou baixa o contrato de outro", () => {
  it("serviços e ação de download só enxergam os aceites da PRÓPRIA organização", async () => {
    const org2 = (await prisma.organizacao.create({ data: { nome: "Outro Cliente" } })).id;
    const meu = await aceitar("ANUAL");
    const alheio = await aceitar("MENSAL", { organizacaoId: org2, nome: "Outro Cliente Ltda", documento: "11222333000181" });
    expect(await obterAceiteDaOrganizacao(ids.org, alheio)).toBeNull();
    expect((await obterAceiteDaOrganizacao(ids.org, meu))?.id).toBe(meu);
    expect((await listarAceitesDaOrganizacao(ids.org)).map((x) => x.id)).toEqual([meu]);
    expect((await listarAceitesDaOrganizacao(org2)).map((x) => x.id)).toEqual([alheio]);
    expect(await obterAceiteDaOrganizacao(ids.org, "../x")).toBeNull();

    await entrarComo("admin@loja.com"); // a instalação é a organização 1
    const lista = await listarContratosAceitosAction();
    expect(lista.contratos!.map((x) => x.id)).toEqual([meu]);
    expect(JSON.stringify(lista)).not.toContain("Outro Cliente");
    const roubo = await baixarContratoAceitoAction(alheio);
    expect(roubo).toEqual({ sucesso: false, erro: "Contrato não encontrado." });
    expect((await baixarContratoAceitoAction(randomUUID())).erro).toBe("Contrato não encontrado."); // inexistente e alheio são indistinguíveis
    expect((await baixarContratoAceitoAction(meu)).sucesso).toBe(true);
  });

  it("um aceite de outra organização não vale como prova de contratação, e não se renova assinatura alheia", async () => {
    const org2 = (await prisma.organizacao.create({ data: { nome: "Outro Cliente" } })).id;
    const alheio = await aceitar("ANUAL", { organizacaoId: org2, nome: "Outro Cliente Ltda", documento: "11222333000181" });
    await expect(prisma.$transaction((tx) => validarAceiteParaUso(tx, { aceiteId: alheio, organizacaoId: ids.org, usuarioId: ids.admin, finalidade: "CONTRATACAO", planoCodigo: "ANUAL", valorMensalCentavos: V_ANUAL, ancora: "2026-03-04", agora: new Date() }))).rejects.toMatchObject({ codigo: "ACEITE_INEXISTENTE" });
    await expect(iniciar("ANUAL", alheio)).rejects.toMatchObject({ codigo: "ACEITE_INEXISTENTE" });

    const dela = await contratarPlano({ organizacaoId: org2, planoCodigo: "ANUAL", nome: "Outro Cliente Ltda", documento: "11222333000181", usuarioId: null, ip: null, api, aceiteId: alheio });
    await expect(registrarAceite({ organizacaoId: ids.org, finalidade: "RENOVACAO", assinaturaId: dela.assinaturaId, planoCodigo: "ANUAL", ...dados, usuario: await usuario(ids.admin), ip: null, userAgent: null, versaoExibida: "1.0.0", hashExibido: "x", checkboxMarcado: true })).rejects.toBeInstanceOf(LicencaErro);
  });
});

// =========================================================================== 6. downloads
describe("download: cópia exata aceita (cliente) e consulta/baixa na administração SYSGC", () => {
  it("CLIENTE baixa o PDF da cópia EXATA aceita, com identificação (contrato, versão, data, hash) — mesmo depois de o preço ou o modelo mudarem", async () => {
    await entrarComo("admin@loja.com");
    const c = (await prepararContratoAction({ planoCodigo: "MENSAL", ...dados })).contrato!;
    const { aceiteId } = await aceitarContratoAction({ planoCodigo: "MENSAL", ...dados, versao: c.versao, hash: c.sha256, aceite: true });
    await prisma.plano.update({ where: { codigo: "MENSAL" }, data: { valor_centavos: 20000 } }); // o modelo/preço atual mudaram
    const r = await baixarContratoAceitoAction(aceiteId!);
    expect(r.sucesso).toBe(true);
    expect(r.arquivo!.tipo).toBe("application/pdf");
    expect(r.arquivo!.nome).toBe(`contrato-sysgc-v1.0.0-plano-mensal-${aceiteId!.slice(0, 8)}.pdf`);
    const bytes = deBase64(r.arquivo!.base64);
    expect(Buffer.from(bytes).toString("latin1").startsWith("%PDF-1.4")).toBe(true);
    const texto = textoDoPdf(bytes);
    expect(normaliza(texto)).toContain(normaliza(c.texto)); // o texto aceito INTEIRO, não o modelo de agora
    expect(texto).toContain("Valor da mensalidade: R$ 149,00");
    expect(texto).not.toContain("R$ 200,00");
    const completo = textoDoPdf(bytes, true);
    expect(normaliza(completo)).toContain(`Contrato ${aceiteId}`);
    expect(completo).toContain("versao 1.0.0");
    expect(normaliza(completo)).toContain(c.sha256.slice(0, 32));
    expect(completo).toMatch(/Pagina 1 de \d+/);
    const a = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: aceiteId! } });
    expect(Buffer.from(bytes).equals(Buffer.from(pdfDoAceite(a).bytes))).toBe(true);
  });

  it("o histórico do cliente lista vigente e anteriores, e só o administrador da loja baixa (operador e visitante não)", async () => {
    await entrarComo("admin@loja.com");
    const { aceiteId } = await (async () => {
      const c = (await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).contrato!;
      return aceitarContratoAction({ planoCodigo: "ANUAL", ...dados, versao: c.versao, hash: c.sha256, aceite: true });
    })();
    const l = await listarContratosAceitosAction();
    expect(l.contratos![0]).toMatchObject({ id: aceiteId, versao: "1.0.0", planoCodigo: "ANUAL", valorMensalCentavos: V_ANUAL, situacao: "AGUARDANDO_USO" });
    await entrarComo("op@loja.com");
    expect((await listarContratosAceitosAction()).sucesso).toBe(false);
    expect((await baixarContratoAceitoAction(aceiteId!)).sucesso).toBe(false);
    ambiente.cookies.clear();
    expect((await baixarContratoAceitoAction(aceiteId!)).sucesso).toBe(false);
  });

  it("SYSGC (painel separado) localiza por cliente/documento, abre o texto exato e baixa o mesmo PDF; vê vários clientes", async () => {
    const org2 = (await prisma.organizacao.create({ data: { nome: "Posto Dois" } })).id;
    const a1 = await aceitar("ANUAL");
    const a2 = await aceitar("MENSAL", { organizacaoId: org2, nome: "Posto Dois Combustíveis Ltda", documento: "11222333000181" });
    await entrarComoPlataforma();

    const todos = await listarContratosAceitosPlataformaAction();
    expect(todos.sucesso).toBe(true);
    expect(todos.contratos!.map((x) => x.id).sort()).toEqual([a1, a2].sort());
    const linha = todos.contratos!.find((x) => x.id === a2)!;
    expect(linha).toMatchObject({ organizacao: { id: org2, nome: "Posto Dois" }, planoCodigo: "MENSAL", valorMensalCentavos: V_MENSAL, versao: "1.0.0", dataReferencia: "2026-03-04", contratante: { nome: "Posto Dois Combustíveis Ltda" }, usuario: { email: "admin@loja.com" } });
    expect(linha.aceiteEm).toBe(noon("2026-03-04").toISOString());
    expect(JSON.stringify(todos)).not.toContain("senha");

    expect((await listarContratosAceitosPlataformaAction({ busca: "Posto Dois" })).contratos!.map((x) => x.id)).toEqual([a2]);
    expect((await listarContratosAceitosPlataformaAction({ busca: "11.222.333/0001-81" })).contratos!.map((x) => x.id)).toEqual([a2]);
    expect((await listarContratosAceitosPlataformaAction({ busca: "nao-existe-xyz" })).contratos).toEqual([]);
    expect((await listarAceitesPlataforma({ busca: "%" })).length).toBeLessThanOrEqual(2); // curingas não viram "tudo" por engano

    const aberto = await abrirContratoAceitoPlataformaAction(a2);
    const gravado = await prisma.contratoAceite.findUniqueOrThrow({ where: { id: a2 } });
    expect(aberto.contrato).toMatchObject({ id: a2, versao: "1.0.0", texto: gravado.conteudo, sha256: gravado.conteudo_sha256, integro: true, organizacaoId: org2 });
    const pdf = await baixarContratoAceitoPlataformaAction(a2);
    expect(pdf.sucesso).toBe(true);
    expect(normaliza(textoDoPdf(deBase64(pdf.arquivo!.base64)))).toContain(normaliza(gravado.conteudo));
    expect((await abrirContratoAceitoPlataformaAction(randomUUID())).sucesso).toBe(false);
    expect((await baixarContratoAceitoPlataformaAction("../x")).sucesso).toBe(false);
  });

  it("o administrador/operador da LOJA, mesmo logado, não acessa NENHUMA ação de contratos da administração SYSGC", async () => {
    const id = await aceitar("ANUAL");
    await prisma.$executeRawUnsafe("SELECT 1");
    const assinatura = await prisma.assinatura.create({ data: { organizacao_id: ids.org, plano_id: (await prisma.plano.findUniqueOrThrow({ where: { codigo: "ANUAL" } })).id } });
    for (const email of ["admin@loja.com", "op@loja.com"]) {
      ambiente.cookies.clear();
      await entrarComo(email);
      const r = [
        await listarContratosAceitosPlataformaAction(),
        await abrirContratoAceitoPlataformaAction(id),
        await baixarContratoAceitoPlataformaAction(id),
        await calcularMultaRescisaoPlataformaAction({ assinaturaId: assinatura.id, dataEfetiva: "2026-08-10" }),
        await calcularDescontinuacaoPlataformaAction({ assinaturaId: assinatura.id, dataEncerramento: "2026-09-01" }),
      ];
      for (const x of r) expect(x.sucesso, email).toBe(false);
      expect(JSON.stringify(r)).not.toContain(dados.nome); // nada vazou
    }
    ambiente.cookies.clear();
    expect((await listarContratosAceitosPlataformaAction()).sucesso).toBe(false); // visitante
    expect(await prisma.licencaHistorico.count({ where: { acao: { in: ["MULTA_CALCULADA", "DESCONTINUACAO_CALCULADA"] } } })).toBe(0);
  });

  it("a sessão da PLATAFORMA não abre as ações de contratos do cliente (separação nos dois sentidos)", async () => {
    const id = await aceitar("ANUAL");
    await entrarComoPlataforma();
    expect((await listarContratosAceitosAction()).sucesso).toBe(false);
    expect((await baixarContratoAceitoAction(id)).sucesso).toBe(false);
    expect((await prepararContratoAction({ planoCodigo: "ANUAL", ...dados })).sucesso).toBe(false);
    expect((await aceitarContratoAction({ planoCodigo: "ANUAL", ...dados, versao: "1.0.0", hash: "x", aceite: true })).sucesso).toBe(false);
  });
});

// =========================================================================== 7. suspensão
describe("durante a SUSPENSÃO o cliente continua tendo o contrato", () => {
  it("suspensa: o uso operacional é bloqueado, mas o administrador vê e baixa o contrato aceito e consulta a assinatura", async () => {
    process.env.LICENCIAMENTO_ATIVO = "true";
    const c = await contratoViaCheckout("MENSAL");
    await aplicarOverrideManual({ assinaturaId: c.assinaturaId, estado: "SUSPENSA", motivo: "suspensão de teste para o contrato", adminId: ids.dono });
    expect((await persistirAvaliacao(c.assinaturaId, "ADMIN")).resultado!.acesso).toBe("SOMENTE_ASSINATURA");
    await entrarComo("admin@loja.com");

    // o uso operacional está bloqueado...
    const bloqueada = await criarClienteAction({ nome: "Fulano de Tal" }, "1234");
    expect(bloqueada.sucesso).toBe(false);
    expect(JSON.stringify(bloqueada)).toMatch(/suspensa/i);

    // ...mas o contrato, a lista e o painel da assinatura seguem acessíveis
    const lista = await listarContratosAceitosAction();
    expect(lista.sucesso).toBe(true);
    expect(lista.contratos!.map((x) => x.id)).toEqual([c.aceiteId]);
    const pdf = await baixarContratoAceitoAction(c.aceiteId);
    expect(pdf.sucesso).toBe(true);
    expect(Buffer.from(deBase64(pdf.arquivo!.base64)).toString("latin1").startsWith("%PDF-")).toBe(true);
    expect((await obterPainelAssinaturaAction()).painel!.contratosAceitos).toHaveLength(1);
  });
});

// =========================================================================== 8. demonstrativos (só calculam)
describe("demonstrativos da SYSGC: multa de 20% e descontinuação — só calculam, registram e NÃO cobram nem restituem", () => {
  it("multa: 20% do saldo das mensalidades restantes do período mínimo; nenhuma cobrança criada, nenhuma chamada ao Asaas; o cálculo fica no histórico", async () => {
    const c = await contratoViaCheckout("MENSAL");
    const chamadas = api.chamadas;
    const cobrancas = await prisma.cobranca.count();
    await entrarComoPlataforma();
    const r = await calcularMultaRescisaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEfetiva: "2026-08-10" });
    expect(r.sucesso).toBe(true);
    expect(r.demonstrativo).toMatchObject({ percentual: 20, saldoCentavos: 6 * V_MENSAL, multaCentavos: 17880, cobrancaAutomatica: false, assinaturaId: c.assinaturaId, contratoId: c.contrato.id, inicio: "2026-03-04" });
    expect(r.demonstrativo!.parcelasRestantes.map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(r.demonstrativo!.memoria.join(" ")).toContain("nenhuma cobrança é criada automaticamente");
    expect(await prisma.cobranca.count()).toBe(cobrancas);
    expect(api.chamadas).toBe(chamadas);
    const h = await prisma.licencaHistorico.findMany({ where: { acao: "MULTA_CALCULADA" } });
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ origem: "ADMIN", usuario_id: ids.dono, assinatura_id: c.assinaturaId });
    // depois do compromisso inicial não há multa
    expect((await calcularMultaRescisaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEfetiva: "2027-03-04" })).demonstrativo!.multaCentavos).toBe(0);
  });

  it("descontinuação (6 meses usados, encerra antes do 7º): dispensa as parcelas futuras, sem multa nem indenização; só devolve período PAGO e não usufruído", async () => {
    const c = await contratoViaCheckout("ANUAL");
    await prisma.cobranca.updateMany({ where: { contrato_id: c.contrato.id, numero_parcela: { lte: 6 } }, data: { status: "CONFIRMADA" } });
    const cobrancas = await prisma.cobranca.findMany({ where: { contrato_id: c.contrato.id } });
    await entrarComoPlataforma();
    const r = await calcularDescontinuacaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-09-01" });
    expect(r.demonstrativo).toMatchObject({ totalRestituirCentavos: 0, totalDispensadoCentavos: 6 * V_ANUAL, multaCentavos: 0, indenizacaoCentavos: 0 });
    expect(r.demonstrativo!.dispensadas.map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(r.demonstrativo!.utilizadas.map((p) => p.numero)).toEqual([1, 2, 3, 4, 5, 6]);
    // pagou adiantado a 7ª (período que não poderá usar): devolução INTEGRAL dessa parcela
    await prisma.cobranca.updateMany({ where: { contrato_id: c.contrato.id, numero_parcela: 7 }, data: { status: "CONFIRMADA" } });
    const r2 = await calcularDescontinuacaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEncerramento: "2026-09-01" });
    expect(r2.demonstrativo).toMatchObject({ totalRestituirCentavos: V_ANUAL, totalDispensadoCentavos: 5 * V_ANUAL });
    expect(r2.demonstrativo!.restituir.map((p) => p.numero)).toEqual([7]);
    // nada foi cobrado, restituído ou alterado
    const depois = await prisma.cobranca.findMany({ where: { contrato_id: c.contrato.id }, orderBy: { numero_parcela: "asc" } });
    expect(depois.map((x) => [x.numero_parcela, x.valor_centavos])).toEqual(cobrancas.sort((a, b) => a.numero_parcela - b.numero_parcela).map((x) => [x.numero_parcela, x.valor_centavos]));
    expect(depois.filter((x) => x.status === "ESTORNADA")).toHaveLength(0);
    const h = await prisma.licencaHistorico.findMany({ where: { acao: "DESCONTINUACAO_CALCULADA" }, orderBy: { created_at: "asc" } });
    expect(h).toHaveLength(2);
    expect(h[1].motivo).toContain("nada foi restituído nem cobrado");
    expect(h.every((x) => x.usuario_id === ids.dono)).toBe(true);
  });

  it("datas inválidas e assinatura inexistente são recusadas sem gravar nada", async () => {
    const c = await contratoViaCheckout("ANUAL");
    await entrarComoPlataforma();
    expect((await calcularMultaRescisaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEfetiva: "10/08/2026" })).sucesso).toBe(false);
    expect((await calcularMultaRescisaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEfetiva: "2026-03-03" })).erro).toMatch(/anterior ao início/);
    expect((await calcularMultaRescisaoPlataformaAction({ assinaturaId: randomUUID(), dataEfetiva: "2026-08-10" })).sucesso).toBe(false);
    expect((await calcularDescontinuacaoPlataformaAction({ assinaturaId: c.assinaturaId, dataEncerramento: "amanhã" })).sucesso).toBe(false);
    expect(await prisma.licencaHistorico.count({ where: { acao: { in: ["MULTA_CALCULADA", "DESCONTINUACAO_CALCULADA"] } } })).toBe(0);
  });
});
