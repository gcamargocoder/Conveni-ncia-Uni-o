-- Assinatura e licenciamento (integração Asaas). Migration ADITIVA: só cria tabelas novas e dados de configuração
-- (os dois planos, SEM preço). Nenhuma tabela existente é alterada: vendas, estoque, caixa e usuários não são tocados.

CREATE TABLE "organizacoes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "nome" TEXT NOT NULL,
  "documento" TEXT,
  "email_cobranca" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "organizacoes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT organizacoes_documento_check CHECK ("documento" IS NULL OR "documento" ~ '^[0-9]{11}$|^[0-9]{14}$')
);

CREATE TABLE "planos" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "codigo" TEXT NOT NULL,
  "nome" TEXT NOT NULL,
  "meses_contrato" INTEGER,
  "valor_centavos" INTEGER,
  "adesao_centavos" INTEGER,
  "dias_aviso_atraso" INTEGER NOT NULL DEFAULT 5,
  "dias_suspensao" INTEGER NOT NULL DEFAULT 10,
  "politica_validada" BOOLEAN NOT NULL DEFAULT false,
  "ativo" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "planos_pkey" PRIMARY KEY ("id"),
  CONSTRAINT planos_codigo_check CHECK ("codigo" IN ('ANUAL', 'MENSAL')),
  CONSTRAINT planos_valor_check CHECK ("valor_centavos" IS NULL OR "valor_centavos" > 0),
  CONSTRAINT planos_adesao_check CHECK ("adesao_centavos" IS NULL OR "adesao_centavos" >= 0),
  CONSTRAINT planos_tolerancia_check CHECK ("dias_aviso_atraso" >= 0 AND "dias_suspensao" > "dias_aviso_atraso")
);
CREATE UNIQUE INDEX "planos_codigo_key" ON "planos"("codigo");

CREATE TABLE "assinaturas" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID NOT NULL,
  "plano_id" UUID NOT NULL,
  "estado" TEXT NOT NULL DEFAULT 'AGUARDANDO_PAGAMENTO',
  "asaas_customer_id" TEXT,
  "conciliada_ok_em" TIMESTAMPTZ(6),
  "conciliacao_tentada_em" TIMESTAMPTZ(6),
  "cancelamento_pedido_em" TIMESTAMPTZ(6),
  "cancelamento_motivo" TEXT,
  "cancelamento_efetivo_em" DATE,
  "override_estado" TEXT,
  "override_motivo" TEXT,
  "override_por" UUID,
  "override_em" TIMESTAMPTZ(6),
  "override_ate" DATE,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "assinaturas_pkey" PRIMARY KEY ("id"),
  CONSTRAINT assinaturas_estado_check CHECK ("estado" IN ('AGUARDANDO_PAGAMENTO', 'ATIVA', 'PROXIMA_DO_VENCIMENTO', 'PAGAMENTO_PENDENTE', 'EM_TOLERANCIA', 'SUSPENSA', 'CANCELADA', 'ENCERRADA')),
  CONSTRAINT assinaturas_override_check CHECK (
    ("override_estado" IS NULL AND "override_motivo" IS NULL AND "override_por" IS NULL)
    OR ("override_estado" IN ('SUSPENSA', 'LIBERADA') AND length(trim("override_motivo")) >= 10 AND "override_por" IS NOT NULL)
  ),
  CONSTRAINT assinaturas_override_liberada_check CHECK ("override_estado" IS DISTINCT FROM 'LIBERADA' OR "override_ate" IS NOT NULL)
);
CREATE INDEX "assinaturas_organizacao_id_idx" ON "assinaturas"("organizacao_id");
-- No máximo UMA assinatura vigente por organização (impede assinatura duplicada, inclusive em requisições simultâneas).
CREATE UNIQUE INDEX "assinaturas_vigente_unica" ON "assinaturas"("organizacao_id") WHERE "estado" NOT IN ('CANCELADA', 'ENCERRADA');

