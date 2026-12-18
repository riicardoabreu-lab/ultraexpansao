/**
 * CAIXAS -> DRIVE  (Google Apps Script)
 * Recebe caixa + ate 3 fotos do app, numera sozinho (a partir de 25000),
 * salva as fotos no Drive como 25000.jpg, 25000 (2).jpg, 25000 (3).jpg
 * e registra a caixa numa planilha.
 *
 * Instalar: script.google.com > Novo projeto > colar tudo > Implantar >
 * Nova implantacao > Aplicativo da Web > Executar como: EU > Acesso: Qualquer pessoa.
 * Copie a URL /exec e cole no caixa.html (constante API).
 */
// Caixas do KMZ da IP2 ja ocupam 25000 a 26455; as NOVAS comecam em 26456.
var NUMERO_EXISTENTE_MIN = 25000;
var NUMERO_INICIAL = 26456;
var CHAVE = 'troque-esta-chave';   // mesma chave no caixa.html

function props_() { return PropertiesService.getScriptProperties(); }

function pasta_() {
  var p = props_(), id = p.getProperty('PASTA');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  var f = DriveApp.createFolder('Caixas - Fotos');
  p.setProperty('PASTA', f.getId());
  return f;
}

// Pasta por projeto: IP2 (ou sem projeto) = pasta raiz 'Caixas - Fotos' (como sempre foi);
// Connect = subpasta 'Fotos Connect'; qualquer outro projeto = 'Fotos <projeto>'.
function pastaProjeto_(projeto) {
  var raiz = pasta_(), pj = String(projeto || '').trim();
  if (!pj || (/ip2/i.test(pj) && !/connect/i.test(pj))) return raiz;
  var nome = /connect/i.test(pj) ? 'Fotos Connect' : 'Fotos ' + pj.replace(/[\\\/:*?"<>|\r\n]+/g, ' ').trim().substring(0, 60);
  var key = 'PASTA_' + nome, p = props_(), id = p.getProperty(key);
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  var it = raiz.getFoldersByName(nome);
  var f = it.hasNext() ? it.next() : raiz.createFolder(nome);
  p.setProperty(key, f.getId());
  return f;
}

function planilha_() {
  var p = props_(), id = p.getProperty('PLANILHA'), ss;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) {} }
  if (!ss) {
    ss = SpreadsheetApp.create('Caixas - Cadastro');
    ss.getSheets()[0].setName('Caixas').appendRow(
      ['Numero', 'Data/hora', 'Tecnico', 'Tipo', 'Latitude', 'Longitude', 'Observacao', 'Fotos', 'Link fotos', 'ID']);
    p.setProperty('PLANILHA', ss.getId());
  }
  var sh = ss.getSheetByName('Caixas');
  if (sh.getRange(1, 11).getValue() === '') sh.getRange(1, 11).setValue('Link mapa');
  return sh;
}

// completa o Link mapa das linhas que ainda nao tem (ex.: caixas importadas do KMZ)
function completarLinks_(sh) {
  var n = sh.getLastRow() - 1;
  if (n < 1) return;
  var v = sh.getRange(2, 5, n, 2).getValues(), k = sh.getRange(2, 11, n, 1).getValues(), mudou = false;
  for (var i = 0; i < n; i++) {
    if (k[i][0] === '' && v[i][0] !== '' && v[i][1] !== '') { k[i][0] = linkMapa_(v[i][0], v[i][1]); mudou = true; }
  }
  if (mudou) sh.getRange(2, 11, n, 1).setValues(k);
}

function linkMapa_(lat, lng) {
  return 'https://www.google.com/maps?q=' + String(lat).replace(',', '.') + ',' + String(lng).replace(',', '.');
}


