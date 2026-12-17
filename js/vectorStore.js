/**
 * js/vectorStore.js — Motor de busca lexical BM25 com índice invertido.
 * ============================================================================
 *
 * RESPONSABILIDADES:
 *   • Indexar chunks de texto (tokenização + TF + IDF + índice invertido).
 *   • Recuperar top-K chunks relevantes para uma query via Okapi BM25.
 *   • Preservar metadados dos chunks (source, page, etc.) para a UI.
 *   • Deduplicar chunks idênticos no momento do indexing.
 *
 * CONTRATO COM O RESTO DO APP:
 *   • `setDocuments(chunks)` — chamado pelo app.js após `DocumentParser.parseFile`.
 *     Retorna `{ accepted, deduplicated }`. Chunks precisam ter `text: string`
 *     (obrigatório, não apenas whitespace); `id` e qualquer outro campo
 *     (source, page, ...) são preservados e devolvidos em `search`.
 *   • `search(query, topK=3, minScore=0.3)` — chamado pelo app.js a cada pergunta.
 *     Retorna array de `{ id, text, ...metadata, score, scoreNormalized }`
 *     ordenado por score decrescente. `scoreNormalized` é SEMPRE numérico
 *     (0 quando não há maxScore positivo). Se nenhum resultado passar por
 *     `minScore`, retorna `[]`.
 *   • `chunks` (propriedade pública) — app.js lê `.length` para o doc-status.
 *   • `getStats()` — painel de diagnóstico / debugging.
 *   • `clear()` — limpa todo o índice (usado antes de re-indexar).
 *
 * DECISÕES DE DESIGN:
 *
 *   1) ÍNDICE INVERTIDO (Map<term, Array<{chunkIdx, tf}>>).
 *      Search vira O(Q · avgPostings) em vez de O(N · Q). Para KB de 5k
 *      chunks e query de 5 termos, passa de ~25k ops para ~500 ops
 *      (~50x mais rápido). Mantém o custo de memory linear no total de
 *      termos indexados (~O(N · avgTermsPerChunk)).
 *
 *   2) `minScore` ABSOLUTO com default 0.3.
 *      BM25 produz scores não-calibrados (dependentes do corpus): um
 *      match perfeito em 5-chunk corpus pode ter score 3, num 500-chunk
 *      corpus pode ter 12. Portanto `minScore` absoluto é uma heurística,
 *      não uma garantia. Default 0.3 = "filtra só o ruído óbvio"
 *      (chunks que casam apenas em 1 termo comum). O app.js pode subir
 *      para 0.5–1.0 se quiser mais precisão (menos alucinação).
 *      ATENÇÃO: chamadas legadas `search(q, 3)` agora aplicam o filtro
 *      0.3 (antes era `> 0`). Mudança intencional: elimina o caso em que
 *      um chunk com score 0.05 (praticamente ruído) virava "fonte".
 *
 *   3) `scoreNormalized` = score / maxScore (dentro da query).
 *      NÃO é comparável entre queries diferentes — "100%" num query fácil
 *      não significa mais relevante que "80%" num query difícil. Serve
 *      para o app.js renderizar a barra de relevância relativa (0–100%)
 *      ou esconder o número e mostrar só "top 3". O score absoluto também
 *      é exposto (útil para debugging e tuning).
 *
 *   4) DEDUP POR CHAVE (hash FNV-1a + comprimento normalizado).
 *      Normalização = lowercase + remove diacríticos + colapsa whitespace
 *      + trim. Duas chunks que normalizam para o mesmo texto são
 *      deduplicadas (fica a primeira). Detecta: re-upload do mesmo
 *      arquivo, PDFs com conteúdo idêntico, chunks com espaços/case
 *      diferentes mas mesma informação. NÃO detecta: paráfrases (isso
 *      exigiria embedding).
 *      Hash sozinho (FNV-1a 32-bit) tem colisão ~1.16% para 10k chunks
 *      (birthday paradox). Combinar com o comprimento normalizado
 *      (`"${hash}:${normalized.length}"`) reduz a ~0.0018% — duas
 *      chunks diferentes com mesmo hash E mesmo comprimento é
 *      astronomicamente improvável. Duas chunks do MESMO texto sempre
 *      têm o mesmo comprimento normalizado (a normalização é
 *      determinística), então dedup legítimo não é afetado.
 *
 *   5) TOKENIZAÇÃO PRESERVA SIGLAS E NÚMEROS.
 *      `word.length >= 2` (antes era `> 2`) mantém "IA", "TI", "RH",
 *      "SP", "10", "50", "2024" — termos valiosos em contratos e
 *      relatórios. Filtra só stopwords (via STOPWORDS_PT) e single-chars
 *      (que são quase sempre stopwords mesmo: "a", "e", "o").
 *
 *   6) `avgDocLength === 0` → search retorna [] explicitamente.
 *      Antes: `|| 1` silenciava o erro (dividia por 1 sem avisar). Agora:
 *      early return. Comportamento idêntico em produção (chunks vazios
 *      já retornavam []), mas o código é explícito sobre o invariante.
 *
 *   7) METADADOS SÃO PRESERVADOS.
 *      `setDocuments` usa spread `{ ...chunk, tokens, termFreqs, length }`
 *      em vez de reconstruir manualmente. Qualquer campo do chunk original
 *      (source, page, category, ...) sobrevive. `search` remove apenas
 *      os campos INTERNOS (tokens/termFreqs/length) e devolve o resto.
 *
 *   8) IMUTABILIDADE NA SAÍDA.
 *      `search` retorna objetos NOVOS (destructuring + spread). Caller
 *      pode mutar o resultado sem afetar o estado interno do store.
 *
 *   9) FILTRO DE CHUNKS WHITESPACE-ONLY.
 *      `chunk.text.trim().length === 0` rejeita `""` e `"   "`. Antes,
 *      um chunk whitespace-only era aceito com `tokens: []`, `length: 0`,
 *      e skewava `avgDocLength` para baixo (afetando o denominador BM25
 *      de TODOS os chunks reais). Para input do DocumentParser (já
 *      trimado), diferença zero — defense in depth contra chamadas
 *      diretas à API pública.
 *
 *  10) QUERY TOKENS DEDUPLICADOS.
 *      `for (const qTerm of new Set(queryTokens))` — cada termo único
 *      da query é processado UMA vez. Antes, `query = "contrato contrato"`
 *      somava a contribuição de "contrato" 2×, inflando o score de
 *      chunks que casavam com "contrato". A fórmula BM25 (Σ_{t ∈ q})
 *      usa notação de conjunto — cada termo único conta uma vez.
 *
 * REFERÊNCIAS:
 *   • Okapi BM25: https://en.wikipedia.org/wiki/Okapi_BM25
 *   • FNV-1a:     http://www.isthe.com/chongo/tech/comp/fnv/
 * ============================================================================
 */


