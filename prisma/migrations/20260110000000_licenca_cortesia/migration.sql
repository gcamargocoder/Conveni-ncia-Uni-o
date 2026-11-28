-- Prazo adicional de cortesia (administração da plataforma) e destino das notificações.
-- Somente acrescenta: não altera dados existentes, não toca em cobrancas/contratos/assinaturas.

CREATE TABLE "licenca_cortesias" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "assinatura_id" UUID NOT NULL,
  "cobranca_id" UUID NOT NULL,
  "dias" INTEGER NOT NULL,
  "justificativa" TEXT NOT NULL,
  "concedida_por" UUID NOT NULL,
  "vencimento_original" DATE NOT NULL,
  "fim_tolerancia" DATE NOT NULL,
  "limite_anterior" DATE NOT NULL,
  "limite_resultante" DATE NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "licenca_cortesias_pkey" PRIMARY KEY ("id"),
  CONSTRAINT licenca_cortesias_dias_check CHECK ("dias" > 0),
  CONSTRAINT licenca_cortesias_justificativa_check CHECK (char_length(btrim("justificativa")) >= 10),
  CONSTRAINT licenca_cortesias_limite_check CHECK ("limite_resultante" > "limite_anterior"),
  CONSTRAINT "licenca_cortesias_assinatura_id_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "licenca_cortesias_cobranca_id_fkey" FOREIGN KEY ("cobranca_id") REFERENCES "cobrancas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "licenca_cortesias_assinatura_id_created_at_idx" ON "licenca_cortesias"("assinatura_id", "created_at");
CREATE INDEX "licenca_cortesias_cobranca_id_idx" ON "licenca_cortesias"("cobranca_id");

-- Auditoria imutável: cada concessão é preservada para sempre (sem UPDATE nem DELETE).
CREATE OR REPLACE FUNCTION licenca_cortesias_imutavel() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'licenca_cortesias é somente de acréscimo' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_licenca_cortesias_imutavel BEFORE UPDATE OR DELETE ON "licenca_cortesias"
  FOR EACH ROW EXECUTE FUNCTION licenca_cortesias_imutavel();

-- Notificações internas: para o cliente da conveniência (padrão, comportamento atual) ou para a administração da plataforma.
ALTER TABLE "licenca_notificacoes" ADD COLUMN "destino" TEXT NOT NULL DEFAULT 'CLIENTE';
ALTER TABLE "licenca_notificacoes" ADD CONSTRAINT licenca_notificacoes_destino_check CHECK ("destino" IN ('CLIENTE', 'PLATAFORMA'));
