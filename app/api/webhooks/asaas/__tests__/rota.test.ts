import { describe, it, expect, vi, beforeEach } from "vitest";

const receber = vi.hoisted(() => vi.fn());
const autenticar = vi.hoisted(() => vi.fn());
vi.mock("@/services/licenca/webhook.service", () => ({ receberWebhook: receber, autenticarWebhook: autenticar, LIMITE_CORPO: 1_000_000 }));

import * as rota from "../route";

const pedido = (corpo: string, cabecalhos: Record<string, string> = {}) => new Request("http://localhost/api/webhooks/asaas", { method: "POST", body: corpo, headers: cabecalhos });

beforeEach(() => {
  receber.mockReset();
  autenticar.mockReset();
  autenticar.mockReturnValue(null); // token confere, salvo nos testes que dizem o contrário
});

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
  it("sem token válido: recusa SEM ler o corpo e sem chegar ao processamento", async () => {
    autenticar.mockReturnValue({ http: 401, erro: "não autorizado" });
    const leitura = vi.fn();
    const req = new Request("http://localhost/api/webhooks/asaas", { method: "POST", body: "x" });
    Object.defineProperty(req, "text", { value: leitura });
    const r = await rota.POST(req);
    expect(r.status).toBe(401);
    expect(receber).not.toHaveBeenCalled();
    expect(leitura).not.toHaveBeenCalled();
  });
  it("corpo acima do limite é recusado (Content-Length declarado e leitura em fluxo), sem chegar ao serviço", async () => {
    const grande = "x".repeat(1_000_001);
    const a = await rota.POST(new Request("http://localhost/api/webhooks/asaas", { method: "POST", body: grande, headers: { "content-length": String(grande.length) } }));
    expect(a.status).toBe(400);
    expect(await a.json()).toEqual({ erro: "corpo grande demais" });
    // sem Content-Length confiável: o fluxo é abortado ao passar do teto
    const fluxo = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(600_000)); c.enqueue(new Uint8Array(600_000)); c.close(); } });
    const b = await rota.POST(new Request("http://localhost/api/webhooks/asaas", { method: "POST", body: fluxo, duplex: "half" } as RequestInit));
    expect(b.status).toBe(400);
    expect(receber).not.toHaveBeenCalled();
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
