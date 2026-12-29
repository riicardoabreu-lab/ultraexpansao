// Service worker do MAPA COLETA / Produção: deixa a tela abrir sem internet (rede primeiro, cache como reserva).
// Não mexe em Firestore, login nem no envio de fotos (ficam fora do cache).
var C = 'prod-equipe-v2';
self.addEventListener('install', function(){ self.skipWaiting(); });
self.addEventListener('activate', function(e){ e.waitUntil(caches.keys().then(function(ks){ return Promise.all(ks.filter(function(k){ return k!==C; }).map(function(k){ return caches.delete(k); })); }).then(function(){ return self.clients.claim(); })); });
self.addEventListener('fetch', function(e){
  var r = e.request;
  if(r.method !== 'GET') return;
  var u = new URL(r.url);
  if(u.protocol.indexOf('http') !== 0) return;
  if(/firestore\.googleapis\.com|identitytoolkit|securetoken|script\.google|googleusercontent|tile\.openstreetmap|arcgisonline/.test(u.host)) return;
  e.respondWith(rede(r));
});
function rede(r){
  return caches.open(C).then(function(c){
    var tempo = new Promise(function(_, no){ setTimeout(no, navigator.onLine ? 7000 : 50); });
    return Promise.race([fetch(r), tempo]).then(function(resp){
      if(resp && (resp.status === 200) && (resp.type === 'basic' || resp.type === 'cors')) c.put(r, resp.clone());
      return resp;
    }).catch(function(){
      return c.match(r, { ignoreSearch: true }).then(function(m){ return m || Response.error(); });
    });
  });
}
