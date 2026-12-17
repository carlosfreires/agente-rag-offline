/**
 * js/llmEngine.js — Motor de geração de texto local (WebGPU + CPU).
 * ============================================================================
 *
 * RESPONSABILIDADES:
 *   • Encapsular a geração de texto em dois runtimes distintos:
 *       - WebGPU: via WebLLM (@mlc-ai/web-llm)
 *       - CPU:    via Transformers.js (@huggingface/transformers) em WASM
 *   • Expor uma interface pública ÚNICA (`init`, `generateStream`, `abort`,
 *     `unload`, `getStats`) — o app.js nunca vê qual runtime está ativo.
 *   • Validar o context window antes de gerar (previne overflow silencioso).
 *   • Injetar o contexto RAG via bloco `<context>…</context>` no user turn.
 *   • Propagar tokens em streaming via `onToken(partial)` e finalizar via
 *     `onDone(fullReply)`.
 *   • Suportar abort real em ambos os runtimes.
 *
 * CONTRATO COM O RESTO DO APP:
 *   • `new LocalLLMEngine({ debug? })` — construtor sem side effects.
 *   • `init(modelId, onProgress)` → `Promise<void>`
 *       - `modelId`: ID lógico de `models.js`
 *       - `onProgress({ text, progress })`: progresso normalizado (0–1)
 *       - Se o mesmo modelo já estiver carregado, é no-op.
 *       - Lança se `modelId` inválido, se já inicializando, se houver
 *         geração em andamento, ou se init falhar após retries.
 *   • `generateStream({ systemPrompt, contextChunks, chatHistory,
 *                       userQuery, onToken, onDone })` → `Promise<string>`
 *       - `onToken(partial)` chamado a cada chunk não-vazio
 *       - `onDone(fullReply)` chamado ao final (mesmo se abortado)
 *       - Retorna `fullReply.trim()` (último recurso p/ caller usar)
 *       - Lança se não pronto, se já gerando, ou se contexto estourar
 *   • `abort()` → `Promise<void>` — aborta geração em curso (idempotente)
 *   • `unload()` → `Promise<void>` — libera VRAM/engine (idempotente)
 *   • `getStats()` → objeto de diagnóstico (não expõe engine raw)
 *
 * ESTADO PÚBLICO (readonly):
 *   • `isReady`, `isGenerating`, `currentModelId`, `currentModel`, `runtime`
 *
 * DECISÕES DE DESIGN:
 *
 *   1) IMPORTS DINÂMICOS POR RUNTIME.
 *      `await import("@mlc-ai/web-llm")` só dentro de `_initWebGPU`.
 *      `await import("@huggingface/transformers")` só dentro de `_initCPU`.
 *      Economia: ~1–2 MB de download em qualquer dos caminhos (usuário só
 *      baixa a lib do runtime escolhido). O importmap já fixou as versões
 *      exatas dos pacotes (supply-chain hardening).
 *
 *   2) CONTEXTO NO BLOCO `<context>` (não no system prompt).
 *      Em modelos 1.5B, injetar dados no system prompt confunde instrução
 *      com fatos. Padrão consolidado (LangChain, LlamaIndex):
 *        system: persona
 *        user:   <context>chunks</context>\n\nPergunta: query
 *      Histórico anterior NÃO recebe `<context>` — só a pergunta atual.
 *      Razão: chunks antigos são obsoletos para novas perguntas; inflar o
 *      prompt com eles estoura contexto e confunde o modelo.
 *
 *   3) VALIDAÇÃO DE CONTEXT WINDOW (P0 da análise).
 *      Antes de chamar o engine:
 *        sum(estimateTokens(m.content)) + model.generation.maxTokens
 *        <= model.contextWindow
 *      Se estourar, lança erro com diagnóstico (prompt vs reserva vs
 *      contexto total). Previne "crash silencioso" ou truncação invisível
 *      que só o usuário percebe depois de respostas cortadas.
 *
 *   4) PARÂMETROS DE GERAÇÃO VÊM DO CATÁLOGO.
 *      `models.js` define `generation: { temperature, topP, maxTokens }`.
 *      `llmEngine` traduz para nomes do engine:
 *        - WebLLM:         temperature, top_p, max_tokens
 *        - Transformers:   temperature, top_p, max_new_tokens, do_sample
 *      Não há hardcode de sampling em lugar nenhum.
 *
 *   5) RETRY NO INIT (2 tentativas, 1.5s de backoff).
 *      Falhas transitórias de WebGPU (VRAM temporariamente ocupada,
 *      network hiccup) são comuns. Retry é barato: WebLLM/TJS usam Cache
 *      API, então a 2ª tentativa só re-baixa chunks faltantes.
 *      Erros permanentes (VRAM insuficiente real, modelo inválido) ainda
 *      propagam após a 2ª falha.
 *
 *   6) ABORT REAL EM AMBOS OS RUNTIMES.
 *      - WebGPU: `engine.interruptGenerate()` + flag `_aborted` para
 *        parar de consumir tokens do stream.
 *      - CPU: `InterruptableStoppingCriteria.interrupt()` — a pipeline
 *        detecta e termina a geração no próximo step. Fallback se a
 *        classe não existir: apenas flag `_aborted` (tokens depois do
 *        abort são ignorados, mas a pipeline roda até o fim).
 *
 *   7) `unload()` DEFENSIVO.
 *      `if (typeof engine.unload === "function")` — WebLLM v0.2.79 tem
 *      `unload()`, mas blindamos contra versões futuras e contra o TJS
 *      (que não tem unload nativo; apenas nulamos a referência e
 *      confiamos no GC da Cache API).
 *
 *   8) `onDone` É CHAMADO SEMPRE (mesmo em abort ou erro).
 *      Contrato para o app.js: o callback `onDone` (se presente) recebe
 *      o `fullReply` final (parcial se abortado, vazio se erro antes do
 *      1º token). Permite ao app.js limpar `▌` cursor e mostrar o estado
 *      correto sem depender de `catch`.
 *
 *   9) LOGGER OPCIONAL (?debug=1).
 *      `new URLSearchParams(location.search).has("debug")` ativa `_log()`.
 *      Zero overhead em produção (método early-return).
 *
 *  10) VALIDAÇÕES DEFENSIVAS DE ENTRADA.
 *       `generateStream` valida: `isReady`, `!isGenerating`, `userQuery`
 *       não-vazio, `contextChunks` array. Falhas explícitas > crashes.
 *
 *  11) `init()` GUARDA CONTRA `isGenerating`.
 *       Trocar de modelo durante uma geração destruiria o engine no meio
 *       do streaming (unload() libera VRAM enquanto o stream está ativo).
 *       Guard explícito com mensagem clara — falha rápida > corrupção.
 *       O app.js (revisão futura) também deve desabilitar o botão de
 *       carregar modelo durante geração; este guard é defesa em
 *       profundidade.
 *
 *  12) `_buildMessages` VALIDA CHUNKS E COAGE `systemPrompt`.
 *       - `contextChunks` pode vir de fontes variadas (vectorStore.search,
 *         mocks, testes). Filtrar chunks sem `text` string válido evita
 *         que `[Trecho 1]: undefined` envenene o prompt.
 *       - `systemPrompt` não-string (violação de contrato) é coagido
 *         para `""` — evita TypeError em `.trim()`.
 *
 *  13) `HISTORY_ROLES` EXCLUI `system`.
 *       O contrato de `chatHistory` é user/assistant apenas. `system`
 *       vem por `systemPrompt` (posição 0). Se um caller passar system
 *       no histórico (misuse), ele é filtrado — previne chat templates
 *       quebrados por 2 mensagens `system`.
 *
 *  14) `do_sample` DERIVADO DE `temperature`.
 *       `do_sample: params.temperature > 0`. Modelos atuais (temp 0.3)
 *       continuam com sampling. Se um modelo futuro usar temp 0 (greedy),
 *       `do_sample: false` evita UB em libs de sampling.
 *
 *  15) FORMATAÇÃO MANUAL DO PROMPT NO CPU (fix do bug do TextStreamer).
 *       Em TJS 3.0.2, passar `messages` (array) direto ao pipeline
 *       `text-generation` combinado com `TextStreamer` faz o `skip_prompt`
 *       falhar — o streamer emite o prompt inteiro de volta ("Pergunta:
 *       ..."), e o usuário vê o prompt como se fosse a resposta do modelo.
 *
 *       Fix:
 *         a) Formatar `messages` → string com
 *            `tokenizer.apply_chat_template(messages, {
 *               tokenize: false, add_generation_prompt: true })`.
 *            Fallback: concatenação manual `role: content` + `assistant:`
 *            (para tokenizers sem chat_template).
 *         b) Passar a STRING (não array) para `this.engine(...)`.
 *         c) `return_full_text: false` nas options — o pipeline retorna
 *            apenas a parte gerada (sem o prompt).
 *         d) `TextStreamer` com `skip_prompt: true` agora funciona porque
 *            vê uma string de prompt consistente.
 *         e) Sanitização defensiva final: se `fullReply.startsWith(promptText)`,
 *            remove o eco. Cobre o caso extremo de tokenizer sem chat_template
 *            ou bug de skip_prompt em versões futuras.
 *
 *       O WebGPU (_generateWebGPU) NÃO muda: `engine.chat.completions.create`
 *       é a API OpenAI-compatible do WebLLM e já aplica o chat template
 *       internamente de forma correta.
 *
 * REFERÊNCIAS:
 *   • WebLLM:         https://github.com/mlc-ai/web-llm
 *   • Transformers.js: https://huggingface.co/docs/transformers.js
 *   • InterruptableStoppingCriteria (TJS):
 *       https://huggingface.co/docs/transformers.js/api/utils/stopping_criteria
 *   • TextStreamer (TJS):
 *       https://huggingface.co/docs/transformers.js/api/generation/streamers
 * ============================================================================
 */

