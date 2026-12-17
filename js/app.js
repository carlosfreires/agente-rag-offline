/**
 * js/app.js — Orquestrador do Agente RAG Offline.
 * ============================================================================
 *
 * INTEGRA:
 *   • models.js         → catálogo, detecção WebGPU, validação
 *   • memory.js         → SessionMemory + estimateTokens
 *   • vectorStore.js    → BM25 index + search
 *   • documentParser.js → PDF/TXT/MD/JSON → chunks
 *   • llmEngine.js      → geração WebGPU/CPU em streaming
 *
 * FLUXO DE BOOT:
 *   1. Valida drift HTML ↔ models.js
 *   2. Inicializa tema (localStorage) e system prompt (localStorage)
 *   3. Wiring de eventos
 *   4. Carrega default-rag.json (base de exemplo; suporta envelope + suggestions)
 *   5. Detecta WebGPU (informacional)
 *   6. Abre consent dialog (modal nativo)
 *
 * FLUXO DE CONSENT (choice ∈ {"gpu","cpu","skip"}):
 *   • "gpu"  → detectWebGPU; se suportado, init GPU; senão auto-fallback CPU
 *   • "cpu"  → init CPU
 *   • "skip" → modo consulta (chat busca na KB e mostra trechos, sem LLM)
 *
 * FLUXO DE CHAT (handleChatSubmit):
 *   1. Guards: generating?, KB vazia?
 *   2. Se !llm.isReady:
 *        - state.mode==="skip" → handleKbOnlyQuery()  (mostra chunks)
 *        - senão               → mensagem pedindo para carregar modelo
 *   3. Senão → handleLLMQuery():
 *        a) search vectorStore com minScore
 *        b) selectChunksWithinBudget() — ajusta nº de chunks ao budget
 *        c) computeHistoryBudget() — reserva espaço para histórico
 *        d) llm.generateStream({...}) com onToken streaming
 *        e) on success → memory.addTurn(); addCopyButton()
 *        f) on error   → preserva parcial + erro (se parcial substancial)
 *
 * ESTADO GLOBAL (módulo):
 *   state.mode        — "pending" | "gpu" | "cpu" | "skip"
 *   state.generating  — bool (durante streaming LLM)
 *   state.status      — "loading" | "ready" | "error" (para placeholder)
 *
 * NOTAS DE DESIGN:
 *   • `btnClearChat` é desabilitado durante geração. Sem isso, o usuário
 *     poderia limpar enquanto a resposta ainda está streaming; o bubble
 *     seria removido do DOM, mas o streaming continuaria e no fim
 *     `memory.addTurn()` re-adicionaria o turno — corrompendo o estado
 *     ("limpei mas voltou").
 *   • `btnLoadModel` é desabilitado durante geração (defesa em
 *     profundidade — `llm.init()` já tem guard, mas a UI dá feedback
 *     visual imediato).
 *   • `initSystemPrompt` distingue "nunca setado" (null) de "usuário
 *     limpou" (""). Sem isso, usuário não consegue persistir prompt
 *     vazio — textarea reverte ao default do HTML após reload.
 *   • Tema tem 4 valores: `auto` (resolve via prefers-color-scheme),
 *     `light` (Papel), `dark` (Obsidiana) e `aurora` (premium gradient).
 *     O `aria-label` do botão descreve o tema atual + próximo destino.
 *     `<meta name="theme-color">` é atualizado dinamicamente para o
 *     browser chrome refletir o tema ativo (inclui listener para
 *     mudança de preferência do SO em modo auto).
 * ============================================================================
 */

import {
  detectWebGPU,
  getRecommendedModel,
  getModelById,
  validateSelectAgainstCatalog,
  RUNTIMES
} from "./models.js";

import { SessionMemory, estimateTokens } from "./memory.js";

import { LocalVectorStore } from "./vectorStore.js";

import { DocumentParser, ERROR_CODES } from "./documentParser.js";

import { LocalLLMEngine } from "./llmEngine.js";


/* ============================================================================
   CONSTANTES DE CONFIGURAÇÃO
   ============================================================================ */

/** Top-K chunks retornados pelo vectorStore.search. */
const SEARCH_TOP_K = 3;

/** Score mínimo BM25 (filtra ruído). Ver comentário em vectorStore.search. */
const SEARCH_MIN_SCORE = 0.3;

/** Margem de segurança no cálculo de context window (absorve erro de estimativa). */
const CONTEXT_SAFETY_MARGIN = 200;

/** Tokens mínimos reservados para o histórico da conversa. */
const MIN_HISTORY_TOKENS = 400;

/** Chaves de localStorage. */
const STORAGE_KEYS = Object.freeze({
  THEME: "rag-theme",
  SYSTEM_PROMPT: "rag-system-prompt"
});

/** Sugestões padrão (fallback quando default-rag.json não traz sugestões). */
const DEFAULT_SUGGESTIONS = Object.freeze([
  "Resuma os pontos principais deste documento",
  "Quais são as obrigações e prazos mencionados?",
  "Há riscos ou cláusulas importantes?"
]);

/** Timeout para detectWebGPU no boot. */
const WEBGPU_DETECT_TIMEOUT_MS = 2500;

