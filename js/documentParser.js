/**
 * js/documentParser.js — Extração e chunking de documentos (PDF/TXT/MD/JSON).
 * ============================================================================
 *
 * RESPONSABILIDADES:
 *   • Extrair texto de PDF (via PDF.js) preservando estrutura de parágrafos.
 *   • Ler TXT, MD (com remoção de frontmatter YAML) e JSON.
 *   • Fatiar texto em chunks semânticos com overlap controlado.
 *   • Preservar metadados por chunk: `{ id, text, source, page? }`.
 *
 * CONTRATO COM O RESTO DO APP:
 *   • `parseFile(file, { onProgress })` → `Promise<{ chunks, meta }>`
 *       - `chunks`: `Array<{ id, text, source, page?, [metadata] }>`
 *       - `meta`: `{ source, format, fileSize, chunkCount, pageCount?, truncated? }`
 *       - `onProgress`: callback opcional `({ page, total })` durante extração PDF
 *   • Erros lançados têm `err.code` (ver ERROR_CODES).
 *   • `chunks` é compatível com `LocalVectorStore.setDocuments()` — todos os
 *     campos extra (id, source, page) são preservados pelo vectorStore.
 *   • JSON aceita DOIS formatos:
 *       1) Array plano: `[{ id?, text, ...metadata }, ...]`
 *       2) Envelope:    `{ chunks: [...], suggestions?: [...] }`
 *     O envelope é o mesmo formato do `default-rag.json` consumido por
 *     `loadDefaultKnowledgeBase` no app.js — consistência entre formatos.
 *     `suggestions` do envelope é IGNORADO por `parseFile` (chips só vêm
 *     do default-rag.json). Candidato para próxima iteração.
 *
 * DECISÕES DE DESIGN:
 *
 *   1) CAPS DE SEGURANÇA.
 *      - MAX_FILE_SIZE_MB = 5: acima disso, indexar consome memória excessiva
 *        e pode travar o browser (especialmente em mobile).
 *      - MAX_PDF_PAGES = 100: PDFs maiores raramente são documentos de
 *        consulta. Extrair 500 páginas bloqueia a main thread por >5s
 *        (PDF.js é async mas loop de páginas é sequencial). Cap com flag
 *        `truncated` avisa o usuário.
 *
 *   2) CHUNKING POR PÁGINA NO PDF.
 *      Cada página é chunked independentemente e cada chunk carrega `page`.
 *      Isso permite à UI renderizar "Trecho da página 5" nas fontes.
 *      Perde continuidade cross-page, mas documentos são intrinsecamente
 *      por-página.
 *
 *   3) CHUNKER COM AVANÇO MÍNIMO (`chunkSize / 2`).
 *      O algoritmo original tinha risco de progresso degenerado de 1 char/
 *      iteração quando `overlap >= chunkSize` (não trava, mas é O(n) iter
 *      para O(n) texto = desempenho degradado). Fix:
 *        `start = max(start + minAdvance, end - overlap)`
 *      onde `minAdvance = max(1, floor(chunkSize / 2))`.
 *      Garante progresso >= minAdvance a cada iteração.
 *
 *   4) EXTRAÇÃO DE PDF COM QUEBRAS POR COORDENADA Y.
 *      `item.transform[5]` (coordenada Y em PDF coords) identifica mudança
 *      de linha. Itens com mesma Y ficam na mesma linha; Y diferente por
 *      > LINE_TOLERANCE inicia nova linha. Preserva parágrafos em PDFs
 *      single-column. Para multi-column, o resultado é melhor que dump
 *      linear (que perde tudo) mas não-perfeito (aceitável para análise
 *      documental).
 *
 *   5) FRONTMATTER YAML REMOVIDO EM MD.
 *      Arquivos `.md` com `---\ntitle: …\n---` no topo: frontmatter era
 *      indexado como lixo. Regex `^---\s*\n[\s\S]*?\n---\s*\n?` remove-o.
 *
 *   6) JSON FLEXÍVEL (array OU envelope).
 *      Aceita `[{ id?, text, ...metadata }]` E `{ chunks: [...], ... }`.
 *      Preserva campos extras (source, page, category). Validação estrita:
 *      `text` deve ser string. Chunks com `text` vazio após trim são
 *      ignorados silenciosamente. Erro só se JSON malformado ou sem
 *      nenhum chunk válido.
 *
 *   7) ERROS ESTRUTURADOS.
 *      Todos os erros têm `.code` legível por máquina. O app.js pode fazer
 *      `switch (err.code)` para mensagens específicas. Sem isso, seria
 *      necessário parsing de string de erro (frágil).
 *
 *   8) `initPdfWorker()` AUTO-CHAMADO.
 *      Antes dependia do caller. Agora `_extractPdfPages` chama internamente.
 *      Guard contra `window.pdfjsLib` ausente (adblock, offline primeiro
 *      acesso) com erro `PDF_LIB_MISSING` explícito.
 *
 *   9) ARQUIVO VAZIO → `EMPTY_FILE` UPFRONT.
 *      Antes, `file.size === 0` produzia mensagens inconsistentes por
 *      formato: TXT → `EMPTY_FILE`, JSON → `INVALID_JSON` (parse falha em
 *      `""`), PDF → `PDF_LOAD_FAILED` (getDocument em ArrayBuffer vazio).
 *      Agora: `file.size === 0` → `EMPTY_FILE` imediato, antes de qualquer
 *      tentativa de leitura. Mensagem clara, zero trabalho desperdiçado.
 *
 *  10) `parseFile(file, null)` É SEGURO.
 *      `options ?? {}` cobre null e undefined. Antes, destructuring direto
 *      (`{ onProgress } = {}`) lançava TypeError em `null`.
 *
 *  11) `createSemanticChunks` REJEITA `NaN`/`Infinity` E USA INTEIROS.
 *      `NaN < 1` é false → passaria do guard antigo. Depois `start +
 *      minAdvance = NaN` → loop nunca executa → retorno silencioso de [].
 *      `Infinity` análogo. Guard novo usa `!Number.isFinite(...)` e
 *      `Math.floor(...)` para forçar inteiros (elimina coerção implícita
 *      do String.slice e mantém a aritmética previsível).
 *
 * REFERÊNCIAS:
 *   • PDF.js: https://mozilla.github.io/pdf.js/
 *   • Coordinate transform: PDF spec §8.3.3 (matrix [a b c d e f])
 * ============================================================================
 */