import { getModelById, RUNTIMES } from "./models.js";
import { estimateTokens } from "./memory.js";


/* ============================================================================
   CONSTANTES
   ============================================================================ */

/** Máximo de tentativas de init em caso de falha transitória. */
const INIT_MAX_ATTEMPTS = 2;

/** Backoff entre tentativas de init (ms). */
const INIT_RETRY_BACKOFF_MS = 1500;

/**
 * Papéis válidos para o HISTÓRICO do chat.
 * Exclui `system` — o system prompt vem por `systemPrompt` (posição 0).
 * Mensagens `system` em `chatHistory` violam o contrato e quebrariam
 * chat templates que esperam apenas um system (Llama, Gemma).
 */
const HISTORY_ROLES = new Set(["user", "assistant"]);


/* ============================================================================
   CLASSE PRINCIPAL
   ============================================================================ */

export class LocalLLMEngine {
  /**
   * @param {object} [options]
   * @param {boolean} [options.debug] — força modo debug (default: `?debug=1`)
   */
  constructor({ debug = null } = {}) {
    /** @type {any} Engine raw (WebLLM instance OR TJS pipeline) */
    this.engine = null;

    /** @type {string | null} ID lógico do modelo (chave de `models.js`) */
    this.currentModelId = null;

    /** @type {import("./models.js").MODELS[string] | null} Metadados do modelo */
    this.currentModel = null;

    /** @type {"webgpu" | "cpu" | null} Runtime ativo */
    this.runtime = null;

    /** @type {boolean} Engine pronto para gerar? */
    this.isReady = false;

    /** @type {boolean} Geração em andamento? */
    this.isGenerating = false;

    /** @type {boolean} Init em andamento? (previne concorrência) */
    this._initializing = false;

    /** @type {boolean} Flag de abort para a geração atual. */
    this._aborted = false;

    /** @type {any} StoppingCriteria do TJS (instância por geração). */
    this._stoppingCriteria = null;

    /** @type {Function | null} Classe InterruptableStoppingCriteria do TJS
     *  (capturada no `_initCPU`; null se runtime não a expõe). */
    this._stoppingCriteriaClass = null;

    /** @type {boolean} Modo debug. */
    this._debug = debug ?? (
      typeof location !== "undefined" &&
      new URLSearchParams(location.search).has("debug")
    );

    /** @type {number} Tokens estimados da última geração (stats). */
    this._lastGenerationTokens = 0;

    /** @type {number} Duração da última geração em ms (stats). */
    this._lastGenerationMs = 0;
  }


