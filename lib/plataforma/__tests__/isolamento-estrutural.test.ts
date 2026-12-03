import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Rede de segurança ESTRUTURAL da separação entre a plataforma (SYSGC) e o lado operacional das conveniências.
 * Ler o código-fonte é deliberado: se alguém, no futuro, fizer a plataforma importar algo operacional (ou o contrário),
 * ou criar uma página/ação da plataforma sem o guarda próprio, estes testes quebram.
 */
const RAIZ = path.resolve(__dirname, "../../..");
const SEM = ["node_modules", ".next", "__tests__"];

function listar(dir: string, acumulado: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acumulado;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SEM.includes(e.name)) continue;
    const completo = path.join(dir, e.name);
    if (e.isDirectory()) listar(completo, acumulado);
    else if (/\.(ts|tsx)$/.test(e.name)) acumulado.push(completo);
  }
  return acumulado;
}
const rel = (a: string) => path.relative(RAIZ, a).replace(/\\/g, "/");
const ler = (a: string) => fs.readFileSync(a, "utf8");
/** Código sem comentários: as regras valem para imports e usos, não para texto explicativo. */
const semComentarios = (f: string) => f.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const lerRel = (r: string) => ler(path.join(RAIZ, r));

const PLATAFORMA = [
  ...listar(path.join(RAIZ, "lib/plataforma")),
  ...listar(path.join(RAIZ, "services/plataforma")),
  ...listar(path.join(RAIZ, "app/plataforma")),
  ...listar(path.join(RAIZ, "components/plataforma")),
];

describe("a área da plataforma não depende de nada operacional", () => {
  it("encontra os arquivos da plataforma", () => {
    expect(PLATAFORMA.length).toBeGreaterThanOrEqual(15);
  });

  it("não importa o guarda/sessão operacional, o layout do PDV nem serviços de vendas, estoque, caixa, produtos ou clientes", () => {
    const proibidos = [
      /from "@\/lib\/auth\/servidor"/,
      /from "@\/services\/auth\/sessao\.service"/,
      /from "@\/services\/auth\/auth\.service"/,
      /components\/layout\//,
      /AppShell|Sidebar/,
      /from "@\/services\/(vendas|caixa|estoque|produtos|clientes|funcionarios|fornecedores|categorias|contas-receber|dashboard|historico|relatorios|usuarios|backup|offline|catalogo)/,
      /from "@\/(hooks|components)\/(offline|pdv|vendas|caixa|estoque|produtos|clientes|pwa)/,
      /useOperadorTurno|SessaoProvider|GuardaSessao|SincronizacaoInicial|WorkerSincronizacao/,
    ];
    for (const arquivo of PLATAFORMA) {
      const fonte = semComentarios(ler(arquivo));
      for (const p of proibidos) expect(fonte, `${rel(arquivo)} casa ${p}`).not.toMatch(p);
    }
  });

  it("nenhum arquivo da plataforma lê as tabelas operacionais de sessão/usuário (única exceção: conferir se um e-mail já é de usuário operacional ao provisionar)", () => {
    for (const arquivo of PLATAFORMA) {
      const fonte = ler(arquivo);
      expect(fonte, rel(arquivo)).not.toMatch(/prisma\.sessao\b/);
      expect(fonte, rel(arquivo)).not.toMatch(/prisma\.tokenRecuperacao|prisma\.ativacaoInicial/);
      if (rel(arquivo) !== "services/plataforma/administradores.service.ts") expect(fonte, rel(arquivo)).not.toMatch(/prisma\.usuario\b/);
    }
    const prov = lerRel("services/plataforma/administradores.service.ts");
    expect(prov.match(/prisma\.usuario\b/g) ?? []).toHaveLength(1); // só a checagem de e-mail operacional
    expect(prov).toMatch(/prisma\.usuario\.findFirst\(\{ where: \{ email, ativo: true \}, select: \{ id: true \} \}\)/);
  });

  it("o painel não lê dados operacionais dos clientes (vendas, estoque, caixa, produtos, clientes, funcionários, usuários)", () => {
    const fontes = [...PLATAFORMA, path.join(RAIZ, "services/licenca/admin.service.ts")].map((a) => semComentarios(ler(a))).join("\n");
    expect(fontes).not.toMatch(/prisma\.(venda|itemVenda|produto|categoria|fornecedor|cliente|funcionario|caixa|movimentoCaixa|movimentacaoEstoque|contaReceber|recebimento)\b/);
    // admin.service não lê mais a tabela de usuários das conveniências
    expect(lerRel("services/licenca/admin.service.ts")).not.toMatch(/prisma\.usuario\b/);
  });
});

