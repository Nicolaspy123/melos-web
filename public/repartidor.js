(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const plata = (n) => "$" + Math.round(n).toLocaleString("es-AR");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const CIUDAD = "Chascomús, Buenos Aires";
  const PAGOS = { efectivo: "💵 Efectivo: cobrar", transferencia: "🏦 Transferencia: verificar", tarjeta: "💳 Tarjeta: cobrar con posnet" };

  // la clave queda guardada en el celular para no tener que escribirla cada vez
  let clave = localStorage.getItem("melos-repartidor") || "";
  let timer, conocidos = null;

  async function api(ruta, post) {
    const r = await fetch(ruta, {
      method: post ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "X-Repartidor-Clave": clave },
      body: post ? "{}" : undefined,
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { salir(); throw new Error("Clave incorrecta"); }
    if (!r.ok) throw new Error(d.error || "Sin conexión");
    return d;
  }

  function toast(msg) {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    $("#toasts").appendChild(t);
    setTimeout(() => t.remove(), 2700);
  }
  const vibrar = () => navigator.vibrate?.([200, 100, 200]);
  const minDesde = (iso) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));

  function tarjeta(p) {
    const enCamino = p.estado === "en_camino";
    const salida = p.historial.filter((h) => h.estado === "en_camino").pop();
    const mapa = "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(`${p.dir}, ${CIUDAD}`);
    const telLimpio = p.tel.replace(/[^\d+]/g, "");
    return `<article class="rep ${enCamino ? "encamino" : ""}">
      <header><b>#${esc(p.codigo)}</b><span>${enCamino && salida ? `salió hace ${minDesde(salida.hora)} min` : `pedido ${p.creado.slice(11, 16)}`}</span></header>
      <div class="dir">📍 ${esc(p.dir)}</div>
      <p class="cli">${esc(p.nombre)}</p>
      <div class="acciones">
        <a href="${mapa}" target="_blank" rel="noopener">🗺️ Mapa</a>
        <a href="tel:${esc(telLimpio)}">📞 Llamar</a>
      </div>
      <div class="cobrar"><span>${PAGOS[p.pago] || esc(p.pago)}</span><strong>${plata(p.total)}</strong></div>
      ${p.notas ? `<div class="nota-ped">📝 ${esc(p.notas)}</div>` : ""}
      <details><summary>Ver productos (${p.items.reduce((a, i) => a + i.cant, 0)})</summary>
        <ul>${p.items.map((i) => `<li>${i.cant}× ${esc(i.nombre)}</li>`).join("")}</ul></details>
      ${enCamino
        ? `<button class="btn-grande entregar" data-accion="entregado" data-cod="${p.codigo}">✅ Entregado</button>`
        : `<button class="btn-grande llevar" data-accion="llevar" data-cod="${p.codigo}">🛵 Lo llevo</button>`}
    </article>`;
  }

  async function actualizar() {
    clearTimeout(timer);
    try {
      const d = await api("/api/repartidor/pedidos");
      const enCamino = d.pedidos.filter((p) => p.estado === "en_camino");
      const listos = d.pedidos.filter((p) => p.estado === "listo");
      if (conocidos && listos.some((p) => !conocidos.has(p.codigo))) {
        vibrar();
        toast("📦 ¡Hay un pedido listo para llevar!");
      }
      conocidos = new Set(listos.map((p) => p.codigo));
      $("#tEnCamino").hidden = !enCamino.length;
      $("#enCamino").innerHTML = enCamino.map(tarjeta).join("");
      $("#listos").innerHTML = listos.map(tarjeta).join("") ||
        '<div class="vacio-rep"><span>😴</span>No hay pedidos listos para llevar.<br/>Esta pantalla se actualiza sola.</div>';
      $("#hechos").innerHTML = d.entregadosHoy.map((p) =>
        `<li><span>#${esc(p.codigo)} · ${esc(p.dir)}</span><span class="muted">${p.hora} · ${plata(p.total)}</span></li>`).join("") ||
        '<li class="muted">Todavía nada</li>';
      document.title = (listos.length ? `(${listos.length}) ` : "") + "Repartos · Melo's";
      $("#live").classList.remove("off");
      $("#live").textContent = "En vivo";
    } catch {
      $("#live").classList.add("off");
      $("#live").textContent = "Sin conexión";
    }
    timer = setTimeout(actualizar, document.hidden ? 30000 : 8000);
  }

  document.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-accion]");
    if (!b) return;
    const entregar = b.dataset.accion === "entregado";
    if (entregar && !confirm(`¿Confirmás que entregaste el pedido #${b.dataset.cod}?`)) return;
    b.disabled = true;
    try {
      await api(`/api/repartidor/pedidos/${b.dataset.cod}/${b.dataset.accion}`, true);
      toast(entregar ? "✅ ¡Entregado! El local ya lo ve." : "🛵 En camino. El cliente ya lo ve.");
      actualizar();
    } catch (ex) {
      toast("❌ " + ex.message);
      actualizar();
    }
  });

  function salir() {
    clave = "";
    localStorage.removeItem("melos-repartidor");
    clearTimeout(timer);
    $("#app").hidden = true;
    $("#login").hidden = false;
  }
  $("#salir").onclick = () => confirm("¿Cerrar sesión de repartidor?") && salir();

  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    clave = $("#clave").value.trim();
    try {
      await api("/api/repartidor/login", true);
      localStorage.setItem("melos-repartidor", clave);
      iniciar();
    } catch (ex) {
      $("#loginError").textContent = ex.message;
      $("#loginError").hidden = false;
    }
  });

  document.addEventListener("visibilitychange", () => { if (!document.hidden && clave) actualizar(); });

  function iniciar() {
    $("#login").hidden = true;
    $("#app").hidden = false;
    actualizar();
  }
  clave ? iniciar() : ($("#login").hidden = false);
})();
