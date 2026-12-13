// 描画前にテーマ・文字サイズを適用する（ちらつき防止）
(function () {
  try {
    var t = localStorage.getItem('c25.theme') || 'auto';
    var dark = t === 'dark' || (t === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    var fs = localStorage.getItem('c25.fontSize');
    if (fs) document.documentElement.style.setProperty('--fs', fs + 'px');
  } catch (e) { /* noop */ }
})();
