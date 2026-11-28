import { NextResponse } from "next/server";
import { CABECALHO_TOKEN_WEBHOOK } from "@/lib/licenca/asaas-eventos";
import { receberWebhook } from "@/services/licenca/webhook.service";

/**
 * ÚNICO Route Handler do sistema: o Asaas precisa de uma URL para fazer POST (não existe Server Action para
 * chamadas externas). É público para o middleware (só este caminho exato), mas se autentica sozinho: o cabeçalho
 * `asaas-access-token` é comparado em tempo constante com ASAAS_WEBHOOK_TOKEN; sem token configurado responde 503;
 * token errado, 401. O evento é gravado (idempotente pelo id do Asaas) antes de qualquer processamento.
 * Só POST é exportado: os demais métodos recebem 405 do Next.
 */
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const corpo = await request.text();
  const r = await receberWebhook(request.headers.get(CABECALHO_TOKEN_WEBHOOK), corpo);
  return NextResponse.json("erro" in r ? { erro: r.erro } : { status: r.status }, { status: r.http, headers: { "Cache-Control": "no-store" } });
}
