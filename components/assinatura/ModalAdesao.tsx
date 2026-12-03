"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import type { AdesaoGuarda } from "@/lib/licenca/guarda";

const fmt = (iso: string) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });

/** Conteúdo do aviso (apresentação pura, testável sem navegador). O servidor é quem decide prazo e bloqueio; isto só informa. */
export function ConteudoAdesao({ adesao }: { adesao: AdesaoGuarda }) {
  const dias = adesao.diasRestantes ?? 0;
  return (
    <div className="flex flex-col gap-3 text-sm text-slate-700" data-testid="conteudo-adesao">
      <p>
        Para continuar usando o sistema é necessário <strong>contratar um plano</strong>. Você pode usar o sistema normalmente durante o prazo.
      </p>
      <p data-testid="prazo-adesao">
        {adesao.prazoAte ? (
          <>
            Prazo para contratar: <strong>{dias <= 1 ? "termina hoje ou amanhã" : `${dias} dias restantes`}</strong> (até {fmt(adesao.prazoAte)}; o prazo é de 5 dias corridos, ou 120 horas, contados do primeiro aviso).
            {adesao.prorrogado && adesao.prazoOriginalAte && <> Prazo original: {fmt(adesao.prazoOriginalAte)} (prorrogado pela administração).</>}
          </>
        ) : null}
      </p>
      <p className="rounded-lg border border-warning-600/30 bg-warning-50 p-3 text-warning-700" data-testid="consequencia-adesao">
        Se o prazo terminar sem a contratação confirmada, o acesso operacional (PDV, vendas, estoque e demais operações) será <strong>suspenso</strong>. Seus dados ficam preservados e o login, a área Assinatura e o suporte continuam disponíveis.
      </p>
      <p className="text-xs text-slate-500">Seu pré-cadastro, a consulta aos planos e ao contrato e a contratação estão na tela Assinatura. A contratação só vale após a confirmação do pagamento.</p>
    </div>
  );
}

let dispensadoNestaCarga = false;

/**
 * Modal obrigatório de contratação. Fechar só o esconde NESTA carga da página: a exigência continua (faixa fixa no topo) e o modal volta
 * a cada novo acesso. Não aparece dentro da própria tela Assinatura, onde o cliente já está contratando.
 */
export function ModalAdesao({ adesao }: { adesao: AdesaoGuarda | null | undefined }) {
  const caminho = usePathname() ?? "";
  const [fechado, setFechado] = useState(dispensadoNestaCarga);
  if (!adesao?.exibirModal || caminho.startsWith("/assinatura")) return null;
  return (
    <Modal
      aberto={!fechado}
      titulo="Contratação obrigatória"
      onFechar={() => {
        dispensadoNestaCarga = true;
        setFechado(true);
      }}
      rodape={
        <>
          <Button
            variante="secondary"
            tamanho="sm"
            onClick={() => {
              dispensadoNestaCarga = true;
              setFechado(true);
            }}
          >
            Lembrar depois
          </Button>
          <Link href="/assinatura" className="inline-flex" data-testid="adesao-ir-assinatura">
            <Button tamanho="sm">Fazer o pré-cadastro e contratar</Button>
          </Link>
        </>
      }
    >
      <ConteudoAdesao adesao={adesao} />
    </Modal>
  );
}
