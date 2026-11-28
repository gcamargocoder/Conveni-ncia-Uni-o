import { redirect } from "next/navigation";
import { PlataformaAdmin } from "@/components/assinatura/PlataformaAdmin";
import { exigirAdmin } from "@/lib/auth/servidor";
import { ehAdminPlataforma } from "@/lib/licenca/config";

export const dynamic = "force-dynamic";

// Só o administrador da PLATAFORMA (e-mail em PLATAFORMA_ADMIN_EMAILS). O administrador da loja volta para Assinatura.
export default async function PlataformaPage() {
  const sessao = await exigirAdmin({ permitirSuspensa: true });
  if (!ehAdminPlataforma(sessao.usuario)) redirect("/assinatura");
  return <PlataformaAdmin />;
}
