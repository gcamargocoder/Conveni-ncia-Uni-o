-- Proteções do Asaas, dados de cobrança do cliente e regularização de 7 dias da recorrência interrompida.
-- Só ACRESCENTA: nenhuma coluna existente é alterada ou apagada, nenhum dado é reescrito (exceto marcar contratos anuais já
-- vinculados ao Asaas para a verificação do limite de 12 cobranças).

-- 1) Dados de cobrança do cliente (exigidos pelo Checkout do Asaas). Nulos nos registros antigos.
ALTER TABLE "organizacoes"
  ADD COLUMN "telefone" TEXT,
  ADD COLUMN "cep" TEXT,
  ADD COLUMN "logradouro" TEXT,
  ADD COLUMN "numero" TEXT,
  ADD COLUMN "complemento" TEXT,
  ADD COLUMN "bairro" TEXT,
  ADD COLUMN "cidade" TEXT,
  ADD COLUMN "uf" TEXT;

ALTER TABLE "contrato_aceites"
  ADD COLUMN "contratante_telefone" TEXT,
  ADD COLUMN "contratante_cep" TEXT,
  ADD COLUMN "contratante_logradouro" TEXT,
  ADD COLUMN "contratante_numero" TEXT,
  ADD COLUMN "contratante_complemento" TEXT,
  ADD COLUMN "contratante_bairro" TEXT,
  ADD COLUMN "contratante_cidade" TEXT,
  ADD COLUMN "contratante_uf" TEXT;

-- Os dados de cobrança passam a fazer parte da EVIDÊNCIA imutável do aceite (como nome, documento e e-mail).
CREATE OR REPLACE FUNCTION contrato_aceites_imutavel() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'contrato_aceites é somente de acréscimo: não pode ser apagado' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."id", NEW."organizacao_id", NEW."finalidade", NEW."usuario_id", NEW."usuario_nome", NEW."usuario_email",
      NEW."contratante_nome", NEW."contratante_documento", NEW."contratante_email", NEW."plano_codigo",
      NEW."valor_mensal_centavos", NEW."condicoes", NEW."versao_contrato", NEW."conteudo", NEW."conteudo_sha256",
      NEW."checkbox_marcado", NEW."checkbox_texto", NEW."aceite_em", NEW."data_referencia", NEW."ip", NEW."user_agent", NEW."created_at",
      NEW."contratante_telefone", NEW."contratante_cep", NEW."contratante_logradouro", NEW."contratante_numero",
      NEW."contratante_complemento", NEW."contratante_bairro", NEW."contratante_cidade", NEW."contratante_uf")
     IS DISTINCT FROM
     (OLD."id", OLD."organizacao_id", OLD."finalidade", OLD."usuario_id", OLD."usuario_nome", OLD."usuario_email",
      OLD."contratante_nome", OLD."contratante_documento", OLD."contratante_email", OLD."plano_codigo",
      OLD."valor_mensal_centavos", OLD."condicoes", OLD."versao_contrato", OLD."conteudo", OLD."conteudo_sha256",
      OLD."checkbox_marcado", OLD."checkbox_texto", OLD."aceite_em", OLD."data_referencia", OLD."ip", OLD."user_agent", OLD."created_at",
      OLD."contratante_telefone", OLD."contratante_cep", OLD."contratante_logradouro", OLD."contratante_numero",
      OLD."contratante_complemento", OLD."contratante_bairro", OLD."contratante_cidade", OLD."contratante_uf") THEN
    RAISE EXCEPTION 'contrato_aceites: a evidência do aceite não pode ser alterada' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD."checkout_id" IS NOT NULL AND NEW."checkout_id" IS DISTINCT FROM OLD."checkout_id")
     OR (OLD."assinatura_id" IS NOT NULL AND NEW."assinatura_id" IS DISTINCT FROM OLD."assinatura_id")
     OR (OLD."contrato_id" IS NOT NULL AND NEW."contrato_id" IS DISTINCT FROM OLD."contrato_id") THEN
    RAISE EXCEPTION 'contrato_aceites: um vínculo já preenchido não pode ser trocado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 2) Limite de cobranças do contrato no Asaas (Plano A = 12) e marca de encerramento feito POR NÓS.
ALTER TABLE "contratos"
  ADD COLUMN "limite_asaas_status" TEXT NOT NULL DEFAULT 'NAO_APLICAVEL',
  ADD COLUMN "limite_asaas_esperado" INTEGER,
  ADD COLUMN "limite_asaas_valor" INTEGER,
  ADD COLUMN "limite_asaas_verificado_em" TIMESTAMPTZ(6),
  ADD COLUMN "limite_asaas_tentativas" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "limite_asaas_motivo" TEXT,
  ADD COLUMN "asaas_encerrada_por_nos_em" TIMESTAMPTZ(6);