describe("o lado operacional não conhece a identidade da plataforma", () => {
  const OPERACIONAL = [
    ...listar(path.join(RAIZ, "lib/auth")),
    ...listar(path.join(RAIZ, "services/auth")),
    ...listar(path.join(RAIZ, "components/auth")),
    ...listar(path.join(RAIZ, "components/layout")),
    ...listar(path.join(RAIZ, "services/vendas")),
    ...listar(path.join(RAIZ, "services/caixa")),
  ];

  it("lib/auth, services/auth, components/auth e layout operacional nunca referenciam o cookie nem as tabelas da plataforma", () => {
    expect(OPERACIONAL.length).toBeGreaterThan(10);
    // ÚNICA exceção: services/auth/identidade.ts, que só pergunta "este e-mail é de administrador ATIVO da plataforma?" para RECUSAR
    // a identidade operacional (nunca lê sessão, cookie, senha nem auditoria da plataforma).
    for (const arquivo of OPERACIONAL) {
      const fonte = ler(arquivo);
      if (rel(arquivo) === "services/auth/identidade.ts") {
        expect(fonte).not.toMatch(/COOKIE_PLATAFORMA|sessaoPlataforma|auditoriaPlataforma|@\/lib\/plataforma|@\/services\/plataforma/);
        expect(fonte.match(/administradorPlataforma\./g) ?? []).toHaveLength(1);
        expect(fonte).toMatch(/administradorPlataforma\.findFirst\(\{ where: \{ email: e, ativo: true \}, select: \{ id: true \} \}\)/);
        continue;
      }
      expect(fonte, rel(arquivo)).not.toMatch(/COOKIE_PLATAFORMA|sessaoPlataforma|administradorPlataforma|auditoriaPlataforma|@\/lib\/plataforma|@\/services\/plataforma/);
    }
  });

  it("a tela Assinatura do cliente não carrega a flag nem o link da plataforma", () => {
    for (const r of ["app/assinatura/page.tsx", "components/assinatura/PainelAssinatura.tsx", "lib/licenca/actions.ts"]) {
      const fonte = lerRel(r);
      expect(fonte, r).not.toMatch(/ehPlataforma|ehAdminPlataforma|href="\/plataforma|href="\/assinatura\/plataforma/);
    }
  });

  it("o administrador da loja (papel admin) nunca é tratado como administrador da plataforma: não existe mais função que misture os dois", () => {
    const cfg = lerRel("lib/licenca/config.ts");
    expect(cfg).not.toContain("ehAdminPlataforma");
    expect(cfg).toContain("emailAutorizadoPlataforma");
  });
});

