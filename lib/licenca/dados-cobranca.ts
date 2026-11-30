import { documentoValido, somenteDigitos } from "./documento";

/**
 * DADOS DE COBRANÇA do cliente (exigidos pelo Checkout do Asaas: telefone, endereço, número, CEP e bairro). Função PURA, usada pelo
 * servidor (a validação que vale) e pela tela (só conveniência). Nada é inventado nem preenchido automaticamente: campo obrigatório
 * vazio é erro. Complemento é opcional.
 */

export const UFS = ["AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO"] as const;

/** Remove quebras de linha e caracteres de controle (inclusive U+0000, que o PostgreSQL não aceita) e normaliza os espaços. */
export function limparTexto(v: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex
  return String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export interface DadosCobrancaEntrada {
  nome?: unknown;
  documento?: unknown;
  email?: unknown;
  telefone?: unknown;
  cep?: unknown;
  logradouro?: unknown;
  numero?: unknown;
  complemento?: unknown;
  bairro?: unknown;
  cidade?: unknown;
  uf?: unknown;
}

export interface DadosCobranca {
  nome: string;
  /** Só dígitos. */
  documento: string;
  email: string;
  /** Só dígitos, com DDD (10 ou 11 dígitos). */
  telefone: string;
  /** 8 dígitos. */
  cep: string;
  logradouro: string;
  /** Texto curto; "S/N" quando não há número. */
  numero: string;
  complemento: string | null;
  bairro: string;
  cidade: string;
  uf: string;
}

export type CampoCobranca = keyof DadosCobranca;
export type ResultadoDadosCobranca = { ok: true; dados: DadosCobranca } | { ok: false; erros: Partial<Record<CampoCobranca, string>> };

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Telefone brasileiro: DDD (11 a 99) + 8 dígitos (fixo, começa em 2 a 5) ou 9 dígitos (celular, começa em 9). Aceita +55. */
export function normalizarTelefone(v: unknown): string | null {
  let d = somenteDigitos(String(v ?? ""));
  if ((d.length === 12 || d.length === 13) && d.startsWith("55")) d = d.slice(2);
  if (d.length !== 10 && d.length !== 11) return null;
  const ddd = Number(d.slice(0, 2));
  if (ddd < 11 || ddd > 99) return null;
  const resto = d.slice(2);
  if (resto.length === 9) return resto[0] === "9" ? d : null;
  return /^[2-5]/.test(resto) ? d : null;
}

export const normalizarCep = (v: unknown): string | null => {
  const d = somenteDigitos(String(v ?? ""));
  return d.length === 8 && d !== "00000000" ? d : null;
};

/** Número do endereço: dígitos/letras curtos ("100", "12A", "S/N"). "SN", "s/n" e "sem número" viram "S/N". */
export function normalizarNumero(v: unknown): string | null {
  const t = limparTexto(v, 20).toUpperCase();
  if (!t) return null;
  if (/^(S\/?N|SEM N[UÚ]MERO)$/.test(t)) return "S/N";
  return /^[0-9A-Z][0-9A-Z\s./-]{0,19}$/.test(t) ? t : null;
}

export function validarDadosCobranca(e: DadosCobrancaEntrada): ResultadoDadosCobranca {
  const erros: Partial<Record<CampoCobranca, string>> = {};
  const nome = limparTexto(e.nome, 200);
  if (nome.length < 2) erros.nome = "Informe o nome completo ou a razão social.";

  const documento = somenteDigitos(String(e.documento ?? ""));
  if (!documentoValido(documento)) erros.documento = "CPF ou CNPJ inválido.";

  const email = limparTexto(e.email, 254).toLowerCase();
  if (!email) erros.email = "Informe o e-mail.";
  else if (!EMAIL.test(email)) erros.email = "E-mail inválido.";

  const telefone = normalizarTelefone(e.telefone);
  if (!telefone) erros.telefone = "Informe um telefone válido com DDD (ex.: (47) 99999-0000).";

  const cep = normalizarCep(e.cep);
  if (!cep) erros.cep = "CEP inválido: informe os 8 dígitos.";

  const logradouro = limparTexto(e.logradouro, 120);
  if (logradouro.length < 3) erros.logradouro = "Informe a rua ou logradouro.";

  const numero = normalizarNumero(e.numero);
  if (!numero) erros.numero = 'Informe o número (ou "S/N" se não houver).';

  const complemento = limparTexto(e.complemento, 60) || null;

  const bairro = limparTexto(e.bairro, 80);
  if (bairro.length < 2) erros.bairro = "Informe o bairro.";

  const cidade = limparTexto(e.cidade, 80);
  if (cidade.length < 2) erros.cidade = "Informe a cidade.";

  const uf = limparTexto(e.uf, 2).toUpperCase();
  if (!(UFS as readonly string[]).includes(uf)) erros.uf = "Informe o estado (UF) com 2 letras.";

  if (Object.keys(erros).length > 0) return { ok: false, erros };
  return { ok: true, dados: { nome, documento, email, telefone: telefone!, cep: cep!, logradouro, numero: numero!, complemento, bairro, cidade, uf } };
}

/** Primeira mensagem de erro (ordem de preenchimento) para exibir numa única linha. */
export function primeiroErro(erros: Partial<Record<CampoCobranca, string>>): string {
  const ordem: CampoCobranca[] = ["nome", "documento", "email", "telefone", "cep", "logradouro", "numero", "bairro", "cidade", "uf"];
  for (const c of ordem) if (erros[c]) return erros[c]!;
  return "Dados de cobrança inválidos.";
}

export const formatarCep = (cep: string): string => `${cep.slice(0, 5)}-${cep.slice(5)}`;

/** Endereço em uma linha (tela e PDF). */
export function enderecoEmUmaLinha(d: Pick<DadosCobranca, "logradouro" | "numero" | "complemento" | "bairro" | "cidade" | "uf" | "cep">): string {
  return `${d.logradouro}, ${d.numero}${d.complemento ? ` - ${d.complemento}` : ""}, ${d.bairro}, ${d.cidade}/${d.uf}, CEP ${formatarCep(d.cep)}`;
}
