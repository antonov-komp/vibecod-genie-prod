// Мост с платформой Битрикс24: высота iframe и текущий адрес страницы.
// Работает только внутри окна платформы; в обычной вкладке молча ничего не делает.
(() => {
  if (window.parent === window) return;

  // 1. Авто-высота: платформа открывает приложение во вложенном iframe
  //    (опция «Авто-высота iframe» в карточке приложения) и ждёт высоту страницы.
  let lastHeight = 0;
  const sendHeight = () => {
    const height = Math.ceil(document.documentElement.scrollHeight || document.body.scrollHeight || 0);
    if (!height || Math.abs(height - lastHeight) < 2) return;
    lastHeight = height;
    window.parent.postMessage({ type: "vibe:resize", height }, "*");
  };
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(sendHeight).observe(document.documentElement);
  }
  window.addEventListener("load", sendHeight);
  window.addEventListener("resize", sendHeight);
  sendHeight();

  // 2. Текущий адрес страницы — для кнопки «Копировать ссылку» в слайдере.
  const sendLocation = () =>
    window.parent.postMessage({ type: "vibe:location", href: location.href }, "*");
  for (const method of ["pushState", "replaceState"]) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      sendLocation();
      return result;
    };
  }
  window.addEventListener("popstate", sendLocation);
  window.addEventListener("hashchange", sendLocation);
  sendLocation();
})();
