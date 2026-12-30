const {getDb, getSupabase} = require('./_lib/geogrid');

// Cópia diária, só de leitura, de aquisições, auditorias e visitas (Firestore)
// pra tabela jarvis_dados (Supabase), que o assistente Jarvis consulta. Não
// grava nada no Firestore. A tabela é privada: RLS ligada sem nenhuma policy
// (ver supabase.sql), então a chave pública do navegador não lê nada dela.
// Fotos e arquivos (base64) não são copiados, só a quantidade.
//
// Autenticação igual à do geogrid-cron-sync: a Vercel manda o CRON_SECRET.
// São vários crons no vercel.json, um por hora do expediente, porque no plano
// gratuito cada cron só pode rodar 1x por dia.
// A resposta e o log têm só contagens, nunca o conteúdo.
const AUDITORIA_URL = 'https://ultraexpansao.vercel.app/auditoria-lb/index.html';

function limpar(v) {
  if (typeof v === 'string') return v.startsWith('data:') || v.length > 5000 ? undefined : v.replace(/\u0000/g, '');
  if (Array.isArray(v)) return v.map(limpar).filter(x => x !== undefined);
  if (v && typeof v === 'object') {
    if (typeof v.toDate === 'function') return v.toDate().toISOString();
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === 'fotos' || k === 'panfletos') { o['qtd_' + k] = Array.isArray(x) ? x.length : 0; continue; }
      const y = limpar(x);
      if (y !== undefined) o[k] = y;
    }
    return o;
  }
  return v;
}

async function lerAquisicoes(db) {
  const snap = await db.collection('aquisicoes_backups').doc('equipe').get();
  if (!snap.exists) return [];
  const {empresas = [], updated = null} = snap.data();
  return empresas.map((e, i) => ({id: String(e.id || i), dados: {...limpar(e), salvo_no_portal: updated}}));
}

// A lista de OS fica embutida no HTML (const DATA = {...}); no Firestore só
// está o resultado da vistoria de cada protocolo.
async function lerAuditorias(db) {
  const r = await fetch(AUDITORIA_URL);
  if (!r.ok) throw new Error('auditoria-lb respondeu ' + r.status);
  const m = /const DATA = (\{.*\});?\s*$/m.exec(await r.text());
  if (!m) throw new Error('lista de OS não encontrada no auditoria-lb');
  const ordens = new Map(JSON.parse(m[1]).records.map(o => [String(o.protocolo), limpar(o)]));
  const snap = await db.collection('auditoria_lb').get();
  const linhas = new Map([...ordens].map(([id, os]) => [id, {os, vistoria: null}]));
  snap.forEach(d => linhas.set(d.id, {os: ordens.get(d.id) || null, vistoria: limpar(d.data())}));
  return [...linhas].map(([id, dados]) => ({id, dados}));
}

// isp_backups é um documento por conta de login, e as regras do Firestore só
// deixam cada conta ler o próprio. Com mais de uma conta, não copia nenhuma:
// quem decide qual usar é o dono do portal.
async function lerVisitas(db) {
  const snap = await db.collection('isp_backups').get();
  if (snap.size > 1) return {pulado: `${snap.size} contas em isp_backups, falta escolher qual copiar`};
  if (snap.empty) return [];
  const {isp_db: cidades = {}, isp_pr: prospectos = [], isp_tr: viagens = [], updated = null} = snap.docs[0].data();
  const linhas = Object.entries(cidades).map(([cidade, d]) => ({id: 'cidade/' + cidade, dados: {cidade, provedores: limpar((d && d.provedores) || []), salvo_no_portal: updated}}));
  linhas.push({id: 'prospectos', dados: {prospectos: limpar(prospectos), salvo_no_portal: updated}});
  linhas.push({id: 'viagens', dados: {viagens: limpar(viagens).map(({rotaGeoJSON, ...v}) => v), salvo_no_portal: updated}});
  return linhas;
}

