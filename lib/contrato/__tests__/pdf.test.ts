import { describe, expect, it } from "vitest";
import { caracteresNaoRepresentaveis, gerarPdfContrato, larguraTextoPdf, nomeArquivoContrato } from "../pdf";
import { contratoDaVersaoVigente } from "..";

/**
 * Leitor ESTRUTURAL mínimo, escrito aqui só para conferir o PDF gerado: valida a tabela xref (cada objeto no byte indicado),
 * conta as páginas e extrai cada linha de texto com a sua posição. (A conferência com um leitor externo independente foi feita
 * à parte com `pdftotext`; este teste a torna permanente e sem dependências.)
 */
interface LinhaLida {
  pagina: number;
  x: number;
  y: number;
  tamanho: number;
  negrito: boolean;
  texto: string;
}

const WIN_ANSI_ESPECIAIS: Record<number, string> = { 0x80: "€", 0x85: "…", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—" };

function decodificarLiteral(corpo: string): string {
  let saida = "";
  for (let i = 0; i < corpo.length; i++) {
    const c = corpo[i];
    if (c !== "\\") {
      saida += c;
      continue;
    }
    const n = corpo[++i];
    if (/[0-7]/.test(n)) {
      let oct = n;
      while (oct.length < 3 && /[0-7]/.test(corpo[i + 1] ?? "")) oct += corpo[++i];
      const cod = parseInt(oct, 8);
      saida += WIN_ANSI_ESPECIAIS[cod] ?? String.fromCharCode(cod);
    } else saida += n; // \\ \( \)
  }
  return saida;
}

function lerPdf(bytes: Uint8Array) {
  const pdf = Buffer.from(bytes).toString("latin1");
  expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
  expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);

  // startxref → tabela → cada objeto começa exatamente no byte informado
  const posStartxref = Number(/startxref\n(\d+)\n%%EOF/.exec(pdf)![1]);
  expect(pdf.slice(posStartxref, posStartxref + 4)).toBe("xref");
  const tabela = /xref\n0 (\d+)\n/.exec(pdf.slice(posStartxref))!;
  const total = Number(tabela[1]);
  const cab = posStartxref + tabela[0].length;
  const entradas = pdf.slice(cab, cab + total * 20);
  expect(entradas.length).toBe(total * 20);
  expect(entradas.slice(0, 20)).toBe("0000000000 65535 f \n");
  for (let n = 1; n < total; n++) {
    const e = entradas.slice(n * 20, n * 20 + 20);
    expect(e).toMatch(/^\d{10} 00000 n \n$/);
    const off = Number(e.slice(0, 10));
    expect(pdf.slice(off, off + `${n} 0 obj`.length), `objeto ${n}`).toBe(`${n} 0 obj`);
  }
  expect(new RegExp(`/Size ${total}\\b`).test(pdf)).toBe(true);

  const paginasDeclaradas = Number(/\/Type \/Pages \/Count (\d+)/.exec(pdf)![1]);
  const objetosPagina = (pdf.match(/\/Type \/Page \/Parent/g) ?? []).length;
  expect(objetosPagina).toBe(paginasDeclaradas);

  // cada fluxo de conteúdo → linhas
  const linhas: LinhaLida[] = [];
  const fluxos = [...pdf.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)];
  expect(fluxos.length).toBe(paginasDeclaradas);
  fluxos.forEach((f, idx) => {
    expect(Number(f[1])).toBe(f[2].length); // /Length confere com o conteúdo
    for (const m of f[2].matchAll(/BT \/(F[12]) ([\d.]+) Tf 1 0 0 1 ([\d.]+) ([\d.]+) Tm \((.*)\) Tj ET/g)) {
      linhas.push({ pagina: idx + 1, negrito: m[1] === "F2", tamanho: Number(m[2]), x: Number(m[3]), y: Number(m[4]), texto: decodificarLiteral(m[5]) });
    }
  });
  return { pdf, paginas: paginasDeclaradas, linhas };
}

const TIT = "Contrato SYSGC - versao 1.0.0 - Plano A";
const ROD = "Contrato abc - versao 1.0.0 - SHA-256 0123456789abcdef";
const contrato = contratoDaVersaoVigente({ plano: { codigo: "MENSAL", valorMensalCentavos: 14900 }, contratante: { nome: "Conveniência União Ltda — Filial São João", documento: "11222333000181", email: "loja@exemplo.com" }, dataContratacao: "2026-03-04" });
const gerar = (texto = contrato.texto) => gerarPdfContrato({ texto, titulo: TIT, rodape: ROD, dataCriacao: "2026-03-04" });
const corpo = (linhas: LinhaLida[]) => linhas.filter((l) => l.y > 66 && l.y < 800); // fora cabeçalho (y≈804) e rodapé (y≈34)