// ---------- NUVEM DA EMPRESA (Nextcloud) ----------
// Configurar em Configuracoes do projeto > Propriedades do script:
//   NC_URL  = https://storage.infolinktelecom.com
//   NC_USER = usuario do Nextcloud
//   NC_PASS = SENHA DE APLICATIVO (Nextcloud > Configuracoes > Seguranca > Criar nova senha de aplicativo)
//   NC_RAIZ = PASTA PRINCIPAL EXPANSAO   (opcional; e o padrao)
// Sem NC_USER/NC_PASS o script continua salvando no Google Drive, como antes.
function nc_() {
  var p = props_(), user = p.getProperty('NC_USER'), pass = p.getProperty('NC_PASS');
  if (!user || !pass) return null;
  return {
    url: (p.getProperty('NC_URL') || 'https://storage.infolinktelecom.com').replace(/\/+$/, ''),
    user: user,
    raiz: p.getProperty('NC_RAIZ') || 'PASTA PRINCIPAL EXPANSAO',
    auth: 'Basic ' + Utilities.base64Encode(user + ':' + pass)
  };
}
function ncUrl_(nc, segs) {
  return nc.url + '/remote.php/dav/files/' + encodeURIComponent(nc.user) + '/' +
         segs.map(encodeURIComponent).join('/');
}
function ncReq_(nc, metodo, segs, blob, override) {
  var h = { Authorization: nc.auth };
  if (override) h['X-HTTP-Method-Override'] = override; // UrlFetchApp nao tem MKCOL
  var o = { method: metodo, headers: h, muteHttpExceptions: true };
  if (blob) { o.payload = blob.getBytes(); o.contentType = 'image/jpeg'; }
  return UrlFetchApp.fetch(ncUrl_(nc, segs), o).getResponseCode();
}
function ncPasta_(nc, nome) { // garante raiz/nome; 201 criada, 405 ja existe
  [[nc.raiz], [nc.raiz, nome]].forEach(function (segs) {
    var c = ncReq_(nc, 'post', segs, null, 'MKCOL');
    if (c !== 201 && c !== 405) throw new Error('Nextcloud: nao consegui criar pasta (' + c + ')');
  });
}
function ncExiste_(nc, segs) { return ncReq_(nc, 'head', segs) === 200; }
// Pasta por provedor/projeto. Sem projeto = IP2 Fortaleza (como a pasta raiz antiga do Drive).
function ncNomePasta_(projeto) {
  var pj = String(projeto || '').trim();
  if (!pj) return 'Fotos IP2 Fortaleza';
  if (/connect/i.test(pj)) return 'Fotos Connect';
  return 'Fotos ' + pj.replace(/[\\\/:*?"<>|\r\n]+/g, ' ').trim().substring(0, 60);
}
function ncLinkPasta_(nc, nome) {
  return nc.url + '/index.php/apps/files/?dir=' + encodeURIComponent('/' + nc.raiz + '/' + nome);
}

function saida_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  var sh = planilha_();
  completarLinks_(sh);
  var n = Math.max(sh.getLastRow() - 1, 0);
  var nc = nc_();
  return saida_({ ok: true, caixas: n, destino: nc ? 'nextcloud' : 'drive', pasta: nc ? ncLinkPasta_(nc, '') : pasta_().getUrl(), planilha: sh.getParent().getUrl() });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var d = JSON.parse(e.postData.contents);
    if (d.chave !== CHAVE) return saida_({ ok: false, erro: 'chave' });
    lock.waitLock(30000);
    var sh = planilha_();

    // idempotencia: se o celular reenviar a mesma caixa, devolve o numero ja dado
    var last = sh.getLastRow();
    if (last > 1) {
      var ids = sh.getRange(2, 10, last - 1, 1).getValues();
      for (var i = ids.length - 1; i >= 0; i--) {
        if (ids[i][0] === d.id) {
          return saida_({ ok: true, numero: sh.getRange(i + 2, 1).getValue(), repetido: true });
        }
      }
    }

    var p = props_();
    // Observacao comecando com um numero ja existente (ex.: "25123" ou "25123 - Rua X")
    // = foto de caixa que ja existe: usa esse numero e NAO gasta numero novo.
    var mm = String(d.obs || '').match(/^\s*(\d{5})(?!\d)/);
    var exist = mm ? parseInt(mm[1], 10) : 0;
    var num;
    var numTxt = String(d.numeroTexto || '').trim();
    if (numTxt) {
      // foto de ponto do mapa KMZ: usa o numero/nome do proprio ponto e NAO gasta numero novo
      num = numTxt;
    } else if (exist >= NUMERO_EXISTENTE_MIN && exist < NUMERO_INICIAL) {
      num = exist;
    } else {
      num = Math.max(parseInt(p.getProperty('PROX') || '0', 10), NUMERO_INICIAL);
      p.setProperty('PROX', String(num + 1));
    }

    var links = [], fotos = d.fotos || [], nc = nc_();
    var pjTxt = String(d.projeto || '').trim();
    var porProjeto = nc ? !!(pjTxt && !(/ip2/i.test(pjTxt) && !/connect/i.test(pjTxt))) : (pastaProjeto_(d.projeto).getId() !== pasta_().getId());
    // nome do arquivo = o que o tecnico digitou em Observacao (sem caracteres proibidos); sem texto, usa o numero
    var base = String(d.obs || '').replace(/[\\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 80) || String(num);
    // projeto com pasta propria (Connect...): arquivo = numero da caixa (26500.jpg, 26500 (2).jpg),
    // igual as fotos extraidas do KMZ; se ja existe, continua a sequencia (2), (3)...
    if (porProjeto && /^\d{5,12}$/.test(String(num))) base = String(num);
    var seq = 0;
    if (nc) {
      // Nextcloud: raiz / Fotos <provedor> / arquivo.jpg  (PUT sobrescreve, entao sempre checa se o nome ja existe)
      var nomePasta = ncNomePasta_(d.projeto);
      ncPasta_(nc, nomePasta);
      for (var k = 0; k < fotos.length && k < 3; k++) {
        var nome;
        do { seq++; nome = base + (seq === 1 ? '' : ' (' + seq + ')') + '.jpg'; }
        while (ncExiste_(nc, [nc.raiz, nomePasta, nome]));
        var blobNc = Utilities.newBlob(Utilities.base64Decode(fotos[k]), 'image/jpeg', nome);
        var c = ncReq_(nc, 'put', [nc.raiz, nomePasta, nome], blobNc);
        if (c !== 201 && c !== 204) throw new Error('Nextcloud: falha ao enviar foto (' + c + ')');
        links.push(ncLinkPasta_(nc, nomePasta) + '&openfile=' + encodeURIComponent(nome));
      }
    } else {
      var pasta = pastaProjeto_(d.projeto);
      for (var k2 = 0; k2 < fotos.length && k2 < 3; k2++) {
        var nome2;
        do { seq++; nome2 = base + (seq === 1 ? '' : ' (' + seq + ')') + '.jpg'; }
        while (porProjeto && pasta.getFilesByName(nome2).hasNext());
        var blob = Utilities.newBlob(Utilities.base64Decode(fotos[k2]), 'image/jpeg', nome2);
        links.push(pasta.createFile(blob).getUrl());
      }
    }
    sh.appendRow([num, new Date(), d.tecnico || '', d.tipo || '', d.lat || '', d.lng || '',
                  d.obs || '', links.length, links.join('\n'), d.id,
                  (d.lat !== undefined && d.lat !== '') ? linkMapa_(d.lat, d.lng) : '']);
    return saida_({ ok: true, numero: num, fotos: links.length });
  } catch (err) {
    return saida_({ ok: false, erro: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}
