-- Controle ADMINISTRATIVO de multas (cancelamento antecipado) e restituições (descontinuação, arrependimento, outros).
-- Só REGISTRA e ACOMPANHA o que a SYSGC decide e executa manualmente, fora do sistema: nada aqui cobra, estorna ou chama o Asaas.
-- Calculado ≠ decidido ≠ executado: cada etapa tem suas próprias colunas, responsável e data. Registros financeiros nunca são
-- apagados e, depois de um estado final, nunca mais mudam (gatilhos). Somente acrescenta tabelas; nada existente é alterado,
-- exceto o CHECK dos eventos da auditoria da plataforma (acrescenta FINANCEIRO_ACAO).

-- ============================================================================ multas
CREATE TABLE "multas_cancelamento" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "assinatura_id" UUID NOT NULL,
  "organizacao_id" UUID NOT NULL,
  "valor_calculado_centavos" INTEGER NOT NULL,           -- calculado NO PEDIDO (20% do saldo restante); informativo
  "data_calculo" DATE NOT NULL,
  "parcelas" JSONB NOT NULL,                             -- parcelas consideradas no cálculo
  "valor_final_centavos" INTEGER,                        -- definido no TRATAMENTO (com a data efetiva); NULL = ainda não tratada
  "tratada_em" TIMESTAMPTZ(6),
  "tratada_por" UUID,
  "estado" TEXT NOT NULL DEFAULT 'PENDENTE',
  "recebido_centavos" INTEGER NOT NULL DEFAULT 0,        -- soma dos recebimentos registrados (cada um em multa_recebimentos)
  "perdoado_centavos" INTEGER NOT NULL DEFAULT 0,
  "perdoada_em" TIMESTAMPTZ(6),
  "data_perdao" DATE,
  "perdoada_por" UUID,
  "justificativa_perdao" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "multas_cancelamento_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "multas_cancelamento_assinatura_id_key" UNIQUE ("assinatura_id"),
  CONSTRAINT "multas_cancelamento_assinatura_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "multas_cancelamento_organizacao_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "multas_cancelamento_tratada_por_fkey" FOREIGN KEY ("tratada_por") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "multas_cancelamento_perdoada_por_fkey" FOREIGN KEY ("perdoada_por") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT multas_estado_check CHECK ("estado" IN ('PENDENTE', 'RECEBIDA', 'PERDOADA', 'SEM_VALOR')),
  CONSTRAINT multas_valores_check CHECK (
    "valor_calculado_centavos" > 0 AND "recebido_centavos" >= 0 AND "perdoado_centavos" >= 0
    AND ("valor_final_centavos" IS NULL OR "valor_final_centavos" >= 0)
    -- nunca recebe/perdoa mais do que o valor final; antes do tratamento nada é recebido nem perdoado
    AND ("valor_final_centavos" IS NOT NULL OR ("recebido_centavos" = 0 AND "perdoado_centavos" = 0))
    AND ("valor_final_centavos" IS NULL OR "recebido_centavos" + "perdoado_centavos" <= "valor_final_centavos")
  ),
  CONSTRAINT multas_estado_coerente_check CHECK (
    ("estado" = 'PENDENTE' AND ("valor_final_centavos" IS NULL OR "recebido_centavos" + "perdoado_centavos" < "valor_final_centavos") AND "perdoado_centavos" = 0)
    OR ("estado" = 'RECEBIDA' AND "valor_final_centavos" > 0 AND "recebido_centavos" = "valor_final_centavos" AND "perdoado_centavos" = 0)
    OR ("estado" = 'PERDOADA' AND "perdoado_centavos" > 0 AND "recebido_centavos" + "perdoado_centavos" = "valor_final_centavos"
        AND "perdoada_em" IS NOT NULL AND "perdoada_por" IS NOT NULL AND "data_perdao" IS NOT NULL AND length(btrim("justificativa_perdao")) >= 10)
    OR ("estado" = 'SEM_VALOR' AND "valor_final_centavos" = 0 AND "recebido_centavos" = 0 AND "perdoado_centavos" = 0)
  ),
  CONSTRAINT multas_tratamento_check CHECK (("valor_final_centavos" IS NULL) = ("tratada_em" IS NULL) AND ("valor_final_centavos" IS NULL) = ("tratada_por" IS NULL))
);
CREATE INDEX "multas_cancelamento_estado_idx" ON "multas_cancelamento"("estado");

