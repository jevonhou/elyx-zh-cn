(() => {
  const topbar = document.getElementById("topbar");
  const syncTopbar = () => {
    if (!topbar) return;
    topbar.classList.toggle("is-scrolled", window.scrollY > 10);
  };
  syncTopbar();
  window.addEventListener("scroll", syncTopbar, { passive: true });

  const guideEl = document.getElementById("guide");
  if (guideEl && window.location.hash === "#guide") {
    guideEl.open = true;
  }
})();
