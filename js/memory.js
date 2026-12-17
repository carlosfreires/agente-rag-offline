/**
 * js/memory.js — Memória de sessão do chat com truncamento por tokens.
 * ============================================================================
 *
 * RESPONSABILIDADES:
 *   • Manter o histórico de turnos (user + assistant) da conversa atual.
 *   • Fornecer duas "views" distintas:
 *       1) `getHistory()`             → tudo, para renderização na UI.
 *       2) `getHistoryForPrompt(budget)` → subconjunto que cabe no budget
 *          de tokens do modelo, priorizando os turnos MAIS RECENTES.
 *   • Persistir em `localStorage` com schema versionado (opcional).
 *
 * CONTRATO COM O RESTO DO APP:
 *   • `addTurn(userMsg, assistantMsg)` — chamado pelo app.js APÓS uma
 *     geração bem-sucedida. Turnos incompletos (uma das partes vazia)
 *     são ignorados — nunca gravamos meia conversa.
 *   • `getHistoryForPrompt(maxTokens)` — chamado pelo app.js antes de
 *     enviar ao LLM. Retorna array plano `[{role, content}, ...]` em
 *     ORDEM CRONOLÓGICA (mais antigo → mais recente), pronto para
 *     concatenar com systemPrompt + userQuery.
 *   • `getHistory()` — usado para reidratar a UI após reload.
 *   • `clear()` — botão "Limpar Chat". Limpa RAM + storage.
 *   • `getStats()` — painel de diagnóstico / debugging.
 *
 * DECISÕES DE DESIGN:
 *
 *   1) TRUNCAMENTO POR TOKENS (não por turnos).
 *      O limitador real do prompt é `contextWindow - systemPrompt - chunks
 *      - userQuery - maxCompletion`. `maxTurns` é apenas trava de segurança
 *      em RAM/storage. Um turno de resposta longa não deve "queimar" 4
 *      turnos de contexto. O `app.js`/`llmEngine` calculam o budget e
 *      passam para `getHistoryForPrompt()`.
 *
 *   2) TRUNCAMENTO EM PARES.
 *      Nunca retornamos um assistant sem o user que o originou (nem
 *      vice-versa). Iteramos do FIM para o INÍCIO, adicionando pares até
 *      o budget acabar. Isso preserva a alternância de papéis exigida
 *      pela maioria dos chat templates.
 *
 *   3) ESTIMATIVA DE TOKENS CALIBRADA PARA PT-BR.
 *      SentencePiece (Qwen/Llama/Gemma) em português consome ~3.5 chars
 *      por token. Usamos `Math.ceil(length / 3.5)` — arredonda para cima
 *      (mais conservador). A função é EXPORTADA para o `llmEngine` usar
 *      a mesma calibração. Se um dia trocarmos de tokenizer, muda-se em
 *      um único lugar.
 *
 *   4) PERSISTÊNCIA SÍNCRONA SEM DEBOUNCE.
 *      `addTurn` é chamado uma vez por turno completo — não há thrash.
 *      `localStorage.setItem` é síncrono e bloqueia a main thread, mas
 *      para 40 mensagens (~20KB) é imperceptível (<1ms). A alternativa
 *      (debounce) introduziria race conditions no reload.
 *
 *   5) VERSIONAMENTO DE SCHEMA.
 *      `STORAGE_VERSION = 1`. Se evoluirmos (ex: adicionar `sources` por
 *      mensagem), incrementa-se a versão e dados antigos são descartados
 *      silenciosamente. Mais seguro que tentar migrar estado desconhecido.
 *
 *   6) FALHAS SILENCIOSAS NO STORAGE.
 *      localStorage pode lançar em: Safari private browsing, quota
 *      excedida, políticas corporativas. Todas as operações de storage
 *      são try/catch. Falha = warning no console, memória em RAM segue
 *      funcionando normalmente.
 *
 *   7) CLONES NA SAÍDA.
 *      `getHistory()` e `getHistoryForPrompt()` retornam cópias. Caller
 *      não pode mutar `this.history` por acidente via referência.
 *
 *   8) VALIDAÇÃO DE ALTERNÂNCIA NO LOAD.
 *      `_loadFromStorage` valida que cada par é `[user, assistant]` em
 *      ordem. Quebra no primeiro par malformado (defense in depth contra
 *      localStorage editado manualmente ou corrupção). Persiste o estado
 *      limpo após descarte para evitar re-tentativas em reloads futuros.
 * ============================================================================
 */