-- Cada recebimento (parcial ou total) é uma linha própria, somente de acréscimo.
CREATE TABLE "multa_recebimentos" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "multa_id" UUID NOT NULL,
  "valor_centavos" INTEGER NOT NULL,
  "recebido_em" DATE NOT NULL,                           -- data em que o dinheiro entrou (informada pelo responsável)
  "registrado_por" UUID NOT NULL,
  "comprovante_ref" TEXT,
  "observacao" TEXT,
  "chave" TEXT NOT NULL,                                 -- idempotência: o mesmo envio repetido não grava duas vezes
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "multa_recebimentos_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "multa_recebimentos_multa_chave_key" UNIQUE ("multa_id", "chave"),
  CONSTRAINT "multa_recebimentos_multa_fkey" FOREIGN KEY ("multa_id") REFERENCES "multas_cancelamento"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "multa_recebimentos_por_fkey" FOREIGN KEY ("registrado_por") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT multa_recebimentos_valor_check CHECK ("valor_centavos" > 0)
);
CREATE INDEX "multa_recebimentos_multa_id_idx" ON "multa_recebimentos"("multa_id");

-- ============================================================================ restituições
CREATE TABLE "restituicoes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "assinatura_id" UUID NOT NULL,
  "organizacao_id" UUID NOT NULL,
  "origem" TEXT NOT NULL,
  "motivo" TEXT NOT NULL,
  "estado" TEXT NOT NULL DEFAULT 'PENDENTE',
  "valor_calculado_centavos" INTEGER NOT NULL,
  "valor_aprovado_centavos" INTEGER,
  "valor_restituido_centavos" INTEGER,
  "solicitada_em" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "solicitada_por_tipo" TEXT NOT NULL,
  "solicitada_por" UUID,
  "aprovada_em" TIMESTAMPTZ(6),
  "aprovada_por" UUID,
  "executada_em" DATE,                                   -- data em que a restituição foi feita FORA do sistema
  "executada_registrada_em" TIMESTAMPTZ(6),
  "executada_por" UUID,
  "cancelada_em" TIMESTAMPTZ(6),
  "cancelada_por" UUID,
  "justificativa" TEXT,
  "observacoes" TEXT,
  "comprovante_ref" TEXT,
  "chave" TEXT,                                          -- idempotência da abertura manual (OUTRO)
  "detalhes" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "restituicoes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restituicoes_chave_key" UNIQUE ("chave"),
  CONSTRAINT "restituicoes_assinatura_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "restituicoes_organizacao_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "restituicoes_aprovada_por_fkey" FOREIGN KEY ("aprovada_por") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "restituicoes_executada_por_fkey" FOREIGN KEY ("executada_por") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "restituicoes_cancelada_por_fkey" FOREIGN KEY ("cancelada_por") REFERENCES "administradores_plataforma"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT restituicoes_origem_check CHECK ("origem" IN ('DESCONTINUACAO', 'ARREPENDIMENTO', 'OUTRO')),
  CONSTRAINT restituicoes_estado_check CHECK ("estado" IN ('PENDENTE', 'APROVADA', 'EXECUTADA', 'CANCELADA')),
  CONSTRAINT restituicoes_solicitante_check CHECK ("solicitada_por_tipo" IN ('CLIENTE', 'ADMIN', 'SISTEMA')),
  CONSTRAINT restituicoes_motivo_check CHECK (length(btrim("motivo")) >= 3),
  CONSTRAINT restituicoes_valores_check CHECK (
    "valor_calculado_centavos" >= 0
    AND ("valor_aprovado_centavos" IS NULL OR "valor_aprovado_centavos" >= 0)
    AND ("valor_restituido_centavos" IS NULL OR ("valor_restituido_centavos" > 0 AND "valor_restituido_centavos" <= "valor_aprovado_centavos"))
  ),
  CONSTRAINT restituicoes_estado_coerente_check CHECK (
    ("estado" = 'PENDENTE' AND "valor_aprovado_centavos" IS NULL AND "valor_restituido_centavos" IS NULL AND "executada_em" IS NULL AND "cancelada_em" IS NULL)
    OR ("estado" = 'APROVADA' AND "valor_aprovado_centavos" IS NOT NULL AND "aprovada_em" IS NOT NULL AND "aprovada_por" IS NOT NULL
        AND "valor_restituido_centavos" IS NULL AND "executada_em" IS NULL AND "cancelada_em" IS NULL)
    OR ("estado" = 'EXECUTADA' AND "valor_aprovado_centavos" IS NOT NULL AND "aprovada_em" IS NOT NULL AND "aprovada_por" IS NOT NULL
        AND "valor_restituido_centavos" IS NOT NULL AND "executada_em" IS NOT NULL AND "executada_registrada_em" IS NOT NULL AND "executada_por" IS NOT NULL AND "cancelada_em" IS NULL)
    OR ("estado" = 'CANCELADA' AND "cancelada_em" IS NOT NULL AND "cancelada_por" IS NOT NULL AND length(btrim("justificativa")) >= 10 AND "valor_restituido_centavos" IS NULL AND "executada_em" IS NULL)
  )
);
CREATE INDEX "restituicoes_estado_idx" ON "restituicoes"("estado");
CREATE INDEX "restituicoes_assinatura_id_idx" ON "restituicoes"("assinatura_id");
-- No máximo UMA restituição viva por assinatura para cada origem legal (cliques/requisições repetidas não duplicam).
CREATE UNIQUE INDEX "restituicoes_origem_viva_key" ON "restituicoes"("assinatura_id", "origem") WHERE "origem" IN ('DESCONTINUACAO', 'ARREPENDIMENTO') AND "estado" <> 'CANCELADA';

