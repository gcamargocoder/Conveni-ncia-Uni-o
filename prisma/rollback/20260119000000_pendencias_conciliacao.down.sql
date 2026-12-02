-- ROLLBACK MANUAL da migration 20260119000000_pendencias_conciliacao (NÃO é uma migration: o Prisma não lê esta pasta).
-- Quando usar: só se for necessário voltar o BANCO ao estado anterior. Para voltar só o CÓDIGO, basta reimplantar o deploy anterior no Railway:
-- a migration é aditiva (2 tabelas novas + 1 valor a mais num CHECK) e o código antigo as ignora.
-- Segurança: o script RECUSA rodar se existir qualquer pendência/histórico ou checkout em PENDENTE_CONCILIACAO (apagaria registro de
-- dinheiro). Nesse caso, trate/exporte as pendências antes. Roda numa transação única: ou desfaz tudo, ou nada.
-- Uso:  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rollback/20260119000000_pendencias_conciliacao.down.sql
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "pendencias_conciliacao") THEN
    RAISE EXCEPTION 'ROLLBACK RECUSADO: existem pendências de conciliação registradas. Exporte/trate antes de reverter.';
  END IF;
  IF EXISTS (SELECT 1 FROM "pendencias_conciliacao_historico") THEN
    RAISE EXCEPTION 'ROLLBACK RECUSADO: existe histórico de pendências.';
  END IF;
  IF EXISTS (SELECT 1 FROM "licenca_checkouts" WHERE "status" = 'PENDENTE_CONCILIACAO') THEN
    RAISE EXCEPTION 'ROLLBACK RECUSADO: há checkouts em PENDENTE_CONCILIACAO (tratar antes).';
  END IF;
END $$;

DROP TABLE "pendencias_conciliacao_historico";
DROP TABLE "pendencias_conciliacao";
DROP FUNCTION pendencias_conciliacao_historico_imutavel();

ALTER TABLE "licenca_checkouts" DROP CONSTRAINT "licenca_checkouts_status_check";
ALTER TABLE "licenca_checkouts"
  ADD CONSTRAINT "licenca_checkouts_status_check" CHECK ("status" IN ('CRIANDO', 'ABERTO', 'INCERTO', 'PAGO', 'CONCLUIDO', 'CANCELADO', 'EXPIRADO', 'ABANDONADO', 'FALHA'));

-- Para o Prisma voltar a considerar a migration como não aplicada (permite reaplicá-la depois):
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20260119000000_pendencias_conciliacao';

COMMIT;
