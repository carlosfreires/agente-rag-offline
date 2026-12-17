/**
 * sw.js — Service Worker do Agente RAG Offline.
 * ============================================================================
 *
 * ESTRATÉGIAS:
 *
 *   ┌──────────────────────────────┬─────────────────────────────────────┐
 *   │ Recurso                       │ Estratégia                          │
 *   ├──────────────────────────────┼─────────────────────────────────────┤
 *   │ App shell (self, precached)   │ Cache-first (instaloado no install) │
 *   │ data/default-rag.json         │ Network-first (fallback cache)      │
 *   │ CDNs (cdnjs, esm.run, jsdelivr)│ Cache-first (runtime cache)       │
 *   │ huggingface.co / *.hf.co      │ NÃO intercepta (WebLLM cuida)       │
 *   │ POST/PUT/DELETE               │ NÃO intercepta                      │
 *   │ Outras origens                │ NÃO intercepta (browser padrão)     │
 *   └──────────────────────────────┴─────────────────────────────────────┘
 *
 * POR QUÊ CADA ESCOLHA:
 *
 *   • App shell cache-first: shell muda raramente; cache-first dá boot
 *     instantâneo offline. Atualização requer bump de CACHE_VERSION.
 *
 *   • default-rag.json network-first: base de conhecimento muda com o
 *     tempo; queremos conteúdo fresco. Cache serve como fallback offline.
 *
 *   • CDNs cache-first: scripts de PDF.js, WebLLM e Transformers.js são
 *     version-pinned por importmap + URL fixa → cache seguro. Sem isso,
 *     ficar offline quebra o parsing de PDF e WebGPU.
 *
 *   • Hugging Face NÃO interceptado: WebLLM e Transformers.js usam
 *     Cache API com nomes próprios para os pesos dos modelos (~1GB). Se
 *     o SW interceptasse, haveria double-cache e possível corrupção.
 *
 *   • Navegações: cache-first no shell; fallback para index.html se a
 *     URL exata não estiver em cache (SPA-like).
 *
 * NAMESPACING DE CACHES:
 *   Caches Storage é compartilhado entre TODOS os Service Workers da
 *   mesma origem (origin). Em GH Pages, vários project pages dividem
 *   `user.github.io` — `caches.keys()` retorna caches de outros apps.
 *
 *   A versão anterior (v1/v2) usava nomes genéricos (`shell-vN` /
 *   `runtime-vN`) e filtrava com `!k.endsWith(CACHE_VERSION)` — que
 *   DELETAVA caches de outros PWAs na mesma origem.
 *
 *   Fix: prefixo `rag-agent` em todos os nomes + filtro que só apaga
 *   caches do nosso namespace (mais legacy unprefixed, one-time). Caches
 *   de outros apps são preservados.
 *
 * VERSIONAMENTO:
 *   Incrementar `CACHE_VERSION` a cada deploy que altere algum arquivo
 *   do shell. O activate() limpa caches de versões anteriores.
 *
 *   Histórico:
 *     v1 → versão inicial (finalização PWA)
 *     v2 → CSP de index.html corrigida (unsafe-inline para importmap
 *          inline + meta mobile-web-app-capable)
 *     v3 → rebrand "Agente RAG Offline" + namespacing de caches
 *          (`rag-agent-*`) + filtro restritivo no activate (evita
 *          deletar caches de outros apps na mesma origem)
 *
 *   Fluxo de atualização:
 *     1. Novo sw.js é detectado no fetch (byte-diff).
 *     2. install() precacha shell novo em `rag-agent-shell-vN+1`.
 *     3. skipWaiting() ativa imediatamente.
 *     4. activate() apaga versões antigas do nosso namespace (+ legacy
 *        unprefixed one-time) e chama clients.claim().
 *     5. js/pwa.js escuta `controllerchange` em toda aba e recarrega.
 * ============================================================================
 */


/* ============================================================================
   CONSTANTES
   ============================================================================ */

const CACHE_NAMESPACE = "rag-agent";

const CACHE_VERSION = "v3";

const CACHE_SHELL = `${CACHE_NAMESPACE}-shell-${CACHE_VERSION}`;
const CACHE_RUNTIME = `${CACHE_NAMESPACE}-runtime-${CACHE_VERSION}`;

/**
 * Assets do app shell precached no install.
 * Devem existir no deploy; falhas individuais são logadas mas não
 * impedem a ativação (graceful degradation).
 */
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./css/style.css",
  "./js/app.js",
  "./js/models.js",
  "./js/memory.js",
  "./js/vectorStore.js",
  "./js/documentParser.js",
  "./js/llmEngine.js",
  "./js/pwa.js",
  "./manifest.json",
  "./icons/favicon.svg"
];

