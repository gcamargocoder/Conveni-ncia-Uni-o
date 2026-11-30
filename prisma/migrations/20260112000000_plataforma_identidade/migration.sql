-- Identidade e sessão da PLATAFORMA (SYSGC), independentes dos usuários operacionais.
-- Somente acrescenta: não altera nem lê `usuarios`/`sessoes`; o gatilho de conta única (INSERT em `usuarios`) não se aplica aqui.

CREATE TABLE "administradores_plataforma" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "email" TEXT NOT NULL,
  "nome" TEXT NOT NULL,
  "senha_hash" TEXT NOT NULL,
  "ativo" BOOLEAN NOT NULL DEFAULT true,
  "senha_alterada_em" TIMESTAMPTZ(6),
  "ultimo_login_em" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "administradores_plataforma_pkey" PRIMARY KEY ("id"),
  CONSTRAINT administradores_plataforma_email_minusculo CHECK ("email" = lower("email")),
  CONSTRAINT administradores_plataforma_nome_check CHECK (char_length(btrim("nome")) >= 2)
);
CREATE UNIQUE INDEX "administradores_plataforma_email_key" ON "administradores_plataforma"("email");

CREATE TABLE "sessoes_plataforma" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "administrador_id" UUID NOT NULL,
  "token_hash" TEXT NOT NULL,
  "expira_em" TIMESTAMPTZ(6) NOT NULL,
  "expira_absoluta_em" TIMESTAMPTZ(6) NOT NULL,
  "ultimo_uso_em" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ip" TEXT,
  "user_agent" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "sessoes_plataforma_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "sessoes_plataforma_administrador_id_fkey" FOREIGN KEY ("administrador_id") REFERENCES "administradores_plataforma"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "sessoes_plataforma_token_hash_key" ON "sessoes_plataforma"("token_hash");
CREATE INDEX "sessoes_plataforma_administrador_id_idx" ON "sessoes_plataforma"("administrador_id");
CREATE INDEX "sessoes_plataforma_expira_em_idx" ON "sessoes_plataforma"("expira_em");

CREATE TABLE "auditoria_plataforma" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "evento" TEXT NOT NULL,
  "administrador_id" UUID,
  "identificador" TEXT,
  "ip" TEXT,
  "user_agent" TEXT,
  "detalhes" JSONB,
  "criado_em" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "auditoria_plataforma_pkey" PRIMARY KEY ("id"),
  CONSTRAINT auditoria_plataforma_evento_check CHECK ("evento" IN (
    'LOGIN_OK', 'LOGIN_FALHA', 'LOGIN_BLOQUEADO', 'LOGOUT', 'SESSOES_REVOGADAS',
    'SENHA_ALTERADA', 'ADMIN_CRIADO', 'ADMIN_DESATIVADO', 'SENHA_RECUPERADA'
  ))
);
CREATE INDEX "auditoria_plataforma_criado_em_idx" ON "auditoria_plataforma"("criado_em");
CREATE INDEX "auditoria_plataforma_administrador_id_criado_em_idx" ON "auditoria_plataforma"("administrador_id", "criado_em");

-- Auditoria imutável: cada evento é preservado (sem UPDATE nem DELETE).
CREATE OR REPLACE FUNCTION auditoria_plataforma_imutavel() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'auditoria_plataforma é somente de acréscimo' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_auditoria_plataforma_imutavel BEFORE UPDATE OR DELETE ON "auditoria_plataforma"
  FOR EACH ROW EXECUTE FUNCTION auditoria_plataforma_imutavel();