/* ============================================================================
   STOPWORDS PT-BR
   ----------------------------------------------------------------------------
   Mantidas do código original — são funcionais. Se um dia quisermos
   expandir, o lugar é aqui (mas cuidado: stopwords agressivas prejudicam
   contratos e documentos onde palavras curtas carregam peso, ex: "pix",
   "cpf", "cep", "art.").
   ============================================================================ */
const STOPWORDS_PT = new Set([
  'a', 'o', 'e', 'de', 'do', 'da', 'em', 'um', 'uma', 'para', 'com', 'nao',
  'que', 'os', 'as', 'dos', 'das', 'por', 'como', 'se', 'na', 'no', 'nas',
  'nos', 'ao', 'aos', 'ou', 'mas', 'foi', 'ser', 'sao', 'tem', 'sua', 'seu',
  'suas', 'seus', 'isso', 'isto', 'este', 'esta', 'esse', 'essa', 'qual', 'quais'
]);


/* ============================================================================
   HASHING PARA DEDUP (FNV-1a 32-bit + normalização)
   ============================================================================ */

/**
 * FNV-1a hash de 32 bits (unsigned).
 * Determinístico, rápido (~1M ops/sec em JS moderno), distribuição uniforme.
 *
 * @param {string} str
 * @returns {number} unsigned 32-bit
 */
