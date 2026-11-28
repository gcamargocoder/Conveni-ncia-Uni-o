import { PaginaSuporte } from "@/components/suporte/PaginaSuporte";
import { exigirSessao } from "@/lib/auth/servidor";

export const dynamic = "force-dynamic";

// Mesma proteção das demais telas: exige login (qualquer perfil). A página só tem contatos institucionais.
export default async function SuportePage() {
  await exigirSessao();
  return <PaginaSuporte />;
}