CREATE TABLE "contratos" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "assinatura_id" UUID NOT NULL,
  "ciclo_numero" INTEGER NOT NULL,
  "tipo" TEXT NOT NULL,
  "valor_mensal_centavos" INTEGER NOT NULL,
  "parcelas_previstas" INTEGER,
  "inicio" DATE NOT NULL,
  "fim" DATE,
  "status" TEXT NOT NULL DEFAULT 'AGUARDANDO_PAGAMENTO',
  "asaas_subscription_id" TEXT,
  "aceite_em" TIMESTAMPTZ(6) NOT NULL,
  "aceite_usuario_id" UUID,
  "aceite_ip" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "contratos_pkey" PRIMARY KEY ("id"),
  CONSTRAINT contratos_tipo_check CHECK ("tipo" IN ('ANUAL', 'MENSAL')),
  CONSTRAINT contratos_status_check CHECK ("status" IN ('AGUARDANDO_PAGAMENTO', 'ATIVO', 'ENCERRADO', 'CANCELADO')),
  CONSTRAINT contratos_valor_check CHECK ("valor_mensal_centavos" > 0),
  CONSTRAINT contratos_ciclo_check CHECK ("ciclo_numero" >= 1),
  CONSTRAINT contratos_anual_check CHECK (
    ("tipo" = 'ANUAL' AND "parcelas_previstas" = 12 AND "fim" IS NOT NULL)
    OR ("tipo" = 'MENSAL' AND "parcelas_previstas" IS NULL AND "fim" IS NULL)
  ),
  CONSTRAINT "contratos_assinatura_id_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "contratos_asaas_subscription_id_key" ON "contratos"("asaas_subscription_id");
-- Sem renovação duplicada: um único contrato por ciclo (a renovação cria o ciclo seguinte sob trava da assinatura).
CREATE UNIQUE INDEX "contratos_assinatura_id_ciclo_numero_key" ON "contratos"("assinatura_id", "ciclo_numero");

CREATE TABLE "cobrancas" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "contrato_id" UUID NOT NULL,
  "assinatura_id" UUID NOT NULL,
  "numero_parcela" INTEGER NOT NULL,
  "vencimento" DATE NOT NULL,
  "valor_centavos" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDENTE',
  "asaas_payment_id" TEXT,
  "asaas_status" TEXT,
  "fatura_url" TEXT,
  "paga_em" TIMESTAMPTZ(6),
  "ultimo_evento_em" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cobrancas_pkey" PRIMARY KEY ("id"),
  CONSTRAINT cobrancas_status_check CHECK ("status" IN ('PENDENTE', 'CONFIRMADA', 'RECUSADA', 'ESTORNADA', 'CANCELADA')),
  CONSTRAINT cobrancas_valor_check CHECK ("valor_centavos" > 0),
  CONSTRAINT cobrancas_parcela_check CHECK ("numero_parcela" >= 1),
  CONSTRAINT "cobrancas_contrato_id_fkey" FOREIGN KEY ("contrato_id") REFERENCES "contratos"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "cobrancas_assinatura_id_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "cobrancas_asaas_payment_id_key" ON "cobrancas"("asaas_payment_id");
CREATE UNIQUE INDEX "cobrancas_contrato_id_numero_parcela_key" ON "cobrancas"("contrato_id", "numero_parcela");
CREATE INDEX "cobrancas_assinatura_id_status_idx" ON "cobrancas"("assinatura_id", "status");
CREATE INDEX "cobrancas_vencimento_idx" ON "cobrancas"("vencimento");

-- Contrato anual: nunca mais de 12 cobranças (a 12ª encerra a recorrência); a cobrança herda a assinatura do contrato.
CREATE OR REPLACE FUNCTION cobrancas_limite_contrato() RETURNS trigger AS $$
DECLARE
  previstas INTEGER;
  assin UUID;
BEGIN
  SELECT parcelas_previstas, assinatura_id INTO previstas, assin FROM contratos WHERE id = NEW.contrato_id;
  IF previstas IS NOT NULL AND NEW.numero_parcela > previstas THEN
    RAISE EXCEPTION 'Contrato % prevê % cobranças; parcela % recusada', NEW.contrato_id, previstas, NEW.numero_parcela
      USING ERRCODE = 'check_violation';
  END IF;
  IF assin IS DISTINCT FROM NEW.assinatura_id THEN
    RAISE EXCEPTION 'A cobrança deve pertencer à mesma assinatura do contrato' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_cobrancas_limite_contrato BEFORE INSERT OR UPDATE OF contrato_id, numero_parcela, assinatura_id ON "cobrancas"
  FOR EACH ROW EXECUTE FUNCTION cobrancas_limite_contrato();

