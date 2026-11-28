import { configAsaas, type ConfigAsaas } from "@/lib/licenca/config";

/**
 * Cliente HTTP do Asaas (API v3). Só roda no servidor. Endpoints e campos conforme docs.asaas.com:
 *  POST /customers · POST /subscriptions (maxPayments, endDate) · GET /subscriptions/{id}/payments ·
 *  GET /payments/{id} · DELETE /subscriptions/{id}. Autenticação: cabeçalho `access_token`.
 * O Checkout hospedado NÃO é usado para o plano anual: o schema dele só tem `endDate` (não há `maxPayments`), e o
 * contrato exige exatamente 12 cobranças. A assinatura direta aceita `maxPayments` e `endDate`.
 * A chave nunca é registrada em log nem devolvida a quem chamou.
 */

export class AsaasErro extends Error {
  constructor(
    mensagem: string,
    readonly status: number | null,
    /** true = falha de comunicação/limite/servidor: tentar de novo depois; NUNCA tratar como inadimplência. */
    readonly transitorio: boolean
  ) {
    super(mensagem);
    this.name = "AsaasErro";
  }
}

export interface ClienteAsaas {
  id: string;
}
export interface AssinaturaAsaas {
  id: string;
  status?: string;
}
export interface PagamentoAsaasApi {
  id: string;
  subscription?: string | null;
  status: string;
  value: number;
  dueDate: string;
  paymentDate?: string | null;
  invoiceUrl?: string | null;
  billingType?: string;
}

export interface EntradaCliente {
  name: string;
  cpfCnpj: string;
  email?: string | null;
  externalReference: string;
}
export interface EntradaAssinatura {
  customer: string;
  value: number; // reais
  nextDueDate: string; // YYYY-MM-DD
  cycle: "MONTHLY";
  /** UNDEFINED = o cliente escolhe a forma na página da fatura. */
  billingType: "UNDEFINED" | "BOLETO" | "CREDIT_CARD" | "PIX";
  description: string;
  externalReference: string;
  endDate?: string;
  maxPayments?: number;
}

export interface AsaasApi {
  criarCliente(e: EntradaCliente): Promise<ClienteAsaas>;
  criarAssinatura(e: EntradaAssinatura): Promise<AssinaturaAsaas>;
  listarCobrancasDaAssinatura(subscriptionId: string): Promise<PagamentoAsaasApi[]>;
  obterCobranca(paymentId: string): Promise<PagamentoAsaasApi>;
  cancelarAssinatura(subscriptionId: string): Promise<void>;
}

const TIMEOUT_MS = 10_000;
const MAX_PAGINAS = 10;

export function criarAsaasApi(config: ConfigAsaas = configAsaas(), fetchImpl: typeof fetch = fetch): AsaasApi {
  async function chamar<T>(metodo: "GET" | "POST" | "DELETE", caminho: string, corpo?: unknown): Promise<T> {
    if (!config.configurado || !config.apiKey) throw new AsaasErro("Integração com o Asaas não configurada.", null, false);
    const controle = new AbortController();
    const timer = setTimeout(() => controle.abort(), TIMEOUT_MS);
    let resposta: Response;
    try {
      resposta = await fetchImpl(`${config.baseUrl}${caminho}`, {
        method: metodo,
        headers: { access_token: config.apiKey, "Content-Type": "application/json", "User-Agent": "ConvenienciaUniao/1.0" },
        body: corpo === undefined ? undefined : JSON.stringify(corpo),
        signal: controle.signal,
      });
    } catch (e) {
      const abortou = (e as Error).name === "AbortError";
      throw new AsaasErro(abortou ? "Tempo esgotado ao falar com o Asaas." : "Falha de comunicação com o Asaas.", null, true);
    } finally {
      clearTimeout(timer);
    }

    let json: unknown = null;
    try {
      json = await resposta.json();
    } catch {
      json = null;
    }
    if (!resposta.ok) {
      const transitorio = resposta.status === 429 || resposta.status >= 500;
      const erros = (json as { errors?: { description?: string }[] } | null)?.errors;
      const detalhe = erros?.[0]?.description ?? `HTTP ${resposta.status}`;
      throw new AsaasErro(`Asaas recusou a operação: ${detalhe}`, resposta.status, transitorio);
    }
    return json as T;
  }

  return {
    async criarCliente(e) {
      const r = await chamar<{ id?: string }>("POST", "/customers", { name: e.name, cpfCnpj: e.cpfCnpj, email: e.email ?? undefined, externalReference: e.externalReference });
      if (!r?.id) throw new AsaasErro("Resposta do Asaas sem o id do cliente.", null, false);
      return { id: r.id };
    },
    async criarAssinatura(e) {
      const r = await chamar<{ id?: string; status?: string }>("POST", "/subscriptions", e);
      if (!r?.id) throw new AsaasErro("Resposta do Asaas sem o id da assinatura.", null, false);
      return { id: r.id, status: r.status };
    },
    async listarCobrancasDaAssinatura(subscriptionId) {
      const todos: PagamentoAsaasApi[] = [];
      for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
        const r = await chamar<{ data?: PagamentoAsaasApi[]; hasMore?: boolean }>(
          "GET",
          `/subscriptions/${encodeURIComponent(subscriptionId)}/payments?limit=100&offset=${pagina * 100}`
        );
        todos.push(...(r?.data ?? []));
        if (!r?.hasMore) break;
      }
      return todos;
    },
    async obterCobranca(paymentId) {
      return chamar<PagamentoAsaasApi>("GET", `/payments/${encodeURIComponent(paymentId)}`);
    },
    async cancelarAssinatura(subscriptionId) {
      await chamar<unknown>("DELETE", `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    },
  };
}
