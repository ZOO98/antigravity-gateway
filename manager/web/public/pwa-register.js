(function () {
  var UI_VER = '20261213-theme-v4';
  try {
    if (localStorage.getItem('agy-ui-ver') !== UI_VER && 'caches' in window) {
      localStorage.setItem('agy-ui-ver', UI_VER);
      caches.keys().then(function (keys) {
        if (!keys.length) return;
        return Promise.all(keys.map(function (k) { return caches.delete(k); })).then(function () {
          if ('serviceWorker' in navigator) {
            return navigator.serviceWorker.getRegistrations().then(function (regs) {
              return Promise.all(regs.map(function (r) { return r.unregister(); }));
            });
          }
        }).then(function () {
          window.location.reload();
        });
      }).catch(function () {});
    }
  } catch (_) {}

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', function () {
      var reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (reloaded) return;
        reloaded = true;
        window.location.reload();
      });
      navigator.serviceWorker
        .register('/admin/sw.js', { updateViaCache: 'none' })
        .then(function (reg) { return reg.update().catch(function () {}); })
        .catch(function () {});
    });
  }
})();
