/**
 * js/pwa.js — Bootstrap da camada PWA (Service Worker + manifest).
 * ============================================================================
 *
 * RESPONSABILIDADES:
 *   • Registrar `sw.js` com scope explícito (idempotente; falha silenciosa
 *     se Service Worker não suportado).
 *   • Detectar troca de controller (nova versão do SW ativou) e recarregar
 *     a aba automaticamente — multi-tab safe via `controllerchange`.
 *
 * NÃO FAZ:
 *   • Não injeta o <link rel="manifest"> — ele está no HTML (rápido de
 *     detectar, sem atraso do parse de JS).
 *   • Não implementa "install prompt" — o usuário instala pelo menu do
 *     navegador ("Instalar app"). Adicionar prompt nativo é próximo passo
 *     opcional (ver README §PWA).
 *
 * MULTI-TAB SAFE:
 *   A versão anterior usava `updatefound` + `statechange` por registro.
 *   Isso recarrega apenas a aba que detectou o update — abas em paralelo
 *   continuavam servindo o SW antigo até reload manual.
 *
 *   Trocamos por `controllerchange` em `navigator.serviceWorker`. Quando
 *   um SW novo assume (via skipWaiting + clients.claim em sw.js),
 *   `controllerchange` dispara em TODAS as abas que estavam sob o SW
 *   antigo. Todas recarregam e pegam o shell novo.
 *
 *   Guard `hadController`: na 1ª visita, `clients.claim()` faz o controller
 *   mudar de `null` para o SW recém-instalado — isso também dispara
 *   `controllerchange`. Sem guard, a 1ª visita recarregaria sem motivo.
 *   Capturamos `hadController` o mais cedo possível (antes do `load`),
 *   então na 1ª visita ele é `false` e não há reload.
 *
 * CSP: carregado via <script src="js/pwa.js" defer> — permitido por
 * `script-src 'self'`.
 * ============================================================================
 */

(function registerPwa() {
  if (typeof window === "undefined") return;
  if (!("serviceWorker" in navigator)) return;

  // Captura ANTES do load para minimizar race window: se algo registrar
  // SW entre a execução de pwa.js (defer) e o load, o controller mudaria.
  // Capturar cedo pega o estado mais próximo do "início de sessão".
  const hadController = !!navigator.serviceWorker.controller;

  // Multi-tab safe reload: `controllerchange` dispara em toda aba cujo
  // controller mudou (v1→v2 via skipWaiting+claim, ou null→v1 na 1ª visita).
  // `hadController` guard distingue os casos.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) return; // 1ª visita → sem reload
    window.location.reload();
  });

  // Registra após o load para não competir com recursos críticos.
  window.addEventListener("load", async () => {
    try {
      const reg = await navigator.serviceWorker.register("./sw.js", {
        // Scope explícito: defende contra mover `sw.js` para subpasta
        // (default seria o diretório do script, quebrando GH Pages subpath).
        // `./` resolve para o diretório do documento.
        scope: "./"
      });

      console.info("[pwa] Service Worker registrado:", reg.scope);
    } catch (err) {
      // Falha de registro não é fatal — app funciona sem PWA.
      console.warn("[pwa] Registro do Service Worker falhou:", err);
    }
  });
})();