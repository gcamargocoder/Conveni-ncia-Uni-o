-- Descontos no PDV: por produto (ITEM) OU no total da venda (SALE) — nunca os dois.
--
-- Migration ADITIVA e retrocompatível: só acrescenta colunas com padrão seguro, constraints e triggers.
-- Nenhuma linha existente é alterada: vendas antigas ficam com desconto_modo = 'NONE', subtotal NULL
-- (= o total é o subtotal), desconto NULL; itens antigos ficam com desconto_unitario = 0 e preco_original NULL.
-- A baixa de estoque (trigger trg_itens_venda_gera_movimentacao) usa só a quantidade e NÃO é tocada.

-- ---------------------------------------------------------------------------
-- vendas
-- ---------------------------------------------------------------------------
ALTER TABLE "vendas" ADD COLUMN "desconto_modo" TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE "vendas" ADD COLUMN "desconto_tipo" TEXT;
ALTER TABLE "vendas" ADD COLUMN "desconto_informado" DECIMAL(10,2);
ALTER TABLE "vendas" ADD COLUMN "subtotal" DECIMAL(10,2);

COMMENT ON COLUMN "vendas"."desconto" IS 'Desconto efetivo TOTAL em reais (soma dos descontos por produto, ou o desconto no total). NULL/0 = sem desconto.';
COMMENT ON COLUMN "vendas"."desconto_modo" IS 'NONE = sem desconto; ITEM = desconto por produto; SALE = desconto no total. Mutuamente exclusivos.';
COMMENT ON COLUMN "vendas"."desconto_tipo" IS 'Só SALE: valor | percentual, como o operador informou.';
COMMENT ON COLUMN "vendas"."desconto_informado" IS 'Só SALE: reais ou percentual digitado pelo operador.';
COMMENT ON COLUMN "vendas"."subtotal" IS 'Soma dos itens SEM desconto. NULL = venda anterior aos descontos (o total é o subtotal).';

ALTER TABLE "vendas" ADD CONSTRAINT vendas_desconto_modo_check CHECK (desconto_modo IN ('NONE', 'ITEM', 'SALE'));
ALTER TABLE "vendas" ADD CONSTRAINT vendas_desconto_coerente_check CHECK (
  (desconto_modo = 'NONE' AND COALESCE(desconto, 0) = 0)
  OR (desconto_modo <> 'NONE' AND desconto > 0)
);
-- Tipo/valor informado pertencem só ao desconto no total.
ALTER TABLE "vendas" ADD CONSTRAINT vendas_desconto_informado_check CHECK (
  (desconto_modo = 'SALE' AND desconto_tipo IN ('valor', 'percentual') AND desconto_informado > 0)
  OR (desconto_modo <> 'SALE' AND desconto_tipo IS NULL AND desconto_informado IS NULL)
);
-- Quando há subtotal gravado, total = subtotal - desconto (nunca negativo).
ALTER TABLE "vendas" ADD CONSTRAINT vendas_total_com_desconto_check CHECK (
  subtotal IS NULL OR (total = subtotal - COALESCE(desconto, 0) AND total >= 0)
);

-- ---------------------------------------------------------------------------
-- itens_venda
-- ---------------------------------------------------------------------------
ALTER TABLE "itens_venda" ADD COLUMN "preco_original" DECIMAL(10,2);
ALTER TABLE "itens_venda" ADD COLUMN "desconto_unitario" DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE "itens_venda" ADD COLUMN "desconto_tipo" TEXT;
ALTER TABLE "itens_venda" ADD COLUMN "desconto_informado" DECIMAL(10,2);

COMMENT ON COLUMN "itens_venda"."preco_unitario" IS 'Preço COBRADO por unidade, já com o desconto do produto (os relatórios somam este valor).';
COMMENT ON COLUMN "itens_venda"."preco_original" IS 'Snapshot do preço de cadastro no momento da venda: preco_unitario + desconto_unitario. NULL = item antigo.';

ALTER TABLE "itens_venda" ADD CONSTRAINT itens_venda_desconto_check CHECK (
  desconto_unitario >= 0
  AND preco_unitario >= 0
  AND (
    (desconto_unitario = 0 AND desconto_tipo IS NULL AND desconto_informado IS NULL)
    OR (desconto_unitario > 0 AND desconto_tipo IN ('valor', 'percentual') AND desconto_informado > 0
        AND preco_original IS NOT NULL AND preco_original = preco_unitario + desconto_unitario)
  )
);

-- ---------------------------------------------------------------------------
-- Exclusividade no banco (defesa em profundidade; o servidor já valida antes de gravar).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION itens_venda_exclusividade_desconto() RETURNS trigger AS $$
DECLARE
  modo TEXT;
BEGIN
  IF NEW.desconto_unitario > 0 THEN
    SELECT desconto_modo INTO modo FROM vendas WHERE id = NEW.venda_id;
    IF modo IS DISTINCT FROM 'ITEM' THEN
      RAISE EXCEPTION 'Desconto por produto só é permitido em venda com desconto_modo = ITEM (venda %, modo %)', NEW.venda_id, modo
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_itens_venda_exclusividade_desconto
  BEFORE INSERT OR UPDATE ON "itens_venda"
  FOR EACH ROW EXECUTE FUNCTION itens_venda_exclusividade_desconto();

-- Os descontos de uma venda gravada não mudam (impede transformar ITEM em SALE depois de gravar os itens).
CREATE OR REPLACE FUNCTION vendas_desconto_imutavel() RETURNS trigger AS $$
BEGIN
  IF NEW.desconto_modo IS DISTINCT FROM OLD.desconto_modo
     OR NEW.desconto_tipo IS DISTINCT FROM OLD.desconto_tipo
     OR NEW.desconto_informado IS DISTINCT FROM OLD.desconto_informado
     OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
     OR NEW.desconto IS DISTINCT FROM OLD.desconto THEN
    RAISE EXCEPTION 'Os descontos de uma venda gravada não podem ser alterados (venda %)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_vendas_desconto_imutavel
  BEFORE UPDATE ON "vendas"
  FOR EACH ROW EXECUTE FUNCTION vendas_desconto_imutavel();
