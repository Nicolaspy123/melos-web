(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const plata = (n) => "$" + Math.round(n).toLocaleString("es-AR");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const hoy = () => new Date().toLocaleDateString("sv", { timeZone: "America/Argentina/Buenos_Aires" }); // AAAA-MM-DD en hora de Argentina

  let clave = sessionStorage.getItem("brasa-admin") || "";
  let conocidos = null; // códigos ya vistos (para detectar pedidos nuevos)
  let resaltar = new Set();
  let sonido = localStorage.getItem("brasa-admin-sonido") !== "0";
  let timer;

  const COLUMNAS = [
    ["recibido", "🆕 Nuevos"],
    ["preparando", "👨‍🍳 En preparación"],
    ["listo", "📦 Listos"],
    ["en_camino", "🛵 En camino"],
  ];
  const SIGUIENTE = {
    recibido: ["preparando", "Empezar"],
    preparando: ["listo", "Listo"],
    listo: [null, null], // depende del modo
    en_camino: ["entregado", "Entregado"],
  };

  async function api(ruta, body) {
    const r = await fetch(ruta, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "X-Admin-Clave": clave },
      body: body ? JSON.stringify(body) : undefined,
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { salir(); throw new Error("Clave incorrecta"); }
    if (!r.ok) throw new Error(d.error || "Error");
    return d;
  }

  function toast(msg) {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    $("#toasts").appendChild(t);
    setTimeout(() => t.remove(), 2700);
  }

  function beep() {
    if (!sonido) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.18, 0.36].forEach((t, i) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = [880, 1175, 1568][i];
        g.gain.setValueAtTime(0.25, ctx.currentTime + t);
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.16);
        o.connect(g).connect(ctx.destination);
        o.start(ctx.currentTime + t);
        o.stop(ctx.currentTime + t + 0.17);
      });
    } catch { /* sin audio */ }
  }

  // ---------- Login ----------
  function mostrarLogin() {
    $("#login").hidden = false;
    $("#app").hidden = true;
    $("#clave").focus();
  }
  function salir() {
    clave = "";
    sessionStorage.removeItem("brasa-admin");
    clearTimeout(timer);
    mostrarLogin();
  }
  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    clave = $("#clave").value.trim();
    try {
      await api("/api/admin/login", {});
      sessionStorage.setItem("brasa-admin", clave);
      iniciar();
    } catch {
      $("#loginError").hidden = false;
    }
  });

  // ---------- Pedidos ----------
  const minutosDesde = (iso) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));

  function tarjeta(p) {
    const [sig, txtSig] = p.estado === "listo"
      ? p.modo === "delivery" ? ["en_camino", "Despachar"] : ["entregado", "Retirado"]
      : SIGUIENTE[p.estado];
    const mins = minutosDesde(p.creado);
    const hora = p.creado.slice(11, 16);
    const salida = p.estado === "en_camino" ? p.historial.filter((h) => h.estado === "en_camino").pop() : null;
    return `<article class="ped ${resaltar.has(p.codigo) ? "nuevo" : ""} ${mins > 30 ? "demorado" : ""}">
      <header><b>#${esc(p.codigo)}</b><span class="mins">${hora} · hace ${mins} min</span></header>
      ${salida ? `<div class="salida">🛵 Salió ${salida.hora.slice(11, 16)} (hace ${minutosDesde(salida.hora)} min)${salida.por === "repartidor" ? " · lo lleva el repartidor" : ""}</div>` : ""}
      <div class="cli">
        <strong>${esc(p.nombre)}</strong> · <a href="tel:${esc(p.tel)}">${esc(p.tel)}</a><br/>
        <span class="badge-modo">${p.modo === "delivery" ? "🛵 Delivery" : "🏪 Retiro"}</span>
        ${p.dir ? ` ${esc(p.dir)}` : ""}
      </div>
      <ul>${p.items.map((it) => `<li><b>${it.cant}×</b> ${esc(it.nombre)}
        ${it.detalle.length ? `<small>${esc(it.detalle.join(" · "))}</small>` : ""}
        ${it.nota ? `<em>“${esc(it.nota)}”</em>` : ""}</li>`).join("")}</ul>
      ${p.notas ? `<div class="nota-ped">📝 ${esc(p.notas)}</div>` : ""}
      <footer>
        <div><strong>${plata(p.total)}</strong><br/><small class="muted">${esc(p.pago)}${p.cupon ? " · " + esc(p.cupon) : ""}</small></div>
        <div class="acc">
          <button class="btn-sm ghost" data-estado="cancelado" data-cod="${p.codigo}" title="Cancelar">✕</button>
          <button class="btn-sm" data-estado="${sig}" data-cod="${p.codigo}">${txtSig} →</button>
        </div>
      </footer>
    </article>`;
  }

  function render(d) {
    const { pedidos, resumen } = d;
    $("#kpis").innerHTML = `
      <div class="kpi"><span>Ventas del día</span><strong>${plata(resumen.ventas)}</strong></div>
      <div class="kpi"><span>Pedidos</span><strong>${resumen.pedidos}</strong></div>
      <div class="kpi"><span>Ticket promedio</span><strong>${plata(resumen.ticket)}</strong></div>
      <div class="kpi"><span>En curso</span><strong>${resumen.activos}</strong></div>
      <div class="kpi"><span>Más vendidos</span><ol>${resumen.top.map(([n, c]) => `<li>${esc(n)} <span class="muted">×${c}</span></li>`).join("") || "<li class='muted'>—</li>"}</ol></div>`;

    $("#board").innerHTML = COLUMNAS.map(([est, titulo]) => {
      const lista = pedidos.filter((p) => p.estado === est).sort((a, b) => a.creado.localeCompare(b.creado));
      return `<div class="col"><h3>${titulo} <span>${lista.length}</span></h3>
        ${lista.map(tarjeta).join("") || '<p class="vacio-col">Nada por acá</p>'}</div>`;
    }).join("");

    const fin = pedidos.filter((p) => p.estado === "entregado" || p.estado === "cancelado");
    $("#hist").innerHTML = fin.length
      ? `<table><thead><tr><th>Pedido</th><th>Hora</th><th>Cliente</th><th>Productos</th><th>Total</th><th>Estado</th><th>Cierre</th></tr></thead><tbody>
        ${fin.map((p) => {
          const fin = p.historial[p.historial.length - 1];
          const quien = { repartidor: "🛵 repartidor", local: "🏪 local" }[fin.por] || "";
          return `<tr><td>#${esc(p.codigo)}</td><td>${p.creado.slice(11, 16)}</td><td>${esc(p.nombre)}</td>
          <td>${p.items.map((i) => `${i.cant}× ${esc(i.nombre)}`).join(", ")}</td><td>${plata(p.total)}</td>
          <td><span class="estado-tag ${p.estado}">${p.estado}</span></td>
          <td>${fin.hora.slice(11, 16)}${quien ? ` <span class="muted">· ${quien}</span>` : ""}</td></tr>`;
        }).join("")}
        </tbody></table>`
      : '<p class="muted">Todavía no hay pedidos finalizados este día.</p>';
  }

  async function actualizar() {
    clearTimeout(timer);
    try {
      const dia = $("#dia").value || hoy();
      const d = await api(`/api/admin/pedidos?dia=${dia}`);
      const codigos = new Set(d.pedidos.map((p) => p.codigo));
      if (conocidos) {
        const nuevos = d.pedidos.filter((p) => !conocidos.has(p.codigo));
        if (nuevos.length) {
          nuevos.forEach((p) => resaltar.add(p.codigo));
          beep();
          toast(`🍔 ¡${nuevos.length === 1 ? "Nuevo pedido" : nuevos.length + " pedidos nuevos"}!`);
          setTimeout(() => { nuevos.forEach((p) => resaltar.delete(p.codigo)); }, 20000);
        }
      }
      conocidos = codigos;
      const nuevosPend = d.pedidos.filter((p) => p.estado === "recibido").length;
      document.title = (nuevosPend ? `(${nuevosPend}) ` : "") + "Panel · Melo's";
      render(d);
      $("#live").classList.remove("off");
      $("#live").textContent = "En vivo";
    } catch (e) {
      $("#live").classList.add("off");
      $("#live").textContent = "Sin conexión";
    }
    timer = setTimeout(actualizar, 3000);
  }

  document.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-estado]");
    if (!b) return;
    if (b.dataset.estado === "cancelado" && !confirm(`¿Cancelar el pedido #${b.dataset.cod}?`)) return;
    b.disabled = true;
    try {
      await api(`/api/admin/pedidos/${b.dataset.cod}/estado`, { estado: b.dataset.estado });
      resaltar.delete(b.dataset.cod);
      actualizar();
    } catch (ex) {
      toast("❌ " + ex.message);
      b.disabled = false;
    }
  });

  // ---------- Productos ----------
  async function cargarProductos() {
    const m = await fetch("/api/menu").then((r) => r.json());
    $("#prods").innerHTML = m.categorias.map((c) => m.productos.filter((p) => p.cat === c.id).map((p) => `
      <div class="prod ${p.disponible ? "" : "off"}">
        <img src="img/${p.id}-sm.webp" alt="" loading="lazy" />
        <div><strong>${esc(p.nombre)}</strong><br/><span class="muted">${c.icono} ${esc(c.nombre)} · ${plata(p.precio)}</span></div>
        <button class="switch ${p.disponible ? "on" : ""}" data-prod="${p.id}" aria-pressed="${p.disponible}" title="${p.disponible ? "Disponible" : "Agotado"}"></button>
      </div>`).join("")).join("");
  }
  $("#prods").addEventListener("click", async (e) => {
    const s = e.target.closest("[data-prod]");
    if (!s) return;
    const on = !s.classList.contains("on");
    try {
      await api(`/api/admin/productos/${s.dataset.prod}`, { disponible: on });
      s.classList.toggle("on", on);
      s.closest(".prod").classList.toggle("off", !on);
      toast(on ? "✓ Disponible de nuevo" : "Marcado como agotado");
    } catch (ex) {
      toast("❌ " + ex.message);
    }
  });

  // ---------- UI general ----------
  $$("[data-tab]").forEach((b) => (b.onclick = () => {
    $$("[data-tab]").forEach((x) => x.classList.toggle("active", x === b));
    $("#tab-pedidos").hidden = b.dataset.tab !== "pedidos";
    $("#tab-productos").hidden = b.dataset.tab !== "productos";
    if (b.dataset.tab === "productos") cargarProductos();
  }));
  $("#dia").onchange = () => { conocidos = null; actualizar(); };
  $("#sonido").onclick = () => {
    sonido = !sonido;
    localStorage.setItem("brasa-admin-sonido", sonido ? "1" : "0");
    $("#sonido").textContent = sonido ? "🔔" : "🔕";
    if (sonido) beep();
  };
  const aplicarTema = () => {
    const claro = localStorage.getItem("brasa-admin-tema") === "claro";
    document.documentElement.dataset.tema = claro ? "claro" : "";
    $("#tema").textContent = claro ? "🌙" : "☀️";
  };
  $("#tema").onclick = () => {
    localStorage.setItem("brasa-admin-tema", localStorage.getItem("brasa-admin-tema") === "claro" ? "oscuro" : "claro");
    aplicarTema();
  };
  $("#salir").onclick = salir;

  function iniciar() {
    $("#login").hidden = true;
    $("#app").hidden = false;
    $("#dia").value = hoy();
    $("#sonido").textContent = sonido ? "🔔" : "🔕";
    actualizar();
  }

  aplicarTema();
  clave ? iniciar() : mostrarLogin();
})();
