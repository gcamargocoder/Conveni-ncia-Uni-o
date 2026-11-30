"use client";

import { useEffect } from "react";
import { marcarLicencaSuspensaLocal } from "@/services/offline/licenca-local.service";

/** Espelha no aparelho o estado da licença que o SERVIDOR acabou de avaliar (não usa o relógio do navegador). */
export function SincronizaLicencaLocal({ suspensa }: { suspensa: boolean }) {
  useEffect(() => {
    void marcarLicencaSuspensaLocal(suspensa);
  }, [suspensa]);
  return null;
}
