import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COOKIE_PLATAFORMA,
  PLATAFORMA_ABSOLUTA_MS,
  PLATAFORMA_INATIVIDADE_MS,
  PLATAFORMA_RENOVAR_APOS_MS,
  destinoPlataformaSeguro,
  rotaApiDaPlataforma,
  rotaDaPlataforma,
  rotaPublicaDaPlataforma,
} from "../constantes";
import { COOKIE_SESSAO, SESSAO_ABSOLUTA_MS, SESSAO_INATIVIDADE_MS } from "@/lib/auth/constantes";
import { validarPoliticaSenhaPlataforma } from "../politica-senha";
import { LIMITE_PLATAFORMA_LOGIN_CONTA, LIMITE_PLATAFORMA_LOGIN_IP } from "../limites";
import { LIMITE_LOGIN_CONTA, LIMITE_LOGIN_IP } from "@/lib/auth/limitador";

const HORA = 60 * 60 * 1000;

describe("prazos da sessão da plataforma", () => {
  it("2 horas de inatividade e 8 horas de duração absoluta", () => {
    expect(PLATAFORMA_INATIVIDADE_MS).toBe(2 * HORA);
    expect(PLATAFORMA_ABSOLUTA_MS).toBe(8 * HORA);
    expect(PLATAFORMA_INATIVIDADE_MS).toBeLessThan(PLATAFORMA_ABSOLUTA_MS);
    expect(PLATAFORMA_RENOVAR_APOS_MS).toBe(5 * 60 * 1000);
  });
  it("são mais curtos que os da sessão operacional (nunca mais longos)", () => {
    expect(PLATAFORMA_INATIVIDADE_MS).toBeLessThan(SESSAO_INATIVIDADE_MS);
    expect(PLATAFORMA_ABSOLUTA_MS).toBeLessThan(SESSAO_ABSOLUTA_MS);
  });
});

describe("cookie da plataforma", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("é diferente do cookie operacional (um nunca autoriza o outro)", () => {
    expect(COOKIE_PLATAFORMA).not.toBe(COOKIE_SESSAO);
    expect(COOKIE_PLATAFORMA).toBe("plataforma"); // desenvolvimento/teste: sem o prefixo __Host-
  });

  it("em produção usa o prefixo __Host- (Secure, Path=/, sem Domain)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const m = await import("../constantes");
    expect(m.COOKIE_PLATAFORMA).toBe("__Host-plataforma");
    expect(m.EM_PRODUCAO).toBe(true);
    const operacional = await import("@/lib/auth/constantes");
    expect(operacional.COOKIE_SESSAO).toBe("__Host-sessao");
    expect(m.COOKIE_PLATAFORMA).not.toBe(operacional.COOKIE_SESSAO);
  });
});

describe("rotas da plataforma", () => {
  it("reconhece /plataforma e subcaminhos, e só eles", () => {
    for (const p of ["/plataforma", "/plataforma/", "/plataforma/login", "/plataforma/senha", "/plataforma/a/b"]) expect(rotaDaPlataforma(p), p).toBe(true);
    for (const p of ["/", "/login", "/plataformas", "/plataforma-x", "/assinatura/plataforma", "/api/plataforma", "/pdv"]) expect(rotaDaPlataforma(p), p).toBe(false);
  });
  it("a API da plataforma é /api/plataforma e subcaminhos", () => {
    expect(rotaApiDaPlataforma("/api/plataforma")).toBe(true);
    expect(rotaApiDaPlataforma("/api/plataforma/x")).toBe(true);
    expect(rotaApiDaPlataforma("/api/plataformas")).toBe(false);
    expect(rotaApiDaPlataforma("/api/webhooks/asaas")).toBe(false);
  });
  it("a única rota pública da plataforma é o login", () => {
    expect(rotaPublicaDaPlataforma("/plataforma/login")).toBe(true);
    expect(rotaPublicaDaPlataforma("/plataforma/login/")).toBe(true);
    for (const p of ["/plataforma", "/plataforma/senha", "/plataforma/login/x", "/login"]) expect(rotaPublicaDaPlataforma(p), p).toBe(false);
  });
});

describe("destinoPlataformaSeguro (sem open redirect e sem sair da plataforma)", () => {
  it("aceita caminhos da própria área", () => {
    expect(destinoPlataformaSeguro("/plataforma")).toBe("/plataforma");
    expect(destinoPlataformaSeguro("/plataforma/senha")).toBe("/plataforma/senha");
    expect(destinoPlataformaSeguro("/plataforma/senha?x=1")).toBe("/plataforma/senha?x=1");
  });
  it.each([
    undefined,
    null,
    "",
    "/",
    "/pdv",
    "/login",
    "/assinatura",
    "//evil.com",
    "/\\evil.com",
    "https://evil.com",
    "javascript:alert(1)",
    "/plataforma/login",
    "/plataforma/login?next=/x",
    "/plataforma\u0000x",
    "/plataforma\nx",
    "/plataformaX",
  ])("%j volta para o painel", (entrada) => {
    expect(destinoPlataformaSeguro(entrada as string | null | undefined)).toBe("/plataforma");
  });
});

describe("política de senha da plataforma", () => {
  it("exige pelo menos 14 caracteres", () => {
    expect(validarPoliticaSenhaPlataforma("Abcdef12345")).not.toEqual([]);
    expect(validarPoliticaSenhaPlataforma("Abcdef1234567")).not.toEqual([]); // 13
    expect(validarPoliticaSenhaPlataforma("Abcdef12345678")).toEqual([]); // 14
  });
  it("mantém as regras gerais (letras e números, sem repetição, sem o e-mail)", () => {
    expect(validarPoliticaSenhaPlataforma("somenteletrasaqui")).not.toEqual([]);
    expect(validarPoliticaSenhaPlataforma("12345678901234")).not.toEqual([]);
    expect(validarPoliticaSenhaPlataforma("aaaaaaaaaaaaaa1")).not.toEqual([]);
    expect(validarPoliticaSenhaPlataforma("admin-sysgc-2026-x", "admin-sysgc@sysgc.com.br")).not.toEqual([]);
  });
  it("recusa valores que não são texto", () => {
    expect(validarPoliticaSenhaPlataforma(undefined as unknown as string)).not.toEqual([]);
  });
});

describe("limites de tentativas da plataforma", () => {
  it("são mais duros que os do login operacional", () => {
    expect(LIMITE_PLATAFORMA_LOGIN_CONTA.limite).toBeLessThanOrEqual(LIMITE_LOGIN_CONTA.limite);
    expect(LIMITE_PLATAFORMA_LOGIN_IP.limite).toBeLessThan(LIMITE_LOGIN_IP.limite);
    expect(LIMITE_PLATAFORMA_LOGIN_CONTA.degrausMs[0]).toBeGreaterThan(LIMITE_LOGIN_CONTA.degrausMs[0]);
  });
});
