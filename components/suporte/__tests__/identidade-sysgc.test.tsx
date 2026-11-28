import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";

const ambiente = vi.hoisted(() => ({ papel: "operador" as "operador" | "admin", pathname: "/pdv", exigirSessao: vi.fn() }));

vi.mock("next/link", () => ({
  default: ({ href, children, ...resto }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(resto as object)}>
      {children as never}
    </a>
  ),
}));
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}));
vi.mock("next/navigation", () => ({ usePathname: () => ambiente.pathname }));
vi.mock("@/components/auth/SessaoProvider", () => ({
  useSessao: () => ({ usuario: { nome: "Fulano", papel: ambiente.papel } }),
}));
vi.mock("@/components/auth/BotaoSair", () => ({ BotaoSair: () => null }));
vi.mock("@/components/vendas/IndicadorRevisao", () => ({ IndicadorRevisao: () => null }));
vi.mock("@/lib/auth/servidor", () => ({ exigirSessao: ambiente.exigirSessao }));

import { Sidebar } from "@/components/layout/Sidebar";
import { PaginaSuporte } from "@/components/suporte/PaginaSuporte";
import SuportePage from "@/app/suporte/page";
import { SYSGC } from "@/lib/sysgc";

const raiz = path.resolve(__dirname, "../../..");
const menu = (colapsada = false) =>
  renderToStaticMarkup(<Sidebar colapsada={colapsada} onToggleColapsar={() => {}} abertaMobile={false} onFecharMobile={() => {}} />);

beforeEach(() => {
  ambiente.papel = "operador";
  ambiente.pathname = "/pdv";
  ambiente.exigirSessao.mockReset();
});