/* ============================================================================
   CONSTANTES
   ============================================================================ */

/** Versão do schema de persistência. Incrementar quebra-compat. */
const STORAGE_VERSION = 1;

/** Chave padrão do localStorage. */
const STORAGE_KEY = "rag-chat-memory";

/**
 * Máximo de turnos em RAM/storage (trava de segurança, NÃO é o limitador
 * do prompt — esse é o budget de tokens passado a `getHistoryForPrompt`).
 * 20 turnos = 40 mensagens = ~20KB em localStorage (folga de 2 ordens de
 * magnitude abaixo do limite de 5-10MB).
 */
const DEFAULT_MAX_TURNS = 20;

/**
 * Budget padrão de tokens para `getHistoryForPrompt` quando o caller não
 * especifica. ~1000 tokens ≈ 3-4 turnos médios (uma resposta típica de
 * 300 tokens + pergunta de 30 = par de 330).
 */
const DEFAULT_PROMPT_BUDGET = 1000;

/**
 * Calibração de tokenização para PT-BR em modelos SentencePiece
 * (Qwen/Llama/Gemma/SmolLM). 3.5 chars/token é a mediana empírica.
 * Arredondamos SEMPRE para cima (mais conservador = mais seguro contra
 * overflow).
 */
const CHARS_PER_TOKEN = 3.5;


/* ============================================================================
   ESTIMATIVA DE TOKENS (exportada para consistência com o llmEngine)
   ============================================================================ */

/**
 * Estima o número de tokens de um texto.
 *
 * Calibração: SentencePiece em PT-BR ≈ 3.5 chars/token.
 * Arredonda para CIMA — over-estimar é mais seguro (evita overflow).
 *
 * @param {string} text
 * @returns {number} Estimativa (0 para texto vazio/inválido)
 */
export function estimateTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}


/* ============================================================================
   CLASSE PRINCIPAL
   ============================================================================ */

export class SessionMemory {
  /**
   * @param {object} [options]
   * @param {number} [options.maxTurns=20]     Trava de segurança em RAM/storage
   * @param {boolean} [options.persist=true]   Persistir em localStorage?
   * @param {string} [options.storageKey]      Chave do localStorage
   * @param {(text: string) => number} [options.estimateTokensFn]
   *                                            Injetável para testes
   */
  constructor(options = {}) {
    const {
      maxTurns = DEFAULT_MAX_TURNS,
      persist = true,
      storageKey = STORAGE_KEY,
      estimateTokensFn = estimateTokens
    } = options;

    if (typeof maxTurns !== "number" || maxTurns < 1 || !Number.isFinite(maxTurns)) {
      throw new Error("SessionMemory: maxTurns deve ser número finito >= 1.");
    }

    if (typeof estimateTokensFn !== "function") {
      throw new Error("SessionMemory: estimateTokensFn deve ser função.");
    }

    /** @type {Array<{role: "user"|"assistant", content: string}>} */
    this.history = [];
    this.maxTurns = maxTurns;
    this.persist = Boolean(persist);
    this.storageKey = storageKey;
    this._estimateTokens = estimateTokensFn;

    if (this.persist) {
      this._loadFromStorage();
    }
  }


  /* ==========================================================================
     ESCRITA
     ========================================================================== */

  /**
   * Registra um turno completo (pergunta + resposta).
   *
   * Turnos incompletos (uma das partes vazia/não-string) são IGNORADOS —
   * nunca gravamos meia conversa, que quebraria a alternância de papéis
   * no chat template.
   *
   * Após adicionar, aplica a trava `maxTurns` (descarta os pares mais
   * antigos) e persiste em storage (se `persist=true`).
   *
   * @param {string} userMessage
   * @param {string} assistantMessage
   */
  addTurn(userMessage, assistantMessage) {
    const userContent =
      typeof userMessage === "string" ? userMessage : "";
    const assistantContent =
      typeof assistantMessage === "string" ? assistantMessage : "";

    // Turno incompleto → não grava (evita quebrar alternância de papéis)
    if (userContent.length === 0 || assistantContent.length === 0) {
      return;
    }

    this.history.push(
      { role: "user", content: userContent },
      { role: "assistant", content: assistantContent }
    );

    // Trava de segurança: descarta os pares mais antigos
    const maxMessages = this.maxTurns * 2;
    if (this.history.length > maxMessages) {
      this.history = this.history.slice(-maxMessages);
    }

    if (this.persist) {
      this._saveToStorage();
    }
  }


