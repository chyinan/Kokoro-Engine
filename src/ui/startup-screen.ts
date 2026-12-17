// The initial document already contains the logo. Measure from the first
// paint opportunity, independent of how long native initialization took.
export function prepareStartupScreen() {
  const screen = document.getElementById("startup");
  if (!screen) return () => {};
  let ready = false;
  let displayed = false;
  const leave = () => {
    if (!ready || !displayed || screen.hasAttribute("data-leaving")) return;
    screen.setAttribute("data-leaving", "");
    screen.setAttribute("aria-hidden", "true");
    window.setTimeout(() => screen.remove(), 240);
  };
  const start = () => requestAnimationFrame(() => {
    window.setTimeout(() => {
      displayed = true;
      leave();
    }, 900);
  });
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });

  return () => {
    if (ready) return;
    ready = true;
    // The model's load callback can precede the renderer's first frame.
    requestAnimationFrame(() => requestAnimationFrame(leave));
  };
}