describe("menu lateral — Suporte e contato", () => {
  it("aparece para operador e para administrador, apontando para /suporte", () => {
    for (const papel of ["operador", "admin"] as const) {
      ambiente.papel = papel;
      const html = menu();
      expect(html).toContain("Suporte e contato");
      expect(html).toMatch(/<a href="\/suporte"[^>]*>[^]*?Suporte e contato/);
    }
  });

  it("não altera a navegação existente: itens de operador e de administrador continuam onde estavam", () => {
    const operador = menu();
    for (const t of ["Venda", "Caixa", "Estoque", "Contas a Receber", "Produtos", "Relatórios", "Sincronização"]) expect(operador).toContain(t);
    expect(operador).not.toContain("Usuários");
    expect(operador).not.toContain("Backup");
    ambiente.papel = "admin";
    const admin = menu();
    for (const t of ["Usuários", "Backup", "Vendas em revisão", "Caixas (histórico)"]) expect(admin).toContain(t);
  });

  it("marca o item como ativo na própria página de suporte", () => {
    ambiente.pathname = "/suporte";
    expect(menu()).toMatch(/bg-sky-100[^"]*"[^>]*>(?:<svg[^]*?<\/svg>)Suporte e contato/);
  });
});

describe("rodapé do menu — identidade SYSGC", () => {
  it("'Desenvolvido por SYSGC' com a logo compacta oficial; nada da identidade antiga", () => {
    const html = menu();
    expect(html).toContain("Desenvolvido por");
    expect(html).toContain(">SYSGC<");
    expect(html).toContain(`src="${SYSGC.logos.compact}"`);
    expect(html).not.toContain("GC-Sys");
    expect(html).not.toContain("gc-sys");
  });

  it("o bloco do rodapé é um link para a página de suporte", () => {
    expect(menu()).toMatch(/<a href="\/suporte"[^>]*aria-label="Desenvolvido por SYSGC — Suporte e contato"/);
  });

  it("menu recolhido: só a logo (o texto some, o link e o rótulo acessível permanecem)", () => {
    const html = menu(true);
    expect(html).toContain(`src="${SYSGC.logos.compact}"`);
    expect(html).not.toContain("Desenvolvido por</span>");
    expect(html).toContain('aria-label="Desenvolvido por SYSGC — Suporte e contato"');
  });

  it("a logo é exibida sem distorção: altura fixa, largura automática", () => {
    expect(menu()).toMatch(/<img[^>]*class="[^"]*\bw-auto\b[^"]*\bh-6\b[^"]*"/);
  });
});

describe("página Suporte e contato", () => {
  const html = renderToStaticMarkup(<PaginaSuporte />);

  it("traz logo, nome, texto institucional e descrição", () => {
    expect(html).toContain("Suporte e contato");
    expect(html).toContain(`src="${SYSGC.logos.full}"`);
    expect(html).toContain("<h2");
    expect(html).toContain("SYSGC");
    expect(html).toContain("Desenvolvimento de sistemas e soluções tecnológicas");
    expect(html).toContain("responsável pelo desenvolvimento e pelo suporte tecnológico");
  });

  it("usa os contatos oficiais do SaaS Têxtil (WhatsApp, telefone, e-mail, site)", () => {
    expect(html).toContain('href="https://wa.me/5517997399869"');
    expect(html).toContain('href="tel:+5517997399869"');
    expect(html).toContain('href="mailto:suporte.sysgc@gmail.com"');
    expect(html).toContain('href="https://www.sysgc.com.br"');
    expect(html).toContain("+55 17 99739-9869");
    expect(html).toContain("suporte.sysgc@gmail.com");
    expect(html).toContain("www.sysgc.com.br");
  });

  it("o e-mail só pode quebrar de linha antes do @ (nunca no meio do domínio)", () => {
    expect(html).toContain("suporte.sysgc<wbr/>@gmail.com");
  });

  it("links externos abrem em nova aba com rel seguro; tel: e mailto: não", () => {
    const link = (href: string) => html.match(new RegExp(`<a [^>]*href="${href.replace(/[+.]/g, "\\$&")}"[^>]*>`))![0];
    for (const h of ["https://wa.me/5517997399869", "https://www.sysgc.com.br"]) {
      expect(link(h)).toContain('target="_blank"');
      expect(link(h)).toContain('rel="noopener noreferrer"');
    }
    for (const h of ["tel:+5517997399869", "mailto:suporte.sysgc@gmail.com"]) expect(link(h)).not.toContain("target=");
  });

  it("responsiva: página de uma coluna no celular, grade de 2 colunas a partir de sm; alvos de toque ≥ 64px; sem largura fixa", () => {
    expect(html).toContain("sm:grid-cols-2");
    expect(html).toContain("min-h-16");
    expect(html).toContain("break-words");
    expect(html).toContain("max-w-2xl");
    expect(html).not.toMatch(/style="[^"]*width:\s*\d+px/);
  });

  it("não expõe dado nenhum do negócio e exige sessão (mesma proteção das demais telas)", async () => {
    ambiente.exigirSessao.mockResolvedValue(undefined);
    const elemento = await SuportePage();
    expect(ambiente.exigirSessao).toHaveBeenCalledTimes(1);
    expect(renderToStaticMarkup(elemento)).toContain("Suporte e contato");

    ambiente.exigirSessao.mockRejectedValue(new Error("REDIRECT:/login"));
    await expect(SuportePage()).rejects.toThrow(/REDIRECT:\/login/);
  });
});

describe("arquivos de logo", () => {
  const lerPng = (rel: string) => {
    const b = readFileSync(path.join(raiz, "public", rel));
    return { assinatura: b.subarray(0, 8).toString("hex"), largura: b.readUInt32BE(16), altura: b.readUInt32BE(20), tipoCor: b[25], bytes: b.length };
  };

  it.each([SYSGC.logos.compact, SYSGC.logos.full])("%s é o PNG oficial 1254×1254 (RGB), sem redimensionar nem recortar", (rel) => {
    const png = lerPng(rel);
    expect(png.assinatura).toBe("89504e470d0a1a0a");
    expect([png.largura, png.altura]).toEqual([1254, 1254]);
    expect(png.tipoCor).toBe(2);
    expect(png.bytes).toBeGreaterThan(1_000_000); // arquivo original, não uma versão reduzida
  });

  it("as logos ficam em /logos/, pasta liberada do filtro de login (só imagens da marca)", () => {
    const middleware = readFileSync(path.join(raiz, "middleware.ts"), "utf8");
    expect(SYSGC.logos.compact.startsWith("/logos/")).toBe(true);
    expect(middleware).toContain("logos/");
  });
});