describe("PDF do contrato: estrutura válida", () => {
  const lido = lerPdf(gerar());

  it("é um PDF 1.4 bem formado: xref confere, /Length confere, páginas declaradas = páginas existentes", () => {
    expect(lido.paginas).toBeGreaterThanOrEqual(4);
    expect(lido.pdf).toContain("/BaseFont /Helvetica ");
    expect(lido.pdf).toContain("/Encoding /WinAnsiEncoding");
    expect(lido.pdf).toContain("/MediaBox [0 0 595 842]"); // A4
  });

  it("tem metadados identificando o documento (título e produtor), e a data só se informada", () => {
    expect(lido.pdf).toContain(`/Title (${TIT})`);
    expect(lido.pdf).toContain("/Producer (SYSGC)");
    expect(lido.pdf).toContain("/CreationDate (D:20260304000000-03'00')");
    const semData = Buffer.from(gerarPdfContrato({ texto: "Olá", titulo: "t", rodape: "r" })).toString("latin1");
    expect(semData).not.toContain("/CreationDate");
  });

  it("é determinístico: mesmo texto e metadados, mesmos bytes", () => {
    expect(Buffer.from(gerar()).equals(Buffer.from(gerar()))).toBe(true);
  });
});

describe("PDF do contrato: conteúdo idêntico ao texto aceito, sem corte", () => {
  const lido = lerPdf(gerar());
  const normaliza = (s: string) => s.replace(/\s+/g, " ").trim();

  it("o texto extraído do PDF é EXATAMENTE o contrato (todas as cláusulas, na ordem, sem omissões)", () => {
    const extraido = normaliza(corpo(lido.linhas).map((l) => l.texto).join(" "));
    expect(extraido).toBe(normaliza(contrato.texto));
  });

  it("todas as 15 cláusulas e o fim do contrato aparecem", () => {
    const extraido = corpo(lido.linhas).map((l) => l.texto).join("\n");
    for (let n = 1; n <= 15; n++) expect(extraido).toMatch(new RegExp(`CLÁUSULA ${n} — `));
    expect(extraido).toContain("Fim do contrato — versão 1.0.0.");
    expect(extraido).toContain("Comarca de Tabapuã");
    expect(extraido).toContain("antecedência mínima de 60 (sessenta) dias");
  });

  it("acentos, travessões e símbolos saem corretos (WinAnsi), sem '?' no lugar de caracteres do contrato", () => {
    expect(caracteresNaoRepresentaveis(contrato.texto)).toEqual([]);
    const extraido = corpo(lido.linhas).map((l) => l.texto).join("\n");
    expect(extraido).toContain("Conveniência União Ltda — Filial São João");
    expect(extraido).not.toContain("?");
  });

  it("nenhuma linha passa da margem direita nem sai da margem esquerda (nada de texto cortado)", () => {
    for (const l of corpo(lido.linhas)) {
      expect(l.x, l.texto).toBeGreaterThanOrEqual(56 - 0.01);
      expect(l.x + larguraTextoPdf(l.texto, l.tamanho, l.negrito), l.texto).toBeLessThanOrEqual(595 - 56 + 0.5);
    }
  });

  it("nenhuma linha invade a área do cabeçalho ou do rodapé, e as linhas de uma página não se sobrepõem", () => {
    for (let p = 1; p <= lido.paginas; p++) {
      const ys = lido.linhas.filter((l) => l.pagina === p && l.y > 66 && l.y < 800).map((l) => l.y);
      expect(ys.length).toBeGreaterThan(0);
      expect(Math.min(...ys), `página ${p}`).toBeGreaterThanOrEqual(60);
      expect(Math.max(...ys), `página ${p}`).toBeLessThanOrEqual(842 - 64);
      for (let i = 1; i < ys.length; i++) expect(ys[i - 1] - ys[i], `página ${p}, linha ${i}`).toBeGreaterThanOrEqual(10.5);
    }
  });

  it("títulos de cláusula ficam em negrito e nunca sozinhos no pé da página", () => {
    const porPagina = (p: number) => corpo(lido.linhas.filter((l) => l.pagina === p));
    for (let p = 1; p <= lido.paginas; p++) {
      const ls = porPagina(p);
      const ultimas = ls.slice(-2);
      expect(ultimas.length === 2 && ultimas.every((l) => l.negrito), `página ${p}`).toBe(false);
      const ult = ls[ls.length - 1];
      if (ult) expect(/^CL[ÁA]USULA \d+ — /.test(ult.texto) && ult.negrito, `título órfão na página ${p}`).toBe(false);
    }
    expect(lido.linhas.filter((l) => l.negrito && /^CL[ÁA]USULA/.test(l.texto)).length).toBeGreaterThanOrEqual(15);
  });
});

