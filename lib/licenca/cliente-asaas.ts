/**
 * REAPROVEITAMENTO DE CLIENTE NO ASAAS (funções PURAS, sem rede). Comprovado no Sandbox: o Checkout com `customerData` cria um cliente
 * NOVO a cada vez, mesmo com o CPF/CNPJ repetido; o campo `customer` reaproveita o cadastro, desde que ele tenha telefone e endereço.
 *
 * ISOLAMENTO ENTRE ORGANIZAÇÕES: o documento sozinho NUNCA autoriza usar um cadastro do Asaas (a conta do Asaas é uma só e atende várias
 * organizações; quem soubesse documento e nome de outra poderia usar o cadastro dela e ver seus dados pré-preenchidos no Checkout).
 * Só se reaproveita um cadastro que o NOSSO banco já ligou a ESTA organização (assinatura, Checkout ou histórico de assinaturas).
 *   - ligado a esta organização, único, não compartilhado com outra, documento/nome conferem e dados completos ⇒ REUTILIZAR;
 *   - ligado a esta organização mas que não serve (incompleto, nome/documento diferente) ou ambíguo (mais de um) ⇒ BLOQUEAR;
 *   - ligado (também) a OUTRA organização ⇒ BLOQUEAR (cadastro compartilhado);
 *   - nenhum vínculo nosso e existe cadastro com o documento no Asaas (um ou vários) ⇒ BLOQUEAR (vínculo não comprovado);
 *   - nenhum vínculo e nenhum cadastro com o documento ⇒ CRIAR (o Checkout cria pelo `customerData`).
 * Bloquear significa: o Checkout não é criado, a mensagem ao usuário é genérica (não revela nada de outra organização) e o caso vai
 * para análise manual. O sistema não cria, completa, corrige nem apaga cadastros do Asaas para resolver isso.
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
  /** Só existe UMA origem de reaproveitamento automático: cadastro já ligado a ESTA organização no nosso banco. */
  | { tipo: "REUTILIZAR"; clienteId: string; origem: "VINCULADO" }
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
  "Não foi possível confirmar com segurança o seu cadastro de cobrança no Asaas. Para proteger os seus dados e não criar um cadastro em duplicidade, a contratação foi interrompida: fale com o suporte.";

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
  /** Cadastros do Asaas que o NOSSO banco já ligou a esta organização (consultados no Asaas; os inexistentes/removidos já ficaram de fora). */
  vinculados: CadastroAsaas[];
  /** Resultado da busca por documento no Asaas (só consultada quando NÃO há vínculo nosso). */
  encontrados: CadastroAsaas[];
  /** Ids (dentre os considerados) que o nosso banco também liga a OUTRA organização. */
  idsDeOutraOrganizacao: ReadonlySet<string>;
}): DecisaoCliente {
  const bloquear = (motivo: string): DecisaoCliente => ({ tipo: "BLOQUEAR", motivo, mensagem: MSG_BLOQUEIO });

  const vinculados = p.vinculados.filter((c) => c.deleted !== true);
  if (vinculados.length > 0) {
    if (vinculados.some((c) => p.idsDeOutraOrganizacao.has(c.id))) return bloquear("cadastro ligado também a outra organização (compartilhado)");
    if (vinculados.length > 1) return bloquear(`a organização tem ${vinculados.length} cadastros ligados no Asaas (ambíguo)`);
    const motivo = motivoDeNaoServir(vinculados[0], p.contratante);
    return motivo === null ? { tipo: "REUTILIZAR", clienteId: vinculados[0].id, origem: "VINCULADO" } : bloquear(`cadastro ligado à organização: ${motivo}`);
  }

  const vivos = p.encontrados.filter((c) => c.deleted !== true && soDigitos(c.cpfCnpj) === soDigitos(p.contratante.documento));
  if (vivos.length === 0) return { tipo: "CRIAR" };
  if (vivos.some((c) => p.idsDeOutraOrganizacao.has(c.id))) return bloquear("cadastro com este documento ligado a outra organização");
  if (vivos.length > 1) return bloquear(`há ${vivos.length} cadastros com este documento no Asaas e nenhum ligado a esta organização (ambíguo)`);
  return bloquear("existe cadastro com este documento no Asaas, mas sem vínculo comprovado com esta organização");
}
