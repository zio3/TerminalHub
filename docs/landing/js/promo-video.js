// 紹介動画（#promoVideo）の再生制御。日本語・英語ページで共用。
// 画面に入っている間だけ音なしで自動再生する。「視差効果を減らす」設定の人には自動再生しない。
// 利用者が自分で止めたあとは、スクロールで戻ってきても勝手に再開しない。
(function() {
    var v = document.getElementById('promoVideo');
    if (!('IntersectionObserver' in window)) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var visible = false, stoppedByUser = false;
    v.addEventListener('pause', function() { if (visible) stoppedByUser = true; });
    v.addEventListener('play', function() { stoppedByUser = false; });
    new IntersectionObserver(function(entries) {
        visible = entries[entries.length - 1].isIntersecting;
        if (!visible) v.pause();
        else if (!stoppedByUser) v.play().catch(function() {});
    }, { threshold: 0.5 }).observe(v);
})();
