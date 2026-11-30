import { describe, it, expect } from "vitest";
import { DIAS_ARREPENDIMENTO, MARCO_ARREPENDIMENTO, dentroDoArrependimento, marcoDoArrependimento } from "../regras";

describe("marco do prazo de arrependimento — pendente de validação jurídica, comportamento atual preservado", () => {
  it("sinaliza explicitamente que a referência ainda depende de validação jurídica", () => {
    expect(MARCO_ARREPENDIMENTO).toEqual({ referencia: "DATA_DA_CONTRATACAO", validacaoJuridica: "PENDENTE_DE_VALIDACAO_JURIDICA" });
  });
  it("o marco usado continua sendo a data da contratação e há UM ponto único para trocá-lo", () => {
    expect(marcoDoArrependimento({ contratacao: "2026-03-04" })).toBe("2026-03-04");
  });
  it("o prazo atual não muda: 7 dias corridos, do dia da contratação ao 7º dia (inclusive)", () => {
    expect(DIAS_ARREPENDIMENTO).toBe(7);
    expect(dentroDoArrependimento("2026-03-04", "2026-03-04")).toBe(true);
    expect(dentroDoArrependimento("2026-03-04", "2026-03-11")).toBe(true);
    expect(dentroDoArrependimento("2026-03-04", "2026-03-12")).toBe(false);
  });
});
