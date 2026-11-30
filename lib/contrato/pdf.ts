/**
 * Gerador de PDF do contrato, SEM dependências externas e sem rede. Recebe o texto EXATO que foi aceito (o gravado no banco)
 * e o diagrama em páginas A4 numeradas, com identificação no cabeçalho e no rodapé. Não reescreve nem resume nada: cada
 * linha do texto vira uma ou mais linhas do PDF (quebra por palavra; palavra maior que a linha é quebrada por caractere, então
 * nada é cortado nem sai da margem).
 *
 * Fonte padrão Helvetica/Helvetica-Bold (WinAnsi) — não precisa embutir fonte. A largura dos caracteres vem da tabela AFM
 * da Helvetica (negrito medido com folga), para as quebras de linha serem corretas. Saída determinística: o mesmo texto e os
 * mesmos metadados produzem exatamente os mesmos bytes.
 */

const LARGURAS_ASCII = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, // 32-47
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, // 48-63
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, // 64-79
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, // 80-95
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, // 96-111
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, // 112-126
];

/** Caracteres tipográficos que existem na WinAnsi fora da faixa Latin-1 (código na página de caracteres → largura). */
const ESPECIAIS: Record<string, { cod: number; larg: number }> = {
  "–": { cod: 0x96, larg: 556 },
  "—": { cod: 0x97, larg: 1000 },
  "‘": { cod: 0x91, larg: 222 },
  "’": { cod: 0x92, larg: 222 },
  "“": { cod: 0x93, larg: 333 },
  "”": { cod: 0x94, larg: 333 },
  "•": { cod: 0x95, larg: 350 },
  "…": { cod: 0x85, larg: 1000 },
  "€": { cod: 0x80, larg: 556 },
};

const FATOR_NEGRITO = 1.1;

const semAcento = (c: string) => c.normalize("NFD").replace(/\p{M}/gu, "");

interface Glifo {
  /** Byte na codificação WinAnsi; 0x3f ("?") quando o caractere não existe nela. */
  cod: number;
  larg: number;
  perdido: boolean;
}

function glifo(c: string): Glifo {
  const cp = c.codePointAt(0)!;
  if (cp >= 32 && cp <= 126) return { cod: cp, larg: LARGURAS_ASCII[cp - 32], perdido: false };
  if (ESPECIAIS[c]) return { cod: ESPECIAIS[c].cod, larg: ESPECIAIS[c].larg, perdido: false };
  if (cp >= 0xa0 && cp <= 0xff) {
    // Latin-1: mesma posição na WinAnsi. Largura = a da letra sem acento (Helvetica mantém a largura da base).
    const base = semAcento(c);
    const b = base.length === 1 && base.charCodeAt(0) >= 32 && base.charCodeAt(0) <= 126 ? LARGURAS_ASCII[base.charCodeAt(0) - 32] : 556;
    const larg = c === "Æ" ? 1000 : c === "æ" ? 889 : c === "ß" ? 611 : c === "×" || c === "÷" ? 584 : c === "ª" ? 370 : c === "º" ? 365 : c === "°" ? 400 : c === "§" ? 556 : c === "©" ? 737 : c === " " ? 278 : b;
    return { cod: cp, larg, perdido: false };
  }
  const base = semAcento(c);
  if (base !== c && base.length === 1 && base.charCodeAt(0) >= 32 && base.charCodeAt(0) <= 126) return { cod: base.charCodeAt(0), larg: LARGURAS_ASCII[base.charCodeAt(0) - 32], perdido: true };
  return { cod: 0x3f, larg: 556, perdido: true };
}

/** Há algum caractere do texto que a fonte do PDF não representa fielmente? (nomes com alfabetos fora do latino, por exemplo) */
export function caracteresNaoRepresentaveis(texto: string): string[] {
  const ruins = new Set<string>();
  for (const c of texto) if (c !== "\n" && glifo(c).perdido) ruins.add(c);
  return [...ruins];
}

const largura = (t: string, tamanho: number, negrito: boolean): number => {
  let w = 0;
  for (const c of t) w += glifo(c).larg;
  return (w * tamanho * (negrito ? FATOR_NEGRITO : 1)) / 1000;
};

/** Largura (em pontos) de um texto na fonte do PDF. Exposta para os testes conferirem que nenhuma linha passa da margem. */
export const larguraTextoPdf = largura;