ALTER TABLE "contratos"
  ADD CONSTRAINT "contratos_limite_asaas_status_chk" CHECK ("limite_asaas_status" IN ('NAO_APLICAVEL', 'PENDENTE', 'CONFIRMADO', 'CORRIGIDO', 'NAO_CONFIRMADO'));

-- Contratos de prazo fechado já ligados ao Asaas passam a ser verificados (nada é presumido como confirmado).
UPDATE "contratos"
   SET "limite_asaas_status" = 'PENDENTE', "limite_asaas_esperado" = "parcelas_previstas"
 WHERE "parcelas_previstas" IS NOT NULL AND "asaas_subscription_id" IS NOT NULL AND "status" NOT IN ('CANCELADO', 'ENCERRADO');

-- 3) Interrupção da recorrência no Asaas (SUBSCRIPTION_DELETED/INACTIVATED) e prazo de regularização de 7 dias corridos.
CREATE TABLE "licenca_interrupcoes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID NOT NULL,
  "assinatura_id" UUID NOT NULL,
  "contrato_id" UUID NOT NULL,
  "asaas_subscription_id" TEXT NOT NULL,
  "origem" TEXT NOT NULL,
  "evento" TEXT NOT NULL,
  "inicio" DATE NOT NULL,
  "ultimo_dia" DATE NOT NULL,
  "estado" TEXT NOT NULL DEFAULT 'ABERTA',
  "detectada_em" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "encerrada_em" TIMESTAMPTZ(6),
  "encerrada_motivo" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "licenca_interrupcoes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "licenca_interrupcoes_origem_chk" CHECK ("origem" IN ('WEBHOOK', 'CONCILIACAO')),
  CONSTRAINT "licenca_interrupcoes_estado_chk" CHECK ("estado" IN ('ABERTA', 'REGULARIZADA')),
  -- 7 dias corridos depois do dia da interrupção (último dia ainda liberado); a suspensão vale a partir do dia seguinte.
  CONSTRAINT "licenca_interrupcoes_prazo_chk" CHECK ("ultimo_dia" = "inicio" + 7),
  CONSTRAINT "licenca_interrupcoes_encerramento_chk" CHECK (("estado" = 'ABERTA') = ("encerrada_em" IS NULL))
);

ALTER TABLE "licenca_interrupcoes"
  ADD CONSTRAINT "licenca_interrupcoes_organizacao_id_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "licenca_interrupcoes_assinatura_id_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "licenca_interrupcoes_contrato_id_fkey" FOREIGN KEY ("contrato_id") REFERENCES "contratos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Idempotência: a MESMA assinatura do Asaas interrompe o MESMO contrato uma única vez (eventos duplicados, DELETED + INACTIVATED, conciliação).
CREATE UNIQUE INDEX "licenca_interrupcoes_contrato_sub_uk" ON "licenca_interrupcoes"("contrato_id", "asaas_subscription_id");
CREATE INDEX "licenca_interrupcoes_estado_idx" ON "licenca_interrupcoes"("estado");
CREATE INDEX "licenca_interrupcoes_assinatura_id_idx" ON "licenca_interrupcoes"("assinatura_id");

-- Somente de acréscimo: nunca apagada; o prazo e a identidade não mudam; REGULARIZADA é estado final.
CREATE OR REPLACE FUNCTION licenca_interrupcoes_protegida() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'licenca_interrupcoes é somente de acréscimo: não pode ser apagada' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."id", NEW."organizacao_id", NEW."assinatura_id", NEW."contrato_id", NEW."asaas_subscription_id", NEW."origem", NEW."evento", NEW."inicio", NEW."ultimo_dia", NEW."detectada_em")
     IS DISTINCT FROM
     (OLD."id", OLD."organizacao_id", OLD."assinatura_id", OLD."contrato_id", OLD."asaas_subscription_id", OLD."origem", OLD."evento", OLD."inicio", OLD."ultimo_dia", OLD."detectada_em") THEN
    RAISE EXCEPTION 'licenca_interrupcoes: o prazo e a identidade da interrupção não podem ser alterados' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."estado" = 'REGULARIZADA' AND (NEW."estado" IS DISTINCT FROM OLD."estado" OR NEW."encerrada_em" IS DISTINCT FROM OLD."encerrada_em" OR NEW."encerrada_motivo" IS DISTINCT FROM OLD."encerrada_motivo") THEN
    RAISE EXCEPTION 'licenca_interrupcoes: uma interrupção regularizada não muda mais' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "trg_licenca_interrupcoes_protegida" BEFORE UPDATE OR DELETE ON "licenca_interrupcoes"
  FOR EACH ROW EXECUTE FUNCTION licenca_interrupcoes_protegida();