  /* ==========================================================================
     LOGGER
     ========================================================================== */

  /** @private */
  _log(...args) {
    if (!this._debug) return;
    // eslint-disable-next-line no-console
    console.log("[llmEngine]", ...args);
  }


  /* ==========================================================================
     INIT / UNLOAD
     ========================================================================== */

  /**
   * Inicializa o motor para um modelo específico.
   *
   * Comportamento:
   *   • Mesmo modelo já carregado → no-op (retorna imediato).
   *   • Modelo diferente → unload + init do novo.
   *   • Concorrência: se já houver init em curso, lança erro.
   *   • Geração em curso: lança erro (não destrói o engine no meio do
   *     streaming — defesa em profundidade; app.js também deve
   *     desabilitar o botão).
   *   • Falha: limpa estado e propaga (app.js decide o que fazer).
   *
   * @param {string} modelId — ID lógico (chave de `models.js`)
   * @param {(progress: { text: string, progress: number | null }) => void} [onProgress]
   * @returns {Promise<void>}
   */
  async init(modelId, onProgress) {
    if (typeof modelId !== "string" || modelId.length === 0) {
      throw new Error("llmEngine.init: modelId é obrigatório.");
    }

    // Já pronto com o mesmo modelo → no-op
    if (this.isReady && this.currentModelId === modelId) {
      this._log("init: modelo já carregado, no-op", modelId);
      return;
    }

    // Concorrência: previne segunda chamada durante init
    if (this._initializing) {
      throw new Error("Inicialização em andamento. Aguarde concluir.");
    }

    // Geração em curso: trocar de modelo destruiria o engine no meio do
    // streaming (unload() libera VRAM enquanto o stream está ativo).
    if (this.isGenerating) {
      throw new Error(
        "Geração em andamento — aguarde ou clique Parar antes de trocar de modelo."
      );
    }

    this._initializing = true;

    try {
      // Valida antes de mutar estado
      const model = getModelById(modelId);

      // Unload do anterior (se houver)
      if (this.engine) {
        await this.unload();
      }

      // Marca estado
      this.currentModelId = modelId;
      this.currentModel = model;
      this.runtime = model.runtime;

      this._log("init iniciando:", { modelId, runtime: model.runtime });

      // Dispatch por runtime
      if (model.runtime === RUNTIMES.WEBGPU) {
        await this._initWebGPUWithRetry(model, onProgress);
      } else if (model.runtime === RUNTIMES.CPU) {
        await this._initCPUWithRetry(model, onProgress);
      } else {
        throw new Error(`Runtime desconhecido: "${model.runtime}".`);
      }

      this.isReady = true;
      this._log("init concluído:", modelId);
    } catch (err) {
      // Reset completo em falha (inclui _stoppingCriteriaClass)
      this.engine = null;
      this.isReady = false;
      this.currentModelId = null;
      this.currentModel = null;
      this.runtime = null;
      this._stoppingCriteria = null;
      this._stoppingCriteriaClass = null;
      throw err;
    } finally {
      this._initializing = false;
    }
  }


