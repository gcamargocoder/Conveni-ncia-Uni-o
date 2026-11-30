-- A deduplicação de cliques repetidos passa a ser feita pelo serviço, com trava transacional e JANELA de tempo: um aceite antigo
-- (fora da janela de 1 hora) não pode ser devolvido no lugar de um aceite novo. O índice parcial único anterior não distingue
-- aceites recentes de antigos, então é removido. Nenhum dado é alterado.
DROP INDEX IF EXISTS "contrato_aceites_pendente_uk";
