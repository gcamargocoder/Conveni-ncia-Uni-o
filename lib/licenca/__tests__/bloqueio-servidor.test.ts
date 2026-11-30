import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * O bloqueio por licença é decidido no SERVIDOR, em duas portas: `verificarAcesso` (Server Actions) e `exigirSessao`
 * (páginas). Aqui: o comportamento dessas portas (com a licença simulada) e uma varredura estática provando que nenhuma
 * Server Action fora da lista curta de exceções consegue ignorar o bloqueio.
 */

const amb = vi.hoisted(() => ({ bloqueado: false, sessao: { usuario: { id: "u1", papel: "operador", email: "a@b.com", nome: "A" }, expiraAbsolutaEm: new Date() } as unknown, redirecionou: [] as string[], lanca: false }));

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "tok" }), set: () => {} }), headers: async () => ({ get: () => null }) }));
vi.mock("next/navigation", () => ({
  redirect: (d: string) => {
    amb.redirecionou.push(d);
    throw new Error(`REDIRECT:${d}`);
  },
}));
vi.mock("@/services/auth/sessao.service", () => ({ validarSessao: async () => amb.sessao }));
vi.mock("@/lib/licenca/guarda", () => ({
  MENSAGEM_LICENCA_SUSPENSA: "suspensa",
  estadoDaLicenca: async () => ({ bloqueado: amb.bloqueado, estado: amb.bloqueado ? "SUSPENSA" : "ATIVA", avisoNivel: 0, mensagem: null }),
}));

import { exigirAdmin, exigirSessao, verificarAcesso } from "@/lib/auth/servidor";

beforeEach(() => {
  amb.bloqueado = false;
  amb.redirecionou = [];
  amb.sessao = { usuario: { id: "u1", papel: "operador", email: "a@b.com", nome: "A" }, expiraAbsolutaEm: new Date() };
});

describe("verificarAcesso (Server Actions)", () => {
  it("licença regular: passa", async () => {
    expect((await verificarAcesso()).ok).toBe(true);
  });
  it("licença SUSPENSA: recusa com código próprio, inclusive para administrador", async () => {
    amb.bloqueado = true;
    expect(await verificarAcesso()).toMatchObject({ ok: false, codigo: "LICENCA_SUSPENSA" });
    amb.sessao = { usuario: { id: "u2", papel: "admin", email: "adm@x.com", nome: "Adm" }, expiraAbsolutaEm: new Date() };
    expect(await verificarAcesso("admin")).toMatchObject({ ok: false, codigo: "LICENCA_SUSPENSA" });
  });
  it("licença SUSPENSA + licenca 'isento' (só as ações da tela Assinatura): passa", async () => {
    amb.bloqueado = true;
    expect((await verificarAcesso("usuario", { licenca: "isento" })).ok).toBe(true);
  });
  it("sem sessão continua sendo 'não autenticado' (a licença não mascara o login)", async () => {
    amb.sessao = null;
    amb.bloqueado = true;
    const r = await verificarAcesso();
    expect(r.ok).toBe(false);
    expect((r as { codigo?: string }).codigo).toBeUndefined();
  });
  it("papel insuficiente continua negado mesmo com isenção", async () => {
    expect(await verificarAcesso("admin", { licenca: "isento" })).toMatchObject({ ok: false });
  });
});

describe("exigirSessao / exigirAdmin (páginas)", () => {
  it("licença suspensa: qualquer página redireciona para /assinatura", async () => {
    amb.bloqueado = true;
    await expect(exigirSessao()).rejects.toThrow("REDIRECT:/assinatura");
    amb.sessao = { usuario: { id: "u2", papel: "admin", email: "adm@x.com", nome: "Adm" }, expiraAbsolutaEm: new Date() };
    await expect(exigirAdmin()).rejects.toThrow("REDIRECT:/assinatura");
  });
  it("páginas liberadas (Assinatura, Suporte) abrem com a licença suspensa", async () => {
    amb.bloqueado = true;
    await expect(exigirSessao({ permitirSuspensa: true })).resolves.toBeTruthy();
    expect(amb.redirecionou).toEqual([]);
  });
  it("licença regular: abre normalmente", async () => {
    await expect(exigirSessao()).resolves.toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Varredura estática: ninguém contorna o bloqueio chamando uma action por fora da tela
// ---------------------------------------------------------------------------
const RAIZ = path.resolve(__dirname, "../../..");
function listar(dir: string, acc: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".next", "__tests__", ".git"].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listar(p, acc);
    else if (/\.(ts|tsx)$/.test(e.name)) acc.push(p);
  }
  return acc;
}
const rel = (a: string) => path.relative(RAIZ, a).replace(/\\/g, "/");
const actions = [...listar(path.join(RAIZ, "lib")), ...listar(path.join(RAIZ, "app"))].filter((f) => /^\s*["']use server["']/.test(fs.readFileSync(f, "utf8")));

describe("nenhuma Server Action escapa do bloqueio", () => {
  it("só licenca/actions.ts e licenca/contrato-actions.ts (tela Assinatura do cliente) usam licenca: 'isento'; a administração da plataforma não depende de licença nenhuma", () => {
    const usam = actions.filter((f) => fs.readFileSync(f, "utf8").includes('licenca: "isento"')).map(rel).sort();
    expect(usam).toEqual(["lib/licenca/actions.ts", "lib/licenca/contrato-actions.ts"]);
    const plataforma = actions.filter((f) => rel(f).startsWith("lib/plataforma/"));
    expect(plataforma.length).toBeGreaterThan(0);
    for (const f of plataforma) expect(fs.readFileSync(f, "utf8"), rel(f)).not.toMatch(/licenca:\s*"/);
  });
  it("toda ação isenta da licença é da tela Assinatura (nada de PDV, caixa, estoque, vendas)", () => {
    for (const f of ["lib/licenca/actions.ts", "lib/licenca/contrato-actions.ts", "lib/plataforma/assinaturas-actions.ts", "lib/plataforma/contratos-actions.ts"]) {
      const fonte = fs.readFileSync(path.join(RAIZ, f), "utf8");
      expect(fonte).not.toMatch(/from "@\/services\/(vendas|caixa|estoque|produtos)/);
      expect(fonte).not.toMatch(/registrarVenda|lancarVendaNoCaixa|movimentacaoEstoque/);
    }
  });
  it("as ações administrativas da plataforma checam a sessão da PLATAFORMA antes de qualquer dado", () => {
    const fonte = fs.readFileSync(path.join(RAIZ, "lib/plataforma/assinaturas-actions.ts"), "utf8");
    const corpos = fonte.split(/export async function (\w+)/).slice(1);
    expect(corpos.length).toBeGreaterThanOrEqual(16); // 8 ações
    for (let i = 0; i < corpos.length; i += 2) {
      const corpo = corpos[i + 1];
      expect(corpo, corpos[i]).toContain("verificarAcessoPlataforma()");
      expect(corpo, corpos[i]).not.toMatch(/verificarAcesso\(/); // nada do guarda operacional
      expect(corpo.indexOf("verificarAcessoPlataforma("), corpos[i]).toBeLessThan(corpo.indexOf("try {"));
    }
  });
  it("as ações públicas (login/logout/recuperação) são exatamente as já conhecidas: nenhuma nova entrada sem guard", () => {
    const semGuard = actions.filter((f) => !/verificarAcesso(Plataforma)?\(/.test(fs.readFileSync(f, "utf8"))).map(rel);
    for (const f of semGuard) expect(f).toMatch(/^lib\/auth\/(ativacao|sessao)-actions\.ts$/);
  });
});