/** String literal PDF só com ASCII (bytes altos viram escapes octais), com \\ ( ) escapados. */
function literal(t: string): string {
  let s = "";
  for (const c of t) {
    const g = c === "\t" ? { cod: 32 } : glifo(c);
    const cod = g.cod;
    if (cod === 0x5c || cod === 0x28 || cod === 0x29) s += "\\" + String.fromCharCode(cod);
    else if (cod >= 32 && cod <= 126) s += String.fromCharCode(cod);
    else s += "\\" + cod.toString(8).padStart(3, "0");
  }
  return `(${s})`;
}

export interface EntradaPdf {
  /** Texto integral e exato do contrato (como gravado). */
  texto: string;
  /** Título do documento (metadados do PDF e cabeçalho de cada página). */
  titulo: string;
  /** Linha de identificação repetida no rodapé de todas as páginas (contrato, versão, impressão digital...). */
  rodape: string;
  /** Data de criação para os metadados (AAAA-MM-DD). Opcional; sem ela o PDF não leva data (saída 100% determinística). */
  dataCriacao?: string;
}

const A4 = { w: 595, h: 842 };
const MARGEM = { esq: 56, dir: 56, topo: 70, base: 64 };
const TAM = 10;
const ENTRELINHA = 14;
const TAM_TITULO = 13;
const TAM_SECAO = 10.5;
const RECUO_ITEM = 24;

interface LinhaPos {
  texto: string;
  x: number;
  /** posição vertical absoluta (linha de base) na página */
  y: number;
  tamanho: number;
  negrito: boolean;
}

const ehSecao = (l: string) => /^CL[ÁA]USULA \d+ — /.test(l) || l === "CONTRATANTE" || l === "PLANO CONTRATADO";

/** Quebra um parágrafo em linhas que cabem em `max` pontos. Palavra maior que a linha é quebrada por caractere. */
function quebrar(par: string, max: number, tamanho: number, negrito: boolean): string[] {
  const palavras = par.split(" ");
  const linhas: string[] = [];
  let atual = "";
  const cabe = (t: string) => largura(t, tamanho, negrito) <= max;
  for (const p of palavras) {
    let palavra = p;
    if (!cabe(palavra)) {
      if (atual) {
        linhas.push(atual);
        atual = "";
      }
      let pedaco = "";
      for (const c of palavra) {
        if (!cabe(pedaco + c) && pedaco) {
          linhas.push(pedaco);
          pedaco = "";
        }
        pedaco += c;
      }
      atual = pedaco;
      continue;
    }
    const tentativa = atual ? `${atual} ${palavra}` : palavra;
    if (cabe(tentativa)) atual = tentativa;
    else {
      linhas.push(atual);
      atual = palavra;
    }
  }
  if (atual || linhas.length === 0) linhas.push(atual);
  return linhas;
}

function diagramar(texto: string): LinhaPos[][] {
  const util = A4.w - MARGEM.esq - MARGEM.dir;
  const paginas: LinhaPos[][] = [[]];
  let y = A4.h - MARGEM.topo;
  const nova = () => {
    paginas.push([]);
    y = A4.h - MARGEM.topo;
  };
  /**
   * Coloca uma linha. `antes` = espaço extra antes dela; `reservar` = quantas linhas precisam caber na página a partir daqui
   * (títulos reservam mais, para não ficarem sozinhos no pé da página). Guarda a linha de base ABSOLUTA.
   */
  const colocar = (l: Omit<LinhaPos, "y">, antes: number, reservar = 1) => {
    if (y - antes - ENTRELINHA * reservar < MARGEM.base && paginas[paginas.length - 1].length > 0) nova();
    const topoDaPagina = paginas[paginas.length - 1].length === 0;
    const folga = topoDaPagina ? 0 : antes;
    paginas[paginas.length - 1].push({ ...l, y: y - folga - l.tamanho });
    y -= folga + ENTRELINHA;
  };

  const paragrafos = texto.replace(/\r\n?/g, "\n").split("\n");
  paragrafos.forEach((par, idx) => {
    if (par === "") {
      y -= ENTRELINHA / 2; // linha em branco = meio espaço
      return;
    }
    if (idx === 0) {
      quebrar(par, util, TAM_TITULO, true).forEach((t) => colocar({ texto: t, x: MARGEM.esq, tamanho: TAM_TITULO, negrito: true }, 0));
      return;
    }
    if (ehSecao(par)) {
      // o título de seção não pode ficar sozinho no fim da página: reserva espaço para ele e mais duas linhas
      quebrar(par, util, TAM_SECAO, true).forEach((t, i) => colocar({ texto: t, x: MARGEM.esq, tamanho: TAM_SECAO, negrito: true }, i === 0 ? 4 : 0, 3));
      return;
    }
    const item = /^(\d+\.\d+) /.test(par);
    const recuo = item ? RECUO_ITEM : 0;
    const linhas = quebrar(par, util - recuo, TAM, false);
    // primeira linha do item na margem; continuação recuada (o número "3.1" fica pendurado)
    linhas.forEach((t, i) => colocar({ texto: t, x: MARGEM.esq + (item && i > 0 ? recuo : 0), tamanho: TAM, negrito: false }, i === 0 ? 3 : 0, i === 0 ? 2 : 1));
  });
  return paginas;
}