/* ============================================================================
   CONSTANTES
   ============================================================================ */

const MAX_FILE_SIZE_MB = 5;
const MAX_PDF_PAGES = 100;
const CHUNK_SIZE = 650;
const CHUNK_OVERLAP = 120;
const LINE_TOLERANCE = 4; // pontos (PDF coords) — distingue linha de mesma linha

/** Códigos de erro estruturados — usar em `err.code` no caller. */
export const ERROR_CODES = Object.freeze({
  TOO_LARGE: "TOO_LARGE",
  EMPTY_FILE: "EMPTY_FILE",
  INVALID_JSON: "INVALID_JSON",
  INVALID_FORMAT: "INVALID_FORMAT",
  PDF_LOAD_FAILED: "PDF_LOAD_FAILED",
  PDF_LIB_MISSING: "PDF_LIB_MISSING",
  PDF_EMPTY: "PDF_EMPTY"
});

const SUPPORTED_EXTENSIONS = Object.freeze(["pdf", "txt", "md", "json"]);


/* ============================================================================
   HELPERS
   ============================================================================ */

/**
 * Cria Error com `.code` estruturado.
 * @param {string} code - Um dos ERROR_CODES
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function createError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}


/* ============================================================================
   CLASSE PRINCIPAL
   ============================================================================ */

