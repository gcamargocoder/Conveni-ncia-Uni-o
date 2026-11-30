-- Corrige dois CHECKs da migration anterior: length(btrim(NULL)) é NULL e um CHECK com NULL PASSA. A justificativa ausente
-- precisa ser recusada (perdão e cancelamento exigem justificativa com no mínimo 10 caracteres).
ALTER TABLE "multas_cancelamento" DROP CONSTRAINT multas_estado_coerente_check;
ALTER TABLE "multas_cancelamento" ADD CONSTRAINT multas_estado_coerente_check CHECK (
  ("estado" = 'PENDENTE' AND ("valor_final_centavos" IS NULL OR "recebido_centavos" + "perdoado_centavos" < "valor_final_centavos") AND "perdoado_centavos" = 0)
  OR ("estado" = 'RECEBIDA' AND "valor_final_centavos" > 0 AND "recebido_centavos" = "valor_final_centavos" AND "perdoado_centavos" = 0)
  OR ("estado" = 'PERDOADA' AND "perdoado_centavos" > 0 AND "recebido_centavos" + "perdoado_centavos" = "valor_final_centavos"
      AND "perdoada_em" IS NOT NULL AND "perdoada_por" IS NOT NULL AND "data_perdao" IS NOT NULL AND COALESCE(length(btrim("justificativa_perdao")), 0) >= 10)
  OR ("estado" = 'SEM_VALOR' AND "valor_final_centavos" = 0 AND "recebido_centavos" = 0 AND "perdoado_centavos" = 0)
);
ALTER TABLE "restituicoes" DROP CONSTRAINT restituicoes_estado_coerente_check;
ALTER TABLE "restituicoes" ADD CONSTRAINT restituicoes_estado_coerente_check CHECK (
  ("estado" = 'PENDENTE' AND "valor_aprovado_centavos" IS NULL AND "valor_restituido_centavos" IS NULL AND "executada_em" IS NULL AND "cancelada_em" IS NULL)
  OR ("estado" = 'APROVADA' AND "valor_aprovado_centavos" IS NOT NULL AND "aprovada_em" IS NOT NULL AND "aprovada_por" IS NOT NULL
      AND "valor_restituido_centavos" IS NULL AND "executada_em" IS NULL AND "cancelada_em" IS NULL)
  OR ("estado" = 'EXECUTADA' AND "valor_aprovado_centavos" IS NOT NULL AND "aprovada_em" IS NOT NULL AND "aprovada_por" IS NOT NULL
      AND "valor_restituido_centavos" IS NOT NULL AND "executada_em" IS NOT NULL AND "executada_registrada_em" IS NOT NULL AND "executada_por" IS NOT NULL AND "cancelada_em" IS NULL)
  OR ("estado" = 'CANCELADA' AND "cancelada_em" IS NOT NULL AND "cancelada_por" IS NOT NULL AND COALESCE(length(btrim("justificativa")), 0) >= 10 AND "valor_restituido_centavos" IS NULL AND "executada_em" IS NULL)
);