/**
 * Catálogo de temas disponíveis (ordem do ciclo no botão Tema).
 * Fonte única de verdade para:
 *   • ícone do botão
 *   • rótulo amigável (aria-label, title)
 *   • cor do <meta name="theme-color">
 */
const THEMES = Object.freeze({
  auto:   { icon: "♻️", label: "Automático", color: null },
  light:  { icon: "💎", label: "Papel",      color: "#f5f6f8" },
  dark:   { icon: "🔮", label: "Obsidiana",  color: "#0a0a0f" },
  aurora: { icon: "🌌", label: "Aurora",     color: "#080c18" }
});

/** Ordem do ciclo (auto → light → dark → aurora → auto). */
const THEME_ORDER = Object.freeze(["auto", "light", "dark", "aurora"]);


/* ============================================================================
   ESTADO GLOBAL
   ============================================================================ */

const state = {
  /** @type {"pending"|"gpu"|"cpu"|"skip"} */
  mode: "pending",
  /** @type {boolean} */
  generating: false,
  /** @type {"loading"|"ready"|"error"|"idle"} */
  status: "idle"
};


/* ============================================================================
   SINGLETONS DE MÓDULO
   ============================================================================ */

const memory = new SessionMemory({ persist: true });
const vectorStore = new LocalVectorStore();
const llm = new LocalLLMEngine();


/* ============================================================================
   REFERÊNCIAS DOM (cacheadas uma vez; HTML está congelado)
   ============================================================================ */

const dom = {
  // Topbar
  btnThemeToggle: document.getElementById("btn-theme-toggle"),
  btnClearChat: document.getElementById("btn-clear-chat"),
  btnToggleConfig: document.getElementById("btn-toggle-config"),

  // Status bar
  statusBar: document.getElementById("model-status-bar"),
  statusIndicator: document.getElementById("status-indicator"),
  statusText: document.getElementById("model-status-text"),
  progressWrapper: document.getElementById("progress-wrapper"),
  progressBar: document.getElementById("model-progress"),
  progressPct: document.getElementById("model-progress-pct"),

  // Config panel
  configBackdrop: document.getElementById("config-backdrop"),
  configPanel: document.getElementById("config-panel"),
  btnCloseConfig: document.getElementById("btn-close-config"),
  modelSelect: document.getElementById("model-select"),
  btnLoadModel: document.getElementById("btn-load-model"),
  systemPrompt: document.getElementById("system-prompt"),
  fileUpload: document.getElementById("file-upload"),
  fileDropzone: document.getElementById("file-dropzone"),
  docStatus: document.getElementById("doc-status"),
  btnExportJson: document.getElementById("btn-export-json"),

  // Chat
  chatMessages: document.getElementById("chat-messages"),
  faqSuggestions: document.getElementById("faq-suggestions"),
  chatForm: document.getElementById("chat-form"),
  userInput: document.getElementById("user-input"),
  btnSend: document.getElementById("btn-send"),
  btnStop: document.getElementById("btn-stop"),

  // Consent
  consentDialog: document.getElementById("consent-dialog"),
  consentGpu: document.getElementById("consent-gpu"),
  consentCpu: document.getElementById("consent-cpu")
};


/* ============================================================================
   UTILITÁRIOS
   ============================================================================ */

/**
 * Debounce simples para evitar writes excessivos em localStorage.
 * @param {Function} fn
 * @param {number} ms
 * @returns {Function}
 */
function debounce(fn, ms = 300) {
  let t;
  return function debounced(...args) {
    clearTimeout(t);
    t = setTimeout(() => fn.apply(this, args), ms);
  };
}

/**
 * Rola o chat para o final (sem smooth — ver CSS).
 */
function scrollChatToBottom() {
  dom.chatMessages.scrollTop = dom.chatMessages.scrollHeight;
}

/**
 * Cria Element `<li>` de fonte (preview + relevância).
 * @param {object} src
 * @param {number} idx
 * @returns {HTMLLIElement}
 */
function buildSourceItem(src, idx) {
  const li = document.createElement("li");

  const preview = src.text.length > 140 ? src.text.slice(0, 140) + "…" : src.text;
  const pct = Math.round((src.scoreNormalized ?? 1) * 100);
  const loc = [src.source, src.page ? `p.${src.page}` : null]
    .filter(Boolean)
    .join(" • ");

  li.textContent = `[Trecho ${idx + 1}${loc ? ` — ${loc}` : ""} • ${pct}%]: "${preview}"`;
  return li;
}

/**
 * Constrói o bloco `<details>` de fontes consultadas.
 * @param {Array<object>} sources
 * @returns {HTMLDivElement}
 */
function buildSourcesElement(sources) {
  const sourcesDiv = document.createElement("div");
  sourcesDiv.className = "message-sources";

  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = `📚 ${sources.length} trecho(s) consultado(s)`;
  details.appendChild(summary);

  const ul = document.createElement("ul");
  sources.forEach((src, idx) => ul.appendChild(buildSourceItem(src, idx)));
  details.appendChild(ul);

  sourcesDiv.appendChild(details);
  return sourcesDiv;
}

/**
 * Adiciona botão de copiar como filho do bubble.
 *
 * IMPORTANTE: só pode ser chamado APÓS o texto final do bubble estar
 * definido — durante streaming, `bubble.textContent = partial` wipearia
 * qualquer filho (incluindo o botão). Por isso é chamado separadamente
 * em onDone/sucesso.
 *
 * @param {HTMLElement} bubble
 */
