# Agente RAG Offline — Assistente de IA Web Privado

> **O poder dos chats de IA com a segurança de um aplicativo local.**
> Analise contratos, relatórios e documentos sigilosos sem medo: tudo roda no seu navegador e **nenhum dado sai da sua máquina**.

- **Zero servidor:** sem backend, sem banco de dados externo e sem telemetria.
- **Isolamento real:** PDFs, perguntas e respostas ficam apenas na memória do seu dispositivo.
- **Offline-first:** após o carregamento inicial, você pode literalmente desligar a internet e continuar conversando com seus documentos.

---

## ✨ Destaques

- **🔒 Privacidade total** — zero envio de dados para servidores externos
- **📴 Offline-first** — PWA instalável, funciona sem rede após 1º uso
- **⚡ Dois motores de IA** — WebGPU (rápido) e CPU (universal)
- **📄 Upload de PDF/TXT/MD/JSON** — parsing 100% client-side
- **🔍 Busca BM25** — ranking estatístico com índice invertido
- **💬 Streaming em tempo real** — respostas token a token
- **🎨 3 temas** — Papel (claro), Obsidiana (escuro) e Aurora (premium com gradiente) + modo `auto` seguindo o SO
- **📱 Responsivo e acessível** — mobile, touch, teclado, leitor de tela
- **🧪 Modo consulta** — busca nos documentos sem carregar modelo de IA

---

## 🎯 Casos de uso

- **Análise de contratos** — "Quais são as obrigações de cada parte?", "Qual o prazo de rescisão?", "Há cláusula de confidencialidade?"
- **Revisão de relatórios** — "Resuma os pontos principais", "Quais os riscos mencionados?", "Compare com o trimestre anterior"
- **Políticas internas** — "Como funciona o processo de reembolso?", "Qual o prazo de férias?"
- **Documentos jurídicos** — "Quais são as partes?", "Qual a jurisdição?", "Há cláusula de arbitragem?"
- **Due diligence** — análise de múltiplos documentos com citações rastreáveis (source + page)

---

## 🚀 Quick Start

### Clonar do GitHub

```bash
git clone https://github.com/carlosfreires/agente-rag-offline.git
cd agente-rag-offline
```

Depois siga uma das opções abaixo.

### Rodar localmente

O sistema usa ES Modules e importmap — não funciona com `file://`. Use qualquer servidor HTTP estático:

```bash
# Python 3
python3 -m http.server 8000

# Node.js
npx serve .

# PHP
php -S localhost:8000
```

Abra `http://localhost:8000`. Pronto.

### Deploy em GitHub Pages

1. Crie um repositório (ou use o já clonado) e envie todos os arquivos:

   ```text
   .
   ├── index.html
   ├── manifest.json
   ├── sw.js
   ├── README.md
   ├── css/
   │   └── style.css
   ├── js/
   │   ├── app.js
   │   ├── documentParser.js
   │   ├── llmEngine.js
   │   ├── memory.js
   │   ├── models.js
   │   ├── pwa.js
   │   └── vectorStore.js
   ├── icons/
   │   └── favicon.svg
   └── data/
       └── default-rag.json
   ```

2. Em **Settings → Pages**, selecione `main` / `/ (root)`.
3. Acesse `https://<user>.github.io/<repo>/`.

> **Nota:** HTTPS é obrigatório para WebGPU e Service Worker. GitHub Pages já entrega HTTPS por padrão.

---

## 🎮 Como usar

### Primeiro acesso

1. A página abre com a base padrão (`data/default-rag.json`) já indexada — chunks descrevem o próprio app.
2. Um diálogo de consentimento pergunta como você quer usar a IA:
   - **GPU (WebGPU)** — recomendado (~1.1 GB de download, rápido)
   - **CPU (WASM)** — fallback universal (~360 MB, mais lento)
   - **Só consultar os documentos (sem IA)** — sem download, chat funciona só com BM25
3. Escolha → modelo carrega (barra de progresso no topo).
4. Pronto para conversar. Chips de sugestão aparecem acima do input.

### Subir seus documentos

1. Abra **⚙️ Configurar** (botão no topo).
2. **Base de Conhecimento:** clique ou arraste um arquivo (PDF, TXT, MD, JSON).
3. Status atualiza: `"contrato-locacao.pdf" — 24 blocos • 12 páginas`.
4. Faça perguntas sobre o conteúdo. Fontes consultadas aparecem num `<details>` colapsável (source + página + score).

### Exportar base indexada

