/* Light/dark presentation preference for the local preview.
   Presentation state only: no credentials, identifiers or personal data are stored.
   Loaded synchronously in the head so the saved theme applies before first paint. */
(function () {
  var STORAGE_KEY = "sam-portal-theme";

  function storedTheme() {
    try {
      var value = window.localStorage.getItem(STORAGE_KEY);
      return value === "dark" || value === "light" ? value : null;
    } catch (error) {
      return null;
    }
  }

  function systemTheme() {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch (error) {
      return "light";
    }
  }

  function currentTheme() {
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  }

  function applyTheme(theme, persist) {
    var dark = theme === "dark";
    if (dark) document.documentElement.dataset.theme = "dark";
    else document.documentElement.removeAttribute("data-theme");
    var button = document.querySelector("#theme-toggle");
    if (button) {
      button.setAttribute("aria-pressed", String(dark));
      var icon = button.querySelector(".theme-toggle-icon");
      if (icon) icon.textContent = dark ? "\u25D1" : "\u25D0";
    }
    if (persist) {
      try {
        window.localStorage.setItem(STORAGE_KEY, theme);
      } catch (error) {
        /* Presentation preference only; the page keeps working without storage. */
      }
    }
    document.dispatchEvent(new CustomEvent("sam:themechange", { detail: { theme } }));
  }

  /* Presentation-only handle so a settings surface can reuse the same switch logic. */
  window.SAMTheme = Object.freeze({
    current: currentTheme,
    set: function (theme) {
      if (theme === "dark" || theme === "light") applyTheme(theme, true);
    },
  });

  applyTheme(storedTheme() || systemTheme(), false);

  document.addEventListener("DOMContentLoaded", function () {
    var button = document.querySelector("#theme-toggle");
    if (!button) return;
    button.addEventListener("click", function () {
      applyTheme(currentTheme() === "dark" ? "light" : "dark", true);
    });
    applyTheme(currentTheme(), false);
  });
})();
