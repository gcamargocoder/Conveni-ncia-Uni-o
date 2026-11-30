import { PlataformaAdmin } from "@/components/plataforma/PlataformaAdmin";
import { exigirPlataforma } from "@/lib/plataforma/servidor";

export const dynamic = "force-dynamic";

// Painel central da SYSGC: só administradores da plataforma (sessão própria + e-mail em PLATAFORMA_ADMIN_EMAILS).
export default async function PlataformaPage() {
  await exigirPlataforma();
  return <PlataformaAdmin />;
}
