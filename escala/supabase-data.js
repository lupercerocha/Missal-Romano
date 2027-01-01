/* =====================================================================
   supabase-data.js — camada de dados da Escala da Liturgia
   Faz a ponte entre o objeto `db` do app e as tabelas do Supabase.
   O MOTOR DE ALOCAÇÃO NÃO USA ESTE ARQUIVO — ele continua operando sobre
   o mesmo `db` de sempre. Aqui só carregamos e salvamos esse `db`.
   Requer: config.js já carregado (expõe window.sb).
   ===================================================================== */

/* Estado de segurança contra perda de dados:
   sbSalvar só grava DEPOIS de um carregamento bem-sucedido. Isso evita
   que uma falha de leitura vire um "salvar por cima com dados vazios". */
let _dadosCarregados = false;
let _vistos = {}, _escVistas = {}, _datasVistas = {}, _escolhasVistas = {};
const _canon = at => JSON.stringify(Object.keys(at || {}).sort().filter(k => (at[k] || []).length).map(k => [k, at[k]]));
async function _lerEscolhas(chave) {
  let q = sb.from('escolhas').select('chave,occ,membro_id').order('created_at'); if (chave) q = q.eq('chave', chave);
  const { data, error } = await q; if (error) throw error;
  const m = {}; for (const r of data || []) { const c = (m[r.chave] = m[r.chave] || {}); (c[r.occ] = c[r.occ] || []).push(r.membro_id); }
  return m;
}
/* Antes de gravar a escala: um irmão pode ter escolhido ou trocado pelo celular depois que esta tela abriu. */
async function _mudouNoCelular(chave) {
  const { data, error } = await sb.from('escalas_salvas').select('atribuicoes').eq('chave', chave).maybeSingle(); if (error) throw error;
  if (data) return _canon(data.atribuicoes) !== _canon(JSON.parse(_escVistas[chave] || '{}'));
  return _canon((await _lerEscolhas(chave))[chave]) !== _canon(_escolhasVistas[chave]);
}
/* Quem o rodízio (ou o coordenador) colocou sem a pessoa ter escolhido fica "a confirmar". */
async function _aConfirmar(chave, atrib) {
  const { data, error } = await sb.from('escalas_salvas').select('atribuicoes,a_confirmar').eq('chave', chave).maybeSingle(); if (error) throw error;
  const esc = (await _lerEscolhas(chave))[chave] || {}, antes = (data && data.atribuicoes) || {}, pend = (data && data.a_confirmar) || {};
  const h = new Date(Date.now() - 3 * 36e5).toISOString().slice(0, 10), res = {};
  for (const k of Object.keys(atrib || {})) {
    if (k.split('|')[1] < h) continue;
    const ids = (atrib[k] || []).filter(id => (pend[k] || []).includes(id) || (!(antes[k] || []).includes(id) && !(esc[k] || []).includes(id)));
    if (ids.length) res[k] = ids;
  }
  return res;
}
const _chamarRobo = () => fetch(SUPABASE_URL + '/functions/v1/robo-escala', { method: 'POST' }).catch(() => {});
const _AVISO_MUDOU = 'Um irmão mudou a escala pelo celular. Feche e abra o Montar antes de salvar.';

/* -------- utilidades de mapeamento -------- */
const _hhmm = t => (t ? String(t).slice(0, 5) : null);   // '19:30:00' -> '19:30'

/* ===================== AUTENTICAÇÃO (coordenador) ===================== */
const sbAuth = {
  async sessao() {
    const { data } = await sb.auth.getSession();
    return data ? data.session : null;
  },
  // Login com e-mail + senha (sem envio de e-mail, sem rate limit).
  async entrar(email, senha) {
    return sb.auth.signInWithPassword({ email, password: senha });
  },
  // Esqueci a senha: envia e-mail com link para redefinir.
  async esqueciSenha(email) {
    return sb.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.href.split('#')[0]
    });
  },
  // Define/atualiza a senha do usuário logado (usado no convite, no reset e na troca manual).
  async definirSenha(nova) {
    return sb.auth.updateUser({ password: nova });
  },
  async sair() { return sb.auth.signOut(); },
  aoMudar(cb) { sb.auth.onAuthStateChange((evt, session) => cb(evt, session)); },
  // Detecta se a pessoa chegou por um link de convite ou de redefinição de senha.
  tipoNaUrl() {
    const h = window.location.hash || '';
    if (h.includes('type=recovery')) return 'recovery';
    if (h.includes('type=invite'))   return 'invite';
    return null;
  }
};
window.sbAuth = sbAuth;

