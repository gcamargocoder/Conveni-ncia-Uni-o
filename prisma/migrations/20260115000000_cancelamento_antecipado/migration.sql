-- Cancelamento antecipado dos dois planos: o pedido passa a registrar o TIPO e o demonstrativo da multa de 20% calculado no
-- momento do pedido. Somente acrescenta colunas anuláveis (pedidos antigos ficam com NULL); nada é alterado ou apagado.
-- A multa NUNCA vira cobrança automática: estas colunas só informam o valor para tratamento manual da administração.

ALTER TABLE "assinaturas"
  ADD COLUMN "cancelamento_tipo" TEXT,
  ADD COLUMN "cancelamento_multa_centavos" INTEGER,
  ADD COLUMN "cancelamento_demonstrativo" JSONB;

ALTER TABLE "assinaturas" ADD CONSTRAINT assinaturas_cancelamento_tipo_check
  CHECK ("cancelamento_tipo" IS NULL OR "cancelamento_tipo" IN ('RESCISAO_ANTECIPADA', 'ARREPENDIMENTO', 'APOS_PRAZO_MINIMO'));
ALTER TABLE "assinaturas" ADD CONSTRAINT assinaturas_cancelamento_multa_check
  CHECK ("cancelamento_multa_centavos" IS NULL OR "cancelamento_multa_centavos" >= 0);
-- Multa só existe na rescisão antecipada: arrependimento e cancelamento depois do prazo mínimo nunca têm multa.
ALTER TABLE "assinaturas" ADD CONSTRAINT assinaturas_cancelamento_sem_multa_check
  CHECK ("cancelamento_tipo" = 'RESCISAO_ANTECIPADA' OR COALESCE("cancelamento_multa_centavos", 0) = 0);
