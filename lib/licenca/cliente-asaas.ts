/**
 * REAPROVEITAMENTO DE CLIENTE NO ASAAS (funções PURAS, sem rede). Comprovado no Sandbox: o Checkout com `customerData` cria um cliente
 * NOVO a cada vez, mesmo com o CPF/CNPJ repetido; o campo `customer` reaproveita o cadastro, desde que ele tenha telefone e endereço.
 *
 * Regra: nunca duplicar em silêncio e nunca "adivinhar". Um cadastro existente só é reaproveitado quando
 *   - o documento (só dígitos) é exatamente o do contratante;
 *   - não está removido;
 *   - o nome confere com o do aceite (identidade confirmada) — documento igual com nome diferente NÃO é a mesma pessoa para nós;
 *   - tem os dados obrigatórios completos (telefone, endereço, número, CEP, bairro).
 * Se existe cadastro e ele não puder ser reaproveitado com segurança, a decisão é BLOQUEAR (mensagem clara; o sistema não corrige,
 * não completa e não apaga cadastros do Asaas). Sem nenhum cadastro, CRIAR (o Checkout cria pelo `customerData`).
 */

export interface CadastroAsaas {
  id: string;
  name: string | null;
  cpfCnpj: string | null;
  phone: string | null;
  mobilePhone: string | null;
  address: string | null;
  addressNumber: string | null;
  postalCode: string | null;
  province: string | null;
  deleted: boolean | null;
}

export type DecisaoCliente =
  | { tipo: "REUTILIZAR"; clienteId: string; origem: "VINCULADO" | "POR_DOCUMENTO" }
  | { tipo: "CRIAR" }
  | { tipo: "BLOQUEAR"; motivo: string; mensagem: string };

const soDigitos = (v: string | null | undefined) => (v ?? "").replace(/\D/g, "");

/** Compara nomes sem acento, caixa e espaços repetidos. */
export function normalizarNome(v: string | null | undefined): string {
  return (v ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Campos que o Checkout exige de um cliente já cadastrado (comprovado no Sandbox: o Asaas recusa listando cada um que falta). */
export function camposFaltantes(c: CadastroAsaas): string[] {
  const falta: string[] = [];
  if (!(c.phone || c.mobilePhone)) falta.push("telefone");
  if (!c.address) falta.push("endereço");
  if (!c.addressNumber) falta.push("número");
  if (!c.postalCode) falta.push("CEP");
  if (!c.province) falta.push("bairro");
  return falta;
}

const MSG_BLOQUEIO =
  "Já existe um cadastro seu no Asaas que não pode ser reaproveitado com segurança. Para não criar um cadastro em duplicidade, a contratação foi interrompida: fale com o suporte.";

/** O cadastro serve para este contratante? (documento + não removido + nome + dados completos). `null` = serve. */
export function motivoDeNaoServir(c: CadastroAsaas, contratante: { documento: string; nome: string }): string | null {
  if (c.deleted === true) return "cadastro removido no Asaas";
  if (soDigitos(c.cpfCnpj) !== soDigitos(contratante.documento)) return "o documento do cadastro é diferente do contratante";
  if (normalizarNome(c.name) !== normalizarNome(contratante.nome)) return "o nome do cadastro não confere com o do contratante";
  const falta = camposFaltantes(c);
  if (falta.length > 0) return `cadastro incompleto no Asaas (falta: ${falta.join(", ")})`;
  return null;
}

export function decidirCliente(p: {
  contratante: { documento: string; nome: string };
  /** Cadastro do Asaas já ligado a esta organização no nosso banco (consultado no Asaas), se houver. */
  vinculado: CadastroAsaas | null;
  /** Resultado da busca por documento no Asaas. */
  encontrados: CadastroAsaas[];
}): DecisaoCliente {
  const bloquear = (motivo: string): DecisaoCliente => ({ tipo: "BLOQUEAR", motivo, mensagem: MSG_BLOQUEIO });

  if (p.vinculado && p.vinculado.deleted !== true) {
    const motivo = motivoDeNaoServir(p.vinculado, p.contratante);
    return motivo === null ? { tipo: "REUTILIZAR", clienteId: p.vinculado.id, origem: "VINCULADO" } : bloquear(`cadastro já ligado à organização: ${motivo}`);
  }

  const vivos = p.encontrados.filter((c) => c.deleted !== true && soDigitos(c.cpfCnpj) === soDigitos(p.contratante.documento));
  if (vivos.length === 0) return { tipo: "CRIAR" };
  if (vivos.length > 1) return bloquear(`há ${vivos.length} cadastros com este documento no Asaas (ambíguo)`);
  const unico = vivos[0];
  const motivo = motivoDeNaoServir(unico, p.contratante);
  return motivo === null ? { tipo: "REUTILIZAR", clienteId: unico.id, origem: "POR_DOCUMENTO" } : bloquear(motivo);
}