-- ============================================================================ histórico (somente acréscimo)
CREATE TABLE "financeiro_historico" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "entidade" TEXT NOT NULL,                              -- MULTA | RESTITUICAO
  "entidade_id" UUID NOT NULL,
  "assinatura_id" UUID NOT NULL,
  "operacao" TEXT NOT NULL,
  "estado_anterior" TEXT,
  "estado_novo" TEXT,
  "valores_anteriores" JSONB,
  "valores_novos" JSONB,
  "ator_tipo" TEXT NOT NULL,
  "ator_id" UUID,
  "justificativa" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "financeiro_historico_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "financeiro_historico_assinatura_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT financeiro_historico_entidade_check CHECK ("entidade" IN ('MULTA', 'RESTITUICAO')),
  CONSTRAINT financeiro_historico_ator_check CHECK ("ator_tipo" IN ('ADMIN', 'CLIENTE', 'SISTEMA'))
);
CREATE INDEX "financeiro_historico_entidade_idx" ON "financeiro_historico"("entidade", "entidade_id", "created_at");
CREATE INDEX "financeiro_historico_assinatura_idx" ON "financeiro_historico"("assinatura_id", "created_at");

-- ============================================================================ gatilhos de integridade
CREATE OR REPLACE FUNCTION financeiro_somente_acrescimo() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Registro financeiro somente de acréscimo: não pode ser alterado nem apagado (%).', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_financeiro_historico_imutavel BEFORE UPDATE OR DELETE ON "financeiro_historico" FOR EACH ROW EXECUTE FUNCTION financeiro_somente_acrescimo();
CREATE TRIGGER trg_multa_recebimentos_imutavel BEFORE UPDATE OR DELETE ON "multa_recebimentos" FOR EACH ROW EXECUTE FUNCTION financeiro_somente_acrescimo();

-- Multas e restituições: nunca apagadas; depois de um estado FINAL (RECEBIDA, PERDOADA, SEM_VALOR, EXECUTADA, CANCELADA) nada muda.
CREATE OR REPLACE FUNCTION financeiro_estado_final_imutavel() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Registro financeiro não pode ser apagado (%).', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.estado IN ('RECEBIDA', 'PERDOADA', 'SEM_VALOR', 'EXECUTADA', 'CANCELADA') THEN
    RAISE EXCEPTION 'Registro financeiro já finalizado (%): não pode mais ser alterado.', OLD.estado USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- campos de prova que nunca mudam depois de gravados
  IF OLD.assinatura_id <> NEW.assinatura_id OR OLD.organizacao_id <> NEW.organizacao_id OR OLD.valor_calculado_centavos <> NEW.valor_calculado_centavos THEN
    RAISE EXCEPTION 'Vínculo e valor calculado são imutáveis (%).', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_multas_estado_final BEFORE UPDATE OR DELETE ON "multas_cancelamento" FOR EACH ROW EXECUTE FUNCTION financeiro_estado_final_imutavel();
CREATE TRIGGER trg_restituicoes_estado_final BEFORE UPDATE OR DELETE ON "restituicoes" FOR EACH ROW EXECUTE FUNCTION financeiro_estado_final_imutavel();

-- ============================================================================ auditoria da plataforma
ALTER TABLE "auditoria_plataforma" DROP CONSTRAINT auditoria_plataforma_evento_check;
ALTER TABLE "auditoria_plataforma" ADD CONSTRAINT auditoria_plataforma_evento_check CHECK ("evento" IN (
  'LOGIN_OK', 'LOGIN_FALHA', 'LOGIN_BLOQUEADO', 'LOGOUT', 'SESSOES_REVOGADAS',
  'SENHA_ALTERADA', 'ADMIN_CRIADO', 'ADMIN_DESATIVADO', 'SENHA_RECUPERADA', 'FINANCEIRO_ACAO'
));