/* ===================== CARREGAR (Supabase -> db) ===================== */
async function sbCarregar() {
  const adm = await sb.from('coordenadores').select('user_id');
  if (!adm.error && !adm.data.length) { window.location.replace('../index.html#eminha'); return new Promise(() => {}); }   // só administrador monta
  const q = [
    sb.from('membros').select('*'),
    sb.from('fases').select('*'),
    sb.from('fase_datas').select('*'),
    sb.from('locais').select('*'),
    sb.from('tipos').select('*'),
    sb.from('eventos').select('*'),
    sb.from('restricoes').select('*'),
    sb.from('escalas_salvas').select('*'),
    sb.from('excecoes').select('*')
  ];
  const [membros, fases, faseDatas, locais, tipos, eventos, restricoes, escalas, excecoes] =
    await Promise.all(q);

  // Se qualquer leitura falhar, aborta sem marcar como carregado.
  for (const r of [membros, fases, faseDatas, locais, tipos, eventos, restricoes, escalas, excecoes]) {
    if (r.error) throw r.error;
  }

  const db = {
    membros: (membros.data || []).map(m => ({
      id: m.id, nome: m.nome, ativo: m.ativo, faseId: m.fase_id || null, nunca: m.nunca || []
    })),
    locais: (locais.data || []).map(l => ({ id: l.id, nome: l.nome })),
    tipos: (tipos.data || []).map(t => t.nome),
    eventos: (eventos.data || []).filter(e => e.na_escala !== false).map(e => ({   // arquivados não aparecem (e não são apagados: ver _vistos)
      id: e.id, tipo: e.tipo, localId: e.local_id,
      dataInicio: e.data_inicio, horario: _hhmm(e.horario), horarioChegada: _hhmm(e.horario_chegada),
      duracao: e.duracao, vagas: e.vagas, obs: e.obs,
      freq: e.freq, intervalo: e.intervalo, diasSemana: e.dias_semana || [],
      modoMensal: e.modo_mensal, fim: e.fim || { tipo: 'nunca' }, elegiveis: e.elegiveis || [], naEscala: e.na_escala !== false
    })),
    restricoes: (restricoes.data || []).map(r => ({
      id: r.id, membroId: r.membro_id, data: r.data, eventoId: r.evento_id || null
    })),
    fases: (fases.data || []).map(f => ({
      id: f.id, nome: f.nome,
      datas: (faseDatas.data || []).filter(d => d.fase_id === f.id).map(d => d.data)
    })),
    excecoes: (excecoes.data || []).map(x => ({
      id: x.id, eventoId: x.evento_id, data: x.data, acao: x.acao
    })),
    ajustes: Object.fromEntries((membros.data || []).map(m => [m.id, m.servicos_anteriores || 0])),
    escalasSalvas: Object.fromEntries((escalas.data || []).map(e => [e.chave, { atribuicoes: e.atribuicoes || {}, status: e.status, automatica: e.automatica }])),
    tema: localStorage.getItem('liturgia_tema') || null
  };

  // "nunca posso" marcado no app vale para todos os meses: vale a resposta mais recente de cada um
  const resp = await sb.from('disponibilidades').select('membro_id,nunca').order('created_at', { ascending: false });
  if (resp.error) throw resp.error;
  const vistos = new Set();
  for (const r of resp.data || []) { if (vistos.has(r.membro_id)) continue; vistos.add(r.membro_id);
    const m = db.membros.find(x => x.id === r.membro_id); if (m) m.nunca = [...new Set([...(m.nunca || []), ...(r.nunca || [])])]; }
  db.escolhas = await _lerEscolhas();
  _escolhasVistas = JSON.parse(JSON.stringify(db.escolhas));
  _datasVistas = Object.fromEntries(db.fases.map(f => [f.id, f.datas.slice()]));

  _dadosCarregados = true;
  // guarda o que ESTE aparelho viu: só apaga o que foi removido aqui, nunca o que outro criou depois
  _vistos = { membros: db.membros.map(x=>x.id), fases: db.fases.map(x=>x.id), locais: db.locais.map(x=>x.id), eventos: db.eventos.map(x=>x.id), restricoes: db.restricoes.map(x=>x.id), excecoes: db.excecoes.map(x=>x.id) };
  _escVistas = Object.fromEntries(Object.entries(db.escalasSalvas).map(([k,v])=>[k,JSON.stringify(v.atribuicoes)]));
  return db;
}
window.sbCarregar = sbCarregar;