function addCopyButton(bubble) {
  // Remove botão antigo se houver (idempotente)
  const existing = bubble.querySelector(".copy-btn");
  if (existing) existing.remove();

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "copy-btn";
  btn.textContent = "📋";
  btn.title = "Copiar resposta";
  btn.setAttribute("aria-label", "Copiar resposta");

  btn.addEventListener("click", async () => {
    // Clona para extrair texto SEM o botão
    const clone = bubble.cloneNode(true);
    const btnInClone = clone.querySelector(".copy-btn");
    if (btnInClone) btnInClone.remove();
    const textToCopy = clone.textContent;

    try {
      await navigator.clipboard.writeText(textToCopy);
      btn.textContent = "✅";
      setTimeout(() => {
        btn.textContent = "📋";
      }, 1500);
    } catch {
      btn.textContent = "❌";
      setTimeout(() => {
        btn.textContent = "📋";
      }, 1500);
    }
  });

  bubble.appendChild(btn);
}

/**
 * Cria e insere uma mensagem no chat.
 * @param {"user"|"bot"} sender
 * @param {string} text
 * @param {Array<object>} [sources]  vazio = sem bloco <details>
 * @returns {{ wrapper: HTMLElement, bubble: HTMLElement, sourcesEl: HTMLElement | null }}
 */
function appendMessage(sender, text, sources = []) {
  const wrapper = document.createElement("div");
  wrapper.className = `message ${sender}`;

  const bubble = document.createElement("div");
  bubble.className = "message-bubble";
  bubble.textContent = text;
  wrapper.appendChild(bubble);

  let sourcesEl = null;
  if (sender === "bot" && Array.isArray(sources) && sources.length > 0) {
    sourcesEl = buildSourcesElement(sources);
    wrapper.appendChild(sourcesEl);
  }

  dom.chatMessages.appendChild(wrapper);
  scrollChatToBottom();

  return { wrapper, bubble, sourcesEl };
}


/* ============================================================================
   STATUS BAR
   ============================================================================ */

/**
 * Atualiza a barra de status do motor.
 * @param {"loading"|"ready"|"error"} stateName
 * @param {string} text
 * @param {number | null} [progress]  0–1 ou null para esconder a barra
 */
function setStatus(stateName, text, progress = null) {
  dom.statusIndicator.className = `dot dot-${stateName}`;
  dom.statusText.textContent = text;
  state.status = stateName;

  if (typeof progress === "number" && Number.isFinite(progress)) {
    const clamped = Math.max(0, Math.min(1, progress));
    const pct = Math.round(clamped * 100);
    dom.progressWrapper.classList.remove("hidden");
    dom.progressBar.value = pct;
    dom.progressPct.textContent = `${pct}%`;
  } else {
    dom.progressWrapper.classList.add("hidden");
  }
}


/* ============================================================================
   ESTADO DO CHAT (enable / placeholder / generating)
   ============================================================================ */

/**
 * Deriva `disabled` e `placeholder` do input/botão a partir do estado
 * global. Chamado após qualquer mudança relevante em:
 *   state.mode, state.generating, llm.isReady, vectorStore.chunks.length
 *
 * Também desabilita `btnClearChat` durante geração — sem isso, limpar
 * durante streaming removeria o bubble do DOM mas o streaming continuaria
 * e `memory.addTurn()` re-adicionaria o turno (bug de estado).
 */
function updateChatEnabled() {
  const kbReady = vectorStore.chunks.length > 0;
  const llmReady = llm.isReady;
  const skipMode = state.mode === "skip";
  const pending = state.mode === "pending";

  let canChat = false;
  let placeholder = "";

  if (state.generating) {
    canChat = false;
    placeholder = "Gerando resposta…";
  } else if (pending) {
    canChat = false;
    placeholder = "Aguardando configuração do motor de IA…";
  } else if (!kbReady) {
    canChat = false;
    placeholder = "Carregue um documento primeiro.";
  } else if (skipMode) {
    canChat = true;
    placeholder = "Digite sua pergunta (modo consulta — mostra trechos dos documentos)…";
  } else if (llmReady) {
    canChat = true;
    placeholder = "Digite sua pergunta sobre os documentos...";
  } else {
    canChat = false;
    placeholder = "Motor de IA não está pronto.";
  }

  dom.userInput.disabled = !canChat;
  dom.btnSend.disabled = !canChat;
  dom.userInput.placeholder = placeholder;

  // Desabilita "Limpar Chat" durante geração (previne corrupção de estado)
  if (dom.btnClearChat) {
    dom.btnClearChat.disabled = state.generating;
  }
}

/**
 * Alterna o estado "gerando" e ajusta visibilidade de Enviar/Parar + aria-busy.
 *
 * Também desabilita `btnLoadModel` (defesa visual complementar ao guard
 * em `bootLLM` e `llm.init`).
 *
 * @param {boolean} active
 */
function setGeneratingState(active) {
  state.generating = active;

  dom.btnSend.classList.toggle("hidden", active);
  dom.btnStop.classList.toggle("hidden", !active);
  dom.chatMessages.setAttribute("aria-busy", String(active));

  if (dom.btnLoadModel) {
    dom.btnLoadModel.disabled = active;
  }

  updateChatEnabled();
}


