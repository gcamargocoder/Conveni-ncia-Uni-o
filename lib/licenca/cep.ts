import { normalizarCep, UFS } from "./dados-cobranca";

/**
 * Consulta de CEP (preenche rua, bairro, cidade e estado). Serviço público ViaCEP (https://viacep.com.br): só o CEP — dado público —
 * sai do servidor; nenhum dado do cliente, credencial ou cartão. A consulta é só CONVENIÊNCIA: o servidor valida de novo tudo o que
 * o cliente enviar, e se a consulta falhar o preenchimento manual segue possível. Nada aqui lança erro: sempre devolve um resultado.
 */

export interface EnderecoDoCep {
  cep: string;
  logradouro: string;
  bairro: string;
  cidade: string;
  uf: string;
}

export type ResultadoCep =
  | { ok: true; endereco: EnderecoDoCep }
  | { ok: false; motivo: "INVALIDO" | "NAO_ENCONTRADO" | "INDISPONIVEL"; mensagem: string };

const TIMEOUT_MS = 4000;
const BASE = "https://viacep.com.br/ws";

export async function consultarCep(cepBruto: unknown, fetchImpl: typeof fetch = fetch): Promise<ResultadoCep> {
  const cep = normalizarCep(cepBruto);
  if (!cep) return { ok: false, motivo: "INVALIDO", mensagem: "CEP inválido: informe os 8 dígitos." };
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(`${BASE}/${cep}/json/`, { signal: controle.signal, headers: { Accept: "application/json" }, cache: "no-store" });
    if (r.status === 400) return { ok: false, motivo: "INVALIDO", mensagem: "CEP inválido." };
    if (!r.ok) return { ok: false, motivo: "INDISPONIVEL", mensagem: "Não foi possível consultar o CEP agora. Preencha o endereço manualmente." };
    const j = (await r.json()) as Record<string, unknown> | null;
    if (!j || typeof j !== "object" || j.erro === true || j.erro === "true") return { ok: false, motivo: "NAO_ENCONTRADO", mensagem: "CEP não encontrado. Confira o número ou preencha o endereço manualmente." };
    const t = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
    const uf = t(j.uf, 2).toUpperCase();
    const endereco: EnderecoDoCep = { cep, logradouro: t(j.logradouro, 120), bairro: t(j.bairro, 80), cidade: t(j.localidade, 80), uf: (UFS as readonly string[]).includes(uf) ? uf : "" };
    if (!endereco.cidade && !endereco.uf) return { ok: false, motivo: "NAO_ENCONTRADO", mensagem: "CEP não encontrado. Confira o número ou preencha o endereço manualmente." };
    return { ok: true, endereco };
  } catch {
    return { ok: false, motivo: "INDISPONIVEL", mensagem: "Não foi possível consultar o CEP agora. Preencha o endereço manualmente." };
  } finally {
    clearTimeout(timer);
  }
}