describe("PDF do contrato: paginação e identificação em TODAS as páginas", () => {
  const lido = lerPdf(gerar());

  it("cabeçalho com o título e rodapé com a identificação e 'Página n de N' em cada página", () => {
    for (let p = 1; p <= lido.paginas; p++) {
      const topo = lido.linhas.filter((l) => l.pagina === p && l.y > 800).map((l) => l.texto).join(" ");
      expect(topo).toBe(TIT);
      const pe = lido.linhas.filter((l) => l.pagina === p && l.y < 45).map((l) => l.texto).join(" ");
      expect(pe).toBe(`${ROD} - Pagina ${p} de ${lido.paginas}`);
    }
  });

  it("a identificação do rodapé cabe na página (id, versão e hash não são cortados)", () => {
    const longo = "Contrato 11111111-2222-3333-4444-555555555555 - versao 1.0.0 - aceito em 04/03/2026 - SHA-256 0123456789abcdef0123456789abcdef";
    const titLongo = "Contrato SYSGC - versao 1.0.0 - Plano B — Anual com Recorrência Contínua - PREVIA (ainda nao aceito) - texto bem comprido para exigir quebra";
    const l = lerPdf(gerarPdfContrato({ texto: "Texto", titulo: titLongo, rodape: longo }));
    const pe = l.linhas.filter((x) => x.y < 45);
    expect(pe.length).toBeGreaterThanOrEqual(2); // quebrado em mais de uma linha
    for (const x of [...pe, ...l.linhas.filter((y) => y.y > 800)]) {
      expect(x.x + larguraTextoPdf(x.texto, x.tamanho, false), x.texto).toBeLessThanOrEqual(595 - 56 + 0.5);
      expect(x.y).toBeGreaterThan(10);
      expect(x.y).toBeLessThan(836);
    }
    expect(pe.map((x) => x.texto).join(" ")).toBe(`${longo} - Pagina 1 de 1`); // nada cortado
    expect(l.linhas.filter((y) => y.y > 800).map((x) => x.texto).join(" ")).toBe(titLongo);
  });

  it("um texto curto gera 1 página; um texto longo, várias, numeradas de 1 a N", () => {
    expect(lerPdf(gerarPdfContrato({ texto: "Contrato\nLinha", titulo: TIT, rodape: ROD })).paginas).toBe(1);
    const muito = Array.from({ length: 400 }, (_, i) => `${i + 1}.1 ${"palavra ".repeat(12)}`).join("\n");
    const l = lerPdf(gerarPdfContrato({ texto: `Título\n${muito}`, titulo: TIT, rodape: ROD }));
    expect(l.paginas).toBeGreaterThanOrEqual(8);
    const numeros = Array.from({ length: l.paginas }, (_, i) => l.linhas.filter((x) => x.pagina === i + 1 && x.y < 45).map((x) => x.texto).join(" ").match(/Pagina (\d+) de (\d+)/)!.slice(1, 3).join("/"));
    expect(numeros).toEqual(Array.from({ length: l.paginas }, (_, i) => `${i + 1}/${l.paginas}`));
  });
});

describe("PDF do contrato: casos de borda", () => {
  it("palavras gigantes (e-mail enorme) são quebradas por caractere em vez de estourar a margem; nada se perde", () => {
    const gigante = "a".repeat(300);
    const l = lerPdf(gerarPdfContrato({ texto: `Título\nE-mail: ${gigante}@exemplo.com fim`, titulo: TIT, rodape: ROD }));
    const ls = corpo(l.linhas);
    for (const x of ls) expect(x.x + larguraTextoPdf(x.texto, x.tamanho, x.negrito)).toBeLessThanOrEqual(595 - 56 + 0.5);
    expect(ls.map((x) => x.texto).join("").replace(/\s/g, "")).toContain(`E-mail:${gigante}@exemplo.com`.replace(/\s/g, ""));
    expect(ls.length).toBeGreaterThan(3);
  });

  it("parênteses, barras invertidas e aspas do texto não quebram a sintaxe do PDF (são escapados)", () => {
    const texto = "Título\nCláusula (a) com \\barra\\ e (parênteses (aninhados)) e \"aspas\" e 'apóstrofo'";
    const l = lerPdf(gerarPdfContrato({ texto, titulo: "T (x)", rodape: "R \\ )" }));
    expect(corpo(l.linhas)[1].texto).toBe("Cláusula (a) com \\barra\\ e (parênteses (aninhados)) e \"aspas\" e 'apóstrofo'");
  });

  it("caracteres que a fonte não representa são DETECTADOS (para o contrato ser sinalizado, não adulterado em silêncio)", () => {
    expect(caracteresNaoRepresentaveis("Loja Ñandú — São João “ok”")).toEqual([]);
    expect(caracteresNaoRepresentaveis("Łukasz")).toContain("Ł");
    expect(caracteresNaoRepresentaveis("株式会社")).toHaveLength(4);
  });

  it("texto vazio não gera PDF inválido", () => {
    const l = lerPdf(gerarPdfContrato({ texto: "", titulo: TIT, rodape: ROD }));
    expect(l.paginas).toBe(1);
  });

  it("nome de arquivo seguro e identificável (versão, plano e início do id)", () => {
    expect(nomeArquivoContrato({ versao: "1.0.0", plano: "ANUAL", aceiteId: "11111111-2222-3333-4444-555555555555" })).toBe("contrato-sysgc-v1.0.0-plano-anual-11111111.pdf");
    const hostil = nomeArquivoContrato({ versao: "../../x", plano: "A B/..\\C", aceiteId: "id com espaço" });
    expect(hostil).toMatch(/^[A-Za-z0-9._-]+\.pdf$/);
    expect(hostil).not.toContain("..\\");
    expect(hostil).not.toContain("/");
  });
});