/* ============================================================================
   TEMA (auto / light / dark / aurora)
   ----------------------------------------------------------------------------
   4 valores possíveis:
     • auto   — segue a preferência do sistema (prefers-color-scheme).
                resolve para Papel (light) ou Obsidiana (dark) em runtime.
     • light  — Papel: clean, airy, editorial
     • dark   — Obsidiana: deep, immersive
     • aurora — Premium: gradient radial com glow
   ============================================================================ */

/**
 * Atualiza `<meta name="theme-color">` com a cor correspondente ao tema.
 * Usado pelo browser chrome (barra de endereço desktop, status bar PWA).
 *
 * Em `auto`, resolve via `prefers-color-scheme` — a cor exibida é a do
 * tema efetivo (Papel em light, Obsidiana em dark).
 *
 * @param {"auto"|"light"|"dark"|"aurora"} theme
 */
function updateThemeColor(theme) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;

  let color;
  if (theme === "auto") {
    const prefersDark =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    color = prefersDark ? THEMES.dark.color : THEMES.light.color;
  } else {
    color = THEMES[theme]?.color || THEMES.light.color;
  }

  meta.content = color;
}

/**
 * Aplica o tema, persiste em localStorage (debounced via try/catch) e
 * atualiza ícone/label/theme-color do botão.
 *
 * @param {"auto"|"light"|"dark"|"aurora"} theme
 */
function applyTheme(theme) {
  if (!Object.prototype.hasOwnProperty.call(THEMES, theme)) theme = "auto";
  document.documentElement.dataset.theme = theme;

  try {
    localStorage.setItem(STORAGE_KEYS.THEME, theme);
  } catch {
    // ignore (private mode)
  }

  updateThemeColor(theme);
  updateThemeButtonIcon(theme);
}

/**
 * Atualiza ícone, aria-label e title do botão Tema com base no tema atual
 * e no próximo destino do ciclo.
 *
 * @param {"auto"|"light"|"dark"|"aurora"} theme
 */
function updateThemeButtonIcon(theme) {
  if (!dom.btnThemeToggle) return;

  const current = THEMES[theme] || THEMES.auto;
  const currentIndex = THEME_ORDER.indexOf(theme);
  const nextTheme =
    THEME_ORDER[(currentIndex + 1) % THEME_ORDER.length] || "auto";
  const next = THEMES[nextTheme] || THEMES.auto;

  const iconSpan = dom.btnThemeToggle.querySelector('span[aria-hidden="true"]');
  if (iconSpan) {
    iconSpan.textContent = current.icon;
  }

  dom.btnThemeToggle.setAttribute(
    "aria-label",
    `Tema atual: ${current.label}. Clique para ${next.label}.`
  );
  dom.btnThemeToggle.title = `${current.label} → ${next.label}`;
}

/**
 * Avança o tema no ciclo: auto → light → dark → aurora → auto.
 */
function cycleTheme() {
  const current = document.documentElement.dataset.theme || "auto";
  const currentIndex = THEME_ORDER.indexOf(current);
  const next =
    THEME_ORDER[(currentIndex + 1) % THEME_ORDER.length] || "auto";
  applyTheme(next);
}

/**
 * Inicializa o tema a partir de localStorage.
 *
 * Adicionalmente:
 *   • Registra listener de `prefers-color-scheme` para atualizar
 *     `<meta name="theme-color">` quando o usuário muda a preferência
 *     do SO em modo `auto`. (O CSS já reage via `@media`; aqui só
 *     sincronizamos o theme-color do browser chrome.)
 */
function initTheme() {
  let saved = "auto";
  try {
    saved = localStorage.getItem(STORAGE_KEYS.THEME) || "auto";
  } catch {
    // private mode
  }
  applyTheme(saved);

  // Listener para mudança de prefers-color-scheme em modo auto.
  // Quando o usuário troca o tema do SO, o CSS reage automaticamente
  // (via @media). Aqui só atualizamos o meta theme-color, que é JS.
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => {
      if (document.documentElement.dataset.theme === "auto") {
        updateThemeColor("auto");
      }
    };
    // `addEventListener` é o padrão moderno. Fallback para Safari < 14.
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handler);
    } else if (typeof mq.addListener === "function") {
      mq.addListener(handler);
    }
  }
}


/* ============================================================================
   SYSTEM PROMPT (persistência)
   ============================================================================ */

function initSystemPrompt() {
  try {
    const saved = localStorage.getItem(STORAGE_KEYS.SYSTEM_PROMPT);
    // `!== null` distingue "nunca setado" (null) de "usuário limpou" ("").
    // Sem isso, usuário que limpa o textarea e recarrega perde a escolha
    // (textarea reverte ao default do HTML).
    if (saved !== null && dom.systemPrompt) {
      dom.systemPrompt.value = saved;
    }
  } catch {
    // ignore
  }
}

const persistSystemPrompt = debounce(() => {
  try {
    localStorage.setItem(STORAGE_KEYS.SYSTEM_PROMPT, dom.systemPrompt.value);
  } catch {
    // ignore
  }
}, 400);


/* ============================================================================
   CONFIG PANEL (toggle + backdrop)
   ============================================================================ */

