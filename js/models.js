/**
 * js/models.js — Catálogo central de modelos de IA.
 * ============================================================================
 *
 * Fonte única de verdade para:
 *   • Metadados dos modelos (runtime, tamanho, contexto, parâmetros).
 *   • Detecção de capacidade WebGPU (com timeout e fallbacks).
 *   • Lookup, recomendação e validação de compatibilidade.
 *
 * CONTRATO COM O RESTO DO APP:
 *   • Os IDs em `MODELS` DEVEM corresponder exatamente aos `value` dos
 *     <option> em `index.html`. `validateSelectAgainstCatalog()` detecta
 *     drift em boot (dev-time safety).
 *   • `getModelById()` lança erro se o ID não existir — falhas silenciosas
 *     são piores que exceções explícitas.
 *   • `detectWebGPU()` retorna `reason` estruturado (string legível) para
 *     a UI mostrar em vez de "não suportado" genérico.
 *   • `MODELS` é deeply frozen — ninguém muta parâmetros em runtime.
 *
 * ARQUITETURA:
 *   Este módulo é puro: sem DOM, sem imports, sem side effects.
 *   Pode ser testado unitariamente sem navegador (exceto `detectWebGPU`,
 *   que depende de `navigator.gpu` — mockável).
 *
 * REFERÊNCIAS:
 *   • WebLLM model list:  https://llm.mlc.ai/docs/
 *   • Transformers.js:    https://huggingface.co/docs/transformers.js
 * ============================================================================
 */


/* ============================================================================
   CONSTANTES INTERNAS
   ============================================================================ */

/**
 * Timeout padrão para `detectWebGPU`. Drivers ruins podem travar
 * `requestAdapter()`; 2500ms cobre a maioria dos dispositivos sem
 * penalizar quem tem GPU rápida.
 */
const DEFAULT_WEBGPU_TIMEOUT_MS = 2500;


/* ============================================================================
   CATÁLOGO DE MODELOS
   ----------------------------------------------------------------------------
   Campos por modelo:
     • id             — chave lógica (bate com <option value> no HTML)
     • engineId       — ID nativo do engine:
                          - WebLLM:  MLC model ID (ex: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC")
                          - CPU/TJS: Hugging Face repo (ex: "HuggingFaceTB/SmolLM2-360M-Instruct")
     • runtime        — "webgpu" | "cpu"
     • label          — nome curto para UI (o sizeMB fica num campo separado)
     • downloadSizeMB — tamanho aproximado do download (pesos quantizados)
     • contextWindow  — janela de contexto TOTAL (prompt + completion)
     • recommended    — badge "recomendado" na UI
     • generation     — parâmetros de amostragem recomendados para análise
                        documental:
                          * temperature 0.3  → mais determinístico que 0.7 (default),
                                               menos degenerado que 0.0
                          * topP 0.85        → corta cauda sem perder diversidade
                          * maxTokens 768    → cobre listas médias sem truncar
     • license        — para conformidade (opcional, informativo)

   Notas de compatibilidade:
     • Qwen2.5 suporta 32K nativo, mas WebLLM pré-compila MLC em 4K. Usamos 4K.
     • Llama-3.2 suporta 128K nativo, WebLLM compila em 4K. Usamos 4K.
     • Gemma-2-2b suporta 8K nativo, WebLLM compila em 8K. Usamos 8K.
     • SmolLM2 suporta 8K nativo, mas em CPU queremos contexto curto (2K)
       para manter a latência controlada — cada token extra custa caro em WASM.

   Nota sobre `maxTokens`: não confundir com `contextWindow`. `maxTokens` é o
   teto de COMPLETION; `contextWindow` é o teto de PROMPT + COMPLETION. O
   `llmEngine` valida `sum(messages) + maxTokens <= contextWindow`.
   ============================================================================ */

