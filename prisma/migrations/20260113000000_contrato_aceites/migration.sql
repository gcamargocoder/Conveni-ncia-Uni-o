-- Prova do aceite do contrato eletrônico (versionado, imutável, com hash conferido pelo banco).
-- Somente acrescenta: não altera dados existentes nem as tabelas de licenciamento (só passam a ser referenciadas por FK).

CREATE TABLE "contrato_aceites" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID NOT NULL,
  "finalidade" TEXT NOT NULL DEFAULT 'CONTRATACAO',
  "usuario_id" UUID,
  "usuario_nome" TEXT,
  "usuario_email" TEXT,
  "contratante_nome" TEXT NOT NULL,
  "contratante_documento" TEXT NOT NULL,
  "contratante_email" TEXT,
  "plano_codigo" TEXT NOT NULL,
  "valor_mensal_centavos" INTEGER NOT NULL,
  "condicoes" JSONB NOT NULL,
  "versao_contrato" TEXT NOT NULL,
  "conteudo" TEXT NOT NULL,
  "conteudo_sha256" TEXT NOT NULL,
  "checkbox_marcado" BOOLEAN NOT NULL,
  "checkbox_texto" TEXT NOT NULL,
  "aceite_em" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "data_referencia" DATE NOT NULL,
  "ip" TEXT,
  "user_agent" TEXT,
  "checkout_id" UUID,
  "assinatura_id" UUID,
  "contrato_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "contrato_aceites_pkey" PRIMARY KEY ("id"),
  CONSTRAINT contrato_aceites_finalidade_check CHECK ("finalidade" IN ('CONTRATACAO', 'RENOVACAO')),
  CONSTRAINT contrato_aceites_plano_check CHECK ("plano_codigo" IN ('ANUAL', 'MENSAL')),
  CONSTRAINT contrato_aceites_valor_check CHECK ("valor_mensal_centavos" > 0),
  CONSTRAINT contrato_aceites_condicoes_check CHECK (jsonb_typeof("condicoes") = 'object'),
  CONSTRAINT contrato_aceites_conteudo_check CHECK (char_length(btrim("conteudo")) > 0 AND char_length(btrim("versao_contrato")) > 0 AND char_length(btrim("checkbox_texto")) > 0),
  -- Sem caixa marcada não existe aceite: nem por SQL direto.
  CONSTRAINT contrato_aceites_checkbox_check CHECK ("checkbox_marcado" IS TRUE),
  -- O banco recalcula o SHA-256 do texto gravado e recusa se não conferir (mesma conta de lib/contrato/hash.ts).
  CONSTRAINT contrato_aceites_hash_check CHECK ("conteudo_sha256" = encode(sha256(convert_to("conteudo", 'UTF8')), 'hex')),
  CONSTRAINT "contrato_aceites_organizacao_id_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "contrato_aceites_checkout_id_fkey" FOREIGN KEY ("checkout_id") REFERENCES "licenca_checkouts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "contrato_aceites_assinatura_id_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "contrato_aceites_contrato_id_fkey" FOREIGN KEY ("contrato_id") REFERENCES "contratos"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "contrato_aceites_checkout_id_key" ON "contrato_aceites"("checkout_id");
CREATE UNIQUE INDEX "contrato_aceites_contrato_id_key" ON "contrato_aceites"("contrato_id");
CREATE INDEX "contrato_aceites_organizacao_id_aceite_em_idx" ON "contrato_aceites"("organizacao_id", "aceite_em");
CREATE INDEX "contrato_aceites_assinatura_id_idx" ON "contrato_aceites"("assinatura_id");

-- Cliques repetidos: no máximo UM aceite ainda não usado por (organização, usuário, plano, finalidade, texto exato).
CREATE UNIQUE INDEX contrato_aceites_pendente_uk ON "contrato_aceites"("organizacao_id", "usuario_id", "plano_codigo", "finalidade", "conteudo_sha256")
  WHERE "checkout_id" IS NULL AND "contrato_id" IS NULL;

-- Evidência IMUTÁVEL: nada é apagado e nenhum campo de prova muda. Só os vínculos (checkout/assinatura/contrato) podem ser
-- preenchidos, UMA vez (de NULL para um valor), quando o aceite é usado numa contratação.
CREATE OR REPLACE FUNCTION contrato_aceites_imutavel() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'contrato_aceites é somente de acréscimo: não pode ser apagado' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."id", NEW."organizacao_id", NEW."finalidade", NEW."usuario_id", NEW."usuario_nome", NEW."usuario_email",
      NEW."contratante_nome", NEW."contratante_documento", NEW."contratante_email", NEW."plano_codigo",
      NEW."valor_mensal_centavos", NEW."condicoes", NEW."versao_contrato", NEW."conteudo", NEW."conteudo_sha256",
      NEW."checkbox_marcado", NEW."checkbox_texto", NEW."aceite_em", NEW."data_referencia", NEW."ip", NEW."user_agent", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."organizacao_id", OLD."finalidade", OLD."usuario_id", OLD."usuario_nome", OLD."usuario_email",
      OLD."contratante_nome", OLD."contratante_documento", OLD."contratante_email", OLD."plano_codigo",
      OLD."valor_mensal_centavos", OLD."condicoes", OLD."versao_contrato", OLD."conteudo", OLD."conteudo_sha256",
      OLD."checkbox_marcado", OLD."checkbox_texto", OLD."aceite_em", OLD."data_referencia", OLD."ip", OLD."user_agent", OLD."created_at") THEN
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
CREATE TRIGGER trg_contrato_aceites_imutavel BEFORE UPDATE OR DELETE ON "contrato_aceites"
  FOR EACH ROW EXECUTE FUNCTION contrato_aceites_imutavel();