function openConfig() {
  dom.configPanel.classList.remove("hidden");
  dom.btnToggleConfig.setAttribute("aria-expanded", "true");

  // Backdrop apenas em mobile (CSS decide; JS só adiciona/remove a classe)
  if (dom.configBackdrop) dom.configBackdrop.classList.remove("hidden");
}

function closeConfig() {
  dom.configPanel.classList.add("hidden");
  dom.btnToggleConfig.setAttribute("aria-expanded", "false");
  if (dom.configBackdrop) dom.configBackdrop.classList.add("hidden");
}

function toggleConfig() {
  const isOpen = !dom.configPanel.classList.contains("hidden");
  if (isOpen) closeConfig();
  else openConfig();
}


/* ============================================================================
   BASE DE CONHECIMENTO PADRÃO
   ============================================================================ */

/**
 * Carrega `data/default-rag.json` (base de exemplo padrão).
 * Suporta dois formatos:
 *   • Array de chunks:        `[{ id, text, ... }, ...]`
 *   • Envelope com sugestões: `{ chunks: [...], suggestions: [...] }`
 *
 * @returns {Promise<{ loaded: boolean, suggestions: string[] }>}
 */
async function loadDefaultKnowledgeBase() {
  try {
    const res = await fetch("./data/default-rag.json");
    if (!res.ok) throw new Error("HTTP " + res.status);

    const parsed = await res.json();

    let chunks;
    let suggestions = DEFAULT_SUGGESTIONS;

    if (Array.isArray(parsed)) {
      chunks = parsed;
    } else if (parsed && Array.isArray(parsed.chunks)) {
      chunks = parsed.chunks;
      if (Array.isArray(parsed.suggestions) && parsed.suggestions.length > 0) {
        suggestions = parsed.suggestions;
      }
    } else {
      throw new Error("Formato de default-rag.json inválido.");
    }

    const stats = vectorStore.setDocuments(chunks);
    renderChips(suggestions);
    updateExportButton();

    const dedupNote =
      stats.deduplicated > 0 ? ` (${stats.deduplicated} duplicatas removidas)` : "";
    dom.docStatus.textContent = `✅ Base padrão ativa: ${stats.accepted} blocos${dedupNote}.`;

    return { loaded: true, suggestions };
  } catch (err) {
    // Sem default-rag.json → ainda funcional, mas com aviso
    dom.docStatus.textContent =
      "ℹ️ Nenhuma base padrão encontrada. Carregue um arquivo acima.";
    renderChips(DEFAULT_SUGGESTIONS);
    return { loaded: false, suggestions: DEFAULT_SUGGESTIONS };
  }
}


/* ============================================================================
   CHIPS (sugestões de consultas)
   ============================================================================ */

/**
 * Popula o container `#faq-suggestions` com chips clicáveis.
 * @param {string[]} suggestions
 */
function renderChips(suggestions) {
  if (!dom.faqSuggestions) return;
  dom.faqSuggestions.innerHTML = "";

  if (!Array.isArray(suggestions) || suggestions.length === 0) return;

  for (const text of suggestions) {
    if (typeof text !== "string" || text.trim().length === 0) continue;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip";
    btn.dataset.query = text.trim();
    btn.textContent = text.trim();
    dom.faqSuggestions.appendChild(btn);
  }
}


/* ============================================================================
   UPLOAD DE ARQUIVOS
   ============================================================================ */

/**
 * Mensagens específicas por código de erro do DocumentParser.
 */
const DOC_ERROR_MESSAGES = {
  [ERROR_CODES.TOO_LARGE]: "Arquivo muito grande (máx. 5 MB).",
  [ERROR_CODES.EMPTY_FILE]: "Arquivo vazio ou sem texto utilizável.",
  [ERROR_CODES.INVALID_JSON]: "JSON inválido — verifique o formato.",
  [ERROR_CODES.INVALID_FORMAT]: "Formato não suportado.",
  [ERROR_CODES.PDF_LOAD_FAILED]: "Falha ao ler o PDF.",
  [ERROR_CODES.PDF_LIB_MISSING]:
    "Biblioteca PDF.js não carregou — verifique sua conexão.",
  [ERROR_CODES.PDF_EMPTY]:
    "PDF sem texto selecionável (parece ser imagem escaneada)."
};

/**
 * Processa um arquivo (upload ou drop) e indexa na base.
 * @param {File} file
 */
async function handleFileUpload(file) {
  if (!file) return;

  dom.docStatus.textContent = "⏳ Extraindo e indexando conteúdo...";

  try {
    const { chunks, meta } = await DocumentParser.parseFile(file, {
      onProgress: ({ page, total }) => {
        dom.docStatus.textContent = `⏳ Lendo PDF... página ${page}/${total}`;
      }
    });

    const stats = vectorStore.setDocuments(chunks);

    // Monta mensagem de sucesso
    const parts = [`✅ "${meta.source}"`, `${stats.accepted} blocos`];
    if (stats.deduplicated > 0) {
      parts.push(`(${stats.deduplicated} duplicatas removidas)`);
    }
    if (meta.pageCount) {
      parts.push(`• ${meta.pageCount} páginas`);
    }
    if (meta.truncated) {
      parts.push("(truncado)");
    }
    dom.docStatus.textContent = parts.join(" ");

    updateExportButton();
    updateChatEnabled();
  } catch (err) {
    const specific = DOC_ERROR_MESSAGES[err?.code];
    dom.docStatus.textContent = `❌ ${specific ?? err.message}`;
  }
}


