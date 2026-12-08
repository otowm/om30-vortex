// ==UserScript==
// @name         Vortex — rascunho persistente e offline
// @namespace    otowm.vortex
// @version      1.5.0
// @homepageURL  https://github.com/otowm/om30-vortex
// @updateURL    https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-rascunho-offline.user.js
// @downloadURL  https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-rascunho-offline.user.js
// @description  Guarda e retoma rascunhos da Nova Visita, recupera unidades offline e mostra fotos e apontamentos pendentes, tira fotos da câmera em alta resolução. Permite escolher o horário de início e abre o Novo Agendamento em modal. Prepara o offline e direciona o login para o cliente.
// @match        https://vortexom30.replit.app/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const VERSAO = '1.5.0';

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
  const FOTOS_LEVES = 'vxFotosLeves_v1';
  const CAMERA_ALTA = 'vxCameraAlta_v1';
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
    mudouLista();
  }

  function erroCopia(erro) {
    console.warn('[vortex-us] guardar rascunho:', erro);
  }

  const doApp = (store) => store.transaction.db.name === 'vt-rat-draft' && store.name === 'drafts';
  if (idb) {
    idb.put = function (registro, chave) {
      const rascunho = doApp(this);
      if (rascunho && congelado) return this.getKey(chave);
      const req = putNativo.apply(this, arguments);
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
        void guardar(copia).catch(erroCopia);
      }
      // Em falha de rede, k6e grava no outbox antes de devolver _queued ao app.
      if (this.transaction.db.name === 'vt-offline' && this.name === 'outbox' &&
          registro?.id && registro.body?.clientVisitId === registro.id && registro.attempts === 0) {
        const id = registro.id;
        this.transaction.addEventListener('complete', () => {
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

  const redeOriginal = window.fetch;
  if (redeOriginal) window.fetch = async function (entrada, opcoes) {
    let url;
    try { url = new URL(entrada?.url ?? entrada, location.href); } catch { /* repassa */ }
    const metodo = String(opcoes?.method ?? entrada?.method ?? 'GET').toUpperCase();
    if (url?.origin !== location.origin) return redeOriginal.apply(this, arguments);
    if (metodo === 'GET' && url.pathname === '/api/cadastros/efetivos') {
      return cadastrosComCache(entrada, opcoes, url, redeOriginal.bind(this));
    }
    const envio = metodo === 'POST' && url.pathname === '/api/visitas';
    // Ht passa JSON em init.body. O clone também cobre um Request com corpo.
    const corpo = envio && opcoes?.body == null && typeof entrada?.clone === 'function'
      ? entrada.clone().text().catch(() => '') : opcoes?.body;
    const auth = metodo === 'GET' && url.pathname === '/api/auth/me';
    let resposta;
    if (auth) consultandoUsuario = true;
    try {
      resposta = await redeOriginal.apply(this, arguments);
    } catch (erro) {
      if (auth && !(opcoes?.signal ?? entrada?.signal)?.aborted) {
        usarSessaoOffline = true;
        agendarInterface();
      }
      throw erro;
    }
    if (envio && resposta.ok) {
      try {
        const id = JSON.parse(await corpo)?.clientVisitId;
        if (id) void apagarCopia(id).catch(erroCopia);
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
    agendarInterface();
  }

  function consultarUsuario() {
    if (!redeOriginal || consultandoUsuario || !navigator.onLine || usuarioOnline !== undefined) return;
    consultandoUsuario = true;
    void fetch('/api/auth/me', { credentials: 'same-origin' }).catch(() => {});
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

  // A câmera do app abre com getUserMedia({video:{facingMode}}) sem resolução: o navegador
  // entrega 640×480 e a foto é um quadro desse vídeo. Pedimos uma resolução maior (ideal,
  // o aparelho entrega o que puder); a compressão do app ainda limita a foto a 1600 px.
  // Ligado por padrão; "0" em vxCameraAlta_v1 desliga.
  const midia = navigator.mediaDevices;
  const getUserMediaNativo = midia?.getUserMedia;
  if (getUserMediaNativo) {
    midia.getUserMedia = function (restricoes) {
      const video = restricoes?.video;
      if (video && typeof video === 'object' && video.width == null && video.height == null &&
          getItem.call(ls, CAMERA_ALTA) !== '0') {
        const alta = { ...restricoes, video: { ...video, width: { ideal: 1920 }, height: { ideal: 1440 } } };
        return getUserMediaNativo.call(this, alta).catch((erro) => {
          if (erro?.name === 'OverconstrainedError') return getUserMediaNativo.call(this, restricoes);
          throw erro;
        });
      }
      return getUserMediaNativo.apply(this, arguments);
    };
  }

  const toDataURL = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.toDataURL = function (tipo, qualidade) {
    // A compressão do app (dhe no bundle de 08/12) usa JPEG 0.7 com lado máx. 1600; a captura
    // inicial da câmera usa 0.92 e assinaturas usam PNG. Sem checar a pilha: o nome muda a cada build.
    if (tipo !== 'image/jpeg' || qualidade !== 0.7 || Math.max(this.width, this.height) > 1600 ||
        getItem.call(ls, FOTOS_LEVES) !== '1') return toDataURL.apply(this, arguments);
    const escala = 1280 / Math.max(this.width, this.height);
    if (escala >= 1) return toDataURL.call(this, tipo, 0.6);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(this.width * escala));
    canvas.height = Math.max(1, Math.round(this.height * escala));
    const ctx = canvas.getContext('2d');
    if (!ctx) return toDataURL.apply(this, arguments);
    ctx.drawImage(this, 0, 0, canvas.width, canvas.height);
    return toDataURL.call(canvas, tipo, 0.6);
  };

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
    const ajustar = botao('Reiniciar horário ou descartar', 'block text-xs font-medium text-primary hover:underline', abrirAjuste);
    ajustar.dataset.vx = 'ajuste-nuvem';
    ajustar.hidden = !lerRascunho();
    linhaRascunho.after(ajustar);
    const link = linkLista('Rascunhos (0)', 'block text-xs font-medium text-primary hover:underline');
    link.dataset.vx = 'lista-nuvem';
    const opcao = elemento('label', 'flex items-center gap-2 text-xs mt-2 cursor-pointer');
    const interruptor = elemento('input');
    interruptor.type = 'checkbox';
    interruptor.setAttribute('role', 'switch');
    interruptor.checked = getItem.call(ls, FOTOS_LEVES) === '1';
    interruptor.addEventListener('change', () => setItem.call(ls, FOTOS_LEVES, interruptor.checked ? '1' : '0'));
    opcao.append(interruptor, 'Fotos mais leves');
    const opcaoCamera = elemento('label', 'flex items-center gap-2 text-xs mt-1 cursor-pointer');
    const camera = elemento('input');
    camera.type = 'checkbox';
    camera.setAttribute('role', 'switch');
    camera.dataset.vx = 'camera-alta';
    camera.checked = getItem.call(ls, CAMERA_ALTA) !== '0';
    camera.addEventListener('change', () => setItem.call(ls, CAMERA_ALTA, camera.checked ? '1' : '0'));
    opcaoCamera.append(camera, 'Câmera em alta resolução');
    ajustar.after(link, opcao, opcaoCamera);
    const linhaOffline = caixa.querySelector('[data-vx="offline"]');
    linhaOffline.textContent = 'Offline: verificando…';
    textoOffline().then((t) => { linhaOffline.textContent = t; });
    alvo.appendChild(caixa);
  }

  // ── 4. Reiniciar o horário de início / descartar o rascunho ───────────────
  // O app congela o início no primeiro toque em qualquer campo e não oferece
  // como desfazer. "Ajustar" no quadro Início (e na nuvenzinha) abre um
  // diálogo que reescreve o rascunho guardado e recarrega a Nova Visita.
  const doisDigitos = (n) => String(n).padStart(2, '0');
  const horaDe = (data) => doisDigitos(data.getHours()) + ':' + doisDigitos(data.getMinutes());

  async function ajustarRascunho(descartar = false, inicio) {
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
        await operar(db, 'drafts', 'readwrite', (store) => putNativo.call(store, registro, chave));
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
    fundo.innerHTML = '<div class="w-full max-w-sm rounded-lg border bg-background p-5 shadow-lg text-foreground space-y-3" role="dialog" aria-modal="true">' +
      '<p class="text-base font-semibold">Horário de início</p>' +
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
      texto.textContent = `Início atual: ${d.horaInicio || '?'}${dia}. "Começar agora" ou "Usar este horário" mantêm o que já foi preenchido e trocam só o horário de hoje. "Descartar" apaga o rascunho inteiro.`;
      botao(`Começar agora (${horaDe(new Date())})`, 'bg-primary text-primary-foreground', () => { fechar(); void ajustarRascunho(); });

      // Horário escolhido manualmente (sempre no dia de hoje, nunca no futuro).
      const linha = document.createElement('div');
      linha.className = 'flex gap-2';
      const campoHora = document.createElement('input');
      campoHora.type = 'time';
      campoHora.required = true;
      campoHora.setAttribute('aria-label', 'Novo horário de início');
      campoHora.className = 'h-10 flex-1 rounded-md border border-input bg-background px-3 text-sm';
      campoHora.value = d.horaInicio && /^\d{2}:\d{2}$/.test(d.horaInicio) ? d.horaInicio : horaDe(new Date());
      const usar = document.createElement('button');
      usar.type = 'button';
      usar.className = 'inline-flex items-center justify-center rounded-md text-sm font-medium h-10 px-3 border border-input hover:bg-accent';
      usar.textContent = 'Usar este horário';
      const erro = document.createElement('p');
      erro.className = 'text-xs text-destructive';
      erro.hidden = true;
      usar.addEventListener('click', () => {
        const m = /^(\d{2}):(\d{2})$/.exec(campoHora.value);
        const agora = new Date();
        const alvo = m ? new Date(agora.getFullYear(), agora.getMonth(), agora.getDate(), +m[1], +m[2]) : null;
        if (!alvo) { erro.textContent = 'Informe um horário válido.'; erro.hidden = false; return; }
        if (alvo.getTime() > agora.getTime()) { erro.textContent = 'O início não pode ser depois de agora.'; erro.hidden = false; return; }
        fechar();
        void ajustarRascunho(false, alvo);
      });
      campoHora.addEventListener('keydown', (e) => { if (e.key === 'Enter') usar.click(); });
      linha.append(campoHora, usar);
      botoes.append(linha, erro);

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
    for (const rotulo of document.querySelectorAll('p.uppercase')) {
      const t = rotulo.textContent.trim();
      if (t !== 'Início' && t !== 'Start') continue;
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

  function verFotos(d, modelo, podeRemover) {
    const grupos = agruparFotos(d, modelo);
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
        const miniaturas = document.querySelectorAll(seletorMain + ' .h-14.w-14 > img, ' + seletorMain + ' .h-14.w-14 > video');
        const miniatura = Array.from(miniaturas).find((el) => el.getAttribute('src') === src);
        const remover = miniatura?.parentElement.querySelector('button.bg-destructive');
        if (!remover) {
          recado.textContent = 'Vá até a etapa onde está esta foto para removê-la';
          return;
        }
        fecharTela();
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
    const n = agruparFotos(d).reduce((soma, grupo) => soma + grupo.fotos.length, 0);
    const pendentes = pendentesDaUnidade(d?.unidade).itens.length;
    if (!main || (!n && !pendentes)) {
      pilulas?.remove();
      pilulas = null;
      document.querySelector('[data-vx-pilulas]')?.removeAttribute('data-vx-pilulas');
      return;
    }
    if (!pilulas?.isConnected) {
      pilulas = elemento('div', 'flex flex-wrap justify-end gap-2');
      pilulas.id = 'vx-pilulas';
      const fotos = botao('', acaoClasse + 'rounded-full border bg-background shadow-sm', async () => {
        const d = lerRascunho();
        if (!d) return;
        const modelos = await modelosGuardados();
        if (naVisita()) verFotos(d, modeloDaFicha(modelos, d), true);
      });
      fotos.dataset.testid = 'vx-fotos';
      const alertas = botao('', acaoClasse + 'rounded-full border border-amber-500 bg-background text-amber-700 dark:text-amber-400 shadow-sm', mostrarPendentes);
      alertas.dataset.testid = 'vx-pendentes';
      pilulas.append(fotos, alertas);
      document.body.append(pilulas);
    }
    main.setAttribute('data-vx-pilulas', '');
    pilulas.firstElementChild.hidden = !n;
    pilulas.lastElementChild.hidden = !pendentes;
    atualizarTexto(pilulas.firstElementChild, 'Fotos (' + n + ')');
    atualizarTexto(pilulas.lastElementChild, pendentes + (pendentes === 1 ? ' pendente' : ' pendentes'));
    posicionarPilulas();
  }

  function mudouRota() {
    fecharTela();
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
    '#vx-tela::backdrop { background: rgba(0,0,0,.55) }',
  ].join('\n');
  document.documentElement.append(estilo);
  new MutationObserver(agendarInterface).observe(document.documentElement, { childList: true, subtree: true });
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
  });
  window.addEventListener('offline', agendarInterface);
  window.addEventListener('focus', mudouLista);
  // Renova os apontamentos também enquanto a ficha fica aberta.
  setInterval(() => { if (naVisita() && !document.hidden) agendarInterface(); }, 60000);
  void migrar().catch(erroCopia);
  agendarInterface();

  if (document.readyState === 'complete') garantirOffline();
  else window.addEventListener('load', () => setTimeout(garantirOffline, 500), { once: true });
})();