export class DocumentParser {
  /* ==========================================================================
     API PÚBLICA
     ========================================================================== */

  /**
   * Retorna extensões suportadas (útil para validação no app.js).
   * @returns {readonly string[]}
   */
  static getSupportedExtensions() {
    return SUPPORTED_EXTENSIONS;
  }


  /**
   * Inicializa o worker do PDF.js (idempotente).
   * Chamado internamente por `_extractPdfPages`; exposto para casos onde
   * o app quer pré-aquecer o worker.
   */
  static initPdfWorker() {
    if (
      typeof window !== "undefined" &&
      window.pdfjsLib &&
      !window.pdfjsLib.GlobalWorkerOptions.workerSrc
    ) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc =
        "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    }
  }


  /**
   * Parseia um arquivo e retorna chunks indexáveis + metadados.
   *
   * @param {File} file
   * @param {object} [options]  Aceita null/undefined (cai em {}).
   * @param {(progress: { page: number, total: number }) => void} [options.onProgress]
   *   Callback de progresso durante extração PDF. Ignorado para outros formatos.
   * @returns {Promise<{
   *   chunks: Array<{ id: number|string, text: string, source: string, page?: number, [k: string]: any }>,
   *   meta: {
   *     source: string,
   *     format: "pdf"|"txt"|"md"|"json",
   *     fileSize: number,
   *     chunkCount: number,
   *     pageCount?: number,
   *     truncated?: boolean
   *   }
   * }>}
   * @throws {Error & { code: string }} Com `.code` ∈ ERROR_CODES
   */
  static async parseFile(file, options) {
    // `??` cobre null e undefined (default `{}` só cobria undefined)
    const { onProgress } = options ?? {};

    // ── Validações básicas ──────────────────────────────────────────────
    if (
      !file ||
      typeof file.name !== "string" ||
      typeof file.size !== "number"
    ) {
      throw createError(ERROR_CODES.INVALID_FORMAT, "Arquivo inválido.");
    }

    // Arquivo vazio (0 bytes) — checar upfront evita mensagens inconsistentes
    // por formato (JSON.parse("") → INVALID_JSON; getDocument(empty) →
    // PDF_LOAD_FAILED). Aqui: EMPTY_FILE com mensagem clara.
    if (file.size === 0) {
      throw createError(ERROR_CODES.EMPTY_FILE, "Arquivo vazio (0 bytes).");
    }

    const sizeMB = file.size / (1024 * 1024);
    if (sizeMB > MAX_FILE_SIZE_MB) {
      throw createError(
        ERROR_CODES.TOO_LARGE,
        `Arquivo muito grande (${sizeMB.toFixed(1)} MB). Máximo: ${MAX_FILE_SIZE_MB} MB.`
      );
    }

    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (!SUPPORTED_EXTENSIONS.includes(ext)) {
      throw createError(
        ERROR_CODES.INVALID_FORMAT,
        `Formato ".${ext}" não suportado. Use: ${SUPPORTED_EXTENSIONS.join(", ")}.`
      );
    }

    // ── Dispatch por formato ────────────────────────────────────────────
    if (ext === "json") return this._parseJson(file);
    if (ext === "pdf") return this._parsePdf(file, onProgress);
    return this._parseTextual(file, ext); // txt | md
  }


