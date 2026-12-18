// Apply theme before first paint: saved choice, else the OS preference.
// A separate file (not inline) so the CSP can forbid inline scripts.
try {
  const t = localStorage.getItem("asgard-theme");
  if (t === "dark" || (!t && matchMedia("(prefers-color-scheme: dark)").matches)) {
    document.documentElement.classList.add("dark");
  }
} catch {}
