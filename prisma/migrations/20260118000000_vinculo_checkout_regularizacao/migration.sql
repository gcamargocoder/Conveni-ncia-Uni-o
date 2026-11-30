-- Vínculo Checkout → assinatura do Asaas → contrato por `checkoutSession`, histórico das assinaturas do Asaas de cada contrato e
-- Checkout de REGULARIZAÇÃO (nova assinatura ligada a um contrato JÁ existente, sem criar outro contrato nem outras parcelas).
-- Só ACRESCENTA: nenhuma coluna existente é apagada e nenhum dado é reescrito (o histórico é preenchido a partir de dados atuais).

-- 1) Limite do Plano A: novo estado final para "endDate confirmado no Asaas, mas maxPayments não é legível na consulta".
ALTER TABLE "contratos" DROP CONSTRAINT "contratos_limite_asaas_status_chk";
ALTER TABLE "contratos"
  ADD CONSTRAINT "contratos_limite_asaas_status_chk" CHECK ("limite_asaas_status" IN ('NAO_APLICAVEL', 'PENDENTE', 'CONFIRMADO', 'CORRIGIDO', 'ENDDATE_CONFIRMADO', 'NAO_CONFIRMADO'));

-- 2) Todas as assinaturas do Asaas que um contrato já teve (a "viva" é a única que gera cobranças; as demais são história).
CREATE TABLE "contrato_assinaturas_asaas" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "contrato_id" UUID NOT NULL,
  "asaas_subscription_id" TEXT NOT NULL,
  "asaas_checkout_id" TEXT,
  "asaas_customer_id" TEXT,
  "origem" TEXT NOT NULL,
  "estado" TEXT NOT NULL DEFAULT 'VIVA',
  "vinculada_em" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "substituida_em" TIMESTAMPTZ(6),
  "substituida_por" TEXT,
  -- cobranças do Asaas (id remoto) que pertenciam a esta assinatura e foram desvinculadas das parcelas ao substituí-la
  "pagamentos_anteriores" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "contrato_assinaturas_asaas_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "contrato_assinaturas_asaas_origem_chk" CHECK ("origem" IN ('CONTRATACAO', 'REGULARIZACAO', 'DIRETA', 'LEGADO')),
  CONSTRAINT "contrato_assinaturas_asaas_estado_chk" CHECK ("estado" IN ('VIVA', 'SUBSTITUIDA')),
  CONSTRAINT "contrato_assinaturas_asaas_contrato_fkey" FOREIGN KEY ("contrato_id") REFERENCES "contratos"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "contrato_assinaturas_asaas_sub_key" ON "contrato_assinaturas_asaas"("asaas_subscription_id");
CREATE INDEX "contrato_assinaturas_asaas_contrato_idx" ON "contrato_assinaturas_asaas"("contrato_id");
-- no máximo UMA assinatura viva por contrato: é o que impede duas recorrências cobrando o mesmo contrato
CREATE UNIQUE INDEX "contrato_assinaturas_asaas_viva_key" ON "contrato_assinaturas_asaas"("contrato_id") WHERE "estado" = 'VIVA';

INSERT INTO "contrato_assinaturas_asaas" ("contrato_id", "asaas_subscription_id", "asaas_checkout_id", "asaas_customer_id", "origem")
SELECT c."id", c."asaas_subscription_id", k."asaas_checkout_id", a."asaas_customer_id",
       CASE WHEN k."id" IS NOT NULL THEN 'CONTRATACAO' ELSE 'LEGADO' END
  FROM "contratos" c
  JOIN "assinaturas" a ON a."id" = c."assinatura_id"
  LEFT JOIN "licenca_checkouts" k ON k."contrato_id" = c."id"
 WHERE c."asaas_subscription_id" IS NOT NULL;

-- 3) Checkout de regularização: aponta o contrato EXISTENTE (o contrato_id do Checkout continua exclusivo da contratação original).
ALTER TABLE "licenca_checkouts"
  ADD COLUMN "finalidade" TEXT NOT NULL DEFAULT 'CONTRATACAO',
  ADD COLUMN "contrato_alvo_id" UUID,
  ADD COLUMN "interrupcao_id" UUID,
  ADD COLUMN "parcelas_restantes" INTEGER,
  ADD COLUMN "proximo_vencimento" DATE;

ALTER TABLE "licenca_checkouts"
  ADD CONSTRAINT "licenca_checkouts_finalidade_chk" CHECK ("finalidade" IN ('CONTRATACAO', 'REGULARIZACAO')),
  ADD CONSTRAINT "licenca_checkouts_regularizacao_chk" CHECK ("finalidade" = 'CONTRATACAO' OR ("contrato_alvo_id" IS NOT NULL AND "proximo_vencimento" IS NOT NULL AND "contrato_id" IS NULL)),
  ADD CONSTRAINT "licenca_checkouts_parcelas_restantes_chk" CHECK ("parcelas_restantes" IS NULL OR "parcelas_restantes" > 0),
  ADD CONSTRAINT "licenca_checkouts_contrato_alvo_fkey" FOREIGN KEY ("contrato_alvo_id") REFERENCES "contratos"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "licenca_checkouts_interrupcao_fkey" FOREIGN KEY ("interrupcao_id") REFERENCES "licenca_interrupcoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "licenca_checkouts_contrato_alvo_idx" ON "licenca_checkouts"("contrato_alvo_id");