/* ===================== SALVAR (db -> Supabase) =====================
   Estratégia: UPSERT de tudo + remoção de "órfãos" (linhas que existem no
   banco mas não existem mais em memória). A remoção só roda quando a lista
   em memória NÃO está vazia — trava de segurança contra apagar tudo por
   engano se algo vier errado. */
async function sbSalvar(db) {
  if (!_dadosCarregados) return;   // nunca grava antes de um carregamento bom

  // tema é preferência do aparelho — fica no navegador, não no banco.
  if (db.tema) localStorage.setItem('liturgia_tema', db.tema);

  const erros = [];
  const _push = r => { if (r && r.error) erros.push(r.error.message || r.error); };

  // apaga do banco as linhas cujo id não está mais em `ids` (com trava).
  async function podarOrfaos(tabela, ids, coluna = 'id') {
    const fora = (_vistos[tabela] || []).filter(x => !ids.includes(x));
    if (!fora.length || !ids.length) return;   // trava: não apaga tudo
    _push(await sb.from(tabela).delete().in(coluna, fora));
    _vistos[tabela] = ids.slice();
  }

  // ---- MEMBROS (inclui servicos_anteriores vindo de db.ajustes) ----
  const membros = db.membros.map(m => ({
    id: m.id, nome: m.nome, ativo: m.ativo,
    fase_id: m.faseId || null, servicos_anteriores: (db.ajustes && db.ajustes[m.id]) || 0
  }));
  if (membros.length) _push(await sb.from('membros').upsert(membros));
  await podarOrfaos('membros', db.membros.map(m => m.id));

  // ---- FASES + datas de formação ----
  const fases = db.fases.map(f => ({ id: f.id, nome: f.nome }));
  if (fases.length) _push(await sb.from('fases').upsert(fases));
  await podarOrfaos('fases', db.fases.map(f => f.id));
  // fase_datas: só cancela a data retirada e só cria a data nova (o histórico fica limpo)
  for (const f of db.fases) {
    const antes = _datasVistas[f.id] || [], agora = f.datas || [];
    const fora = antes.filter(d => !agora.includes(d)), novas = agora.filter(d => !antes.includes(d));
    if (fora.length) _push(await sb.from('fase_datas').delete().eq('fase_id', f.id).in('data', fora));
    if (novas.length) _push(await sb.from('fase_datas').insert(novas.map(d => ({ fase_id: f.id, data: d }))));
    _datasVistas[f.id] = agora.slice();
  }

  // ---- LOCAIS ----
  const locais = db.locais.map(l => ({ id: l.id, nome: l.nome }));
  if (locais.length) _push(await sb.from('locais').upsert(locais));
  await podarOrfaos('locais', db.locais.map(l => l.id));

  // ---- TIPOS (db.tipos é lista de nomes) ----
  const tipos = db.tipos.map(nome => ({ nome }));
  if (tipos.length) _push(await sb.from('tipos').upsert(tipos, { onConflict: 'nome' }));
  if (db.tipos.length) {
    const lista = '(' + db.tipos.map(n => `"${n}"`).join(',') + ')';
    _push(await sb.from('tipos').delete().not('nome', 'in', lista));
  }

  // ---- EVENTOS ----
  const eventos = db.eventos.map(e => ({
    id: e.id, tipo: e.tipo, local_id: e.localId || null,
    data_inicio: e.dataInicio, horario: e.horario || null, horario_chegada: e.horarioChegada || null,
    duracao: e.duracao || 60, vagas: e.vagas, obs: e.obs || null,
    freq: e.freq, intervalo: e.intervalo || 1, dias_semana: e.diasSemana || [],
    modo_mensal: e.modoMensal || 'dia', fim: e.fim || { tipo: 'nunca' }, elegiveis: e.elegiveis || []
  }));
  if (eventos.length) _push(await sb.from('eventos').upsert(eventos));
  await podarOrfaos('eventos', db.eventos.map(e => e.id));

  // ---- RESTRIÇÕES ----
  const restricoes = db.restricoes.map(r => ({
    id: r.id, membro_id: r.membroId, data: r.data, origem: r.origem || 'manual', evento_id: r.eventoId || null
  }));
  if (restricoes.length) _push(await sb.from('restricoes').upsert(restricoes));
  await podarOrfaos('restricoes', db.restricoes.map(r => r.id));

  // ---- EXCEÇÕES (ocorrências canceladas) ----
  const excecoes = (db.excecoes || []).map(x => ({
    id: x.id, evento_id: x.eventoId, data: x.data, acao: x.acao || 'cancelar'
  }));
  if (excecoes.length) _push(await sb.from('excecoes').upsert(excecoes));
  await podarOrfaos('excecoes', (db.excecoes || []).map(x => x.id));

  // ---- ESCALAS SALVAS (mapa chave -> {atribuicoes}) ----
  const mudou = Object.keys(db.escalasSalvas || {}).filter(k => JSON.stringify(db.escalasSalvas[k].atribuicoes || {}) !== _escVistas[k]);
  for (const k of mudou) if (await _mudouNoCelular(k)) { erros.push(_AVISO_MUDOU); mudou.splice(0); break; }
  if (mudou.length) { const linhas = [];
    for (const chave of mudou) { const atribuicoes = db.escalasSalvas[chave].atribuicoes || {}; linhas.push({ chave, atribuicoes, a_confirmar: await _aConfirmar(chave, atribuicoes) }); }
    const rs = await sb.from('escalas_salvas').upsert(linhas, { onConflict: 'chave' }); _push(rs);
    if (!rs.error) _chamarRobo();
    if (!rs.error) mudou.forEach(k => { _escVistas[k] = JSON.stringify(db.escalasSalvas[k].atribuicoes || {}); }); }

  if (erros.length) throw new Error(erros.join(' | '));
}
window.sbSalvar = sbSalvar;