const pdfData = (iso: string) => `D:${iso.replace(/-/g, "")}000000-03'00'`;

export function gerarPdfContrato(e: EntradaPdf): Uint8Array {
  const paginas = diagramar(e.texto);
  const total = paginas.length;
  const objetos: string[] = [];
  const add = (corpo: string): number => objetos.push(corpo);

  add("<< /Type /Catalog /Pages 2 0 R >>"); // 1
  const idsPagina = paginas.map((_, i) => 6 + i * 2);
  add(`<< /Type /Pages /Count ${total} /Kids [${idsPagina.map((n) => `${n} 0 R`).join(" ")}] >>`); // 2
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"); // 3
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"); // 4
  add(`<< /Title ${literal(e.titulo)} /Producer ${literal("SYSGC")} /Creator ${literal("SYSGC - Conveniencia Uniao")}${e.dataCriacao ? ` /CreationDate (${pdfData(e.dataCriacao)})` : ""} >>`); // 5

  paginas.forEach((linhas, i) => {
    const partes: string[] = [];
    // Cabeçalho e rodapé de TODAS as páginas. Textos longos (id completo + hash) são QUEBRADOS em mais de uma linha, nunca cortados.
    const util = A4.w - MARGEM.esq - MARGEM.dir;
    const cab = quebrar(e.titulo, util, 8, false);
    cab.forEach((t, k) => partes.push(`BT /F1 8 Tf 1 0 0 1 ${MARGEM.esq} ${A4.h - 38 + (cab.length - 1 - k) * 10} Tm ${literal(t)} Tj ET`));
    partes.push(`0.6 w ${MARGEM.esq} ${A4.h - 46 + (cab.length > 1 ? -2 : 0)} m ${A4.w - MARGEM.dir} ${A4.h - 46 + (cab.length > 1 ? -2 : 0)} l S`);
    partes.push(`0.6 w ${MARGEM.esq} 46 m ${A4.w - MARGEM.dir} 46 l S`);
    const pe = quebrar(`${e.rodape} - Pagina ${i + 1} de ${total}`, util, 7.5, false);
    pe.forEach((t, k) => partes.push(`BT /F1 7.5 Tf 1 0 0 1 ${MARGEM.esq} ${37 - k * 9} Tm ${literal(t)} Tj ET`));
    for (const l of linhas) {
      partes.push(`BT /${l.negrito ? "F2" : "F1"} ${l.tamanho} Tf 1 0 0 1 ${l.x} ${l.y.toFixed(2)} Tm ${literal(l.texto)} Tj ET`);
    }
    const fluxo = partes.join("\n");
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.w} ${A4.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${7 + i * 2} 0 R >>`);
    add(`<< /Length ${fluxo.length} >>\nstream\n${fluxo}\nendstream`);
  });

  let saida = "%PDF-1.4\n%âãÏÓ\n";
  const offsets: number[] = [];
  objetos.forEach((corpo, i) => {
    offsets.push(saida.length);
    saida += `${i + 1} 0 obj\n${corpo}\nendobj\n`;
  });
  const xref = saida.length;
  saida += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) saida += `${String(o).padStart(10, "0")} 00000 n \n`;
  saida += `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(Buffer.from(saida, "latin1"));
}

/** Nome de arquivo seguro e legível para o download. */
export function nomeArquivoContrato(p: { versao: string; plano: string; aceiteId: string }): string {
  const limpo = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `contrato-sysgc-v${limpo(p.versao)}-plano-${limpo(p.plano).toLowerCase()}-${limpo(p.aceiteId).slice(0, 8)}.pdf`;
}