1. Após indexar, clique em **Exportar base (.json)**.
2. Salve o arquivo como `data/default-rag.json` no seu repo.
3. Próxima visita → base carrega instantaneamente (network-first).

### Customizar persona

O campo **Persona e Regras do Agente** define o system prompt. Default é "analista de documentos" com instrução de responder exclusivamente pelo contexto. Alterações são persistidas em `localStorage` automaticamente (debounce 400ms).

### Trocar tema

O botão **🌓 Tema** no topbar cicla `auto → Papel → Obsidiana → Aurora → auto`. Escolhas são persistidas em `localStorage`. O `<meta name="theme-color">` do browser chrome (barra de endereço, status bar PWA) é sincronizado automaticamente — incluindo em `auto`, com listener para mudanças de preferência do SO.

---

## 🧠 Como funciona (RAG em 4 passos)

```text
Pergunta do usuário
       │
       ▼
┌──────────────────┐
│  1. Retrieval    │  BM25 sobre índice invertido → top-K chunks
│  vectorStore.js  │  (filtro minScore = 0.3)
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  2. Budget       │  Ajusta nº chunks + histórico para caber em
│  app.js          │  contextWindow - completion - safety margin
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  3. Augmentation │  chunks viram bloco <context> no user turn
│  llmEngine.js    │  history entra como pares user/assistant
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  4. Generation   │  WebLLM (WebGPU) ou Transformers.js (WASM)
│  llmEngine.js    │  → streaming token a token
└──────────────────┘
```

---

## 🏗 Arquitetura

### Módulos

| Módulo | Responsabilidade |
| :--- | :--- |
| `js/models.js` | Catálogo de modelos (runtime, tamanho, contextWindow, params). Detecção WebGPU. Lookup com erro explícito. |
| `js/memory.js` | `SessionMemory`: histórico com truncamento por tokens (não por turnos). Persistência em `localStorage` versionada. `estimateTokens` exportada (calibrada PT-BR ~3.5 chars/token). |
| `js/vectorStore.js` | BM25 com índice invertido (O(Q·avgPostings)). Dedup por hash FNV-1a + comprimento. Preserva metadados (source, page). `minScore` threshold. Query tokens deduplicados. |
| `js/documentParser.js` | PDF (por página, com quebras por coord Y), TXT, MD (strip frontmatter), JSON (array ou envelope). Cap 5MB / 100 páginas. Erros com `.code`. |
| `js/llmEngine.js` | Abstração sobre WebLLM (WebGPU) e Transformers.js (CPU). Validação de context window. Abort real. Retry de init. Streaming com `onToken`/`onDone`. |
| `js/app.js` | Orquestrador. Boot lazy, consent dialog, tema (4 valores), upload, chat, export, chips. Guard contra geração concorrente. |
| `js/pwa.js` | Registra `sw.js` com scope explícito. Detecta troca de controller (multi-tab safe) e recarrega. |

### Fluxo de boot

```text
index.html
    │
    ├─► app.js ─► validateSelectAgainstCatalog (drift check)
    │           ─► initTheme + initSystemPrompt (localStorage)
    │           ─► bindEventListeners
    │           ─► Promise.all:
    │                 • loadDefaultKnowledgeBase (fetch)
    │                 • detectWebGPU (2.5s timeout)
    │           ─► showConsentDialog
    │
    └─► pwa.js ─► navigator.serviceWorker.register('./sw.js', { scope: './' })
                ─► navigator.serviceWorker.addEventListener('controllerchange')
```

---

## 🧪 Decisões técnicas

### Por que BM25 e não embeddings?

BM25 é lexical puro, não detecta sinônimos. Trade-off consciente:
- **Sem dependência de modelo** — economiza ~50MB de download
- **Instantâneo** — busca em <5ms vs ~200ms com embeddings
- **Previsível** — determinístico, debug fácil
- **Suficiente para análise documental** — documentos compartilham vocabulário

Para casos onde sinônimos importam, considere adicionar termos equivalentes manualmente na base (`"pagamento / cobrança / fatura"` no mesmo chunk).

### Por que context window é validado no `app.js`?

O `llmEngine` recebe `chatHistory` já truncado por `memory.getHistoryForPrompt(budget)`. O budget é calculado em `app.js` porque é ele quem tem acesso a:
- `model.contextWindow` (do catálogo)
- `systemPrompt` (do DOM, editável)
- `contextChunks` (retornados do `vectorStore`)
- `userQuery` (do input)

Cada um desses pesa no orçamento total. Manter essa matemática no orquestrador (não no engine) mantém o engine agnóstico.

### Por que `<context>` no user turn (não no system)?

