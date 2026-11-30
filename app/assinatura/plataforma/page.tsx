import { redirect } from "next/navigation";
import { exigirSessao } from "@/lib/auth/servidor";

export const dynamic = "force-dynamic";

// Endereço antigo da administração da plataforma. A área agora é independente do Portal do Cliente: fica em
// /plataforma, com login e sessão próprios. Aqui só se leva quem chegou por um favorito antigo.
export default async function PlataformaLegadaPage() {
  await exigirSessao({ permitirSuspensa: true });
  redirect("/plataforma");
}