  /**
   * Libera o engine atual (VRAM / referências). Idempotente.
   *
   * @returns {Promise<void>}
   */
  async unload() {
    if (!this.engine) {
      // Ainda assim, limpa flags para consistência
      this.isReady = false;
      this.currentModelId = null;
      this.currentModel = null;
      this.runtime = null;
      this._stoppingCriteria = null;
      this._stoppingCriteriaClass = null;
      return;
    }

    this._log("unload: liberando engine", { runtime: this.runtime });

    try {
      if (
        this.runtime === RUNTIMES.WEBGPU &&
        typeof this.engine.unload === "function"
      ) {
        await this.engine.unload();
      }
      // Para CPU (Transformers.js), não há unload nativo.
      // Apenas nulamos a referência e confiamos no GC + Cache API.
    } catch (err) {
      console.warn("[llmEngine] unload falhou (não-fatal):", err);
    } finally {
      this.engine = null;
      this.isReady = false;
      this.currentModelId = null;
      this.currentModel = null;
      this.runtime = null;
      this._stoppingCriteria = null;
      this._stoppingCriteriaClass = null;
    }
  }


  /* ==========================================================================
     ABORT
     ========================================================================== */

  /**
   * Aborta a geração em curso. Idempotente.
   * Efeito varia por runtime:
   *   • WebGPU: interruptGenerate() sinaliza o engine; loop quebra no
   *     próximo token.
   *   • CPU: InterruptableStoppingCriteria.interrupt() sinaliza a pipeline.
   *
   * Durante `init`, `isGenerating` é false → abort é no-op (não há
   * forma de cancelar init em curso no WebLLM/TJS).
   *
   * @returns {Promise<void>}
   */
  async abort() {
    if (!this.isGenerating) return;

    this._aborted = true;
    this._log("abort solicitado");

    try {
      if (this.runtime === RUNTIMES.WEBGPU) {
        if (typeof this.engine?.interruptGenerate === "function") {
          this.engine.interruptGenerate();
        }
      } else if (this.runtime === RUNTIMES.CPU) {
        if (typeof this._stoppingCriteria?.interrupt === "function") {
          this._stoppingCriteria.interrupt();
        }
      }
    } catch (err) {
      console.warn("[llmEngine] abort falhou (não-fatal):", err);
    }
  }