describe("toda entrada da plataforma tem guarda próprio no servidor", () => {
  it("toda página de app/plataforma (exceto o login) chama exigirPlataforma() e nenhuma usa guarda operacional", () => {
    const paginas = listar(path.join(RAIZ, "app/plataforma")).filter((a) => /[\\/]page\.tsx$/.test(a));
    expect(paginas.map(rel).sort()).toEqual(["app/plataforma/(painel)/page.tsx", "app/plataforma/(painel)/senha/page.tsx", "app/plataforma/login/page.tsx"]);
    for (const p of paginas) {
      const fonte = ler(p);
      expect(fonte, rel(p)).not.toMatch(/exigirSessao|exigirAdmin|verificarAcesso\(/);
      if (rel(p) !== "app/plataforma/login/page.tsx") expect(fonte, rel(p)).toMatch(/await exigirPlataforma\(\)/);
    }
  });

  it("o layout do painel também exige a sessão da plataforma (e a repete em cada página, pois layouts não são reavaliados na navegação)", () => {
    expect(lerRel("app/plataforma/(painel)/layout.tsx")).toMatch(/await exigirPlataforma\(\)/);
  });

  it("as Server Actions da plataforma só são públicas no login e no logout; o resto chama verificarAcessoPlataforma() antes de qualquer dado", () => {
    const actions = listar(path.join(RAIZ, "lib/plataforma")).filter((a) => /^\s*["']use server["']/.test(ler(a)));
    expect(actions.map(rel).sort()).toEqual(["lib/plataforma/adesao-actions.ts", "lib/plataforma/assinaturas-actions.ts", "lib/plataforma/contratos-actions.ts", "lib/plataforma/financeiro-actions.ts", "lib/plataforma/pendencias-actions.ts", "lib/plataforma/sessao-actions.ts"]);
    const publicas = new Set(["loginPlataformaAction", "logoutPlataformaAction"]);
    let total = 0;
    for (const arquivo of actions) {
      const partes = ler(arquivo).split(/export async function (\w+)/);
      for (let i = 1; i < partes.length; i += 2) {
        total++;
        if (publicas.has(partes[i])) continue;
        const corpo = partes[i + 1];
        expect(corpo, `${rel(arquivo)}:${partes[i]}`).toContain("verificarAcessoPlataforma()");
        expect(corpo.indexOf("verificarAcessoPlataforma()"), partes[i]).toBeLessThan(corpo.search(/await (?!verificarAcessoPlataforma)\w+\(/) === -1 ? Infinity : corpo.search(/await (?!verificarAcessoPlataforma)\w+\(/));
      }
    }
    expect(total).toBeGreaterThanOrEqual(27); // 8 administrativas + 5 de contratos + 8 financeiras + 3 de pendências + login + logout + troca de senha
  });

  it("não existe rota de API da plataforma sem guarda: hoje não há nenhuma (qualquer uma nova cai no filtro do middleware e precisa do guarda)", () => {
    const rotas = listar(path.join(RAIZ, "app/api")).filter((a) => /route\.ts$/.test(a)).map(rel);
    expect(rotas).toEqual(["app/api/webhooks/asaas/route.ts"]);
    expect(fs.existsSync(path.join(RAIZ, "app/api/plataforma"))).toBe(false);
  });
});

describe("cookie, middleware, layout raiz, cabeçalhos e service worker", () => {
  it("o cookie da plataforma é HttpOnly, SameSite=Strict, Path=/ e Secure em produção", () => {
    const fonte = lerRel("lib/plataforma/servidor.ts");
    const definir = fonte.slice(fonte.indexOf("export async function definirCookiePlataforma"), fonte.indexOf("export async function lerTokenDoCookiePlataforma"));
    expect(definir).toContain("httpOnly: true");
    expect(definir).toContain("secure: EM_PRODUCAO");
    expect(definir).toContain('sameSite: "strict"');
    expect(definir).toContain('path: "/"');
    expect(definir).not.toContain("domain");
    const limpar = fonte.slice(fonte.indexOf("export async function limparCookiePlataforma"));
    expect(limpar).toContain('sameSite: "strict"');
    expect(limpar).toContain("maxAge: 0");
  });

  it("o layout raiz resolve /plataforma ANTES de consultar a sessão operacional ou montar o layout do PDV", () => {
    const fonte = lerRel("app/layout.tsx");
    const ramo = fonte.indexOf("rotaDaPlataforma(");
    expect(ramo).toBeGreaterThan(0);
    expect(ramo).toBeLessThan(fonte.indexOf("await obterSessaoAtual()"));
    expect(ramo).toBeLessThan(fonte.indexOf("<AppShell"));
    expect(ramo).toBeLessThan(fonte.indexOf("estadoDaLicenca()"));
    const bloco = semComentarios(fonte.slice(ramo, fonte.indexOf("const sessao = await obterSessaoAtual()")));
    expect(bloco).not.toMatch(/AppShell|Sidebar|SincronizacaoInicial|WorkerSincronizacao|SincronizaLicencaLocal|AvisoLicenca|InstalarAppBotao|AtualizacaoDisponivel|IndicadorConexao|OperadorProvider|SessaoProvider/);
  });

  it("o layout da plataforma não importa nada operacional e marca a área como noindex", () => {
    const fonte = lerRel("app/plataforma/layout.tsx");
    expect(fonte).toContain("index: false");
    expect(semComentarios(fonte)).not.toMatch(/@\/lib\/auth|AppShell|Sidebar/);
  });

  it("o middleware separa os cookies e responde no-store na área da plataforma", () => {
    const fonte = lerRel("middleware.ts");
    expect(fonte).toContain("COOKIE_PLATAFORMA");
    expect(fonte).toMatch(/no-store/);
    // o ramo da plataforma vem antes das regras operacionais
    expect(fonte.indexOf("if (ehPlataforma) return protegerPlataforma")).toBeLessThan(fonte.indexOf("if (rotaPublica(pathname))"));
  });

  it("next.config aplica no-store, sem Referer e noindex a /plataforma e subcaminhos", () => {
    const fonte = lerRel("next.config.ts");
    const i = fonte.indexOf('source: "/plataforma/:path*"');
    expect(i).toBeGreaterThan(0);
    const bloco = fonte.slice(i, fonte.indexOf("}", fonte.indexOf("headers:", i) + 200));
    expect(bloco).toContain("no-store");
    expect(bloco).toContain("no-referrer");
    expect(bloco).toContain("noindex");
  });

  it("o service worker ignora /plataforma e /api/plataforma antes de qualquer estratégia de cache", () => {
    const fonte = lerRel("public/sw.js");
    const i = fonte.indexOf('url.pathname.startsWith("/plataforma/")');
    expect(i).toBeGreaterThan(0);
    expect(i).toBeLessThan(fonte.indexOf("estrategiaNetworkFirst(requisicao"));
    expect(fonte).not.toMatch(/PAGINAS_OFFLINE\s*=\s*\[[^\]]*plataforma/);
  });
});

describe("migration e modelo de dados", () => {
  const sql = lerRel("prisma/migrations/20260112000000_plataforma_identidade/migration.sql");
  it("é aditiva: só cria tabelas/índices/função/gatilho novos, sem tocar em nada existente", () => {
    expect(sql).not.toMatch(/\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s+"|INSERT\s+INTO)\b/i);
    expect(sql).not.toMatch(/ALTER TABLE\s+"?(usuarios|sessoes|vendas|produtos|clientes|caixas)/i);
    expect(sql).toMatch(/CREATE TABLE "administradores_plataforma"/);
    expect(sql).toMatch(/CREATE TABLE "sessoes_plataforma"/);
    expect(sql).toMatch(/CREATE TABLE "auditoria_plataforma"/);
  });
  it("não há chave estrangeira entre a identidade da plataforma e o lado operacional", () => {
    expect(sql).not.toMatch(/REFERENCES "?(usuarios|sessoes)"?/i);
  });
  it("a auditoria é somente de acréscimo (gatilho bloqueia UPDATE e DELETE)", () => {
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "auditoria_plataforma"/);
  });
  it("o e-mail do administrador é sempre minúsculo (CHECK)", () => {
    expect(sql).toMatch(/CHECK \("email" = lower\("email"\)\)/);
  });
});
