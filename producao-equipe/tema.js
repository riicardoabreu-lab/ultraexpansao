// Tema claro/escuro da Produção da Equipe (painel e tela do técnico).
// A escolha fica salva no aparelho; o padrão continua escuro.
(function(){
  var CHAVE = 'prodEquipeTema', raiz = document.documentElement, tema = 'escuro';
  try { if(localStorage.getItem(CHAVE) === 'claro') tema = 'claro'; } catch(e){}

  var st = document.createElement('style');
  st.textContent =
    'html[data-tema="claro"]{color-scheme:light;' +
      '--bg:#f4f4f7;--s1:#ffffff;--s2:#eeeef2;--s3:#e3e3e9;' +
      '--b1:rgba(0,0,0,.09);--b2:rgba(0,0,0,.16);--b3:rgba(0,0,0,.26);' +
      '--tx:#1b1b1f;--mu:#5c5c68;--hi:#8b8b96;' +
      '--ac2:rgba(106,0,184,.10);--gn:#15803d;--am:#b45309;--rd:#dc2626}' +
    'html[data-tema="escuro"]{color-scheme:dark}' +
    'html[data-tema="claro"] tr:hover td{background:rgba(0,0,0,.025)}' +
    'html[data-tema="claro"] .home-card{background:var(--s1);border-color:var(--b2)}' +
    'html[data-tema="claro"] #toast{box-shadow:0 8px 28px rgba(0,0,0,.15)}' +
    '@media(max-width:760px){.btn-tema .rot{display:none}}';
  document.head.appendChild(st);

  function botoes(){
    var claro = tema === 'claro';
    document.querySelectorAll('.btn-tema').forEach(function(b){
      b.innerHTML = claro ? '🌙<span class="rot"> Escuro</span>' : '☀️<span class="rot"> Claro</span>';
      b.setAttribute('aria-label', claro ? 'Tema escuro' : 'Tema claro');
      b.title = claro ? 'Mudar para o tema escuro' : 'Mudar para o tema claro';
    });
  }
  function aplicar(){
    raiz.setAttribute('data-tema', tema);
    botoes();
    if(window.Chart) Object.values(window.Chart.instances).forEach(function(c){ c.update(); });
  }

  // Eixos e grade dos gráficos acompanham o tema.
  if(window.Chart) window.Chart.register({ id:'tema', beforeUpdate:function(c){
    var claro = tema === 'claro', s = c.options.scales || {};
    ['x','y'].forEach(function(k){ if(s[k] && s[k].ticks) s[k].ticks.color = claro ? '#5c5c68' : '#8a8a96'; });
    if(s.y && s.y.grid) s.y.grid.color = claro ? 'rgba(0,0,0,.08)' : 'rgba(255,255,255,.06)';
  }});

  document.addEventListener('click', function(e){
    if(!e.target.closest || !e.target.closest('.btn-tema')) return;
    tema = tema === 'claro' ? 'escuro' : 'claro';
    try { localStorage.setItem(CHAVE, tema); } catch(err){}
    aplicar();
  });
  document.addEventListener('DOMContentLoaded', botoes);
  aplicar();
})();