  /**
   * Fatiamento semântico de texto em chunks com overlap.
   *
   * NOTA: retorna `Array<{ text }>` — SEM `id`. O caller (parseFile) atribui.
   * Isso permite que o mesmo chunker seja usado para PDF (por página) e
   * TXT (arquivo inteiro), com IDs sequenciais controlados pelo caller.
   *
   * Algoritmo:
   *   1. Limpa texto (colapsa whitespace excessivo).
   *   2. Itera enquanto `start < text.length`:
   *      - `end = start + chunkSize` (cap em text.length).
   *      - Se não está no fim, procura quebra natural dentro do slice:
   *        `\n\n` > `. ` > `? ` > `! ` > `\n` > ` `.
   *      - Se a quebra estiver na segunda metade (`> chunkSize * 0.5`),
   *        recua `end` até ela +1.
   *      - Empurra chunk (trim).
   *      - Avança `start = max(start + minAdvance, end - overlap)` onde
   *        `minAdvance = max(1, floor(chunkSize / 2))`.
   *   3. `minAdvance` garante progresso mesmo se `overlap >= chunkSize/2`
   *      (evita loop degenerado de 1 char/iter).
   *
   * Guards: `chunkSize`/`overlap` inválidos (`NaN`, `Infinity`, negativos)
   * são sanitizados upfront. `Math.floor` garante inteiros (elimina
   * coerção implícita do String.slice).
   *
   * @param {string} text
   * @param {number} [chunkSize=650]
   * @param {number} [overlap=120]
   * @returns {Array<{ text: string }>}
   */
  static createSemanticChunks(text, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
    if (typeof text !== "string" || text.length === 0) return [];

    // Sanitiza parâmetros (rejeita NaN, Infinity, negativos) e força inteiros
    if (
      typeof chunkSize !== "number" ||
      !Number.isFinite(chunkSize) ||
      chunkSize < 1
    ) {
      chunkSize = CHUNK_SIZE;
    }
    if (
      typeof overlap !== "number" ||
      !Number.isFinite(overlap) ||
      overlap < 0
    ) {
      overlap = 0;
    }
    chunkSize = Math.floor(chunkSize);
    overlap = Math.floor(overlap);

    const cleanText = text.replace(/\n{3,}/g, "\n\n").trim();
    if (cleanText.length === 0) return [];

    const chunks = [];
    const minAdvance = Math.max(1, Math.floor(chunkSize / 2));
    let start = 0;

    while (start < cleanText.length) {
      let end = Math.min(start + chunkSize, cleanText.length);

      // Se não chegou ao fim, procura quebra natural
      if (end < cleanText.length) {
        const slice = cleanText.slice(start, end);
        const lastBreak = Math.max(
          slice.lastIndexOf("\n\n"),
          slice.lastIndexOf(". "),
          slice.lastIndexOf("? "),
          slice.lastIndexOf("! "),
          slice.lastIndexOf("\n"),
          slice.lastIndexOf(" ")
        );

        // Só recua se a quebra estiver na 2ª metade do bloco
        if (lastBreak > chunkSize * 0.5) {
          end = start + lastBreak + 1;
        }
      }

      const chunkText = cleanText.slice(start, end).trim();
      if (chunkText.length > 0) {
        chunks.push({ text: chunkText });
      }

      if (end >= cleanText.length) break;

      // Avanço: no mínimo minAdvance, idealmente end - overlap
      start = Math.max(start + minAdvance, end - overlap);
    }

    return chunks;
  }


  /* ==========================================================================
     PARSERS POR FORMATO (privado)
     ========================================================================== */

  /**
   * Parser para TXT e MD.
   * MD remove frontmatter YAML antes de processar.
   *
   * @private
   */
  static async _parseTextual(file, ext) {
    let rawText = await file.text();

    if (ext === "md") {
      rawText = this._stripFrontmatter(rawText);
    }

    const cleanText = this._normalizeText(rawText);
    if (cleanText.length === 0) {
      throw createError(
        ERROR_CODES.EMPTY_FILE,
        "Arquivo vazio ou sem texto utilizável."
      );
    }

    const pageChunks = this.createSemanticChunks(cleanText);
    const chunks = pageChunks.map((c, idx) => ({
      id: idx,
      text: c.text,
      source: file.name
    }));

    return {
      chunks,
      meta: {
        source: file.name,
        format: ext,
        fileSize: file.size,
        chunkCount: chunks.length
      }
    };
  }