Modelos pequenos (1-2B) confundem instrução com fatos quando o contexto está no system. Padrão consolidado:

```text
system: persona
user:   <context>chunks</context>\n\nPergunta: query
```

Histórico anterior **não** recebe `<context>` — chunks antigos são obsoletos e inflariam o prompt.

### Por que dedup por hash full-text + comprimento?

Uploads repetidos ou re-indexações gerariam duplicatas. Detecção por prefixo de 120 chars falha (chunks compartilham intros). Usamos `dedupKey(text) = "${fnv1a(normalize(text))}:${normalize(text).length}"`. FNV-1a sozinho tem colisão ~1.16% para 10k chunks (birthday paradox); com comprimento normalizado, ~0.0018%. Chunks do mesmo texto sempre têm o mesmo comprimento normalizado, então dedup legítimo não é afetado.

### Por que consent dialog no boot?

Baixar 1.1 GB sem consentimento é hostil — e o modelo pode nem caber na GPU. O dialog dá controle real:
- **GPU** → teste de WebGPU, download sob demanda
- **CPU** → fallback universal, download menor
- **Skip** → modo consulta sem IA, zero download

### Por que 3 temas (Papel / Obsidiana / Aurora)?

Não é só "light + dark". Cada tema tem identidade visual própria:
- **Papel (light)** — editorial, airy, para uso diário em ambientes claros. Fundo off-white quente + azul refinado.
- **Obsidiana (dark)** — high-contrast, imersivo, para uso noturno/sessões longas. Near-black + azul elétrico.
- **Aurora** — premium, com gradiente radial de fundo (violeta topo, cyan bottom-right, pink left) + botão primário em gradient violeta + glow.
- **Auto** — resolve via `prefers-color-scheme` do SO (Papel ou Obsidiana).

O `<meta name="theme-color">` é sincronizado via JS (`updateThemeColor` em `app.js`) para o browser chrome refletir o tema ativo — incluindo em `auto`, com listener para mudanças de preferência do SO.

**Glassmorphism:** topbar, config panel, chat input e consent dialog usam `backdrop-filter: blur() + saturate()` — sutis em Papel/Obsidiana (fundo sólido), visíveis em Aurora (fundo em gradiente atravessando).

### Por que `'unsafe-inline'` no `script-src` da CSP?

O `<script type="importmap">` é **inline por especificação** (importmaps não suportam `src`). Sem `'unsafe-inline'` (ou hash/nonce), a CSP bloqueia o importmap → os bare specifiers `@mlc-ai/web-llm` e `@huggingface/transformers` não resolvem → motor de IA falha com `Failed to resolve module specifier`.

Alternativa (hashes SHA-256): quebra silenciosamente a cada edição de whitespace no importmap. Preferimos robustez neste contexto.

**Risco mitigado por outras diretivas:**
- `'unsafe-eval'` **não** está na CSP → `eval`/`new Function`/`setTimeout("s")` continuam bloqueados
- Código auditado: zero `innerHTML` com input do usuário (usa `textContent`/`createElement` em todo o app)
- `object-src`, `frame-src` em `'none'`; `base-uri` em `'self'`

### Por que `controllerchange` no `pwa.js` (não `updatefound`)?

A versão inicial usava `reg.addEventListener("updatefound")` + `statechange` na **registration**. Esses eventos são por-registration — só disparam na aba que detectou a atualização. Em multi-tab (2 abas abertas do app):

- Tab A (checou primeiro) detecta v2 → reload ✓
- Tab B continua servindo v1 (cache antigo) até reload manual ✗

Trocamos por `controllerchange` em `navigator.serviceWorker`. Quando v2 ativa (via `skipWaiting()` + `clients.claim()` em `sw.js`), `controllerchange` dispara em **todas** as abas que estavam sob v1. Todas recarregam.

Guard `hadController` (capturado antes do `load`) distingue 1ª visita (`controllerchange` null → v1, **não** recarrega) de update (v1 → v2, recarrega).

### Por que cache namespacing (`rag-agent-*`) no `sw.js`?

`caches.keys()` retorna todas as caches da **origem**, não apenas as deste SW. Em GitHub Pages, vários project pages dividem `user.github.io` — um SW de outro app poderia ser afetado.

A versão inicial filtrava com `!k.endsWith(CACHE_VERSION)` — que **deletava caches de outros PWAs na mesma origem**. Fix:

