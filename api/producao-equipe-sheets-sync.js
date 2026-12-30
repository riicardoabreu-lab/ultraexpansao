const admin = require('firebase-admin');
const { JWT } = require('google-auth-library');

// Planilha "PRODUÇÃO DIÁRIA EQUIPE EXPANSAO" (substituída pelo app, mas o
// usuário ainda quer ela preenchida automaticamente pra quem só acompanha
// por ali). Equipe "Gutembergue" = coluna C ("Equipe 1"), "Yan" = coluna D
// ("Equipe 2"), "Felipe" = coluna E ("Equipe 3", inserida em 16/11/26 quando
// essa equipe entrou) - nomes fixos combinados com o usuário; se as equipes
// forem renomeadas no app, atualizar este mapa. Bairro/atividade combinado
// das equipes vai pra coluna F (empurrada quando a coluna E foi inserida).
const SPREADSHEET_ID = '12jcrDCRVm-E9lV9euPTzQIXuhZlJaW7QADw3lLu1m-c';
const SHEET_NAME = 'Página1';
const COLUNA_POR_EQUIPE = { 'Gutembergue': 'C', 'Yan': 'D', 'Felipe': 'E', 'Maisson': 'E' };
// Compara nomes sem acento/maiúscula/espaço sobrando (ex.: "maisson " = "Maisson").
const norm = n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const COLUNA_NORM = Object.fromEntries(Object.entries(COLUNA_POR_EQUIPE).map(([k, v]) => [norm(k), v]));
// Bairro/atividade de cada equipe na própria coluna: F = Equipe 1 (Bairro), G = Equipe 2 (Bairro), H = Equipe 3 (Bairro).
const COLUNA_BAIRRO_POR_EQUIPE = { 'Gutembergue': 'F', 'Yan': 'G', 'Felipe': 'H', 'Maisson': 'H' };
const BAIRRO_NORM = Object.fromEntries(Object.entries(COLUNA_BAIRRO_POR_EQUIPE).map(([k, v]) => [norm(k), v]));
const STATUS_PLANILHA = { folga: 'FOLGA', feriado: 'FERIADO', dayoff: 'Day Off', atestado: 'ATESTADO', outro: 'OUTRO' };

// Mesmo padrão de api/_lib/geogrid.js (FIREBASE_SERVICE_ACCOUNT_B64 é o
// .json da service account inteiro, em base64) - reaproveitada aqui pra
// autenticar também na Sheets API (é uma service account comum do GCP,
// não é "exclusiva" do Firebase), evitando criar uma segunda credencial.
function carregarCredencial() {
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  const json = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  return { projectId: json.project_id, clientEmail: json.client_email, privateKey: json.private_key };
}

let dbSingleton = null;
function getDb() {
  if (!dbSingleton) {
    if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(carregarCredencial()) });
    dbSingleton = admin.firestore();
  }
  return dbSingleton;
}