  /* ==========================================================================
     GERAÇÃO EM STREAMING
     ========================================================================== */

  /**
   * Gera resposta em streaming para uma pergunta aumentada com contexto.
   *
   * @param {object} params
   * @param {string} params.systemPrompt
   * @param {Array<{ id?: any, text: string, [k: string]: any }>} params.contextChunks
   * @param {Array<{ role: "user"|"assistant", content: string }>} params.chatHistory
   * @param {string} params.userQuery
   * @param {(partial: string) => void} [params.onToken]
   * @param {(fullReply: string) => void} [params.onDone]
   * @returns {Promise<string>} fullReply.trim()
   */
  async generateStream({
    systemPrompt,
    contextChunks,
    chatHistory,
    userQuery,
    onToken,
    onDone
  }) {
    // ── Guards ──────────────────────────────────────────────────────────
    if (!this.isReady || !this.engine) {
      throw new Error("Modelo não está carregado. Chame init() primeiro.");
    }
    if (this.isGenerating) {
      throw new Error("Já existe uma geração em andamento.");
    }
    if (typeof userQuery !== "string" || userQuery.trim().length === 0) {
      throw new Error("userQuery não pode ser vazio.");
    }
    if (!Array.isArray(contextChunks)) {
      throw new Error("contextChunks deve ser um array.");
    }

    // ── Monta mensagens ─────────────────────────────────────────────────
    // Coerção defensiva de systemPrompt: contrato é string, mas se um
    // caller passar não-string (misuse), `_buildMessages` faria
    // `.trim()` em número/objeto → TypeError. Coagir aqui é mais seguro.
    const messages = this._buildMessages({
      systemPrompt: typeof systemPrompt === "string" ? systemPrompt : "",
      contextChunks,
      chatHistory: Array.isArray(chatHistory) ? chatHistory : [],
      userQuery: userQuery.trim()
    });

    // ── Valida context window ───────────────────────────────────────────
    this._validateContextWindow(messages);

    // ── Inicia geração ──────────────────────────────────────────────────
    const params = this.currentModel.generation;
    this.isGenerating = true;
    this._aborted = false;

    const startTime = performance.now();
    let fullReply = "";

    try {
      if (this.runtime === RUNTIMES.WEBGPU) {
        fullReply = await this._generateWebGPU(messages, params, onToken);
      } else {
        fullReply = await this._generateCPU(messages, params, onToken);
      }

      const elapsedMs = performance.now() - startTime;
      this._lastGenerationTokens = estimateTokens(fullReply);
      this._lastGenerationMs = elapsedMs;

      this._log("geração concluída:", {
        tokens: this._lastGenerationTokens,
        ms: Math.round(elapsedMs)
      });

      if (typeof onDone === "function") {
        try { onDone(fullReply); } catch (cbErr) { console.warn("onDone callback erro:", cbErr); }
      }

      return fullReply;
    } catch (err) {
      this._log("geração falhou:", err);
      // onDone ainda é chamado com o parcial — caller limpa cursor/UI
      if (typeof onDone === "function") {
        try { onDone(fullReply); } catch { /* ignore */ }
      }
      throw err;
    } finally {
      this.isGenerating = false;
      this._aborted = false;
      this._stoppingCriteria = null;
    }
  }


  /* ==========================================================================
     DIAGNÓSTICO
     ========================================================================== */

