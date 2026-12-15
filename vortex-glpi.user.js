// ==UserScript==
// @name         Vortex — lançar visita no GLPI
// @namespace    otowm.vortex
// @version      1.11.0
// @homepageURL  https://github.com/otowm/om30-vortex
// @updateURL    https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-glpi.user.js
// @downloadURL  https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-glpi.user.js
// @description  Preenche o novo chamado com a visita. Confira e clique em Adicionar no GLPI.
// @match        https://vortexom30.replit.app/*
// @match        https://suporte.om30.cloud/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      ts.net
// @grant        unsafeWindow
// @require      https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js#sha256=18ae399f81182bc9de916e9c77b195df20cc58d6f2d55a62b085a299f1bf1780
// @sandbox      JavaScript
// ==/UserScript==

(function () {
  'use strict';

  const ENTIDADE = 567;
  const NOME_ENTIDADE = 'OM30 > CLIENTES > PREFEITURA DE GUARUJÁ';
  const TIPO = 2;
  const STATUS = 5;
  const CATEGORIA_PADRAO = 89;
  const NOME_CATEGORIA = 'TI > Sistemas > Saúde Simples > Prontuário Eletrônico';
  const GRUPO_SISTEMAS = 9;
  const GRUPO_SERVICE_DESK = 2;
  const URL_GLPI = 'https://suporte.om30.cloud/front/ticket.form.php';
  const VALIDADE = 30 * 60 * 1000;

  const texto = (v) => v == null ? '' : String(v).trim();
  const normalizar = (v) => texto(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');
  const escapar = (v) => texto(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const lista = (v) => Array.isArray(v) ? v.filter((x) => typeof x === 'string' && texto(x)).map(texto) : [];

  // ── 1. Visita → lançamento (sem depender da página) ─────────────────────
  function montarLancamento(visita) {
    const tipo = texto(visita.tipoVisita).replace(/Operação assisitda/gi, 'Operação assistida');
    const motivo = texto(visita.motivoVisita).replace(/\s+/g, ' ');
    const unidade = texto(visita.unidade);
    // O campo Título do GLPI aceita 255 caracteres; preserva tipo e unidade.
    const base = [tipo, unidade].filter(Boolean).join(' - ');
    const espacoMotivo = Math.max(0, 255 - base.length - (base ? 3 : 0));
    const motivoTitulo = motivo.length > espacoMotivo
      ? (espacoMotivo > 1 ? motivo.slice(0, espacoMotivo - 1).trimEnd() + '…' : '') : motivo;
    const titulo = [tipo, motivoTitulo, unidade].filter(Boolean).join(' - ').slice(0, 255);
    const modulos = [...new Set(Object.values(visita.modulos || {}).flatMap(lista))];
    // 1.11.0: identificação (tabela), observações (bloco com traço), checklist (tabela) e rodapé.
    // Tags e estilos inline que o TinyMCE e o sanitizador do GLPI 10.0.18 mantêm (ver CONTEXTO).
    const identificacao = [], observacoes = [], checklist = [];
    const tabela = (valor, rotulo) => { if (texto(valor)) identificacao.push([rotulo, texto(valor)]); };
    const bloco = (rotulo, valor) => { if (texto(valor)) observacoes.push([rotulo, String(valor)]); };
    const semDoisPontos = (rotulo) => texto(rotulo).replace(/\s*:$/, '');
    tabela(unidade, 'Unidade');
    tabela(quando(visita), 'Data');
    tabela([visita.responsavelNome, visita.responsavelCargo].map(texto).filter(Boolean).join(' — '), 'Responsável');
    tabela(lista(visita.setores).join(', '), 'Setores');
    bloco('Observações', visita.observacoes);
    const sistemas = [...new Set([...lista(visita.sistemas), ...Object.keys(visita.modulos || {})])];
    tabela(sistemas.map((s) => {
      const nome = visita.sistemasLabels?.[s] || s;
      const nomes = lista(visita.modulos?.[s]);
      return nomes.length ? `${nome}: ${nomes.join(', ')}` : nome;
    }).join('; '), 'Sistemas / módulos');
    tabela(visita.statusAtendimento, 'Status do atendimento');
    if (normalizar(visita.statusAtendimento).replace(/[ _-]/g, '') === 'naoatendido') tabela(visita.justificativaNaoAtendido, 'Justificativa');
    for (const [chave, valor] of Object.entries(visita.customFields || {})) {
      const simples = (v) => (typeof v === 'string' || typeof v === 'number') && !/^data:/i.test(texto(v));
      const ehLista = Array.isArray(valor) && valor.every((v) => typeof v === 'string');
      const conteudo = ehLista ? valor.filter(simples).map(texto).filter(Boolean).join(', ') : simples(valor) ? texto(valor) : '';
      const meta = visita.customFieldsMeta?.find((m) => chave === m.id || chave === 'custom_' + m.id);
      const rotulo = semDoisPontos(meta?.label || chave);
      // Alguns modelos repetem a data da visita como um campo personalizado.
      if (normalizar(rotulo) === 'data' && [texto(visita.data), dataIso(visita.data)].includes(conteudo)) continue;
      if (normalizar(rotulo) === 'motivo' && texto(conteudo).replace(/\s+/g, ' ') === motivo) continue;
      if (!conteudo) continue;
      const tipoCampo = normalizar(meta?.tipo);
      const simNao = ehLista && valor.map(normalizar).filter(Boolean).every((v) => v === 'sim' || v === 'nao');
      if (tipoCampo === 'checkbox' || (!tipoCampo && simNao)) checklist.push([rotulo, conteudo]);
      else if (!ehLista && (tipoCampo === 'textarea' || /[\r\n]/.test(String(valor)) || texto(valor).length > 150)) bloco(rotulo, valor);
      else tabela(conteudo, rotulo);
    }
    const BORDA = 'border:1px solid #8c8c8c;padding:4px 8px;vertical-align:top';
    const linhaTabela = ([rotulo, valor], celula = 'td') =>
      `<tr><${celula} style="${BORDA};text-align:left">${celula === 'th' ? escapar(rotulo) : `<strong>${escapar(rotulo)}</strong>`}</${celula}><${celula} style="${BORDA};text-align:left">${escapar(valor)}</${celula}></tr>`;
    const tabelaHtml = (linhas, cabecalho) => `<table style="border-collapse:collapse;margin:0 0 12px"><tbody>${
      cabecalho ? linhaTabela(cabecalho, 'th') : ''}${linhas.map((l) => linhaTabela(l)).join('')}</tbody></table>`;
    const partes = [];
    if (identificacao.length) partes.push(tabelaHtml(identificacao));
    for (const [rotulo, valor] of observacoes) {
      // Texto exatamente como digitado: só escapa e troca as quebras por <br>.
      const corpo = String(valor).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]).replace(/\r\n?|\n/g, '<br>');
      partes.push(`<p><strong>${escapar(rotulo)}</strong></p>\n<blockquote style="border-left:3px solid #8c8c8c;margin:0 0 12px;padding:2px 0 2px 12px">${corpo}</blockquote>`);
    }
    if (checklist.length) partes.push(tabelaHtml(checklist.map(([p, r]) => [p.replace(/\?\s*:$/, '?'), r]), ['Pergunta', 'Resposta']));
    const rodape = [];
    if (texto(visita.tecnico)) rodape.push(`<p><strong>Técnico:</strong> ${escapar(visita.tecnico)}</p>`);
    const id = texto(visita.id);
    if (id) {
      const dia = dataIso(visita.data);
      const parametros = new URLSearchParams(dia ? { dataDe: dia, dataAte: dia, vx_ficha: id } : { vx_ficha: id });
      if (unidade) parametros.set('busca', unidade);
      const horario = [texto(visita.horaInicio), texto(visita.horaFim)].filter(Boolean).join('–');
      const rotuloLink = [unidade, [texto(visita.data), horario].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
      rodape.push(`<p><strong>Ficha Vortex:</strong> <a href="${escapar('https://vortexom30.replit.app/historico?' + parametros)}">${escapar(rotuloLink || id)}</a>${rotuloLink ? ` <span>(${escapar(id)})</span>` : ''}</p>`);
    }
    if (rodape.length) partes.push('<hr>', ...rodape);
    return {
      titulo,
      tituloAbreviado: titulo !== [tipo, motivo, unidade].filter(Boolean).join(' - '),
      descricaoHtml: partes.join('\n'),
      unidade, modulos, visitId: texto(visita.id),
      data: texto(visita.data), horaInicio: texto(visita.horaInicio), horaFim: texto(visita.horaFim),
      dataAbertura: dataAbertura(visita.data, visita.horaInicio),
      duracaoSegundos: duracao(visita),
    };
  }

  // "06/11/2026 · 15:43–16:19 (36min)"; sem data, ''.
  function quando(visita) {
    const data = texto(visita.data);
    if (!data) return '';
    const horario = [texto(visita.horaInicio), texto(visita.horaFim)].filter(Boolean).join('–');
    const minutos = Math.round(duracao(visita) / 60);
    const tempo = minutos > 0 ? (minutos < 60 ? `${minutos}min` : `${Math.floor(minutos / 60)}h${minutos % 60 ? String(minutos % 60).padStart(2, '0') : ''}`) : '';
    return [data, horario].filter(Boolean).join(' · ') + (tempo ? ` (${tempo})` : '');
  }

  function dataIso(data) {
    const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(texto(data));
    if (!d) return '';
    const iso = `${d[3]}-${d[2]}-${d[1]}`;
    const valor = new Date(iso + 'T00:00:00Z');
    return !isNaN(valor) && valor.toISOString().slice(0, 10) === iso ? iso : '';
  }

  // "06/11/2026" + "15:43" → "2026-11-06 15:43:00" (formato do campo date do GLPI).
  function dataAbertura(data, hora) {
    const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(texto(data));
    const h = /^(\d{1,2}):(\d{2})$/.exec(texto(hora));
    return d && h ? `${d[3]}-${d[2]}-${d[1]} ${h[1].padStart(2, '0')}:${h[2]}:00` : '';
  }

  // A duração do Vortex já reflete correções de horário; sem ela, usa fim − início.
  function duracao(visita) {
    const segundos = Number(visita.duracaoSegundos);
    if (Number.isFinite(segundos) && segundos > 0) return Math.round(segundos);
    const minutos = (h) => { const m = /^(\d{1,2}):(\d{2})$/.exec(texto(h)); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
    const diferenca = minutos(visita.horaFim) - minutos(visita.horaInicio);
    if (!Number.isFinite(diferenca)) return 0;
    return ((diferenca + 1440) % 1440) * 60;
  }

  // Opção de "Duração total" (passos de 5 min no formulário novo) mais próxima.
  function opcaoDuracao(opcoes, segundos) {
    const validas = opcoes.map((o) => ({ valor: Number(o.value), texto: texto(o.textContent) })).filter((o) => o.valor > 0);
    if (!(segundos > 0) || !validas.length) return null;
    return validas.reduce((melhor, o) => Math.abs(o.valor - segundos) < Math.abs(melhor.valor - segundos) ? o : melhor);
  }

  // ── 1b. Vínculos ficha↔chamado: regras de mesclagem (iguais às do servidor) ─
  const ID_CHAMADO = /^[1-9]\d*$/;
  const chamadoValido = (v) => {
    const t = texto(v);
    return ID_CHAMADO.test(t) ? t : t === 'manual' ? 'manual' : null;
  };
  const descartesValidos = (v) => [...new Set((Array.isArray(v) ? v : []).map(texto).filter((x) => ID_CHAMADO.test(x)))]
    .sort((a, b) => Number(a) - Number(b));

  // local/remoto: { chamado: 'N' | 'manual' | null, descartes: ['N'], atualizadoEm: ms }.
  // Descartes = união; número nunca cai para 'manual'/vazio; entre números vence o
  // atualizadoEm mais novo (empate: o maior número); 'manual' só preenche vazio;
  // um chamado descartado não permanece como vínculo.
  function mesclarVinculo(local, remoto) {
    const a = { chamado: chamadoValido(local?.chamado), atualizadoEm: Number(local?.atualizadoEm) || 0 };
    const b = { chamado: chamadoValido(remoto?.chamado), atualizadoEm: Number(remoto?.atualizadoEm) || 0 };
    const descartes = descartesValidos([...descartesValidos(local?.descartes), ...descartesValidos(remoto?.descartes)]);
    const numero = (x) => ID_CHAMADO.test(x.chamado || '');
    let chamado;
    if (numero(a) && numero(b)) {
      if (a.chamado === b.chamado) chamado = a.chamado;
      else if (a.atualizadoEm !== b.atualizadoEm) chamado = (a.atualizadoEm > b.atualizadoEm ? a : b).chamado;
      else chamado = Number(a.chamado) > Number(b.chamado) ? a.chamado : b.chamado;
    } else if (numero(a)) chamado = a.chamado;
    else if (numero(b)) chamado = b.chamado;
    else chamado = a.chamado === 'manual' || b.chamado === 'manual' ? 'manual' : null;
    if (chamado && descartes.includes(chamado)) chamado = null;
    return { chamado, descartes, atualizadoEm: Math.max(a.atualizadoEm, b.atualizadoEm) };
  }

  // https obrigatório, sem barra final; devolve '' se inválida.
  function normalizarUrlServidor(valor) {
    try {
      const url = new URL(texto(valor));
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
      return url.origin + url.pathname.replace(/\/+$/, '');
    } catch { return ''; }
  }

  // Texto curto "Navegador · Sistema", sem identificadores pessoais.
  function nomeAparelho(ua) {
    ua = String(ua || '');
    const navegador = /Edg(?:e|A|iOS)?\/\d/.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
      : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Navegador';
    const sistema = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
      : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux|X11/.test(ua) ? 'Linux' : 'sistema desconhecido';
    return `${navegador} · ${sistema}`;
  }

  // Link de configuração da sincronização: payload = base64url de {v:1,u:url,t:token}.
  const LINK_SYNC_BASE = 'https://vortexom30.replit.app/#vx-sync=';
  function montarLinkSync(cfg) {
    const bin = unescape(encodeURIComponent(JSON.stringify({ v: 1, u: cfg.url, t: cfg.token }))); // UTF-8 em bytes
    return LINK_SYNC_BASE + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // Devolve { url, token } ou null se o payload for inválido.
  function lerPayloadSync(bruto) {
    try {
      const b64 = String(bruto || '').replace(/-/g, '+').replace(/_/g, '/');
      if (!/^[A-Za-z0-9+/]+$/.test(b64)) return null;
      const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
      const dados = JSON.parse(decodeURIComponent(escape(bin)));
      if (!dados || dados.v !== 1 || typeof dados.u !== 'string' || typeof dados.t !== 'string') return null;
      const url = normalizarUrlServidor(dados.u);
      const token = texto(dados.t);
      return url && token.length >= 32 ? { url, token } : null;
    } catch { return null; }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { montarLancamento, opcaoDuracao, mesclarVinculo, normalizarUrlServidor, nomeAparelho, montarLinkSync, lerPayloadSync };
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  // Link de configuração (#vx-sync=): lido e apagado do endereço já na partida, antes do roteador
  // do app e antes de qualquer rede. O valor nunca é logado.
  const linkSyncRecebido = (() => {
    try {
      const partes = location.hash.slice(1).split('&');
      const i = partes.findIndex((p) => p.startsWith('vx-sync='));
      if (i < 0) return null;
      const bruto = partes[i].slice('vx-sync='.length);
      partes.splice(i, 1);
      const resto = partes.filter(Boolean).join('&');
      history.replaceState(history.state, '', location.pathname + location.search + (resto ? '#' + resto : ''));
      return bruto;
    } catch { return null; }
  })();

  const pagina = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const registrar = (etapa, erro) => console.warn('[vortex-glpi]', etapa, erro);

  const SELECTS_RASCUNHO = ['entities_id', 'type', 'status', 'itilcategories_id', 'locations_id', 'urgency', 'impact', 'requesttypes_id', 'actiontime'];
  const TIPOS_ATOR = ['requester', 'observer', 'assign'];
  const CHAVE_ATUAL = 'vxGlpiRascunhoAtual';
  let atualizarRascunhos = () => {};
  let cancelarAutossalvar = () => {};

  function rascunhos() {
    return GM_getValue('vxGlpiRascunhos', {});
  }

  function guardarRascunhos(dados) {
    const recentes = Object.values(dados)
      .filter((r) => Date.now() - Number(r.atualizadoEm) <= 30 * 24 * 60 * 60 * 1000)
      .sort((a, b) => b.atualizadoEm - a.atualizadoEm).slice(0, 50);
    GM_setValue('vxGlpiRascunhos', Object.fromEntries(recentes.map((r) => [r.id, r])));
    atualizarRascunhos();
  }

  function novoRascunho(dados) {
    const em = Date.now();
    return { id: pagina.crypto.randomUUID(), criadoEm: em, atualizadoEm: em, ...dados };
  }

  function excluirRascunho(id) {
    const dados = rascunhos();
    delete dados[id];
    if (sessionStorage.getItem(CHAVE_ATUAL) === id) {
      sessionStorage.removeItem(CHAVE_ATUAL);
      cancelarAutossalvar();
      document.getElementById('vx-glpi-rascunho-salvo')?.remove();
    }
    for (const chave of ['vxGlpiRetomar', 'vxGlpiPendente']) {
      if (lerEstado(chave)?.rascunhoId === id) apagarEstado(chave);
    }
    guardarRascunhos(dados);
  }

  // Ordens de preencher (vxGlpiPendente) e restaurar (vxGlpiRetomar). O
  // GM_setValue do Tampermonkey grava em segundo plano: navegar logo depois
  // às vezes abria a página antes de a ordem chegar, e o formulário vinha
  // vazio. A cópia na aba (sessionStorage) é síncrona e sobrevive às
  // recargas do formulário; o GM continua valendo entre guias.
  function lerEstado(chave) {
    try {
      const salvo = sessionStorage.getItem(chave);
      if (salvo) return JSON.parse(salvo);
    } catch { /* usa o GM */ }
    return GM_getValue(chave, null);
  }

  function gravarEstado(chave, valor) {
    try { sessionStorage.setItem(chave, JSON.stringify(valor)); } catch { /* fica só no GM */ }
    GM_setValue(chave, valor);
  }

  function apagarEstado(chave) {
    try { sessionStorage.removeItem(chave); } catch { /* nada a fazer */ }
    GM_deleteValue(chave);
  }

  // Compatibilidade com links de rascunho gerados antes da abertura imediata.
  function receberDaUrl() {
    const achado = /[#&]vx=([^&]*)/.exec(location.hash);
    if (!achado) return;
    try {
      const { rascunho } = JSON.parse(decodeURIComponent(achado[1]));
      receberRascunho(rascunho);
    } catch (erro) { registrar('rascunho na URL', erro); }
    history.replaceState(history.state, '', location.pathname + location.search);
  }

  function receberRascunho(rascunho) {
    const dados = rascunhos();
    const guardado = dados[rascunho.id];
    const maisNovo = guardado && Number(guardado.atualizadoEm) >= Number(rascunho.atualizadoEm) ? guardado : rascunho;
    if (maisNovo === rascunho) guardarRascunhos({ ...dados, [rascunho.id]: rascunho });
    sessionStorage.setItem(CHAVE_ATUAL, maisNovo.id);
    prepararRetomada(maisNovo);
  }

  // Cada clique tem sua própria entrega GM; duas abas não consomem a mesma ficha.
  function aguardarLancamento() {
    const hash = new URLSearchParams(location.hash.slice(1));
    const entrega = hash.get('vx_aguardar') || sessionStorage.getItem('vxGlpiAguardando');
    if (!entrega) return false;
    sessionStorage.setItem('vxGlpiAguardando', entrega);
    if (hash.has('vx_aguardar')) {
      hash.delete('vx_aguardar');
      history.replaceState(history.state, '', location.pathname + location.search + (hash.size ? '#' + hash : ''));
    }
    mostrarCarregamento('Buscando ficha no Vortex…');
    const inicio = Date.now();
    const chave = 'vxGlpiEntrega:' + entrega;
    const liberar = () => {
      clearInterval(intervalo);
      ocultarCarregamento();
    };
    const terminar = () => {
      liberar();
      window.removeEventListener('pagehide', liberar);
      sessionStorage.removeItem('vxGlpiAguardando');
    };
    const consultar = () => {
      const resultado = GM_getValue(chave, null);
      const idade = Date.now() - Number(resultado?.em);
      if (resultado && idade >= 0 && idade < VALIDADE) {
        terminar();
        GM_deleteValue(chave);
        if (resultado.erro) { ocultarCarregamento(); faixa(resultado.erro); return; }
        if (resultado.chamado) { mostrarCarregamento('Abrindo chamado existente…'); location.href = URL_GLPI + '?id=' + resultado.chamado; return; }
        receberRascunho(resultado.rascunho);
        mostrarCarregamento('Ficha recebida. Preparando o chamado…');
        iniciarGlpi();
      } else if (Date.now() - inicio >= 60000) {
        terminar();
        ocultarCarregamento();
        faixa('O Vortex não respondeu a tempo. Volte à ficha e clique em Lançar no GLPI novamente.');
      }
    };
    const intervalo = setInterval(consultar, 250);
    window.addEventListener('pagehide', liberar, { once: true });
    consultar();
    return true;
  }

  function rascunhoDaVisita(id) {
    return Object.values(rascunhos()).find((r) => r.visitId === texto(id));
  }

  function prepararRetomada(rascunho) {
    if (rascunho.campos) {
      apagarEstado('vxGlpiPendente');
      gravarEstado('vxGlpiRetomar', { rascunhoId: rascunho.id, em: Date.now() });
      return URL_GLPI + '?entities_id=' + encodeURIComponent(rascunho.campos.entities_id.value);
    }
    apagarEstado('vxGlpiRetomar');
    gravarEstado('vxGlpiPendente', { lancamento: rascunho.lancamento, criadoEm: Date.now(), rascunhoId: rascunho.id });
    return `${URL_GLPI}?entities_id=${ENTIDADE}&type=${TIPO}&status=${STATUS}&itilcategories_id=${CATEGORIA_PADRAO}`;
  }

  // "Rascunhos" no menu Assistência, logo abaixo de "Criar chamado", abrindo
  // uma página própria no lugar do conteúdo (menu e barra do GLPI ficam).
  // A página é /front/central.php?vx_rascunhos=1: o GLPI desenha a moldura e
  // o script troca o <main>. A home é ~5x mais leve que a lista de chamados
  // (128 KB × 624 KB na captura, e Chamados ainda faz a busca depois).
  const URL_RASCUNHOS = '/front/central.php?vx_rascunhos=1';
  const naPaginaRascunhos = () => location.pathname === '/front/central.php' && new URL(location.href).searchParams.has('vx_rascunhos');

  function menuRascunhos() {
    const criar = document.querySelector('a.dropdown-item[href="/front/ticket.form.php"]');
    if (!criar) return;
    let item = document.getElementById('vx-glpi-menu-rascunhos');
    if (!item) {
      item = document.createElement('a');
      item.id = 'vx-glpi-menu-rascunhos';
      item.className = 'dropdown-item';
      item.href = URL_RASCUNHOS;
      item.title = 'Rascunhos';
      item.innerHTML = '<i class="fa-fw ti ti-pencil"></i><span class="text-wrap"> Rascunhos </span><span class="badge bg-primary text-white ms-auto"></span>';
      criar.after(item);
    }
    const total = Object.keys(rascunhos()).length;
    const selo = item.querySelector('.badge');
    selo.textContent = String(total);
    selo.hidden = !total;
    if (naPaginaRascunhos() && !item.classList.contains('active')) {
      // Na home o menu Assistência vem fechado e nada dele está ativo: abre
      // como o GLPI faz nas páginas de Assistência e marca Rascunhos.
      document.querySelectorAll('.sidebar .nav-link.active, .dropdown-menu a.dropdown-item.active').forEach((a) => a.classList.remove('active'));
      item.classList.add('active');
      const submenu = item.closest('.dropdown-menu');
      const grupo = item.closest('li.nav-item');
      const abrir = grupo?.querySelector(':scope > .dropdown-toggle');
      submenu?.classList.add('show');
      grupo?.classList.add('active');
      abrir?.classList.add('active', 'show');
      abrir?.setAttribute('aria-expanded', 'true');
    }
  }

  function paginaRascunhos() {
    const main = document.querySelector('main#page') || document.querySelector('main');
    if (!main) return;
    document.title = 'Rascunhos - GLPI';
    const cartao = document.createElement('div');
    cartao.id = 'vx-glpi-pagina-rascunhos';
    cartao.className = 'card';
    cartao.style.cssText = 'display:block;width:100%';
    main.replaceChildren(cartao);
    const desenhar = () => {
      const lista = Object.values(rascunhos()).sort((a, b) => b.atualizadoEm - a.atualizadoEm);
      cartao.replaceChildren();
      const cabecalho = document.createElement('div');
      cabecalho.className = 'card-header';
      cabecalho.innerHTML = '<h3 class="card-title mb-0"></h3>';
      cabecalho.firstChild.textContent = `Rascunhos (${lista.length})`;
      cartao.append(cabecalho);
      const sincronizacao = document.createElement('div');
      sincronizacao.className = 'card-body text-muted';
      sincronizacao.style.fontSize = '.875em';
      const em = GM_getValue('vxGlpiSincronizadoEm', 0);
      const total = Object.values(GM_getValue('vxGlpiLancados', {})).filter((n) => /^\d+$/.test(String(n))).length;
      const estado = document.createElement('span');
      estado.textContent = em ? `Lançamentos sincronizados às ${horaLocal(em)} · ${total} fichas vinculadas` : 'Lançamentos ainda não sincronizados';
      const atualizar = document.createElement('button');
      atualizar.type = 'button'; atualizar.className = 'btn btn-sm btn-outline-primary ms-2'; atualizar.textContent = 'Atualizar';
      atualizar.disabled = !!sincronizacaoEmCurso;
      atualizar.onclick = () => sincronizarGlpi(true);
      sincronizacao.append(estado, atualizar);
      const servidor = linhaServidor();
      if (servidor) {
        const linhaSrv = document.createElement('div');
        linhaSrv.setAttribute('data-vx', 'servidor');
        linhaSrv.textContent = servidor;
        sincronizacao.append(linhaSrv);
      }
      cartao.append(sincronizacao);
      if (!lista.length) {
        const vazio = document.createElement('div');
        vazio.className = 'card-body text-muted';
        vazio.textContent = 'Nenhum rascunho. Os chamados novos são guardados aqui enquanto você escreve, e somem ao clicar em Adicionar.';
        cartao.append(vazio);
        return;
      }
      const itens = document.createElement('div');
      itens.className = 'list-group list-group-flush';
      cartao.append(itens);
      for (const r of lista) {
        // Layout em bloco com estilos próprios: dentro do main.legacy do GLPI,
        // itens flex encolhiam até uma letra por linha.
        const item = document.createElement('div');
        item.className = 'list-group-item';
        item.style.cssText = 'display:block;width:100%';
        item.dataset.rascunhoId = r.id;
        const info = document.createElement('div');
        info.style.cssText = 'display:block;width:100%;overflow-wrap:break-word';
        const titulo = document.createElement('div');
        titulo.className = 'fw-bold';
        titulo.textContent = r.campos?.name || r.lancamento?.titulo || '(sem título)';
        if (r.origem === 'vortex') {
          const selo = document.createElement('span');
          selo.className = 'badge bg-primary text-white ms-2';
          selo.textContent = 'Vortex';
          titulo.append(selo);
        }
        const detalhe = document.createElement('div');
        // Sem a classe "small": o GLPI tem "#page .small { width: 1% }".
        detalhe.className = 'text-muted';
        detalhe.style.fontSize = '.875em';
        const data = new Date(r.atualizadoEm);
        const dia = data.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
        const hora = data.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        detalhe.textContent = `${r.campos?.locations_id?.text || r.lancamento?.unidade || ''} · atualizado ${dia} ${hora}`;
        info.append(titulo, detalhe);
        const continuar = document.createElement('button');
        continuar.type = 'button'; continuar.className = 'btn btn-primary btn-sm'; continuar.textContent = 'Continuar';
        continuar.onclick = () => {
          const atual = rascunhos()[r.id];
          if (!atual) return;
          sessionStorage.setItem(CHAVE_ATUAL, atual.id);
          location.assign(prepararRetomada(atual));
        };
        const excluir = document.createElement('button');
        excluir.type = 'button'; excluir.className = 'btn btn-outline-danger btn-sm'; excluir.textContent = 'Excluir';
        let confirmado = false;
        excluir.onclick = () => {
          if (confirmado) excluirRascunho(r.id);
          else { confirmado = true; excluir.textContent = 'Toque de novo para excluir'; }
        };
        const acoes = document.createElement('div');
        acoes.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px';
        acoes.append(continuar, excluir);
        item.append(info, acoes);
        itens.append(item);
      }
    };
    return desenhar;
  }

  function rascunhosNoGlpi() {
    const desenharPagina = naPaginaRascunhos() ? paginaRascunhos() : null;
    atualizarRascunhos = () => { menuRascunhos(); desenharPagina?.(); };
    window.addEventListener('focus', atualizarRascunhos);
    // O menu pode ser montado depois do script.
    observar(menuRascunhos);
    atualizarRascunhos();
  }

  function observar(acao) {
    let agendado = false;
    const agendar = () => {
      if (agendado) return;
      agendado = true;
      setTimeout(() => { agendado = false; acao(); }, 50);
    };
    new MutationObserver(agendar).observe(document.documentElement, { childList: true, subtree: true });
    agendar();
  }

  function faixa(mensagem) {
    document.getElementById('vx-glpi-aviso')?.remove();
    const el = document.createElement('div');
    el.id = 'vx-glpi-aviso';
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:fixed;top:10px;left:12px;right:12px;z-index:2147483647;padding:12px 44px 12px 16px;border:1px solid #64748b;border-radius:6px;background:#eef2f6;color:#172033;font:14px/1.5 system-ui,sans-serif;box-shadow:0 3px 12px #0003;max-height:35vh;overflow:auto;color-scheme:light';
    const conteudo = document.createElement('span');
    conteudo.textContent = mensagem;
    const fechar = document.createElement('button');
    fechar.type = 'button';
    fechar.textContent = '×';
    fechar.setAttribute('aria-label', 'Fechar aviso');
    fechar.style.cssText = 'position:absolute;right:8px;top:6px;background:transparent;border:0;color:inherit;font:24px system-ui;cursor:pointer';
    fechar.onclick = () => el.remove();
    el.append(conteudo, fechar);
    document.body.appendChild(el);
  }

  let carregamentoGlpi;
  function mostrarCarregamento(mensagem) {
    if (carregamentoGlpi) { carregamentoGlpi.mensagem.textContent = mensagem; return; }
    const focoAnterior = document.activeElement;
    const overflowAnterior = document.body.style.overflow;
    const ocupadoAnterior = document.body.getAttribute('aria-busy');
    const camada = document.createElement('div');
    camada.id = 'vx-glpi-carregando';
    camada.setAttribute('role', 'dialog');
    camada.setAttribute('aria-modal', 'true');
    camada.setAttribute('aria-labelledby', 'vx-glpi-carregando-titulo');
    camada.setAttribute('aria-describedby', 'vx-glpi-carregando-mensagem');
    camada.tabIndex = -1;
    camada.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:rgba(0,0,0,.42);box-sizing:border-box';
    camada.innerHTML = '<style>@keyframes vx-glpi-girar{to{transform:rotate(360deg)}}#vx-glpi-carregando .vx-glpi-spinner{width:32px;height:32px;box-sizing:border-box;border:3px solid var(--tblr-border-color,#dce1e7);border-top-color:var(--tblr-primary,#206bc4);border-radius:50%;animation:vx-glpi-girar .8s linear infinite;margin:0 auto 20px}@media(prefers-reduced-motion:reduce){#vx-glpi-carregando .vx-glpi-spinner{animation:none}}</style><div style="width:100%;max-width:360px;padding:32px 24px;box-sizing:border-box;border-radius:8px;background:var(--tblr-bg-surface,var(--tblr-body-bg,#fff));color:var(--tblr-body-color,#182433);box-shadow:0 12px 32px rgba(0,0,0,.16);text-align:center;font-family:inherit"><div class="vx-glpi-spinner" aria-hidden="true"></div><p id="vx-glpi-carregando-titulo" style="font-size:18px;font-weight:600;line-height:1.35;margin:0 0 8px">Preparando chamado</p><p id="vx-glpi-carregando-mensagem" role="status" aria-live="polite" aria-atomic="true" style="font-size:14px;line-height:1.5;margin:0"></p></div>';
    const mensagemEl = camada.querySelector('#vx-glpi-carregando-mensagem');
    mensagemEl.textContent = mensagem;
    const bloqueados = new Set();
    const bloquear = () => [...document.body.children].forEach((el) => {
      if (el !== camada && !el.hasAttribute('inert')) { el.setAttribute('inert', ''); bloqueados.add(el); }
    });
    document.body.appendChild(camada);
    document.body.style.overflow = 'hidden';
    document.body.setAttribute('aria-busy', 'true');
    bloquear();
    const observador = new MutationObserver(bloquear);
    observador.observe(document.body, { childList: true });
    camada.focus();
    window.addEventListener('pagehide', ocultarCarregamento, { once: true });
    carregamentoGlpi = { mensagem: mensagemEl, fechar() {
      window.removeEventListener('pagehide', ocultarCarregamento);
      observador.disconnect();
      bloqueados.forEach((el) => el.removeAttribute('inert'));
      camada.remove();
      document.body.style.overflow = overflowAnterior;
      if (ocupadoAnterior === null) document.body.removeAttribute('aria-busy');
      else document.body.setAttribute('aria-busy', ocupadoAnterior);
      if (focoAnterior?.isConnected) focoAnterior.focus();
    } };
  }

  function ocultarCarregamento() {
    carregamentoGlpi?.fechar();
    carregamentoGlpi = null;
  }

  // ── 2. Vortex: identifica a visita antes do React abrir o detalhe ─────────
  // Abre o GLPI no clique e entrega os dados após confirmar a visita no servidor.
  async function lancarVisita(id, conferir) {
    const entrega = pagina.crypto.randomUUID();
    const chave = 'vxGlpiEntrega:' + entrega;
    const rascunhoAtual = rascunhoDaVisita(id);
    const entidade = rascunhoAtual?.campos?.entities_id?.value || ENTIDADE;
    const url = `${URL_GLPI}?entities_id=${encodeURIComponent(entidade)}&type=${TIPO}&status=${STATUS}&itilcategories_id=${CATEGORIA_PADRAO}#vx_aguardar=${entrega}`;
    const aba = window.open(url, '_blank');
    if (!aba) { faixa('Permita abrir novas guias para lançar a visita no GLPI.'); return; }
    const entregar = (resultado) => GM_setValue(chave, { ...resultado, em: Date.now() });
    try {
      // 1.10.1: com a ficha na cópia (lista ou finalização), monta na hora; senão busca o detalhe.
      let visita = visitaParaLancar(id);
      if (!visita) {
        const resposta = await fetch('/api/visitas/' + encodeURIComponent(id), { credentials: 'same-origin' });
        if (!resposta.ok) throw new Error('HTTP ' + resposta.status);
        visita = await resposta.json();
      }
      if (!visita || visita.id !== id || !texto(visita.unidade)) throw new Error('Visita sem dados sincronizados');
      if (conferir && !conferir(visita)) {
        const erro = 'Não consegui confirmar qual visita está aberta. Feche e abra a visita pela lista.';
        entregar({ erro });
        faixa(erro);
        return;
      }
      const chamado = GM_getValue('vxGlpiLancados', {})[id];
      if (/^\d+$/.test(String(chamado))) { entregar({ chamado }); return; }
      let rascunho = rascunhoDaVisita(id);
      if (!rascunho) {
        rascunho = novoRascunho({ origem: 'vortex', visitId: texto(id), lancamento: montarLancamento(visita) });
        guardarRascunhos({ ...rascunhos(), [rascunho.id]: rascunho });
      }
      // A aba de destino prepara a retomada; não publica ordens globais antes dela receber a entrega.
      entregar({ rascunho });
    } catch (erro) {
      registrar('buscar visita', erro);
      entregar({ erro: 'Não foi possível buscar a ficha no Vortex. Confira a conexão e se a visita foi sincronizada.' });
      faixa('Visita ainda não sincronizada ou sem internet');
    }
  }

  // Ao finalizar a ficha, o app faz POST /api/visitas e recebe a visita salva.
  // Só oferece se o POST partiu da Nova Visita: o reenvio da fila offline ao
  // abrir o app passa pelo mesmo fetch e não deve abrir cartão nenhum.
  function oferecerAoFinalizar() {
    const fetchOriginal = pagina.fetch;
    pagina.fetch = async function (entrada, opcoes) {
      let finalizando = false;
      let listando = null;
      try {
        const url = new URL(typeof entrada === 'string' ? entrada : entrada.url, location.href);
        const metodo = String(opcoes?.method || entrada?.method || 'GET').toUpperCase();
        finalizando = metodo === 'POST' && url.pathname === '/api/visitas' && location.pathname.startsWith('/nova-visita');
        if (metodo === 'GET' && url.pathname === '/api/visitas' && !opcoes?.vxPropria) listando = url;
        const editada = /^\/api\/visitas\/([^/]+)/.exec(url.pathname);
        if (editada && metodo !== 'GET' && metodo !== 'HEAD') esquecerLancamento(decodeURIComponent(editada[1]));
      } catch { /* entrada incomum: só repassa */ }
      const resposta = await fetchOriginal.apply(this, arguments);
      if (listando && resposta.ok && typeof resposta.clone === 'function') aproveitarListaDoApp(listando, resposta.clone());
      if (finalizando && resposta.ok) {
        resposta.clone().json()
          .then((visita) => {
            if (!visita?.id || visita._queued) return;
            guardarFinalizada(visita);
            cartaoFinalizada(visita);
          })
          .catch((erro) => registrar('ler visita finalizada', erro));
      }
      return resposta;
    };
  }

  function cartaoFinalizada(visita) {
    if (/^\d+$/.test(String(GM_getValue('vxGlpiLancados', {})[visita.id]))) return;
    document.querySelector('[data-testid="vx-glpi-finalizada"]')?.remove();
    const cartao = document.createElement('div');
    cartao.setAttribute('data-testid', 'vx-glpi-finalizada');
    cartao.className = 'rounded-lg border bg-background p-4 shadow-lg text-foreground space-y-3';
    cartao.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;max-width:420px;margin:0 auto;z-index:2147483646';
    cartao.innerHTML = '<p class="text-sm font-semibold">Visita registrada</p>' +
      '<p class="text-xs text-muted-foreground" data-vx="unidade"></p>' +
      '<div class="flex gap-2"></div>';
    cartao.querySelector('[data-vx="unidade"]').textContent = `${visita.unidade || ''} · ${visita.data || ''}`;
    const botoes = cartao.querySelector('.flex');
    const botao = (rotulo, classes, acao) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'inline-flex items-center justify-center rounded-md text-sm font-medium h-9 px-3 ' + classes;
      b.textContent = rotulo;
      b.addEventListener('click', acao);
      botoes.appendChild(b);
    };
    botao('Lançar no GLPI', 'bg-primary text-primary-foreground', () => { cartao.remove(); lancarVisita(visita.id); });
    botao('Agora não', 'hover:bg-accent', () => cartao.remove());
    document.body.appendChild(cartao);
  }

  // ── 2b. "GLPI pendente" na nuvenzinha ─────────────────────────────────────
  // A marca confirma; horário e unidade só sugerem chamados antigos.
  const MAX_ITENS = 5;
  let cacheVisitas = null;
  let buscaVisitas = null;
  let tentativaVisitas = 0;
  let atualizarPendentes = () => {};
  const horaLocal = (em) => new Date(em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  function chamadoProvavel(visita) {
    const dia = dataIso(visita.data);
    const abertura = dataAbertura(visita.data, visita.horaInicio).slice(0, 16);
    const unidade = normalizar(visita.unidade);
    if (!dia || !abertura || !unidade) return null;
    const descartes = GM_getValue('vxGlpiDescartesProvaveis', {})[visita.id] || [];
    return GM_getValue('vxGlpiChamadosRecentes', []).find((c) =>
      c.aberturaIso === abertura && normalizar(c.localizacao).split('>').pop().trim() === unidade && !descartes.includes(c.id));
  }

  function inicioDoControle() {
    let desde = Number(GM_getValue('vxGlpiDesde', 0));
    if (!desde) {
      const hoje = new Date();
      hoje.setHours(0, 0, 0, 0);
      desde = hoje.getTime();
      GM_setValue('vxGlpiDesde', desde);
    }
    return desde;
  }

  async function usuarioAtual() {
    try {
      const resposta = await fetch('/api/auth/me', { credentials: 'same-origin' });
      const id = (await resposta.json())?.user?.id;
      if (id) { usuarioMemo = id; return id; }
    } catch { /* offline: usa a sessão guardada pelo app */ }
    try { return JSON.parse(localStorage.getItem('vt_offline_session') || 'null')?.user?.id || null; } catch { return null; }
  }

  // Cópia enxuta da lista no aparelho (1.9.1): a lista inteira pesa ~900 KB e demora a chegar;
  // guarda só o que o controle usa, nunca fotos nem assinaturas.
  // 1.10.1: as visitas do próprio técnico (desde vxGlpiDesde − 60 dias) levam também os campos
  // de texto do lançamento e a marca `_lanc`, para lançar sem buscar /api/visitas/<id>.
  // v3 (1.11.0): customFieldsMeta guarda também `tipo`, que separa tabela, observação e checklist.
  const CHAVE_CACHE_VISITAS = 'vxGlpiVisitasCache_v3';
  const CHAVES_CACHE_ANTIGAS = ['vxGlpiVisitasCache_v1', 'vxGlpiVisitasCache_v2'];
  const VALIDADE_VISITAS = 2 * 60 * 1000;
  const LIMITE_CACHE_VISITAS = 1500000;
  const JANELA_LANCAMENTO = 60 * 24 * 60 * 60 * 1000;
  const CAMPOS_VISITA = ['id', 'tecnicoId', 'createdAt', 'deletedAt', '_queued', 'unidade', 'data', 'horaInicio'];
  // Tudo o que montarLancamento lê além de CAMPOS_VISITA.
  const CAMPOS_LANCAMENTO = ['tipoVisita', 'motivoVisita', 'observacoes', 'setores', 'sistemas', 'sistemasLabels', 'modulos',
    'responsavelNome', 'responsavelCargo', 'tecnico', 'statusAtendimento', 'justificativaNaoAtendido', 'horaFim', 'duracaoSegundos'];
  let usuarioMemo = null;
  let estadoLista = ''; // '' | 'atualizando' | 'offline'
  const finalizadas = new Map(); // id → visita enxuta com `_lanc`, vinda do POST de finalizar

  const ehDataUrl = (v) => typeof v === 'string' && /^\s*data:/i.test(v);

  // Campos de texto do lançamento, sem fotos/assinaturas/data URLs. Os campos personalizados
  // que montarLancamento ignora (objetos, data URLs) ficam de fora: o resultado é o mesmo.
  // Devolve null se algum campo de texto for uma data URL (aí o lançamento busca o detalhe).
  function camposDeLancamento(v) {
    const o = {};
    for (const campo of CAMPOS_LANCAMENTO) {
      const valor = v[campo];
      if (valor == null || valor === '') continue;
      if (ehDataUrl(valor) || (Array.isArray(valor) && valor.some(ehDataUrl))) return null;
      o[campo] = valor;
    }
    if (v.modulos && typeof v.modulos === 'object' && Object.values(v.modulos).some((l) => Array.isArray(l) && l.some(ehDataUrl))) return null;
    const personalizados = {};
    for (const [chave, valor] of Object.entries(v.customFields || {})) {
      if ((typeof valor === 'string' || typeof valor === 'number') && !ehDataUrl(valor)) personalizados[chave] = valor;
      else if (Array.isArray(valor) && valor.every((x) => typeof x === 'string')) personalizados[chave] = valor.filter((x) => !ehDataUrl(x));
    }
    if (Object.keys(personalizados).length) o.customFields = personalizados;
    const meta = Array.isArray(v.customFieldsMeta) ? v.customFieldsMeta.filter((m) => m && m.id != null)
      .map((m) => Object.fromEntries(['id', 'label', 'tipo'].filter((k) => m[k] != null).map((k) => [k, m[k]]))) : [];
    if (meta.length) o.customFieldsMeta = meta;
    o._lanc = 1;
    return o;
  }

  function enxuta(lista, usuario) {
    if (!Array.isArray(lista)) return [];
    const desde = usuario ? inicioDoControle() - JANELA_LANCAMENTO : Infinity;
    return lista.filter((v) => v && v.id != null).map((v) => {
      const o = {};
      for (const campo of CAMPOS_VISITA) if (v[campo] != null && v[campo] !== '') o[campo] = v[campo];
      if (usuario && v.tecnicoId === usuario && Date.parse(v.createdAt) >= desde) Object.assign(o, camposDeLancamento(v));
      return o;
    });
  }

  // Visita pronta para o lançamento sem buscar o detalhe: a recém-finalizada ou a da cópia.
  function visitaParaLancar(id) {
    const ok = (v) => v && v.id === id && v._lanc && !v.deletedAt && texto(v.unidade) ? v : null;
    if (ok(finalizadas.get(id))) return finalizadas.get(id);
    const lista = cacheVisitas?.visitas || lerCopiaVisitas(usuarioDaSessao() || usuarioMemo)?.visitas || [];
    return ok(lista.find((v) => v && v.id === id));
  }

  // A ficha mudou no servidor (edição/exclusão): o lançamento volta a usar o detalhe.
  function esquecerLancamento(id) {
    finalizadas.delete(id);
    const tirar = (lista) => (lista || []).map((v) => v && v.id === id && v._lanc
      ? Object.fromEntries(CAMPOS_VISITA.filter((c) => c in v).map((c) => [c, v[c]])) : v);
    if (cacheVisitas) cacheVisitas = { ...cacheVisitas, visitas: tirar(cacheVisitas.visitas) };
    try {
      const copia = JSON.parse(localStorage.getItem(CHAVE_CACHE_VISITAS) || 'null');
      if (copia && Array.isArray(copia.visitas)) localStorage.setItem(CHAVE_CACHE_VISITAS, JSON.stringify({ ...copia, visitas: tirar(copia.visitas) }));
    } catch { /* sem cópia */ }
  }

  // Resposta do POST de finalizar: guarda para o cartão e mescla na cópia, se houver.
  async function guardarFinalizada(visita) {
    // A visita acabou de ser criada pelo próprio técnico: não depende de tecnicoId/createdAt.
    const item = { ...enxuta([visita])[0], ...camposDeLancamento(visita) };
    if (!item._lanc) return;
    finalizadas.set(item.id, item);
    try {
      const usuario = await usuarioParaCopia();
      const base = cacheVisitas || lerCopiaVisitas(usuario);
      if (!usuario || !base || visita.tecnicoId !== usuario) return;
      const porId = new Map(base.visitas.map((v) => [v.id, v]));
      porId.set(item.id, item);
      cacheVisitas = { em: base.em, visitas: [...porId.values()] };
      gravarCopiaVisitas(usuario, base.em, cacheVisitas.visitas);
    } catch (erro) { registrar('guardar visita finalizada', erro); }
  }

  function usuarioDaSessao() {
    try { return JSON.parse(localStorage.getItem('vt_offline_session') || 'null')?.user?.id || null; } catch { return null; }
  }

  async function usuarioParaCopia() {
    return usuarioDaSessao() || usuarioMemo || await usuarioAtual();
  }

  function lerCopiaVisitas(usuario) {
    if (!usuario) return null;
    try {
      const copia = JSON.parse(localStorage.getItem(CHAVE_CACHE_VISITAS) || 'null');
      if (!copia || copia.usuario !== usuario || !Array.isArray(copia.visitas) || !(Number(copia.em) > 0)) return null;
      return { em: Number(copia.em), visitas: copia.visitas };
    } catch { return null; }
  }

  function gravarCopiaVisitas(usuario, em, visitas) {
    if (!usuario) return;
    try {
      let lista = enxuta(visitas, usuario);
      let texto = JSON.stringify({ em, usuario, visitas: lista });
      if (texto.length > LIMITE_CACHE_VISITAS) {
        lista.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        lista = lista.slice(0, Math.max(1, Math.floor(lista.length * LIMITE_CACHE_VISITAS / texto.length)));
        texto = JSON.stringify({ em, usuario, visitas: lista });
      }
      for (const antiga of CHAVES_CACHE_ANTIGAS) localStorage.removeItem(antiga);
      localStorage.setItem(CHAVE_CACHE_VISITAS, texto);
    } catch { /* cota cheia ou armazenamento bloqueado: segue sem cópia */ }
  }

  function repintarListas() {
    try { repintarVinculos(); } catch (erro) { registrar('repintar visitas', erro); }
  }

  // Resposta do próprio app a GET /api/visitas: aproveita sem baixar de novo.
  // Sem clienteId a lista é completa; com ele é parcial e só se mescla à cópia existente.
  async function aproveitarListaDoApp(url, resposta) {
    try {
      const corpo = await resposta.json();
      const usuario = await usuarioParaCopia();
      if (!usuario) return;
      const lista = enxuta(corpo, usuario);
      if (!url.searchParams.has('clienteId')) {
        cacheVisitas = { em: Date.now(), visitas: lista };
        estadoLista = '';
        gravarCopiaVisitas(usuario, cacheVisitas.em, lista);
      } else {
        const base = cacheVisitas || lerCopiaVisitas(usuario);
        if (!base) return;
        const porId = new Map(base.visitas.map((v) => [v.id, v]));
        for (const v of lista) porId.set(v.id, v);
        cacheVisitas = { em: base.em, visitas: [...porId.values()] };
        gravarCopiaVisitas(usuario, base.em, cacheVisitas.visitas);
      }
      repintarListas();
    } catch (erro) { registrar('aproveitar lista do app', erro); }
  }

  function buscarVisitas() {
    if (buscaVisitas) return buscaVisitas;
    // Mutações também chegam offline; não repetir a falha a cada desenho.
    if (Date.now() - tentativaVisitas < VALIDADE_VISITAS) return Promise.resolve(cacheVisitas?.visitas || null);
    tentativaVisitas = Date.now();
    buscaVisitas = (async () => {
      const resposta = await fetch('/api/visitas', { credentials: 'same-origin', vxPropria: true });
      if (!resposta.ok) throw new Error('HTTP ' + resposta.status);
      const corpo = await resposta.json();
      let usuario = null;
      try { usuario = await usuarioParaCopia(); } catch { /* sem usuário: lista sem campos de lançamento */ }
      const lista = enxuta(corpo, usuario);
      cacheVisitas = { em: Date.now(), visitas: lista };
      estadoLista = '';
      gravarCopiaVisitas(usuario, cacheVisitas.em, lista);
      return lista;
    })().finally(() => { buscaVisitas = null; });
    return buscaVisitas;
  }

  async function listaVisitas() {
    if (cacheVisitas && Date.now() - cacheVisitas.em < VALIDADE_VISITAS) return cacheVisitas.visitas;
    if (!cacheVisitas) {
      let usuario = null;
      try { usuario = await usuarioParaCopia(); } catch { /* sem usuário: sem cópia */ }
      const copia = cacheVisitas ? null : lerCopiaVisitas(usuario);
      if (copia) cacheVisitas = copia;
    }
    if (cacheVisitas) {
      // Mostra a cópia agora e atualiza por trás.
      if (!buscaVisitas && Date.now() - tentativaVisitas >= VALIDADE_VISITAS) {
        estadoLista = 'atualizando';
        buscarVisitas()
          .catch((erro) => { estadoLista = 'offline'; registrar('atualizar visitas', erro); })
          .finally(() => { if (estadoLista === 'atualizando') estadoLista = ''; repintarListas(); });
      }
      return cacheVisitas.visitas;
    }
    return buscarVisitas();
  }

  function notaDaLista() {
    if (!cacheVisitas) return '';
    if (estadoLista === 'atualizando') return 'atualizando…';
    if (estadoLista === 'offline') return `sem conexão · cópia de ${horaLocal(cacheVisitas.em)}`;
    return `atualizado às ${horaLocal(cacheVisitas.em)}`;
  }

  async function fichasPendentes() {
    const visitas = await listaVisitas();
    if (!visitas) throw new Error('Lista de visitas indisponível');
    const eu = await usuarioAtual();
    if (!eu) throw new Error('Usuário não identificado');
    const desde = inicioDoControle();
    const lancados = GM_getValue('vxGlpiLancados', {});
    return visitas
      .filter((v) => v && v.tecnicoId === eu && !v.deletedAt && !v._queued && !(v.id in lancados) && Date.parse(v.createdAt) >= desde)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  async function etiquetasDasVisitas() {
    if (location.pathname !== '/minhas-visitas') return;
    const linhas = [...document.querySelectorAll('tr[data-testid^="row-my-visit-"]')];
    if (!linhas.length) return;
    let visitas;
    try { visitas = await listaVisitas(); } catch { /* offline: as marcas e rascunhos bastam */ }
    if (location.pathname !== '/minhas-visitas') return;
    const porId = new Map((visitas || []).map((v) => [v.id, v]));
    const lancados = GM_getValue('vxGlpiLancados', {});
    const verde = 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300';
    for (const linha of linhas) {
      const id = linha.dataset.testid.slice('row-my-visit-'.length);
      const celula = linha.cells[4];
      let etiqueta = linha.querySelector('[data-vx-glpi-etiqueta]');
      const visita = porId.get(id);
      let rotulo = '', cores = '', titulo = '', acao = null;
      if (celula && !linha.classList.contains('opacity-50') &&
          [...linha.querySelectorAll('[data-testid]')].some((el) => el.dataset.testid === 'button-view-visita-' + id)) {
        const numero = lancados[id];
        const provavel = visita && chamadoProvavel(visita);
        if (/^\d+$/.test(String(numero))) {
          rotulo = `GLPI #${numero}`; cores = verde;
          acao = () => window.open(URL_GLPI + '?id=' + numero, '_blank');
        } else if (numero === 'manual') {
          rotulo = 'GLPI lançada'; cores = verde;
        } else if (provavel) {
          rotulo = `Provável #${provavel.id}`;
          cores = 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30';
          titulo = 'Confirme na nuvenzinha';
          acao = () => window.open(URL_GLPI + '?id=' + provavel.id, '_blank');
        } else if (rascunhoDaVisita(id)) {
          rotulo = 'Rascunho GLPI'; cores = 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300';
          acao = () => lancarVisita(id);
        } else if (visita && Date.parse(visita.createdAt) >= inicioDoControle()) {
          rotulo = 'GLPI pendente'; cores = 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300 border-red-200 dark:border-red-800';
          acao = () => lancarVisita(id);
        } else if (visita) {
          rotulo = 'GLPI ?'; cores = 'bg-muted text-muted-foreground border-border';
          titulo = 'Antes do controle: confira no GLPI ou marque na nuvenzinha';
        }
      }
      if (!rotulo) { etiqueta?.remove(); continue; }
      if (!etiqueta) {
        etiqueta = document.createElement('span');
        etiqueta.setAttribute('data-vx-glpi-etiqueta', '');
        celula.appendChild(etiqueta);
      }
      // Só altera o necessário para o observador não alimentar a si mesmo.
      if (etiqueta.textContent !== rotulo) etiqueta.textContent = rotulo;
      // 1.11.0: sempre na linha de baixo do status do app, alinhada à esquerda (coluna regular).
      const classes = 'flex w-fit mt-1 items-center rounded-md border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ' + (acao ? 'cursor-pointer ' : 'cursor-default ') + cores;
      if (etiqueta.className !== classes) etiqueta.className = classes;
      if (etiqueta.title !== titulo) etiqueta.title = titulo;
      etiqueta.onclick = (e) => { e.stopPropagation(); acao?.(); };
    }
  }

  async function caixaPendentes(popover) {
    popover.setAttribute('data-vx-glpi', '');
    const alvo = popover.querySelector('.space-y-3') || popover;
    const caixa = document.createElement('div');
    caixa.className = 'rounded-md border bg-muted/40 p-2 space-y-2';
    caixa.setAttribute('data-testid', 'vx-glpi-pendentes');
    const titulo = document.createElement('p');
    titulo.className = 'text-xs font-medium';
    titulo.textContent = 'GLPI pendente: verificando…';
    caixa.appendChild(titulo);
    alvo.appendChild(caixa);

    let fichas;
    try { fichas = await fichasPendentes(); }
    catch (erro) { registrar('fichas pendentes', erro); titulo.textContent = 'GLPI pendente: sem conexão para verificar'; return; }

    const desenhar = () => {
      const lancados = GM_getValue('vxGlpiLancados', {});
      fichas = fichas.filter((v) => !(v.id in lancados));
      caixa.querySelectorAll('[data-vx="item"], [data-vx="nota"], [data-vx="nota-servidor"], [data-vx="nota-lista"]').forEach((el) => el.remove());
      const desde = new Date(inicioDoControle()).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
      titulo.textContent = fichas.length ? `GLPI pendente: ${fichas.length} ficha${fichas.length > 1 ? 's' : ''}` : `GLPI em dia (fichas desde ${desde})`;
      for (const visita of fichas.slice(0, MAX_ITENS)) {
        const item = document.createElement('div');
        item.setAttribute('data-vx', 'item');
        item.className = 'flex items-start gap-2';
        item.innerHTML = '<p class="text-xs text-muted-foreground flex-1"></p>';
        item.firstChild.textContent = `${visita.unidade} · ${String(visita.data || '').slice(0, 5)} ${visita.horaInicio || ''}`;
        const acao = (rotulo, classes, fazer) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'text-xs font-medium hover:underline ' + classes;
          b.textContent = rotulo;
          b.addEventListener('click', fazer);
          item.appendChild(b);
        };
        const provavel = chamadoProvavel(visita);
        const confirmar = (numero) => {
          const lancados = GM_getValue('vxGlpiLancados', {});
          lancados[visita.id] = numero;
          gravarLancados(lancados, visita.id);
          fichas = fichas.filter((f) => f.id !== visita.id);
          desenhar();
        };
        if (provavel) {
          item.firstChild.textContent += ` · provável #${provavel.id}`;
          acao('Confirmar', 'text-primary', () => confirmar(provavel.id));
          acao('Não é', 'text-muted-foreground', () => {
            const descartes = GM_getValue('vxGlpiDescartesProvaveis', {});
            descartes[visita.id] = [...new Set([...(descartes[visita.id] || []), provavel.id])];
            gravarDescartes(descartes, visita.id);
            desenhar();
          });
        } else {
          acao(rascunhoDaVisita(visita.id) ? 'Continuar' : 'Lançar', 'text-primary', async () => { await lancarVisita(visita.id); desenhar(); });
          acao('Já lancei', 'text-muted-foreground', () => confirmar('manual'));
        }
        caixa.appendChild(item);
      }
      const nota = document.createElement('p');
      nota.setAttribute('data-vx', 'nota');
      nota.className = 'text-xs text-muted-foreground';
      const resto = fichas.length - MAX_ITENS;
      const em = GM_getValue('vxGlpiSincronizadoEm', 0);
      nota.textContent = (resto > 0 ? `+${resto} mais. ` : '') + (em ? `Sincronizado com o GLPI às ${horaLocal(em)}` : 'Abra o GLPI para sincronizar');
      caixa.appendChild(nota);
      const notaLista = notaDaLista();
      if (notaLista) {
        const el = document.createElement('p');
        el.setAttribute('data-vx', 'nota-lista');
        el.className = 'text-xs text-muted-foreground';
        el.textContent = 'Fichas: ' + notaLista;
        caixa.appendChild(el);
      }
      const servidor = linhaServidor();
      if (servidor) {
        const notaServidor = document.createElement('p');
        notaServidor.setAttribute('data-vx', 'nota-servidor');
        notaServidor.className = 'text-xs text-muted-foreground';
        notaServidor.textContent = servidor;
        caixa.appendChild(notaServidor);
      }
    };
    atualizarPendentes = () => {
      if (!caixa.isConnected) return;
      desenhar();
      // A lista pode ter mudado (cópia substituída pela atualização): recalcula as fichas.
      fichasPendentes().then((novas) => { if (caixa.isConnected) { fichas = novas; desenhar(); } }).catch(() => {});
    };
    desenhar();
  }

  function abrirFichaDaUrl() {
    const parametros = new URL(location.href).searchParams;
    const id = parametros.get('vx_ficha');
    const busca = texto(parametros.get('busca'));
    if (location.pathname !== '/historico' || !id) return;
    let debounce;
    let encerrado = false;
    let buscaPreenchida = !busca;
    const encerrar = () => {
      encerrado = true;
      observador.disconnect();
      clearTimeout(debounce);
      clearTimeout(limite);
    };
    const procurar = () => {
      if (encerrado) return;
      if (!buscaPreenchida) {
        const campo = document.querySelector('input#historico-busca, input[data-testid="input-busca"]');
        if (campo) {
          buscaPreenchida = true;
          // O setter nativo permite que o onChange do input controlado reconheça a alteração.
          Object.getOwnPropertyDescriptor(pagina.HTMLInputElement.prototype, 'value').set.call(campo, busca);
          campo.dispatchEvent(new pagina.Event('input', { bubbles: true }));
          // A consulta pode renderizar os cartões depois do debounce de 300 ms.
          debounce = setTimeout(procurar, 400);
        }
      }
      // No Histórico o cartão abre o detalhe; a linha sozinha não tem handler.
      // O Histórico usa o id operacional "visita:<id>" nas fichas avulsas.
      const prefixos = ['card-visita-visita:', 'card-visita-', 'button-view-visita-', 'row-my-visit-'];
      const elementos = [...document.querySelectorAll('[data-testid]')];
      const alvo = prefixos.map((p) => elementos.find((el) => el.dataset.testid === p + id)).find(Boolean);
      if (!alvo) return;
      encerrar();
      alvo.click();
      const url = new URL(location.href);
      url.searchParams.delete('vx_ficha');
      history.replaceState(history.state, '', url.href);
    };
    const observador = new MutationObserver(() => { clearTimeout(debounce); debounce = setTimeout(procurar, 80); });
    observador.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-testid'] });
    const limite = setTimeout(() => {
      encerrar();
      faixa('Ficha não encontrada nesta lista. Confira a data ou se você tem acesso ao Histórico.');
    }, 20000);
    procurar();
  }

  function iniciarVortex() {
    oferecerAoFinalizar();
    inicioDoControle();
    observar(() => {
      const popover = document.querySelector('[data-testid="popover-offline-status"]:not([data-vx-glpi])');
      if (popover) caixaPendentes(popover);
    });
    let visitId = '';
    const prefixos = ['row-my-visit-', 'button-view-visita-', 'card-visita-'];
    document.addEventListener('click', (e) => {
      const alvo = e.target.closest?.('[data-testid^="row-my-visit-"],[data-testid^="button-view-visita-"],[data-testid^="card-visita-"]');
      if (!alvo) return;
      const testid = alvo.getAttribute('data-testid');
      const prefixo = prefixos.find((p) => testid.startsWith(p));
      visitId = testid.slice(prefixo.length).replace(/^visita:/, '');
      atualizarBotoes();
    }, true);

    function atualizarBotoes() {
      const lancados = GM_getValue('vxGlpiLancados', {});
      for (const imprimir of document.querySelectorAll('[data-testid="button-visit-print"]')) {
        let botao = imprimir.parentElement.querySelector('[data-testid="vx-lancar-glpi"]');
        if (!botao) {
          botao = document.createElement('button');
          botao.type = 'button';
          botao.setAttribute('data-testid', 'vx-lancar-glpi');
          botao.className = imprimir.className;
          imprimir.before(botao);
          botao.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!visitId) { faixa('Abra a visita pela lista para identificar o lançamento.'); return; }
            botao.disabled = true;
            // O id vem do último clique na lista; o detalhe pode ter sido aberto
            // por outro caminho. Só segue se o diálogo mostra a mesma unidade e data.
            const dialogo = normalizar((imprimir.closest('[role="dialog"]') || document.body).textContent);
            await lancarVisita(visitId, (visita) => dialogo.includes(normalizar(visita.unidade)) && dialogo.includes(normalizar(visita.data)));
            botao.disabled = false;
          });
        }
        const numero = lancados[visitId];
        const rotulo = /^\d+$/.test(String(numero)) ? `Abrir chamado #${numero}` : 'Lançar no GLPI';
        if (botao.textContent !== rotulo) botao.textContent = rotulo;
      }
    }
    observar(atualizarBotoes);
    observar(etiquetasDasVisitas);
    repintarVinculos = () => { atualizarBotoes(); atualizarPendentes(); etiquetasDasVisitas(); };
    window.addEventListener('focus', repintarVinculos);
    abrirFichaDaUrl();
  }

  // ── 3. GLPI: usa a configuração viva, inclusive os tokens da sessão ───────
  const INTERVALO_SYNC = 10 * 60 * 1000;
  let sincronizacaoEmCurso = null;

  function lerChamados(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const form = doc.querySelector('form[data-search-itemtype="Ticket"]');
    if (!form || !/^\d+$/.test(form.dataset.count || '')) throw new Error('Busca indisponível ou sessão expirada');
    doc.querySelectorAll('script, style').forEach((el) => el.remove());
    const tabela = form.querySelector('th[data-searchopt-id="2"]')?.closest('table');
    const total = Number(form.dataset.count);
    if (!tabela) {
      if (!total) return { chamados: [], total, limite: Number(form.dataset.limit) };
      throw new Error('Busca sem tabela de chamados');
    }
    const colunas = [...tabela.querySelectorAll('thead th')];
    const indice = (campo) => colunas.findIndex((th) => th.dataset.searchoptId === String(campo));
    if ([2, 21, 15, 83].some((campo) => indice(campo) < 0)) throw new Error('Busca sem as colunas necessárias');
    const chamados = [...tabela.tBodies].flatMap((body) => [...body.rows]).map((tr) => {
      const celula = (campo) => texto(tr.cells[indice(campo)]?.textContent);
      const id = Number(celula(2).replace(/\s/g, ''));
      const data = /^(\d{2})[-/](\d{2})[-/](\d{4})\s+(\d{2}:\d{2})/.exec(celula(15));
      const aberturaIso = data ? `${data[3]}-${data[2]}-${data[1]} ${data[4]}` : celula(15).slice(0, 16);
      // O texto completo fica no tooltip, mesmo quando a célula é abreviada.
      const descricao = celula(21);
      const visitas = [...descricao.matchAll(/Ficha Vortex\b[\s\S]*?\b(v_[a-z0-9]+_[a-z0-9]+)\b/g)].map((m) => m[1]);
      return { id, aberturaIso, localizacao: celula(83), visitas };
    }).filter((c) => Number.isSafeInteger(c.id) && c.id > 0);
    return { chamados, total, limite: Number(form.dataset.limit) };
  }

  function sincronizarGlpi(forcar = false) {
    if (sincronizacaoEmCurso) return sincronizacaoEmCurso;
    const token = document.querySelector('meta[property="glpi:csrf_token"]')?.content || document.querySelector('input[name="_glpi_csrf_token"]')?.value;
    if (!token) return Promise.resolve();
    const agora = Date.now();
    // A cópia síncrona cobre recargas/guias enquanto o GM termina de gravar.
    let tentativaLocal = 0;
    try { tentativaLocal = Number(localStorage.getItem('vxGlpiTentativaEm')); } catch { /* usa GM */ }
    const ultima = Math.max(tentativaLocal, Number(GM_getValue('vxGlpiTentativaEm', 0)), Number(GM_getValue('vxGlpiSincronizadoEm', 0)));
    if (!forcar && agora - ultima < INTERVALO_SYNC) return Promise.resolve();
    try { localStorage.setItem('vxGlpiTentativaEm', String(agora)); } catch { /* usa GM */ }
    GM_setValue('vxGlpiTentativaEm', agora);
    sincronizacaoEmCurso = (async () => {
      try {
        const desde = new Date(inicioDoControle());
        desde.setDate(desde.getDate() - 60);
        const dia = `${desde.getFullYear()}-${String(desde.getMonth() + 1).padStart(2, '0')}-${String(desde.getDate()).padStart(2, '0')}`;
        const encontrados = new Map();
        // Consultas planas preservam o OR entre requerente e técnico sem agrupar filtros.
        for (const ator of [4, 5]) {
          for (const filtro of [{ field: 21, searchtype: 'contains', value: 'Ficha Vortex' }, { field: 15, searchtype: 'morethan', value: dia }]) {
            let inicio = 0;
            for (let paginaBusca = 0; ; paginaBusca++) {
              if (paginaBusca >= 100) throw new Error('Busca incompleta: mais de 100 páginas');
              const params = new URLSearchParams({ action: 'display_results', searchform_id: 'search_vortex_glpi', itemtype: 'Ticket', glpilist_limit: '200', is_deleted: '0', as_map: '0', browse: '0', start: String(inicio), _glpi_csrf_token: token });
              params.append('sort[]', '15'); params.append('order[]', 'DESC');
              for (const campo of [2, 21, 15, 83]) params.append('forcedisplay[]', String(campo));
              for (const [n, criterio] of [{ ...filtro, link: 'AND' }, { field: ator, searchtype: 'equals', value: 'myself', link: 'AND' }].entries()) {
                for (const [chave, valor] of Object.entries(criterio)) params.set(`criteria[${n}][${chave}]`, String(valor));
              }
              const controle = new AbortController();
              const limite = setTimeout(() => controle.abort(), 15000);
              let resultado;
              try {
                const resposta = await fetch('/ajax/search.php?' + params, { credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest' }, signal: controle.signal });
                if (!resposta.ok) throw new Error('HTTP ' + resposta.status);
                resultado = lerChamados(await resposta.text());
              } finally { clearTimeout(limite); }
              for (const c of resultado.chamados) encontrados.set(c.id, c);
              const passo = resultado.limite;
              if (inicio + passo >= resultado.total || !resultado.total) break;
              if (!(passo > 0) || !resultado.chamados.length) throw new Error('Paginação incompleta');
              inicio += passo;
            }
          }
        }
        const lancados = GM_getValue('vxGlpiLancados', {});
        const alterados = [];
        const recentes = [];
        const chamados = [...encontrados.values()].sort((a, b) => b.aberturaIso.localeCompare(a.aberturaIso) || b.id - a.id);
        for (const c of chamados) {
          for (const id of c.visitas) {
            if (/^\d+$/.test(String(lancados[id])) && Number(lancados[id]) !== c.id) {
              registrar('marca duplicada: vínculo preservado', id);
              continue;
            }
            if (String(lancados[id]) !== String(c.id)) alterados.push(id);
            lancados[id] = c.id;
          }
          if (!c.visitas.length && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(c.aberturaIso) && c.aberturaIso >= dia + ' 00:00') {
            recentes.push({ id: c.id, aberturaIso: c.aberturaIso, localizacao: c.localizacao });
          }
        }
        await gravarLancados(lancados, alterados);
        await GM_setValue('vxGlpiChamadosRecentes', recentes.slice(0, 300));
        await GM_setValue('vxGlpiSincronizadoEm', Date.now());
      } catch (erro) { registrar('sincronizar chamados', erro); }
    })().finally(() => { sincronizacaoEmCurso = null; atualizarRascunhos(); });
    atualizarRascunhos();
    return sincronizacaoEmCurso;
  }

  function esperar(obter, limite = 15000) {
    return new Promise((ok, falhar) => {
      const inicio = Date.now();
      const tentar = () => {
        try {
          const valor = obter();
          if (valor) { ok(valor); return; }
          if (Date.now() - inicio >= limite) { falhar(new Error('Campo/editor indisponível após 15 s')); return; }
          setTimeout(tentar, 50);
        } catch (erro) { falhar(erro); }
      };
      tentar();
    });
  }

  function selecionar(campo, id, rotulo) {
    if (String(campo.value) === String(id)) return false;
    if (![...campo.options].some((o) => String(o.value) === String(id))) campo.add(new Option(rotulo, String(id), true, true));
    pagina.jQuery(campo).val(String(id)).trigger('change');
    return true;
  }

  function achatar(resultados) {
    return (resultados || []).flatMap((r) => r.children ? achatar(r.children) : [r]).filter((r) => !r.disabled && r.id != null);
  }

  async function buscar(campo, termo) {
    const $ = pagina.jQuery;
    const ajax = await esperar(() => $(campo).data('select2')?.options.get('ajax'));
    const params = { term: termo, page: 1, _type: 'query' };
    const dados = typeof ajax.data === 'function' ? ajax.data.call($(campo), params) : { ...ajax.data, searchText: termo };
    const url = typeof ajax.url === 'function' ? ajax.url.call($(campo), params) : ajax.url;
    // Paginar evita decidir por um resultado parcial ou ignorar o usuário logado.
    const encontrados = [];
    for (let numero = 1; numero <= 20; numero++) {
      const resposta = await $.ajax({ url, type: ajax.type || 'GET', dataType: 'json', data: { ...dados, page: numero }, timeout: 10000 });
      const processada = ajax.processResults ? ajax.processResults(resposta, { ...params, page: numero }) : resposta;
      encontrados.push(...achatar(processada.results));
      if (!processada.pagination?.more) return encontrados;
    }
    throw new Error('Consulta incompleta: mais de 20 páginas');
  }

  function escolherLocalizacao(resultados, unidade) {
    const nome = normalizar(unidade);
    if (!nome) return null;
    const exatos = resultados.filter((r) => normalizar(r.text).endsWith('> ' + nome) || normalizar(r.text) === nome);
    if (exatos.length === 1) return exatos[0];
    if (exatos.length > 1) return null;
    const parciais = resultados.filter((r) => normalizar(r.text).includes(nome));
    return parciais.length === 1 ? parciais[0] : null;
  }

  function categoriaCompativel(resultado, modulo) {
    const caminho = normalizar(resultado.text);
    if (!caminho.startsWith('ti > sistemas > saude simples >')) return false;
    const nome = caminho.split('>').pop().trim();
    const alvo = normalizar(modulo);
    return nome === alvo || (alvo === 'prontuario' && nome === 'prontuario eletronico') || (alvo === 'prontuario eletronico' && nome === 'prontuario');
  }

  function capturarAtores(form) {
    const atores = JSON.parse(form.querySelector('#_actors').value);
    return Object.fromEntries(TIPOS_ATOR.map((tipo) => {
      const campo = form.querySelector(`select[data-actor-type="${tipo}"]`);
      const dados = pagina.jQuery(campo).select2('data');
      return [tipo, (atores[tipo] || []).map((a, i) => {
        const id = `${a.itemtype}_${a.items_id}`;
        const dado = dados.find((d) => d.id === id) || dados[i];
        // O select2 nem sempre tem o nome (atores postos pelo modelo/categoria);
        // o <option> e o selo desenhado são as outras fontes.
        const opcao = [...campo.options].find((o) => o.value === id);
        const selo = campo.nextElementSibling?.querySelector(`.actor_entry[data-itemtype="${a.itemtype}"][data-items-id="${a.items_id}"]`);
        const nome = texto(dado?.text) || texto(opcao?.dataset.text) || texto(opcao?.textContent) || texto(selo?.textContent);
        // O selo de grupo selecionado mostra o title ("Operação > Sistemas Guarujá"), não o nome.
        const titulo = texto(dado?.title) || texto(opcao?.dataset.title) || texto(opcao?.title);
        return { ...a, id: dado?.id || id, text: nome, title: titulo };
      })];
    }));
  }

  function capturarCampos(form) {
    const campo = (nome) => form.querySelector(`[name="${nome}"]`);
    const content = pagina.tinymce?.get(campo('content').id)?.getContent() ?? campo('content').value;
    return {
      name: campo('name').value, content,
      ...Object.fromEntries(SELECTS_RASCUNHO.map((nome) => {
        const el = campo(nome);
        return [nome, { value: el.value, text: pagina.jQuery(el).select2('data')[0]?.text || '' }];
      })),
      date: campo('date').value, atores: capturarAtores(form),
    };
  }

  function definirData(el, valor) {
    const calendario = el.closest('.flatpickr')?._flatpickr || el._flatpickr;
    if (calendario) calendario.setDate(valor, true, 'Y-m-d H:i:S');
    else { el.value = valor; el.dispatchEvent(new Event('change', { bubbles: true })); }
    if (el.value !== valor) throw new Error('Valor não aceito: ' + el.value);
  }

  async function definirConteudo(el, html) {
    const editor = await esperar(() => {
      const ed = pagina.tinymce?.get(el.id);
      return ed?.initialized && ed;
    });
    if (editor.getContent() !== html) {
      editor.setContent(html);
      editor.save();
      editor.fire('change');
    }
  }

  async function aplicarAtores(form, tipo, lista) {
    const $ = pagina.jQuery;
    const campo = form.querySelector(`select[data-actor-type="${tipo}"]`);
    if (!campo) throw new Error('Ator não encontrado: ' + tipo);
    await esperar(() => $(campo).data('select2'));
    const selecionados = () => $(campo).val() || [];
    // Sem nome o selo do GLPI fica só com o ícone: busca o nome atual no
    // próprio GLPI e, se não achar, mostra "Grupo 9" / "Usuário 304".
    // Grupo selecionado é desenhado pelo title; rascunhos antigos não o guardavam.
    const incompleto = (a) => !texto(a.text) || (a.itemtype === 'Group' && !texto(a.title));
    if (lista.some(incompleto)) {
      let resultados = [];
      try {
        resultados = await buscar(campo, '');
        if (lista.some((a) => a.itemtype === 'Group' && !resultados.some((r) => r.id === a.id))) resultados.push(...await buscar(campo, 'guaruja'));
      } catch (erro) { registrar('nomes dos atores', erro); }
      lista = lista.map((a) => {
        if (!incompleto(a)) return a;
        const achado = resultados.find((r) => r.id === a.id);
        const nome = texto(a.text) || texto(achado?.text) || `${a.itemtype === 'Group' ? 'Grupo' : 'Usuário'} ${a.items_id}`;
        return { ...a, text: nome, title: texto(a.title) || texto(achado?.title) || nome };
      });
    }
    // O requester nativo envia o template; durante a restauração só sincroniza actors.
    const descritor = Object.getOwnPropertyDescriptor(form, 'submit');
    Object.defineProperty(form, 'submit', { configurable: true, value: () => {} });
    try {
      for (const dado of $(campo).select2('data')) {
        if (lista.some((a) => a.id === dado.id)) continue;
        $(campo).val(selecionados().filter((id) => id !== dado.id)).trigger('change');
        $(campo).trigger({ type: 'select2:unselect', params: { data: dado } });
      }
      for (const dado of lista) {
        const ids = [...new Set([...selecionados(), dado.id])];
        // Recriar a opção também descarta metadados antigos no cache do select2.
        $(campo).find('option').filter((_, o) => o.value === dado.id).remove();
        const opcao = new Option(dado.text, dado.id, true, true);
        for (const chave of ['itemtype', 'items_id', 'use_notification', 'default_email', 'alternative_email', 'text', 'title']) {
          const nome = chave.replace(/_/g, '-');
          const valor = dado[chave] ?? (chave === 'use_notification' ? false : '');
          opcao.setAttribute('data-' + nome, String(valor));
          $(opcao).data(nome, valor);
        }
        campo.add(opcao);
        $(campo).val(ids).trigger('change');
        $(campo).trigger({ type: 'select2:select', params: { data: dado } });
      }
    } finally {
      if (descritor) Object.defineProperty(form, 'submit', descritor);
      else delete form.submit;
    }
  }

  async function preencherAtores(form) {
    const $ = pagina.jQuery;
    const campo = form.querySelector('select[data-actor-type="assign"]');
    if (!campo) throw new Error('Atribuído não encontrado');
    const atores = JSON.parse(form.querySelector('#_actors').value);
    const usuario = atores.requester.find((a) => a.itemtype === 'User' && Number(a.items_id) > 0);
    if (!usuario) throw new Error('Usuário logado ausente no requerente padrão');
    await esperar(() => $(campo).data('select2'));
    const idUsuario = 'User_' + usuario.items_id;
    const idGrupo = 'Group_' + GRUPO_SISTEMAS;
    const lista = capturarAtores(form).assign.filter((a) => a.id !== 'Group_' + GRUPO_SERVICE_DESK);
    const faltantes = [idUsuario, idGrupo].filter((id) => !lista.some((a) => a.id === id));
    if (faltantes.length) {
      const resultados = await buscar(campo, '');
      if (!resultados.some((a) => a.id === idGrupo)) resultados.push(...await buscar(campo, 'guaruja'));
      for (const id of faltantes) {
        const dado = resultados.find((a) => a.id === id);
        if (!dado) { registrar('ator ausente', id); continue; }
        lista.push(dado);
      }
    }
    await aplicarAtores(form, 'assign', lista);
    const atual = JSON.parse(form.querySelector('#_actors').value).assign;
    if (![idUsuario, idGrupo].every((id) => atual.some((a) => `${a.itemtype}_${a.items_id}` === id)) || atual.some((a) => a.itemtype === 'Group' && Number(a.items_id) === GRUPO_SERVICE_DESK)) {
      throw new Error('Atribuído incompleto; confira usuário logado + Sistemas Guarujá');
    }
  }

  // ── 4. Preenche uma vez; recargas de template retomam do armazenamento ───
  function iniciarGlpi() {
    if (aguardarLancamento()) return;
    receberDaUrl();
    const enviando = GM_getValue('vxGlpiEnviando', null);
    const numero = new URL(location.href).searchParams.get('id');
    const idadeEnvio = Date.now() - Number(enviando?.em);
    // O chamado criado vem do aviso "Item adicionado com sucesso: <link>", que o
    // GLPI mostra tanto ao abrir o chamado quanto ao voltar para o formulário
    // em branco (o padrão, com "ir para o item criado" desligado). Abrir outro
    // chamado qualquer nesses 3 min não tem esse aviso e não conta.
    const criado = [...document.querySelectorAll('#messages_after_redirect a[href*="ticket.form.php?id="]')]
      .map((a) => new URL(a.getAttribute('href'), location.href).searchParams.get('id'))
      .find((id) => /^[1-9]\d*$/.test(id || ''));
    if (criado && enviando && idadeEnvio >= 0 && idadeEnvio < 3 * 60 * 1000) {
      if (enviando.visitId) {
        const lancados = GM_getValue('vxGlpiLancados', {});
        lancados[enviando.visitId] = Number(criado);
        gravarLancados(lancados, enviando.visitId);
      }
      // Não apaga uma segunda visita aberta enquanto o primeiro chamado era revisto.
      if (lerEstado('vxGlpiPendente')?.lancamento?.visitId === enviando.visitId) apagarEstado('vxGlpiPendente');
      if (enviando.rascunhoId) excluirRascunho(enviando.rascunhoId);
      GM_deleteValue('vxGlpiEnviando');
    }
    rascunhosNoGlpi();
    sincronizarGlpi();
    window.addEventListener('focus', () => sincronizarGlpi());
    setInterval(() => sincronizarGlpi(), INTERVALO_SYNC);
    if (location.pathname !== '/front/ticket.form.php' || (numero && numero !== '0')) { ocultarCarregamento(); return; }
    let preenchendo = false;
    let temporizador;
    let visitIdAtual;
    cancelarAutossalvar = () => { clearTimeout(temporizador); temporizador = null; };
    const prontos = new WeakSet();
    const vinculados = new WeakSet();
    const editores = new WeakSet();

    function indicador(form) {
      let linha = form.querySelector('#vx-glpi-rascunho-salvo');
      const rascunho = rascunhos()[sessionStorage.getItem(CHAVE_ATUAL)];
      if (!rascunho?.campos) { linha?.remove(); return; }
      if (!linha) {
        linha = document.createElement('div'); linha.id = 'vx-glpi-rascunho-salvo';
        // Sem a classe "small": o GLPI tem "#page .small { width: 1% }", que
        // espremia a linha até uma letra por vez.
        linha.className = 'col-12 text-muted mb-2 d-flex flex-wrap align-items-center gap-2';
        linha.style.cssText = 'flex:0 0 100%;width:100%;max-width:100%;font-size:.875em';
        linha.innerHTML = '<span role="status"></span> <button type="button" class="btn btn-sm btn-link">Descartar rascunho</button>';
        linha.querySelector('button').onclick = () => {
          cancelarAutossalvar();
          excluirRascunho(sessionStorage.getItem(CHAVE_ATUAL));
          linha.remove();
        };
        const titulo = form.querySelector('[name="name"]');
        (titulo?.closest('.form-field') || titulo)?.before(linha);
      }
      linha.querySelector('span').textContent = 'Rascunho salvo às ' + new Date(rascunho.atualizadoEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    }

    function salvar(form) {
      if (preenchendo) return;
      try {
        const campos = capturarCampos(form);
        const textoHtml = document.createElement('div'); textoHtml.innerHTML = campos.content;
        const dados = rascunhos();
        const atual = dados[sessionStorage.getItem(CHAVE_ATUAL)];
        // Formulário sem título e sem descrição nunca é gravado: nem cria
        // rascunho nem apaga o conteúdo de um rascunho ligado a esta aba.
        if (!texto(campos.name) && !texto(textoHtml.textContent)) return;
        const rascunho = atual || novoRascunho({ origem: 'glpi' });
        rascunho.campos = campos; rascunho.atualizadoEm = Date.now();
        sessionStorage.setItem(CHAVE_ATUAL, rascunho.id);
        guardarRascunhos({ ...dados, [rascunho.id]: rascunho });
        indicador(form);
      } catch (erro) { registrar('salvar rascunho', erro); }
    }

    function agendar(form) {
      if (preenchendo) return;
      cancelarAutossalvar();
      temporizador = setTimeout(() => { temporizador = null; salvar(form); }, 1000);
    }

    function vincular(form) {
      if (!vinculados.has(form)) {
        vinculados.add(form);
        form.addEventListener('input', () => agendar(form));
        form.addEventListener('change', () => agendar(form));
        // Só o submitter add representa o envio manual, nunca a troca de template.
        form.addEventListener('submit', (e) => {
          cancelarAutossalvar();
          salvar(form);
          if (e.submitter?.name !== 'add') return;
          const rascunhoId = sessionStorage.getItem(CHAVE_ATUAL);
          const rascunho = rascunhos()[rascunhoId];
          GM_setValue('vxGlpiEnviando', { visitId: rascunho?.visitId || visitIdAtual, rascunhoId, em: Date.now() });
        }, true);
        // O POST nativo de template não dispara submit; guarda a última edição ao sair.
        window.addEventListener('pagehide', () => {
          if (!temporizador) return;
          cancelarAutossalvar(); salvar(form);
        });
        indicador(form);
      }
      // change do jQuery/select2 não chega ao addEventListener nativo.
      if (pagina.jQuery?.fn?.select2) pagina.jQuery(form).off('change.vxRascunho').on('change.vxRascunho', () => agendar(form));
      const el = form.querySelector('[name="content"]');
      const editor = el && pagina.tinymce?.get(el.id);
      if (editor?.initialized && !editores.has(editor)) {
        editores.add(editor);
        editor.on('input change', () => agendar(form));
      }
    }

    async function preencher() {
      const form = document.querySelector('form#itil-form.new-itil-object');
      if (!form) return;
      vincular(form);
      const pendente = lerEstado('vxGlpiPendente');
      const retomar = lerEstado('vxGlpiRetomar');
      const idadeRetomada = Date.now() - Number(retomar?.em);
      const restaurar = idadeRetomada >= 0 && idadeRetomada < VALIDADE && rascunhos()[retomar?.rascunhoId]?.campos;
      const idade = Date.now() - Number(pendente?.criadoEm);
      const carregarVisita = pendente?.lancamento && !pendente.preenchido && idade >= 0 && idade < VALIDADE;
      if ((!restaurar && !carregarVisita) || preenchendo || prontos.has(form)) return;
      const lancamento = pendente?.lancamento;
      preenchendo = true;
      mostrarCarregamento(restaurar ? 'Restaurando seu rascunho…' : 'Preenchendo os dados da visita…');
      cancelarAutossalvar();
      const rascunhoId = restaurar ? retomar.rascunhoId : pendente.rascunhoId;
      if (rascunhoId) sessionStorage.setItem(CHAVE_ATUAL, rascunhoId);
      visitIdAtual = restaurar ? rascunhos()[rascunhoId].visitId : lancamento.visitId;
      let aguardandoRecarga = false;
      const avisos = [];
      if (lancamento?.tituloAbreviado) avisos.push('Motivo abreviado no título pelo limite de 255 caracteres; consulte o texto completo na ficha Vortex');
      const feitos = [];
      const etapa = async (nome, acao) => {
        try { return await acao(); }
        catch (erro) { registrar(nome, erro); avisos.push(nome + ': não preenchido'); return false; }
      };
      const campo = (nome) => {
        const el = form.querySelector(`[name="${nome}"]`);
        if (!el) throw new Error('Campo ausente: ' + nome);
        return el;
      };
      try {
        await etapa('jQuery / select2', () => esperar(() => pagina.jQuery?.fn?.select2));
        // Cada troca recarrega a página; se o valor não "pegar" (sem permissão na
        // entidade, categoria fora do template), desiste após 2 tentativas em vez
        // de recarregar para sempre.
        const recarregar = async (nome, id, rotulo) => etapa(nome, async () => {
          const el = campo(nome);
          await esperar(() => pagina.jQuery(el).data('select2'));
          if (String(el.value) === String(id)) return false;
          const chave = restaurar ? 'vxGlpiRetomar' : 'vxGlpiPendente';
          const atual = lerEstado(chave);
          const tentativas = atual?.tentativas || {};
          if ((tentativas[nome] || 0) >= 2) { avisos.push(rotulo + ': não foi possível selecionar'); return false; }
          tentativas[nome] = (tentativas[nome] || 0) + 1;
          gravarEstado(chave, { ...atual, tentativas });
          aguardandoRecarga = selecionar(el, id, rotulo);
          return aguardandoRecarga;
        });
        if (restaurar) {
          for (const nome of ['entities_id', 'type', 'itilcategories_id']) {
            const dado = restaurar[nome];
            if (await recarregar(nome, dado.value, dado.text)) return;
          }
          for (const nome of SELECTS_RASCUNHO.filter((n) => !['entities_id', 'type', 'itilcategories_id'].includes(n))) {
            await etapa(nome, async () => {
              const el = campo(nome);
              await esperar(() => pagina.jQuery(el).data('select2'));
              selecionar(el, restaurar[nome].value, restaurar[nome].text);
            });
          }
          campo('name').value = restaurar.name;
          await etapa('Conteúdo', () => definirConteudo(campo('content'), restaurar.content));
          await etapa('Data de abertura', () => definirData(campo('date'), restaurar.date));
          for (const tipo of TIPOS_ATOR) await etapa('Atores ' + tipo, () => aplicarAtores(form, tipo, restaurar.atores[tipo]));
          apagarEstado('vxGlpiRetomar');
          prontos.add(form);
          faixa(['Rascunho restaurado. Confira e clique em Adicionar', ...avisos].join(' · '));
          return;
        }
        // Esses campos têm handlers nativos que POSTam sem "add", só para trocar template.
        if (await recarregar('entities_id', ENTIDADE, NOME_ENTIDADE)) return;
        if (await recarregar('type', TIPO, 'Requisição')) return;
        let categoria = { id: CATEGORIA_PADRAO, text: NOME_CATEGORIA };
        await etapa('Categoria', async () => {
          for (const modulo of lancamento.modulos || []) {
            const resultados = await etapa('Busca da categoria ' + modulo, () => buscar(campo('itilcategories_id'), modulo));
            const encontrada = resultados && resultados.find((r) => categoriaCompativel(r, modulo));
            if (encontrada) { categoria = encontrada; break; }
          }
        });
        if (await recarregar('itilcategories_id', categoria.id, categoria.text)) return;
        feitos.push('Categoria: ' + categoria.text);
        await etapa('Título', () => {
          const el = campo('name');
          if (el.value !== lancamento.titulo) {
            el.value = lancamento.titulo;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        });
        // O editor pode terminar de carregar depois dos demais campos.
        const conteudo = etapa('Conteúdo', () => definirConteudo(campo('content'), lancamento.descricaoHtml));
        await etapa('Localização', async () => {
          const el = campo('locations_id');
          const resultados = await buscar(el, lancamento.unidade);
          const encontrada = escolherLocalizacao(resultados, lancamento.unidade);
          if (!encontrada) {
            selecionar(el, 0, '-----');
            avisos.push('Localização ausente ou ambígua para ' + lancamento.unidade);
            return;
          }
          selecionar(el, encontrada.id, encontrada.text);
          feitos.push(lancamento.unidade + ' → ' + encontrada.text);
        });
        await etapa('Data de abertura', () => {
          if (!lancamento.dataAbertura) throw new Error('Visita sem data/hora de início');
          const el = campo('date');
          definirData(el, lancamento.dataAbertura);
          feitos.push(`Abertura: ${lancamento.data} ${lancamento.horaInicio}`);
        });
        await etapa('Duração total', () => {
          const el = campo('actiontime');
          const opcao = opcaoDuracao([...el.options], lancamento.duracaoSegundos);
          if (!opcao) throw new Error('Visita sem duração');
          selecionar(el, opcao.valor, opcao.texto);
          feitos.push('Duração total: ' + opcao.texto);
          if (Math.abs(opcao.valor - lancamento.duracaoSegundos) > 300) avisos.push('Duração da visita fora da lista do GLPI; usado ' + opcao.texto);
        });
        await etapa('Atores', () => preencherAtores(form));
        await etapa('Status', () => selecionar(campo('status'), STATUS, 'Solucionado'));
        await conteudo;
        gravarEstado('vxGlpiPendente', { ...(lerEstado('vxGlpiPendente') || pendente), preenchido: true });
        prontos.add(form);
        faixa(['Visita carregada.', ...feitos, ...avisos, 'Confira e clique em Adicionar'].join(' · '));
      } catch (erro) {
        registrar('preparar formulário', erro);
        prontos.add(form);
        faixa('Não foi possível preparar o formulário. Confira os campos e clique em Adicionar');
      } finally {
        preenchendo = false;
        // Algumas instalações atualizam o template sem navegar.
        if (aguardandoRecarga) {
          // Mantém o autossalvar suspenso até a próxima tentativa/template.
          preenchendo = true;
          setTimeout(() => { preenchendo = false; preencher(); }, 500);
        } else if (prontos.has(form)) { ocultarCarregamento(); vincular(form); agendar(form); }
      }
    }
    observar(preencher);
  }

  // ── 5. Sincronização opcional dos vínculos com um servidor ───────────────
  // Sem GM vxSyncUrl/vxSyncToken nada disto roda: nenhuma fila, requisição ou timer.
  // GM vxSyncFila = { [visitId]: atualizadoEm } guarda o que falta enviar.
  const ATRASO_SYNC = 2000;
  const MINIMO_INICIO = 30 * 1000;
  const INTERVALO_FOCO = 5 * 60 * 1000;
  const TTL_TRAVA = 2 * 60 * 1000;
  const LOTE_SYNC = 500;
  const TIMEOUT_SYNC = 10000;
  const avisoSync = (etapa, erro) => console.warn('[vortex-sync]', etapa, erro);
  let repintarVinculos = () => atualizarRascunhos();
  let temporizadorSync = null;
  let sincronizacaoServidor = null;
  let refazerSync = false;
  let ouvintesSync = false;

  function configSync() {
    const url = texto(GM_getValue('vxSyncUrl', ''));
    const token = texto(GM_getValue('vxSyncToken', ''));
    return url && token ? { url, token } : null;
  }

  // Leitura e escrita da fila na mesma volta do laço de eventos, sem await no meio:
  // é o que impede perder marcações feitas por outro ponto do script.
  function marcarSync(ids) {
    if (!configSync()) return;
    const lista = [...new Set([].concat(ids).map(texto).filter(Boolean))];
    if (!lista.length) return;
    const fila = GM_getValue('vxSyncFila', {});
    const agora = Date.now();
    // Sempre crescente por visita, para distinguir duas alterações no mesmo milissegundo.
    for (const id of lista) fila[id] = Math.max(agora, (Number(fila[id]) || 0) + 1);
    GM_setValue('vxSyncFila', fila);
    agendarSync();
  }

  function gravarLancados(lancados, ids) {
    const gravado = GM_setValue('vxGlpiLancados', lancados);
    marcarSync(ids);
    return gravado;
  }

  function gravarDescartes(descartes, ids) {
    const gravado = GM_setValue('vxGlpiDescartesProvaveis', descartes);
    marcarSync(ids);
    return gravado;
  }

  function agendarSync(atraso = ATRASO_SYNC) {
    clearTimeout(temporizadorSync);
    temporizadorSync = setTimeout(() => { temporizadorSync = null; sincronizarServidor('mudanca'); }, atraso);
  }

  const lerCopia = (chave) => {
    let local = 0;
    try { local = Number(localStorage.getItem(chave)) || 0; } catch { /* usa GM */ }
    return Math.max(local, Number(GM_getValue(chave, 0)) || 0);
  };
  const gravarCopia = (chave, valor) => {
    try { localStorage.setItem(chave, String(valor)); } catch { /* usa GM */ }
    GM_setValue(chave, valor);
  };

  // Trava entre abas (localStorage na mesma origem, GM entre os dois domínios).
  function pegarTrava(agora) {
    if (agora - lerCopia('vxSyncTrava') < TTL_TRAVA) return false;
    gravarCopia('vxSyncTrava', agora);
    return true;
  }
  function soltarTrava(agora) {
    if (lerCopia('vxSyncTrava') === agora) gravarCopia('vxSyncTrava', 0);
  }

  function pedidoServidor(metodo, caminho, corpo, cfg, comAuth = true) {
    return new Promise((ok, falhar) => {
      if (typeof GM_xmlhttpRequest !== 'function') { falhar(new Error('GM_xmlhttpRequest indisponível')); return; }
      const headers = { Accept: 'application/json' };
      if (corpo != null) headers['Content-Type'] = 'application/json';
      if (comAuth) headers.Authorization = 'Bearer ' + cfg.token;
      const erro = (mensagem, status) => Object.assign(new Error(mensagem), { status });
      try {
        GM_xmlhttpRequest({
          method: metodo, url: cfg.url + caminho, headers, anonymous: true, timeout: TIMEOUT_SYNC,
          data: corpo != null ? JSON.stringify(corpo) : undefined,
          onload: (r) => {
            const status = Number(r.status);
            if (status < 200 || status >= 300) { falhar(erro('HTTP ' + status, status)); return; }
            let json = null;
            try { json = JSON.parse(r.responseText); } catch { /* validado por quem chama */ }
            ok({ status, json });
          },
          onerror: () => falhar(erro('rede indisponível')),
          ontimeout: () => falhar(erro('tempo esgotado')),
          onabort: () => falhar(erro('pedido cancelado')),
        });
      } catch (e) { falhar(e); }
    });
  }

  function lerVinculos(json) {
    if (!json || !Array.isArray(json.vinculos)) throw new Error('Resposta do servidor inválida');
    return json.vinculos.filter((v) => v && texto(v.visitId)).map((v) => ({
      visitId: texto(v.visitId), chamado: chamadoValido(v.chamado), descartes: descartesValidos(v.descartes),
      atualizadoEm: Number(v.atualizadoEm) || 0, alteradoEm: Number(v.alteradoEm) || 0,
    }));
  }

  // Aplica a mesma mesclagem do servidor ao estado local; devolve se algo mudou.
  // Tudo numa volta só (sem await) para não atropelar gravações concorrentes.
  function aplicarVinculos(vinculos) {
    if (!vinculos.length) return false;
    const lancados = GM_getValue('vxGlpiLancados', {});
    const descartes = GM_getValue('vxGlpiDescartesProvaveis', {});
    const fila = GM_getValue('vxSyncFila', {});
    let mudouLancados = false;
    let mudouDescartes = false;
    for (const v of vinculos) {
      const id = v.visitId;
      const antes = { chamado: lancados[id], descartes: descartes[id], atualizadoEm: fila[id] };
      const m = mesclarVinculo(antes, v);
      const chamado = m.chamado === null ? undefined : m.chamado === 'manual' ? 'manual' : Number(m.chamado);
      if (String(antes.chamado ?? '') !== String(chamado ?? '')) {
        if (chamado === undefined) delete lancados[id]; else lancados[id] = chamado;
        mudouLancados = true;
      }
      if (descartesValidos(antes.descartes).join() !== m.descartes.join()) {
        if (m.descartes.length) descartes[id] = m.descartes.map(Number); else delete descartes[id];
        mudouDescartes = true;
      }
    }
    if (mudouLancados) GM_setValue('vxGlpiLancados', lancados);
    if (mudouDescartes) GM_setValue('vxGlpiDescartesProvaveis', descartes);
    return mudouLancados || mudouDescartes;
  }

  function itensDaFila(ids, fila) {
    const lancados = GM_getValue('vxGlpiLancados', {});
    const descartes = GM_getValue('vxGlpiDescartesProvaveis', {});
    return ids.map((id) => ({
      visitId: id, chamado: chamadoValido(lancados[id]), descartes: descartesValidos(descartes[id]), atualizadoEm: fila[id],
    }));
  }

  async function enviarFila(cfg) {
    const fila = GM_getValue('vxSyncFila', {});
    const ids = Object.keys(fila);
    let enviados = 0;
    let mudou = false;
    for (let i = 0; i < ids.length; i += LOTE_SYNC) {
      const itens = itensDaFila(ids.slice(i, i + LOTE_SYNC), fila);
      const resposta = await pedidoServidor('POST', '/vinculos', { aparelho: nomeAparelho(navigator.userAgent), itens }, cfg);
      const finais = lerVinculos(resposta.json);
      // Primeiro mescla (usa o atualizadoEm ainda na fila), depois confirma.
      if (aplicarVinculos(finais)) mudou = true;
      const confirmados = new Set(finais.map((v) => v.visitId));
      const atual = GM_getValue('vxSyncFila', {});
      for (const item of itens) {
        // Alteração feita durante o envio tem atualizadoEm novo e continua na fila.
        if (confirmados.has(item.visitId) && atual[item.visitId] === item.atualizadoEm) { delete atual[item.visitId]; enviados++; }
      }
      GM_setValue('vxSyncFila', atual);
    }
    return { enviados, mudou };
  }

  async function puxarServidor(cfg) {
    let cursor = Number(GM_getValue('vxSyncCursor', 0)) || 0;
    let recebidos = 0;
    let mudou = false;
    for (let pagina = 0; pagina < 100; pagina++) {
      const resposta = await pedidoServidor('GET', '/vinculos?desde=' + cursor, null, cfg);
      const vinculos = lerVinculos(resposta.json);
      recebidos += vinculos.length;
      if (aplicarVinculos(vinculos)) mudou = true;
      const maior = vinculos.reduce((m, v) => Math.max(m, v.alteradoEm), cursor);
      const avancou = maior > cursor;
      if (avancou) { cursor = maior; GM_setValue('vxSyncCursor', cursor); }
      if (!resposta.json.maisPaginas) return { recebidos, mudou };
      if (!avancou) throw new Error('Paginação do servidor sem avanço');
    }
    throw new Error('Paginação do servidor: mais de 100 páginas');
  }

  // motivo: inicio (≥30 s da última tentativa), foco (≥5 min), mudanca e manual (sem mínimo).
  function sincronizarServidor(motivo = 'foco') {
    const cfg = configSync();
    if (!cfg) return Promise.resolve({ ok: false, motivo: 'desligado' });
    if (GM_getValue('vxSyncErro', '') === 'token') return Promise.resolve({ ok: false, motivo: 'token' });
    if (sincronizacaoServidor) {
      if (motivo === 'mudanca') refazerSync = true;
      return sincronizacaoServidor;
    }
    const agora = Date.now();
    const minimo = motivo === 'foco' ? INTERVALO_FOCO : motivo === 'inicio' ? MINIMO_INICIO : 0;
    if (minimo && agora - lerCopia('vxSyncTentativaEm') < minimo) return Promise.resolve({ ok: false, motivo: 'recente' });
    if (!pegarTrava(agora)) {
      if (motivo === 'mudanca') agendarSync(10000);
      return Promise.resolve({ ok: false, motivo: 'ocupado' });
    }
    gravarCopia('vxSyncTentativaEm', agora);
    sincronizacaoServidor = (async () => {
      try {
        const enviado = await enviarFila(cfg);
        const puxado = await puxarServidor(cfg);
        GM_setValue('vxSyncOkEm', Date.now());
        GM_deleteValue('vxSyncFalhaEm');
        return { ok: true, enviados: enviado.enviados, recebidos: puxado.recebidos, mudou: enviado.mudou || puxado.mudou };
      } catch (erro) {
        if (erro?.status === 401) {
          GM_setValue('vxSyncErro', 'token');
          avisoSync('token recusado pelo servidor', erro);
          return { ok: false, motivo: 'token' };
        }
        avisoSync('falha ao sincronizar (a fila continua)', erro);
        GM_setValue('vxSyncFalhaEm', Date.now());
        return { ok: false, motivo: 'rede' };
      }
    })().then((resultado) => {
      soltarTrava(agora);
      sincronizacaoServidor = null;
      try { repintarVinculos(); } catch (erro) { avisoSync('repintar', erro); }
      if (refazerSync) { refazerSync = false; agendarSync(); }
      return resultado;
    });
    return sincronizacaoServidor;
  }

  function linhaServidor() {
    if (!texto(GM_getValue('vxSyncUrl', ''))) return '';
    if (GM_getValue('vxSyncErro', '') === 'token') return 'Servidor: token recusado';
    const pendentes = Object.keys(GM_getValue('vxSyncFila', {})).length;
    const ok = Number(GM_getValue('vxSyncOkEm', 0)) || 0;
    const falha = Number(GM_getValue('vxSyncFalhaEm', 0)) || 0;
    if (falha && falha >= ok) return `Servidor: sem conexão (${pendentes} pendente${pendentes === 1 ? '' : 's'})`;
    return ok ? `Servidor: sincronizado às ${horaLocal(ok)}` : 'Servidor: aguardando a primeira sincronização';
  }

  // Testa /saude e /vinculos como o menu sempre fez; não grava nada.
  async function testarServidor(cfg) {
    try {
      const saude = await pedidoServidor('GET', '/saude', null, cfg, false);
      if (saude.json?.ok !== true) return { ok: false, motivo: 'outro' };
      await pedidoServidor('GET', '/vinculos?desde=' + Date.now(), null, cfg);
      return { ok: true };
    } catch (erro) {
      return erro?.status === 401 ? { ok: false, motivo: 'token' } : { ok: false, motivo: 'rede', mensagem: erro?.message || 'erro desconhecido' };
    }
  }

  // Grava a configuração (menu e link usam o mesmo caminho); servidor novo recomeça do zero.
  function gravarConfigSync(cfg, urlAtual) {
    const trocou = cfg.url !== urlAtual;
    GM_setValue('vxSyncUrl', cfg.url);
    GM_setValue('vxSyncToken', cfg.token);
    GM_deleteValue('vxSyncErro');
    GM_deleteValue('vxSyncFalhaEm');
    if (trocou) {
      GM_deleteValue('vxSyncCursor');
      const ids = new Set([...Object.keys(GM_getValue('vxGlpiLancados', {})), ...Object.keys(GM_getValue('vxGlpiDescartesProvaveis', {}))]);
      marcarSync([...ids]);
      clearTimeout(temporizadorSync);
    }
  }

  async function configurarSincronizacao() {
    const urlAtual = texto(GM_getValue('vxSyncUrl', ''));
    const entrada = window.prompt('Endereço do servidor de sincronização (https://…).\nDeixe vazio para desligar.', urlAtual);
    if (entrada === null) return;
    if (!texto(entrada)) {
      for (const chave of ['vxSyncUrl', 'vxSyncToken', 'vxSyncErro', 'vxSyncFila', 'vxSyncCursor', 'vxSyncOkEm', 'vxSyncFalhaEm']) GM_deleteValue(chave);
      window.alert('Sincronização desligada.');
      return;
    }
    const url = normalizarUrlServidor(entrada);
    if (!url) { window.alert('Endereço inválido. Use um endereço https://, sem parâmetros.'); return; }
    const token = window.prompt('Token de acesso do servidor:', texto(GM_getValue('vxSyncToken', '')));
    if (token === null) return;
    if (!texto(token)) { window.alert('Informe o token.'); return; }
    const cfg = { url, token: texto(token) };
    const teste = await testarServidor(cfg);
    if (!teste.ok) {
      window.alert(teste.motivo === 'outro' ? 'O endereço respondeu, mas não é o servidor de sincronização.'
        : teste.motivo === 'token' ? 'Token recusado pelo servidor.'
          : 'Não consegui falar com o servidor: ' + teste.mensagem + '.');
      return;
    }
    gravarConfigSync(cfg, urlAtual);
    window.alert('Sincronização configurada.');
    registrarMenuOutroAparelho();
    iniciarSincronizacao();
    sincronizarServidor('manual');
  }

  async function sincronizarAgora() {
    if (!configSync()) { window.alert('A sincronização não está configurada. Use "Configurar sincronização".'); return; }
    const r = await sincronizarServidor('manual');
    window.alert(r.ok ? `Sincronizado: ${r.enviados} enviada(s), ${r.recebidos} recebida(s).`
      : r.motivo === 'token' ? 'Token recusado. Use "Configurar sincronização" para informar o token certo.'
        : r.motivo === 'ocupado' ? 'Outra aba já está sincronizando. Tente de novo em instantes.'
          : 'Sem conexão com o servidor. As alterações continuam na fila.');
  }

  function iniciarSincronizacao() {
    if (ouvintesSync || !configSync()) return;
    ouvintesSync = true;
    sincronizarServidor('inicio');
    window.addEventListener('focus', () => sincronizarServidor('foco'));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sincronizarServidor('foco'); });
    // O mínimo de 5 min é aplicado dentro do ciclo; aqui só acorda a cada minuto.
    setInterval(() => { if (document.visibilityState !== 'hidden') sincronizarServidor('foco'); }, 60 * 1000);
  }

  // Diálogo próprio (estilos inline: o CSS do GLPI quebra a classe `small` dentro do #page).
  // botoes: [{ texto, valor, primario }]; resolve com o valor do botão ou null (Esc/fundo).
  function dialogoSync(titulo, conteudo, botoes) {
    return new Promise((resolver) => {
      const foco = document.activeElement;
      const camada = document.createElement('div');
      camada.setAttribute('data-vx', 'dialogo-sync');
      camada.setAttribute('role', 'dialog');
      camada.setAttribute('aria-modal', 'true');
      camada.setAttribute('aria-label', titulo);
      camada.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:16px;background:rgba(0,0,0,.5);box-sizing:border-box;font:14px/1.5 system-ui,sans-serif;color-scheme:light';
      const caixa = document.createElement('div');
      caixa.style.cssText = 'width:100%;max-width:380px;max-height:100%;overflow:auto;padding:20px;box-sizing:border-box;border-radius:8px;background:#fff;color:#172033;box-shadow:0 12px 32px rgba(0,0,0,.3);text-align:center';
      const h = document.createElement('p');
      h.textContent = titulo;
      h.style.cssText = 'margin:0 0 12px;font-size:18px;font-weight:600;line-height:1.35';
      caixa.append(h, ...conteudo);
      const linha = document.createElement('div');
      linha.style.cssText = 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:14px';
      const fechar = (valor) => { document.removeEventListener('keydown', tecla, true); camada.remove(); if (foco?.isConnected) foco.focus(); resolver(valor); };
      const tecla = (e) => { if (e.key === 'Escape') { e.stopPropagation(); fechar(null); } };
      let primeiro;
      for (const b of botoes) {
        const el = document.createElement('button');
        el.type = 'button';
        el.textContent = b.texto;
        el.style.cssText = 'padding:8px 14px;border-radius:6px;font:14px system-ui,sans-serif;cursor:pointer;border:1px solid #64748b;' + (b.primario ? 'background:#206bc4;border-color:#206bc4;color:#fff' : 'background:#fff;color:#172033');
        el.onclick = () => (b.aoClicar ? b.aoClicar(el) : fechar(b.valor));
        linha.append(el);
        primeiro = primeiro || el;
      }
      caixa.append(linha);
      camada.append(caixa);
      camada.addEventListener('mousedown', (e) => { if (e.target === camada) fechar(null); });
      document.addEventListener('keydown', tecla, true);
      document.body.appendChild(camada);
      primeiro?.focus();
    });
  }

  function paragrafoSync(texto_, estilo = '') {
    const p = document.createElement('p');
    p.textContent = texto_;
    p.style.cssText = 'margin:8px 0;font-size:14px;line-height:1.5;' + estilo;
    return p;
  }

  // QR local (SVG em um só <path>): nada sai do aparelho. Correção de erro M.
  function desenharQr(texto_) {
    const qr = qrcode(0, 'M');
    qr.addData(texto_, 'Byte');
    qr.make();
    const n = qr.getModuleCount();
    const margem = 4;
    let d = '';
    for (let l = 0; l < n; l++) for (let c = 0; c < n; c++) if (qr.isDark(l, c)) d += `M${c + margem} ${l + margem}h1v1h-1z`;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${n + margem * 2} ${n + margem * 2}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code de configuração da sincronização');
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.style.cssText = 'display:block;width:100%;max-width:320px;height:auto;margin:0 auto;background:#fff';
    const fundo = document.createElementNS(NS, 'rect');
    fundo.setAttribute('width', '100%'); fundo.setAttribute('height', '100%'); fundo.setAttribute('fill', '#fff');
    const caminho = document.createElementNS(NS, 'path');
    caminho.setAttribute('d', d); caminho.setAttribute('fill', '#000');
    svg.append(fundo, caminho);
    return svg;
  }

  async function configurarOutroAparelho() {
    const cfg = configSync();
    if (!cfg) { window.alert('A sincronização não está configurada. Use "Configurar sincronização".'); return; }
    const link = montarLinkSync(cfg);
    let svg;
    try { svg = desenharQr(link); } catch (erro) { avisoSync('qr', erro?.message); window.alert('Não consegui gerar o QR code.'); return; }
    const campo = document.createElement('textarea');
    campo.readOnly = true; campo.rows = 3; campo.value = link;
    campo.setAttribute('aria-label', 'Link de configuração');
    campo.style.cssText = 'display:block;width:100%;box-sizing:border-box;margin:10px 0 0;padding:6px;font:11px/1.3 monospace;border:1px solid #cbd5e1;border-radius:4px;background:#f8fafc;color:#172033;resize:none';
    campo.onfocus = () => campo.select();
    const copiar = async (botao) => {
      try { await navigator.clipboard.writeText(link); } catch {
        campo.select();
        try { document.execCommand('copy'); } catch { /* o link continua selecionado */ }
      }
      botao.textContent = 'Link copiado';
    };
    await dialogoSync('Configurar outro aparelho', [
      paragrafoSync('Leia o QR code com a câmera do outro aparelho ou envie o link a ele.', 'color:#475569'),
      svg, campo,
      paragrafoSync('Este código dá acesso à sincronização. Não compartilhe em grupos.', 'font-weight:600;color:#b42318'),
    ], [{ texto: 'Copiar link', aoClicar: copiar, primario: true }, { texto: 'Fechar', valor: null }]);
  }

  // Recebe o link já lido na partida: valida, pergunta se for diferente, testa e só então grava.
  async function receberLinkSync(bruto) {
    const cfg = lerPayloadSync(bruto);
    if (!cfg) { faixa('Link de sincronização inválido.'); return; }
    const atual = configSync();
    if (atual && atual.url === cfg.url && atual.token === cfg.token) { faixa('Sincronização já estava configurada.'); return; }
    if (atual) {
      const ok = await dialogoSync('Substituir a sincronização?', [
        paragrafoSync('Este aparelho já sincroniza com:'), paragrafoSync(atual.url, 'font-weight:600;word-break:break-all'),
        paragrafoSync('O link novo aponta para:'), paragrafoSync(cfg.url, 'font-weight:600;word-break:break-all'),
      ], [{ texto: 'Substituir', valor: true, primario: true }, { texto: 'Manter a atual', valor: false }]);
      if (!ok) { faixa('Configuração atual mantida.'); return; }
    }
    const teste = await testarServidor(cfg);
    if (!teste.ok) {
      faixa(teste.motivo === 'token' ? 'Sincronização não configurada: token recusado pelo servidor.' : 'Sincronização não configurada: o servidor não respondeu.');
      return;
    }
    gravarConfigSync(cfg, atual ? atual.url : '');
    registrarMenuOutroAparelho();
    faixa('Sincronização configurada.');
    iniciarSincronizacao();
    sincronizarServidor('manual');
  }

  let menuOutroAparelho = false;
  function registrarMenuOutroAparelho() {
    if (menuOutroAparelho || !configSync() || typeof GM_registerMenuCommand !== 'function') return;
    try { GM_registerMenuCommand('Configurar outro aparelho', configurarOutroAparelho); menuOutroAparelho = true; } catch (erro) { avisoSync('menu', erro); }
  }

  function registrarMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    try {
      GM_registerMenuCommand('Configurar sincronização', configurarSincronizacao);
      GM_registerMenuCommand('Sincronizar agora', sincronizarAgora);
    } catch (erro) { avisoSync('menu', erro); }
    registrarMenuOutroAparelho();
  }

  guardarRascunhos(rascunhos());
  registrarMenu();
  if (location.hostname === 'vortexom30.replit.app') iniciarVortex();
  if (location.hostname === 'suporte.om30.cloud') iniciarGlpi();
  iniciarSincronizacao();
  if (linkSyncRecebido !== null) receberLinkSync(linkSyncRecebido).catch((erro) => avisoSync('link', erro?.message));
})();