CREATE TABLE "eventos_asaas" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "asaas_event_id" TEXT NOT NULL,
  "tipo" TEXT NOT NULL,
  "recurso_id" TEXT,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECEBIDO',
  "erro" TEXT,
  "tentativas" INTEGER NOT NULL DEFAULT 0,
  "ocorrido_em" TIMESTAMPTZ(6),
  "recebido_em" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processado_em" TIMESTAMPTZ(6),
  CONSTRAINT "eventos_asaas_pkey" PRIMARY KEY ("id"),
  CONSTRAINT eventos_asaas_status_check CHECK ("status" IN ('RECEBIDO', 'PROCESSADO', 'IGNORADO', 'ERRO'))
);
CREATE UNIQUE INDEX "eventos_asaas_asaas_event_id_key" ON "eventos_asaas"("asaas_event_id");
CREATE INDEX "eventos_asaas_status_idx" ON "eventos_asaas"("status");
CREATE INDEX "eventos_asaas_recurso_id_idx" ON "eventos_asaas"("recurso_id");

CREATE TABLE "licenca_historico" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "assinatura_id" UUID,
  "organizacao_id" UUID,
  "tipo" TEXT NOT NULL,
  "de_estado" TEXT,
  "para_estado" TEXT,
  "origem" TEXT NOT NULL,
  "acao" TEXT,
  "motivo" TEXT,
  "usuario_id" UUID,
  "detalhes" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "licenca_historico_pkey" PRIMARY KEY ("id"),
  CONSTRAINT licenca_historico_tipo_check CHECK ("tipo" IN ('ESTADO', 'ACAO')),
  CONSTRAINT licenca_historico_estado_check CHECK ("tipo" <> 'ESTADO' OR ("assinatura_id" IS NOT NULL AND "para_estado" IS NOT NULL)),
  CONSTRAINT licenca_historico_origem_check CHECK ("origem" IN ('WEBHOOK', 'CONCILIACAO', 'SISTEMA', 'CLIENTE', 'ADMIN')),
  CONSTRAINT "licenca_historico_assinatura_id_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "licenca_historico_assinatura_id_created_at_idx" ON "licenca_historico"("assinatura_id", "created_at");
-- Trilha de auditoria: só se acrescenta, nunca se altera nem se apaga.
CREATE OR REPLACE FUNCTION licenca_historico_imutavel() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'licenca_historico é somente de acréscimo' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_licenca_historico_imutavel BEFORE UPDATE OR DELETE ON "licenca_historico"
  FOR EACH ROW EXECUTE FUNCTION licenca_historico_imutavel();

CREATE TABLE "licenca_notificacoes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organizacao_id" UUID NOT NULL,
  "assinatura_id" UUID NOT NULL,
  "tipo" TEXT NOT NULL,
  "chave" TEXT NOT NULL,
  "severidade" TEXT NOT NULL DEFAULT 'INFO',
  "titulo" TEXT NOT NULL,
  "mensagem" TEXT NOT NULL,
  "lida_em" TIMESTAMPTZ(6),
  "email_status" TEXT NOT NULL DEFAULT 'NAO_CONFIGURADO',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "licenca_notificacoes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT licenca_notificacoes_severidade_check CHECK ("severidade" IN ('INFO', 'AVISO', 'CRITICA')),
  CONSTRAINT licenca_notificacoes_email_check CHECK ("email_status" IN ('NAO_CONFIGURADO', 'ENVIADO', 'FALHA')),
  CONSTRAINT "licenca_notificacoes_organizacao_id_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "licenca_notificacoes_assinatura_id_fkey" FOREIGN KEY ("assinatura_id") REFERENCES "assinaturas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "licenca_notificacoes_assinatura_id_chave_key" ON "licenca_notificacoes"("assinatura_id", "chave");
CREATE INDEX "licenca_notificacoes_organizacao_id_lida_em_idx" ON "licenca_notificacoes"("organizacao_id", "lida_em");

ALTER TABLE "assinaturas" ADD CONSTRAINT "assinaturas_organizacao_id_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "assinaturas" ADD CONSTRAINT "assinaturas_plano_id_fkey" FOREIGN KEY ("plano_id") REFERENCES "planos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "licenca_historico" ADD CONSTRAINT "licenca_historico_organizacao_id_fkey" FOREIGN KEY ("organizacao_id") REFERENCES "organizacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Configuração inicial: os DOIS planos, SEM preço (valor_centavos NULL). Nenhuma contratação é possível até o
-- proprietário definir os valores; nenhum preço é presumido. As tolerâncias seguem a regra aprovada (5 e 10 dias).
INSERT INTO "planos" ("codigo", "nome", "meses_contrato") VALUES
  ('ANUAL', 'Plano anual (contrato de 12 meses)', 12),
  ('MENSAL', 'Plano mensal (recorrência contínua)', NULL);
