"use client";

import { useEffect, useRef, useState } from "react";
import { SYSGC } from "@/lib/sysgc";

interface SysgcLogoProps {
  variant: "compact" | "full";
  className?: string;
}

/**
 * Logo oficial da SYSGC exibida SEM alterações: altura fixa e largura automática (proporção original preservada,
 * sem corte nem distorção). Os PNGs oficiais são quadrados e trazem o fundo próprio; os cantos arredondados são
 * só da moldura (CSS) — os arquivos não são alterados. Se o arquivo faltar, mostra um espaço reservado neutro.
 * O nome "SYSGC" sempre aparece também como texto, por isso a imagem é decorativa (`alt=""`).
 */
export function SysgcLogo({ variant, className = "" }: SysgcLogoProps) {
  const [falhou, setFalhou] = useState(false);
  const ref = useRef<HTMLImageElement>(null);

  // O erro pode acontecer antes da hidratação (HTML do servidor): confere ao montar.
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) setFalhou(true);
  }, []);

  const altura = variant === "compact" ? "h-6" : "h-28 sm:h-36";
  const moldura = variant === "compact" ? "rounded-md" : "rounded-2xl";

  if (falhou) {
    return (
      <span
        aria-hidden="true"
        data-testid="sysgc-logo-placeholder"
        className={`shrink-0 aspect-square border border-dashed border-slate-300 ${altura} ${moldura} ${className}`}
      />
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element -- arquivo estático da marca: sem otimização, sem recorte
    <img
      ref={ref}
      src={variant === "compact" ? SYSGC.logos.compact : SYSGC.logos.full}
      alt=""
      data-testid="sysgc-logo"
      className={`w-auto max-w-full shrink-0 ${altura} ${moldura} ${className}`}
      onError={() => setFalhou(true)}
    />
  );
}
