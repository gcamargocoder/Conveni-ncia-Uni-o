-- ADESÃO OBRIGATÓRIA: prazo de 5 dias corridos para contratar, cortesia administrativa de adesão e bloqueio por falta de contratação.
-- Migration ADITIVA (só tabelas novas): não altera nenhuma tabela existente nem dado existente. Nada é iniciado por ela:
-- o prazo só nasce quando a exigência é apresentada ao cliente, com a política ligada (ADESAO_OBRIGATORIA_ATIVA).

CREATE TABLE "licenca_adesoes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID NOT NULL,
  -- instante da PRIMEIRA apresentação da exigência (única fonte de verdade do prazo; nunca reinicia)
  "exigida_em" TIMESTAMPTZ(6) NOT NULL,
  "prazo_original_ate" TIMESTAMPTZ(6) NOT NULL,
  -- preenchido quando o primeiro pagamento é confirmado: a exigência de contratar deixa de existir
  "concluida_em" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "licenca_adesoes_pkey" PRIMARY KEY ("id"),
  -- cinco dias corridos, exatamente: o banco não aceita outro prazo
  CONSTRAINT "licenca_adesoes_prazo_chk" CHECK ("prazo_original_ate" = "exigida_em" + INTERVAL '5 days'),
  CONSTRAINT "licenca_adesoes_organizacao_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
-- uma única exigência por organização: duas requisições simultâneas nunca criam dois prazos
CREATE UNIQUE INDEX "licenca_adesoes_organizacao_key" ON "licenca_adesoes"("organizacao_id");

-- Os campos de início e de prazo são imutáveis; só `concluida_em` pode ser preenchido (uma vez). Nunca apaga.
CREATE OR REPLACE FUNCTION licenca_adesoes_protegida() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'licenca_adesoes não pode ser apagada' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."organizacao_id" IS DISTINCT FROM OLD."organizacao_id" OR NEW."exigida_em" IS DISTINCT FROM OLD."exigida_em" OR NEW."prazo_original_ate" IS DISTINCT FROM OLD."prazo_original_ate" THEN
    RAISE EXCEPTION 'o início e o prazo da adesão não podem ser alterados' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."concluida_em" IS NOT NULL AND NEW."concluida_em" IS DISTINCT FROM OLD."concluida_em" THEN
    RAISE EXCEPTION 'a conclusão da adesão não pode ser alterada' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_licenca_adesoes_protegida BEFORE UPDATE OR DELETE ON "licenca_adesoes"
  FOR EACH ROW EXECUTE FUNCTION licenca_adesoes_protegida();

-- Cortesia de ADESÃO INICIAL (distinta da cortesia de parcela vencida, `licenca_cortesias`): só acréscimo, auditável, sem sobrescrever o prazo original.
CREATE TABLE "licenca_adesao_cortesias" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID NOT NULL,
  "dias" INTEGER NOT NULL,
  "justificativa" TEXT NOT NULL,
  "concedida_por" UUID NOT NULL,
  -- prazo original da adesão no momento da concessão (nulo = a exigência ainda não tinha começado)
  "prazo_original_ate" TIMESTAMPTZ(6),
  "limite_anterior" TIMESTAMPTZ(6),
  "limite_resultante" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "licenca_adesao_cortesias_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "licenca_adesao_cortesias_dias_chk" CHECK ("dias" BETWEEN 1 AND 365),
  CONSTRAINT "licenca_adesao_cortesias_justificativa_chk" CHECK (char_length(btrim("justificativa")) >= 10),
  CONSTRAINT "licenca_adesao_cortesias_limite_chk" CHECK ("limite_anterior" IS NULL OR "limite_resultante" > "limite_anterior"),
  CONSTRAINT "licenca_adesao_cortesias_organizacao_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "licenca_adesao_cortesias_admin_fkey" FOREIGN KEY ("concedida_por") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "licenca_adesao_cortesias_organizacao_idx" ON "licenca_adesao_cortesias"("organizacao_id", "created_at");

CREATE OR REPLACE FUNCTION licenca_adesao_cortesias_imutavel() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'licenca_adesao_cortesias é somente de acréscimo' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_licenca_adesao_cortesias_imutavel BEFORE UPDATE OR DELETE ON "licenca_adesao_cortesias"
  FOR EACH ROW EXECUTE FUNCTION licenca_adesao_cortesias_imutavel();
