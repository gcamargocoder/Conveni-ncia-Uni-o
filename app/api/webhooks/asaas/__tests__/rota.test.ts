import { describe, it, expect, vi, beforeEach } from "vitest";

const receber = vi.hoisted(() => vi.fn());
vi.mock("@/services/licenca/webhook.service", () => ({ receberWebhook: receber }));

import * as rota from "../route";

const pedido = (corpo: string, cabecalhos: Record<string, string> = {}) => new Request("http://localhost/api/webhooks/asaas", { method: "POST", body: corpo, headers: cabecalhos });

beforeEach(() => receber.mockReset());

describe("rota do webhook", () => {
  it("só exporta POST (GET/PUT/DELETE recebem 405 do Next)", () => {
    expect(Object.keys(rota).filter((k) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(k))).toEqual(["POST"]);
  });
  it("repassa o cabeçalho asaas-access-token e o corpo BRUTO ao serviço e devolve o status dele", async () => {
    receber.mockResolvedValue({ http: 200, status: "processado" });
    const r = await rota.POST(pedido('{"id":"e1"}', { "asaas-access-token": "segredo" }));
    expect(receber).toHaveBeenCalledWith("segredo", '{"id":"e1"}');
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({ status: "processado" });
  });
  it("sem cabeçalho repassa null; 401, 400 e 503 saem com o mesmo código e sem vazar detalhe", async () => {
    for (const [http, erro] of [[401, "não autorizado"], [400, "JSON inválido"], [503, "webhook não configurado"], [500, "falha ao gravar o evento"]] as const) {
      receber.mockResolvedValue({ http, erro });
      const r = await rota.POST(pedido("x"));
      expect(receber).toHaveBeenLastCalledWith(null, "x");
      expect(r.status).toBe(http);
      expect(await r.json()).toEqual({ erro });
    }
  });
});