const MODELS_DATA = {
  /* ───────────────────────── GPU (WebGPU) ───────────────────────── */
  "Qwen2.5-1.5B-Instruct-q4f16_1-MLC": {
    id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    engineId: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    runtime: "webgpu",
    label: "Qwen 2.5 1.5B",
    downloadSizeMB: 1120,
    contextWindow: 4096,
    recommended: true,
    generation: {
      temperature: 0.3,
      topP: 0.85,
      maxTokens: 768
    },
    license: "Apache-2.0"
  },

  "Llama-3.2-1B-Instruct-q4f16_1-MLC": {
    id: "Llama-3.2-1B-Instruct-q4f16_1-MLC",
    engineId: "Llama-3.2-1B-Instruct-q4f16_1-MLC",
    runtime: "webgpu",
    label: "Llama 3.2 1B",
    downloadSizeMB: 880,
    contextWindow: 4096,
    recommended: false,
    generation: {
      temperature: 0.3,
      topP: 0.85,
      maxTokens: 768
    },
    license: "Llama 3.2 Community"
  },

  "Gemma-2-2b-it-q4f16_1-MLC": {
    id: "Gemma-2-2b-it-q4f16_1-MLC",
    engineId: "Gemma-2-2b-it-q4f16_1-MLC",
    runtime: "webgpu",
    label: "Gemma 2 2B",
    downloadSizeMB: 1440,
    contextWindow: 8192,
    recommended: false,
    generation: {
      temperature: 0.3,
      topP: 0.85,
      maxTokens: 768
    },
    license: "Gemma Terms of Use"
  },

  /* ───────────────────────── CPU (WASM) ───────────────────────── */
  "SmolLM2-360M-Instruct-CPU": {
    id: "SmolLM2-360M-Instruct-CPU",
    // Repo real do Hugging Face usado pelo Transformers.js. O sufixo "-CPU"
    // no `id` lógico destaca o runtime para o usuário na UI.
    engineId: "HuggingFaceTB/SmolLM2-360M-Instruct",
    runtime: "cpu",
    label: "SmolLM2 360M",
    downloadSizeMB: 360,
    contextWindow: 2048,
    recommended: false,
    generation: {
      temperature: 0.3,
      topP: 0.85,
      maxTokens: 512
    },
    license: "Apache-2.0"
  }
};


/* ============================================================================
   UTILITÁRIO: DEEP FREEZE
   ----------------------------------------------------------------------------
   Object.freeze é shallow. Precisamos congelar `params` e `generation`
   também para garantir imutabilidade real (ninguém muta uma constante
   por acidente via referência aninhada).
   ============================================================================ */
function deepFreeze(obj) {
  if (obj === null || typeof obj !== "object") return obj;
  if (Object.isFrozen(obj)) return obj;

  Object.freeze(obj);
  for (const value of Object.values(obj)) {
    if (value !== null && typeof value === "object") {
      deepFreeze(value);
    }
  }
  return obj;
}


/* ============================================================================
   EXPORTS: CATÁLOGO E CONSTANTES
   ============================================================================ */

/**
 * Catálogo imutável de modelos disponíveis.
 * Chaves = IDs lógicos (bate com <option value> no HTML).
 */
export const MODELS = deepFreeze(MODELS_DATA);

/** Modelo GPU recomendado (usado quando o usuário escolhe "GPU" no consent). */
export const DEFAULT_GPU_MODEL = "Qwen2.5-1.5B-Instruct-q4f16_1-MLC";

/** Modelo CPU padrão (fallback universal quando não há WebGPU). */
export const DEFAULT_CPU_MODEL = "SmolLM2-360M-Instruct-CPU";

/** Runtimes suportados. */
export const RUNTIMES = Object.freeze({
  WEBGPU: "webgpu",
  CPU: "cpu"
});


/* ============================================================================
   LOOKUP E RECOMENDAÇÃO
   ============================================================================ */

/**
 * Retorna os metadados de um modelo pelo ID lógico.
 * Lança erro explícito se o ID não existir — falha rápida > falha silenciosa.
 *
 * @param {string} id - ID lógico do modelo (ex: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC")
 * @returns {typeof MODELS[string]} Metadados congelados do modelo
 * @throws {Error} Se o ID não estiver no catálogo
 */
export function getModelById(id) {
  // `.trim()` cobre "   " (só espaços) como "obrigatório" — mensagem mais
  // clara do que cair no "não encontrado" abaixo.
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new Error("getModelById: ID do modelo é obrigatório e deve ser string.");
  }

  const model = MODELS[id];
  if (!model) {
    const available = Object.keys(MODELS).join(", ");
    throw new Error(
      `Modelo "${id}" não encontrado no catálogo. Disponíveis: ${available}.`
    );
  }
  return model;
}

