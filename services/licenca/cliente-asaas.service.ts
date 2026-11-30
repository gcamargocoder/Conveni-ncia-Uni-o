import { prisma } from "../prisma/client";
import { decidirCliente, type CadastroAsaas, type DecisaoCliente } from "@/lib/licenca/cliente-asaas";
import { AsaasErro, type AsaasApi } from "./asaas.client";

/**
 * Decide qual cliente do Asaas o Checkout usa, com ISOLAMENTO ENTRE ORGANIZAÇÕES: só reaproveita um cadastro que o nosso banco já ligou a
 * ESTA organização (assinatura, Checkout ou histórico de assinaturas do contrato); o documento sozinho não autoriza nada.
 * Só LEITURA no Asaas (GET /customers/{id} e, sem vínculo nosso, GET /customers?cpfCnpj=): nunca cria, completa, corrige nem apaga.
 * Falha de comunicação ou resposta inconclusiva propaga (o chamador NÃO cria o Checkout: seria arriscar duplicar ou vazar dados).
 */

/** Ids de cliente do Asaas ligados à organização pelo nosso banco, do mais recente para o mais antigo (sem repetição). */
export async function idsLigadosAOrganizacao(organizacaoId: string): Promise<string[]> {
  const [assinaturas, checkouts, historico] = await Promise.all([
    prisma.assinatura.findMany({ where: { organizacao_id: organizacaoId, asaas_customer_id: { not: null } }, orderBy: { created_at: "desc" }, select: { asaas_customer_id: true } }),
    prisma.licencaCheckout.findMany({ where: { organizacao_id: organizacaoId, asaas_customer_id: { not: null } }, orderBy: { created_at: "desc" }, select: { asaas_customer_id: true } }),
    prisma.contratoAssinaturaAsaas.findMany({ where: { asaas_customer_id: { not: null }, contrato: { assinatura: { organizacao_id: organizacaoId } } }, orderBy: { created_at: "desc" }, select: { asaas_customer_id: true } }),
  ]);
  const ids = [...assinaturas, ...checkouts, ...historico].map((r) => r.asaas_customer_id).filter((x): x is string => !!x);
  return [...new Set(ids)];
}

/** Dentre `ids`, os que o nosso banco liga a QUALQUER OUTRA organização. */
export async function idsLigadosAOutrasOrganizacoes(organizacaoId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const [assinaturas, checkouts, historico] = await Promise.all([
    prisma.assinatura.findMany({ where: { organizacao_id: { not: organizacaoId }, asaas_customer_id: { in: ids } }, select: { asaas_customer_id: true } }),
    prisma.licencaCheckout.findMany({ where: { organizacao_id: { not: organizacaoId }, asaas_customer_id: { in: ids } }, select: { asaas_customer_id: true } }),
    prisma.contratoAssinaturaAsaas.findMany({ where: { asaas_customer_id: { in: ids }, contrato: { assinatura: { organizacao_id: { not: organizacaoId } } } }, select: { asaas_customer_id: true } }),
  ]);
  return new Set([...assinaturas, ...checkouts, ...historico].map((r) => r.asaas_customer_id).filter((x): x is string => !!x));
}

export async function resolverClienteAsaas(api: AsaasApi, organizacaoId: string, contratante: { documento: string; nome: string }): Promise<DecisaoCliente> {
  const idsVinculados = await idsLigadosAOrganizacao(organizacaoId);

  const vinculados: CadastroAsaas[] = [];
  for (const id of idsVinculados) {
    try {
      vinculados.push(await api.obterCliente(id));
    } catch (e) {
      if (!(e instanceof AsaasErro) || e.status !== 404) throw e; // 404 = o cadastro não existe mais: deixa de contar (não há o que duplicar)
    }
  }
  // Sem vínculo nosso é que a busca por documento importa (e só para BLOQUEAR ou liberar a criação); com vínculo, o id já decide.
  const encontrados = vinculados.length > 0 ? [] : await api.buscarClientesPorDocumento(contratante.documento);

  const considerados = [...new Set([...vinculados.map((c) => c.id), ...encontrados.map((c) => c.id)])];
  const idsDeOutraOrganizacao = await idsLigadosAOutrasOrganizacoes(organizacaoId, considerados);
  return decidirCliente({ contratante, vinculados, encontrados, idsDeOutraOrganizacao });
}