// Movimento de campo na aba KMZ (caixa nova, editada ou excluída), a partir do
// edits_log de cada projeto: 1 linha por projeto e dia. A
// primeira rodada do dia (?dias=3) relê 3 dias; as outras, só o dia atual,
// pra gastar pouco da cota gratuita de leitura.
const diaBR = t => new Date(t - 3 * 3600000).toISOString().slice(0, 10);
const horaBR = t => new Date(t - 3 * 3600000).toISOString().slice(11, 16);
async function lerCampo(db, dias) {
  const inicio = Date.parse(diaBR(Date.now() - (dias - 1) * 86400000) + 'T03:00:00Z');
  const projetos = await db.collection('producao_equipe_provedores').get();
  const linhas = [];
  for (const p of projetos.docs) {
    const log = await p.ref.collection('edits_log').where('t', '>=', inicio).orderBy('t').get();
    const porDia = new Map();
    log.forEach(d => {
      const {k, v, f, t, por} = d.data();
      let novo = {}, final = {};
      try { novo = JSON.parse(v) || {}; } catch (e) { /* registro sem JSON: conta como edição */ }
      try { final = JSON.parse(f) || {}; } catch (e) { /* idem */ }
      const dia = diaBR(t);
      if (!porDia.has(dia)) porDia.set(dia, new Map());
      // A mesma caixa salva várias vezes no dia conta uma vez só.
      const caixas = porDia.get(dia), antes = caixas.get(k);
      const criadaNoDia = /^novo\d+$/.test(k) && diaBR(Number(k.slice(4))) === dia;
      caixas.set(k, {
        caixa: String(final.n || novo.n || (antes && antes.caixa) || 'sem título').slice(0, 120),
        pasta: String(final.p || (antes && antes.pasta) || '').slice(0, 120),
        acao: novo.del || final.del ? 'excluída' : criadaNoDia ? 'nova' : 'editada',
        tecnico: por || (antes && antes.tecnico) || 'sem nome',
        hora: horaBR(t),
      });
    });
    for (const [dia, caixas] of porDia) {
      linhas.push({id: `${dia}/${p.id}`, dados: {dia, projeto: p.id, caixas: [...caixas.values()].slice(-600), total: caixas.size}});
    }
  }
  return linhas;
}

async function gravar(colecao, linhas) {
  const sb = getSupabase();
  const copiado_em = new Date().toISOString();
  for (let i = 0; i < linhas.length; i += 100) {
    const {error} = await sb.from('jarvis_dados').upsert(linhas.slice(i, i + 100).map(l => ({colecao, ...l, copiado_em})));
    if (error) throw new Error(error.message);
  }
  if (colecao === 'campo') return; // guarda o histórico dos dias anteriores
  // Só tira o que sumiu da origem depois de gravar tudo, e nunca quando a
  // origem veio vazia (mais provável ser falha de leitura).
  const {error} = await sb.from('jarvis_dados').delete().eq('colecao', colecao).lt('copiado_em', copiado_em);
  if (error) throw new Error(error.message);
}

const FONTES = {aquisicoes: lerAquisicoes, auditorias: lerAuditorias, visitas: lerVisitas, campo: lerCampo};

module.exports = async function handler(req, res) {
  if (!process.env.CRON_SECRET || req.headers['authorization'] !== `Bearer ${process.env.CRON_SECRET}`) {
    res.status(401).json({erro: 'não autorizado'});
    return;
  }
  const dias = (req.query && req.query.dias) === '3' ? 3 : 1;
  const resumo = {};
  let falhou = false;
  for (const [colecao, ler] of Object.entries(FONTES)) {
    try {
      const linhas = await ler(getDb(), dias);
      if (linhas.pulado) resumo[colecao] = linhas.pulado;
      else if (!linhas.length) resumo[colecao] = colecao === 'campo' ? 0 : 'origem vazia, cópia anterior mantida';
      else { await gravar(colecao, linhas); resumo[colecao] = linhas.length; }
    } catch (e) {
      falhou = true;
      resumo[colecao] = 'falhou: ' + String((e && e.message) || e).slice(0, 200);
    }
  }
  console.log('jarvisCopia:', JSON.stringify(resumo));
  res.status(falhou ? 500 : 200).json({ok: !falhou, resumo});
};

module.exports.config = {maxDuration: 60};
module.exports._teste = {limpar, FONTES};