/* ============ DISPONIBILIDADES (coordenador lê; NÃO entra no sync) ============
   Retorna a resposta MAIS RECENTE de cada membro para o mês (referencia).
   Estrutura: { membroId: {indisponiveis:Set, preferidos:Set, observacoes, quando} } */
async function sbDisponibilidades(referencia) {
  const { data, error } = await sb.from('disponibilidades')
    .select('membro_id,indisponiveis,preferidos,nunca,observacoes,created_at')
    .eq('referencia', referencia)
    .order('created_at', { ascending: false });
  if (error) throw error;
  const map = {};
  for (const r of (data || [])) {
    if (map[r.membro_id]) continue;         // já pegamos a mais recente (ordem desc)
    map[r.membro_id] = {
      indisponiveis: new Set(r.indisponiveis || []),
      preferidos:    new Set(r.preferidos || []),
      nunca:         new Set(r.nunca || []),
      observacoes:   r.observacoes || '',
      quando:        r.created_at
    };
  }
  return map;
}
window.sbDisponibilidades = sbDisponibilidades;

/* ============ APROVAR E PUBLICAR ============ */
async function sbAprovar(chave, atribuicoes) {
  if (await _mudouNoCelular(chave)) throw new Error(_AVISO_MUDOU);
  const { error } = await sb.from('escalas_salvas').upsert({ chave, atribuicoes, a_confirmar: await _aConfirmar(chave, atribuicoes), status: 'aprovada', aprovada_em: new Date().toISOString() }, { onConflict: 'chave' });
  if (error) throw error;
  _escVistas[chave] = JSON.stringify(atribuicoes);
  _chamarRobo();   // manda o aviso no celular
}
window.sbAprovar = sbAprovar;
