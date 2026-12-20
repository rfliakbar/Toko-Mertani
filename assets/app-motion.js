/*
 * Shell behavior untuk halaman internal Toko Mertani.
 * Scroll memakai perilaku native browser agar wheel dan touchpad merespons
 * langsung tanpa lapisan animasi atau loop requestAnimationFrame.
 */
(function () {
  // Ciutkan/lebarkan sidebar shell (ERP dan Gudang; Kasir memakai toggle sendiri).
  function shellStorageKey() {
    if (location.pathname.includes("/gudang")) return "gudang_sidebar_collapsed";
    return "erp_sidebar_collapsed";
  }

  window.toggleShellSidebar = function (btn) {
    var shell = document.querySelector(".tm-shell");
    if (!shell) return;
    var collapsed = shell.classList.toggle("tm-sidebar-collapsed");
    if (btn) btn.setAttribute("aria-expanded", String(!collapsed));
    try {
      localStorage.setItem(shellStorageKey(), collapsed ? "1" : "0");
    } catch (e) { /* abaikan */ }
  };

  try {
    if (localStorage.getItem(shellStorageKey()) === "1" && window.matchMedia("(min-width: 1024px)").matches) {
      var shellEl = document.querySelector(".tm-shell");
      if (shellEl && shellEl.id !== "kasir-shell") {
        shellEl.classList.add("tm-sidebar-collapsed");
        var restoredToggle = shellEl.querySelector("[data-collapse-toggle]");
        if (restoredToggle) restoredToggle.setAttribute("aria-expanded", "false");
      }
    }
  } catch (e) { /* abaikan */ }
})();
