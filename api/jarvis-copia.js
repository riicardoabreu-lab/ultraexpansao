const {getDb, getSupabase} = require('./_lib/geogrid');

// Cópia diária, só de leitura, de aquisições, auditorias e visitas (Firestore)
// pra tabela jarvis_dados (Supabase), que o assistente Jarvis consulta. Não
// grava nada no Firestore. A tabela é privada: RLS ligada sem nenhuma policy
// (ver supabase.sql), então a chave pública do navegador não lê nada dela.
// Fotos e arquivos (base64) não são copiados, só a quantidade.
//
// Autenticação igual à do geogrid-cron-sync: a Vercel manda o CRON_SECRET.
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

async function gravar(colecao, linhas) {
  const sb = getSupabase();
  const copiado_em = new Date().toISOString();
  for (let i = 0; i < linhas.length; i += 100) {
    const {error} = await sb.from('jarvis_dados').upsert(linhas.slice(i, i + 100).map(l => ({colecao, ...l, copiado_em})));
    if (error) throw new Error(error.message);
  }
  // Só tira o que sumiu da origem depois de gravar tudo, e nunca quando a
  // origem veio vazia (mais provável ser falha de leitura).
  const {error} = await sb.from('jarvis_dados').delete().eq('colecao', colecao).lt('copiado_em', copiado_em);
  if (error) throw new Error(error.message);
}

const FONTES = {aquisicoes: lerAquisicoes, auditorias: lerAuditorias, visitas: lerVisitas};

module.exports = async function handler(req, res) {
  if (!process.env.CRON_SECRET || req.headers['authorization'] !== `Bearer ${process.env.CRON_SECRET}`) {
    res.status(401).json({erro: 'não autorizado'});
    return;
  }
  const resumo = {};
  let falhou = false;
  for (const [colecao, ler] of Object.entries(FONTES)) {
    try {
      const linhas = await ler(getDb());
      if (linhas.pulado) resumo[colecao] = linhas.pulado;
      else if (!linhas.length) resumo[colecao] = 'origem vazia, cópia anterior mantida';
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