/* ============================================================================
   EXPORTAR JSON
   ============================================================================ */

function updateExportButton() {
  dom.btnExportJson.disabled = vectorStore.chunks.length === 0;
}

function handleExportJSON() {
  if (vectorStore.chunks.length === 0) return;

  // Remove campos internos do vectorStore; preserva metadados
  const cleanData = vectorStore.chunks.map((c) => {
    const { tokens, termFreqs, length, ...rest } = c;
    return rest;
  });

  const blob = new Blob([JSON.stringify(cleanData, null, 2)], {
    type: "application/json"
  });
  const url = URL.createObjectURL(blob);

  const a = document.createElement("a");
  a.href = url;
  a.download = "default-rag.json";
  a.click();

  setTimeout(() => URL.revokeObjectURL(url), 1000);
}


/* ============================================================================
   CONSENT DIALOG
   ============================================================================ */

function showConsentDialog(webgpuSupported, webgpuReason) {
  // Marca opção GPU como indisponível se WebGPU não suportado
  if (!webgpuSupported && dom.consentGpu) {
    dom.consentGpu.disabled = true;
    dom.consentGpu.title = webgpuReason || "WebGPU indisponível neste navegador";
    dom.consentGpu.style.opacity = "0.55";
    dom.consentGpu.style.cursor = "not-allowed";
  }

  if (dom.consentDialog && typeof dom.consentDialog.showModal === "function") {
    dom.consentDialog.showModal();
  }
}

async function handleConsentChoice(choice) {
  if (choice === "skip") {
    state.mode = "skip";
    setStatus(
      "ready",
      "📖 Modo consulta ativo — trechos dos documentos, sem IA."
    );
    updateChatEnabled();
    return;
  }

  let runtime = choice === "gpu" ? RUNTIMES.WEBGPU : RUNTIMES.CPU;

  // Se GPU foi escolhido, valida WebGPU antes de tentar carregar
  if (runtime === RUNTIMES.WEBGPU) {
    const { supported, reason } = await detectWebGPU({
      timeoutMs: WEBGPU_DETECT_TIMEOUT_MS
    });

    if (!supported) {
      console.warn("WebGPU indisponível, auto-fallback para CPU:", reason);
      runtime = RUNTIMES.CPU;
      setStatus(
        "loading",
        `WebGPU indisponível (${reason}). Usando CPU…`
      );
    }
  }

  // Garante que model-select aponta para um modelo compatível com o runtime.
  // Try/catch defensivo: se houver drift HTML↔models.js (validado como
  // warning no boot mas não corrigido), getModelById pode lançar. Aqui
  // caímos no fallback de trocar para o modelo recomendado do runtime.
  let needsSwitch = true;
  try {
    const currentModel = getModelById(dom.modelSelect.value);
    needsSwitch = currentModel.runtime !== runtime;
  } catch {
    // ID inválido → força switch para o recomendado
    needsSwitch = true;
  }
  if (needsSwitch) {
    dom.modelSelect.value = getRecommendedModel(runtime);
  }

  state.mode = runtime;
  await bootLLM();
}


/* ============================================================================
   BOOT DO LLM
   ============================================================================ */

async function bootLLM() {
  // Guard: geração em andamento destrói o engine no meio (unload de VRAM
  // durante streaming). Llm.init() já tem esse guard, mas barrar aqui
  // evita o erro e dá mensagem mais específica.
  if (state.generating) {
    setStatus(
      "error",
      "❌ Aguarde a resposta atual terminar antes de trocar de modelo."
    );
    return;
  }

  const modelId = dom.modelSelect.value;

  let model;
  try {
    model = getModelById(modelId);
  } catch (err) {
    setStatus("error", `❌ Modelo inválido: ${err.message}`);
    return;
  }

  // Pre-check WebGPU (defense in depth — app.js já checa no consent)
  if (model.runtime === RUNTIMES.WEBGPU) {
    const { supported, reason } = await detectWebGPU({
      timeoutMs: WEBGPU_DETECT_TIMEOUT_MS
    });
    if (!supported) {
      setStatus("error", `❌ WebGPU indisponível: ${reason}`);
      updateChatEnabled();
      return;
    }
  }

  dom.btnLoadModel.disabled = true;
  setStatus("loading", `Carregando ${model.label}…`, 0);
  updateChatEnabled();

  try {
    await llm.init(modelId, ({ text, progress }) => {
      setStatus("loading", text, progress);
    });

    const runtimeLabel = model.runtime === RUNTIMES.WEBGPU ? "GPU" : "CPU";
    setStatus("ready", `${model.label} pronto (${runtimeLabel})`);
    state.mode = model.runtime;
  } catch (err) {
    setStatus("error", `❌ ${err.message}`);
  } finally {
    dom.btnLoadModel.disabled = false;
    updateChatEnabled();
  }
}


/* ============================================================================
   SELEÇÃO DE CHUNKS DENTRO DO BUDGET
   ============================================================================ */

