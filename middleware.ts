import { NextResponse, type NextRequest } from "next/server";
import { COOKIE_SESSAO, rotaApiPublica, rotaPublica } from "@/lib/auth/constantes";
import { COOKIE_PLATAFORMA, ROTA_LOGIN_PLATAFORMA, rotaApiDaPlataforma, rotaDaPlataforma, rotaPublicaDaPlataforma } from "@/lib/plataforma/constantes";

/**
 * Primeira barreira (roda no Edge, sem acesso ao banco): quem não traz nem o
 * cookie de sessão é mandado para /login antes de qualquer página ser
 * renderizada. É só um filtro barato — a validação REAL da sessão (existe,
 * não expirou, usuário ativo, papel) é feita no servidor, contra o banco, em
 * cada página (`exigirSessao`) e em cada Server Action (`verificarAcesso`).
 *
 * Server Actions (cabeçalho `next-action`) passam sem redirecionamento: elas
 * se protegem sozinhas e respondem com um resultado estruturado, o que
 * mantém intacta a fila de sincronização offline quando a sessão expira.
 *
 * A área da PLATAFORMA (/plataforma, /api/plataforma) tem barreira própria e SEPARADA: só vale o cookie da plataforma.
 * O cookie operacional nunca abre essa área (e o da plataforma nunca abre a operacional). Respostas sempre no-store.
 */
export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  const cabecalhos = new Headers(request.headers);
  cabecalhos.set("x-pathname", pathname + search);
  // Pedido de "cópia neutra" feito pelo service worker (ver public/sw.js e app/layout.tsx): o layout
  // renderiza sem dados da sessão e a resposta confirma com o mesmo cabeçalho.
  const neutra = request.headers.get("x-pagina-neutra") === "1";
  const ehPlataforma = rotaDaPlataforma(pathname) || rotaApiDaPlataforma(pathname);
  const seguir = () => {
    const resposta = NextResponse.next({ request: { headers: cabecalhos } });
    if (neutra) resposta.headers.set("x-pagina-neutra", "1");
    if (ehPlataforma) resposta.headers.set("Cache-Control", "no-store");
    return resposta;
  };

  if (ehPlataforma) return protegerPlataforma(request, seguir);

  if (rotaPublica(pathname)) return seguir();
  // Webhook do Asaas: caminho exato; a autenticação (token em cabeçalho) é feita pelo próprio handler.
  if (rotaApiPublica(pathname)) return seguir();

  const temCookie = Boolean(request.cookies.get(COOKIE_SESSAO)?.value);
  if (temCookie) return seguir();

  // Só Server Actions de verdade (POST) e nunca em /api: qualquer outra
  // requisição com esse cabeçalho forjado é tratada como acesso comum.
  const ehApi = pathname.startsWith("/api/");
  if (!ehApi && request.method === "POST" && request.headers.has("next-action")) return seguir();

  if (ehApi) {
    return NextResponse.json({ erro: "Não autenticado." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  const destino = request.nextUrl.clone();
  destino.pathname = "/login";
  destino.search = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(destino);
}

const SEM_CACHE = { "Cache-Control": "no-store" };

/**
 * Filtro da área da plataforma (roda no Edge, sem banco): só o cookie da PLATAFORMA conta; a validação real é do
 * servidor. Sem ele: API → 401; quem traz uma sessão de conveniência recebe 404 (a área não existe para o lado
 * operacional); os demais vão para /plataforma/login. O login é a única rota pública.
 */
function protegerPlataforma(request: NextRequest, seguir: () => NextResponse): NextResponse {
  const { pathname, search } = request.nextUrl;
  if (rotaPublicaDaPlataforma(pathname)) return seguir();
  if (request.cookies.get(COOKIE_PLATAFORMA)?.value) return seguir();

  if (pathname.startsWith("/api/")) return NextResponse.json({ erro: "Não autenticado." }, { status: 401, headers: SEM_CACHE });
  // Server Action de verdade (POST): ela mesma recusa sem sessão da plataforma, com resultado estruturado.
  if (request.method === "POST" && request.headers.has("next-action")) return seguir();

  if (request.cookies.get(COOKIE_SESSAO)?.value) {
    return new NextResponse("Not Found", { status: 404, headers: { ...SEM_CACHE, "Content-Type": "text/plain; charset=utf-8" } });
  }

  const destino = request.nextUrl.clone();
  destino.pathname = ROTA_LOGIN_PLATAFORMA;
  destino.search = pathname === "/plataforma" ? "" : `?next=${encodeURIComponent(pathname + search)}`;
  const resposta = NextResponse.redirect(destino);
  resposta.headers.set("Cache-Control", "no-store");
  return resposta;
}

export const config = {
  // Tudo, exceto arquivos estáticos do Next e da pasta public (ícones, logos,
  // service worker, manifest). Esses não contêm dados e precisam carregar
  // mesmo antes do login (inclusive a própria tela de login).
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|sw.js|icons/|logos/|logo-auto-posto-uniao.jpeg|offline.html|manifest.webmanifest).*)",
  ],
};
