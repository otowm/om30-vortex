// ==UserScript==
// @name         Vortex — rascunho persistente e offline
// @namespace    otowm.vortex
// @version      1.8.8
// @homepageURL  https://github.com/otowm/om30-vortex
// @updateURL    https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-rascunho-offline.user.js
// @downloadURL  https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-rascunho-offline.user.js
// @description  Guarda e retoma rascunhos da Nova Visita, já escolhe o Relatório de Atendimento Técnico - Saúde, recupera unidades offline, busca e corrige a rolagem da lista de unidades no toque, mostra as fotos por "Ver fotos" e confirma antes de excluir, permite assinar na horizontal, mostra apontamentos pendentes, guarda no aparelho uma base das visitas, apontamentos e resoluções (Histórico abre na hora), mostra o histórico da unidade na Nova Visita com ação de resolver apontamentos e tira fotos da câmera em alta resolução. Permite escolher o horário de início, abre o Novo Agendamento em modal, prepara o offline e direciona o login para o cliente.
// @match        https://vortexom30.replit.app/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const VERSAO = '1.8.8';

  // ── 0. /login → /acesso/<cliente> ────────────────────────────────────────
  // Usuários de cliente não conseguem entrar pelo /login (só o admin da
  // plataforma), mas o app instalado abre em "/" e manda para /login quando a
  // sessão cai, ao sair e ao abrir sem sessão. /login?master mantém o login
  // de administrador acessível.
  const CLIENTE_PADRAO = 'guaruja';
  const ULTIMO_CLIENTE = 'vxUltimoCliente_v1';

  function slugCliente() {
    try {
      const salvo = localStorage.getItem(ULTIMO_CLIENTE);
      if (salvo) return salvo;
      const sessao = JSON.parse(localStorage.getItem('vt_offline_session') || 'null');
      if (sessao?.session?.clienteSlug) return sessao.session.clienteSlug;
    } catch { /* usa o padrão */ }
    return CLIENTE_PADRAO;
  }

  function lembrarCliente() {
    const m = location.pathname.match(/^\/acesso\/([a-z0-9-]+)\/?$/);
    if (m) try { localStorage.setItem(ULTIMO_CLIENTE, m[1]); } catch { /* nada a fazer */ }
  }

  function ehLoginBloqueado(url) {
    const u = new URL(url, location.href);
    return u.origin === location.origin && u.pathname.replace(/\/$/, '') === '/login' && !u.searchParams.has('master');
  }

  function irParaAcesso() {
    location.replace('/acesso/' + encodeURIComponent(slugCliente()));
  }

  if (ehLoginBloqueado(location.href)) { irParaAcesso(); return; }
  lembrarCliente();

  for (const metodo of ['pushState', 'replaceState']) {
    const original = history[metodo];
    history[metodo] = function (estado, titulo, url) {
      if (url != null && ehLoginBloqueado(String(url))) { irParaAcesso(); return; }
      const r = original.apply(this, arguments);
      lembrarCliente();
      mudouRota();
      return r;
    };
  }
  window.addEventListener('popstate', () => {
    if (ehLoginBloqueado(location.href)) irParaAcesso();
    else mudouRota();
  });

  // ── Rascunhos e bases do app ──────────────────────────────────────────────
  const CHAVE = 'novaVisitaDraft_v1';
  const LEGADO = 'vxRascunhoPersistente_v1';
  const PENDENTES = 'vxApontamentosPendentes_v1';
  const ATIVO = 'vt_active_cliente_id';
  const DIA = 86400000;
  const ss = window.sessionStorage;
  const ls = window.localStorage;
  const proto = Storage.prototype;
  const { setItem, getItem, removeItem, clear } = proto;
  const idb = window.IDBObjectStore?.prototype;
  const { put: putNativo, delete: apagarNativo, clear: limparNativo } = idb || {};
  let congelado = false;
  let capturado = null;
  let revisaoAtual = 0;
  let versaoLista = 0;
  const encerrados = new Set();
  // A fila de put do app pode terminar depois da troca de rota. Até uma
  // retomada explícita, a ficha arquivada não pode voltar a ser a ativa.
  const arquivadosNestaAba = new Set();

  function lerJson(storage, chave) {
    try { return JSON.parse(getItem.call(storage, chave)); } catch { return null; }
  }

  function lerAtivo() {
    try { return getItem.call(ls, ATIVO); } catch { return null; }
  }

  const escopoRascunho = (usuario) => usuario?.clienteId || lerAtivo() || '__all__';
  const chaveApp = (userId, escopo) => userId + '|' + escopo;
  const naVisita = () => /^\/nova-visita\/?$/.test(location.pathname);
  const emRascunhos = () => location.pathname === '/' && new URLSearchParams(location.search).get('vx_rascunhos') === '1';
  const dataSalva = (d) => Date.parse(d?.salvoEm) || d?.inicioMs || 0;

  function lerRascunho() {
    const usuario = usuarioAtual();
    if (!usuario) return null;
    const sessao = lerSessao();
    const pertence = (d) => d && String(d.userId) === String(usuario.id) &&
      (!d.clienteScope || d.clienteScope === escopoRascunho(usuario));
    if (pertence(capturado) && (!pertence(sessao) || dataSalva(capturado) >= dataSalva(sessao))) return capturado;
    return pertence(sessao) ? sessao : null;
  }

  let jsonSessao;
  let rascunhoSessao;
  function lerSessao() {
    try {
      const json = getItem.call(ss, CHAVE);
      if (json !== jsonSessao) {
        rascunhoSessao = JSON.parse(json);
        jsonSessao = json;
      }
      return rascunhoSessao;
    } catch { return null; }
  }

  function gravarSessao(registro) {
    if (registro) {
      try { setItem.call(ss, CHAVE, JSON.stringify(registro)); return; } catch { /* IDB conserva a ficha inteira */ }
    }
    removeItem.call(ss, CHAVE);
  }

  proto.setItem = function (chave, valor) {
    const rascunho = this === ss && chave === CHAVE;
    if (rascunho && congelado) return;
    if (rascunho && arquivadosNestaAba.size) {
      try {
        if (arquivadosNestaAba.has(JSON.parse(valor)?.clientVisitId)) return;
      } catch { /* valor não reconhecido: repassar ao navegador */ }
    }
    const resultado = setItem.apply(this, arguments);
    if (rascunho || (this === ls && chave === ATIVO)) agendarInterface();
    return resultado;
  };
  proto.removeItem = function (chave) {
    const rascunho = this === ss && chave === CHAVE;
    if (rascunho && congelado) return;
    const resultado = removeItem.apply(this, arguments);
    if (rascunho || (this === ls && chave === ATIVO)) agendarInterface();
    return resultado;
  };
  proto.clear = function () {
    if (this === ss && congelado) {
      for (const chave of Object.keys(ss)) if (chave !== CHAVE) removeItem.call(ss, chave);
      return;
    }
    const resultado = clear.apply(this, arguments);
    agendarInterface();
    return resultado;
  };

  function abrirBanco(nome, criar) {
    let conexao;
    return () => conexao ||= new Promise((resolve, rejeita) => {
      const req = indexedDB.open(nome, 1);
      req.onupgradeneeded = () => criar(req.result);
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); conexao = null; };
        resolve(db);
      };
      req.onerror = () => rejeita(req.error);
    }).catch((erro) => { conexao = null; throw erro; });
  }

  const bancoApp = abrirBanco('vt-rat-draft', (db) => db.createObjectStore('drafts'));
  const bancoOffline = abrirBanco('vt-offline', (db) => {
    db.createObjectStore('kv');
    db.createObjectStore('outbox');
  });
  const bancoCopias = abrirBanco('vx-rascunhos', (db) => {
    const store = db.createObjectStore('drafts', { keyPath: 'clientVisitId' });
    store.createIndex('porUsuario', ['userId', 'salvoEm']);
    store.createIndex('porData', 'salvoEm');
  });

  function operar(db, nome, modo, acao) {
    return new Promise((resolve, rejeita) => {
      const tx = db.transaction(nome, modo);
      const req = acao(tx.objectStore(nome));
      tx.oncomplete = () => resolve(req?.result);
      tx.onabort = () => rejeita(tx.error || new Error('Transação cancelada'));
    });
  }

  const intervaloUsuario = (userId) => IDBKeyRange.bound([String(userId), 0], [String(userId), Infinity]);

  function limparCopias(store, userId) {
    const antigos = store.index('porData').openKeyCursor(IDBKeyRange.upperBound(Date.now() - 30 * DIA, true));
    antigos.onsuccess = () => {
      const cursor = antigos.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
    if (userId == null) return;
    let total = 0;
    const recentes = store.index('porUsuario').openKeyCursor(intervaloUsuario(userId), 'prev');
    recentes.onsuccess = () => {
      const cursor = recentes.result;
      if (!cursor) return;
      if (++total > 30) store.delete(cursor.primaryKey);
      cursor.continue();
    };
  }

  function mudouLista() {
    versaoLista++;
    agendarInterface();
  }

  async function guardar(registro) {
    if (!registro?.clientVisitId || registro.userId == null) return;
    const { clientVisitId, clienteScope } = registro;
    const userId = String(registro.userId);
    const salvoEm = dataSalva(registro);
    const db = await bancoCopias();
    if (encerrados.has(clientVisitId)) return;
    await operar(db, 'drafts', 'readwrite', (store) => {
      const req = store.get(clientVisitId);
      req.onsuccess = () => {
        if (!encerrados.has(clientVisitId) && (!req.result || salvoEm >= req.result.salvoEm)) {
          store.put({ clientVisitId, userId, clienteScope, salvoEm, guardadoEm: Date.now(), registro });
        }
        limparCopias(store, userId);
      };
    });
    mudouLista();
  }

  async function apagarCopia(id) {
    encerrados.add(id);
    await operar(await bancoCopias(), 'drafts', 'readwrite', (store) => store.delete(id));
    removeItem.call(ls, chaveHorario(id));
    mudouLista();
  }

  function erroCopia(erro) {
    console.warn('[vortex-us] guardar rascunho:', erro);
  }

  const doApp = (store) => store.transaction.db.name === 'vt-rat-draft' && store.name === 'drafts';
  if (idb) {
    idb.put = function (registro, chave) {
      const rascunho = doApp(this);
      if (rascunho && (congelado || arquivadosNestaAba.has(registro?.clientVisitId))) return this.getKey(chave);
      const entradaFila = this.transaction.db.name === 'vt-offline' && this.name === 'outbox' &&
        registro?.id && registro.body?.clientVisitId === registro.id && registro.attempts === 0;
      // O Vortex reconstrói o corpo depois da falha de rede. Corrigir antes
      // do put garante que tanto a página quanto o service worker leiam o período.
      if (entradaFila) {
        const periodo = horarioDaVisita(registro.id);
        if (periodo) registro = { ...registro, body: { ...registro.body, ...periodo } };
      }
      const req = arguments.length > 1 ? putNativo.call(this, registro, chave) : putNativo.call(this, registro);
      if (rascunho && registro?.clientVisitId) {
        // Guarda o mesmo instantâneo mesmo se o app alterar o objeto em seguida.
        const copia = structuredClone(registro);
        const usuario = usuarioAtual();
        if (!usuario || chave === chaveApp(usuario.id, escopoRascunho(usuario))) {
          if (capturado?.clientVisitId !== copia.clientVisitId || dataSalva(copia) >= dataSalva(capturado)) {
            capturado = copia;
            revisaoAtual++;
          }
          agendarInterface();
        }
        const gravacao = guardar(copia);
        void gravacao.catch(erroCopia);
        const pedido = novaAposSalvar;
        if (pedido && pedido.chave === chave && dataSalva(copia) >= pedido.em) {
          const revisao = revisaoAtual;
          this.transaction.addEventListener('complete', () => {
            void abrirProxima(pedido, copia, revisao, gravacao);
          }, { once: true });
        }
      }
      // Em falha de rede, k6e grava no outbox antes de devolver _queued ao app.
      if (entradaFila) {
        const id = registro.id;
        this.transaction.addEventListener('complete', () => {
          aguardarProximaVisita(id);
          void apagarCopia(id).catch(erroCopia);
        }, { once: true });
      }
      return req;
    };
    idb.delete = function (chave) {
      const rascunho = doApp(this);
      if (rascunho && congelado) return this.getKey(chave);
      const req = apagarNativo.apply(this, arguments);
      if (rascunho) {
        if (capturado && chave === chaveApp(capturado.userId, capturado.clienteScope)) capturado = null;
        revisaoAtual++;
        mudouLista();
      }
      return req;
    };
    idb.clear = function () {
      const rascunho = doApp(this);
      if (rascunho && congelado) return this.getAllKeys(undefined, 1);
      const req = limparNativo.apply(this, arguments);
      if (rascunho) {
        capturado = null;
        revisaoAtual++;
        mudouLista();
      }
      return req;
    };
  }

  // Deixa o clique chegar ao app: só o put nativo traz a ficha inteira, inclusive fotos.
  let novaAposSalvar = null;
  window.addEventListener('click', (e) => {
    if (!naVisita()) return;
    const b = e.target.closest?.('button');
    if (!b) return;
    const nome = [b.title, b.getAttribute('aria-label'), b.textContent].join(' ');
    const disquete = b.querySelector('svg.lucide-save, svg[data-lucide="save"]') &&
      /Avançar/i.test(b.parentElement?.textContent);
    if (b.dataset.testid !== 'button-salvar-rascunho' && !/salvar (?:como )?rascunho/i.test(nome) && !disquete) {
      novaAposSalvar = null;
      return;
    }
    const u = usuarioAtual();
    if (congelado) return;
    if (!u) {
      aviso('Não consegui identificar sua sessão. A ficha continuará aberta neste aparelho.');
      return;
    }
    const pedido = { chave: chaveApp(u.id, escopoRascunho(u)), em: Date.now(), botao: b };
    novaAposSalvar = pedido;
    setTimeout(() => {
      if (novaAposSalvar !== pedido) return;
      novaAposSalvar = null;
      aviso('Não consegui confirmar o rascunho completo. A ficha continua aberta.');
    }, 8000);
  }, true);
  window.addEventListener('input', () => { novaAposSalvar = null; }, true);

  async function abrirProxima(pedido, d, revisao, gravacao) {
    const valido = () => {
      const u = usuarioAtual();
      const sessao = lerSessao();
      return novaAposSalvar === pedido && !congelado && naVisita() && revisao === revisaoAtual &&
        u && pedido.chave === chaveApp(u.id, escopoRascunho(u)) &&
        pedido.chave === chaveApp(d.userId, d.clienteScope) && !encerrados.has(d.clientVisitId) &&
        (!sessao || (sessao.clientVisitId === d.clientVisitId && dataSalva(sessao) <= dataSalva(d)));
    };
    if (!valido()) return;
    let removendo = false;
    try {
      await gravacao;
      const copia = await operar(await bancoCopias(), 'drafts', 'readonly', s => s.get(d.clientVisitId));
      const db = await bancoApp();
      if (!valido() || copia?.salvoEm !== dataSalva(d) || copia.userId !== String(d.userId)) return;
      await operar(db, 'drafts', 'readwrite', store => {
        const req = store.get(pedido.chave);
        req.onsuccess = () => {
          const atual = req.result;
          if (!valido() || atual?.clientVisitId !== d.clientVisitId || atual.salvoEm !== d.salvoEm) return;
          removendo = congelado = true;
          novaAposSalvar = null;
          apagarNativo.call(store, pedido.chave);
        };
      });
      if (!removendo) return;
      gravarSessao(null);
      capturado = null;
      revisaoAtual++;
      mudouLista();
      // Desmonta a ficha pelo roteador da SPA, sem pedir HTML ao servidor.
      history.replaceState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
      for (let i = 0; i < 40; i++) {
        await new Promise(ok => setTimeout(ok, 50));
        if (location.pathname !== '/') break;
        if (!pedido.botao.isConnected && document.querySelector(seletorMain)) {
          arquivadosNestaAba.add(d.clientVisitId);
          congelado = false;
          history.replaceState(null, '', '/nova-visita');
          window.dispatchEvent(new PopStateEvent('popstate'));
          return;
        }
      }
      if (!pedido.botao.isConnected) arquivadosNestaAba.add(d.clientVisitId);
      congelado = false;
      aviso('Rascunho guardado. Abra Nova Visita pelo menu.');
    } catch (erro) {
      if (!removendo && pedido !== novaAposSalvar) return;
      congelado = false;
      novaAposSalvar = null;
      erroCopia(erro);
      aviso('Não consegui abrir outra ficha. Confira Rascunhos antes de sair.');
    }
  }

  async function migrar() {
    const legado = lerJson(ls, LEGADO);
    if (legado?.userId != null) {
      legado.clientVisitId ||= 'cv_' + crypto.randomUUID();
      legado.clienteScope ||= '__all__';
      await guardar(legado);
    }
    removeItem.call(ls, LEGADO);
    await operar(await bancoCopias(), 'drafts', 'readwrite', (store) => limparCopias(store));
  }

  async function lerAtual(usuario) {
    return operar(await bancoApp(), 'drafts', 'readonly', (store) => store.get(chaveApp(usuario.id, escopoRascunho(usuario))));
  }

  async function retomar(copia, usuario) {
    if (!emRascunhos() || String(usuarioAtual()?.id) !== copia.userId) return;
    const escopo = escopoRascunho(usuario);
    const db = await bancoApp();
    const chave = chaveApp(usuario.id, escopo);
    const atual = await lerAtual(usuario);
    const sessao = lerSessao();
    const candidata = String(sessao?.userId) === copia.userId && (!sessao.clienteScope || sessao.clienteScope === escopo)
      ? sessao : null;
    if (atual) await guardar(atual);
    if (candidata && (candidata.clientVisitId !== atual?.clientVisitId || dataSalva(candidata) > dataSalva(atual))) {
      await guardar(candidata);
    }
    if (!emRascunhos() || String(usuarioAtual()?.id) !== copia.userId || escopoRascunho(usuarioAtual()) !== escopo) return;
    let escolhida = copia.registro;
    for (const registro of [atual, candidata]) {
      if (registro?.clientVisitId === copia.clientVisitId && dataSalva(registro) > dataSalva(escolhida)) escolhida = registro;
    }
    const registro = { ...escolhida, userId: usuario.id, clienteScope: escopo, salvoEm: new Date().toISOString() };
    await operar(db, 'drafts', 'readwrite', (store) => putNativo.call(store, registro, chave));
    arquivadosNestaAba.delete(registro.clientVisitId);
    gravarSessao(registro);
    await guardar(registro).catch(erroCopia);
    location.assign('/nova-visita');
  }

  async function excluirDaLista(copia, usuario) {
    if (!emRascunhos() || String(usuarioAtual()?.id) !== copia.userId) return;
    const db = await bancoApp();
    const chave = chaveApp(usuario.id, escopoRascunho(usuario));
    await operar(db, 'drafts', 'readwrite', (store) => {
      const req = store.get(chave);
      req.onsuccess = () => {
        if (req.result?.clientVisitId === copia.clientVisitId) store.delete(chave);
      };
    });
    if (lerSessao()?.clientVisitId === copia.clientVisitId) gravarSessao(null);
    await apagarCopia(copia.clientVisitId);
  }

  // ── API ──────────────────────────────────────────────────────────────────
  async function lerKv(chave) {
    try { return await operar(await bancoOffline(), 'kv', 'readonly', (store) => store.get(chave)); }
    catch { return null; }
  }

  async function cadastrosComCache(entrada, opcoes, url, rede) {
    const origem = opcoes?.signal ?? entrada?.signal;
    const aborto = new AbortController();
    const cancelar = () => aborto.abort(origem.reason);
    if (origem?.aborted) cancelar();
    else origem?.addEventListener('abort', cancelar, { once: true });
    let timer;
    let resposta;
    let falha;
    try {
      const interrompido = new Promise((_, rejeita) => {
        if (aborto.signal.aborted) rejeita(aborto.signal.reason);
        else aborto.signal.addEventListener('abort', () => rejeita(aborto.signal.reason), { once: true });
      });
      timer = setTimeout(() => aborto.abort(new DOMException('Tempo de espera esgotado', 'TimeoutError')), 8000);
      resposta = await Promise.race([interrompido, rede(entrada, { ...opcoes, signal: aborto.signal })]);
      if (resposta.status < 500) return resposta;
    } catch (erro) {
      falha = erro;
    } finally {
      clearTimeout(timer);
      origem?.removeEventListener('abort', cancelar);
    }
    if (origem?.aborted) throw origem.reason;
    const escopo = url.searchParams.get('clienteId') || '__all__';
    // Cy chama pR(xx, "q:" + chave, dados): kv guarda diretamente o JSON da API.
    for (const rota of ['/api/cadastros/efetivos', '/api/cadastros']) {
      const dados = await lerKv('q:' + rota + ':' + escopo);
      if (origem?.aborted) throw origem.reason;
      if (Array.isArray(dados?.unidades)) {
        return new Response(JSON.stringify(dados), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    if (resposta) return resposta;
    throw falha;
  }

  // O app usa o mesmo POST para finalizar e para reenviar a fila. Só a primeira
  // chamada após o toque deve cair no tratamento nativo de falha de rede (Oje).
  let finalizacao = null;
  window.addEventListener('click', (e) => {
    if (!naVisita() || !e.target.closest?.('button[data-testid="button-finalizar"]')) return;
    finalizacao = { id: lerRascunho()?.clientVisitId, em: Date.now() };
  }, true);

  function usarFilaNativa(corpo) {
    if (!finalizacao || !naVisita() || Date.now() - finalizacao.em > 60000) return false;
    let dados;
    try { dados = JSON.parse(corpo); } catch { return false; }
    if (!dados?.clientVisitId || (finalizacao.id && dados.clientVisitId !== finalizacao.id) ||
        !Object.hasOwn(dados, 'npsRespondenteNome')) return false;
    finalizacao = null;
    return true;
  }

  const redeOriginal = window.fetch;
  if (redeOriginal) window.fetch = async function (entrada, opcoes) {
    let url;
    try { url = new URL(entrada?.url ?? entrada, location.href); } catch { /* repassa */ }
    const metodo = String(opcoes?.method ?? entrada?.method ?? 'GET').toUpperCase();
    if (url?.origin !== location.origin) return redeOriginal.apply(this, arguments);
    if (metodo === 'GET' && url.pathname === '/api/cadastros/efetivos') {
      return cadastrosComCache(entrada, opcoes, url, redeOriginal.bind(this));
    }
    // Mutação: a cópia anterior deixa de valer para a tela até ser buscada de novo.
    if (metodo !== 'GET' && metodo !== 'HEAD' && url.pathname.startsWith('/api/')) mutadoEm = Date.now();
    const alvoBase = metodo === 'GET' ? rotaDaBase(url) : null;
    if (alvoBase) {
      // Só consultas do React Query (com signal) recebem a cópia; impressão,
      // GLPI e buscas próprias vão sempre à rede. Exceção: a lista com
      // excluídas, que só Minhas Visitas pede (sem signal), na própria tela.
      const sinal = opcoes?.signal ?? entrada?.signal;
      const minhas = alvoBase.todas && !opcoes?.vxPropria && naMinhasVisitas();
      if (((sinal && alvoBase.swr) || minhas) && !opcoes?.vxPropria) {
        try {
          const copia = await servirCopia(url, alvoBase);
          if (copia) return copia;
        } catch (erro) { console.warn('[vortex-us] base local:', erro); }
      }
      return buscarECapturar(this, arguments, url, alvoBase, Boolean(sinal) || minhas);
    }
    const envio = metodo === 'POST' && url.pathname === '/api/visitas';
    // Ht passa JSON em init.body. O clone também cobre um Request com corpo.
    const corpo = envio && opcoes?.body == null && typeof entrada?.clone === 'function'
      ? entrada.clone().text().catch(() => '') : opcoes?.body;
    if (envio && finalizacao && usarFilaNativa(await corpo)) {
      // Não fabricar um HTTP 200: o próprio Vortex deve persistir fotos e
      // assinaturas no outbox antes de comunicar a pendência e limpar a ficha.
      throw new TypeError('Failed to fetch');
    }
    const auth = metodo === 'GET' && url.pathname === '/api/auth/me';
    let resposta;
    if (auth) consultandoUsuario = true;
    try {
      let parametros = arguments;
      if (envio && naVisita()) {
        // Se o app enviar diretamente, usar o mesmo período que iria para a fila.
        let dados;
        try { dados = JSON.parse(await corpo); } catch { /* sem corpo JSON */ }
        const periodo = dados?.clientVisitId && horarioDaVisita(dados.clientVisitId);
        if (periodo) parametros = [entrada, { ...opcoes, body: JSON.stringify({ ...dados, ...periodo }) }];
      }
      resposta = await redeOriginal.apply(this, parametros);
    } catch (erro) {
      if (auth && !(opcoes?.signal ?? entrada?.signal)?.aborted) {
        usarSessaoOffline = true;
        avisarUsuario();
        agendarInterface();
      }
      throw erro;
    }
    if (envio && resposta.ok) {
      try {
        const id = JSON.parse(await corpo)?.clientVisitId;
        const visita = await resposta.clone().json();
        if (id && typeof visita?.id === 'string' && visita.id.trim() && !visita._queued) {
          aguardarProximaVisita(id);
          void apagarCopia(id).catch(erroCopia);
        }
      } catch { /* POST sem clientVisitId */ }
    }
    if (auth) {
      if (resposta.ok) {
        void resposta.clone().json().then((dados) => definirUsuario(dados?.user ?? null)).catch(() => {});
      } else definirUsuario(null);
    }
    return resposta;
  };

  let usuarioOnline;
  let consultandoUsuario = false;
  let usarSessaoOffline = false;

  function usuarioAtual() {
    if (usuarioOnline !== undefined) return usuarioOnline;
    if (navigator.onLine && !usarSessaoOffline) return undefined;
    const offline = lerJson(ls, 'vt_offline_session');
    if (offline?.savedAt && Date.now() - offline.savedAt > 7 * DIA) return null;
    return offline?.user;
  }

  function definirUsuario(usuario) {
    usuarioOnline = usuario;
    avisarUsuario();
    agendarInterface();
  }

  function consultarUsuario() {
    if (!redeOriginal || consultandoUsuario || !navigator.onLine || usuarioOnline !== undefined) return;
    consultandoUsuario = true;
    void fetch('/api/auth/me', { credentials: 'same-origin' }).catch(() => {});
  }

  const esperandoUsuario = [];
  function avisarUsuario() {
    if (usuarioAtual() === undefined) return;
    for (const ok of esperandoUsuario.splice(0)) ok(usuarioAtual());
  }

  function esperarUsuario() {
    const atual = usuarioAtual();
    if (atual !== undefined) return Promise.resolve(atual);
    return new Promise((ok) => {
      esperandoUsuario.push(ok);
      setTimeout(() => ok(usuarioAtual()), 15000);
    });
  }

  // ── Base local (IndexedDB vx-base) ────────────────────────────────────────
  // Cópia das listas que o app busca (visitas, histórico, apontamentos e
  // resoluções), por usuário + escopo da consulta (clienteId da URL ou __all__),
  // sem data URLs e válida por 7 dias. Serve o painel "Histórico desta unidade"
  // e, nas consultas do React Query ao Histórico e à lista de visitas, responde
  // na hora com a cópia e atualiza por trás (o QueryClient é invalidado quando
  // chega algo diferente).
  const VALIDADE_BASE = 7 * DIA;
  const ROTAS_BASE = new Set(['/api/visitas', '/api/historico-visitas', '/api/apontamentos', '/api/resolucoes']);
  const DATA_URL = /^data:[a-z]+\/[-+.\w]+[;,]/i;
  const MAX_HISTORICO = 30;
  const ROTA_TODAS = '/api/visitas?incluirExcluidas=1';
  const naMinhasVisitas = () => /^\/minhas-visitas\/?$/.test(location.pathname);
  const bancoBase = abrirBanco('vx-base', (db) => {
    db.createObjectStore('respostas', { keyPath: 'chave' }).createIndex('porEm', 'em');
    db.createObjectStore('fila', { keyPath: 'id' });
  });
  const baseMemoria = new Map();
  const escoposCarregados = new Map();
  const validadoEm = new Map();
  const revalidando = new Map();
  const emVoo = new Map();
  let mutadoEm = 0;
  let versaoBase = 0;
  let copiaHistorico = null;
  let clienteQueryAchado = null;

  function rotaDaBase(url) {
    if (!ROTAS_BASE.has(url.pathname)) return null;
    const params = new URLSearchParams(url.search);
    const cliente = params.get('clienteId');
    // "?clienteId=" vazio é a consulta global do boletim (admin): fica de fora.
    if (cliente === '') return null;
    params.delete('clienteId');
    params.sort();
    const consulta = params.toString();
    const rota = url.pathname + (consulta ? '?' + consulta : '');
    const swr = (url.pathname === '/api/historico-visitas' && !params.has('imprimir')) || rota === '/api/visitas';
    // Minhas Visitas (c5e) busca a lista com excluídas sem signal: chave própria.
    const todas = rota === ROTA_TODAS;
    const tela = url.pathname === '/api/historico-visitas' ? '/historico' : todas ? '/minhas-visitas' : null;
    return { escopo: cliente || '__all__', rota, swr, todas, tela };
  }

  const chaveBase = (userId, alvo) => userId + '|' + alvo.escopo + '|' + alvo.rota;
  const escopoApi = () => lerAtivo() || '__all__';
  const comEscopo = (rota, escopo) => escopo === '__all__' ? rota : rota + (rota.includes('?') ? '&' : '?') + 'clienteId=' + encodeURIComponent(escopo);

  function semDataUrls(valor) {
    if (typeof valor === 'string') return DATA_URL.test(valor) ? '' : valor;
    if (Array.isArray(valor)) return valor.filter((v) => !(typeof v === 'string' && DATA_URL.test(v))).map(semDataUrls);
    if (valor && typeof valor === 'object') {
      const limpo = {};
      for (const [k, v] of Object.entries(valor)) limpo[k] = semDataUrls(v);
      return limpo;
    }
    return valor;
  }

  function mudouBase() {
    versaoBase++;
    agendarInterface();
  }

  async function gravarBase(userId, alvo, dados, em) {
    const registro = { chave: chaveBase(userId, alvo), userId: String(userId), escopo: alvo.escopo, rota: alvo.rota, em, dados: semDataUrls(dados) };
    const atual = baseMemoria.get(registro.chave);
    if (atual && atual.em > em) return atual;
    baseMemoria.set(registro.chave, registro);
    mudouBase();
    const db = await bancoBase();
    await operar(db, 'respostas', 'readwrite', (store) => {
      store.put(registro);
      if (!alvo.rota.startsWith('/api/historico-visitas')) return;
      // Cada filtro/página do Histórico é uma cópia: guarda só as mais recentes.
      const prefixo = userId + '|' + alvo.escopo + '|/api/historico-visitas';
      const req = store.getAll(IDBKeyRange.bound(prefixo, prefixo + '￿'));
      req.onsuccess = () => {
        for (const velho of req.result.sort((a, b) => b.em - a.em).slice(MAX_HISTORICO)) {
          store.delete(velho.chave);
          baseMemoria.delete(velho.chave);
        }
      };
    });
    return registro;
  }

  async function lerBase(chave) {
    if (baseMemoria.has(chave)) return baseMemoria.get(chave);
    const registro = await operar(await bancoBase(), 'respostas', 'readonly', (store) => store.get(chave));
    if (registro && !baseMemoria.has(chave)) baseMemoria.set(chave, registro);
    return baseMemoria.get(chave) || null;
  }

  async function apagarBase(chave) {
    baseMemoria.delete(chave);
    mudouBase();
    await operar(await bancoBase(), 'respostas', 'readwrite', (store) => store.delete(chave));
  }

  function carregarEscopo(userId, escopo) {
    const prefixo = userId + '|' + escopo + '|';
    if (!escoposCarregados.has(prefixo)) {
      escoposCarregados.set(prefixo, (async () => {
        const db = await bancoBase();
        const registros = await operar(db, 'respostas', 'readonly', (store) => store.getAll(IDBKeyRange.bound(prefixo, prefixo + '￿')));
        for (const r of registros) {
          if (!baseMemoria.has(r.chave) || baseMemoria.get(r.chave).em < r.em) baseMemoria.set(r.chave, r);
        }
        mudouBase();
      })().catch((erro) => {
        escoposCarregados.delete(prefixo);
        console.warn('[vortex-us] base local:', erro);
      }));
    }
    return escoposCarregados.get(prefixo);
  }

  async function limparBase() {
    const limite = Date.now() - VALIDADE_BASE;
    const db = await bancoBase();
    await operar(db, 'respostas', 'readwrite', (store) => {
      const req = store.index('porEm').openKeyCursor(IDBKeyRange.upperBound(limite, true));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
    await operar(db, 'fila', 'readwrite', (store) => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (cursor.value.estado !== 'pendente' && cursor.value.estado !== 'enviando' && cursor.value.criadoEm < limite) cursor.delete();
        cursor.continue();
      };
    });
  }

  // Resposta ok de uma rota da base: o app recebe a original, a cópia sai de um clone.
  async function buscarECapturar(contexto, args, url, alvo, doApp) {
    let concluir;
    const pronto = new Promise((ok) => { concluir = ok; });
    const usuarioAntes = usuarioAtual();
    const chaveAntes = usuarioAntes ? chaveBase(usuarioAntes.id, alvo) : null;
    if (chaveAntes) emVoo.set(chaveAntes, pronto);
    try {
      const resposta = await redeOriginal.apply(contexto, args);
      if (doApp && alvo.tela && (alvo.tela === '/historico' || copiaHistorico?.tela === alvo.tela)) {
        copiaHistorico = null;
        agendarInterface();
      }
      if (resposta.ok && typeof resposta.clone === 'function') {
        const clone = resposta.clone();
        void esperarUsuario().then(async (usuario) => {
          if (!usuario) return;
          await gravarBase(usuario.id, alvo, await clone.json(), Date.now());
          validadoEm.set(chaveBase(usuario.id, alvo), Date.now());
        }).catch(() => {}).finally(concluir);
      } else concluir();
      return resposta;
    } catch (erro) {
      concluir();
      throw erro;
    } finally {
      void pronto.then(() => {
        if (chaveAntes && emVoo.get(chaveAntes) === pronto) emVoo.delete(chaveAntes);
        agendarInterface();
      });
    }
  }

  // QueryClient do app: o QueryClientProvider é um dos primeiros componentes
  // abaixo da raiz React (#root, createRoot). Sem ele a cópia não é servida.
  function clienteQuery() {
    if (clienteQueryAchado) return clienteQueryAchado;
    const raiz = document.getElementById('root');
    const chave = raiz && Object.keys(raiz).find((k) => k.startsWith('__reactContainer$'));
    const fila = chave ? [raiz[chave]] : [];
    for (let vistos = 0; fila.length && vistos < 200; vistos++) {
      const no = fila.shift();
      const cliente = no?.memoizedProps?.client;
      if (cliente && typeof cliente.invalidateQueries === 'function' && typeof cliente.getQueryCache === 'function') {
        clienteQueryAchado = cliente;
        return cliente;
      }
      if (no?.child) fila.push(no.child);
      if (no?.sibling) fila.push(no.sibling);
    }
    return null;
  }

  function invalidarNoApp(alvo) {
    const cliente = clienteQuery();
    if (!cliente) return;
    const historico = alvo.rota.startsWith('/api/historico-visitas');
    try {
      void Promise.resolve(cliente.invalidateQueries({
        predicate: (q) => {
          const [k0, k1] = q.queryKey || [];
          if (historico) return k0 === '/api/historico-visitas';
          // Minhas Visitas: ["/api/visitas","all",{clienteScope}].
          if (alvo.todas) return k0 === '/api/visitas' && k1 === 'all';
          return k0 === '/api/visitas' && (k1 === undefined || (typeof k1 === 'object' && k1 !== null));
        },
      })).catch(() => {});
    } catch (erro) { console.warn('[vortex-us] invalidar consulta:', erro); }
  }

  function respostaCopia(dados, em) {
    return new Response(JSON.stringify(dados), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Vx-Copia': String(em) },
    });
  }

  function marcarHistorico(chave, estado, em) {
    if (copiaHistorico?.chave !== chave) return;
    copiaHistorico = { ...copiaHistorico, estado, em: em ?? copiaHistorico.em };
    agendarInterface();
  }

  async function servirCopia(url, alvo) {
    const usuario = usuarioAtual();
    if (!usuario || !clienteQuery()) return null;
    const chave = chaveBase(usuario.id, alvo);
    const registro = await lerBase(chave);
    if (!registro || Date.now() - registro.em > VALIDADE_BASE || registro.em < mutadoEm) return null;
    // Ao abrir uma visita, o detalhe (zte) só busca /api/visitas/<id> com fotos
    // e assinaturas quando o item é "resumo"; item completo na cópia (sem data
    // URLs) apareceria sem fotos, então nesse caso vai à rede.
    if (alvo.todas && !(Array.isArray(registro.dados) && registro.dados.every((v) => v?.resumo))) return null;
    const recente = Date.now() - (validadoEm.get(chave) || 0) < 60000;
    if (alvo.tela) {
      copiaHistorico = { chave, tela: alvo.tela, estado: recente ? 'atualizado' : 'atualizando', em: registro.em };
      agendarInterface();
    }
    if (!recente) void revalidar(url, alvo, chave, usuario.id, registro);
    return respostaCopia(registro.dados, registro.em);
  }

  function revalidar(url, alvo, chave, userId, anterior) {
    if (revalidando.has(chave)) return revalidando.get(chave);
    const tarefa = (async () => {
      let resposta;
      try {
        resposta = await redeOriginal.call(window, url.href, { credentials: 'same-origin' });
      } catch {
        marcarHistorico(chave, 'copia');
        return;
      }
      if (!resposta.ok) {
        if (resposta.status < 500) {
          // Sessão vencida ou acesso negado: a tela precisa ver a resposta real.
          await apagarBase(chave);
          invalidarNoApp(alvo);
        } else marcarHistorico(chave, 'copia');
        return;
      }
      const dados = await resposta.json();
      const antes = JSON.stringify(anterior.dados);
      const registro = await gravarBase(userId, alvo, dados, Date.now());
      validadoEm.set(chave, Date.now());
      marcarHistorico(chave, 'atualizado', registro.em);
      if (JSON.stringify(registro.dados) !== antes) invalidarNoApp(alvo);
    })().catch((erro) => {
      console.warn('[vortex-us] atualizar cópia:', erro);
      marcarHistorico(chave, 'copia');
    }).finally(() => revalidando.delete(chave));
    revalidando.set(chave, tarefa);
    return tarefa;
  }

  // Busca própria (painel): passa pelo fetch da página, então a captura grava.
  const tentativasBase = new Map();
  function atualizarBaseDoPainel(usuario, escopo, forcar) {
    if (!usuario || !navigator.onLine) return;
    for (const rota of ['/api/apontamentos', '/api/resolucoes', '/api/visitas']) {
      const chave = chaveBase(usuario.id, { escopo, rota });
      const registro = baseMemoria.get(chave);
      const forcada = forcar?.includes(rota);
      if (!forcada && registro && Date.now() - registro.em < 5 * 60000) continue;
      if (emVoo.has(chave) || (!forcada && Date.now() - (tentativasBase.get(chave) || 0) < 60000)) continue;
      tentativasBase.set(chave, Date.now());
      void fetch(comEscopo(rota, escopo), { credentials: 'same-origin' }).catch(() => {});
    }
  }

  const tentativasPendentes = new Map();
  const pendentesMemoria = new Map();
  const normalizar = (nome) => String(nome || '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().trim().replace(/\s+/g, ' ');

  async function buscarPendentes(usuario) {
    if (!usuario || !navigator.onLine || !redeOriginal) return;
    const escopo = lerAtivo() || '__all__';
    const chave = chaveApp(usuario.id, escopo);
    const agora = Date.now();
    const cache = lerJson(ls, PENDENTES) || {};
    const anterior = Math.max(cache[chave]?.tentativaEm || 0, tentativasPendentes.get(chave) || 0);
    if (agora - anterior < 600000) return;
    tentativasPendentes.set(chave, agora);
    cache[chave] = { ...cache[chave], tentativaEm: agora };
    try { setItem.call(ls, PENDENTES, JSON.stringify(cache)); } catch { /* limite também fica em memória */ }
    const buscar = async (rota) => {
      const query = escopo === '__all__' ? '' : '?clienteId=' + encodeURIComponent(escopo);
      const resposta = await fetch(rota + query, { credentials: 'same-origin' });
      if (!resposta.ok) throw new Error('HTTP ' + resposta.status);
      return resposta.json();
    };
    try {
      const [apontamentos, resolucoes] = await Promise.all([buscar('/api/apontamentos'), buscar('/api/resolucoes')]);
      const resolvidos = new Set((Array.isArray(resolucoes) ? resolucoes : resolucoes.items)
        .flatMap((r) => r.apontamentosVinculadosIds || []).map(String));
      const itens = apontamentos.filter((a) => !resolvidos.has(String(a.id)) && a.tratativaStatus !== 'resolvido')
        .map(({ titulo, unidade, criticidade, ocorridoEm, relato }) => ({ titulo, unidade, criticidade, ocorridoEm, relato }));
      const dados = { atualizadoEm: Date.now(), tentativaEm: agora, itens };
      pendentesMemoria.set(chave, dados);
      const salvo = lerJson(ls, PENDENTES) || {};
      salvo[chave] = dados;
      setItem.call(ls, PENDENTES, JSON.stringify(salvo));
    } catch { /* mantém a última consulta bem-sucedida */ }
    agendarInterface();
  }

  function pendentesDaUnidade(unidade) {
    const usuario = usuarioAtual();
    if (!usuario || !unidade) return { itens: [] };
    const chave = chaveApp(usuario.id, lerAtivo() || '__all__');
    const local = lerJson(ls, PENDENTES)?.[chave];
    const memoria = pendentesMemoria.get(chave);
    const dados = (memoria?.atualizadoEm || 0) > (local?.atualizadoEm || 0) ? memoria : local;
    const nome = normalizar(unidade);
    return { ...dados, itens: (dados?.itens || []).filter((a) => normalizar(a.unidade) === nome) };
  }

  // ── Resolver apontamento (POST /api/resolucoes) e fila offline ───────────
  // Corpo igual ao do formulário nativo de /resolucoes (bundle index-b-3QSy78):
  // registradoPor* e clienteId vêm do usuário da sessão; sem sistema/módulo o
  // app manda null. A URL recebe ?clienteId= do cliente ativo, como o Kt do app.
  // Sem rede, o pedido fica em vx-base/fila e é enviado quando a conexão volta;
  // um item só sai de "pendente" ao ser reivindicado numa transação, e o 2xx o
  // marca "enviado" (nunca é reenviado).
  const RESOLUTIVIDADES = [['resolvido', 'Resolvido'], ['parcialmente_resolvido', 'Parcialmente resolvido'], ['paliativa', 'Solução paliativa']];
  const filaMemoria = new Map();
  let filaCarregada = null;
  let enviandoFila = false;

  function carregarFila() {
    filaCarregada ||= (async () => {
      const itens = await operar(await bancoBase(), 'fila', 'readonly', (store) => store.getAll());
      for (const item of itens) if (!filaMemoria.has(item.id)) filaMemoria.set(item.id, item);
      mudouBase();
    })().catch((erro) => {
      filaCarregada = null;
      console.warn('[vortex-us] fila de resoluções:', erro);
    });
    return filaCarregada;
  }

  async function gravarItemFila(item) {
    filaMemoria.set(item.id, item);
    mudouBase();
    await operar(await bancoBase(), 'fila', 'readwrite', (store) => store.put(item));
  }

  function corpoResolucao(apontamento, campos, usuario) {
    const titulo = campos.titulo.trim();
    return {
      ...(titulo ? { titulo } : {}),
      unidade: apontamento.unidade,
      relato: campos.relato.trim(),
      resolutividade: campos.resolutividade,
      ocorridoEm: new Date().toISOString(),
      registradoPorId: usuario?.id ?? null,
      registradoPorNome: usuario?.nome ?? null,
      clienteId: usuario?.clienteId ?? apontamento.clienteId ?? null,
      apontamentosVinculadosIds: [apontamento.id],
      sistemaId: null,
      modulo: null,
    };
  }

  async function postarResolucao(item) {
    const resposta = await window.fetch(item.url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(item.corpo),
    });
    let dados = null;
    try { dados = await resposta.json(); } catch { /* corpo vazio */ }
    return { resposta, dados };
  }

  function mensagemErro(resposta, dados) {
    const texto = typeof dados === 'string' ? dados : dados?.error || dados?.message || dados?.erro;
    return (typeof texto === 'string' && texto) || 'O servidor recusou (HTTP ' + resposta.status + ').';
  }

  function registrarEnvio(item, dados) {
    const enviado = { ...item, estado: 'enviado', enviadoEm: Date.now(), resposta: semDataUrls(dados) };
    void gravarItemFila(enviado).catch(erroCopia);
    // Atualiza a base e as telas do app que mostram resoluções.
    atualizarBaseDoPainel(usuarioAtual(), item.escopo, ['/api/resolucoes']);
    const cliente = clienteQuery();
    try { void Promise.resolve(cliente?.invalidateQueries({ queryKey: ['/api/resolucoes'] })).catch(() => {}); } catch { /* sem app */ }
    return enviado;
  }

  // Registrar no painel: online envia já; sem rede guarda na fila.
  async function registrarResolucao(apontamento, campos) {
    const usuario = usuarioAtual();
    const ativo = lerAtivo();
    const item = {
      id: 'vxres_' + (crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2)),
      userId: String(usuario?.id ?? ''),
      escopo: escopoApi(),
      apontamentoId: String(apontamento.id),
      unidade: apontamento.unidade,
      url: '/api/resolucoes' + (ativo ? '?clienteId=' + encodeURIComponent(ativo) : ''),
      corpo: corpoResolucao(apontamento, campos, usuario),
      criadoEm: Date.now(),
      estado: 'pendente',
    };
    // Um envio recusado antes deste apontamento sai da lista.
    for (const velho of filaMemoria.values()) {
      if (velho.apontamentoId === item.apontamentoId && velho.estado === 'rejeitado') {
        filaMemoria.delete(velho.id);
        void bancoBase().then((db) => operar(db, 'fila', 'readwrite', (store) => store.delete(velho.id))).catch(erroCopia);
      }
    }
    if (navigator.onLine !== false) {
      let envio;
      try {
        envio = await postarResolucao(item);
      } catch { /* sem rede: vai para a fila */ }
      if (envio) {
        if (envio.resposta.ok) return { ok: true, item: registrarEnvio(item, envio.dados) };
        return { ok: false, erro: mensagemErro(envio.resposta, envio.dados) };
      }
    }
    await gravarItemFila(item);
    return { ok: true, pendente: true, item };
  }

  async function reivindicar(id) {
    let item = null;
    await operar(await bancoBase(), 'fila', 'readwrite', (store) => {
      const req = store.get(id);
      req.onsuccess = () => {
        const atual = req.result;
        const preso = atual?.estado === 'enviando' && Date.now() - (atual.tentativaEm || 0) > 120000;
        if (atual?.estado !== 'pendente' && !preso) return;
        item = { ...atual, estado: 'enviando', tentativaEm: Date.now() };
        store.put(item);
      };
    });
    if (item) filaMemoria.set(item.id, item);
    return item;
  }

  async function enviarFila() {
    if (enviandoFila || navigator.onLine === false || !redeOriginal) return;
    const usuario = usuarioAtual();
    if (!usuario) return;
    enviandoFila = true;
    try {
      await carregarFila();
      const db = await bancoBase();
      const itens = await operar(db, 'fila', 'readonly', (store) => store.getAll());
      for (const candidato of itens) {
        if (candidato.userId !== String(usuario.id)) continue;
        const item = await reivindicar(candidato.id);
        if (!item) continue;
        let envio;
        try {
          envio = await postarResolucao(item);
        } catch {
          await gravarItemFila({ ...item, estado: 'pendente' });
          break;
        }
        if (envio.resposta.ok) registrarEnvio(item, envio.dados);
        else if (envio.resposta.status < 500) await gravarItemFila({ ...item, estado: 'rejeitado', erro: mensagemErro(envio.resposta, envio.dados) });
        else await gravarItemFila({ ...item, estado: 'pendente' });
      }
    } catch (erro) {
      console.warn('[vortex-us] enviar resoluções:', erro);
    } finally {
      enviandoFila = false;
    }
  }

  // A câmera do app abre com getUserMedia({video:{facingMode}}) sem resolução: o navegador
  // entrega 640×480 e a foto é um quadro desse vídeo. Pedimos uma resolução maior (ideal,
  // o aparelho entrega o que puder); a compressão do app ainda limita a foto a 1600 px.
  const midia = navigator.mediaDevices;
  const getUserMediaNativo = midia?.getUserMedia;
  if (getUserMediaNativo) {
    midia.getUserMedia = function (restricoes) {
      const video = restricoes?.video;
      if (video && typeof video === 'object' && video.width == null && video.height == null) {
        const alta = { ...restricoes, video: { ...video, width: { ideal: 1920 }, height: { ideal: 1440 } } };
        return getUserMediaNativo.call(this, alta).catch((erro) => {
          if (erro?.name === 'OverconstrainedError') return getUserMediaNativo.call(this, restricoes);
          throw erro;
        });
      }
      return getUserMediaNativo.apply(this, arguments);
    };
  }


  // ── 2. Offline ────────────────────────────────────────────────────────────
  // O app só registra /sw.js num listener de "load" que ele adiciona depois de
  // ler o IndexedDB; quando a leitura termina após o load (o normal), o
  // service worker nunca é registrado e o app instalado não abre sem internet.
  // Registrar uma vez já vale para o app instalado também (mesma origem).
  async function garantirOffline() {
    if (!('serviceWorker' in navigator)) return;
    const sw = navigator.serviceWorker;
    try {
      if (!(await sw.getRegistration('/'))) await sw.register('/sw.js');
      const reg = await sw.ready;
      reg.active?.postMessage({ type: 'outbox-status' });
      if (!sw.controller) {
        await new Promise((ok) => {
          sw.addEventListener('controllerchange', ok, { once: true });
          setTimeout(ok, 10000);
        });
      }
      if (sw.controller) await aquecerCache();
    } catch (e) { console.warn('[vortex-us] service worker:', e); }
  }

  // O JS/CSS desta página foi baixado antes do service worker assumir, então
  // não está no cache dele. Buscar de novo pelo SW guarda (só o que falta).
  async function aquecerCache() {
    const urls = [
      ...[...document.querySelectorAll('script[src]')].map((s) => s.src),
      ...[...document.querySelectorAll('link[rel=stylesheet][href], link[rel=modulepreload][href]')].map((l) => l.href),
      ...[...document.querySelectorAll('img[src]')].map((i) => i.src),
    ].filter((u) => u.startsWith(location.origin + '/'));
    for (const u of new Set(urls)) {
      try { if (!(await caches.match(u))) await fetch(u, { credentials: 'same-origin' }); } catch { /* offline agora */ }
    }
  }

  function aviso(texto) {
    const mostrar = () => {
      const el = document.createElement('div');
      el.textContent = texto;
      el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;padding:10px 14px;border-radius:8px;background:#7c2d12;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer';
      el.title = 'Toque para fechar';
      el.onclick = () => el.remove();
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 12000);
    };
    document.body ? mostrar() : document.addEventListener('DOMContentLoaded', mostrar, { once: true });
  }

  // ── 3. Aviso "mod ativo" no popover da nuvenzinha ─────────────────────────
  // Mostra que o script rodou e onde (app instalado ou aba), e o estado do
  // rascunho guardado e do offline. Usa classes que o próprio app já tem.
  const ICONE_OK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="mt-0.5 h-4 w-4 text-green-600 dark:text-green-400"><path d="M21.801 10A10 10 0 1 1 17 3.335"></path><path d="m9 11 3 3L22 4"></path></svg>';

  function textoRascunho() {
    const d = lerRascunho();
    return d ? `Rascunho guardado (início ${d.horaInicio || '?'})` : 'Nenhum rascunho guardado';
  }

  async function textoOffline() {
    if (!('serviceWorker' in navigator)) return 'Offline indisponível neste navegador';
    if (!navigator.serviceWorker.controller) return 'Offline: preparando (abra uma vez com internet)';
    const script = document.querySelector('script[src*="/assets/"]');
    const pronto = script && (await caches.match(script.src).catch(() => null));
    return pronto ? 'Offline pronto' : 'Offline: baixando o app…';
  }

  function montarAviso(popover) {
    popover.setAttribute('data-vx', '');
    const alvo = popover.querySelector('.space-y-3') || popover;
    const instalado = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
    const caixa = document.createElement('div');
    caixa.className = 'rounded-md border bg-muted/40 p-2';
    caixa.setAttribute('data-testid', 'vx-mod-ativo');
    caixa.innerHTML = `<div class="flex items-start gap-2">${ICONE_OK}<div class="flex-1">` +
      `<p class="text-xs font-medium">Mod ativo · v${VERSAO}</p>` +
      `<p class="text-xs text-muted-foreground">Rodando no ${instalado ? 'app instalado' : 'navegador (aba)'}.</p>` +
      `<p class="text-xs text-muted-foreground" data-vx="rascunho"></p>` +
      `<p class="text-xs text-muted-foreground" data-vx="offline"></p></div></div>`;
    const linhaRascunho = caixa.querySelector('[data-vx="rascunho"]');
    linhaRascunho.textContent = textoRascunho();
    const ajustar = botao('Ajustar data e horários ou descartar', 'block text-xs font-medium text-primary hover:underline', abrirAjuste);
    ajustar.dataset.vx = 'ajuste-nuvem';
    ajustar.hidden = !lerRascunho();
    linhaRascunho.after(ajustar);
    const link = linkLista('Rascunhos (0)', 'block text-xs font-medium text-primary hover:underline');
    link.dataset.vx = 'lista-nuvem';
    ajustar.after(link);
    const fila = botao('Pendentes de envio (…)', link.className, abrirEnvios);
    fila.dataset.vx = 'envios';
    link.after(fila);
    void contarEnvios(fila);
    const linhaOffline = caixa.querySelector('[data-vx="offline"]');
    linhaOffline.textContent = 'Offline: verificando…';
    textoOffline().then((t) => { linhaOffline.textContent = t; });
    alvo.appendChild(caixa);
  }

  // A fila nativa é compartilhada pelo navegador. O contador é o do aparelho;
  // só exibir conteúdo compatível com o técnico e o cliente da sessão.
  function envioDaSessao(item) {
    const u = usuarioAtual();
    const v = item?.body;
    if (!u || !v || (v.clienteId != null && String(v.clienteId) !== String(escopoRascunho(u)))) return false;
    if (v.tecnicoId != null) return String(v.tecnicoId) === String(u.id);
    return !!u.nome && v.tecnico === u.nome;
  }

  async function contarEnvios(b) {
    try {
      const n = await operar(await bancoOffline(), 'outbox', 'readonly', s => s.count());
      atualizarTexto(b, `Pendentes de envio (${n})`);
    } catch { atualizarTexto(b, 'Pendentes de envio (?)'); }
  }

  function baixarEnvio(item, mensagem) {
    if (!envioDaSessao(item)) return;
    try {
      const arquivo = new Blob([JSON.stringify(item, null, 2)], { type: 'application/json' });
      const a = elemento('a');
      a.download = `visita-pendente-${String(item.id).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
      a.href = URL.createObjectURL(arquivo);
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      a.click();
    } catch { mensagem.textContent = 'Não foi possível baixar a cópia. A fila não foi alterada.'; }
  }

  async function detalhesEnvio(chave, caixa) {
    caixa.textContent = 'Carregando ficha…';
    try {
      const item = await operar(await bancoOffline(), 'outbox', 'readonly', s => s.get(chave));
      if (!caixa.isConnected || !caixa.parentElement.open) return;
      if (!envioDaSessao(item)) {
        caixa.textContent = 'Ficha indisponível nesta fila. Atualize a lista.';
        return;
      }
      const v = item.body;
      caixa.replaceChildren(detalhesVisita({ bruto: v }, false));
      const meta = Array.isArray(v.customFieldsMeta) ? v.customFieldsMeta : [];
      const grupos = agruparFotos({ photos: v.photos, templateValues: v.customFields }, { camposCustom: meta });
      const assinaturas = [['Assinatura do técnico', v.assinaturaTec], ['Assinatura do responsável', v.assinaturaResp]];
      for (const campo of meta) {
        if (campo.tipo === 'assinatura') assinaturas.push([campo.label, v.customFields?.['custom_' + campo.id]]);
      }
      for (const [rotulo, src] of assinaturas) {
        if (typeof src === 'string' && /^data:image\//i.test(src)) grupos.push({ rotulo, fotos: [src] });
      }
      for (const { rotulo, fotos } of grupos) {
        caixa.append(elemento('p', detalheClasse, rotulo));
        for (const src of fotos) {
          const midia = elemento(ehVideo(src) ? 'video' : 'img', 'w-full rounded-md bg-white');
          if (ehVideo(src)) { midia.controls = true; midia.preload = 'none'; }
          else { midia.loading = 'lazy'; midia.alt = rotulo; }
          midia.src = src;
          caixa.append(midia);
        }
      }
      const aviso = elemento('p', detalheClasse, 'A cópia inclui dados pessoais. Guarde o arquivo em local seguro.');
      caixa.append(aviso, botao('Baixar cópia completa (.json)', acaoClasse + secundaria, () => baixarEnvio(item, aviso)));
    } catch { caixa.textContent = 'Não foi possível abrir esta ficha.'; }
  }

  function cartaoEnvio(chave, item) {
    const v = item.body;
    const cartao = elemento('details', 'rounded-lg border bg-background p-3');
    const resumo = elemento('summary', 'cursor-pointer font-medium', v.unidade || 'Sem unidade');
    const minutos = Number.isFinite(v.duracaoSegundos) ? Math.floor(v.duracaoSegundos / 60) : null;
    const periodo = [v.data, [v.horaInicio, v.horaFim].filter(Boolean).join('–'),
      minutos == null ? '' : `${Math.floor(minutos / 60)}h ${minutos % 60}min`].filter(Boolean);
    resumo.append(elemento('p', detalheClasse, periodo.join(' · ')),
      elemento('p', 'text-sm', `${item.rejected ? 'Recusada' : 'Pendente'} · Tentativas: ${item.attempts ?? 0}`));
    if (item.lastError) resumo.append(elemento('p', 'text-xs text-destructive break-words', 'Último erro: ' + item.lastError));
    const caixa = elemento('div', 'space-y-3 mt-3');
    cartao.append(resumo, caixa);
    cartao.addEventListener('toggle', alternarEnvio.bind(null, chave));
    return cartao;
  }

  // O listener retém apenas a chave; a ficha completa pode conter muitas fotos.
  function alternarEnvio(chave, evento) {
    const cartao = evento.currentTarget;
    if (cartao.open) void detalhesEnvio(chave, cartao.lastElementChild);
    else cartao.lastElementChild.replaceChildren();
  }

  async function listarEnvios(lista) {
    const painel = elemento('div', 'space-y-3', 'Lendo fila do aparelho…');
    lista.replaceChildren(painel);
    try {
      const linhas = [];
      let ocultos = 0;
      await operar(await bancoOffline(), 'outbox', 'readonly', s => {
        const req = s.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || !painel.isConnected) return;
          const item = cursor.value;
          if (envioDaSessao(item)) linhas.push({ em: item.createdAt || '', el: cartaoEnvio(cursor.primaryKey, item) });
          else ocultos++;
          cursor.continue();
        };
      });
      if (!painel.isConnected) return;
      linhas.sort((a, b) => a.em.localeCompare(b.em));
      painel.replaceChildren(...linhas.map(x => x.el));
      if (ocultos) painel.append(elemento('p', detalheClasse, `Fichas sem vínculo confirmado com esta sessão: ${ocultos}.`));
      if (!ocultos && !linhas.length) painel.textContent = 'Fila vazia. Confira os registros no Histórico.';
    } catch { painel.textContent = 'Não foi possível ler a fila. Tente atualizar.'; }
  }

  function abrirEnvios() {
    const { corpo } = abrirTela('Pendentes de envio', false);
    const lista = elemento('div', 'mt-3');
    lista.dataset.vx = 'lista-envios';
    corpo.append(elemento('p', detalheClasse, 'Toque na unidade para conferir a ficha e baixar uma cópia.'),
      botao('Atualizar lista', acaoClasse + secundaria, atualizarEnvios), lista);
    void listarEnvios(lista);
  }

  function atualizarEnvios() {
    const b = document.querySelector('[data-vx="envios"]');
    if (b) void contarEnvios(b);
    const lista = document.querySelector('[data-vx="lista-envios"]');
    if (lista) void listarEnvios(lista);
  }
  window.addEventListener('vt-outbox-updated', atualizarEnvios);
  window.addEventListener('auth-session-updated', () => {
    if (telaAberta?.querySelector('[data-vx="lista-envios"]')) fecharTela();
  });
  window.addEventListener('active-cliente-updated', atualizarEnvios);

  // ── 4. Reiniciar o horário de início / descartar o rascunho ───────────────
  // O app congela o início no primeiro toque em qualquer campo e não oferece
  // como desfazer. "Ajustar" no quadro Início (e na nuvenzinha) abre um
  // diálogo que reescreve o rascunho guardado e recarrega a Nova Visita.
  const doisDigitos = (n) => String(n).padStart(2, '0');
  const horaDe = (data) => doisDigitos(data.getHours()) + ':' + doisDigitos(data.getMinutes());

  const diaLocal = data => `${data.getFullYear()}-${doisDigitos(data.getMonth() + 1)}-${doisDigitos(data.getDate())}`;
  // O autossalvamento do app descarta campos extras. Manter só os dois
  // instantes, separados pelo UUID da visita, inclusive ao trocar de rascunho.
  const chaveHorario = id => 'vxHorario:' + id;
  function horarioDaVisita(id) {
    const ajuste = lerJson(ls, chaveHorario(id));
    if (!ajuste || !(ajuste.inicio < ajuste.fim && ajuste.fim <= Date.now())) return null;
    const inicio = new Date(ajuste.inicio);
    return {
      data: diaLocal(inicio).split('-').reverse().join('/'),
      horaInicio: horaDe(inicio), horaFim: horaDe(new Date(ajuste.fim)),
      duracaoSegundos: (ajuste.fim - ajuste.inicio) / 1000,
    };
  }

  async function ajustarRascunho(descartar = false, inicio, fim) {
    if (congelado) return;
    const d = lerRascunho();
    if (!d) return;
    congelado = true;
    let atualizado;
    try {
      const db = await bancoApp();
      const clienteScope = d.clienteScope || escopoRascunho(usuarioAtual());
      const chave = chaveApp(d.userId, clienteScope);
      if (descartar) {
        await operar(db, 'drafts', 'readwrite', (store) => apagarNativo.call(store, chave));
        gravarSessao(null);
        if (d.clientVisitId) await apagarCopia(d.clientVisitId);
      } else {
        const agora = new Date();
        const alvo = inicio ?? agora;
        const registro = {
          ...d, clienteScope, inicioMs: alvo.getTime(), dataAtualIso: alvo.toISOString(),
          horaInicio: horaDe(alvo), salvoEm: agora.toISOString(),
        };
        const chaveFim = chaveHorario(d.clientVisitId);
        const anterior = getItem.call(ls, chaveFim);
        if (fim) setItem.call(ls, chaveFim, JSON.stringify({ inicio: alvo.getTime(), fim: fim.getTime() }));
        else removeItem.call(ls, chaveFim);
        try {
          await operar(db, 'drafts', 'readwrite', (store) => putNativo.call(store, registro, chave));
        } catch (erro) {
          if (anterior === null) removeItem.call(ls, chaveFim);
          else setItem.call(ls, chaveFim, anterior);
          throw erro;
        }
        gravarSessao(registro);
        await guardar(registro);
        atualizado = registro;
      }
    } catch (erro) {
      congelado = false;
      console.warn('[vortex-us] ajustar rascunho:', erro);
      aviso('Não foi possível ajustar o rascunho.');
      return;
    }
    // O app ainda tem o rascunho antigo em memória ao sair.
    if (naVisita()) {
      window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true);
      location.reload();
    } else {
      capturado = descartar ? null : atualizado;
      congelado = false;
      mudouLista();
    }
  }

  const CLASSE_BOTAO = 'inline-flex items-center justify-center rounded-md text-sm font-medium h-10 px-3 w-full ';

  function abrirAjuste() {
    document.querySelector('[data-testid="vx-ajuste"]')?.remove();
    const d = lerRascunho();
    const fundo = document.createElement('div');
    fundo.setAttribute('data-testid', 'vx-ajuste');
    fundo.style.cssText = 'position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.6)';
    fundo.innerHTML = '<div style="max-height:90dvh;overflow:auto" class="w-full max-w-sm rounded-lg border bg-background p-5 shadow-lg text-foreground space-y-3" role="dialog" aria-modal="true">' +
      '<p class="text-base font-semibold">Horários do atendimento</p>' +
      '<p class="text-sm text-muted-foreground" data-vx="texto"></p>' +
      '<div class="flex flex-col gap-2" data-vx="botoes"></div></div>';
    const texto = fundo.querySelector('[data-vx="texto"]');
    const botoes = fundo.querySelector('[data-vx="botoes"]');

    const fechar = () => { fundo.remove(); document.removeEventListener('keydown', comEsc, true); };
    const comEsc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); fechar(); } };
    const botao = (rotulo, variante, acao) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = CLASSE_BOTAO + variante;
      b.textContent = rotulo;
      b.addEventListener('click', acao);
      botoes.appendChild(b);
      return b;
    };

    if (d) {
      const dia = d.dataAtualIso ? ` de ${new Date(d.dataAtualIso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}` : '';
      texto.textContent = `Início atual: ${d.horaInicio || '?'}${dia}. Informe os horários reais. Sem término, vale a hora de finalizar.`;
      const campo = (tipo, nome, valor) => {
        const label = elemento('label', 'text-sm', nome);
        const input = elemento('input', 'block w-full h-10 rounded-md border border-input bg-background px-3 text-sm');
        input.type = tipo;
        input.value = valor;
        label.append(input);
        botoes.append(label);
        return input;
      };
      const original = new Date(d.inicioMs || d.dataAtualIso || Date.now());
      const ajuste = horarioDaVisita(d.clientVisitId);
      const data = campo('date', 'Data do atendimento', diaLocal(original));
      data.max = diaLocal(new Date());
      const campoHora = campo('time', 'Início', d.horaInicio || horaDe(original));
      const campoFim = campo('time', 'Término (opcional)', ajuste?.horaFim || '');
      const diaSeguinte = campo('checkbox', 'Terminou no dia seguinte ', '');
      diaSeguinte.className = 'align-middle';
      diaSeguinte.checked = !!ajuste && diaLocal(new Date(d.inicioMs + ajuste.duracaoSegundos * 1000)) !== data.value;
      const duracao = elemento('p', 'text-sm font-medium');
      const erro = document.createElement('p');
      erro.className = 'text-xs text-destructive';
      erro.hidden = true;
      botoes.append(duracao, erro);
      const calcular = () => {
        const inicio = new Date(`${data.value}T${campoHora.value}`);
        const fim = campoFim.value ? new Date(`${data.value}T${campoFim.value}`) : null;
        if (fim && diaSeguinte.checked) fim.setDate(fim.getDate() + 1);
        const minutos = fim ? (fim - inicio) / 60000 : 0;
        erro.textContent = !data.value || isNaN(inicio) ? 'Informe um horário válido.'
          : inicio > Date.now() ? 'O início não pode ser depois de agora.'
          : !fim && (diaSeguinte.checked || data.value !== data.max) ? 'Informe o término do atendimento anterior.'
          : fim && !(minutos > 0) ? 'O término precisa ser depois do início.'
          : fim > Date.now() ? 'O término não pode ser depois de agora.' : '';
        erro.hidden = !erro.textContent;
        duracao.textContent = erro.hidden && fim ? `Duração: ${Math.floor(minutos / 60)}h ${minutos % 60}min` : '';
        return { inicio, fim };
      };
      botoes.addEventListener('input', calcular);
      calcular();
      const usar = botao('Usar este horário', 'bg-primary text-primary-foreground', () => {
        const { inicio, fim } = calcular();
        if (!erro.hidden) return;
        fechar();
        void ajustarRascunho(false, inicio, fim);
      });
      for (const input of [campoHora, campoFim]) input.addEventListener('keydown', e => { if (e.key === 'Enter') usar.click(); });
      botao(`Começar agora (${horaDe(new Date())})`, 'border border-input', () => { fechar(); void ajustarRascunho(); });

      const descartar = botao('Descartar rascunho', 'border border-destructive/50 text-destructive', () => {
        if (descartar.dataset.confirmar) { fechar(); void ajustarRascunho(true); return; }
        descartar.dataset.confirmar = '1';
        descartar.textContent = 'Toque de novo para apagar tudo';
      });
      botao('Cancelar', 'hover:bg-accent', fechar);
    } else {
      texto.textContent = 'Nenhum rascunho aberto. O início acompanha a hora atual e só trava no primeiro toque em algum campo da Nova Visita.';
      botao('Fechar', 'bg-primary text-primary-foreground', fechar);
    }

    fundo.addEventListener('click', (e) => { if (e.target === fundo) fechar(); });
    document.addEventListener('keydown', comEsc, true);
    document.body.appendChild(fundo);
  }

  function montarBotaoInicio() {
    if (!location.pathname.startsWith('/nova-visita')) return;
    const finalizar = document.querySelector('button[data-testid="button-finalizar"]');
    if (finalizar) {
      const d = lerRascunho();
      const periodo = d && horarioDaVisita(d.clientVisitId);
      const grupo = finalizar.parentElement;
      let ajustar = grupo.querySelector('[data-vx="periodo"]');
      if (!ajustar) {
        ajustar = botao('Ajustar horários', 'w-full text-sm font-medium text-primary', abrirAjuste);
        ajustar.dataset.vx = 'periodo';
        grupo.prepend(ajustar);
      }
      atualizarTexto(ajustar, periodo
        ? `${periodo.data} · ${periodo.horaInicio}–${periodo.horaFim} · Ajustar`
        : 'Ajustar horários');
    }
    for (const rotulo of document.querySelectorAll('p.uppercase')) {
      const t = rotulo.textContent.trim();
      if (!['Início', 'Start', 'Hora de Início', 'Start Time'].includes(t)) continue;
      const quadro = rotulo.parentElement;
      if (!quadro || quadro.querySelector('[data-vx="ajustar"]')) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('data-vx', 'ajustar');
      b.className = 'block text-[10px] font-medium text-primary hover:underline leading-tight mt-0.5';
      b.textContent = 'Ajustar';
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); abrirAjuste(); });
      quadro.appendChild(b);
    }
  }

  // ── Lista, fotos e apontamentos ───────────────────────────────────────────
  const tituloClasse = 'text-xl font-semibold leading-tight text-foreground';
  const detalheClasse = 'text-sm text-muted-foreground';
  const acaoClasse = 'inline-flex items-center justify-center h-10 px-3 rounded-md text-sm font-medium ';
  const primaria = 'bg-primary text-primary-foreground';
  const secundaria = 'border bg-background hover:bg-accent';
  const dataCurta = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' });
  const dataLonga = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const dataHora = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const relativo = new Intl.RelativeTimeFormat('pt-BR', { numeric: 'always' });
  const seletorMain = 'main.flex-1.overflow-auto';
  const destinoLista = '/?vx_rascunhos=1';
  let painel, atalhoHome, pilulas, telaAberta;
  let estadoLista = '';
  let usuarioLista;
  let totalCopias;
  let contextoAtual = '';
  let agendado = false;
  let tarefaLista = false;

  function elemento(tag, classe, texto) {
    const el = document.createElement(tag);
    if (classe) el.className = classe;
    if (texto != null) el.textContent = texto;
    return el;
  }

  function botao(texto, classe, acao) {
    const el = elemento('button', classe, texto);
    el.type = 'button';
    el.addEventListener('click', acao);
    return el;
  }

  function linkLista(texto, classe) {
    const link = elemento('a', classe, texto);
    link.href = destinoLista;
    return link;
  }

  function atualizarTexto(el, texto) {
    if (el && el.textContent !== texto) el.textContent = texto;
  }

  function salvoRelativo(timestamp) {
    if (!timestamp) return 'Salvamento sem data';
    const minutos = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
    if (minutos === 0) return 'Salvo agora';
    if (minutos < 60) return 'Salvo ' + relativo.format(-minutos, 'minute');
    if (minutos < 1440) return 'Salvo ' + relativo.format(-Math.floor(minutos / 60), 'hour');
    return 'Salvo ' + relativo.format(-Math.floor(minutos / 1440), 'day');
  }

  function rotuloData(valor, formato = dataLonga) {
    if (!valor) return '';
    // Uma data sem horário representa um dia local, inclusive a oeste de UTC.
    const data = new Date(/^\d{4}-\d{2}-\d{2}$/.test(valor) ? valor + 'T12:00:00' : valor);
    return Number.isNaN(+data) ? '' : formato.format(data);
  }

  async function modelosGuardados() {
    const modelos = await lerKv('q:/api/form-templates');
    return Array.isArray(modelos) ? modelos : [];
  }

  const modeloDaFicha = (modelos, d) => modelos.find((m) => String(m.id) === String(d.selectedTemplateId));

  function executarNaLista(acao, mensagem) {
    if (tarefaLista) return;
    tarefaLista = true;
    void acao().catch((erro) => {
      console.warn('[vortex-us] rascunhos:', erro);
      aviso(mensagem);
    }).finally(() => { tarefaLista = false; });
  }

  function cartaoRascunho(copia, atualId, modelos, usuario) {
    const d = copia.registro;
    const modelo = modeloDaFicha(modelos, d);
    const n = agruparFotos(d, modelo).reduce((soma, grupo) => soma + grupo.fotos.length, 0);
    const cartao = elemento('article', 'rounded-lg border bg-background p-4 space-y-2');
    const titulo = elemento('div', 'flex flex-wrap items-baseline justify-between gap-2');
    titulo.append(elemento('h2', 'text-base font-semibold', d.unidade || 'Sem unidade'));
    if (copia.clientVisitId === atualId) titulo.append(elemento('span', 'text-xs font-medium text-primary', 'Aberto no app'));
    const quando = [rotuloData(d.dataAtualIso), d.horaInicio, salvoRelativo(copia.salvoEm)].filter(Boolean).join(' · ');
    const ficha = [modelo?.nome, Number.isInteger(d.step) ? 'Etapa ' + (d.step + 1) : null,
      n + (n === 1 ? ' foto' : ' fotos')].filter(Boolean).join(' · ');
    const acoes = elemento('div', 'flex flex-wrap gap-2');
    acoes.append(botao('Retomar', acaoClasse + primaria, () => executarNaLista(
      () => retomar(copia, usuario), 'Não foi possível retomar o rascunho.'
    )));
    if (n) acoes.append(botao('Ver fotos', acaoClasse + secundaria, () => verFotos(d, modelo, false)));
    const excluir = botao('Excluir', acaoClasse + 'text-destructive hover:bg-accent', () => {
      if (!excluir.dataset.confirmar) {
        excluir.dataset.confirmar = '1';
        excluir.textContent = 'Confirmar exclusão';
        return;
      }
      executarNaLista(() => excluirDaLista(copia, usuario), 'Não foi possível excluir o rascunho.');
    });
    acoes.append(excluir);
    cartao.append(titulo, elemento('p', detalheClasse, quando), elemento('p', detalheClasse, ficha), acoes);
    return cartao;
  }

  function montarLista(home) {
    if (!emRascunhos() || !home) {
      painel?.remove();
      painel = null;
      return;
    }
    if (painel?.previousElementSibling === home) return;
    painel?.remove();
    painel = elemento('section', 'max-w-5xl mx-auto space-y-4');
    painel.id = 'vx-lista-rascunhos';
    const cabecalho = elemento('div', 'flex items-center justify-between gap-3');
    const voltar = elemento('a', acaoClasse + secundaria, 'Voltar');
    voltar.href = '/';
    voltar.addEventListener('click', (e) => {
      if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      history.replaceState(history.state, '', '/');
    });
    cabecalho.append(elemento('h1', tituloClasse, 'Rascunhos'), voltar);
    painel.append(cabecalho, elemento('div', 'space-y-3'));
    painel.lastElementChild.append(elemento('p', detalheClasse, 'Carregando…'));
    home.after(painel);
    estadoLista = '';
  }

  function mostrarContagem(home) {
    const linha = document.querySelector('[data-vx="lista-nuvem"]');
    const rotulo = 'Rascunhos (' + (totalCopias ?? 0) + ')';
    atualizarTexto(linha, rotulo);
    if (!home || !totalCopias || emRascunhos()) {
      atalhoHome?.remove();
      atalhoHome = null;
      return;
    }
    if (atalhoHome?.parentElement !== home) {
      atalhoHome?.remove();
      atalhoHome = linkLista(rotulo, acaoClasse + secundaria);
      atalhoHome.dataset.testid = 'vx-rascunhos-home';
      home.prepend(atalhoHome);
    } else atualizarTexto(atalhoHome, rotulo);
  }

  function atualizarLista(usuario, home, nuvem) {
    if (usuario?.id !== usuarioLista) {
      usuarioLista = usuario?.id;
      totalCopias = undefined;
      painel?.lastElementChild.replaceChildren(elemento('p', detalheClasse, 'Carregando…'));
    }
    mostrarContagem(home);
    if (!painel && !home && !nuvem) return;
    const atualizacao = [usuario?.id, usuarioOnline === null, usarSessaoOffline, escopoRascunho(usuario), versaoLista, Boolean(painel)].join('|');
    if (atualizacao === estadoLista) return;
    estadoLista = atualizacao;
    const alvo = painel?.lastElementChild;
    if (!usuario) {
      totalCopias = 0;
      mostrarContagem(home);
      const aguardando = usuario === undefined && navigator.onLine && redeOriginal && !usarSessaoOffline;
      if (alvo) alvo.replaceChildren(elemento('p', detalheClasse, aguardando ? 'Carregando…' : 'Nenhum rascunho disponível.'));
      return;
    }
    void (async () => {
      const db = await bancoCopias();
      const intervalo = intervaloUsuario(usuario.id);
      const minimo = [String(usuario.id), Date.now() - 30 * DIA];
      const recentes = IDBKeyRange.bound(minimo, intervalo.upper);
      const [dados, atual, modelos] = await Promise.all([
        operar(db, 'drafts', 'readonly', (store) => {
          const indice = store.index('porUsuario');
          return alvo ? indice.getAll(recentes) : indice.count(recentes);
        }),
        alvo ? lerAtual(usuario) : null,
        alvo ? modelosGuardados() : [],
      ]);
      if (estadoLista !== atualizacao) return;
      totalCopias = alvo ? dados.length : dados;
      mostrarContagem(home?.isConnected ? home : null);
      if (!alvo?.isConnected) return;
      const cartoes = dados.reverse().map((copia) => cartaoRascunho(copia, atual?.clientVisitId, modelos, usuario));
      alvo.replaceChildren(...(cartoes.length ? cartoes : [elemento('p', detalheClasse, 'Nenhum rascunho guardado.')]));
    })().catch((erro) => {
      erroCopia(erro);
      if (alvo?.isConnected) alvo.replaceChildren(elemento('p', detalheClasse, 'Não foi possível carregar os rascunhos.'));
    });
  }

  function agruparFotos(d, modelo) {
    const grupos = [];
    const incluir = (rotulo, valores) => {
      if (!Array.isArray(valores)) return;
      const fotos = valores.filter((v) => typeof v === 'string' && /^data:(image|video)\//i.test(v));
      if (fotos.length) grupos.push({ rotulo, fotos });
    };
    incluir('Geral', d?.photos);
    incluir('Formulário', d?.templatePhotos);
    for (const [chave, valores] of Object.entries(d?.templateValues || {})) {
      if (!chave.startsWith('custom_')) continue;
      const id = chave.slice(7);
      const campo = modelo?.camposCustom?.find((c) => String(c.id) === id);
      incluir(campo?.label || 'Campo ' + id, valores);
    }
    return grupos;
  }

  const ehVideo = (src) => /^data:video\//i.test(src);

  function abrirTela(titulo, inteira) {
    fecharTela();
    const dialogo = elemento('dialog', 'bg-background text-foreground');
    dialogo.id = 'vx-tela';
    dialogo.dataset.vxTela = inteira ? 'inteira' : 'folha';
    const quadro = elemento('div', 'flex flex-col');
    const topo = elemento('header', 'flex items-center justify-between gap-3 border-b px-4 py-2');
    const rotulo = elemento('h2', 'text-base font-semibold', titulo);
    rotulo.id = 'vx-tela-titulo';
    dialogo.setAttribute('aria-labelledby', rotulo.id);
    const fechar = botao('Fechar', acaoClasse + secundaria, fecharTela);
    fechar.autofocus = true;
    const corpo = elemento('div', 'p-4');
    topo.append(rotulo, fechar);
    quadro.append(topo, corpo);
    dialogo.append(quadro);
    dialogo.addEventListener('close', () => {
      if (telaAberta === dialogo) fecharTela();
    });
    document.body.append(dialogo);
    telaAberta = dialogo;
    if (dialogo.showModal) dialogo.showModal();
    else dialogo.setAttribute('open', '');
    return { dialogo, corpo };
  }

  function fecharTela() {
    telaAberta?.remove();
    telaAberta = null;
  }

  function verFotos(d, modelo, podeRemover, inicio) {
    verGrupos(agruparFotos(d, modelo), podeRemover, inicio);
  }

  function verGrupos(grupos, podeRemover, inicio) {
    const fotos = grupos.flatMap(({ fotos }) => fotos);
    if (!fotos.length) return;
    const { dialogo, corpo } = abrirTela('Fotos', true);
    let indice = -1;
    let toque;
    const renderizar = () => {
      const tamanho = fotos.reduce((soma, foto) => soma + foto.length, 0) / 1e6;
      const resumo = elemento('p', detalheClasse,
        fotos.length + (fotos.length === 1 ? ' foto' : ' fotos') + ' · ' +
        tamanho.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' MB');
      corpo.replaceChildren(resumo);
      if (indice < 0) {
        let posicao = 0;
        for (const grupo of grupos) {
          const secao = elemento('section', 'space-y-2 mt-4');
          const grade = elemento('div', 'grid gap-2');
          grade.style.gridTemplateColumns = 'repeat(auto-fill, minmax(100px, 1fr))';
          grupo.fotos.forEach((src, ordem) => {
            const i = posicao++;
            const imagem = elemento(ehVideo(src) ? 'video' : 'img', 'w-full h-full object-cover');
            imagem.src = src;
            if (ehVideo(src)) imagem.preload = 'metadata';
            else { imagem.alt = ''; imagem.loading = 'lazy'; }
            const item = botao('', 'rounded-md border bg-muted overflow-hidden', () => navegar(i));
            item.style.aspectRatio = '1';
            item.setAttribute('aria-label', grupo.rotulo + ' · ' + (ehVideo(src) ? 'Vídeo ' : 'Foto ') + (ordem + 1));
            item.append(imagem);
            grade.append(item);
          });
          secao.append(elemento('h3', 'font-medium', grupo.rotulo), grade);
          corpo.append(secao);
        }
        return;
      }
      const src = fotos[indice];
      const midia = elemento(ehVideo(src) ? 'video' : 'img', 'mx-auto max-w-full object-contain');
      midia.style.maxHeight = 'calc(100dvh - 190px)';
      midia.src = src;
      if (ehVideo(src)) {
        midia.controls = true;
        midia.playsInline = true;
      } else {
        midia.alt = 'Foto ' + (indice + 1);
      }
      const acoes = elemento('div', 'flex flex-wrap items-center justify-center gap-2 my-3');
      const anterior = botao('Anterior', acaoClasse + secundaria, () => navegar(indice - 1));
      const proxima = botao('Próxima', acaoClasse + secundaria, () => navegar(indice + 1));
      anterior.disabled = indice === 0;
      proxima.disabled = indice === fotos.length - 1;
      acoes.append(anterior, elemento('span', detalheClasse, (indice + 1) + ' / ' + fotos.length), proxima,
        botao('Ver todas', acaoClasse + secundaria, () => navegar(-1)));
      const recado = elemento('p', detalheClasse);
      recado.setAttribute('role', 'status');
      if (podeRemover) acoes.append(botao('Remover', acaoClasse + 'text-destructive hover:bg-accent', () => {
        const miniatura = Array.from(document.querySelectorAll(SELETOR_MIDIA)).find((el) => el.getAttribute('src') === src);
        const remover = miniatura?.parentElement.querySelector(':scope > button.bg-destructive');
        if (!remover) {
          recado.textContent = 'Vá até a etapa onde está esta foto para removê-la';
          return;
        }
        // Passa pela mesma confirmação do X da miniatura.
        remover.click();
      }));
      corpo.append(acoes, recado, midia);
    };
    function navegar(posicao) {
      if (posicao < -1 || posicao >= fotos.length || posicao === indice) return;
      indice = posicao;
      renderizar();
      dialogo.scrollTop = 0;
      dialogo.querySelector('header button')?.focus();
    }
    dialogo.addEventListener('keydown', (e) => {
      if (indice < 0 || e.target.tagName === 'VIDEO') return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        navegar(Math.max(0, indice + (e.key === 'ArrowLeft' ? -1 : 1)));
      }
    });
    corpo.addEventListener('touchstart', (e) => {
      toque = e.touches.length === 1 && e.target.tagName !== 'VIDEO' ? e.touches[0] : null;
    }, { passive: true });
    corpo.addEventListener('touchend', (e) => {
      if (indice < 0 || !toque) return;
      const fim = e.changedTouches[0];
      const dx = fim.clientX - toque.clientX;
      const dy = fim.clientY - toque.clientY;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) navegar(Math.max(0, indice + (dx < 0 ? 1 : -1)));
      toque = null;
    }, { passive: true });
    renderizar();
    if (inicio) navegar(fotos.indexOf(inicio));
  }

  const criticidades = {
    critica: ['Crítica', 'text-destructive'],
    alta: ['Alta', 'text-orange-700 dark:text-orange-400'],
    media: ['Média', 'text-amber-700 dark:text-amber-400'],
    baixa: ['Baixa', 'text-blue-700 dark:text-blue-400'],
  };

  function mostrarPendentes() {
    const d = lerRascunho();
    const { itens, atualizadoEm } = pendentesDaUnidade(d?.unidade);
    if (!itens.length) return;
    const { corpo } = abrirTela('Apontamentos pendentes', false);
    corpo.classList.add('space-y-3');
    corpo.append(elemento('p', 'font-medium', d.unidade));
    if (atualizadoEm) corpo.append(elemento('p', detalheClasse,
      'Atualizado em ' + rotuloData(atualizadoEm, dataCurta) + ' ' + horaDe(new Date(atualizadoEm))));
    for (const item of itens) {
      const [rotulo, cor] = Object.hasOwn(criticidades, item.criticidade) ? criticidades[item.criticidade] : ['—', ''];
      const cartao = elemento('article', 'rounded-md border bg-background p-3 space-y-1');
      const meta = elemento('div', 'flex gap-2 text-xs');
      meta.append(elemento('span', 'font-medium ' + cor, rotulo), elemento('span', 'text-muted-foreground', rotuloData(item.ocorridoEm)));
      cartao.append(elemento('h3', 'font-medium', item.titulo || 'Sem título'), meta);
      if (item.relato) {
        const texto = item.relato;
        if (texto.length > 150) {
          const detalhes = elemento('details', detalheClasse);
          const sumario = elemento('summary', 'cursor-pointer', texto.slice(0, 150).trimEnd() + '…');
          detalhes.append(sumario, elemento('p', 'whitespace-pre-wrap', texto));
          detalhes.addEventListener('toggle', () => {
            sumario.textContent = detalhes.open ? 'Recolher relato' : texto.slice(0, 150).trimEnd() + '…';
          });
          cartao.append(detalhes);
        } else cartao.append(elemento('p', detalheClasse, texto));
      }
      corpo.append(cartao);
    }
  }

  function posicionarPilulas() {
    if (!pilulas?.isConnected) return;
    const rodape = document.querySelector('[data-testid="button-salvar-rascunho"]')?.closest('.border-t');
    const caixa = rodape?.getBoundingClientRect();
    const acima = caixa && caixa.top > innerHeight / 2 && caixa.bottom > innerHeight - 80 && caixa.top < innerHeight;
    pilulas.style.bottom = acima
      ? Math.ceil(innerHeight - caixa.top + 8) + 'px' : 'max(12px, env(safe-area-inset-bottom))';
  }

  function montarPilulas(d) {
    const main = naVisita() && document.querySelector(seletorMain);
    const pendentes = pendentesDaUnidade(d?.unidade).itens.length;
    if (!main || !pendentes) {
      pilulas?.remove();
      pilulas = null;
      document.querySelector('[data-vx-pilulas]')?.removeAttribute('data-vx-pilulas');
      return;
    }
    if (!pilulas?.isConnected) {
      pilulas = elemento('div', 'flex flex-wrap justify-end gap-2');
      pilulas.id = 'vx-pilulas';
      const alertas = botao('', acaoClasse + 'rounded-full border border-amber-500 bg-background text-amber-700 dark:text-amber-400 shadow-sm', mostrarPendentes);
      alertas.dataset.testid = 'vx-pendentes';
      pilulas.append(alertas);
      document.body.append(pilulas);
    }
    main.setAttribute('data-vx-pilulas', '');
    atualizarTexto(pilulas.lastElementChild, pendentes + (pendentes === 1 ? ' pendente' : ' pendentes'));
    posicionarPilulas();
  }

  // ── Histórico desta unidade (Nova Visita) ─────────────────────────────────
  // Etapa 2: card logo abaixo do select-unidade. Etapas seguintes: faixa no topo
  // do formulário que expande o mesmo resumo no lugar. Dados só da base local;
  // nada abre detalhes, exceto "Resolver" no apontamento aberto.
  const ORDEM_CRITICIDADE = { critica: 0, alta: 1, media: 2, baixa: 3 };
  const VERMELHO = 'bg-red-100 text-red-700 dark:bg-red-900/60 dark:text-red-300';
  const SELOS = {
    critica: ['Crítica', VERMELHO],
    alta: ['Alta', VERMELHO],
    media: ['Média', 'bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300'],
    baixa: ['Baixa', 'bg-muted text-muted-foreground'],
  };
  const ROTULO_ORIGEM = { manual: 'Manual', visita: 'Visita' };
  const ROTULO_RESOLUTIVIDADE = { resolvido: 'Resolvido', parcialmente_resolvido: 'Parcialmente resolvido', paliativa: 'Paliativa' };
  const FILTRO_HISTORICO = 'vxFiltroHistorico_v1';
  const classeSecao = 'text-xs font-semibold uppercase tracking-wider text-muted-foreground';
  const classeLink = 'text-xs font-medium text-primary hover:underline';
  const classePequeno = 'inline-flex items-center justify-center h-8 px-3 rounded-md border bg-background text-xs font-medium hover:bg-accent';
  const classeCampo = 'flex w-full rounded-md border border-input bg-background px-3 text-base md:text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const estadoUnidadeInicial = (unidade) => ({ unidade, mostrarResolvidos: false, resolucoesAbertas: false, faixaAberta: false, form: null, apAberto: null, visAberta: null });
  let painelUnidade = null;
  let uiUnidade = estadoUnidadeInicial('');
  let versaoUi = 0;
  let resumoCache = { chave: '', info: null };

  const listaDe = (dados) => Array.isArray(dados) ? dados : Array.isArray(dados?.items) ? dados.items : [];
  const quandoDe = (item) => Date.parse(item?.ocorridoEm || item?.criadoEm) || 0;

  function quandoVisita(data, hora, reserva) {
    const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(data || '');
    const iso = br ? `${br[3]}-${br[2]}-${br[1]}` : /^\d{4}-\d{2}-\d{2}/.test(data || '') ? data.slice(0, 10) : null;
    const horario = /^\d{2}:\d{2}/.test(hora || '') ? hora.slice(0, 5) : '12:00';
    const t = iso ? Date.parse(iso + 'T' + horario + ':00') : NaN;
    return Number.isNaN(t) ? Date.parse(reserva) || 0 : t;
  }

  function resumoDaUnidade(usuario, escopo, unidade) {
    const chave = [usuario.id, escopo, normalizar(unidade), versaoBase].join('|');
    if (resumoCache.chave === chave) return resumoCache.info;
    const prefixo = usuario.id + '|' + escopo + '|';
    const agora = Date.now();
    const entradas = [...baseMemoria.values()].filter((r) => r.chave.startsWith(prefixo) && agora - r.em <= VALIDADE_BASE);
    const nome = normalizar(unidade);
    const daUnidade = (x) => normalizar(x?.unidade) === nome;
    const apontamentosBase = entradas.find((r) => r.rota === '/api/apontamentos');
    const resolucoesBase = entradas.find((r) => r.rota === '/api/resolucoes');
    const resolucoes = new Map();
    for (const r of entradas) {
      // Páginas filtradas só completam a lista completa se forem mais novas que ela.
      if (!r.rota.startsWith('/api/resolucoes') || (resolucoesBase && r !== resolucoesBase && r.em <= resolucoesBase.em)) continue;
      for (const x of listaDe(r.dados)) if (x?.id != null) resolucoes.set(String(x.id), x);
    }
    const fila = [...filaMemoria.values()].filter((f) => f.userId === String(usuario.id) && f.escopo === escopo);
    for (const f of fila) {
      if (f.estado === 'enviado' && f.resposta?.id != null && !resolucoes.has(String(f.resposta.id))) resolucoes.set(String(f.resposta.id), f.resposta);
    }
    const vinculados = new Set([...resolucoes.values()].flatMap((r) => r.apontamentosVinculadosIds || []).map(String));
    const resolvido = (a) => vinculados.has(String(a.id)) || a.tratativaStatus === 'resolvido';
    const apontamentos = listaDe(apontamentosBase?.dados).filter(daUnidade);
    const abertos = apontamentos.filter((a) => !resolvido(a)).sort((a, b) =>
      (ORDEM_CRITICIDADE[a.criticidade] ?? 4) - (ORDEM_CRITICIDADE[b.criticidade] ?? 4) || quandoDe(b) - quandoDe(a));
    const resolvidos = apontamentos.filter(resolvido).sort((a, b) => quandoDe(b) - quandoDe(a));
    const visitas = new Map();
    const fontesVisitas = [];
    for (const r of entradas) {
      if (r.rota === '/api/visitas' || r.rota === '/api/visitas?incluirExcluidas=1') {
        fontesVisitas.push(r);
        for (const v of listaDe(r.dados)) {
          if (v?.id == null || v.deletedAt || !daUnidade(v)) continue;
          visitas.set(String(v.id), { id: String(v.id), quando: quandoVisita(v.data, v.horaInicio, v.createdAt), tipo: v.tipoVisita, motivo: v.motivoVisita, tecnico: v.tecnico, bruto: v });
        }
      }
    }
    for (const r of entradas) {
      if (!r.rota.startsWith('/api/historico-visitas')) continue;
      for (const it of listaDe(r.dados)) {
        const id = it?.visitaId || it?.visita?.id;
        if (!id || !it.visita || it.visita.deletedAt || !daUnidade(it) || visitas.has(String(id))) continue;
        visitas.set(String(id), { id: String(id), quando: quandoVisita(it.data, it.hora, it.createdAt), tipo: it.tipoVisita, motivo: it.motivoVisita, tecnico: it.tecnico, bruto: { ...it.visita, data: it.visita.data ?? it.data, horaInicio: it.visita.horaInicio ?? it.hora } });
      }
    }
    const visitasTodas = [...visitas.values()].sort((a, b) => b.quando - a.quando);
    const usadas = [apontamentosBase, resolucoesBase, fontesVisitas[0]].filter(Boolean);
    const info = {
      temDados: usadas.length > 0,
      em: usadas.length ? Math.min(...usadas.map((r) => r.em)) : 0,
      abertos,
      resolvidos,
      visitasTodas,
      visitas: visitasTodas.slice(0, 3),
      resolucoes: [...resolucoes.values()].filter(daUnidade).sort((a, b) => quandoDe(b) - quandoDe(a)),
      fila: new Map(fila.filter((f) => f.estado !== 'enviado').map((f) => [f.apontamentoId, f])),
    };
    resumoCache = { chave, info };
    return info;
  }

  function textoAtualizado(em) {
    if (!em) return '';
    const data = new Date(em);
    const hoje = new Date().toDateString() === data.toDateString();
    return 'atualizado ' + (hoje ? '' : dataCurta.format(data) + ' ') + horaDe(data);
  }

  const unidadeCurta = (unidade) => String(unidade || '').split(' - ')[0].trim() || unidade;

  function redesenharUnidade() {
    versaoUi++;
    atualizarHistoricoUnidade(true);
  }

  // O Histórico não aceita unidade na URL: a busca ("local de atendimento ou técnico") recebe o nome.
  function aplicarFiltroHistorico() {
    if (location.pathname !== '/historico') return;
    const pedido = lerJson(ss, FILTRO_HISTORICO);
    if (!pedido) return;
    if (!(Date.now() - pedido.em < 20000)) { removeItem.call(ss, FILTRO_HISTORICO); return; }
    const campo = document.querySelector('input[data-testid="input-busca"]');
    if (!campo) return;
    removeItem.call(ss, FILTRO_HISTORICO);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(campo, pedido.unidade);
    campo.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function montarIndicadorHistorico() {
    const marca = copiaHistorico?.tela === '/minhas-visitas' ? 'minhas-visitas-copia' : 'historico-copia';
    for (const velho of document.querySelectorAll('[data-vx="historico-copia"], [data-vx="minhas-visitas-copia"]')) {
      if (velho.dataset.vx !== marca) velho.remove();
    }
    let el = document.querySelector('[data-vx="' + marca + '"]');
    const naTela = copiaHistorico && location.pathname.replace(/\/$/, '') === copiaHistorico.tela;
    const titulo = naTela ? document.querySelector(seletorMain + ' h1') : null;
    if (!titulo?.parentElement) {
      el?.remove();
      return;
    }
    if (el?.parentElement !== titulo.parentElement) {
      el?.remove();
      el = elemento('p', 'mt-1 text-xs text-muted-foreground');
      el.dataset.vx = marca;
      el.setAttribute('role', 'status');
      titulo.parentElement.append(el);
    }
    const { estado, em } = copiaHistorico;
    const quando = new Date(em);
    atualizarTexto(el, estado === 'atualizando' ? 'atualizando…'
      : estado === 'atualizado' ? 'atualizado às ' + horaDe(quando)
      : 'cópia de ' + dataCurta.format(quando) + ' ' + horaDe(quando));
  }

  function cabecalhoSecao(texto, contador, cor) {
    const linha = elemento('div', 'flex items-center gap-2');
    linha.append(elemento('h4', classeSecao, texto));
    if (contador != null) {
      linha.append(elemento('span', 'inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold ' + cor, String(contador)));
    }
    return linha;
  }

  function formularioResolver(apontamento) {
    const form = uiUnidade.form;
    const caixa = elemento('div', 'space-y-2 rounded-md border bg-card p-3');
    caixa.dataset.vx = 'form-resolver';
    const id = 'vx-res-' + String(apontamento.id).replace(/[^\w-]/g, '');
    const rotulo = (texto, alvo) => {
      const l = elemento('label', 'block text-xs font-medium text-foreground', texto);
      l.htmlFor = alvo;
      return l;
    };
    const tipo = elemento('select', classeCampo + ' h-10');
    tipo.id = id + '-tipo';
    for (const [valor, texto] of RESOLUTIVIDADES) {
      const opcao = elemento('option', '', texto);
      opcao.value = valor;
      tipo.append(opcao);
    }
    tipo.value = form.resolutividade;
    tipo.addEventListener('change', () => { form.resolutividade = tipo.value; });
    const titulo = elemento('input', classeCampo + ' h-10');
    titulo.id = id + '-titulo';
    titulo.value = form.titulo;
    titulo.addEventListener('input', () => { form.titulo = titulo.value; });
    const relato = elemento('textarea', classeCampo + ' min-h-20 py-2');
    relato.id = id + '-relato';
    relato.value = form.relato;
    relato.addEventListener('input', () => { form.relato = relato.value; });
    const erro = elemento('p', 'text-xs text-destructive', form.erro || '');
    erro.setAttribute('role', 'alert');
    erro.hidden = !form.erro;
    const acoes = elemento('div', 'flex justify-end gap-2');
    const cancelar = botao('Cancelar', classePequeno, () => { uiUnidade.form = null; redesenharUnidade(); });
    const registrar = botao(form.enviando ? 'Registrando…' : 'Registrar',
      'inline-flex items-center justify-center h-8 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 disabled:opacity-50', async () => {
        if (form.enviando) return;
        if (!form.relato.trim()) {
          form.erro = 'Descreva a solução.';
          redesenharUnidade();
          return;
        }
        form.erro = '';
        form.enviando = true;
        redesenharUnidade();
        let resultado;
        try {
          resultado = await registrarResolucao(apontamento, form);
        } catch (falha) {
          console.warn('[vortex-us] registrar resolução:', falha);
          resultado = { ok: false, erro: 'Não foi possível registrar.' };
        }
        form.enviando = false;
        if (resultado.ok) {
          if (uiUnidade.form === form) uiUnidade.form = null;
        } else form.erro = resultado.erro;
        redesenharUnidade();
      });
    registrar.disabled = Boolean(form.enviando);
    cancelar.disabled = Boolean(form.enviando);
    acoes.append(cancelar, registrar);
    caixa.append(rotulo('Resolutividade', tipo.id), tipo, rotulo('Título (opcional)', titulo.id), titulo,
      rotulo('Descrição da solução', relato.id), relato, erro, acoes);
    return caixa;
  }

  function detalhesApontamento(apontamento) {
    const caixa = elemento('div', 'space-y-1.5 text-sm');
    caixa.dataset.vx = 'ap-detalhes';
    const [rotuloCrit, corCrit] = Object.hasOwn(criticidades, apontamento.criticidade) ? criticidades[apontamento.criticidade] : ['—', ''];
    caixa.append(elemento('p', 'font-medium break-words', apontamento.titulo || 'Sem título'));
    const meta = elemento('div', 'flex flex-wrap gap-2 text-xs');
    const origem = ROTULO_ORIGEM[apontamento.origem ?? 'manual'] ?? apontamento.origem;
    meta.append(elemento('span', 'font-medium ' + corCrit, rotuloCrit),
      elemento('span', 'text-muted-foreground', rotuloData(apontamento.ocorridoEm || apontamento.criadoEm, dataHora)),
      elemento('span', 'text-muted-foreground', origem));
    caixa.append(meta);
    if (apontamento.registradoPorNome) caixa.append(elemento('p', 'text-xs text-muted-foreground', 'Registrado por ' + apontamento.registradoPorNome));
    if (apontamento.relato) caixa.append(elemento('p', detalheClasse + ' whitespace-pre-wrap break-words', apontamento.relato));
    const evidencias = (Array.isArray(apontamento.evidencias) ? apontamento.evidencias : [])
      .filter((e) => (typeof e === 'string' ? e : e?.url)).length;
    if (evidencias) caixa.append(elemento('p', 'text-xs text-muted-foreground', evidencias + (evidencias === 1 ? ' evidência' : ' evidências')));
    return caixa;
  }

  function itemApontamento(apontamento, info, aberto) {
    const li = elemento('li', 'rounded-md border bg-background p-2.5 space-y-2');
    const expandido = uiUnidade.apAberto === String(apontamento.id);
    const linha = botao('', 'flex w-full items-start gap-2 text-left', () => {
      uiUnidade.apAberto = expandido ? null : String(apontamento.id);
      redesenharUnidade();
    });
    linha.dataset.vx = 'ap-linha';
    linha.setAttribute('aria-expanded', String(expandido));
    const [rotulo, cor] = SELOS[apontamento.criticidade] || ['—', 'bg-muted text-muted-foreground'];
    linha.append(
      elemento('span', 'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ' + cor, rotulo),
      elemento('span', 'min-w-0 flex-1 text-sm leading-snug break-words' + (expandido ? '' : ' line-clamp-2'), apontamento.titulo || apontamento.relato || 'Sem descrição'),
      elemento('span', 'shrink-0 text-xs text-muted-foreground tabular-nums', rotuloData(apontamento.ocorridoEm || apontamento.criadoEm, dataCurta)),
      elemento('span', 'shrink-0 text-xs text-muted-foreground', expandido ? '▴' : '▾'),
    );
    li.append(linha);
    if (expandido) li.append(detalhesApontamento(apontamento));
    const fila = info.fila.get(String(apontamento.id));
    const acoes = elemento('div', 'flex flex-wrap items-center justify-end gap-2');
    if (!aberto) acoes.append(elemento('span', 'text-xs text-muted-foreground', 'resolvido'));
    else if (fila?.estado === 'pendente' || fila?.estado === 'enviando') {
      acoes.append(elemento('span', 'text-xs font-medium text-amber-700 dark:text-amber-400', 'pendente de envio'));
    } else {
      if (fila?.estado === 'rejeitado') acoes.append(elemento('span', 'min-w-0 flex-1 text-xs text-destructive', 'Envio recusado: ' + fila.erro));
      if (uiUnidade.form?.apId !== String(apontamento.id)) {
        acoes.append(botao('Resolver', classePequeno, () => {
          uiUnidade.form = { apId: String(apontamento.id), resolutividade: 'resolvido', titulo: '', relato: '', erro: '', enviando: false };
          redesenharUnidade();
          painelUnidade?.querySelector('[data-vx="form-resolver"] textarea')?.focus();
        }));
      }
    }
    if (acoes.childElementCount) li.append(acoes);
    if (aberto && uiUnidade.form?.apId === String(apontamento.id)) li.append(formularioResolver(apontamento));
    return li;
  }

  const TIPOS_CAMPO_IGNORADOS = new Set(['foto', 'assinatura', 'geo', 'apontamento_critico', 'registro_resolucao']);

  // Texto de um campo de modelo, como o app (hte): vazio e tipos sem texto ficam de fora.
  function textoCampoCustom(meta, valor) {
    if (valor == null || valor === '' || !meta || TIPOS_CAMPO_IGNORADOS.has(meta.tipo)) return '';
    if (meta.tipo === 'agendar_retorno') {
      if (!valor || typeof valor !== 'object' || Array.isArray(valor) || !valor.data) return '';
      const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(valor.data);
      const dia = iso ? iso[3] + '/' + iso[2] + '/' + iso[1] : valor.data;
      return valor.hora ? dia + ' às ' + valor.hora : dia;
    }
    if (Array.isArray(valor)) return valor.filter((x) => x == null || typeof x !== 'object').map(String).join(', ');
    if (typeof valor === 'boolean') return valor ? 'Sim' : 'Não';
    if (typeof valor === 'object') return '';
    const iso = meta.tipo === 'data' && typeof valor === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(valor);
    return iso ? iso[3] + '/' + iso[2] + '/' + iso[1] : DATA_URL.test(String(valor)) ? '' : String(valor);
  }

  function linhaDetalhe(rotulo, valor) {
    const linha = elemento('div', 'space-y-0.5');
    linha.append(elemento('p', 'text-xs text-muted-foreground', rotulo),
      elemento('p', 'text-sm whitespace-pre-wrap break-words', valor));
    return linha;
  }

  function urlFichaCompleta(v) {
    const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v.data || '');
    const dia = br ? br[3] + '-' + br[2] + '-' + br[1] : /^\d{4}-\d{2}-\d{2}/.test(v.data || '') ? v.data.slice(0, 10) : '';
    return '/historico?' + new URLSearchParams(dia ? { dataDe: dia, dataAte: dia, vx_ficha: v.id } : { vx_ficha: v.id });
  }

  function detalhesVisita(visita, abrirHistorico = true) {
    const v = visita.bruto || {};
    const caixa = elemento('div', 'space-y-2 pt-1');
    caixa.dataset.vx = 'vis-detalhes';
    const campos = [];
    const lista = (x) => (Array.isArray(x) ? x.filter(Boolean).map(String).join(', ') : '');
    campos.push(['Data', v.data]);
    campos.push(['Horário', v.horaInicio && v.horaFim ? v.horaInicio + '–' + v.horaFim : v.horaInicio]);
    campos.push(['Tipo de visita', v.tipoVisita]);
    campos.push(['Motivo', v.motivoVisita]);
    campos.push(['Status do atendimento', [v.statusAtendimento, v.justificativaNaoAtendido].filter(Boolean).join(' — ')]);
    campos.push(['Setores visitados', lista(v.setores)]);
    const ids = Array.isArray(v.sistemas) ? v.sistemas : [];
    campos.push(['Sistemas', ids.map((id) => v.sistemasLabels?.[id] ?? id).join(', ')]);
    for (const [id, mods] of Object.entries(v.modulos || {})) {
      if (lista(mods)) campos.push(['Módulos (' + (v.sistemasLabels?.[id] ?? id) + ')', lista(mods)]);
    }
    campos.push(['Observações', v.observacoes]);
    campos.push(['Técnico', [v.tecnico, v.tecnicoCargo].filter(Boolean).join(' — ')]);
    campos.push(['Responsável', [v.responsavelNome, v.responsavelCargo].filter(Boolean).join(' — ')]);
    for (const meta of Array.isArray(v.customFieldsMeta) ? v.customFieldsMeta : []) {
      campos.push([meta.label || String(meta.id), textoCampoCustom(meta, v.customFields?.['custom_' + meta.id])]);
    }
    for (const [rotulo, valor] of campos) if (valor) caixa.append(linhaDetalhe(rotulo, valor));
    if (!abrirHistorico) return caixa;
    if (v.totalFotos > 0) caixa.append(elemento('p', 'text-xs text-muted-foreground', v.totalFotos + (v.totalFotos === 1 ? ' foto' : ' fotos') + ' na ficha completa'));
    // Sem como abrir o detalhe nativo (zte) com segurança de dentro da Nova Visita: vai em nova aba.
    // Com o script do GLPI, vx_ficha abre a ficha; sem ele, o dia fica filtrado.
    const acoes = elemento('div', 'flex justify-end');
    acoes.append(botao('Abrir ficha completa', classePequeno, () => {
      window.open(urlFichaCompleta({ id: visita.id, data: v.data }), '_blank', 'noopener');
    }));
    caixa.append(acoes);
    return caixa;
  }

  function itemVisita(visita, expandido, alternar) {
    const li = elemento('li', 'text-sm leading-snug break-words');
    const linha = botao('', 'flex w-full items-start gap-1 text-left', alternar);
    linha.dataset.vx = 'vis-linha';
    linha.setAttribute('aria-expanded', String(expandido));
    linha.append(elemento('span', 'font-medium tabular-nums', visita.quando ? dataCurta.format(new Date(visita.quando)) : '—'),
      elemento('span', 'min-w-0 flex-1 text-muted-foreground', [''].concat([visita.tipo, visita.motivo, visita.tecnico].filter(Boolean)).join(' · ')),
      elemento('span', 'shrink-0 text-xs text-muted-foreground', expandido ? '▴' : '▾'));
    li.append(linha);
    if (expandido) li.append(detalhesVisita(visita));
    return li;
  }

  // Janela sobreposta (não muda a rota nem toca no rascunho) com todas as visitas da unidade.
  function abrirVisitasDaUnidade(unidade, visitas) {
    const { corpo } = abrirTela('Visitas · ' + unidadeCurta(unidade), true);
    corpo.dataset.vx = 'visitas-unidade';
    let aberta = null;
    const renderizar = () => {
      if (!visitas.length) {
        corpo.replaceChildren(elemento('p', detalheClasse, 'Nenhuma visita desta unidade neste aparelho.'));
        return;
      }
      const ul = elemento('ul', 'space-y-3');
      for (const v of visitas) {
        const li = itemVisita(v, aberta === v.id, () => { aberta = aberta === v.id ? null : v.id; renderizar(); });
        li.className += ' rounded-md border bg-background p-2.5';
        ul.append(li);
      }
      corpo.replaceChildren(ul);
    };
    renderizar();
  }

  function secoesDaUnidade(info) {
    const secoes = [];
    const vazio = (texto) => elemento('p', 'text-sm text-muted-foreground', texto);

    const abertos = elemento('div', 'px-4 py-3 space-y-2');
    abertos.dataset.vx = 'abertos';
    abertos.append(cabecalhoSecao('Apontamentos abertos', info.abertos.length,
      info.abertos.length ? 'bg-destructive text-destructive-foreground' : 'bg-muted text-muted-foreground'));
    const lista = elemento('ul', 'space-y-2');
    for (const a of info.abertos) lista.append(itemApontamento(a, info, true));
    if (uiUnidade.mostrarResolvidos) for (const a of info.resolvidos) lista.append(itemApontamento(a, info, false));
    abertos.append(lista.childElementCount ? lista : vazio('Nenhum apontamento aberto.'));
    if (info.resolvidos.length) {
      abertos.append(botao((uiUnidade.mostrarResolvidos ? 'ocultar resolvidos (' : 'mostrar resolvidos (') + info.resolvidos.length + ')', classeLink, () => {
        uiUnidade.mostrarResolvidos = !uiUnidade.mostrarResolvidos;
        redesenharUnidade();
      }));
    }
    secoes.push(abertos);

    const visitas = elemento('div', 'px-4 py-3 space-y-2');
    visitas.dataset.vx = 'visitas';
    visitas.append(cabecalhoSecao('Últimas visitas'));
    if (info.visitas.length) {
      const ul = elemento('ul', 'space-y-1');
      for (const v of info.visitas) ul.append(itemVisita(v, uiUnidade.visAberta === v.id, () => {
        uiUnidade.visAberta = uiUnidade.visAberta === v.id ? null : v.id;
        redesenharUnidade();
      }));
      visitas.append(ul);
    } else visitas.append(vazio('Nenhuma visita registrada.'));
    const unidade = uiUnidade.unidade;
    const todas = info.visitasTodas;
    visitas.append(botao('Ver todo o histórico', classePequeno, () => abrirVisitasDaUnidade(unidade, todas)));
    secoes.push(visitas);

    const resolucoes = elemento('div', 'px-4 py-3 space-y-2');
    resolucoes.dataset.vx = 'resolucoes';
    const alternar = botao('', 'flex w-full items-center gap-2 text-left', () => {
      uiUnidade.resolucoesAbertas = !uiUnidade.resolucoesAbertas;
      redesenharUnidade();
    });
    alternar.setAttribute('aria-expanded', String(uiUnidade.resolucoesAbertas));
    alternar.append(cabecalhoSecao('Resoluções', info.resolucoes.length, 'bg-muted text-muted-foreground'),
      elemento('span', 'ml-auto text-xs text-muted-foreground', uiUnidade.resolucoesAbertas ? '▴' : '▾'));
    resolucoes.append(alternar);
    if (uiUnidade.resolucoesAbertas) {
      if (info.resolucoes.length) {
        const ul = elemento('ul', 'space-y-1');
        for (const r of info.resolucoes) {
          const li = elemento('li', 'text-sm leading-snug break-words');
          li.append(elemento('span', 'font-medium tabular-nums', rotuloData(r.ocorridoEm || r.criadoEm, dataCurta) || '—'),
            elemento('span', 'text-muted-foreground', ' · ' + [ROTULO_RESOLUTIVIDADE[r.resolutividade] || r.resolutividade, r.titulo || r.relato].filter(Boolean).join(' · ')));
          ul.append(li);
        }
        resolucoes.append(ul);
      } else resolucoes.append(vazio('Nenhuma resolução.'));
    }
    secoes.push(resolucoes);
    return secoes;
  }

  function corpoDaUnidade(info, buscando) {
    if (info.temDados) {
      const corpo = elemento('div', 'divide-y');
      corpo.append(...secoesDaUnidade(info));
      return corpo;
    }
    return elemento('p', 'px-4 py-3 text-sm text-muted-foreground', buscando ? 'Carregando…' : 'Sem dados desta unidade neste aparelho ainda.');
  }

  function alvoHistoricoUnidade() {
    if (!naVisita()) return null;
    const gatilho = document.querySelector('button[data-testid="select-unidade"]');
    if (gatilho) {
      const vazio = gatilho.hasAttribute('data-placeholder');
      // Offline com a lista vazia, o Select fica em branco mesmo com valor: usa o rascunho.
      const valor = gatilho.querySelector(':scope > span:not([aria-hidden="true"])') || gatilho;
      const unidade = vazio ? '' : valor.textContent.trim() || lerRascunho()?.unidade || '';
      return { modo: 'painel', ancora: gatilho.closest('.space-y-3') || gatilho.parentElement, unidade };
    }
    const etapas = document.querySelector('[data-testid="swipe-container"]');
    if (!etapas || etapas.querySelector('[data-testid="select-formulario"]')) return null;
    const titulo = etapas.querySelector('h2');
    const unidade = lerRascunho()?.unidade;
    if (!titulo?.parentElement || !unidade) return null;
    return { modo: 'faixa', ancora: titulo.parentElement, unidade };
  }

  function atualizarHistoricoUnidade(forcar = false) {
    const alvo = alvoHistoricoUnidade();
    const usuario = usuarioAtual();
    if (!alvo?.unidade || !alvo.ancora || !usuario) {
      painelUnidade?.remove();
      painelUnidade = null;
      return;
    }
    const escopo = escopoApi();
    void carregarEscopo(usuario.id, escopo);
    void carregarFila();
    if (normalizar(alvo.unidade) !== normalizar(uiUnidade.unidade)) {
      uiUnidade = estadoUnidadeInicial(alvo.unidade);
      atualizarBaseDoPainel(usuario, escopo);
    }
    const tipo = alvo.modo === 'painel' ? 'historico-unidade' : 'faixa-unidade';
    if (!painelUnidade?.isConnected || painelUnidade.dataset.vx !== tipo || painelUnidade.previousElementSibling !== alvo.ancora) {
      painelUnidade?.remove();
      painelUnidade = elemento(alvo.modo === 'painel' ? 'section' : 'div',
        'rounded-lg border bg-card text-card-foreground shadow-sm' + (alvo.modo === 'faixa' ? ' mb-6' : ''));
      painelUnidade.dataset.vx = tipo;
      // O app ignora gestos de troca de etapa em [data-no-swipe].
      painelUnidade.setAttribute('data-no-swipe', '');
      alvo.ancora.after(painelUnidade);
      forcar = true;
    }
    const info = resumoDaUnidade(usuario, escopo, alvo.unidade);
    const buscando = navigator.onLine && ['/api/apontamentos', '/api/resolucoes', '/api/visitas']
      .some((rota) => emVoo.has(chaveBase(usuario.id, { escopo, rota })));
    const assinatura = [tipo, uiUnidade.unidade, versaoBase, versaoUi, navigator.onLine, buscando].join('|');
    if (!forcar && painelUnidade.dataset.vxAssinatura === assinatura) return;
    // Não apaga o que está sendo digitado no "Resolver".
    if (!forcar && uiUnidade.form && painelUnidade.contains(document.activeElement)) return;
    painelUnidade.dataset.vxAssinatura = assinatura;
    const atualizado = elemento('span', 'shrink-0 text-xs text-muted-foreground', textoAtualizado(info.em));
    atualizado.dataset.vx = 'atualizado';
    if (alvo.modo === 'painel') {
      const topo = elemento('div', 'flex items-center justify-between gap-2 border-b px-4 py-3');
      topo.append(elemento('h3', 'text-sm font-semibold', 'Histórico desta unidade'), atualizado);
      painelUnidade.replaceChildren(topo, corpoDaUnidade(info, buscando));
      return;
    }
    const n = info.abertos.length;
    const faixa = botao('', 'flex w-full items-center gap-2 px-3 py-2 text-left text-sm', () => {
      uiUnidade.faixaAberta = !uiUnidade.faixaAberta;
      redesenharUnidade();
    });
    faixa.dataset.vx = 'faixa';
    faixa.setAttribute('aria-expanded', String(uiUnidade.faixaAberta));
    const nome = elemento('span', 'min-w-0 truncate font-medium', '🏥 ' + unidadeCurta(uiUnidade.unidade));
    nome.title = uiUnidade.unidade;
    faixa.append(nome);
    if (info.temDados) {
      faixa.append(elemento('span', 'shrink-0 ' + (n ? 'font-semibold text-destructive' : 'text-muted-foreground'),
        '· ' + n + (n === 1 ? ' aberto' : ' abertos')));
    }
    faixa.append(elemento('span', 'ml-auto shrink-0 text-xs text-muted-foreground', uiUnidade.faixaAberta ? '▴' : '▾'));
    const partes = [faixa];
    if (uiUnidade.faixaAberta) {
      const topo = elemento('div', 'flex items-center justify-between gap-2 border-t px-4 py-2');
      topo.append(elemento('span', 'text-xs font-semibold', 'Histórico desta unidade'), atualizado);
      const corpo = corpoDaUnidade(info, buscando);
      corpo.classList.add('border-t');
      partes.push(topo, corpo);
    }
    painelUnidade.replaceChildren(...partes);
  }

  // ── Galeria: "Ver fotos (N)" e confirmação antes de excluir ───────────────
  // Bloco de fotos do app (QN no bundle de 15/12): div.space-y-2 > p (título) +
  // div.flex-wrap com as miniaturas .h-14.w-14 (img/video + X button.bg-destructive).
  // A miniatura não abre nada (fica o comportamento nativo); o botão ao lado do
  // título abre o visualizador, longe do X.
  const SELETOR_X = '.h-14.w-14 > button.bg-destructive';
  const SELETOR_MIDIA = '.h-14.w-14 > img, .h-14.w-14 > video';
  const exclusaoConfirmada = new WeakSet();

  function fecharConfirmacao() {
    document.getElementById('vx-confirmar')?.remove();
  }

  function confirmarExclusao(x) {
    fecharConfirmacao();
    const dialogo = elemento('dialog', 'bg-background text-foreground');
    dialogo.id = 'vx-confirmar';
    dialogo.setAttribute('role', 'alertdialog');
    const quadro = elemento('div', 'p-4');
    const titulo = elemento('p', 'text-base font-semibold', 'Excluir esta foto?');
    titulo.id = 'vx-confirmar-titulo';
    dialogo.setAttribute('aria-labelledby', titulo.id);
    const cancelar = botao('Cancelar', acaoClasse + secundaria, fecharConfirmacao);
    cancelar.autofocus = true;
    const excluir = botao('Excluir', acaoClasse + 'bg-destructive text-destructive-foreground', () => {
      fecharConfirmacao();
      if (!x.isConnected) return;
      fecharTela();
      exclusaoConfirmada.add(x);
      x.click();
    });
    const acoes = elemento('div', 'flex justify-end gap-2 mt-4');
    acoes.append(cancelar, excluir);
    quadro.append(titulo, acoes);
    dialogo.append(quadro);
    dialogo.addEventListener('cancel', (e) => { e.preventDefault(); fecharConfirmacao(); });
    dialogo.addEventListener('click', (e) => { if (e.target === dialogo) fecharConfirmacao(); });
    document.body.append(dialogo);
    if (dialogo.showModal) dialogo.showModal();
    else dialogo.setAttribute('open', '');
    cancelar.focus();
  }

  // Captura antes do React: o X só chega ao app depois de "Excluir".
  document.addEventListener('click', (e) => {
    const x = e.target.closest?.(SELETOR_X);
    if (!x) return;
    if (exclusaoConfirmada.has(x)) {
      exclusaoConfirmada.delete(x);
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    confirmarExclusao(x);
  }, true);

  function fotosDoBloco(bloco) {
    return Array.from(bloco.querySelectorAll(SELETOR_MIDIA))
      .filter((m) => m.parentElement.querySelector(':scope > button.bg-destructive'))
      .map((m) => m.getAttribute('src')).filter(Boolean);
  }

  function montarGalerias() {
    const blocos = new Set();
    for (const x of document.querySelectorAll(SELETOR_X)) {
      const titulo = x.parentElement.parentElement?.previousElementSibling;
      const anterior = titulo?.dataset.vx === 'ver-fotos' ? titulo.previousElementSibling : titulo;
      if (anterior?.tagName === 'P' && anterior.parentElement) blocos.add(anterior.parentElement);
    }
    for (const b of document.querySelectorAll('[data-vx="ver-fotos"]')) {
      if (blocos.has(b.parentElement) && fotosDoBloco(b.parentElement).length) continue;
      b.parentElement?.removeAttribute('data-vx-galeria');
      b.remove();
    }
    for (const bloco of blocos) {
      const total = fotosDoBloco(bloco).length;
      if (!total) continue;
      let b = bloco.querySelector(':scope > [data-vx="ver-fotos"]');
      if (!b) {
        const titulo = Array.from(bloco.children).find((el) => el.tagName === 'P');
        if (!titulo) continue;
        b = botao('', 'inline-flex items-center justify-center h-8 px-2.5 rounded-md border bg-background text-xs font-medium hover:bg-accent', () => {
          const fotos = fotosDoBloco(bloco);
          const rotulo = titulo.textContent.trim() || 'Fotos';
          if (fotos.length) verGrupos([{ rotulo, fotos }], true);
        });
        b.dataset.vx = 'ver-fotos';
        titulo.after(b);
        bloco.setAttribute('data-vx-galeria', '');
      }
      atualizarTexto(b, 'Ver fotos (' + total + ')');
    }
  }

  // ── Lista de unidades: busca e rolagem no toque ───────────────────────────
  // Causa do pulo (Radix Select, bundle de 15/12): SelectScrollUp/DownButton, ao
  // montar, chamam scrollIntoView({block:'nearest'}) no item em foco e, em
  // pointermove, rolam sozinhos a cada 50 ms. No mouse o foco segue o ponteiro;
  // no toque fica no item selecionado/primeiro. Ao chegar ao fim e subir um pouco,
  // o botão de descer remonta e a lista volta para esse item (o topo). Por isso os
  // botões ficam escondidos, o foco sai dos itens ao tocar e o viewport rola nativo.
  // O Select também fecha em window resize (teclado virtual): com a busca em uso,
  // esses resizes não chegam ao app.
  const SELETOR_UNIDADE = 'button[data-testid="select-unidade"][aria-expanded="true"]';
  let buscaUnidade = null;

  function listaUnidadesAberta() {
    const id = document.querySelector(SELETOR_UNIDADE)?.getAttribute('aria-controls');
    const lista = id ? document.getElementById(id) : null;
    return lista?.getAttribute('role') === 'listbox' ? lista : null;
  }

  function filtrarUnidades(lista, rolar) {
    const caixa = lista.querySelector(':scope > [data-vx-busca]');
    if (!caixa) return;
    const termo = normalizar(caixa.querySelector('input').value);
    let visiveis = 0;
    for (const opcao of lista.querySelectorAll('[role="option"]')) {
      const mostra = !termo || normalizar(opcao.textContent).includes(termo);
      if (opcao.hasAttribute('data-vx-oculta') === mostra) opcao.toggleAttribute('data-vx-oculta', !mostra);
      if (mostra) visiveis++;
    }
    const vazio = caixa.querySelector('p');
    if (vazio.hidden !== visiveis > 0) vazio.hidden = visiveis > 0;
    if (rolar) {
      const viewport = lista.querySelector('[data-radix-select-viewport]');
      if (viewport) viewport.scrollTop = 0;
    }
  }

  // Teclado virtual: a lista não pode passar da parte visível da tela.
  function ajustarAlturaUnidades(lista) {
    const vv = window.visualViewport;
    if (!vv || !lista?.isConnected) return;
    const caixa = lista.getBoundingClientRect();
    const disponivel = lista.dataset.side === 'top'
      ? caixa.bottom - vv.offsetTop
      : vv.offsetTop + vv.height - caixa.top;
    lista.style.maxHeight = Math.max(120, Math.floor(disponivel - 8)) + 'px';
  }

  function montarBuscaUnidades(lista) {
    lista.setAttribute('data-vx-unidades', '');
    const caixa = elemento('div', 'p-1 border-b');
    caixa.setAttribute('data-vx-busca', '');
    const campo = elemento('input', 'flex h-10 w-full rounded-md border border-input bg-background px-3 text-base placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring');
    campo.type = 'search';
    campo.placeholder = 'Buscar unidade';
    campo.autocomplete = 'off';
    campo.enterKeyHint = 'search';
    campo.setAttribute('aria-label', 'Buscar unidade');
    const vazio = elemento('p', 'py-6 text-center text-sm text-muted-foreground', 'Nenhuma unidade encontrada');
    vazio.hidden = true;
    // O typeahead do Radix (onKeyDown do conteúdo) roubaria as letras; só Esc passa.
    for (const tipo of ['keydown', 'keypress', 'keyup']) {
      campo.addEventListener(tipo, (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
    }
    campo.addEventListener('input', () => filtrarUnidades(lista, true));
    campo.addEventListener('focus', () => {
      buscaUnidade = campo;
      ajustarAlturaUnidades(lista);
      setTimeout(() => ajustarAlturaUnidades(lista), 350);
    });
    caixa.append(campo, vazio);
    lista.prepend(caixa);
  }

  function prepararListaUnidades() {
    const lista = listaUnidadesAberta();
    if (!lista) return;
    if (!lista.hasAttribute('data-vx-unidades')) montarBuscaUnidades(lista);
    else filtrarUnidades(lista, false);
  }

  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const lista = e.target.closest?.('[data-vx-unidades]');
    const ativo = document.activeElement;
    if (lista && ativo !== lista && ativo?.getAttribute('role') === 'option' && lista.contains(ativo)) {
      lista.focus({ preventScroll: true });
    }
  }, true);
  window.addEventListener('resize', (e) => {
    if (buscaUnidade?.isConnected) e.stopImmediatePropagation();
    else buscaUnidade = null;
  }, true);
  window.visualViewport?.addEventListener('resize', () => {
    if (buscaUnidade?.isConnected) ajustarAlturaUnidades(buscaUnidade.closest('[data-vx-unidades]'));
  });

  // ── Assinatura na horizontal ──────────────────────────────────────────────
  // O pad do app (hook com canvasRef/pointerHandlers/exportPng) guarda os traços
  // como vetores; em ResizeObserver, resize e visualViewport resize ele recalcula
  // o canvas e reencaixa o desenho, e o PNG sai do contorno dos traços. Girar a
  // tela não perde nem distorce a assinatura (só encerra um traço em andamento).
  // Girar com CSS quebraria as coordenadas (getBoundingClientRect + clientX/Y).
  const RECOLHER = 'button[aria-label="Recolher assinatura"], button[aria-label="Collapse signature"]';
  let horizontal = null;

  function avisoGiro(dialogo) {
    if (dialogo.querySelector('[data-vx="aviso-giro"]')) return;
    const aviso = elemento('p', 'shrink-0 mt-2 rounded-md border border-amber-500 px-3 py-2 text-sm text-amber-700 dark:text-amber-400',
      'Gire o celular para a horizontal');
    aviso.dataset.vx = 'aviso-giro';
    aviso.setAttribute('role', 'status');
    const topo = dialogo.querySelector('header');
    if (topo) topo.after(aviso);
    else dialogo.prepend(aviso);
  }

  function sairHorizontal() {
    const atual = horizontal;
    horizontal = null;
    if (!atual) return;
    try { screen.orientation?.unlock?.(); } catch { /* sem trava */ }
    if (atual.entrou && document.fullscreenElement) document.exitFullscreen?.()?.catch?.(() => {});
    montarAssinaturaHorizontal();
  }

  async function alternarHorizontal(dialogo) {
    if (horizontal?.dialogo === dialogo) { sairHorizontal(); return; }
    sairHorizontal();
    dialogo.querySelector('[data-vx="aviso-giro"]')?.remove();
    const raiz = document.documentElement;
    let entrou = false;
    if (!document.fullscreenElement && raiz.requestFullscreen) {
      try {
        await raiz.requestFullscreen({ navigationUI: 'hide' });
        entrou = true;
      } catch { /* tenta travar mesmo assim (PWA) */ }
    }
    try {
      await screen.orientation.lock('landscape');
      horizontal = { dialogo, entrou };
      if (!dialogo.isConnected) sairHorizontal();
    } catch {
      // iOS e navegadores sem trava: não fica preso em tela cheia.
      if (entrou && document.fullscreenElement) await document.exitFullscreen?.()?.catch?.(() => {});
      if (dialogo.isConnected && !(innerWidth > innerHeight)) avisoGiro(dialogo);
    }
    montarAssinaturaHorizontal();
  }

  function montarAssinaturaHorizontal() {
    if (horizontal && (!horizontal.dialogo.isConnected || horizontal.dialogo.dataset.state === 'closed')) sairHorizontal();
    for (const recolher of document.querySelectorAll(RECOLHER)) {
      const dialogo = recolher.closest('[role="dialog"]');
      const acoes = recolher.parentElement;
      if (!dialogo || !acoes) continue;
      let b = acoes.querySelector(':scope > [data-vx="horizontal"]');
      if (!dialogo.querySelector('canvas')) {
        b?.remove();
        continue;
      }
      if (!b) {
        b = botao('', 'inline-flex items-center justify-center min-h-11 px-3 rounded-md border bg-background text-sm font-medium hover:bg-accent',
          () => void alternarHorizontal(dialogo));
        b.dataset.vx = 'horizontal';
        acoes.prepend(b);
      }
      atualizarTexto(b, horizontal?.dialogo === dialogo ? 'Voltar à vertical' : 'Assinar na horizontal');
    }
  }

  document.addEventListener('fullscreenchange', () => {
    if (horizontal?.entrou && !document.fullscreenElement) sairHorizontal();
  });
  window.addEventListener('resize', () => {
    if (innerWidth > innerHeight) document.querySelectorAll('[data-vx="aviso-giro"]').forEach((el) => el.remove());
  });

  // Na etapa 1, escolhe sozinho o formulário padrão da equipe. Só quando a ficha
  // ainda não tem formulário e uma vez por ficha: se a pessoa trocar, fica a escolha dela.
  const FORMULARIO_PADRAO = 'relatorio de atendimento tecnico - saude';
  let formularioEscolhidoPara = null;
  let visitaFinalizada = null;

  // Ao finalizar, o app volta à etapa 1 sem mudar a rota. Selecionar o
  // formulário nesse momento já iniciaria o relógio e o autossalvamento.
  function aguardarProximaVisita(id) {
    if (!naVisita()) return;
    const atual = lerRascunho();
    if (atual && atual.clientVisitId !== id) return;
    visitaFinalizada = id;
    formularioEscolhidoPara = null;
  }

  window.addEventListener('click', e => {
    if (!visitaFinalizada || !naVisita()) return;
    const avancar = e.target.closest?.('button[data-testid="button-avancar-step0"]');
    if (!avancar) return;
    visitaFinalizada = null;
    if (preSelecionarFormulario(avancar)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);

  function preSelecionarFormulario(avancar) {
    if (!naVisita() || visitaFinalizada) return;
    const gatilho = document.querySelector('button[data-testid="select-formulario"]');
    if (!gatilho || gatilho.getAttribute('aria-expanded') === 'true') return;
    // Com formulário já escolhido (rascunho retomado), o gatilho mostra o nome dele.
    const atual = normalizar(gatilho.textContent);
    if (atual && atual !== 'formulario padrao' && !atual.startsWith('selecione')) return;
    const d = lerRascunho();
    if (!avancar && d?.selectedTemplateId) return;
    const ficha = d?.clientVisitId || 'nova';
    if (formularioEscolhidoPara === ficha) return;
    formularioEscolhidoPara = ficha;
    // Radix Select: sem pointerdown de mouse, click abre e click na opção escolhe.
    gatilho.click();
    let tentativas = 0;
    const escolher = () => {
      if (!gatilho.isConnected || visitaFinalizada || !naVisita()) return;
      const opcao = [...document.querySelectorAll('[role="option"]')]
        .find((o) => normalizar(o.textContent) === FORMULARIO_PADRAO);
      if (opcao) {
        opcao.click();
        if (avancar) setTimeout(() => {
          if (avancar.isConnected && naVisita() && normalizar(gatilho.textContent) === FORMULARIO_PADRAO) avancar.click();
        }, 50);
        return;
      }
      if (++tentativas < 20) { setTimeout(escolher, 50); return; }
      if (gatilho.getAttribute('aria-expanded') === 'true') {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
    };
    setTimeout(escolher, 50);
    return true;
  }

  function mudouRota() {
    finalizacao = null;
    novaAposSalvar = null;
    if (!naVisita()) {
      formularioEscolhidoPara = null;
      visitaFinalizada = null;
    }
    fecharTela();
    fecharConfirmacao();
    sairHorizontal();
    if (!emRascunhos()) {
      painel?.remove();
      painel = null;
    }
    agendarInterface();
  }

  // ── 5. "Novo Agendamento" em modal ────────────────────────────────────────
  // Em /agendar, o botão "Novo Agendamento" abre o formulário no fim da página.
  // Sem mover o nó (o React continua dono dele), o bloco que aparece com campos
  // de formulário é posicionado como um modal sobre um fundo escuro.
  const ESTILO_MODAL = `
    [data-vx-modal="1"] {
      position: fixed !important; z-index: 2147483645 !important;
      top: 50% !important; left: 50% !important; transform: translate(-50%, -50%) !important;
      width: min(640px, calc(100vw - 32px)) !important; max-height: calc(100vh - 32px) !important;
      overflow: auto !important; margin: 0 !important;
      background: hsl(var(--background, 0 0% 100%)) !important; color: hsl(var(--foreground, 0 0% 0%));
      border-radius: 12px !important; box-shadow: 0 20px 50px rgba(0,0,0,.35) !important; padding: 16px !important;
    }
    [data-vx-modal-fundo] { position: fixed; inset: 0; z-index: 2147483644; background: rgba(0,0,0,.6); }
    body[data-vx-modal-aberto] { overflow: hidden !important; }`;

  let modal = null;
  let procurarModalAte = 0;

  function fecharModal(recarregar) {
    if (!modal) return;
    const { no, fundo, vigia } = modal;
    modal = null;
    clearInterval(vigia);
    fundo.remove();
    no.removeAttribute('data-vx-modal');
    document.body.removeAttribute('data-vx-modal-aberto');
    document.removeEventListener('keydown', escModal, true);
    // Fechar pelo fundo ou Esc: por enquanto recarrega a página, porque reabrir
    // o formulário depois de fechá-lo por aqui não funcionava.
    if (recarregar) location.reload();
  }
  function escModal(e) { if (e.key === 'Escape' && modal) { e.stopPropagation(); fecharModal(true); } }

  function abrirModal(no) {
    fecharModal(false);
    if (!document.getElementById('vx-modal-estilo')) {
      const st = document.createElement('style');
      st.id = 'vx-modal-estilo';
      st.textContent = ESTILO_MODAL;
      document.head.appendChild(st);
    }
    const fundo = document.createElement('div');
    fundo.setAttribute('data-vx-modal-fundo', '');
    fundo.addEventListener('click', () => fecharModal(true));
    document.body.appendChild(fundo);
    no.setAttribute('data-vx-modal', '1');
    document.body.setAttribute('data-vx-modal-aberto', '');
    document.addEventListener('keydown', escModal, true);
    // Formulário salvo/cancelado pelo app: o bloco some e o fundo sai junto.
    const vigia = setInterval(() => {
      if (!modal) return;
      if (!no.isConnected || getComputedStyle(no).display === 'none') fecharModal(false);
    }, 300);
    modal = { no, fundo, vigia };
    no.querySelector('input:not([type=hidden]), select, textarea, button[role=combobox]')?.focus?.({ preventScroll: true });
  }

  document.addEventListener('click', (e) => {
    if (!location.pathname.startsWith('/agendar') || modal) return;
    if (!e.target.closest?.('button[data-testid="button-new-agendamento"]')) return;
    procurarModalAte = performance.now() + 3000;
    agendarInterface();
  }, true);

  function atualizarModalAgendamento() {
    if (!location.pathname.startsWith('/agendar')) {
      procurarModalAte = 0;
      fecharModal(false);
      return;
    }
    if (performance.now() >= procurarModalAte) return;
    const bloco = document.querySelector('#agendamento-form[data-testid="card-agendamento-form"]');
    if (!bloco?.querySelector('form')) return;
    procurarModalAte = 0;
    abrirModal(bloco);
  }

  function atualizarInterface() {
    atualizarModalAgendamento();
    const main = document.querySelector(seletorMain);
    const home = location.pathname === '/' ? main?.querySelector(':scope > div.space-y-4') : null;
    const popover = document.querySelector('[data-testid="popover-offline-status"]');
    if (popover && !popover.hasAttribute('data-vx')) montarAviso(popover);
    if (main || popover) consultarUsuario();
    const usuario = usuarioAtual();
    const chave = usuario ? chaveApp(usuario.id, escopoRascunho(usuario)) : '';
    const identidade = chave + location.pathname;
    if (identidade !== contextoAtual) {
      contextoAtual = identidade;
      if (capturado && chaveApp(capturado.userId, capturado.clienteScope) !== chave) capturado = null;
      if (chave) {
        const revisao = revisaoAtual;
        void lerAtual(usuario).then((d) => {
          if (contextoAtual === identidade && revisao === revisaoAtual && !capturado) {
            capturado = d;
            agendarInterface();
          }
        }).catch(erroCopia);
      }
    }
    montarBotaoInicio();
    montarLista(home);
    atualizarLista(usuario, home, popover);
    const d = lerRascunho();
    if (naVisita() && d?.unidade) void buscarPendentes(usuario);
    montarPilulas(naVisita() ? d : null);
    preSelecionarFormulario();
    prepararListaUnidades();
    montarGalerias();
    montarAssinaturaHorizontal();
    atualizarHistoricoUnidade();
    aplicarFiltroHistorico();
    montarIndicadorHistorico();
    atualizarTexto(popover?.querySelector('[data-vx="rascunho"]'), textoRascunho());
    const ajuste = popover?.querySelector('[data-vx="ajuste-nuvem"]');
    if (ajuste) ajuste.hidden = !d;
  }

  function agendarInterface() {
    if (agendado) return;
    agendado = true;
    setTimeout(() => {
      agendado = false;
      atualizarInterface();
    }, 50);
  }

  const estilo = elemento('style');
  estilo.textContent = [
    'main:has(> #vx-lista-rascunhos) > div.space-y-4 { display: none !important }',
    '#vx-pilulas { position: fixed; right: 12px; z-index: 40; max-width: calc(100% - 24px) }',
    '#vx-pilulas button { border-radius: 9999px }',
    '#vx-pilulas button[hidden], [data-vx="ajuste-nuvem"][hidden] { display: none !important }',
    'main[data-vx-pilulas] { padding-bottom: 64px }',
    '#vx-tela { position: fixed; border: 0; padding: 0; inset: 0; overflow: auto; z-index: 2147483646 }',
    '#vx-tela[data-vx-tela="inteira"] { width: 100%; height: 100%; max-width: none; max-height: none; margin: 0 }',
    '#vx-tela[data-vx-tela="folha"] { max-width: min(100%, 580px); width: 100%; max-height: 80dvh; margin: auto auto 0; border-radius: 12px 12px 0 0 }',
    '#vx-tela::backdrop, #vx-confirmar::backdrop { background: rgba(0,0,0,.55) }',
    '#vx-confirmar { border: 0; padding: 0; border-radius: 12px; width: min(calc(100% - 32px), 360px); z-index: 2147483647; pointer-events: auto }',
    '[data-vx-galeria] { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem }',
    '[data-vx-galeria] > * { margin-top: 0 !important }',
    '[data-vx-galeria] > p { flex: 1 1 auto }',
    '[data-vx-galeria] > :not(p):not([data-vx="ver-fotos"]) { flex-basis: 100% }',
    '[data-vx-unidades] > div[aria-hidden="true"] { display: none !important }',
    '[data-vx-unidades] [data-radix-select-viewport] { overflow-y: auto !important; touch-action: pan-y; overscroll-behavior: contain }',
    '[data-vx-unidades] [data-vx-oculta], [data-vx-busca] p[hidden] { display: none !important }',
  ].join('\n');
  document.documentElement.append(estilo);
  new MutationObserver(() => {
    if (!window.document) return;
    prepararListaUnidades();
    agendarInterface();
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('scroll', posicionarPilulas, { passive: true, capture: true });
  window.addEventListener('resize', posicionarPilulas);
  window.addEventListener('storage', agendarInterface);
  window.addEventListener('active-cliente-updated', agendarInterface);
  window.addEventListener('auth-session-updated', () => {
    usuarioOnline = undefined;
    usarSessaoOffline = false;
    consultandoUsuario = false;
    agendarInterface();
  });
  window.addEventListener('online', () => {
    usarSessaoOffline = false;
    consultandoUsuario = false;
    agendarInterface();
    conexaoVoltou();
  });
  window.addEventListener('offline', agendarInterface);
  window.addEventListener('focus', () => {
    mudouLista();
    conexaoVoltou();
  });
  // Resoluções guardadas sem rede e cópias do painel: tenta de novo ao voltar.
  function conexaoVoltou() {
    void enviarFila();
    const usuario = usuarioAtual();
    if (painelUnidade?.isConnected && usuario) atualizarBaseDoPainel(usuario, escopoApi());
  }
  void limparBase().catch((erro) => console.warn('[vortex-us] limpar base:', erro));
  void esperarUsuario().then(() => enviarFila());
  // Renova os apontamentos também enquanto a ficha fica aberta.
  setInterval(() => {
    if (naVisita() && !document.hidden) agendarInterface();
    if ([...filaMemoria.values()].some((f) => f.estado === 'pendente')) void enviarFila();
  }, 60000);
  void migrar().catch(erroCopia);
  agendarInterface();

  if (document.readyState === 'complete') garantirOffline();
  else window.addEventListener('load', () => setTimeout(garantirOffline, 500), { once: true });
})();
