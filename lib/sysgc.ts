/**
 * Identidade institucional da SYSGC (fornecedora do sistema) — ÚNICA fonte de verdade dos contatos e dos
 * caminhos das logos. O rodapé do menu e a página "Suporte e contato" leem daqui; não duplique estes dados.
 *
 * Os contatos são os OFICIAIS já cadastrados no SaaS Têxtil (`apps/web/src/lib/sysgc.ts`): nada aqui foi inventado.
 *
 * LOGOS (PNG oficiais 1254×1254, RGB, sem transparência — fundo próprio; copiados sem edição de "LOGO SYSGC"):
 *   - compacta (símbolo, sem o nome escrito): `Logo.png`       → rodapé do menu, ao lado do texto "SYSGC"
 *   - completa (símbolo + "SYSGC"):           `Logo SYSGC.png` → página de suporte
 * Ficam em `public/logos/` (pasta liberada do filtro de login do middleware: são só imagens da marca).
 */
const WHATSAPP_DIGITS = "5517997399869";

export const SYSGC = {
  name: "SYSGC",
  tagline: "Desenvolvimento de sistemas e soluções tecnológicas",
  site: { url: "https://www.sysgc.com.br", label: "www.sysgc.com.br" },
  whatsapp: { url: `https://wa.me/${WHATSAPP_DIGITS}`, label: "+55 17 99739-9869" },
  phone: { url: `tel:+${WHATSAPP_DIGITS}`, label: "+55 17 99739-9869" },
  email: { url: "mailto:suporte.sysgc@gmail.com", label: "suporte.sysgc@gmail.com" },
  logos: {
    compact: "/logos/sysgc-logo-compact.png",
    full: "/logos/sysgc-logo.png",
  },
  supportPath: "/suporte",
} as const;