/**
 * Retorna o ID do modelo recomendado para um dado runtime.
 *
 * @param {"webgpu"|"cpu"} runtime
 * @returns {string} ID lógico do modelo recomendado
 * @throws {Error} Se runtime for inválido
 */
export function getRecommendedModel(runtime) {
  if (runtime === RUNTIMES.CPU) return DEFAULT_CPU_MODEL;
  if (runtime === RUNTIMES.WEBGPU) return DEFAULT_GPU_MODEL;
  throw new Error(
    `getRecommendedModel: runtime inválido "${runtime}". Use "webgpu" ou "cpu".`
  );
}

/**
 * Lista todos os modelos como array (útil para popular UI dinamicamente).
 * Ordenação: GPU primeiro (por tamanho), depois CPU (por tamanho).
 *
 * @returns {Array<typeof MODELS[string]>}
 */
export function listModels() {
  const order = { webgpu: 0, cpu: 1 };
  return Object.values(MODELS).sort((a, b) => {
    const runtimeDiff = (order[a.runtime] ?? 99) - (order[b.runtime] ?? 99);
    if (runtimeDiff !== 0) return runtimeDiff;
    return a.downloadSizeMB - b.downloadSizeMB;
  });
}


/* ============================================================================
   COMPATIBILIDADE
   ============================================================================ */

/**
 * Verifica se um modelo é executável dadas as capacidades do dispositivo.
 * NÃO carrega o modelo — apenas valida metadados contra capacidades.
 *
 * @param {string} modelId
 * @param {{ webgpuAvailable: boolean }} capabilities
 * @returns {{ compatible: boolean, reason: string | null }}
 */
export function isModelCompatible(modelId, { webgpuAvailable }) {
  const model = getModelById(modelId);

  if (model.runtime === RUNTIMES.WEBGPU && !webgpuAvailable) {
    return {
      compatible: false,
      reason:
        "Este modelo requer WebGPU, que não está disponível neste navegador. " +
        "Use um modelo CPU ou atualize para Chrome/Edge/Brave recentes."
    };
  }

  // CPU sempre é compatível em navegadores modernos (WASM é universal).
  return { compatible: true, reason: null };
}


/* ============================================================================
   DETECÇÃO DE WEBGPU
   ============================================================================ */

/**
 * Detecta suporte a WebGPU com timeout e mensagens de erro estruturadas.
 *
 * Cuidados implementados:
 *   • `navigator.gpu` pode não existir (browsers antigos, Firefox < 141 sem flag).
 *   • WebGPU exige contexto seguro (HTTPS ou localhost) — em HTTP puro,
 *     `navigator.gpu` retorna undefined mesmo em browsers novos.
 *   • `requestAdapter()` pode travar em drivers ruins → timeout de segurança.
 *   • Pode retornar null (GPU bloqueada por política, VM sem GPU, etc.).
 *
 * Nota (Windows): `requestAdapter({ powerPreference })` emite warning
 * "powerPreference is currently ignored on Windows" (limitação de D3D12
 * no Chrome). Removemos a opção para eliminar o warning — em macOS/Linux
 * o default já é high-performance, então o comportamento é equivalente.
 *
 * NÃO retorna o adapter por padrão para evitar manter referência viva —
 * o `llmEngine` pede seu próprio adapter se necessário. Retornar apenas
 * `{ supported, reason }` mantém o contrato simples.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs=DEFAULT_WEBGPU_TIMEOUT_MS]
 * @returns {Promise<{ supported: boolean, reason: string | null }>}
 */
