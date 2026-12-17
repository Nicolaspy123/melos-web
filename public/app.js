(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const plata = (n) => "$" + Math.round(n).toLocaleString("es-AR");
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  let M = null; // menú que viene del servidor
  let porId = new Map();

  // ---------- API ----------
  async function api(ruta, opciones = {}) {
    const r = await fetch(ruta, {
      ...opciones,
      headers: { "Content-Type": "application/json", ...(opciones.headers || {}) },
      body: opciones.body ? JSON.stringify(opciones.body) : undefined,
    });
    const datos = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(datos.error || "No se pudo conectar con el local");
    return datos;
  }

  // ---------- Estado (persistido) ----------
  const guardado = JSON.parse(localStorage.getItem("brasa-estado") || "{}");
  const estado = {
    carrito: guardado.carrito || [],
    favs: new Set(guardado.favs || []),
    cupon: guardado.cupon || null, // { codigo, tipo, valor, texto }
    modo: guardado.modo || "delivery",
    tema: guardado.tema || "oscuro",
    pedidoActivo: guardado.pedidoActivo || null, // { codigo, token }
    filtros: { veggie: false, picante: false, fav: false },
    busqueda: "",
    orden: "rel",
  };
  const persistir = () =>
    localStorage.setItem("brasa-estado", JSON.stringify({
      carrito: estado.carrito, favs: [...estado.favs], cupon: estado.cupon,
      modo: estado.modo, tema: estado.tema, pedidoActivo: estado.pedidoActivo,
    }));

  // ---------- Utilidades ----------
  function toast(msg) {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    $("#toasts").appendChild(t);
    setTimeout(() => t.remove(), 2700);
  }
  const tagsHTML = (p) => p.tags.map((t) => `<span class="tag ${esc(t.replace("+", "mas"))}">${esc(t)}</span>`).join("");
  const enCarrito = (id) => estado.carrito.filter((l) => l.id === id).reduce((a, l) => a + l.cant, 0);
  const foto = (p, sizes) =>
    `<img src="img/${p.id}-sm.webp" srcset="img/${p.id}-sm.webp 480w, img/${p.id}.webp 960w" sizes="${sizes}"
          width="480" height="360" loading="lazy" decoding="async" alt="${esc(p.nombre)}" />`;

  // ---------- Tema y estado del local ----------
  function aplicarTema() {
    document.documentElement.dataset.tema = estado.tema === "claro" ? "claro" : "";
    $("#btnTema").textContent = estado.tema === "claro" ? "🌙" : "☀️";
    $('meta[name="theme-color"]').content = estado.tema === "claro" ? "#fbf7f2" : "#0f0d0b";
  }
  // ---------- Horarios (siempre en hora de Argentina, aunque el visitante esté en otro huso) ----------
  const DIAS = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
  const aMin = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
  const hhmm = (s) => (s === "24:00" ? "00:00" : s);

  function ahoraLocal() {
    const partes = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: M.zonaHoraria, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(new Date()).map((p) => [p.type, p.value])
    );
    const dia = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(partes.weekday);
    return { dia, min: Number(partes.hour) * 60 + Number(partes.minute) };
  }

  function estadoLocal() {
    const { dia, min } = ahoraLocal();
    const el = $("#estadoLocal");
    const turnoActual = (M.horarios[dia] || []).find(([a, c]) => min >= aMin(a) && min < aMin(c));
    let texto;
    if (turnoActual) {
      texto = `Abierto ahora · cierra a las ${hhmm(turnoActual[1])}`;
    } else {
      // buscar la próxima apertura (hoy más tarde o los días siguientes)
      for (let i = 0; i < 8 && !texto; i++) {
        const d = (dia + i) % 7;
        const prox = (M.horarios[d] || []).find(([a]) => i > 0 || aMin(a) > min);
        if (prox) texto = `Cerrado · abre ${i === 0 ? "hoy" : i === 1 ? "mañana" : "el " + DIAS[d].toLowerCase()} a las ${prox[0]}`;
      }
      texto += " (podés dejar tu pedido)";
    }
    el.textContent = texto;
    el.style.setProperty("--dot", turnoActual ? "var(--ok)" : "var(--accent)");
    const hoyT = M.horarios[dia] || [];
    $("#footerHoy").innerHTML = `${turnoActual ? "🟢 Abierto ahora" : "🔴 Cerrado ahora"}<br/>${hoyT.length ? hoyT.map(([a, c]) => `${a} a ${hhmm(c)}`).join(" y ") : "Hoy no abre"}`;
    $("#anio").textContent = new Date().getFullYear();

    // tabla de horarios, empezando por el lunes y resaltando hoy
    $("#horarios").innerHTML = [1, 2, 3, 4, 5, 6, 0]
      .map((d) => {
        const t = M.horarios[d] || [];
        return `<tr class="${d === dia ? "hoy" : ""}"><td>${DIAS[d]}${d === dia ? " · hoy" : ""}</td>
          <td>${t.length ? t.map(([a, c]) => `${a}–${hhmm(c)}`).join(" y ") : '<span class="cerrado">Cerrado</span>'}</td></tr>`;
      })
      .join("");
  }

  // ---------- Render del menú ----------
  // minúsculas y sin tildes: "cafe" encuentra "café", "jalapeno" encuentra "jalapeños"
  const normalizar = (s) => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ñ/g, "n");
  // singular/plural básico: "papa" encuentra "papas", "hamburguesas" encuentra "hamburguesa"
  const raiz = (w) => (w.length > 4 ? w.replace(/(es|s)$/, "") : w);

  function productosFiltrados() {
    const palabras = normalizar(estado.busqueda).split(/\s+/).filter(Boolean).map(raiz);
    const lista = M.productos.filter((p) => {
      if (estado.filtros.veggie && !p.tags.some((t) => t === "veggie" || t === "vegano")) return false;
      if (estado.filtros.picante && !p.tags.includes("picante")) return false;
      if (estado.filtros.fav && !estado.favs.has(p.id)) return false;
      if (palabras.length && !palabras.every((w) => p._busqueda.includes(w))) return false;
      return true;
    });
    // en una búsqueda, primero lo que coincide en el nombre
    if (palabras.length && estado.orden === "rel") {
      const enNombre = (p) => palabras.some((w) => normalizar(p.nombre).includes(w));
      lista.sort((a, b) => enNombre(b) - enNombre(a));
    }
    if (estado.orden === "asc") lista.sort((a, b) => a.precio - b.precio);
    if (estado.orden === "desc") lista.sort((a, b) => b.precio - a.precio);
    if (estado.orden === "rating") lista.sort((a, b) => b.rating - a.rating);
    return lista;
  }

  function cardHTML(p) {
    const n = enCarrito(p.id);
    const fav = estado.favs.has(p.id);
    return `
      <article class="card ${p.disponible ? "" : "agotado"}" data-id="${p.id}">
        <div class="card-art" ${p.disponible ? `data-abrir="${p.id}"` : ""}>
          ${foto(p, "(max-width:560px) 50vw, (max-width:1100px) 33vw, 300px")}
          <div class="tags">${p.disponible ? tagsHTML(p) : '<span class="tag agotado-tag">Agotado</span>'}</div>
        </div>
        <button class="fav" data-fav="${p.id}" aria-pressed="${fav}" aria-label="Favorito">${fav ? "❤️" : "🤍"}</button>
        <div class="card-body">
          <h3>${esc(p.nombre)}</h3>
          <p>${esc(p.desc)}</p>
          <div class="meta"><span>⭐ ${p.rating}</span><span>🔥 ${p.kcal} kcal</span></div>
          <div class="card-foot">
            <div class="precio-lg">${plata(p.precio)}</div>
            <button class="add" ${p.disponible ? `data-abrir="${p.id}"` : "disabled"} aria-label="Agregar ${esc(p.nombre)}">+<span class="add-n" ${n ? "" : "hidden"}>${n}</span></button>
          </div>
        </div>
      </article>`;
  }

  function renderMenu() {
    const lista = productosFiltrados();
    const buscando = estado.busqueda.trim();
    let html;
    if (buscando) {
      // al buscar: una sola grilla con todos los resultados, y un encabezado claro arriba
      html = `<div class="resultados-head">
          <span>${lista.length ? `<b>${lista.length}</b> ${lista.length === 1 ? "resultado" : "resultados"} para` : "Sin resultados para"} “${esc(buscando)}”</span>
          <button class="link" data-limpiar>✕ Ver todo el menú</button>
        </div>
        ${lista.length ? `<section class="cat-section" data-cat="busqueda"><div class="grid">${lista.map(cardHTML).join("")}</div></section>`
          : `<p class="vacio">Probá con otra palabra, como <button class="link" data-sugerir="papas">papas</button>, <button class="link" data-sugerir="pollo">pollo</button> o <button class="link" data-sugerir="veggie">veggie</button>.</p>`}`;
    } else {
      html = M.categorias
        .map((c) => {
          const items = lista.filter((p) => p.cat === c.id);
          if (!items.length) return "";
          return `<section class="cat-section" id="cat-${c.id}" data-cat="${c.id}">
            <h2>${c.icono} ${esc(c.nombre)} <small>${items.length}</small></h2>
            <div class="grid">${items.map(cardHTML).join("")}</div>
          </section>`;
        })
        .join("");
    }
    $("#menu").innerHTML = html;
    marcarFotosCargadas();
    $("#vacio").hidden = buscando || lista.length > 0;
    $("#limpiarBusqueda").hidden = !buscando;
    observarSecciones();
  }

  // Alto de las barras fijas de arriba (cambia entre PC y celular): se usa para que los títulos no queden tapados
  function altoFijo() {
    return $(".topbar").offsetHeight + $("#catNav").offsetHeight + 12;
  }
  function medirBarras() {
    document.documentElement.style.setProperty("--alto-topbar", $(".topbar").offsetHeight + "px");
    document.documentElement.style.setProperty("--alto-fijo", altoFijo() + "px");
  }
  function irAlMenu(suave = true) {
    const y = $("#menu").getBoundingClientRect().top + window.scrollY - altoFijo();
    if (Math.abs(window.scrollY - y) > 4) window.scrollTo({ top: Math.max(0, y), behavior: suave ? "smooth" : "instant" });
  }
  function buscar(texto, { mover = true } = {}) {
    estado.busqueda = texto;
    if ($("#buscar").value !== texto) $("#buscar").value = texto;
    renderMenu();
    if (mover) irAlMenu();
  }

  function renderCategorias() {
    $("#categorias").innerHTML = M.categorias
      .map((c) => `<button class="chip" data-cat="${c.id}">${c.icono} ${esc(c.nombre)}</button>`)
      .join("");
  }

  function renderDestacados() {
    const top = M.productos.filter((p) => p.tags.includes("popular") && p.disponible).sort((a, b) => b.rating - a.rating);
    $("#destacados").innerHTML = top
      .map((p) => `<button class="feat" data-abrir="${p.id}">
          <span class="feat-img">${foto(p, "120px")}</span>
          <span><h4>${esc(p.nombre)}</h4><span class="muted">⭐ ${p.rating} · ${p.kcal} kcal</span><br/><span class="precio">${plata(p.precio)}</span></span>
        </button>`)
      .join("");
    marcarFotosCargadas();
  }

  let observer;
  function observarSecciones() {
    observer?.disconnect();
    observer = new IntersectionObserver(
      (entradas) => {
        for (const e of entradas) {
          if (!e.isIntersecting) continue;
          const cat = e.target.dataset.cat;
          $$(".chip").forEach((ch) => ch.classList.toggle("active", ch.dataset.cat === cat));
          const chip = $(`.chip[data-cat="${cat}"]`);
          if (chip) chip.parentElement.scrollTo({ left: chip.offsetLeft - 16, behavior: "smooth" });
        }
      },
      { rootMargin: `-${altoFijo()}px 0px -55% 0px` }
    );
    $$(".cat-section").forEach((s) => observer.observe(s));
  }

  // Actualiza solo los contadores de las tarjetas (sin re-renderizar imágenes)
  function refrescarContadores() {
    $$(".card[data-id]").forEach((card) => {
      const n = enCarrito(+card.dataset.id);
      const b = card.querySelector(".add-n");
      if (b) { b.textContent = n; b.hidden = !n; }
    });
  }

  // Las fotos aparecen con un fundido suave cuando terminan de cargar (en vez de "saltar")
  document.addEventListener("load", (e) => { if (e.target.tagName === "IMG") e.target.classList.add("ok"); }, true);
  function marcarFotosCargadas() {
    $$("img").forEach((i) => { if (i.complete && i.naturalWidth) i.classList.add("ok"); });
  }

  // ---------- Modal de producto ----------
  const sel = { prod: null, tamano: null, extras: new Set(), cant: 1 };

  function precioUnitario() {
    const p = sel.prod;
    const t = (M.tamanos[p.cat] || []).find((x) => x.id === sel.tamano);
    const ex = (M.extras[p.cat] || []).filter((x) => sel.extras.has(x.id)).reduce((a, x) => a + x.precio, 0);
    return p.precio + (t ? t.extra : 0) + ex;
  }
  function actualizarPrecioModal() {
    $("#mCant").textContent = sel.cant;
    $("#mPrecio").textContent = plata(precioUnitario() * sel.cant);
  }

  function abrirProducto(id) {
    const p = porId.get(id);
    if (!p || !p.disponible) return;
    sel.prod = p;
    sel.cant = 1;
    sel.extras = new Set();
    const tamanos = M.tamanos[p.cat] || [];
    sel.tamano = tamanos[0]?.id || null;

    const img = $("#mImg");
    img.src = `img/${p.id}.webp`;
    img.alt = p.nombre;
    $("#mTags").innerHTML = tagsHTML(p);
    $("#mTitulo").textContent = p.nombre;
    $("#mDesc").textContent = p.desc;
    $("#mMeta").innerHTML = `<span>⭐ ${p.rating}</span><span>🔥 ${p.kcal} kcal</span><span>desde ${plata(p.precio)}</span>`;
    $("#mNota").value = "";

    $("#mTamanos").innerHTML = tamanos.length
      ? `<h5>Tamaño <small>Obligatorio</small></h5><div class="seg">${tamanos
          .map((t, i) => `<button type="button" data-tam="${t.id}" class="${i === 0 ? "active" : ""}">${esc(t.nombre)}<small>${t.extra ? "+" + plata(t.extra) : "incluido"}</small></button>`)
          .join("")}</div>`
      : "";
    const extras = M.extras[p.cat] || [];
    $("#mExtras").innerHTML = extras.length
      ? `<h5>Agregados <small>Opcional</small></h5>${extras
          .map((x) => `<label class="extra"><input type="checkbox" value="${x.id}" /><span>${esc(x.nombre)}</span><b>+${plata(x.precio)}</b></label>`)
          .join("")}`
      : "";

    actualizarPrecioModal();
    $("#modal").hidden = false;
    document.body.classList.add("bloqueado");
    $(".modal-body").scrollTop = 0;
  }
  function cerrarModal() {
    $("#modal").hidden = true;
    if (!$("#drawer").classList.contains("open")) document.body.classList.remove("bloqueado");
  }

  function agregarLinea(p, tamano, extras, nota, cant) {
    const clave = [p.id, tamano, extras.join(","), nota].join("|");
    const ex = estado.carrito.find((l) => l.clave === clave);
    if (ex) ex.cant = Math.min(20, ex.cant + cant);
    else estado.carrito.push({ clave, id: p.id, tamano, extras, nota, cant });
    cambioCarrito();
    const b = $("#cartCount");
    b.classList.remove("bump");
    void b.offsetWidth;
    b.classList.add("bump");
  }

  function agregarSeleccion() {
    agregarLinea(sel.prod, sel.tamano, [...sel.extras].sort(), $("#mNota").value.trim(), sel.cant);
    cerrarModal();
    toast(`✓ ${sel.cant}× ${sel.prod.nombre} agregado`);
  }
  function agregarRapido(id) {
    const p = porId.get(id);
    agregarLinea(p, (M.tamanos[p.cat] || [])[0]?.id || null, [], "", 1);
    toast(`✓ ${p.nombre} agregado`);
  }

  // ---------- Carrito ----------
  function precioLinea(l) {
    const p = porId.get(l.id);
    const t = (M.tamanos[p.cat] || []).find((x) => x.id === l.tamano);
    const ex = (M.extras[p.cat] || []).filter((x) => l.extras.includes(x.id)).reduce((a, x) => a + x.precio, 0);
    return p.precio + (t ? t.extra : 0) + ex;
  }

  function calcular() {
    const subtotal = estado.carrito.reduce((a, l) => a + precioLinea(l) * l.cant, 0);
    const c = estado.cupon;
    let descuento = 0;
    if (c) descuento = c.tipo === "porcentaje" ? Math.round(subtotal * (c.valor / 100)) : Math.min(c.valor, subtotal);
    const envio = estado.modo === "retiro" || subtotal === 0 || subtotal >= M.envioGratisDesde ? 0 : M.envio;
    return { subtotal, descuento, envio, total: subtotal - descuento + envio, cant: estado.carrito.reduce((a, l) => a + l.cant, 0) };
  }

  function detalleLinea(l) {
    const p = porId.get(l.id);
    const partes = [];
    const t = (M.tamanos[p.cat] || []).find((x) => x.id === l.tamano);
    if (t) partes.push(t.nombre);
    l.extras.forEach((id) => {
      const x = (M.extras[p.cat] || []).find((e) => e.id === id);
      if (x) partes.push("+ " + x.nombre);
    });
    if (l.nota) partes.push(`“${l.nota}”`);
    return partes.map(esc).join(" · ");
  }

  function totalesHTML(t) {
    const c = estado.cupon;
    return `
      <div><span>Subtotal</span><span>${plata(t.subtotal)}</span></div>
      ${t.descuento ? `<div class="desc"><span>${esc(c.codigo)} · ${esc(c.texto)}</span><span>−${plata(t.descuento)}</span></div>` : ""}
      <div><span>${estado.modo === "retiro" ? "Retiro en el local" : "Envío"}</span><span>${t.envio ? plata(t.envio) : "Gratis"}</span></div>
      <div class="total"><span>Total</span><span>${plata(t.total)}</span></div>`;
  }

  function renderCarrito() {
    const t = calcular();
    $("#cartCount").textContent = t.cant;
    $("#cartTotalTop").textContent = plata(t.total);
    $("#fabTotal").textContent = plata(t.total);
    $("#fabCarrito").hidden = t.cant === 0;

    const vacio = estado.carrito.length === 0;
    $("#carritoVacio").hidden = !vacio;
    $("#irCheckout").disabled = vacio;
    $("#items").innerHTML = estado.carrito
      .map((l, i) => {
        const p = porId.get(l.id);
        return `<li class="item ${p.disponible ? "" : "sin-stock"}">
          <span class="thumb"><img src="img/${p.id}-sm.webp" alt="" width="56" height="56" loading="lazy" /></span>
          <div><h4>${esc(p.nombre)}</h4><small>${p.disponible ? detalleLinea(l) || "&nbsp;" : "⚠️ Agotado: quitalo para continuar"}</small></div>
          <div class="right">
            <strong>${plata(precioLinea(l) * l.cant)}</strong>
            <div class="qty"><button data-menos="${i}" aria-label="Menos">${l.cant === 1 ? "🗑" : "−"}</button><span>${l.cant}</span><button data-mas="${i}" aria-label="Más">+</button></div>
          </div>
        </li>`;
      })
      .join("");

    const bar = $("#envioBar");
    if (estado.modo === "retiro" || vacio) bar.hidden = true;
    else {
      bar.hidden = false;
      const falta = M.envioGratisDesde - t.subtotal;
      const pct = Math.min(100, (t.subtotal / M.envioGratisDesde) * 100);
      bar.innerHTML = `${falta > 0 ? `Te faltan <b>${plata(falta)}</b> para el envío gratis 🛵` : "🎉 ¡Tenés envío gratis!"}<div class="track"><i style="width:${pct}%"></i></div>`;
    }

    const ids = new Set(estado.carrito.map((l) => l.id));
    const sug = M.productos
      .filter((p) => ["sides", "bebidas", "postres"].includes(p.cat) && p.disponible && !ids.has(p.id))
      .sort((a, b) => b.rating - a.rating)
      .slice(0, 5);
    $("#sugerencias").innerHTML = !vacio && sug.length
      ? `<h5>¿Le sumás algo?</h5><div class="sug-row">${sug
          .map((p) => `<button class="sug" data-rapido="${p.id}"><img src="img/${p.id}-sm.webp" alt="" width="40" height="40" loading="lazy" /><span>${esc(p.nombre)}<br/><span class="muted">${plata(p.precio)}</span></span></button>`)
          .join("")}</div>`
      : "";

    $("#cupon").value = estado.cupon?.codigo || "";
    $("#totales").innerHTML = totalesHTML(t);
    $("#totalesCheckout").innerHTML = totalesHTML(t);
  }

  function cambioCarrito() {
    persistir();
    renderCarrito();
    refrescarContadores();
  }

  function mostrarPaso(paso) {
    ["carrito", "checkout", "seguimiento"].forEach((p) => ($(`#paso-${p}`).hidden = p !== paso));
    $("#pieCarrito").hidden = paso !== "carrito";
    $("#drawer .drawer-head h3").textContent = { carrito: "Tu pedido", checkout: "Tus datos", seguimiento: "Seguimiento" }[paso];
  }
  function abrirCarrito() {
    if ($("#paso-seguimiento").hidden) mostrarPaso("carrito");
    $("#drawer").classList.add("open");
    $("#drawerBg").hidden = false;
    document.body.classList.add("bloqueado");
  }
  function cerrarCarrito() {
    $("#drawer").classList.remove("open");
    $("#drawerBg").hidden = true;
    document.body.classList.remove("bloqueado");
  }

  // ---------- Checkout ----------
  async function confirmarPedido(e) {
    e.preventDefault();
    const f = e.target;
    const err = $("#errorCheckout");
    err.hidden = true;
    const faltan = [["nombre", "tu nombre"], ["tel", "tu teléfono"], ...(estado.modo === "delivery" ? [["dir", "la dirección"]] : [])]
      .filter(([k]) => !f[k].value.trim());
    if (faltan.length) {
      f[faltan[0][0]].focus();
      err.textContent = `Completá ${faltan.map((x) => x[1]).join(", ")}.`;
      err.hidden = false;
      return;
    }
    const btn = $("#btnConfirmar");
    btn.disabled = true;
    btn.textContent = "Enviando pedido…";
    try {
      const r = await api("/api/pedidos", {
        method: "POST",
        body: {
          modo: estado.modo,
          pago: f.pago.value,
          cupon: estado.cupon?.codigo || null,
          notas: f.notas.value,
          cliente: { nombre: f.nombre.value, tel: f.tel.value, dir: f.dir.value },
          items: estado.carrito.map(({ id, tamano, extras, nota, cant }) => ({ id, tamano, extras, nota, cant })),
        },
      });
      estado.pedidoActivo = { codigo: r.codigo, token: r.token };
      estado.carrito = [];
      estado.cupon = null;
      localStorage.setItem("brasa-cliente", JSON.stringify({ nombre: f.nombre.value, tel: f.tel.value, dir: f.dir.value }));
      cambioCarrito();
      mostrarPaso("seguimiento");
      seguirPedido();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
      if (/agotado/i.test(ex.message)) cargarMenu(true);
    } finally {
      btn.disabled = false;
      btn.textContent = "Confirmar pedido";
    }
  }

  // ---------- Seguimiento en vivo (consulta al servidor) ----------
  const PASOS = [
    ["recibido", "📝 Recibimos tu pedido"],
    ["preparando", "👨‍🍳 En la plancha"],
    ["listo", "📦 Listo"],
    ["en_camino", "🛵 En camino"],
    ["entregado", "🎉 ¡Entregado!"],
  ];
  let timerSeg, ultimoEstado;

  async function seguirPedido() {
    clearTimeout(timerSeg);
    const pa = estado.pedidoActivo;
    $("#btnSeguimiento").hidden = !pa;
    if (!pa) return;
    try {
      const p = await api(`/api/pedidos/${pa.codigo}?t=${encodeURIComponent(pa.token)}`);
      pintarSeguimiento(p);
      if (ultimoEstado && ultimoEstado !== p.estado) toast(`📍 Tu pedido: ${PASOS.find((x) => x[0] === p.estado)?.[1] || p.estado}`);
      ultimoEstado = p.estado;
      if (p.estado === "entregado" || p.estado === "cancelado") return;
    } catch (ex) {
      if (/no encontrado/i.test(ex.message)) {
        estado.pedidoActivo = null;
        persistir();
        $("#btnSeguimiento").hidden = true;
        return;
      }
    }
    timerSeg = setTimeout(seguirPedido, document.hidden ? 15000 : 4000);
  }

  function pintarSeguimiento(p) {
    $("#nroPedido").textContent = "#" + p.codigo;
    $("#segTotal").textContent = plata(p.total);
    const cancelado = p.estado === "cancelado";
    $("#segIcono").textContent = cancelado ? "✕" : p.estado === "entregado" ? "🎉" : "✓";
    $("#segIcono").classList.toggle("cancel", cancelado);
    $("#segTitulo").textContent = cancelado ? "El local canceló el pedido" : p.estado === "entregado" ? "¡Que lo disfrutes!" : "¡Pedido confirmado!";
    const pasos = PASOS.map((x) => (x[0] === "en_camino" && p.modo === "retiro" ? ["en_camino", "🏪 Retiralo en el local"] : x));
    const visibles = p.modo === "retiro" ? pasos.filter((x) => x[0] !== "en_camino") : pasos;
    if (p.modo === "retiro") visibles[2] = ["listo", "🏪 Listo para retirar"];
    const idx = visibles.findIndex((x) => x[0] === p.estado);
    const horas = Object.fromEntries(p.historial.map((h) => [h.estado, h.hora.slice(11, 16)]));
    $("#timeline").innerHTML = cancelado
      ? `<li class="now cancel">❌ Pedido cancelado <small>${horas.cancelado || ""}</small></li>`
      : visibles
          .map(([k, txt], i) => `<li class="${i < idx || p.estado === "entregado" ? "done" : i === idx ? "now" : ""}">${txt} <small>${horas[k] || ""}</small></li>`)
          .join("");
    $("#segItems").innerHTML = p.items
      .map((it) => `<li><span>${it.cant}× ${esc(it.nombre)}</span><span class="muted">${esc([...it.detalle, ...(it.nota ? [`“${it.nota}”`] : [])].join(" · "))}</span></li>`)
      .join("");
  }

  // ---------- Eventos ----------
  function eventos() {
    document.addEventListener("click", (e) => {
      const t = e.target.closest("[data-abrir],[data-fav],.chip,[data-filter],[data-menos],[data-mas],[data-rapido],[data-scroll],[data-close],[data-modo],[data-tam]");
      if (!t) return;
      const d = t.dataset;
      if (d.fav) {
        const id = +d.fav;
        estado.favs.has(id) ? estado.favs.delete(id) : estado.favs.add(id);
        persistir();
        const on = estado.favs.has(id);
        t.textContent = on ? "❤️" : "🤍";
        t.setAttribute("aria-pressed", on);
        t.classList.remove("pop");
        void t.offsetWidth;
        t.classList.add("pop");
        if (estado.filtros.fav) renderMenu();
      } else if (d.abrir) abrirProducto(+d.abrir);
      else if (t.classList.contains("chip")) {
        if (estado.busqueda) buscar("", { mover: false }); // si estaba buscando, vuelve al menú completo
        const sec = $(`#cat-${d.cat}`);
        if (sec) window.scrollTo({ top: sec.getBoundingClientRect().top + window.scrollY - altoFijo() + 4, behavior: "smooth" });
      }
      else if (d.filter) {
        estado.filtros[d.filter] = !estado.filtros[d.filter];
        t.classList.toggle("active", estado.filtros[d.filter]);
        t.setAttribute("aria-pressed", estado.filtros[d.filter]);
        renderMenu();
      } else if (d.menos !== undefined) {
        const l = estado.carrito[+d.menos];
        if (--l.cant <= 0) estado.carrito.splice(+d.menos, 1);
        cambioCarrito();
      } else if (d.mas !== undefined) {
        const l = estado.carrito[+d.mas];
        l.cant = Math.min(20, l.cant + 1);
        cambioCarrito();
      } else if (d.rapido) agregarRapido(+d.rapido);
      else if (d.scroll) $("#destacados").scrollBy({ left: +d.scroll * 360, behavior: "smooth" });
      else if (d.close !== undefined) cerrarModal();
      else if (d.modo) {
        estado.modo = d.modo;
        $$(".modo-btn").forEach((b) => b.classList.toggle("active", b.dataset.modo === d.modo));
        $(".solo-delivery").hidden = d.modo === "retiro";
        persistir();
        renderCarrito();
      } else if (d.tam) {
        sel.tamano = d.tam;
        $$("#mTamanos button").forEach((b) => b.classList.toggle("active", b === t));
        actualizarPrecioModal();
      }
    });

    $("#mExtras").addEventListener("change", (e) => {
      e.target.checked ? sel.extras.add(e.target.value) : sel.extras.delete(e.target.value);
      actualizarPrecioModal();
    });
    $("#mMenos").onclick = () => { sel.cant = Math.max(1, sel.cant - 1); actualizarPrecioModal(); };
    $("#mMas").onclick = () => { sel.cant = Math.min(20, sel.cant + 1); actualizarPrecioModal(); };
    $("#mAgregar").onclick = agregarSeleccion;
    $("#modal").addEventListener("click", (e) => e.target.id === "modal" && cerrarModal());

    $("#btnCarrito").onclick = abrirCarrito;
    $("#fabCarrito").onclick = abrirCarrito;
    $("#btnSeguimiento").onclick = () => { mostrarPaso("seguimiento"); abrirCarrito(); seguirPedido(); };
    $("#cerrarCarrito").onclick = cerrarCarrito;
    $("#drawerBg").onclick = cerrarCarrito;
    $("#irCheckout").onclick = () => {
      if (estado.carrito.some((l) => !porId.get(l.id).disponible)) return toast("⚠️ Quitá los productos agotados");
      const c = JSON.parse(localStorage.getItem("brasa-cliente") || "{}");
      const f = $("#paso-checkout");
      ["nombre", "tel", "dir"].forEach((k) => { if (!f[k].value && c[k]) f[k].value = c[k]; });
      mostrarPaso("checkout");
    };
    $("#volverCarrito").onclick = () => mostrarPaso("carrito");
    $("#paso-checkout").addEventListener("submit", confirmarPedido);
    $("#nuevoPedido").onclick = () => { mostrarPaso("carrito"); cerrarCarrito(); };

    $("#aplicarCupon").onclick = async () => {
      const codigo = $("#cupon").value.trim().toUpperCase();
      if (!codigo) {
        estado.cupon = null;
        toast("Cupón quitado");
      } else {
        try {
          const c = await api("/api/cupon", { method: "POST", body: { codigo } });
          estado.cupon = { codigo, ...c };
          toast(`🎟️ ${c.texto}`);
        } catch (ex) {
          toast("❌ " + ex.message);
          return;
        }
      }
      persistir();
      renderCarrito();
    };

    // Buscador: filtra mientras escribís y te lleva a los resultados
    let debounce;
    $("#buscar").addEventListener("input", (e) => {
      clearTimeout(debounce);
      const texto = e.target.value;
      $("#limpiarBusqueda").hidden = !texto;
      debounce = setTimeout(() => {
        // solo se desplaza a los resultados al empezar a buscar, no en cada letra
        const empezo = !estado.busqueda.trim() && !!texto.trim();
        buscar(texto, { mover: empezo });
      }, 180);
    });
    // Lupa o Enter: busca, cierra el teclado del celular y muestra los resultados
    $("#formBuscar").addEventListener("submit", (e) => {
      e.preventDefault();
      clearTimeout(debounce);
      const texto = $("#buscar").value;
      if (!texto.trim()) return $("#buscar").focus();
      buscar(texto);
      $("#buscar").blur();
    });
    $("#limpiarBusqueda").onclick = () => { buscar("", { mover: false }); $("#buscar").focus(); };
    $("#menu").addEventListener("click", (e) => {
      if (e.target.closest("[data-limpiar]")) { buscar("", { mover: false }); irAlMenu(); }
      const s = e.target.closest("[data-sugerir]");
      if (s) buscar(s.dataset.sugerir);
    });
    window.addEventListener("resize", () => { medirBarras(); });
    $("#orden").onchange = (e) => { estado.orden = e.target.value; renderMenu(); };
    $("#btnTema").onclick = () => { estado.tema = estado.tema === "claro" ? "oscuro" : "claro"; aplicarTema(); persistir(); };

    document.addEventListener("keydown", (e) => {
      const tag = document.activeElement.tagName;
      if (e.key === "/" && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        $("#buscar").focus();
      }
      if (e.key === "Escape") $("#modal").hidden ? cerrarCarrito() : cerrarModal();
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && estado.pedidoActivo) seguirPedido(); });
  }

  // ---------- Inicio ----------
  async function cargarMenu(silencioso = false) {
    try {
      M = await api("/api/menu");
    } catch {
      if (!silencioso) {
        $("#menu").innerHTML = "";
        $("#errorCarga").hidden = false;
      }
      return false;
    }
    const nombreCat = Object.fromEntries(M.categorias.map((c) => [c.id, c.nombre]));
    porId = new Map(M.productos.map((p) => [p.id, {
      ...p,
      // texto donde se busca: nombre, descripción, etiquetas y categoría (así "bebida" o "postre" también encuentran)
      _busqueda: normalizar([p.nombre, p.desc, p.tags.join(" "), nombreCat[p.cat] || ""].join(" ")),
    }]));
    M.productos = [...porId.values()];
    // descartar del carrito productos que ya no existen en el menú
    estado.carrito = estado.carrito.filter((l) => porId.has(l.id));
    renderDestacados();
    renderMenu();
    renderCarrito();
    return true;
  }

  aplicarTema();
  eventos();
  $("#reintentar").onclick = () => location.reload();
  cargarMenu().then((ok) => {
    if (!ok) return;
    $("#avisoPrueba").hidden = !M.modoPrueba;
    estadoLocal();
    setInterval(estadoLocal, 60000);
    renderCategorias();
    medirBarras();
    $$(".modo-btn").forEach((b) => b.classList.toggle("active", b.dataset.modo === estado.modo));
    $(".solo-delivery").hidden = estado.modo === "retiro";
    if (estado.pedidoActivo) seguirPedido();
  });
})();