function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Normaliza texto para dedup: lowercase, sem acentos, espaços colapsados.
 * Duas chunks que normalizam para o mesmo texto são consideradas duplicatas.
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeForDedup(text) {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Chave de deduplicação = `<hash>:<comprimento normalizado>`.
 *
 * Combina FNV-1a 32-bit com o comprimento do texto normalizado para
 * reduzir a probabilidade de colisão a níveis negligenciáveis:
 *   • FNV-1a sozinho: ~1.16% para 10k chunks (birthday paradox)
 *   • + comprimento:  ~0.0018% para 10k chunks de ~650 chars
 *
 * Duas chunks do MESMO texto sempre têm o mesmo comprimento normalizado
 * (a normalização é determinística), então dedup legítimo não é afetado.
 *
 * @param {string} text
 * @returns {string}
 */
function dedupKey(text) {
  const normalized = normalizeForDedup(text);
  return `${fnv1a(normalized)}:${normalized.length}`;
}


/* ============================================================================
   CLASSE PRINCIPAL
   ============================================================================ */

export class LocalVectorStore {
  /**
   * @param {number} [k1=1.5] - Parâmetro BM25 de saturação de TF
   * @param {number} [b=0.75]  - Parâmetro BM25 de normalização por comprimento
   */
  constructor(k1 = 1.5, b = 0.75) {
    this.k1 = k1;
    this.b = b;

    /** @type {Array<{id?: any, text: string, tokens: string[], termFreqs: Map<string,number>, length: number, [key: string]: any}>} */
    this.chunks = [];

    /** @type {number} Comprimento médio dos documentos (em tokens) */
    this.avgDocLength = 0;

    /** @type {Map<string, number>} term → IDF */
    this.idf = new Map();

    /** @type {Map<string, Array<{chunkIdx: number, tf: number}>>} term → postings */
    this.invertedIndex = new Map();
  }


  /* ==========================================================================
     CICLO DE VIDA
     ========================================================================== */

  /**
   * Limpa todo o índice. Pode ser chamado a qualquer momento; o próximo
   * `setDocuments` reconstrói. Também chamado internamente no início de
   * `setDocuments` (re-index é sempre full rebuild).
   */
  clear() {
    this.chunks = [];
    this.avgDocLength = 0;
    this.idf.clear();
    this.invertedIndex.clear();
  }


  /**
   * Indexa um array de chunks.
   *
   * Fluxo:
   *   1. Limpa o índice anterior.
   *   2. Filtra chunks inválidos (sem `text`, não-string, ou whitespace-only).
   *   3. Deduplica por chave (hash + comprimento normalizado).
   *   4. Tokeniza cada chunk, computa termFreqs.
   *   5. Calcula avgDocLength, IDF e índice invertido.
   *
   * @param {Array<{id?: any, text: string, [key: string]: any}>} chunks
   * @returns {{ accepted: number, deduplicated: number }}
   *   `accepted`      — nº de chunks efetivamente indexados
   *   `deduplicated`  — nº de duplicatas removidas
   */
  setDocuments(chunks) {
    this.clear();

    if (!Array.isArray(chunks) || chunks.length === 0) {
      return { accepted: 0, deduplicated: 0 };
    }

    // 1) Filtra inválidos + dedup por chave
    const seenKeys = new Set();
    const accepted = [];
    let deduplicated = 0;

    for (const chunk of chunks) {
      if (
        !chunk ||
        typeof chunk.text !== 'string' ||
        chunk.text.trim().length === 0
      ) {
        continue;
      }

      const key = dedupKey(chunk.text);
      if (seenKeys.has(key)) {
        deduplicated++;
        continue;
      }
      seenKeys.add(key);
      accepted.push(chunk);
    }

    // 2) Tokeniza e enriquece
    this.chunks = accepted.map((chunk) => {
      const tokens = this.tokenize(chunk.text);
      const termFreqs = new Map();
      for (const t of tokens) {
        termFreqs.set(t, (termFreqs.get(t) || 0) + 1);
      }
      return {
        ...chunk,        // preserva id, source, page, category, ...
        tokens,
        termFreqs,
        length: tokens.length
      };
    });

    // 3) Comprimento médio
    const totalLength = this.chunks.reduce((sum, c) => sum + c.length, 0);
    this.avgDocLength = this.chunks.length > 0 ? totalLength / this.chunks.length : 0;

    // 4) IDF e índice invertido
    this._computeIDF();
    this._buildInvertedIndex();

    return { accepted: this.chunks.length, deduplicated };
  }


  /* ==========================================================================
     INDEXAÇÃO (privado)
     ========================================================================== */

  /**
   * Calcula IDF para todos os termos do corpus (Okapi BM25).
   *
   * IDF(t) = ln(1 + (N - df + 0.5) / (df + 0.5))
   *
   * Sempre > 0 para termos presentes no corpus (df ≤ N).
   *
   * @private
   */
  _computeIDF() {
    this.idf.clear();
    const N = this.chunks.length;
    if (N === 0) return;

    // Document frequency: nº de docs que contêm o termo (não frequência total)
    const docFreq = new Map();
    for (const chunk of this.chunks) {
      const uniqueTerms = new Set(chunk.tokens);
      for (const term of uniqueTerms) {
        docFreq.set(term, (docFreq.get(term) || 0) + 1);
      }
    }

    for (const [term, df] of docFreq.entries()) {
      const idfScore = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      this.idf.set(term, idfScore);
    }
  }


  /**
   * Constrói o índice invertido: term → lista de (chunkIdx, tf).
   * Iteração in-place para manter custo linear no total de postings.
   *
   * @private
   */
  _buildInvertedIndex() {
    this.invertedIndex.clear();

    for (let chunkIdx = 0; chunkIdx < this.chunks.length; chunkIdx++) {
      const chunk = this.chunks[chunkIdx];
      for (const [term, tf] of chunk.termFreqs.entries()) {
        let postings = this.invertedIndex.get(term);
        if (!postings) {
          postings = [];
          this.invertedIndex.set(term, postings);
        }
        postings.push({ chunkIdx, tf });
      }
    }
  }


  /* ==========================================================================
     TOKENIZAÇÃO
     ========================================================================== */

  /**
   * Tokeniza texto para indexação/busca.
   *
   * Pipeline:
   *   1. lowercase
   *   2. NFD decompose + remove combining marks (tira acentos)
   *   3. substitui pontuação por espaço
   *   4. split por whitespace
   *   5. filtra tokens muito curtos + stopwords
   *
   * `length >= 2` (era `> 2`) preserva siglas (IA, TI, RH, SP) e números
   * (10, 50, 2024). Single-chars continuam filtrados (são stopwords ou
   * ruído).
   *
   * @param {string} text
   * @returns {string[]}
   */
  tokenize(text) {
    return text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter(word => word.length >= 2 && !STOPWORDS_PT.has(word));
  }


  /* ==========================================================================
     BUSCA (BM25 com índice invertido)
     ========================================================================== */

  /**
   * Retorna os top-K chunks mais relevantes para a query.
   *
   * Algoritmo (Okapi BM25):
   *   score(d, q) = Σ_{t ∈ q} IDF(t) · [tf(t,d) · (k1+1)] / [tf(t,d) + k1 · (1 - b + b·|d|/avgdl)]
   *
   * Implementação via índice invertido:
   *   Para cada termo ÚNICO t na query (dedup via Set):
   *     - Recupera postings (chunks que contêm t + tf)
   *     - Soma contribuição de t ao score de cada chunk
   *   Depois:
   *     - Filtra por minScore
   *     - Ordena por score desc
   *     - Corta em topK
   *     - Normaliza scores (0–1, relativo ao máximo DESTA query)
   *
   * @param {string} query
   * @param {number} [topK=3]           - Número máximo de resultados.
   *                                       Deve ser número finito > 0.
   * @param {number} [minScore=0.3]     - Threshold absoluto de score BM25.
   *                                       Default 0.3 filtra ruído óbvio
   *                                       (chunks que casam em 1 termo comum
   *                                       com tf baixo). Suba para 0.5–1.0
   *                                       se quiser mais precisão. Use 0
   *                                       para desabilitar (comportamento
   *                                       legado: qualquer score > 0 passa).
   * @returns {Array<{id?: any, text: string, score: number, scoreNormalized: number, [key: string]: any}>}
   *   Array vazio se: query vazia, KB vazia, nenhum termo da query
   *   indexado, ou nenhum resultado acima de minScore.
   *   `scoreNormalized` é SEMPRE numérico (0 quando não há maxScore
   *   positivo — garante shape estável para o consumidor).
   */
  search(query, topK = 3, minScore = 0.3) {
    // Guards de entrada
    if (typeof query !== 'string' || query.length === 0) return [];
    if (
      typeof topK !== 'number' ||
      !Number.isFinite(topK) ||
      topK <= 0
    ) {
      return [];
    }
    if (this.chunks.length === 0) return [];
    if (this.avgDocLength === 0) return []; // invariante: sem docs válidos

    // minScore: sanitiza valores inválidos/negativos
    if (
      typeof minScore !== 'number' ||
      !Number.isFinite(minScore) ||
      minScore < 0
    ) {
      minScore = 0;
    }

    const queryTokens = this.tokenize(query);
    if (queryTokens.length === 0) return [];

    // Deduplica query tokens — cada termo único contribui UMA vez (BM25
    // padrão: Σ_{t ∈ q} com notação de conjunto, não multiplicidade).
    // Sem isso, `query = "contrato contrato"` inflava o score de chunks
    // que casavam com "contrato".
    const uniqueQueryTokens = new Set(queryTokens);

    // Acumula scores por chunk via índice invertido
    /** @type {Map<number, number>} chunkIdx → score */
    const scoreByChunkIdx = new Map();

    for (const qTerm of uniqueQueryTokens) {
      const postings = this.invertedIndex.get(qTerm);
      if (!postings) continue; // termo não existe no corpus

      const idf = this.idf.get(qTerm);
      if (idf === undefined) continue; // seguro contra estados inconsistentes

      for (const { chunkIdx, tf } of postings) {
        const chunk = this.chunks[chunkIdx];
        const denom =
          tf + this.k1 * (1 - this.b + this.b * chunk.length / this.avgDocLength);
        const contribution = idf * (tf * (this.k1 + 1)) / denom;

        const prev = scoreByChunkIdx.get(chunkIdx) || 0;
        scoreByChunkIdx.set(chunkIdx, prev + contribution);
      }
    }

    // Monta resultados (sem campos internos, preservando metadados)
    const results = [];
    for (const [chunkIdx, score] of scoreByChunkIdx.entries()) {
      if (score < minScore) continue;

      const chunk = this.chunks[chunkIdx];
      // Remove campos internos; mantém id, text, source, page, ...
      const { tokens, termFreqs, length, ...cleanChunk } = chunk;
      results.push({ ...cleanChunk, score });
    }

    // Ordena e corta
    results.sort((a, b) => b.score - a.score);
    const top = results.slice(0, topK);

    // Normaliza (0–1, relativo ao máximo DESTA query).
    // Sempre setado — consumidor pode confiar em `scoreNormalized` como
    // número (0 quando não há maxScore positivo; evita `undefined` no
    // objeto quando `minScore=0` e o único resultado tem score 0).
    if (top.length > 0) {
      const maxScore = top[0].score;
      for (const r of top) {
        r.scoreNormalized = maxScore > 0 ? r.score / maxScore : 0;
      }
    }

    return top;
  }


  /* ==========================================================================
     DIAGNÓSTICO
     ========================================================================== */

  /**
   * Estatísticas do índice (para painel de diagnóstico / debugging).
   *
   * @returns {{
   *   totalChunks: number,
   *   vocabularySize: number,
   *   invertedIndexPostings: number,
   *   avgDocLength: number,
   *   totalTerms: number,
   *   totalCharacters: number
   * }}
   */
  getStats() {
    let postingsCount = 0;
    for (const arr of this.invertedIndex.values()) {
      postingsCount += arr.length;
    }

    return {
      totalChunks: this.chunks.length,
      vocabularySize: this.idf.size,
      invertedIndexPostings: postingsCount,
      avgDocLength: Math.round(this.avgDocLength * 100) / 100,
      totalTerms: this.chunks.reduce((s, c) => s + c.length, 0),
      totalCharacters: this.chunks.reduce((s, c) => s + c.text.length, 0)
    };
  }
}