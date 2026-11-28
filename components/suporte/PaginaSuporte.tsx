import { Globe, Mail, MessageCircle, Phone, type LucideIcon } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { SYSGC } from "@/lib/sysgc";
import { SysgcLogo } from "./SysgcLogo";

interface Canal {
  chave: string;
  titulo: string;
  valor: string;
  href: string;
  icone: LucideIcon;
  /** Abre fora do app (nova aba). `mailto:` e `tel:` delegam ao aplicativo do aparelho. */
  externo?: boolean;
  rotulo: string;
}

const CANAIS: Canal[] = [
  {
    chave: "whatsapp",
    titulo: "WhatsApp",
    valor: SYSGC.whatsapp.label,
    href: SYSGC.whatsapp.url,
    icone: MessageCircle,
    externo: true,
    rotulo: `WhatsApp da ${SYSGC.name}: ${SYSGC.whatsapp.label} (abre em nova aba)`,
  },
  {
    chave: "telefone",
    titulo: "Telefone",
    valor: SYSGC.phone.label,
    href: SYSGC.phone.url,
    icone: Phone,
    rotulo: `Ligar para a ${SYSGC.name}: ${SYSGC.phone.label}`,
  },
  {
    chave: "email",
    titulo: "E-mail de suporte",
    valor: SYSGC.email.label,
    href: SYSGC.email.url,
    icone: Mail,
    rotulo: `Enviar e-mail para o suporte da ${SYSGC.name}: ${SYSGC.email.label}`,
  },
  {
    chave: "site",
    titulo: "Site oficial",
    valor: SYSGC.site.label,
    href: SYSGC.site.url,
    icone: Globe,
    externo: true,
    rotulo: `Site oficial da ${SYSGC.name}: ${SYSGC.site.label} (abre em nova aba)`,
  },
];

/** Em cartões estreitos o e-mail quebra ANTES do "@" (suporte.sysgc / @gmail.com), nunca no meio do domínio. */
function comQuebraNoArroba(valor: string) {
  const i = valor.indexOf("@");
  if (i < 0) return valor;
  return (
    <>
      {valor.slice(0, i)}
      <wbr />
      {valor.slice(i)}
    </>
  );
}

/** Suporte e contato — institucional, igual para todos os perfis (nenhum dado do negócio). */
export function PaginaSuporte() {
  return (
    <main className="max-w-2xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Suporte e contato</h1>
        <p className="text-slate-500 text-sm">Fale com quem desenvolve e mantém o sistema da Conveniência União.</p>
      </header>

      <Card className="flex flex-col items-center gap-3 text-center">
        <SysgcLogo variant="full" />
        <h2 className="text-xl font-bold text-slate-900">{SYSGC.name}</h2>
        <p className="text-base font-medium text-slate-800">{SYSGC.tagline}</p>
        <p className="max-w-prose text-sm text-slate-500">
          A {SYSGC.name} é responsável pelo desenvolvimento e pelo suporte tecnológico do sistema da Conveniência
          União. Use os canais abaixo para tirar dúvidas, pedir ajuda no uso do sistema ou relatar algum problema.
        </p>
      </Card>

      <ul aria-label="Canais de contato" className="grid gap-3 sm:grid-cols-2">
        {CANAIS.map((c) => {
          const Icone = c.icone;
          return (
            <li key={c.chave}>
              <a
                href={c.href}
                aria-label={c.rotulo}
                {...(c.externo ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                className="group flex min-h-16 items-center gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-card transition-colors hover:border-brand-200 hover:bg-sky-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600"
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-full bg-sky-100 text-brand-700">
                  <Icone aria-hidden="true" className="size-5" />
                </span>
                <span className="min-w-0">
                  <span className="block text-xs font-medium uppercase tracking-wide text-slate-400">{c.titulo}</span>
                  <span className="block break-words text-sm font-semibold text-slate-900">{comQuebraNoArroba(c.valor)}</span>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </main>
  );
}