```js
const CACHE_NAMESPACE = "rag-agent";
const CACHE_SHELL = `${CACHE_NAMESPACE}-shell-${CACHE_VERSION}`;
const CACHE_RUNTIME = `${CACHE_NAMESPACE}-runtime-${CACHE_VERSION}`;
```

E o `activate` filtra por prefixo (`startsWith("rag-agent-")`) + legacy unprefixed one-time (`shell-*`, `runtime-*` da migração v1/v2 → v3). Caches de outros apps são preservados.

### Por que `btnClearChat` é desabilitado durante geração?

Cenário sem o guard: usuário pergunta → streaming ativo → clica "Limpar Chat" → `memory.clear()` + `innerHTML = ""` (bubble some do DOM) → streaming continua no bubble detached → geração termina → `memory.addTurn()` re-adiciona o turno ao memory limpo.

Resultado: usuário limpou, viu "Histórico limpo", mas `memory` tem o turno recente. Próximo reload restaura o turno "fantasma".

`setGeneratingState` também desabilita `btnClearChat` e `btnLoadModel`. Defesa em profundidade complementar ao guard em `llmEngine.init`.

### Por que `do_sample = temperature > 0`?

Modelos atuais (temp 0.3) têm `do_sample: true` — comportamento de sampling normal. Se um modelo futuro usar temp 0 (greedy), `do_sample: true` é UB em algumas libs de sampling (divisão por zero). `do_sample = params.temperature > 0` torna a intenção explícita e cobre ambos os casos.

### Por que `HISTORY_ROLES` exclui `system`?

`chatHistory` do `memory.js` só produz user/assistant. Se um caller passasse `system` no histórico (misuse), geraria 2 mensagens `system` no prompt → quebra chat templates de Llama/Gemma. `HISTORY_ROLES = new Set(["user", "assistant"])` filtra silenciosamente misuses.

### Por que query tokens deduplicados no BM25?

`for (const qTerm of uniqueQueryTokens)` — cada termo único da query é processado **uma vez**. Antes, `query = "contrato contrato"` somava a contribuição de "contrato" 2×, inflando o score de chunks que casavam com "contrato". A fórmula BM25 (`Σ_{t ∈ q}`) usa notação de conjunto — cada termo único conta uma vez.

---

## 📱 PWA / Offline

### Instalar

- **Chrome desktop:** ícone "Instalar" na barra de endereço
- **Chrome Android:** menu ⋮ → "Adicionar à tela inicial"
- **Safari iOS:** Compartilhar → "Adicionar à Tela de Início"

### O que funciona offline

- ✅ App shell (HTML/CSS/JS) — precached em `rag-agent-shell-vN`
- ✅ `default-rag.json` — network-first, cached em `rag-agent-runtime-vN` após 1º fetch
- ✅ Documentos já indexados — em memória RAM (perdidos ao reload, mas reindexados via `default-rag.json`)
- ✅ PDF.js (após 1º uso) — cached em `rag-agent-runtime-vN`
- ✅ WebLLM/Transformers.js scripts (após 1º uso) — cached em `rag-agent-runtime-vN`
- ✅ Modelos carregados — WebLLM/TJS usam **Cache API interna própria** (não passa pelo SW)
- ❌ Novos modelos não carregados — precisa rede
- ❌ Novos uploads de PDF que dependam de PDF.js ainda não cached (raro)

### Atualizar após deploy

O SW só invalida cache quando `CACHE_VERSION` muda em `sw.js`:

```js
const CACHE_NAMESPACE = "rag-agent";
const CACHE_VERSION = "v4"; // v3 → v4 (redesign de temas); bump a cada
                            // deploy que altere o SHELL_ASSETS
```

**Fluxo completo:**
1. Browser detecta novo `sw.js` (byte-diff) no fetch
2. `install` → precacha shell novo em `rag-agent-shell-vN+1`
3. `skipWaiting()` → ativa imediatamente
4. `activate` → apaga versões antigas do namespace (`rag-agent-*`) + legacy one-time (`shell-*`, `runtime-*`); `clients.claim()`
5. `controllerchange` dispara em **todas** as abas → `pwa.js` recarrega

**Nota:** os modelos baixados (~360 MB CPU ou ~1.1 GB GPU) **não são re-baixados** em bumps de versão. São armazenados em Cache API interna do WebLLM/TJS, não tocada pelo SW. Confirmado por `NEVER_CACHE_PATTERNS` (`/huggingface\.co/`, `/\.hf\.co/`).

### Ícones PNG (opcional, recomendado para Android)

O manifest usa SVG (`icons/favicon.svg`). Chrome desktop e iOS aceitam SVG sem problemas. Para o install prompt do Android Chrome ser mais robusto, adicione PNGs 192 e 512:

