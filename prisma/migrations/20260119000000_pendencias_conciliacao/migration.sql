-- Pendências de CONCILIAÇÃO: ocorrências financeiras/operacionais do Checkout que não podem virar contrato sozinhas nem ser descartadas
-- (pagamento de Checkout antigo com contrato vigente, assinatura fora da janela, valor divergente, CHECKOUT_PAID sem contrato...).
-- O sistema só REGISTRA e acompanha: nada aqui estorna, cancela ou cobra. A decisão é do administrador da plataforma, com justificativa.

-- Nova situação da intenção: pagamento do Checkout sem contrato depois do prazo de espera. Não ocupa o índice de "em andamento".
ALTER TABLE "licenca_checkouts" DROP CONSTRAINT "licenca_checkouts_status_check";
ALTER TABLE "licenca_checkouts"
  ADD CONSTRAINT "licenca_checkouts_status_check" CHECK ("status" IN ('CRIANDO', 'ABERTO', 'INCERTO', 'PAGO', 'CONCLUIDO', 'CANCELADO', 'EXPIRADO', 'ABANDONADO', 'FALHA', 'PENDENTE_CONCILIACAO'));

CREATE TABLE "pendencias_conciliacao" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID,
  "tipo" TEXT NOT NULL,
  "situacao" TEXT NOT NULL DEFAULT 'ABERTA',
  -- chave de deduplicação: a mesma ocorrência (evento repetido, reprocessamento) nunca gera duas pendências
  "chave" TEXT NOT NULL,
  "intencao_id" UUID,
  "asaas_checkout_id" TEXT,
  "checkout_session" TEXT,
  "asaas_subscription_id" TEXT,
  "asaas_payment_id" TEXT,
  "asaas_event_id" TEXT,
  "evento_tipo" TEXT,
  "valor_centavos" INTEGER,
  "motivo" TEXT NOT NULL,
  "detalhes" JSONB,
  "ocorrida_em" TIMESTAMPTZ(6),
  "responsavel_id" UUID,
  "decisao" TEXT,
  "justificativa" TEXT,
  "resolvida_em" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pendencias_conciliacao_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pendencias_conciliacao_tipo_chk" CHECK ("tipo" IN ('ASSINATURA_COM_CONTRATO_VIGENTE', 'ASSINATURA_FORA_DA_JANELA', 'ASSINATURA_DIVERGENTE', 'CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA', 'CHECKOUT_PAGO_SEM_CONTRATO')),
  CONSTRAINT "pendencias_conciliacao_situacao_chk" CHECK ("situacao" IN ('ABERTA', 'EM_ANALISE', 'RESOLVIDA', 'DESCARTADA_COM_JUSTIFICATIVA')),
  CONSTRAINT "pendencias_conciliacao_valor_chk" CHECK ("valor_centavos" IS NULL OR "valor_centavos" > 0),
  CONSTRAINT "pendencias_conciliacao_decisao_chk" CHECK ("decisao" IS NULL OR "decisao" IN ('MANTER_CONTRATO_VIGENTE', 'APROVEITAR_COMO_CONTRATACAO', 'SEM_ACAO_NECESSARIA', 'TRATADA_FORA_DO_SISTEMA')),
  -- encerrar exige decisão, justificativa (mín. 10 caracteres), responsável e data: o banco não deixa fechar "sem dizer por quê"
  CONSTRAINT "pendencias_conciliacao_encerramento_chk" CHECK (
    "situacao" IN ('ABERTA', 'EM_ANALISE')
    OR ("decisao" IS NOT NULL AND "justificativa" IS NOT NULL AND length(btrim("justificativa")) >= 10 AND "responsavel_id" IS NOT NULL AND "resolvida_em" IS NOT NULL)
  ),
  CONSTRAINT "pendencias_conciliacao_organizacao_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pendencias_conciliacao_intencao_fkey" FOREIGN KEY ("intencao_id") REFERENCES "licenca_checkouts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pendencias_conciliacao_responsavel_fkey" FOREIGN KEY ("responsavel_id") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "pendencias_conciliacao_chave_key" ON "pendencias_conciliacao"("chave");
CREATE INDEX "pendencias_conciliacao_situacao_idx" ON "pendencias_conciliacao"("situacao", "created_at");
CREATE INDEX "pendencias_conciliacao_organizacao_idx" ON "pendencias_conciliacao"("organizacao_id", "situacao");
CREATE INDEX "pendencias_conciliacao_assinatura_idx" ON "pendencias_conciliacao"("asaas_subscription_id");
CREATE INDEX "pendencias_conciliacao_cobranca_idx" ON "pendencias_conciliacao"("asaas_payment_id");

CREATE TABLE "pendencias_conciliacao_historico" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "pendencia_id" UUID NOT NULL,
  "acao" TEXT NOT NULL,
  "de_situacao" TEXT,
  "para_situacao" TEXT,
  "responsavel_id" UUID,
  "justificativa" TEXT,
  "detalhes" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pendencias_conciliacao_historico_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pendencias_conciliacao_historico_acao_chk" CHECK ("acao" IN ('ABERTA_AUTOMATICAMENTE', 'OCORRENCIA_REPETIDA', 'COBRANCA_ASSOCIADA', 'ANALISE_INICIADA', 'DECISAO_REGISTRADA', 'REABERTA')),
  CONSTRAINT "pendencias_conciliacao_historico_pendencia_fkey" FOREIGN KEY ("pendencia_id") REFERENCES "pendencias_conciliacao"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pendencias_conciliacao_historico_responsavel_fkey" FOREIGN KEY ("responsavel_id") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "pendencias_conciliacao_historico_pendencia_idx" ON "pendencias_conciliacao_historico"("pendencia_id", "created_at");

-- o histórico é só de acréscimo
CREATE OR REPLACE FUNCTION pendencias_conciliacao_historico_imutavel() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'O histórico de pendências de conciliação não pode ser alterado nem apagado.' USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "pendencias_conciliacao_historico_imutavel" BEFORE UPDATE OR DELETE ON "pendencias_conciliacao_historico" FOR EACH ROW EXECUTE FUNCTION pendencias_conciliacao_historico_imutavel();
CREATE TRIGGER "trg_pendencias_conciliacao_updated_at" BEFORE UPDATE ON "pendencias_conciliacao" FOR EACH ROW EXECUTE FUNCTION set_updated_at();