/**
 * Busca chunks relevantes e reduz até caber no contexto do modelo.
 *
 * Garante que sempre sobra `MIN_HISTORY_TOKENS` para o histórico. Se nem
 * um chunk couber, retorna `[]` (o LLM responde "sem contexto encontrado").
 *
 * @param {string} query
 * @param {object} model   Metadados do modelo atual
 * @param {string} systemPrompt
 * @returns {Array<object>}
 */
function selectChunksWithinBudget(query, model, systemPrompt) {
  const allChunks = vectorStore.search(query, SEARCH_TOP_K, SEARCH_MIN_SCORE);
  if (allChunks.length === 0) return [];

  const systemTokens = estimateTokens(systemPrompt);
  const queryTokens = estimateTokens(query);
  const completionReserve = model.generation.maxTokens;

  const availableForChunks =
    model.contextWindow -
    systemTokens -
    queryTokens -
    completionReserve -
    CONTEXT_SAFETY_MARGIN -
    MIN_HISTORY_TOKENS;

  if (availableForChunks <= 0) return [];

  const selected = [];
  let used = 0;
  for (const c of allChunks) {
    const tokens = estimateTokens(c.text);
    if (used + tokens > availableForChunks) break;
    selected.push(c);
    used += tokens;
  }

  return selected;
}

/**
 * Calcula quanto resta do context window para o histórico da conversa.
 *
 * @param {object} model
 * @param {string} systemPrompt
 * @param {Array<object>} contextChunks
 * @param {string} userQuery
 * @returns {number} Budget em tokens (>= 0)
 */
function computeHistoryBudget(model, systemPrompt, contextChunks, userQuery) {
  const systemTokens = estimateTokens(systemPrompt);
  const chunksTokens = contextChunks.reduce(
    (sum, c) => sum + estimateTokens(c.text),
    0
  );
  const queryTokens = estimateTokens(userQuery);
  const completionReserve = model.generation.maxTokens;

  const budget =
    model.contextWindow -
    systemTokens -
    chunksTokens -
    queryTokens -
    completionReserve -
    CONTEXT_SAFETY_MARGIN;

  return Math.max(0, budget);
}


/* ============================================================================
   HANDLERS DE CHAT
   ============================================================================ */

/**
 * Modo consulta: mostra chunks dos documentos sem invocar LLM.
 * @param {string} query
 */
function handleKbOnlyQuery(query) {
  appendMessage("user", query);
  dom.userInput.value = "";

  const chunks = vectorStore.search(query, SEARCH_TOP_K, SEARCH_MIN_SCORE);

  if (chunks.length === 0) {
    appendMessage(
      "bot",
      "📖 Nenhum trecho relevante encontrado nos documentos para esta consulta."
    );
    return;
  }

  const lines = ["📖 Modo consulta — trechos mais relevantes encontrados:\n"];
  chunks.forEach((c, i) => {
    const loc = [c.source, c.page ? `p.${c.page}` : null]
      .filter(Boolean)
      .join(" • ");
    lines.push(`[${i + 1}]${loc ? ` ${loc}` : ""}`);
    lines.push(c.text);
    lines.push("");
  });

  const msg = appendMessage("bot", lines.join("\n").trim());
  addCopyButton(msg.bubble);
}

/**
 * Consulta completa com LLM em streaming.
 * @param {string} query
 */
async function handleLLMQuery(query) {
  appendMessage("user", query);
  dom.userInput.value = "";

  const model = llm.currentModel;
  if (!model) {
    appendMessage("bot", "⚠️ Modelo não carregado corretamente.");
    return;
  }

  const systemPrompt = dom.systemPrompt.value.trim();
  const relevantChunks = selectChunksWithinBudget(query, model, systemPrompt);
  const historyBudget = computeHistoryBudget(
    model,
    systemPrompt,
    relevantChunks,
    query
  );
  const chatHistory = memory.getHistoryForPrompt(historyBudget);

  setGeneratingState(true);

  const botMsgObj = appendMessage("bot", "▌", relevantChunks);

  try {
    const finalReply = await llm.generateStream({
      systemPrompt,
      contextChunks: relevantChunks,
      chatHistory,
      userQuery: query,
      onToken: (partial) => {
        botMsgObj.bubble.textContent = partial + " ▌";
        scrollChatToBottom();
      }
    });

    botMsgObj.bubble.textContent = finalReply || "(sem resposta)";
    addCopyButton(botMsgObj.bubble);

    if (finalReply) {
      memory.addTurn(query, finalReply);
    }
  } catch (err) {
    // Preserva parcial se substancial; senão só erro
    const partial = (botMsgObj.bubble.textContent || "")
      .replace(/▌\s*$/, "")
      .trim();

    const specificError = err.message.includes("Contexto excede")
      ? "⚠️ O contexto ficou muito longo. Tente limpar o chat ou reduzir o prompt do sistema."
      : `⚠️ ${err.message}`;

    if (partial.length > 10) {
      botMsgObj.bubble.textContent = `${partial}\n\n${specificError}`;
    } else {
      botMsgObj.bubble.textContent = specificError;
    }
  } finally {
    setGeneratingState(false);
    scrollChatToBottom();
  }
}


/* ============================================================================
   EVENT LISTENERS
   ============================================================================ */

