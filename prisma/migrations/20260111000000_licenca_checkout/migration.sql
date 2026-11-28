-- Contratação pelo Asaas Checkout hospedado: a INTENÇÃO de contratar vive aqui até o Asaas criar a assinatura.
-- Só acrescenta (tabela nova). Nenhum dado existente é alterado; contratos/cobranças só nascem depois da assinatura confirmada pelo Asaas.

CREATE TABLE "licenca_checkouts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID NOT NULL,
  "plano_codigo" TEXT NOT NULL,
  "valor_centavos" INTEGER NOT NULL,
  "ancora" DATE NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CRIANDO',
  "asaas_checkout_id" TEXT,
  "link" TEXT,
  "expira_em" TIMESTAMPTZ(6) NOT NULL,
  "usuario_id" UUID,
  "aceite_em" TIMESTAMPTZ(6) NOT NULL,
  "aceite_ip" TEXT,
  "asaas_subscription_id" TEXT,
  "asaas_customer_id" TEXT,
  "contrato_id" UUID,
  "motivo" TEXT,
  "ultimo_evento_em" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "licenca_checkouts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT licenca_checkouts_plano_check CHECK ("plano_codigo" IN ('ANUAL', 'MENSAL')),
  CONSTRAINT licenca_checkouts_valor_check CHECK ("valor_centavos" > 0),
  CONSTRAINT licenca_checkouts_status_check CHECK ("status" IN ('CRIANDO', 'ABERTO', 'INCERTO', 'PAGO', 'CONCLUIDO', 'CANCELADO', 'EXPIRADO', 'ABANDONADO', 'FALHA')),
  CONSTRAINT "licenca_checkouts_organizacao_id_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "licenca_checkouts_contrato_id_fkey" FOREIGN KEY ("contrato_id") REFERENCES "contratos"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "licenca_checkouts_asaas_checkout_id_key" ON "licenca_checkouts"("asaas_checkout_id");
CREATE UNIQUE INDEX "licenca_checkouts_contrato_id_key" ON "licenca_checkouts"("contrato_id");
CREATE INDEX "licenca_checkouts_organizacao_id_status_idx" ON "licenca_checkouts"("organizacao_id", "status");
-- Contratação duplicada (cliques repetidos, requisições concorrentes): no máximo UMA tentativa em andamento por organização.
CREATE UNIQUE INDEX "licenca_checkouts_em_andamento_key" ON "licenca_checkouts"("organizacao_id") WHERE "status" IN ('CRIANDO', 'ABERTO', 'INCERTO', 'PAGO');
