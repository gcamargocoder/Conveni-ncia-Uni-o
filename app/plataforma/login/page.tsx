import { redirect } from "next/navigation";
import { FormLoginPlataforma } from "@/components/plataforma/FormLoginPlataforma";
import { MoldePlataforma } from "@/components/plataforma/MoldePlataforma";
import { obterSessaoPlataformaAtual } from "@/lib/plataforma/servidor";
import { destinoPlataformaSeguro } from "@/lib/plataforma/constantes";

export const dynamic = "force-dynamic";

export const metadata = { title: "Entrar — SYSGC Plataforma" };

export default async function LoginPlataformaPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams;
  const destino = destinoPlataformaSeguro(next);

  // Quem já tem sessão da plataforma não precisa ver o login de novo.
  if (await obterSessaoPlataformaAtual()) redirect(destino);

  return (
    <MoldePlataforma titulo="Entrar" subtitulo="Administração da plataforma SYSGC">
      <FormLoginPlataforma destino={destino} />
    </MoldePlataforma>
  );
}