function bindEventListeners() {
  // ── Topbar ────────────────────────────────────────────────────────────
  dom.btnThemeToggle?.addEventListener("click", cycleTheme);

  dom.btnClearChat?.addEventListener("click", () => {
    // Guard: durante geração, o botão está desabilitado — este check é
    // defesa em profundidade (ex: Enter no botão focado antes do disable)
    if (state.generating) return;

    memory.clear();
    dom.chatMessages.innerHTML = "";
    appendMessage("bot", "Histórico limpo. Pronto para analisar novos documentos.");
    scrollChatToBottom();
  });

  dom.btnToggleConfig?.addEventListener("click", toggleConfig);
  dom.btnCloseConfig?.addEventListener("click", closeConfig);
  dom.configBackdrop?.addEventListener("click", closeConfig);

  // ── Config panel ──────────────────────────────────────────────────────
  dom.btnLoadModel?.addEventListener("click", bootLLM);

  dom.systemPrompt?.addEventListener("input", persistSystemPrompt);

  // File upload via input
  dom.fileUpload?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (file) await handleFileUpload(file);
    e.target.value = "";
  });

  // Drag-and-drop
  if (dom.fileDropzone) {
    dom.fileDropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dom.fileDropzone.classList.add("dragover");
    });
    dom.fileDropzone.addEventListener("dragleave", () => {
      dom.fileDropzone.classList.remove("dragover");
    });
    dom.fileDropzone.addEventListener("drop", async (e) => {
      e.preventDefault();
      dom.fileDropzone.classList.remove("dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file) await handleFileUpload(file);
    });
  }

  dom.btnExportJson?.addEventListener("click", handleExportJSON);

  // ── Chips ─────────────────────────────────────────────────────────────
  dom.faqSuggestions?.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip || !chip.dataset.query) return;
    if (state.generating) return;

    dom.userInput.value = chip.dataset.query;
    dom.chatForm.requestSubmit();
  });

  // ── Chat form ─────────────────────────────────────────────────────────
  dom.chatForm?.addEventListener("submit", async (e) => {
    e.preventDefault();

    const query = dom.userInput.value.trim();
    if (!query) return;

    if (state.generating) return;

    // Guard: sem KB
    if (vectorStore.chunks.length === 0) {
      appendMessage(
        "bot",
        "⚠️ Nenhum documento carregado. Faça upload de um arquivo primeiro."
      );
      return;
    }

    // Dispatch: skip mode (sem LLM) vs LLM
    if (!llm.isReady) {
      if (state.mode === "skip") {
        handleKbOnlyQuery(query);
      } else {
        appendMessage(
          "bot",
          '⚠️ Motor de IA não está pronto. Abra "⚙️ Configurar" e clique em "Carregar Modelo".'
        );
      }
      return;
    }

    await handleLLMQuery(query);
  });

  // ── Stop ──────────────────────────────────────────────────────────────
  dom.btnStop?.addEventListener("click", async () => {
    if (!state.generating) return;
    await llm.abort();
  });

  // ── Consent dialog ────────────────────────────────────────────────────
  dom.consentDialog?.addEventListener("close", () => {
    if (state.mode !== "pending") return;
    const choice = dom.consentDialog.returnValue || "skip";
    // Handler assíncrono — catch para evitar unhandled rejection se
    // getModelById ou outra coisa falhar dentro de handleConsentChoice.
    handleConsentChoice(choice).catch((err) => {
      console.error("[app] consent handler falhou:", err);
      setStatus("error", `❌ ${err.message}`);
    });
  });
}


/* ============================================================================
   BOOT PRINCIPAL
   ============================================================================ */

async function boot() {
  // 1. Validar HTML ↔ models.js (drift)
  const validation = validateSelectAgainstCatalog(dom.modelSelect);
  if (!validation.ok) {
    console.warn(
      "[app] Drift HTML↔models.js detectado:",
      { missing: validation.missing, orphan: validation.orphan }
    );
  }

  // 2. Tema + system prompt
  initTheme();
  initSystemPrompt();

  // 3. Event listeners (antes de qualquer operação assíncrona pesada)
  bindEventListeners();

  // 4. Estado inicial do chat (pending → disabled, placeholder "Aguardando...")
  updateChatEnabled();

  // 5. Carregar KB padrão em paralelo à detecção de WebGPU
  const [kbResult, webgpuResult] = await Promise.all([
    loadDefaultKnowledgeBase(),
    detectWebGPU({ timeoutMs: WEBGPU_DETECT_TIMEOUT_MS })
  ]);

  // 6. Atualizar chat (caso KB tenha carregado)
  updateChatEnabled();

  // 7. Log informacional
  if (webgpuResult.supported) {
    console.log("[app] WebGPU disponível — recomenda-se modelo GPU.");
  } else {
    console.log(
      "[app] WebGPU indisponível:",
      webgpuResult.reason,
      "— fallback CPU será usado."
    );
  }

  // 8. Abrir consent dialog
  setStatus(
    "loading",
    webgpuResult.supported
      ? "Escolha o motor de IA para começar…"
      : "WebGPU indisponível — recomendado usar modelo CPU."
  );
  showConsentDialog(webgpuResult.supported, webgpuResult.reason);
}


/* ============================================================================
   ARRANQUE
   ============================================================================ */

boot().catch((err) => {
  console.error("[app] Erro fatal no boot:", err);
  setStatus("error", `❌ Erro ao inicializar: ${err.message}`);
});