import { configAsaas, type ConfigAsaas } from "@/lib/licenca/config";

/**
 * Cliente HTTP do Asaas (API v3). Só roda no servidor. Endpoints e campos conforme docs.asaas.com:
 *  POST /customers · POST /subscriptions (maxPayments, endDate) · GET /subscriptions/{id}/payments ·
 *  GET /payments/{id} · GET /subscriptions/{id} · DELETE /subscriptions/{id} ·
 *  POST /checkouts · POST /checkouts/{id}/cancel · PUT /subscriptions/{id} (maxPayments) · GET /customers?cpfCnpj= · GET /customers/{id}.
 * Autenticação: cabeçalho `access_token`.
 * A contratação usa o Checkout HOSPEDADO (o cartão é digitado no Asaas; nada de cartão passa por aqui). O schema do Checkout
 * NÃO tem `maxPayments` (só `subscription.endDate`, "data limite para vencimento"): o limite de 12 do Plano A é imposto
 * também por nós (trigger no banco + conciliação). Não existe endpoint documentado para consultar um Checkout.
 * A chave nunca é registrada em log nem devolvida a quem chamou.
 */

export class AsaasErro extends Error {
  constructor(
    mensagem: string,
    readonly status: number | null,
    /** true = falha de comunicação/limite/servidor: tentar de novo depois; NUNCA tratar como inadimplência. */
    readonly transitorio: boolean,
    /** Código de erro devolvido pelo Asaas (errors[0].code), quando houver. */
    readonly codigo: string | null = null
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

/** Cadastro de cliente como o Asaas o devolve (só o que a decisão de reaproveitamento precisa). */
export interface ClienteAsaasDetalhe {
  id: string;
  name: string | null;
  cpfCnpj: string | null;
  email: string | null;
  phone: string | null;
  mobilePhone: string | null;
  address: string | null;
  addressNumber: string | null;
  postalCode: string | null;
  province: string | null;
  deleted: boolean | null;
}

export interface EntradaCheckout {
  /** Nome do item (máx. 30) e descrição (máx. 150). */
  nomeItem: string;
  descricaoItem: string;
  valor: number; // reais, mensal
  externalReference: string;
  minutosParaExpirar: number; // 10 a 1440
  successUrl: string;
  cancelUrl: string;
  expiredUrl: string;
  /**
   * Cliente JÁ cadastrado no Asaas (campo `customer` do Checkout). EXCLUSIVO com `customerData` (o Asaas recusa os dois juntos) e só
   * aceito se o cadastro tiver telefone e endereço completos. Comprovado no Sandbox: `customerData` cria um cliente NOVO a cada
   * Checkout, mesmo com o CPF repetido; `customer` reaproveita o cadastro.
   */
  customerId?: string;
  customerData?: {
    name: string;
    cpfCnpj: string;
    email?: string | null;
    /** Exigidos pelo Checkout (o Asaas recusa sem eles: 400). Só os campos comprovados no Sandbox são enviados. */
    phone?: string | null;
    address?: string | null;
    addressNumber?: string | null;
    complement?: string | null;
    postalCode?: string | null;
    province?: string | null;
  };
  subscription: { cycle: "MONTHLY"; nextDueDate: string; endDate?: string };
}
export interface CheckoutAsaas {
  id: string;
  link: string;
  status?: string;
}
export interface AssinaturaAsaasDetalhe {
  id: string;
  status?: string;
  customer?: string | null;
  value?: number | null;
  cycle?: string | null;
  nextDueDate?: string | null;
  endDate?: string | null;
  maxPayments?: number | null;
  externalReference?: string | null;
  /** Identificador do Checkout que originou a assinatura (campo `checkoutSession` da assinatura). */
  checkoutSession?: string | null;
  /** true quando a assinatura foi removida no Asaas. */
  deleted?: boolean | null;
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
  criarCheckout(e: EntradaCheckout): Promise<CheckoutAsaas>;
  /**
   * POST /v3/checkouts/{id}/cancel (corpo vazio). 200 devolve o Checkout com `status` (ACTIVE | CANCELED | EXPIRED | PAID). Comprovado no Sandbox:
   * cancelar um Checkout que NÃO está ativo (já cancelado, expirado ou pago) devolve 400 `invalid_action`; id desconhecido devolve 404.
   */
  cancelarCheckout(checkoutId: string): Promise<{ status: string | null }>;
  obterAssinatura(subscriptionId: string): Promise<AssinaturaAsaasDetalhe>;
  /** GET /v3/customers?cpfCnpj=… (filtro comprovado no Sandbox). Só leitura; nunca altera o cadastro. */
  buscarClientesPorDocumento(cpfCnpj: string): Promise<ClienteAsaasDetalhe[]>;
  /** GET /v3/customers/{id}. */
  obterCliente(customerId: string): Promise<ClienteAsaasDetalhe>;
  /**
   * GET /v3/webhooks: configurações de webhook da conta (só leitura; comprovado no Sandbox). Usado pela rotina para ALERTAR quando a fila foi
   * interrompida (a doc: após 15 falhas consecutivas a fila é interrompida e os eventos ficam guardados por 14 dias). Opcional.
   */
  listarWebhooks?(): Promise<{ id: string; enabled: boolean; interrupted: boolean }[]>;
  /** PUT /v3/subscriptions/{id}: devolve a assinatura como o Asaas a gravou (o chamador SEMPRE reconsulta para confirmar). */
  atualizarAssinatura(subscriptionId: string, dados: { maxPayments: number }): Promise<AssinaturaAsaasDetalhe>;
}

function lerDetalhe(r: Record<string, unknown> | null): AssinaturaAsaasDetalhe {
  const txt = (v: unknown) => (typeof v === "string" ? v : null);
  if (typeof r?.id !== "string") throw new AsaasErro("Resposta do Asaas sem o id da assinatura.", null, false);
  return {
    id: r.id,
    status: txt(r.status) ?? undefined,
    customer: txt(r.customer),
    value: typeof r.value === "number" ? r.value : null,
    cycle: txt(r.cycle),
    nextDueDate: txt(r.nextDueDate),
    endDate: txt(r.endDate),
    maxPayments: typeof r.maxPayments === "number" ? r.maxPayments : null,
    externalReference: txt(r.externalReference),
    checkoutSession: txt(r.checkoutSession),
    deleted: typeof r.deleted === "boolean" ? r.deleted : null,
  };
}

function lerCliente(r: Record<string, unknown> | null): ClienteAsaasDetalhe {
  const txt = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  if (typeof r?.id !== "string") throw new AsaasErro("Resposta do Asaas sem o id do cliente.", null, false);
  return {
    id: r.id,
    name: txt(r.name),
    cpfCnpj: txt(r.cpfCnpj),
    email: txt(r.email),
    phone: txt(r.phone),
    mobilePhone: txt(r.mobilePhone),
    address: txt(r.address),
    addressNumber: txt(r.addressNumber),
    postalCode: txt(r.postalCode),
    province: txt(r.province),
    deleted: typeof r.deleted === "boolean" ? r.deleted : null,
  };
}

/** Corpo de POST /v3/checkouts conforme o schema oficial (cartão de crédito, cobrança recorrente). Função pura (testável). */
export function corpoDoCheckout(e: EntradaCheckout) {
  // `customer` e `customerData` são mutuamente exclusivos no Asaas; um deles é obrigatório aqui (nunca os dois, nunca nenhum).
  if (!!e.customerId === !!e.customerData) throw new AsaasErro("Checkout exige exatamente um entre cliente existente e dados do cliente.", null, false);
  const cliente = e.customerId
    ? { customer: e.customerId }
    : { customerData: dadosDoClienteDoCheckout(e.customerData!) };
  return {
    billingTypes: ["CREDIT_CARD"],
    chargeTypes: ["RECURRENT"],
    minutesToExpire: e.minutosParaExpirar,
    externalReference: e.externalReference,
    callback: { successUrl: e.successUrl, cancelUrl: e.cancelUrl, expiredUrl: e.expiredUrl },
    items: [{ name: e.nomeItem, description: e.descricaoItem, quantity: 1, value: e.valor, externalReference: e.externalReference }],
    ...cliente,
    subscription: { cycle: e.subscription.cycle, nextDueDate: e.subscription.nextDueDate, ...(e.subscription.endDate ? { endDate: e.subscription.endDate } : {}) },
  };
}

function dadosDoClienteDoCheckout(c: NonNullable<EntradaCheckout["customerData"]>) {
  return {
    name: c.name,
    cpfCnpj: c.cpfCnpj,
    ...(c.email ? { email: c.email } : {}),
    ...(c.phone ? { phone: c.phone } : {}),
    ...(c.address ? { address: c.address } : {}),
    ...(c.addressNumber ? { addressNumber: c.addressNumber } : {}),
    ...(c.complement ? { complement: c.complement } : {}),
    ...(c.postalCode ? { postalCode: c.postalCode } : {}),
    ...(c.province ? { province: c.province } : {}),
  };
}

/** O link devolvido precisa ser HTTPS num domínio do Asaas antes de ir para o navegador do cliente. */
export function linkDoCheckoutValido(link: unknown): link is string {
  if (typeof link !== "string" || link.length > 500) return false;
  try {
    const u = new URL(link);
    return u.protocol === "https:" && (u.hostname === "asaas.com" || u.hostname.endsWith(".asaas.com"));
  } catch {
    return false;
  }
}

const TIMEOUT_MS = 10_000;
const MAX_PAGINAS = 10;

export function criarAsaasApi(config: ConfigAsaas = configAsaas(), fetchImpl: typeof fetch = fetch): AsaasApi {
  async function chamar<T>(metodo: "GET" | "POST" | "PUT" | "DELETE", caminho: string, corpo?: unknown): Promise<T> {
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
      const erros = (json as { errors?: { code?: string; description?: string }[] } | null)?.errors;
      const detalhe = erros?.[0]?.description ?? `HTTP ${resposta.status}`;
      const codigo = typeof erros?.[0]?.code === "string" ? erros[0].code : null;
      throw new AsaasErro(`Asaas recusou a operação: ${detalhe}`, resposta.status, transitorio, codigo);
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
    async criarCheckout(e) {
      const r = await chamar<{ id?: string; link?: string; status?: string }>("POST", "/checkouts", corpoDoCheckout(e));
      if (!r?.id) throw new AsaasErro("Resposta do Asaas sem o id do checkout.", null, false);
      if (!linkDoCheckoutValido(r.link)) throw new AsaasErro("Resposta do Asaas sem um link de checkout válido.", null, false);
      return { id: r.id, link: r.link, status: r.status };
    },
    async cancelarCheckout(checkoutId) {
      const r = await chamar<{ status?: unknown }>("POST", `/checkouts/${encodeURIComponent(checkoutId)}/cancel`, {});
      return { status: typeof r?.status === "string" ? r.status : null };
    },
    async listarWebhooks() {
      const r = await chamar<{ data?: Record<string, unknown>[] }>("GET", "/webhooks?limit=100");
      return (r?.data ?? []).map((w) => ({ id: String(w.id ?? ""), enabled: w.enabled === true, interrupted: w.interrupted === true }));
    },
    async obterAssinatura(subscriptionId) {
      return lerDetalhe(await chamar<Record<string, unknown>>("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`));
    },
    async buscarClientesPorDocumento(cpfCnpj) {
      const r = await chamar<{ data?: Record<string, unknown>[] }>("GET", `/customers?cpfCnpj=${encodeURIComponent(cpfCnpj)}&limit=100`);
      return (r?.data ?? []).map((c) => lerCliente(c));
    },
    async obterCliente(customerId) {
      return lerCliente(await chamar<Record<string, unknown>>("GET", `/customers/${encodeURIComponent(customerId)}`));
    },
    async atualizarAssinatura(subscriptionId, dados) {
      return lerDetalhe(await chamar<Record<string, unknown>>("PUT", `/subscriptions/${encodeURIComponent(subscriptionId)}`, { maxPayments: dados.maxPayments }));
    },
  };
}