export async function detectWebGPU({ timeoutMs = DEFAULT_WEBGPU_TIMEOUT_MS } = {}) {
  // 1) Existência do objeto
  if (typeof navigator === "undefined" || !("gpu" in navigator)) {
    return {
      supported: false,
      reason:
        "WebGPU não está exposto neste navegador. " +
        "Use Chrome, Edge ou Brave atualizados."
    };
  }

  if (!navigator.gpu) {
    return {
      supported: false,
      reason:
        "WebGPU indisponível (contexto inseguro — HTTPS é obrigatório) " +
        "ou navegador sem suporte."
    };
  }

  // 2) Contexto seguro — checagem explícita para mensagem mais clara
  const isSecure = typeof window !== "undefined" && window.isSecureContext;
  if (isSecure === false) {
    return {
      supported: false,
      reason:
        "WebGPU exige HTTPS. Sirva a página via HTTPS ou localhost."
    };
  }

  // 3) Request adapter com timeout
  try {
    // Sem `powerPreference`: evita warning em Windows (D3D12 ignora);
    // em macOS/Linux o default já é high-performance.
    const adapterPromise = navigator.gpu.requestAdapter();

    // Timeout é sempre limpo no `finally` — evita timer zumbi quando
    // `adapterPromise` resolve antes (cenário normal com GPU rápida).
    let timeoutId;
    const timeoutPromise = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve("__TIMEOUT__"), timeoutMs);
    });

    try {
      const result = await Promise.race([adapterPromise, timeoutPromise]);

      if (result === "__TIMEOUT__") {
        return {
          supported: false,
          reason:
            `Detecção de WebGPU excedeu ${timeoutMs}ms. ` +
            "Usando fallback CPU."
        };
      }

      if (!result) {
        return {
          supported: false,
          reason:
            "Nenhum adaptador WebGPU compatível encontrado " +
            "(GPU bloqueada por política ou drivers antigos)."
        };
      }

      return { supported: true, reason: null };
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (err) {
    return {
      supported: false,
      reason: `Erro ao detectar WebGPU: ${err?.message ?? String(err)}`
    };
  }
}


/* ============================================================================
   VALIDAÇÃO DE DRIFT (DEV-TIME SAFETY)
   ============================================================================ */

/**
 * Valida que os <option value> de um <select> correspondem ao catálogo.
 * Use no boot do app.js para pegar drift HTML ↔ JS cedo.
 *
 * Retorna `{ ok, missing, orphan }`:
 *   • missing — IDs no <select> que não existem em MODELS
 *   • orphan  — IDs em MODELS que não aparecem no <select> (informativo)
 *
 * Não lança — apenas reporta. O chamador decide se loga warning, lança
 * em dev, ou ignora em prod.
 *
 * @param {HTMLSelectElement} selectEl
 * @returns {{ ok: boolean, missing: string[], orphan: string[] }}
 */
export function validateSelectAgainstCatalog(selectEl) {
  if (!selectEl || !selectEl.options) {
    return {
      ok: false,
      missing: [],
      orphan: Object.keys(MODELS)
    };
  }

  const htmlIds = new Set();
  for (const option of selectEl.options) {
    if (option.value) htmlIds.add(option.value);
  }

  const catalogIds = new Set(Object.keys(MODELS));

  const missing = [];
  for (const id of htmlIds) {
    if (!catalogIds.has(id)) missing.push(id);
  }

  const orphan = [];
  for (const id of catalogIds) {
    if (!htmlIds.has(id)) orphan.push(id);
  }

  return {
    ok: missing.length === 0,
    missing,
    orphan
  };
}


/* ============================================================================
   HELPERS DE FORMATAÇÃO (para UI)
   ============================================================================ */

/**
 * Formata o tamanho de download para exibição.
 * 1120 → "1.1 GB"  |  360 → "360 MB"
 *
 * @param {number} sizeMB
 * @returns {string}
 */
export function formatDownloadSize(sizeMB) {
  if (typeof sizeMB !== "number" || sizeMB <= 0) return "?";
  if (sizeMB >= 1024) {
    return `${(sizeMB / 1024).toFixed(1)} GB`;
  }
  return `${Math.round(sizeMB)} MB`;
}

/**
 * Formata o context window para exibição.
 * 4096 → "4K"  |  2048 → "2K"  |  8192 → "8K"
 *
 * @param {number} tokens
 * @returns {string}
 */
export function formatContextWindow(tokens) {
  if (typeof tokens !== "number" || tokens <= 0) return "?";
  if (tokens >= 1024) {
    const k = tokens / 1024;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(tokens);
}