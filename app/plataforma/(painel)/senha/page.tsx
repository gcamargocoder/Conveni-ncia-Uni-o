import { FormTrocaSenhaPlataforma } from "@/components/plataforma/FormTrocaSenhaPlataforma";
import { exigirPlataforma } from "@/lib/plataforma/servidor";

export const dynamic = "force-dynamic";

export const metadata = { title: "Alterar senha — SYSGC Plataforma" };

export default async function SenhaPlataformaPage() {
  await exigirPlataforma();
  return (
    <main className="max-w-6xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Alterar senha</h1>
        <p className="text-slate-500 text-sm">Ao trocar a senha, todas as sessões da plataforma são encerradas e você entra novamente.</p>
      </header>
      <FormTrocaSenhaPlataforma />
    </main>
  );
}
