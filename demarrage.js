// Choisit la version à charger. Écrit en vieux JavaScript : ce fichier doit être compris par tous les navigateurs.
// Les navigateurs d'avant 2022 (iPad sous iOS 9 par exemple) reçoivent ancien.js et ancien.css.
(function () {
  var old = /[?&]ancien\b/.test(location.search) // pour essayer sur un appareil récent
    || !(window.HTMLDialogElement && window.CSS && CSS.supports && CSS.supports('height', '1dvh'));
  var files = old ? ['ancien.js'] : ['logic.js', 'config.js', 'sync.js', 'lock.js', 'pdf.js', 'app.js'];
  var html = '';
  if (old) {
    document.documentElement.className = 'ancien';
    html = '<link rel="stylesheet" href="ancien.css">';
  }
  for (var i = 0; i < files.length; i++) html += '<script src="' + files[i] + '" defer><\/script>';
  document.write(html);
})();