let jwtSingleton = null;
function getSheetsAuth() {
  if (!jwtSingleton) {
    const cred = carregarCredencial();
    jwtSingleton = new JWT({ email: cred.clientEmail, key: cred.privateKey, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  }
  return jwtSingleton;
}

async function sheetsGet(auth, range) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/${encodeURIComponent(range)}`;
  const { data } = await auth.request({ url, method: 'GET' });
  return data.values || [];
}

async function sheetsBatchUpdate(auth, updates) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values:batchUpdate`;
  await auth.request({ url, method: 'POST', data: { valueInputOption: 'USER_ENTERED', data: updates } });
}

// Aceita "DD/MM/YYYY" e "DD/MM/YY" (a planilha tem os dois formatos
// misturados - ver histórico x linhas recentes).
function parseDataCelula(txt) {
  const m = (txt || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!m) return null;
  let [, d, mo, y] = m;
  d = d.padStart(2, '0'); mo = mo.padStart(2, '0');
  if (y.length === 2) y = '20' + y;
  return `${y}-${mo}-${d}`;
}

// Busca por valor exato na coluna A em vez de calcular a linha por
// aritmética de data - a planilha pode ter linhas puladas/inconsistentes
// entre o histórico antigo e o trecho recente, então calcular por offset
// seria arriscado (escrever na linha errada).
async function encontrarLinha(auth, dataISO) {
  const coluna = await sheetsGet(auth, `${SHEET_NAME}!A2:A1000`);
  for (let i = 0; i < coluna.length; i++) {
    if (parseDataCelula(coluna[i][0]) === dataISO) return i + 2;
  }
  return null;
}

const DIAS_SEMANA = ['domingo','segunda-feira','terça-feira','quarta-feira','quinta-feira','sexta-feira','sábado'];

// Se a data não existe na coluna A (dia pulado/digitado errado na planilha),
// acrescenta uma linha nova no fim em vez de perder o lançamento.
async function criarLinhaData(auth, dataISO) {
  const [y, m, d] = dataISO.split('-');
  const dia = DIAS_SEMANA[new Date(Date.UTC(+y, +m - 1, +d)).getUTCDay()];
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/${encodeURIComponent(SHEET_NAME + '!A:B')}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const { data } = await auth.request({ url, method: 'POST', data: { values: [[`${d}/${m}/${y}`, dia]] } });
  const mm = /!A(\d+)/.exec((data.updates && data.updates.updatedRange) || '');
  return mm ? Number(mm[1]) : null;
}

async function sincronizarData(auth, dataISO) {
  const snap = await getDb().collection('producao_equipe').doc(dataISO).get();
  if (!snap.exists) return { ok: false, motivo: 'dia não encontrado no Firestore' };
  const equipes = snap.data().equipes || {};

  let linha = await encontrarLinha(auth, dataISO);
  let linhaCriada = false;
  if (!linha) { linha = await criarLinhaData(auth, dataISO); linhaCriada = true; }
  if (!linha) return { ok: false, motivo: `data ${dataISO} não encontrada na coluna A da planilha e não foi possível criar a linha` };

  const updates = [];
  const semColuna = Object.keys(equipes).filter(n => !COLUNA_NORM[norm(n)]);
  for (const [nomeEquipe, e] of Object.entries(equipes)) {
    const col = COLUNA_NORM[norm(nomeEquipe)];
    if (!col || !e) continue; // não lançado ainda - não sobrescreve o que já está na planilha
    const valor = e.tipo === 'numero' ? (Number(e.valor) || 0) : (STATUS_PLANILHA[e.tipo] || '');
    updates.push({ range: `${SHEET_NAME}!${col}${linha}`, values: [[valor]] });
    if (e.bairro) updates.push({ range: `${SHEET_NAME}!${BAIRRO_NORM[norm(nomeEquipe)]}${linha}`, values: [[e.bairro]] });
  }
  if (!updates.length) return { ok: false, motivo: 'nenhuma equipe mapeada (Gutembergue/Yan/Felipe) lançada nesse dia', equipesSemColuna: semColuna };

  await sheetsBatchUpdate(auth, updates);
  const r = { ok: true, linha, linhaCriada, colunasAtualizadas: updates.map(u => u.range) };
  if (semColuna.length) { r.ok = false; r.motivo = `equipe(s) sem coluna na planilha: ${semColuna.join(', ')}`; r.equipesSemColuna = semColuna; }
  return r;
}

module.exports = async (req, res) => {
  try {
    const body = req.method === 'POST' ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})) : {};
    // GET com querystring (?data=... ou ?backfillAll=1) também dispara o
    // sync - além do POST chamado pelo app a cada salvamento, serve pra
    // testar/forçar manualmente direto pela URL (sem corpo de requisição).
    const params = { ...req.query, ...body };

    if (req.method === 'GET' && !params.data && !params.backfillAll && !params.recentes && !params.addTeam && !params.removeTeam && !params.removerFantasma && !params.verProvedor && !params.kmzDiag) {
      // Só pra configuração inicial: descobrir o e-mail da service account
      // pra compartilhar a planilha como Editor com ela. Não expõe a chave privada.
      res.status(200).json({ clientEmail: carregarCredencial().clientEmail });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'POST') { res.status(405).json({ error: 'method not allowed' }); return; }

    // Ações administrativas e diagnósticos exigem o CRON_SECRET (cabeçalho
    // "Authorization: Bearer ..."): antes qualquer pessoa com o endereço
    // adicionava/removia equipe ou lia provedor. As telas não usam nenhuma
    // delas - só mandam "data", que continua aberto, assim como "recentes".
    const ADMIN = ['addTeam', 'removeTeam', 'removerFantasma', 'verProvedor', 'kmzDiag', 'backfillAll'];
    const segredo = process.env.CRON_SECRET;
    if (ADMIN.some(k => params[k]) && (!segredo || req.headers['authorization'] !== `Bearer ${segredo}`)) {
      res.status(401).json({ error: 'não autorizado' });
      return;
    }

    // Ação administrativa avulsa (não é sync com a planilha) - adiciona
    // uma equipe nova em producao_equipe_config/times, equivalente ao botão
    // "+ Nova equipe" do painel Equipes. Colocada aqui (em vez de um arquivo
    // api/*.js novo) pra não gastar a vaga que falta pro limite de 12
    // Serverless Functions do plano Hobby da Vercel.
    if (params.addTeam) {
      const ref = getDb().collection('producao_equipe_config').doc('times');
      const snap = await ref.get();
      const nomes = snap.exists ? (snap.data().nomes || []) : ['Equipe 1', 'Equipe 2'];
      if (!nomes.includes(params.addTeam)) nomes.push(params.addTeam);
      await ref.set({ nomes });
      res.status(200).json({ ok: true, nomes });
      return;
    }

    // Tira a equipe da lista ativa (producao_equipe_config/times) sem apagar
    // nenhum lançamento - equivalente ao 🗑 do painel Equipes.
    if (params.removeTeam) {
      const ref = getDb().collection('producao_equipe_config').doc('times');
      const snap = await ref.get();
      const nomes = (snap.exists ? (snap.data().nomes || []) : []).filter(n => n !== params.removeTeam);
      await ref.set({ nomes });
      res.status(200).json({ ok: true, nomes });
      return;
    }

    // Diagnóstico SOMENTE LEITURA do KMZ de um projeto (?kmzDiag=Connect+CE&buscar=26693):
    // tamanho do doc de edições (limite do Firestore: 1 MiB) e se a caixa buscada está nele.
    if (params.kmzDiag) {
      const col = getDb().collection('producao_equipe_provedores').doc(params.kmzDiag).collection('kmz');
      const snap = await col.get();
      const docs = snap.docs.map(d => ({ id: d.id, bytes: Buffer.byteLength(JSON.stringify(d.data()), 'utf8') }));
      const ed = snap.docs.find(d => d.id === 'edits');
      const edData = ed ? ed.data() : {};
      const chaves = Object.keys(edData);
      const achadas = params.buscar
        ? chaves.filter(k => k.includes(params.buscar) || String(edData[k]).includes(params.buscar)).map(k => ({ chave: k, valor: String(edData[k]).slice(0, 400) }))
        : [];
      let nosPontos = [];
      if (params.buscar) for (const d of snap.docs) { if (d.id === 'edits' || d.id === 'meta') continue; const j = String(d.data().j || ''); let i = -1; while ((i = j.indexOf(params.buscar, i + 1)) >= 0 && nosPontos.length < 5) nosPontos.push({ doc: d.id, trecho: j.slice(Math.max(0, i - 60), i + 120) }); }
      res.status(200).json({ nosPontos, projeto: params.kmzDiag, totalDocs: docs.length, edits: { existe: !!ed, chaves: chaves.length, bytes: docs.find(d => d.id === 'edits')?.bytes || 0, limiteBytes: 1048576 }, maiores: docs.sort((a, b) => b.bytes - a.bytes).slice(0, 5), achadas });
      return;
    }

    // Leitura avulsa de 1 provedor (diagnóstico pontual) e, opcionalmente,
    // acrescenta um apelido sem apagar os existentes (?verProvedor=IP2 ou
    // ?verProvedor=IP2&addApelido=CONNECT+CE).
    if (params.verProvedor) {
      const ref = getDb().collection('producao_equipe_provedores').doc(params.verProvedor);
      const snap = await ref.get();
      if (!snap.exists) { res.status(404).json({ error: 'provedor não encontrado' }); return; }
      let apelidos = snap.data().apelidos || [];
      if (params.addApelido && !apelidos.includes(params.addApelido)) {
        apelidos = [...apelidos, params.addApelido];
        await ref.set({ apelidos }, { merge: true });
      }
      res.status(200).json({ ...snap.data(), apelidos });
      return;
    }

    // Limpeza pontual: remove equipes.<nome> de todos os dias - usado pra
    // apagar o lançamento fantasma "produção 0" que o bug do formulário
    // "Preencher dia" gravava pra equipe recém-criada em qualquer dia que
    // outra equipe salvasse (ver fix no commit que resolveu isso). Só
    // remove se o valor bater exatamente com a assinatura do fantasma
    // (numero, valor vazio/0, sem bairro) - não mexe num lançamento real.
    if (params.removerFantasma) {
      const nome = params.removerFantasma;
      const snaps = await getDb().collection('producao_equipe').get();
      const removidos = [];
      for (const doc of snaps.docs) {
        const e = (doc.data().equipes || {})[nome];
        if (e && e.tipo === 'numero' && !(Number(e.valor) || 0) && !e.bairro) {
          await doc.ref.update({ [`equipes.${nome}`]: admin.firestore.FieldValue.delete() });
          removidos.push(doc.id);
        }
      }
      res.status(200).json({ ok: true, removidos });
      return;
    }

    const auth = getSheetsAuth();

    if (params.recentes) {
      const n = Math.min(Number(params.recentes) || 7, 31);
      const resultados = [];
      for (let i = 0; i < n; i++) {
        const dt = new Date(Date.now() - 3 * 3600 * 1000 - i * 86400000).toISOString().slice(0, 10); // fuso Brasília
        const r = await sincronizarData(auth, dt);
        if (r.ok || !/não encontrado no Firestore/.test(r.motivo || '')) resultados.push({ data: dt, ...r });
      }
      res.status(200).json({ ok: true, resultados });
      return;
    }

    if (params.backfillAll) {
      const snaps = await getDb().collection('producao_equipe').get();
      const resultados = [];
      for (const doc of snaps.docs) resultados.push({ data: doc.id, ...(await sincronizarData(auth, doc.id)) });
      res.status(200).json({ ok: true, resultados });
      return;
    }

    if (!params.data) { res.status(400).json({ error: 'informe "data" (YYYY-MM-DD)' }); return; }
    res.status(200).json(await sincronizarData(auth, params.data));
  } catch (err) {
    console.error('producao-equipe-sheets-sync falhou:', err);
    res.status(500).json({ error: String((err && err.message) || err) });
  }
};
