import { prisma } from "../prisma/client";
import { decidirCliente, type DecisaoCliente } from "@/lib/licenca/cliente-asaas";
import { AsaasErro, type AsaasApi } from "./asaas.client";

/**
 * Decide qual cliente do Asaas o Checkout usa. Só LEITURA no Asaas (GET /customers/{id} e GET /customers?cpfCnpj=): este módulo nunca
 * cria, completa, corrige nem apaga cadastros. Falha de comunicação propaga (o chamador NÃO cria o Checkout: seria arriscar duplicar).
 */
export async function resolverClienteAsaas(api: AsaasApi, organizacaoId: string, contratante: { documento: string; nome: string }): Promise<DecisaoCliente> {
  const ligada = await prisma.assinatura.findFirst({ where: { organizacao_id: organizacaoId, asaas_customer_id: { not: null } }, orderBy: { created_at: "desc" }, select: { asaas_customer_id: true } });
  let vinculado = null;
  if (ligada?.asaas_customer_id) {
    try {
      vinculado = await api.obterCliente(ligada.asaas_customer_id);
    } catch (e) {
      if (!(e instanceof AsaasErro) || e.status !== 404) throw e; // 404 = o cadastro não existe mais: segue pela busca por documento
    }
  }
  const encontrados = await api.buscarClientesPorDocumento(contratante.documento);
  return decidirCliente({ contratante, vinculado, encontrados });
}
