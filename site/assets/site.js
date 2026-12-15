/* GenUI Gate site — scroll reveal. Zero dependencies.
   Adds .in to .reveal elements as they enter the viewport.
   Fallbacks: no IntersectionObserver, or prefers-reduced-motion → reveal all immediately. */
(function () {
  "use strict";
  var els = Array.prototype.slice.call(document.querySelectorAll(".reveal"));
  if (!els.length) return;

  var reduced = false;
  try { reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
  if (reduced || typeof IntersectionObserver === "undefined") {
    els.forEach(function (el) { el.classList.add("in"); });
    return;
  }

  var io = new IntersectionObserver(
    function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add("in");
          io.unobserve(entry.target);
        }
      });
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
  );
  els.forEach(function (el) { io.observe(el); });
})();