  /**
   * Parser para JSON.
   * Aceita DOIS formatos:
   *   1) Array plano: `[{ id?, text, ...metadata }, ...]`
   *   2) Envelope:    `{ chunks: [...], suggestions?: [...] }`
   *
   * O envelope é o mesmo formato do `default-rag.json` consumido por
   * `loadDefaultKnowledgeBase` no app.js — consistência entre formatos.
   * `suggestions` do envelope é IGNORADO (chips só vêm do default-rag).
   *
   * @private
   */
  static async _parseJson(file) {
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (err) {
      throw createError(
        ERROR_CODES.INVALID_JSON,
        `JSON inválido: ${err.message}`
      );
    }

    // ── Aceita array plano OU envelope `{ chunks: [...] }` ──────────────
    let items;
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray(parsed.chunks)
    ) {
      items = parsed.chunks;
    } else {
      throw createError(
        ERROR_CODES.INVALID_JSON,
        'Formato inválido: esperado array de objetos com "text" ou envelope { chunks: [...] }.'
      );
    }

    const chunks = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];

      if (!item || typeof item !== "object") {
        throw createError(
          ERROR_CODES.INVALID_JSON,
          `Item ${i}: esperado objeto, recebido ${typeof item}.`
        );
      }
      if (typeof item.text !== "string") {
        throw createError(
          ERROR_CODES.INVALID_JSON,
          `Item ${i}: propriedade "text" é obrigatória e deve ser string.`
        );
      }

      const text = item.text.trim();
      if (text.length === 0) {
        // Chunk vazio → ignora silenciosamente
        continue;
      }

      // Preserva TODOS os campos extras; sobrescreve id/text/source garantidos
      chunks.push({
        ...item,
        id: item.id ?? chunks.length,
        text,
        source: item.source ?? file.name
      });
    }

    if (chunks.length === 0) {
      throw createError(
        ERROR_CODES.EMPTY_FILE,
        "JSON não contém nenhum bloco com texto válido."
      );
    }

    return {
      chunks,
      meta: {
        source: file.name,
        format: "json",
        fileSize: file.size,
        chunkCount: chunks.length
      }
    };
  }


  /**
   * Parser para PDF.
   * Chunking POR PÁGINA (preserva atribuição de `page`).
   *
   * @private
   */
  static async _parsePdf(file, onProgress) {
    const { pages, totalPages, truncated } = await this._extractPdfPages(
      file,
      onProgress
    );

    const chunks = [];
    let nextId = 0;

    for (const { pageNum, text } of pages) {
      if (!text.trim()) continue;

      const pageChunks = this.createSemanticChunks(text);
      for (const c of pageChunks) {
        chunks.push({
          id: nextId++,
          text: c.text,
          source: file.name,
          page: pageNum
        });
      }
    }

    if (chunks.length === 0) {
      throw createError(
        ERROR_CODES.PDF_EMPTY,
        "PDF sem texto selecionável (parece ser imagem escaneada). " +
          "Considere converter com OCR antes de subir."
      );
    }

    return {
      chunks,
      meta: {
        source: file.name,
        format: "pdf",
        fileSize: file.size,
        chunkCount: chunks.length,
        pageCount: totalPages,
        truncated
      }
    };
  }


  /* ==========================================================================
     EXTRAÇÃO DE PDF (privado)
     ========================================================================== */

  /**
   * Extrai texto por página de um PDF.
   *
   * Retorna cada página separadamente para preservar atribuição de `page`
   * no chunking posterior (ver `_parsePdf`).
   *
   * @private
   * @returns {Promise<{
   *   pages: Array<{ pageNum: number, text: string }>,
   *   totalPages: number,
   *   truncated: boolean
   * }>}
   */
  static async _extractPdfPages(file, onProgress) {
    this.initPdfWorker();

    if (typeof window === "undefined" || !window.pdfjsLib) {
      throw createError(
        ERROR_CODES.PDF_LIB_MISSING,
        "Biblioteca PDF.js não carregada. Verifique sua conexão ou " +
          "bloqueador de anúncios/scripts."
      );
    }

    let pdf;
    try {
      const arrayBuffer = await file.arrayBuffer();
      pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    } catch (err) {
      throw createError(
        ERROR_CODES.PDF_LOAD_FAILED,
        `Falha ao ler PDF: ${err?.message ?? String(err)}`
      );
    }

    const totalPages = pdf.numPages;
    const limit = Math.min(totalPages, MAX_PDF_PAGES);
    const truncated = totalPages > MAX_PDF_PAGES;

    const pages = [];

    for (let i = 1; i <= limit; i++) {
      try {
        const page = await pdf.getPage(i);
        const textContent = await page.getTextContent();
        const text = this._extractLinesFromTextContent(textContent.items);
        pages.push({ pageNum: i, text: this._normalizeText(text) });
      } catch (err) {
        // Página individual com erro → registra vazia e continua
        console.warn(`PDF página ${i} falhou:`, err);
        pages.push({ pageNum: i, text: "" });
      }

      if (onProgress) {
        try {
          onProgress({ page: i, total: limit });
        } catch {
          // Callback do caller lançou — ignora, não quebra o loop
        }
      }
    }

    return { pages, totalPages, truncated };
  }


  /**
   * Converte `textContent.items` do PDF.js em texto com quebras de linha.
   *
   * Estratégia:
   *   • Itens com `str === ''` e `hasEOL: true` → quebra explícita.
   *   • Itens com `str === ''` sem `hasEOL` → spacing puro, ignorado.
   *   • Itens com `str !== ''`:
   *       - Se `|Y - lastY| > LINE_TOLERANCE` → nova linha.
   *       - Senão → concatena na linha atual.
   *
   * `item.transform` é a matriz PDF `[a b c d e f]`; índice 5 = Y.
   * Em PDF, Y cresce de baixo para cima; mas itens normalmente vêm em
   * ordem de content-stream (top→bottom). Usamos `Math.abs` para detectar
   * mudança em qualquer direção.
   *
   * NÃO ordenamos itens globalmente (perderia ordem de leitura em PDFs
   * multi-coluna). Confiamos no content-stream order do PDF.js.
   *
   * @private
   * @param {Array<object>} items - `textContent.items` do PDF.js
   * @param {number} [tolerance=4]
   * @returns {string} Texto com `\n` entre linhas
   */
  static _extractLinesFromTextContent(items, tolerance = LINE_TOLERANCE) {
    const lines = [];
    let currentLine = "";
    let lastY = null;

    for (const item of items) {
      if (!item || typeof item.str !== "string") continue;

      // Sinal explícito de EOL (item vazio com flag)
      if (item.str === "") {
        if (item.hasEOL && currentLine.trim().length > 0) {
          lines.push(currentLine.trim());
          currentLine = "";
        }
        continue;
      }

      const y = item.transform?.[5];
      const isNewLine =
        lastY !== null && typeof y === "number" && Math.abs(y - lastY) > tolerance;

      if (isNewLine) {
        if (currentLine.trim().length > 0) {
          lines.push(currentLine.trim());
        }
        currentLine = item.str;
      } else {
        currentLine += item.str;
      }

      if (typeof y === "number") lastY = y;
    }

    if (currentLine.trim().length > 0) {
      lines.push(currentLine.trim());
    }

    return lines.join("\n");
  }


  /* ==========================================================================
     NORMALIZAÇÃO DE TEXTO (privado)
     ========================================================================== */

  /**
   * Normaliza texto: line endings, espaços, blank lines.
   *
   * @private
   */
  static _normalizeText(text) {
    return text
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }


  /**
   * Remove frontmatter YAML (`--- ... ---`) do início de arquivos MD.
   * Só remove se estiver no INÍCIO do arquivo (padrão Jekyll/Hugo).
   *
   * @private
   */
  static _stripFrontmatter(text) {
    return text.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, "");
  }
}