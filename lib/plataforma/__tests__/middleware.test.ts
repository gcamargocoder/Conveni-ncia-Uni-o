import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { COOKIE_SESSAO } from "@/lib/auth/constantes";
import { COOKIE_PLATAFORMA } from "@/lib/plataforma/constantes";

/**
 * O middleware é só o PRIMEIRO filtro (Edge, sem banco). Aqui se prova a separação dos cookies: o operacional nunca abre a
 * área da plataforma e o da plataforma nunca abre a área operacional. A validação real é do servidor (testada à parte).
 */
function pedir(caminho: string, opcoes: { cookies?: Record<string, string>; metodo?: string; cabecalhos?: Record<string, string> } = {}) {
  const cookie = Object.entries(opcoes.cookies ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  return middleware(
    new NextRequest(new URL(caminho, "http://localhost"), {
      method: opcoes.metodo ?? "GET",
      headers: { ...(cookie ? { cookie } : {}), ...(opcoes.cabecalhos ?? {}) },
    })
  );
}
const passou = (r: Response) => r.headers.get("x-middleware-next") === "1";
const destino = (r: Response) => (r.headers.get("location") ? new URL(r.headers.get("location")!).pathname + new URL(r.headers.get("location")!).search : null);

const OPERACIONAL = { [COOKIE_SESSAO]: "token-operacional" };
const PLATAFORMA = { [COOKIE_PLATAFORMA]: "token-plataforma" };

describe("middleware: área da plataforma", () => {
  it("sem nenhum cookie, /plataforma vai para /plataforma/login (e subcaminhos levam o destino)", () => {
    const r = pedir("/plataforma");
    expect(r.status).toBe(307);
    expect(destino(r)).toBe("/plataforma/login");
    const r2 = pedir("/plataforma/senha");
    expect(destino(r2)).toBe("/plataforma/login?next=%2Fplataforma%2Fsenha");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("com cookie da plataforma, passa (a validação real é do servidor) e a resposta é no-store", () => {
    for (const p of ["/plataforma", "/plataforma/senha"]) {
      const r = pedir(p, { cookies: PLATAFORMA });
      expect(passou(r), p).toBe(true);
      expect(r.headers.get("cache-control"), p).toBe("no-store");
    }
  });

  it("o cookie OPERACIONAL não abre a plataforma: 404 (a área não existe para o lado operacional)", () => {
    for (const p of ["/plataforma", "/plataforma/senha", "/plataforma/qualquer"]) {
      const r = pedir(p, { cookies: OPERACIONAL });
      expect(r.status, p).toBe(404);
      expect(passou(r), p).toBe(false);
      expect(r.headers.get("cache-control"), p).toBe("no-store");
    }
  });

  it("o cookie operacional copiado para o nome do cookie da plataforma continua passando só até o servidor, que o recusa (ver testes de integração)", () => {
    // o middleware não valida token; o que impede o acesso é o guarda do servidor contra a tabela sessoes_plataforma
    expect(passou(pedir("/plataforma", { cookies: { [COOKIE_PLATAFORMA]: "token-operacional" } }))).toBe(true);
  });

  it("/plataforma/login é público, com ou sem cookies", () => {
    expect(passou(pedir("/plataforma/login"))).toBe(true);
    expect(passou(pedir("/plataforma/login", { cookies: OPERACIONAL }))).toBe(true);
    expect(pedir("/plataforma/login").headers.get("cache-control")).toBe("no-store");
  });

  it("API da plataforma: 401 JSON sem o cookie da plataforma — inclusive com cookie operacional", async () => {
    for (const cookies of [undefined, OPERACIONAL]) {
      const r = pedir("/api/plataforma/dados", { cookies });
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ erro: "Não autenticado." });
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    expect(passou(pedir("/api/plataforma/dados", { cookies: PLATAFORMA }))).toBe(true);
  });

  it("Server Action (POST + next-action) passa sem cookie: ela mesma recusa, com resultado estruturado", () => {
    const r = pedir("/plataforma", { metodo: "POST", cabecalhos: { "next-action": "abc" } });
    expect(passou(r)).toBe(true);
  });

  it("o cabeçalho next-action forjado em GET não abre nada", () => {
    const r = pedir("/plataforma", { cabecalhos: { "next-action": "abc" } });
    expect(passou(r)).toBe(false);
    expect(r.status).toBe(307);
  });

  it("não aceita variações de caminho para escapar da barreira", () => {
    for (const p of ["/plataforma/", "/plataforma/./senha", "/plataforma/%2e/senha"]) {
      const r = pedir(p);
      expect(passou(r), p).toBe(false);
    }
  });
});

describe("middleware: o cookie da plataforma não abre a área operacional", () => {
  it("só com o cookie da plataforma, as rotas operacionais vão para /login", () => {
    for (const p of ["/", "/pdv", "/estoque", "/assinatura", "/usuarios", "/backup"]) {
      const r = pedir(p, { cookies: PLATAFORMA });
      expect(passou(r), p).toBe(false);
      expect(r.status, p).toBe(307);
      expect(destino(r)!.startsWith("/login"), p).toBe(true);
    }
  });
  it("APIs operacionais respondem 401 só com o cookie da plataforma", async () => {
    const r = pedir("/api/qualquer", { cookies: PLATAFORMA });
    expect(r.status).toBe(401);
  });
  it("com o cookie operacional, as rotas operacionais continuam passando (sem regressão)", () => {
    for (const p of ["/pdv", "/estoque", "/assinatura"]) expect(passou(pedir(p, { cookies: OPERACIONAL })), p).toBe(true);
  });
  it("as rotas públicas operacionais e o webhook do Asaas continuam como antes", () => {
    for (const p of ["/login", "/recuperar-senha", "/api/webhooks/asaas"]) expect(passou(pedir(p)), p).toBe(true);
  });
  it("respostas operacionais NÃO ganham o no-store da plataforma (comportamento anterior preservado)", () => {
    expect(pedir("/pdv", { cookies: OPERACIONAL }).headers.get("cache-control")).toBeNull();
  });
});
