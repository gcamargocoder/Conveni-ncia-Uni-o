import { dataContrato } from "@/lib/contrato/formatar";

export interface DadosLeituraContrato {
  versao: string;
  dataVersao: string;
  titulo: string;
  texto: string;
  sha256: string;
}

const ehSecao = (l: string) => /^CL[ÁA]USULA \d+ — /.test(l) || l === "CONTRATANTE" || l === "PLANO CONTRATADO";

/**
 * Área de LEITURA do contrato integral: rolagem própria (teclado e leitor de tela), versão e data em destaque, e o texto EXATO
 * recebido do servidor (nenhuma linha é resumida ou escondida). Funciona em celular e em computador.
 */
export function LeituraContrato({ contrato, id = "contrato-integral" }: { contrato: DadosLeituraContrato; id?: string }) {
  const linhas = contrato.texto.split("\n");
  return (
    <section aria-labelledby={`${id}-titulo`} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={`${id}-titulo`} className="text-sm font-semibold text-slate-800">
          Contrato integral
        </h3>
        <p className="text-xs text-slate-500" data-testid="contrato-versao">
          Versão {contrato.versao} · {dataContrato(contrato.dataVersao)} · SHA-256 {contrato.sha256.slice(0, 12)}…
        </p>
      </div>
      <div
        id={id}
        role="document"
        tabIndex={0}
        aria-label={`Texto integral do contrato, versão ${contrato.versao}`}
        data-testid="contrato-texto"
        className="max-h-[55vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 text-sm leading-relaxed text-slate-700 focus:outline-none focus:ring-2 focus:ring-brand-200"
      >
        {linhas.map((l, i) =>
          l === "" ? (
            <div key={i} className="h-2" aria-hidden="true" />
          ) : i === 0 ? (
            <h4 key={i} className="text-base font-bold text-slate-900">
              {l}
            </h4>
          ) : ehSecao(l) ? (
            <h4 key={i} className="mt-2 font-bold text-slate-900">
              {l}
            </h4>
          ) : (
            <p key={i} className="break-words">
              {l}
            </p>
          )
        )}
      </div>
    </section>
  );
}