  /**
   * Estatísticas de estado do engine.
   *
   * @returns {{
   *   isReady: boolean,
   *   isGenerating: boolean,
   *   isInitializing: boolean,
   *   currentModelId: string | null,
   *   runtime: "webgpu" | "cpu" | null,
   *   contextWindow: number | null,
   *   lastGeneration: { tokens: number, ms: number }
   * }}
   */
  getStats() {
    return {
      isReady: this.isReady,
      isGenerating: this.isGenerating,
      isInitializing: this._initializing,
      currentModelId: this.currentModelId,
      runtime: this.runtime,
      contextWindow: this.currentModel?.contextWindow ?? null,
      lastGeneration: {
        tokens: this._lastGenerationTokens,
        ms: Math.round(this._lastGenerationMs)
      }
    };
  }


  /* ==========================================================================
     INIT POR RUNTIME (privado)
     ========================================================================== */

  /**
   * Init WebGPU com retry.
   * @private
   */
  async _initWebGPUWithRetry(model, onProgress, maxAttempts = INIT_MAX_ATTEMPTS) {
    let lastErr;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await this._initWebGPU(model, onProgress);
        return;
      } catch (err) {
        lastErr = err;
        this._log(`init WebGPU tentativa ${attempt + 1} falhou:`, err.message);

        if (attempt < maxAttempts - 1) {
          await this._sleep(INIT_RETRY_BACKOFF_MS);
        }
      }
    }

    throw lastErr;
  }


  /**
   * Init CPU (Transformers.js WASM) com retry.
   * @private
   */
  async _initCPUWithRetry(model, onProgress, maxAttempts = INIT_MAX_ATTEMPTS) {
    let lastErr;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await this._initCPU(model, onProgress);
        return;
      } catch (err) {
        lastErr = err;
        this._log(`init CPU tentativa ${attempt + 1} falhou:`, err.message);

        if (attempt < maxAttempts - 1) {
          await this._sleep(INIT_RETRY_BACKOFF_MS);
        }
      }
    }

    throw lastErr;
  }


  /**
   * Inicializa engine WebLLM (uma tentativa).
   * @private
   */
  async _initWebGPU(model, onProgress) {
    // Pre-check: WebGPU disponível? (app.js já checou, defense in depth)
    if (
      typeof navigator === "undefined" ||
      !("gpu" in navigator) ||
      !navigator.gpu
    ) {
      throw new Error(
        "WebGPU não está disponível neste navegador. Use um modelo CPU."
      );
    }

    // Import dinâmico (economiza download se CPU for escolhido)
    const { CreateMLCEngine } = await import("@mlc-ai/web-llm");

    this.engine = await CreateMLCEngine(model.engineId, {
      initProgressCallback: (report) => {
        if (typeof onProgress !== "function") return;

        // WebLLM shape: { text: string, progress: 0–1 }
        const text = typeof report?.text === "string"
          ? report.text
          : "Carregando modelo...";
        const progress = typeof report?.progress === "number"
          ? Math.max(0, Math.min(1, report.progress))
          : null;

        try { onProgress({ text, progress }); } catch { /* ignore */ }
      }
    });
  }


  /**
   * Inicializa engine Transformers.js (WASM CPU) (uma tentativa).
   * @private
   */
  async _initCPU(model, onProgress) {
    const TJS = await import("@huggingface/transformers");

    // Guarda a classe para uso em abort() na geração.
    // `_stoppingCriteriaClass` é limpo em unload/init-catch para evitar
    // referência residual se o runtime mudar.
    if (typeof TJS.InterruptableStoppingCriteria === "function") {
      this._stoppingCriteriaClass = TJS.InterruptableStoppingCriteria;
    } else {
      this._stoppingCriteriaClass = null;
    }

    this.engine = await TJS.pipeline("text-generation", model.engineId, {
      dtype: "q4",
      device: "wasm",
      progress_callback: (report) => {
        if (typeof onProgress !== "function") return;

        // Transformers.js shape: { status, file?, progress? (0–100), ... }
        const statusTextMap = {
          initiate: "Iniciando download...",
          download: "Baixando modelo...",
          progress: report?.file
            ? `Baixando ${report.file}`
            : "Baixando modelo...",
          done: "Componente carregado",
          ready: "Modelo pronto"
        };

        const text = statusTextMap[report?.status] || "Carregando...";
        const progress =
          typeof report?.progress === "number"
            ? Math.max(0, Math.min(1, report.progress / 100))
            : null;

        try { onProgress({ text, progress }); } catch { /* ignore */ }
      }
    });
  }


  /* ==========================================================================
     GERAÇÃO POR RUNTIME (privado)
     ========================================================================== */

  /**
   * Geração via WebLLM (WebGPU). Streaming nativo.
   * @private
   */
  async _generateWebGPU(messages, params, onToken) {
    let stream;
    try {
      stream = await this.engine.chat.completions.create({
        messages,
        temperature: params.temperature,
        top_p: params.topP,
        max_tokens: params.maxTokens,
        stream: true
      });
    } catch (err) {
      throw new Error(`Falha ao iniciar geração WebGPU: ${err?.message ?? err}`);
    }

    let fullReply = "";

    try {
      for await (const chunk of stream) {
        if (this._aborted) break;

        const delta = chunk?.choices?.[0]?.delta?.content ?? "";
        if (delta) {
          fullReply += delta;
          if (typeof onToken === "function") {
            try { onToken(fullReply); } catch { /* ignore */ }
          }
        }
      }
    } catch (err) {
      // Abort: interrupção intencional pode lançar — tratamos como normal
      if (this._aborted) {
        this._log("geração WebGPU abortada pelo usuário");
      } else {
        throw err;
      }
    }

    return fullReply.trim();
  }


  /**
   * Geração via Transformers.js (WASM CPU). Streaming via TextStreamer.
   *
   * FIX CRÍTICO (bug do TextStreamer + array de messages):
   *   Em TJS 3.0.2, passar `messages` (array) direto ao pipeline
   *   `text-generation` combinado com `TextStreamer` faz o `skip_prompt`
   *   falhar — o streamer emite o prompt inteiro de volta ("Pergunta:
   *   ..."), e o usuário vê o prompt como se fosse a resposta.
   *
   *   Solução:
   *     a) Formatar `messages` → string via `tokenizer.apply_chat_template`
   *        (com `tokenize: false, add_generation_prompt: true`).
   *     b) Passar STRING (não array) para o pipeline.
   *     c) `return_full_text: false` nas options.
   *     d) `skip_prompt: true` no TextStreamer (funciona com string).
   *     e) Sanitização defensiva final: remove eco de prompt se presente
   *        (cobre tokenizers sem chat_template ou bugs futuros).
   *
   * @private
   */
  async _generateCPU(messages, params, onToken) {
    const { TextStreamer } = await import("@huggingface/transformers");

    if (!this.engine || !this.engine.tokenizer) {
      throw new Error("Pipeline CPU não tem tokenizer acessível.");
    }

    // Stopping criteria (se disponível) para abort real
    if (this._stoppingCriteriaClass) {
      this._stoppingCriteria = new this._stoppingCriteriaClass();
    } else {
      this._stoppingCriteria = null;
    }

    // ── Formata prompt com chat template do modelo ───────────────────────
    // `apply_chat_template(..., { tokenize: false })` retorna string.
    // `add_generation_prompt: true` adiciona o turno do assistente no
    // final — instrui o modelo a continuar a partir dele (em vez de
    // repetir o prompt).
    let promptText;
    const tokenizer = this.engine.tokenizer;
    if (typeof tokenizer.apply_chat_template === "function") {
      try {
        promptText = tokenizer.apply_chat_template(messages, {
          tokenize: false,
          add_generation_prompt: true
        });
      } catch (err) {
        // Tokenizer sem chat_template ou erro na aplicação — fallback
        this._log("apply_chat_template falhou, usando fallback:", err.message);
        promptText = null;
      }
    }

    if (typeof promptText !== "string" || promptText.length === 0) {
      // Fallback: concatenação manual (menos ideal, mas garante progresso)
      promptText =
        messages
          .map((m) => `${m.role}: ${m.content}`)
          .join("\n") + "\nassistant:";
    }

    let fullReply = "";

    const streamer = new TextStreamer(this.engine.tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: (text) => {
        if (this._aborted) return;
        if (typeof text !== "string" || text.length === 0) return;

        fullReply += text;
        if (typeof onToken === "function") {
          try { onToken(fullReply); } catch { /* ignore */ }
        }
      }
    });

    const generationOptions = {
      max_new_tokens: params.maxTokens,
      temperature: params.temperature,
      top_p: params.topP,
      do_sample: params.temperature > 0,
      return_full_text: false,
      streamer
    };

    if (this._stoppingCriteria) {
      generationOptions.stopping_criteria = this._stoppingCriteria;
    }

    try {
      // Passa STRING (não array) — corrige o bug do TextStreamer/skip_prompt
      await this.engine(promptText, generationOptions);
    } catch (err) {
      if (this._aborted) {
        this._log("geração CPU abortada pelo usuário");
      } else {
        throw err;
      }
    }

    // Sanitização defensiva: se o modelo/streamer emitir o prompt no
    // início da resposta (tokenizer sem chat_template, bug futuro de
    // skip_prompt), remove o eco.
    if (fullReply && promptText && fullReply.startsWith(promptText)) {
      fullReply = fullReply.slice(promptText.length);
    }

    return fullReply.trim();
  }


  /* ==========================================================================
     MONTAGEM DE MENSAGENS
     ========================================================================== */

  /**
   * Monta array de mensagens para o chat template:
   *   [system, ...history, user-with-context]
   *
   * Contexto RAG vai em `<context>…</context>` no user turn ATUAL apenas.
   * Turnos históricos ficam sem contexto (chunks antigos são obsoletos).
   *
   * Filtros defensivos:
   *   • `chatHistory`: só user/assistant (HISTORY_ROLES exclui system —
   *     system vem por `systemPrompt`). Misuses são filtrados.
   *   • `contextChunks`: só chunks com `text` string não-vazio (evita
   *     `[Trecho 1]: undefined` no prompt). `.trim()` em cada chunk.
   *
   * @private
   */
  _buildMessages({ systemPrompt, contextChunks, chatHistory, userQuery }) {
    const messages = [];

    // 1) System prompt (persona do usuário)
    if (typeof systemPrompt === "string" && systemPrompt.trim()) {
      messages.push({
        role: "system",
        content: systemPrompt.trim()
      });
    }

    // 2) Histórico (só user/assistant; sem contexto)
    for (const m of chatHistory) {
      if (
        m &&
        HISTORY_ROLES.has(m.role) &&
        typeof m.content === "string" &&
        m.content.length > 0
      ) {
        messages.push({ role: m.role, content: m.content });
      }
    }

    // 3) Query atual com bloco <context>
    const validChunks = contextChunks.filter(
      (c) => c && typeof c.text === "string" && c.text.trim().length > 0
    );

    let contextBlock;
    if (validChunks.length > 0) {
      const trechos = validChunks
        .map((c, i) => `[Trecho ${i + 1}]: ${c.text.trim()}`)
        .join("\n\n");
      contextBlock = `<context>\n${trechos}\n</context>`;
    } else {
      contextBlock =
        "<context>(nenhum trecho relevante encontrado na base)</context>";
    }

    messages.push({
      role: "user",
      content: `${contextBlock}\n\nPergunta: ${userQuery}`
    });

    return messages;
  }


  /* ==========================================================================
     VALIDAÇÃO DE CONTEXT WINDOW
     ========================================================================== */

  /**
   * Valida que `prompt + reserva de completion` cabe no context window.
   * Lança erro explícito se não — previne crash/truncação silenciosa.
   *
   * Lança também se `currentModel` for null (estado inconsistente). O
   * invariante diz que `isReady` garante `currentModel !== null`, mas
   * falha ruidosa > validação silenciosamente pulada.
   *
   * @private
   */
  _validateContextWindow(messages) {
    const model = this.currentModel;
    if (!model) {
      throw new Error(
        "llmEngine: currentModel não está definido (estado inconsistente). " +
        "Chame init() antes de generateStream()."
      );
    }

    const promptTokens = messages.reduce(
      (sum, m) => sum + estimateTokens(m.content),
      0
    );
    const reserve = model.generation.maxTokens;
    const total = promptTokens + reserve;

    if (total > model.contextWindow) {
      throw new Error(
        `Contexto excede o limite do modelo ` +
        `(${total} > ${model.contextWindow} tokens). ` +
        `Prompt: ${promptTokens}; reserva de resposta: ${reserve}. ` +
        `Reduza o systemPrompt, o número de chunks ou limpe o histórico.`
      );
    }
  }


  /* ==========================================================================
     UTILITÁRIOS
     ========================================================================== */

  /**
   * @private
   */
  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}