  /**
   * Limpa o histórico em RAM e em storage.
   * Idempotente — pode ser chamado múltiplas vezes sem efeito adverso.
   */
  clear() {
    this.history = [];

    if (!this.persist) return;

    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(this.storageKey);
      }
    } catch (err) {
      console.warn("Memory: falha ao limpar storage:", err);
    }
  }


  /* ==========================================================================
     LEITURA
     ========================================================================== */

  /**
   * Retorna TODO o histórico em ordem cronológica, como cópias.
   *
   * Uso: renderização na UI (reidratar chat após reload).
   * Para o LLM, use `getHistoryForPrompt(maxTokens)`.
   *
   * @returns {Array<{role: "user"|"assistant", content: string}>}
   */
  getHistory() {
    return this.history.map((m) => ({ role: m.role, content: m.content }));
  }


  /**
   * Retorna o subconjunto do histórico que cabe no budget de tokens,
   * priorizando os turnos MAIS RECENTES e preservando pares (user+assistant).
   *
   * Algoritmo:
   *   1. Itera do FIM para o INÍCIO em passos de 2 (um par por iteração).
   *   2. Soma os tokens estimados do par.
   *   3. Se `used + pairTokens > maxTokens`, para.
   *   4. `unshift` do par para reconstruir em ordem cronológica.
   *   5. Retorna cópias (caller não pode mutar estado interno).
   *
   * Se nem o par mais recente couber no budget, retorna `[]` — o
   * `llmEngine` degrada graciosamente (responde sem memória, mas não
   * estoura contexto).
   *
   * Guarda contra `NaN`/`Infinity`: `!Number.isFinite(maxTokens)` rejeita
   * esses valores (senão `used + pairTokens > NaN` é sempre `false` e o
   * loop adicionaria TODOS os pares, ignorando o budget silenciosamente).
   *
   * @param {number} [maxTokens=1000] Budget de tokens para o histórico
   * @returns {Array<{role: "user"|"assistant", content: string}>}
   */
  getHistoryForPrompt(maxTokens = DEFAULT_PROMPT_BUDGET) {
    if (this.history.length === 0) return [];
    if (
      typeof maxTokens !== "number" ||
      !Number.isFinite(maxTokens) ||
      maxTokens <= 0
    ) {
      return [];
    }

    const result = [];
    let used = 0;

    // Itera de trás para frente em passos de 2 (sempre um par completo)
    let i = this.history.length;
    while (i >= 2) {
      const userMsg = this.history[i - 2];
      const assistantMsg = this.history[i - 1];

      const pairTokens =
        this._estimateTokens(userMsg.content) +
        this._estimateTokens(assistantMsg.content);

      // Não cabe nem o próximo par → para (mantém o que já temos)
      if (used + pairTokens > maxTokens) {
        break;
      }

      result.unshift(userMsg, assistantMsg);
      used += pairTokens;
      i -= 2;
    }

    // Cópias para o caller não mutar estado interno
    return result.map((m) => ({ role: m.role, content: m.content }));
  }


  /**
   * Estatísticas para painel de diagnóstico.
   *
   * @returns {{
   *   totalTurns: number,
   *   totalMessages: number,
   *   estimatedTokens: number,
   *   storageSizeBytes: number,
   *   maxTurns: number
   * }}
   */
  getStats() {
    const totalMessages = this.history.length;
    const totalTurns = Math.floor(totalMessages / 2);
    const estimatedTokens = this.history.reduce(
      (sum, m) => sum + this._estimateTokens(m.content),
      0
    );

    let storageSizeBytes = 0;
    if (this.persist && typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(this.storageKey);
        if (raw) {
          // TextEncoder conta UTF-8 corretamente (multi-byte em PT-BR)
          storageSizeBytes = new TextEncoder().encode(raw).length;
        }
      } catch {
        // storage indisponível — retorna 0
      }
    }

    return {
      totalTurns,
      totalMessages,
      estimatedTokens,
      storageSizeBytes,
      maxTurns: this.maxTurns
    };
  }


  /* ==========================================================================
     PERSISTÊNCIA (privado)
     ========================================================================== */

  /**
   * Salva o histórico em localStorage com envelope versionado.
   * Silencioso em falha (quota, private mode, ausência de localStorage).
   *
   * Estado vazio → remove a entrada (não grava JSON vazio).
   *
   * @private
   */
  _saveToStorage() {
    if (typeof localStorage === "undefined") return;

    try {
      if (this.history.length === 0) {
        localStorage.removeItem(this.storageKey);
        return;
      }

      const payload = {
        version: STORAGE_VERSION,
        history: this.history
      };

      localStorage.setItem(this.storageKey, JSON.stringify(payload));
    } catch (err) {
      // Quota exceeded, private mode, política corporativa, etc.
      console.warn("Memory: falha ao salvar histórico:", err);
    }
  }


  /**
   * Carrega o histórico do localStorage com validação de schema, versão
   * e alternância de papéis.
   *
   * Regras:
   *   • Sem entrada → no-op.
   *   • JSON inválido → warning + limpa a chave corrompida.
   *   • Versão diferente → descarta (sem tentar migrar).
   *   • Estrutura inválida → descarta.
   *   • Alternância quebrada (ex: `[user, user]`) → descarta a partir do
   *     primeiro par malformado (mantém o prefixo válido). Defense in
   *     depth contra localStorage editado manualmente.
   *   • Após load, aplica `maxTurns` (descarta pares mais antigos).
   *   • Se algo foi descartado, persiste o estado limpo (evita re-tentar
   *     em reloads futuros).
   *
   * @private
   */
  _loadFromStorage() {
    if (typeof localStorage === "undefined") return;

    let raw;
    try {
      raw = localStorage.getItem(this.storageKey);
    } catch (err) {
      console.warn("Memory: falha ao ler storage:", err);
      return;
    }

    if (!raw) return;

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn("Memory: JSON corrompido no storage. Descartando.");
      this._safeRemoveFromStorage();
      return;
    }

    // Schema version
    if (!parsed || parsed.version !== STORAGE_VERSION) {
      console.info(
        `Memory: schema v${parsed?.version} ≠ v${STORAGE_VERSION}. Descartando.`
      );
      this._safeRemoveFromStorage();
      return;
    }

    if (!Array.isArray(parsed.history)) {
      console.warn("Memory: campo history inválido. Descartando.");
      this._safeRemoveFromStorage();
      return;
    }

    // ── Validação de estrutura + alternância (por par) ─────────────────
    // Cada par deve ser `[user, assistant]` em ordem. Quebra no primeiro
    // par malformado — preserva o prefixo válido, descarta o sufixo.
    // Defense in depth: addTurn sempre escreve pares, mas storage pode
    // ser editado manualmente (DevTools) ou corrompido.
    const restored = [];
    let expectedRole = "user";
    let discarded = false;

    for (const m of parsed.history) {
      if (
        !m ||
        typeof m !== "object" ||
        (m.role !== "user" && m.role !== "assistant") ||
        typeof m.content !== "string" ||
        m.content.length === 0 ||
        m.role !== expectedRole
      ) {
        discarded = true;
        break;
      }
      restored.push(m);
      expectedRole = expectedRole === "user" ? "assistant" : "user";
    }

    // Se restou um "user" sem "assistant" (ímpar), remove o órfão final
    if (restored.length % 2 === 1) {
      restored.pop();
      discarded = true;
    }

    // Aplica maxTurns após load
    const maxMessages = this.maxTurns * 2;
    let finalHistory = restored;
    if (finalHistory.length > maxMessages) {
      finalHistory = finalHistory.slice(-maxMessages);
      discarded = true;
    }

    this.history = finalHistory;

    // Se descartamos algo (alternância quebrada, órfão final, ou truncagem
    // por maxTurns), persiste o estado limpo. Sem isso, cada reload faria
    // o mesmo trabalho de descarte sobre o mesmo dado corrompido.
    if (discarded && this.persist) {
      this._saveToStorage();
    }
  }


  /**
   * Remove a chave do storage silenciosamente (usado em cleanup de dados
   * corrompidos). Falha de storage não propaga.
   *
   * @private
   */
  _safeRemoveFromStorage() {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(this.storageKey);
      }
    } catch {
      // ignore
    }
  }
}


/* ============================================================================
   EXPORTS ADICIONAIS (constantes para reuso em testes/llmEngine)
   ============================================================================ */

export const MEMORY_CONSTANTS = Object.freeze({
  STORAGE_VERSION,
  STORAGE_KEY,
  DEFAULT_MAX_TURNS,
  DEFAULT_PROMPT_BUDGET,
  CHARS_PER_TOKEN
});