/**
 * Origens externas com runtime cache (cache-first após primeiro fetch).
 * Todas são version-pinned por URL fixa (importmap + <script>).
 */
const RUNTIME_CACHE_ORIGINS = new Set([
  "https://cdnjs.cloudflare.com",
  "https://esm.run",
  "https://cdn.jsdelivr.net"
]);

/**
 * Padrões de URL que NUNCA devem ser interceptados pelo SW.
 * Modelos (~1GB) são gerenciados pela Cache API interna do WebLLM/TJS.
 */
const NEVER_CACHE_PATTERNS = [
  /huggingface\.co/,
  /\.hf\.co/
];


/* ============================================================================
   INSTALL — precache do shell
   ============================================================================ */

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_SHELL);

      // Adiciona individualmente: uma falha não derruba o resto.
      await Promise.all(
        SHELL_ASSETS.map((url) =>
          cache.add(url).catch((err) =>
            console.warn("[sw] precache falhou:", url, err?.message || err)
          )
        )
      );

      // Ativa imediatamente (não espera abas fecharem)
      await self.skipWaiting();
    })()
  );
});


/* ============================================================================
   ACTIVATE — limpa caches antigos e assume controle
   ============================================================================ */

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();

      // Filtro restritivo (evita deletar caches de outros apps na mesma origem):
      //   • Mantém as caches da versão atual (shell + runtime)
      //   • Deleta versões antigas do NOSSO namespace (`rag-agent-*`)
      //   • Deleta legacy unprefixed (`shell-*`, `runtime-*`) uma única vez
      //     — migração v1/v2 → v3. Se outro app na mesma origem usar exatos
      //     prefixos "shell-" ou "runtime-", seu cache é deletado — trade-off
      //     aceitável para evitar leak permanente de ~50KB.
      //   • NÃO toca em caches de outros apps (prefixos diferentes)
      const toDelete = keys.filter((k) => {
        if (k === CACHE_SHELL || k === CACHE_RUNTIME) return false;
        if (k.startsWith(CACHE_NAMESPACE + "-")) return true;
        if (k.startsWith("shell-") || k.startsWith("runtime-")) return true;
        return false;
      });

      await Promise.all(toDelete.map((k) => caches.delete(k)));

      // Assume controle das abas abertas sem recarregar
      await self.clients.claim();
    })()
  );
});


/* ============================================================================
   FETCH — roteamento por estratégia
   ============================================================================ */

self.addEventListener("fetch", (event) => {
  const { request } = event;

  // Só interceptamos GET
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Modelos (HuggingFace) — não interceptar
  if (NEVER_CACHE_PATTERNS.some((re) => re.test(url.href))) return;

  // data/default-rag.json — network-first
  if (url.pathname.endsWith("/default-rag.json")) {
    event.respondWith(networkFirst(request, CACHE_RUNTIME));
    return;
  }

  // App shell (mesma origem)
  if (url.origin === self.location.origin) {
    const ignoreSearch = request.mode === "navigate";
    event.respondWith(cacheFirst(request, CACHE_SHELL, ignoreSearch));
    return;
  }

  // CDN — runtime cache-first
  if (RUNTIME_CACHE_ORIGINS.has(url.origin)) {
    event.respondWith(cacheFirst(request, CACHE_RUNTIME, false));
    return;
  }

  // Outras origens — deixa o browser tratar
});


/* ============================================================================
   ESTRATÉGIAS
   ============================================================================ */

/**
 * Cache-first com fallback de rede e fallback final de index.html
 * para navegações (SPA-like).
 *
 * @param {Request} request
 * @param {string} cacheName
 * @param {boolean} ignoreSearch
 * @returns {Promise<Response>}
 */
async function cacheFirst(request, cacheName, ignoreSearch = false) {
  const cache = await caches.open(cacheName);

  // 1) Cache exato
  const cached = await cache.match(request, { ignoreSearch });
  if (cached) return cached;

  // 2) Navegação: fallback para index.html (SPA-like)
  if (request.mode === "navigate") {
    const indexFallback =
      (await cache.match("./index.html")) || (await cache.match("./"));
    if (indexFallback) return indexFallback;
  }

  // 3) Rede
  try {
    const response = await fetch(request);

    if (response && response.ok) {
      // Cacheia clone (não consome a resposta devolvida ao caller)
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    // Offline e sem cache
    return new Response("Offline", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }
}


/**
 * Network-first com fallback de cache.
 * Prioriza conteúdo fresco; cache só cobre cenário offline.
 *
 * @param {Request} request
 * @param {string} cacheName
 * @returns {Promise<Response>}
 */
async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);

  try {
    const response = await fetch(request);

    if (response && response.ok) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;

    return new Response("Offline", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }
}