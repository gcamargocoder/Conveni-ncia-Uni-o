import { PainelAssinatura } from "@/components/assinatura/PainelAssinatura";
import { exigirSessao } from "@/lib/auth/servidor";
import { ehAdminPlataforma } from "@/lib/licenca/config";
import { obterPainel } from "@/services/licenca/painel.service";

export const dynamic = "force-dynamic";

// Continua acessível com a assinatura SUSPENSA: é por aqui que o cliente vê as cobranças e regulariza.
export default async function AssinaturaPage({ searchParams }: { searchParams: Promise<{ checkout?: string }> }) {
  const { checkout } = await searchParams;
  // O parâmetro só escolhe QUAL mensagem mostrar; nunca altera acesso nem estado financeiro.
  const retorno = checkout === "sucesso" || checkout === "cancelado" || checkout === "expirado" ? checkout : null;
  const sessao = await exigirSessao({ permitirSuspensa: true });
  const painel = await obterPainel();
  return <PainelAssinatura painel={painel} ehAdmin={sessao.usuario.papel === "admin"} ehPlataforma={ehAdminPlataforma(sessao.usuario)} retornoCheckout={retorno} />;
}
