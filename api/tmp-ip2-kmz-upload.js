// ENDPOINT TEMPORÁRIO - apaga depois de usar uma vez.
// Sobe o KMZ consolidado da IP2 direto no Firestore (mesmo formato que o
// próprio app grava: aquisicoes_kmz/{empresaId} + subcoleção partes, e
// atualiza o campo kmz:{name} dentro do empresas[] de aquisicoes_backups/equipe).
const admin = require('firebase-admin');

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

const KMZ_TAMANHO_PEDACO = 700000;

module.exports = async (req, res) => {
  const db = getDb();
  const action = req.query.action || 'find';

  if (action === 'find') {
    const snap = await db.collection('aquisicoes_backups').doc('equipe').get();
    if (!snap.exists) return res.status(404).json({ erro: 'doc aquisicoes_backups/equipe não existe' });
    const data = snap.data();
    const empresas = data.empresas || [];
    const matches = empresas
      .map((e, i) => ({ i, id: e.id, nome: e.nome, temKmz: !!e.kmz }))
      .filter(e => (e.nome || '').toLowerCase().includes('ip2'));
    return res.status(200).json({ total: empresas.length, matches });
  }

  if (action === 'upload') {
    if (req.query.confirm !== '1') return res.status(400).json({ erro: 'passe confirm=1' });
    const empresaId = req.query.empresaId;
    const kmzName = req.query.kmzName || 'IP2_merged.kmz';
    if (!empresaId) return res.status(400).json({ erro: 'empresaId obrigatório' });

    let body = '';
    req.on('data', chunk => { body += chunk; });
    await new Promise(resolve => req.on('end', resolve));
    const dataUrl = body; // o cliente manda o data: URL inteiro no corpo (POST)

    if (!dataUrl || !dataUrl.startsWith('data:')) {
      return res.status(400).json({ erro: 'corpo da requisição precisa ser o data URL do KMZ' });
    }

    const docRef = db.collection('aquisicoes_backups').doc('equipe');
    const snapCheck = await docRef.get();
    const empresasCheck = (snapCheck.data() || {}).empresas || [];
    const idxCheck = empresasCheck.findIndex(e => e.id === empresaId);
    if (idxCheck === -1) return res.status(404).json({ erro: 'empresa não encontrada: ' + empresaId });

    // limpa pedaços antigos (se houver)
    const manifestoAntigo = await db.collection('aquisicoes_kmz').doc(empresaId).get();
    const totalAntigo = manifestoAntigo.exists ? (manifestoAntigo.data().totalPartes || 0) : 0;
    const total = Math.max(1, Math.ceil(dataUrl.length / KMZ_TAMANHO_PEDACO));
    const batchDel = db.batch();
    for (let i = total; i < totalAntigo; i++) {
      batchDel.delete(db.collection('aquisicoes_kmz').doc(empresaId).collection('partes').doc(String(i)));
    }
    await batchDel.commit();

    const batchWrite = db.batch();
    for (let i = 0; i < total; i++) {
      const pedaco = dataUrl.slice(i * KMZ_TAMANHO_PEDACO, (i + 1) * KMZ_TAMANHO_PEDACO);
      batchWrite.set(db.collection('aquisicoes_kmz').doc(empresaId).collection('partes').doc(String(i)), { data: pedaco });
    }
    await batchWrite.commit();

    await db.collection('aquisicoes_kmz').doc(empresaId).set({
      name: kmzName, totalPartes: total, uid: 'admin-script', atualizado_em: Date.now(),
    });

    // Transação: lê e grava o doc compartilhado atomicamente, pra não pisar
    // numa edição concorrente de outra pessoa mexendo no app ao mesmo tempo.
    let nomeEmpresa = '';
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const data = snap.data();
      const empresas = data.empresas || [];
      const idx = empresas.findIndex(e => e.id === empresaId);
      if (idx === -1) throw new Error('empresa sumiu durante a transação: ' + empresaId);
      empresas[idx] = { ...empresas[idx], kmz: { name: kmzName } };
      nomeEmpresa = empresas[idx].nome;
      tx.set(docRef, { ...data, empresas, updated: Date.now() });
    });

    return res.status(200).json({ ok: true, empresaId, nome: nomeEmpresa, totalPartes: total, tamanho: dataUrl.length });
  }

  return res.status(400).json({ erro: 'action inválida' });
};
