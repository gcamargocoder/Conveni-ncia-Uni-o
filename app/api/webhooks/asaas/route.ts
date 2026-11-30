import { NextResponse } from "next/server";
import { CABECALHO_TOKEN_WEBHOOK } from "@/lib/licenca/asaas-eventos";
import { autenticarWebhook, LIMITE_CORPO, receberWebhook } from "@/services/licenca/webhook.service";

/**
 * ÚNICO Route Handler do sistema: o Asaas precisa de uma URL para fazer POST (não existe Server Action para
 * chamadas externas). É público para o middleware (só este caminho exato), mas se autentica sozinho: o cabeçalho
 * `asaas-access-token` é comparado em tempo constante com ASAAS_WEBHOOK_TOKEN; sem token configurado responde 503;
 * token errado, 401. O evento é gravado (idempotente pelo id do Asaas) antes de qualquer processamento.
 * Só POST é exportado: os demais métodos recebem 405 do Next.
 */
export const dynamic = "force-dynamic";

const resposta = (r: { http: number } & ({ erro: string } | { status: string })) =>
  NextResponse.json("erro" in r ? { erro: r.erro } : { status: r.status }, { status: r.http, headers: { "Cache-Control": "no-store" } });

/** Lê o corpo em fluxo com TETO: aborta assim que o total passa do limite (não confia no Content-Length). null = grande demais. */
async function lerCorpoLimitado(request: Request): Promise<string | null> {
  const declarado = Number(request.headers.get("content-length"));
  if (Number.isFinite(declarado) && declarado > LIMITE_CORPO) return null;
  if (!request.body) return "";
  const leitor = request.body.getReader();
  const pedacos: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    total += value.byteLength;
    if (total > LIMITE_CORPO) {
      await leitor.cancel().catch(() => undefined);
      return null;
    }
    pedacos.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(pedacos));
}

export async function POST(request: Request) {
  const token = request.headers.get(CABECALHO_TOKEN_WEBHOOK);
  // 1) autentica ANTES de ler uma única linha do corpo: quem não tem o token não gasta memória nem processamento.
  const negado = autenticarWebhook(token);
  if (negado) return resposta(negado);
  // 2) corpo com teto de tamanho (Content-Length e leitura em fluxo).
  const corpo = await lerCorpoLimitado(request);
  if (corpo === null) return resposta({ http: 400, erro: "corpo grande demais" });
  return resposta(await receberWebhook(token, corpo));
}
