-- Só RENOMEIA restrições/índices da migration anterior para os nomes canônicos do Prisma (nenhuma regra ou dado muda).
ALTER TABLE "financeiro_historico" RENAME CONSTRAINT "financeiro_historico_assinatura_fkey" TO "financeiro_historico_assinatura_id_fkey";
ALTER TABLE "multa_recebimentos" RENAME CONSTRAINT "multa_recebimentos_multa_fkey" TO "multa_recebimentos_multa_id_fkey";
ALTER TABLE "multa_recebimentos" RENAME CONSTRAINT "multa_recebimentos_por_fkey" TO "multa_recebimentos_registrado_por_fkey";
ALTER TABLE "multas_cancelamento" RENAME CONSTRAINT "multas_cancelamento_assinatura_fkey" TO "multas_cancelamento_assinatura_id_fkey";
ALTER TABLE "multas_cancelamento" RENAME CONSTRAINT "multas_cancelamento_organizacao_fkey" TO "multas_cancelamento_organizacao_id_fkey";
ALTER TABLE "multas_cancelamento" RENAME CONSTRAINT "multas_cancelamento_tratada_por_fkey" TO "multas_cancelamento_tratada_por_fkey1";
ALTER TABLE "multas_cancelamento" RENAME CONSTRAINT "multas_cancelamento_tratada_por_fkey1" TO "multas_cancelamento_tratada_por_fkey";
ALTER TABLE "restituicoes" RENAME CONSTRAINT "restituicoes_assinatura_fkey" TO "restituicoes_assinatura_id_fkey";
ALTER TABLE "restituicoes" RENAME CONSTRAINT "restituicoes_organizacao_fkey" TO "restituicoes_organizacao_id_fkey";
ALTER INDEX "financeiro_historico_assinatura_idx" RENAME TO "financeiro_historico_assinatura_id_created_at_idx";