1. Gere PNGs em [realfavicongenerator.net](https://realfavicongenerator.net/) ou [maskable.app](https://maskable.app/) (a partir do SVG).
2. Salve como `icons/icon-192.png` e `icons/icon-512.png`.
3. Atualize `manifest.json`:

   ```json
   "icons": [
     { "src": "icons/favicon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any maskable" },
     { "src": "icons/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
     { "src": "icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
     { "src": "icons/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
   ]
   ```

---

## 🌐 Compatibilidade

| Navegador | WebGPU | CPU (WASM) | PWA (SW) |
| :--- | :---: | :---: | :---: |
| Chrome / Edge / Brave (recentes) | ✅ | ✅ | ✅ |
| Firefox 141+ | ✅ (com flag) | ✅ | ✅ |
| Safari 17+ | ⚠️ (parcial) | ✅ | ✅ |
| Safari iOS 16+ | ❌ | ✅ | ✅ |
| Chrome Android | ✅ (recente) | ✅ | ✅ |

**Recomendado:** Chrome, Edge ou Brave atuais no desktop.

---

## 🔐 Segurança

- **CSP restritiva** em `index.html`:
  - `default-src 'self'` — só nossa origem
  - `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'` + 6 CDNs fixos (ver §Decisões para o porquê de `'unsafe-inline'`)
  - `object-src 'none'`, `frame-src 'none'`, `base-uri 'self'`
  - `connect-src` — só Hugging Face + CDNs
- **Importmap versionado** — `@mlc-ai/web-llm@0.2.79`, `@huggingface/transformers@3.0.2` (sem drift de supply-chain)
- **Sem `eval()`**, sem `new Function()`, sem `innerHTML` com dados do usuário
- **Referrer policy:** `no-referrer` — não vaza URL de origem para Hugging Face
- **Zero exfiltração** — todo processamento é local; `fetch` só para CDNs fixos e Hugging Face

**Antes do deploy em produção**, adicione `integrity="sha384-<hash>"` no `<script>` do PDF.js em `index.html`. Hash oficial em [cdnjs.com/libraries/pdf.js/3.11.174](https://cdnjs.com/libraries/pdf.js/3.11.174).

---

## 🧩 Estrutura de arquivos

```text
.
├── index.html              # Entry point (PWA-ready, CSP restritiva)
├── manifest.json           # PWA manifest
├── sw.js                   # Service Worker (offline + cache namespaced)
├── README.md               # Este arquivo
├── css/
│   └── style.css           # Mobile-first, 3 temas (Papel/Obsidiana/Aurora), glass, a11y
├── js/
│   ├── app.js              # Orquestrador
│   ├── documentParser.js   # PDF/TXT/MD/JSON → chunks
│   ├── llmEngine.js        # WebGPU + CPU abstractions
│   ├── memory.js           # SessionMemory (token-truncated)
│   ├── models.js           # Catálogo central de modelos
│   ├── pwa.js              # SW registration (multi-tab safe)
│   └── vectorStore.js      # BM25 + inverted index
├── icons/
│   └── favicon.svg         # Ícone PWA (SVG; PNGs opcionais)
└── data/
    └── default-rag.json    # Base de exemplo (docs do próprio app)
```

---

## 🚧 Limitações conhecidas

- **Modelos 1-2B podem alucinar** mesmo com contexto fornecido — o system prompt reforça "use APENAS o contexto", mas não elimina o risco.
- **BM25 é lexical** — não detecta sinônimos (considere adicionar variantes no texto do chunk).
- **PDFs escaneados** (só imagem) não têm texto extraível — precisam de OCR prévio (Tesseract.js seria próximo passo).
- **Context window curto** — Qwen 1.5B e Llama 1B são compilados em 4K tokens pelo WebLLM (Gemma 2 2B: 8K). Histórico truncado automaticamente.
- **Multi-coluna em PDF** — heurística por coordenada Y funciona para single-column; multi-coluna pode embaralhar.
- **`backdrop-filter`** — em navegadores muito antigos (Safari < 15), o efeito glassmorphism degrada para fundo sólido. Funcionalidade não é afetada.

---

## 📜 Licença

- **Código:** MIT.
- **Modelos:** cada um tem sua própria licença — ver `js/models.js` (campo `license`).

---

## 🙏 Créditos

- **WebLLM** — MLC AI
- **Transformers.js** — Hugging Face
- **PDF.js** — Mozilla
- **Okapi BM25** — Robertson & Zaragoza (2009)