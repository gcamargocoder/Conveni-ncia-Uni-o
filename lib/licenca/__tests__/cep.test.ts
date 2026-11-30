import { describe, it, expect, vi } from "vitest";
import { consultarCep } from "../cep";

const resposta = (corpo: unknown, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { "Content-Type": "application/json" } });

describe("consulta de CEP (ViaCEP): válido, inválido, não encontrado e indisponível — nunca lança", () => {
  it("CEP válido preenche rua, bairro, cidade e estado; só o CEP vai na URL", async () => {
    const f = vi.fn(async () => resposta({ cep: "89201-001", logradouro: "Rua das Flores", bairro: "Centro", localidade: "Joinville", uf: "SC" }));
    const r = await consultarCep("89201-001", f as unknown as typeof fetch);
    expect(r).toEqual({ ok: true, endereco: { cep: "89201001", logradouro: "Rua das Flores", bairro: "Centro", cidade: "Joinville", uf: "SC" } });
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0] as unknown[])[0]).toBe("https://viacep.com.br/ws/89201001/json/");
  });
  it("CEP malformado nem chega à rede", async () => {
    const f = vi.fn();
    for (const ruim of ["", "123", "abcdefgh", "00000000", null, undefined, 12]) {
      expect(await consultarCep(ruim, f as unknown as typeof fetch)).toMatchObject({ ok: false, motivo: "INVALIDO" });
    }
    expect(f).not.toHaveBeenCalled();
  });
  it("CEP inexistente (erro:true) e HTTP 400 do serviço", async () => {
    expect(await consultarCep("99999999", (async () => resposta({ erro: true })) as unknown as typeof fetch)).toMatchObject({ ok: false, motivo: "NAO_ENCONTRADO" });
    expect(await consultarCep("99999999", (async () => resposta({ erro: "true" })) as unknown as typeof fetch)).toMatchObject({ ok: false, motivo: "NAO_ENCONTRADO" });
    expect(await consultarCep("99999999", (async () => resposta({}, 400)) as unknown as typeof fetch)).toMatchObject({ ok: false, motivo: "INVALIDO" });
  });
  it("serviço fora do ar (HTTP 5xx, rede caída, JSON quebrado, tempo esgotado): INDISPONÍVEL com orientação de preencher à mão", async () => {
    const casos: (() => Promise<Response>)[] = [
      async () => resposta({}, 503),
      async () => {
        throw new TypeError("fetch failed");
      },
      async () => new Response("<html>erro</html>", { status: 200 }),
    ];
    for (const c of casos) {
      const r = await consultarCep("89201001", c as unknown as typeof fetch);
      expect(r).toMatchObject({ ok: false, motivo: "INDISPONIVEL" });
      expect(!r.ok && r.mensagem).toMatch(/manualmente/);
    }
    // tempo esgotado: o AbortController derruba a chamada pendurada
    vi.useFakeTimers();
    const pendurada = (async (_u: string, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(new DOMException("abortado", "AbortError"))))) as unknown as typeof fetch;
    const p = consultarCep("89201001", pendurada);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toMatchObject({ ok: false, motivo: "INDISPONIVEL" });
    vi.useRealTimers();
  });
  it("texto devolvido é limpo e UF inválida é descartada (o cliente ainda confere e edita)", async () => {
    const r = await consultarCep("89201001", (async () => resposta({ logradouro: "Rua\u0000 X\nY", bairro: "B".repeat(300), localidade: "Joinville", uf: "ZZ" })) as unknown as typeof fetch);
    expect(r.ok && r.endereco.logradouro).toBe("Rua X Y");
    expect(r.ok && r.endereco.bairro.length).toBe(80);
    expect(r.ok && r.endereco.uf).toBe("");
  });
  it("resposta sem cidade nem UF é tratada como não encontrada", async () => {
    expect(await consultarCep("89201001", (async () => resposta({ logradouro: "Rua X" })) as unknown as typeof fetch)).toMatchObject({ ok: false, motivo: "NAO_ENCONTRADO" });
  });
});
