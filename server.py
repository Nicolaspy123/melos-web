"""Servidor de Melo's.

Sirve la web (carpeta public/), guarda los pedidos en una base de datos y expone una API JSON
para la tienda y para el panel del local (/admin.html).

Base de datos:
  - En internet: PostgreSQL (variable de entorno DATABASE_URL, por ejemplo de Neon).
  - En tu PC, sin configurar nada: SQLite en datos/pedidos.db.

Variables de entorno (en el hosting):
  DATABASE_URL   cadena de conexión de PostgreSQL
  ADMIN_CLAVE    clave del panel del local (obligatoria en internet)
  REPARTIDOR_CLAVE  clave de la pantalla del repartidor (/repartidor.html)
  CONTROL_URL, SITIO_ID, SITIO_TOKEN  conexión con tu panel de control (bloqueo / mantenimiento)
  MODO_PRUEBA    "1" muestra el aviso de sitio en construcción y evita que Google lo indexe
  PORT           puerto (lo pone el hosting automáticamente)
  RENDER         la define Render; en otro hosting, definí EN_HOSTING=1

Uso local:
    python server.py            # solo en esta PC  -> http://localhost:8000
    python server.py --red      # también desde celulares en la misma Wi-Fi
"""
import argparse
import gzip
import hmac
import json
import mimetypes
import os
import re
import secrets
import socket
import threading
import time
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

import control
import db

BASE = Path(__file__).resolve().parent
PUBLIC = BASE / "public"
MENU_PATH = BASE / "menu.json"
CONFIG_PATH = BASE / "datos" / "config.json"

AR = timezone(timedelta(hours=-3))  # Argentina no usa horario de verano
ESTADOS = ["recibido", "preparando", "listo", "en_camino", "entregado", "cancelado"]
MAX_BODY = 32 * 1024
TEXTO_COMPRIMIBLE = {".html", ".css", ".js", ".json", ".svg", ".webmanifest", ".txt"}
EN_HOSTING = bool(os.environ.get("RENDER") or os.environ.get("EN_HOSTING"))  # Render define RENDER=true
MODO_PRUEBA = os.environ.get("MODO_PRUEBA", "").lower() in ("1", "true", "si", "sí")

CSP = "; ".join([
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    "frame-src https://www.openstreetmap.org",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
])

mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/manifest+json", ".webmanifest")


# ---------------------------------------------------------------- utilidades
def ahora():
    return datetime.now(AR).isoformat(timespec="seconds")


_menu_cache = {"mtime": None, "datos": None}


def cargar_menu():
    """Lee menu.json (con caché: solo se relee si el archivo cambió)."""
    mtime = MENU_PATH.stat().st_mtime_ns
    if _menu_cache["mtime"] != mtime:
        with open(MENU_PATH, encoding="utf-8") as f:
            _menu_cache["datos"] = json.load(f)
        _menu_cache["mtime"] = mtime
    return json.loads(json.dumps(_menu_cache["datos"]))  # copia, para no modificar la caché


def cargar_claves():
    """Claves del panel del local y de la pantalla del repartidor.

    En el hosting salen de las variables ADMIN_CLAVE y REPARTIDOR_CLAVE.
    En la PC se generan solas y se guardan en datos/config.json.
    """
    claves = {"admin": os.environ.get("ADMIN_CLAVE", "").strip(),
              "repartidor": os.environ.get("REPARTIDOR_CLAVE", "").strip()}
    if EN_HOSTING:
        if not claves["admin"]:
            raise SystemExit("Falta la variable de entorno ADMIN_CLAVE (la clave del panel).")
        return claves, "variables de entorno"
    CONFIG_PATH.parent.mkdir(exist_ok=True)
    cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8")) if CONFIG_PATH.exists() else {}
    cambio = False
    for k in ("admin", "repartidor"):
        if not cfg.get(f"{k}_clave"):
            cfg[f"{k}_clave"] = secrets.token_urlsafe(9)
            cambio = True
        claves[k] = claves[k] or cfg[f"{k}_clave"]
    if cambio:
        CONFIG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    return claves, "datos/config.json"


class Limitador:
    """Límite simple de intentos por IP dentro de una ventana de tiempo (en memoria)."""

    def __init__(self, maximo, ventana_seg):
        self.maximo, self.ventana = maximo, ventana_seg
        self.hits, self.lock = {}, threading.Lock()

    def permitir(self, clave):
        t = time.monotonic()
        with self.lock:
            if len(self.hits) > 10000:
                self.hits.clear()
            lista = [x for x in self.hits.get(clave, []) if t - x < self.ventana]
            ok = len(lista) < self.maximo
            if ok:
                lista.append(t)
            self.hits[clave] = lista
            return ok

    def agotado(self, clave):
        t = time.monotonic()
        with self.lock:
            return sum(1 for x in self.hits.get(clave, []) if t - x < self.ventana) >= self.maximo


LIM_PEDIDOS = Limitador(8, 600)       # 8 pedidos cada 10 min por IP
LIM_CUPONES = Limitador(30, 600)
LIM_ADMIN_FALLOS = Limitador(10, 900)  # 10 claves erróneas cada 15 min por IP


def agotados(c):
    return {r["producto_id"] for r in c.q("SELECT producto_id FROM disponibilidad WHERE disponible = 0")}


def texto(v, maximo, obligatorio=False, campo=""):
    v = str(v or "").strip()
    if obligatorio and not v:
        raise ValueError(f"Falta {campo}")
    return v[:maximo]


def calcular_pedido(menu, cuerpo, no_disponibles):
    """Valida el pedido y recalcula todos los precios en el servidor (nunca se confía en el navegador)."""
    productos = {p["id"]: p for p in menu["productos"]}
    items_in = cuerpo.get("items")
    if not isinstance(items_in, list) or not items_in:
        raise ValueError("El pedido está vacío")
    if len(items_in) > 40:
        raise ValueError("Demasiados productos distintos")

    items, subtotal = [], 0
    for it in items_in:
        if not isinstance(it, dict):
            raise ValueError("Producto inválido")
        p = productos.get(it.get("id"))
        if not p:
            raise ValueError("Producto inexistente")
        if p["id"] in no_disponibles:
            raise ValueError(f"{p['nombre']} está agotado en este momento")
        cant = it.get("cant")
        if not isinstance(cant, int) or isinstance(cant, bool) or not 1 <= cant <= 20:
            raise ValueError("Cantidad inválida")
        unit = p["precio"]
        detalle = []
        tamanos = menu["tamanos"].get(p["cat"], [])
        if tamanos:
            t = next((t for t in tamanos if t["id"] == it.get("tamano")), None)
            if not t:
                raise ValueError(f"Tamaño inválido para {p['nombre']}")
            unit += t["extra"]
            detalle.append(t["nombre"])
        extras_validos = {e["id"]: e for e in menu["extras"].get(p["cat"], [])}
        extras = it.get("extras") or []
        if not isinstance(extras, list) or not all(isinstance(e, str) for e in extras) or len(set(extras)) != len(extras):
            raise ValueError("Agregados inválidos")
        for eid in extras:
            e = extras_validos.get(eid)
            if not e:
                raise ValueError(f"Agregado inválido para {p['nombre']}")
            unit += e["precio"]
            detalle.append("+ " + e["nombre"])
        nota = texto(it.get("nota"), 140)
        items.append({"id": p["id"], "nombre": p["nombre"], "cant": cant, "unit": unit,
                      "detalle": detalle, "nota": nota, "tamano": it.get("tamano"), "extras": extras})
        subtotal += unit * cant

    descuento = 0
    codigo = texto(cuerpo.get("cupon"), 20).upper() or None
    if codigo:
        c = menu["cupones"].get(codigo)
        if not c:
            raise ValueError("Cupón inválido")
        descuento = round(subtotal * c["valor"] / 100) if c["tipo"] == "porcentaje" else min(c["valor"], subtotal)

    modo = cuerpo.get("modo")
    if modo not in ("delivery", "retiro"):
        raise ValueError("Modo de entrega inválido")
    envio = 0 if modo == "retiro" or subtotal >= menu["envioGratisDesde"] else menu["envio"]

    cliente = cuerpo.get("cliente") or {}
    if not isinstance(cliente, dict):
        raise ValueError("Datos del cliente inválidos")
    nombre = texto(cliente.get("nombre"), 60, True, "el nombre")
    tel = texto(cliente.get("tel"), 30, True, "el teléfono")
    if len(re.sub(r"\D", "", tel)) < 8:
        raise ValueError("Teléfono inválido")
    direccion = texto(cliente.get("dir"), 120, modo == "delivery", "la dirección")
    pago = cuerpo.get("pago")
    if pago not in ("efectivo", "transferencia", "tarjeta"):
        raise ValueError("Forma de pago inválida")

    return {
        "items": items, "subtotal": subtotal, "descuento": descuento, "envio": envio,
        "total": subtotal - descuento + envio, "cupon": codigo if descuento else None,
        "modo": modo, "nombre": nombre, "tel": tel, "dir": direccion if modo == "delivery" else "",
        "pago": pago, "notas": texto(cuerpo.get("notas"), 200),
    }


def metricas_del_dia():
    """Resumen que se le informa al panel de control (pedidos y ventas de hoy)."""
    with db.transaccion() as c:
        filas = c.q("SELECT total FROM pedidos WHERE creado LIKE ? AND estado <> 'cancelado'",
                    (datetime.now(AR).strftime("%Y-%m-%d") + "%",))
    return {"pedidosHoy": len(filas), "ventasHoy": sum(f["total"] for f in filas)}


# Qué sigue funcionando cuando el panel de control pone la web en mantenimiento o la bloquea
SIEMPRE_PERMITIDO = ("/api/salud", "/robots.txt")
PERMITIDO_EN_MANTENIMIENTO = ("/admin", "/repartidor", "/api/admin/", "/api/repartidor/", "/styles.css", "/icono.svg", "/img/")


def pagina_fuera_de_servicio(mensaje, marca):
    from html import escape
    return f"""<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>{escape(marca)}</title>
<style>body{{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0f0d0b;color:#f6efe7;
font-family:"Segoe UI",system-ui,sans-serif;text-align:center}}.c{{max-width:440px}}.i{{font-size:3.2rem}}
h1{{font-size:1.5rem;margin:12px 0 8px}}p{{color:#a89c8e;line-height:1.5}}</style></head>
<body><div class="c"><div class="i">🕒</div><h1>{escape(marca)}</h1><p>{escape(mensaje)}</p></div></body></html>"""


def fila_a_pedido(r, privado=False):
    d = {
        "codigo": r["codigo"], "creado": r["creado"], "actualizado": r["actualizado"],
        "estado": r["estado"], "historial": json.loads(r["historial"]), "modo": r["modo"],
        "items": json.loads(r["items"]), "subtotal": r["subtotal"], "descuento": r["descuento"],
        "envio": r["envio"], "total": r["total"], "pago": r["pago"], "nombre": r["nombre"],
    }
    if privado:
        d.update({"id": r["id"], "tel": r["tel"], "dir": r["dir"], "notas": r["notas"], "cupon": r["cupon"]})
    return d


# ---------------------------------------------------------------- servidor
class Handler(SimpleHTTPRequestHandler):
    server_version = "Melos/1.0"
    sys_version = ""

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(PUBLIC), **kw)

    def log_message(self, fmt, *args):  # logs cortos: solo la API
        if self.path.startswith("/api/"):
            print(f"[{datetime.now(AR):%H:%M:%S}] {self.command} {self.path.split('?')[0]} -> {args[1] if len(args) > 1 else ''}", flush=True)

    def ip(self):
        if EN_HOSTING:  # detrás del proxy del hosting: la última IP la agrega el proxy y es confiable
            xff = self.headers.get("X-Forwarded-For", "")
            if xff:
                return xff.split(",")[-1].strip()
        return self.client_address[0]

    # --- respuestas
    def enviar_json(self, datos, estado=200):
        cuerpo = json.dumps(datos, ensure_ascii=False).encode("utf-8")
        self.send_response(estado)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        if "gzip" in self.headers.get("Accept-Encoding", "") and len(cuerpo) > 1024:
            cuerpo = gzip.compress(cuerpo, 6)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(cuerpo)))
        self.end_headers()
        self.wfile.write(cuerpo)

    def error_json(self, msg, estado=400):
        self.enviar_json({"error": msg}, estado)

    def leer_json(self):
        largo = int(self.headers.get("Content-Length") or 0)
        if largo > MAX_BODY:
            raise ValueError("Pedido demasiado grande")
        try:
            datos = json.loads(self.rfile.read(largo) or b"{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise ValueError("JSON inválido")
        if not isinstance(datos, dict):
            raise ValueError("JSON inválido")
        return datos

    def fuera_de_servicio(self, ruta):
        """Si el panel de control bloqueó la web (o la puso en mantenimiento), responde y devuelve True."""
        est = control.estado["estado"]
        if est == "activo" or ruta.startswith(SIEMPRE_PERMITIDO):
            return False
        if est == "mantenimiento" and ruta.startswith(PERMITIDO_EN_MANTENIMIENTO):
            return False
        mensaje = control.estado["mensaje"] or "Este sitio no está disponible por el momento."
        if ruta.startswith("/api/"):
            self.error_json(mensaje, 503)
            return True
        try:
            marca = cargar_menu().get("marca", "")
        except Exception:  # noqa: BLE001
            marca = ""
        cuerpo = pagina_fuera_de_servicio(mensaje, marca).encode()
        self.send_response(503)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Retry-After", "600")
        self.send_header("Content-Length", str(len(cuerpo)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(cuerpo)
        return True

    def verificar(self, rol="admin"):
        """Devuelve True si la clave del rol ('admin' o 'repartidor') es correcta. Si no, ya respondió con un error."""
        ip = self.ip()
        if LIM_ADMIN_FALLOS.agotado(ip):  # bloqueada por muchos intentos fallidos: ni siquiera se compara la clave
            self.error_json("Demasiados intentos. Probá de nuevo en unos minutos.", 429)
            return False
        esperada = self.server.claves.get(rol, "")
        if not esperada:
            self.error_json("La pantalla del repartidor no está configurada (falta REPARTIDOR_CLAVE).", 503)
            return False
        clave = self.headers.get("X-Admin-Clave" if rol == "admin" else "X-Repartidor-Clave", "")
        if hmac.compare_digest(clave.encode(), esperada.encode()):
            return True
        LIM_ADMIN_FALLOS.permitir(ip)  # registra el fallo
        self.error_json("Clave incorrecta", 401)
        return False

    def verificar_admin(self):
        return self.verificar("admin")

    def cambiar_estado(self, codigo, nuevo, por, permitidos_desde=None, solo_delivery=False):
        """Cambia el estado de un pedido y lo anota en el historial. Devuelve un mensaje de error o None."""
        with db.transaccion() as c:
            r = c.uno("SELECT historial, estado, modo FROM pedidos WHERE codigo = ?", (codigo,))
            if not r:
                return "Pedido no encontrado"
            if solo_delivery and r["modo"] != "delivery":
                return "Ese pedido no es de delivery"
            if permitidos_desde and r["estado"] not in permitidos_desde:
                return f"El pedido ya está en estado «{r['estado']}»"
            hist = json.loads(r["historial"])
            t = ahora()
            hist.append({"estado": nuevo, "hora": t, "por": por})
            c.q("UPDATE pedidos SET estado = ?, historial = ?, actualizado = ? WHERE codigo = ?",
                (nuevo, json.dumps(hist), t, codigo))
        return None

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        if self.headers.get("X-Forwarded-Proto") == "https":
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        if MODO_PRUEBA:
            self.send_header("X-Robots-Tag", "noindex, nofollow")
        super().end_headers()

    # --- archivos estáticos con caché y gzip
    def servir_estatico(self, ruta):
        if ruta == "/":
            ruta = "/index.html"
        archivo = (PUBLIC / ruta.lstrip("/")).resolve()
        if PUBLIC not in archivo.parents or not archivo.is_file():
            return self.error_404()
        ext = archivo.suffix.lower()
        stat = archivo.stat()
        etag = f'"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
        if self.headers.get("If-None-Match") == etag:
            self.send_response(HTTPStatus.NOT_MODIFIED)
            self.send_header("ETag", etag)
            self.end_headers()
            return
        datos = archivo.read_bytes()
        self.send_response(200)
        tipo = mimetypes.guess_type(archivo.name)[0] or "application/octet-stream"
        if tipo.startswith("text/") or ext in (".js", ".json", ".svg", ".webmanifest"):
            tipo += "; charset=utf-8"
        self.send_header("Content-Type", tipo)
        self.send_header("ETag", etag)
        # imágenes: caché larga; html/css/js: revalidar siempre (ETag) para ver los cambios al instante
        self.send_header("Cache-Control", "public, max-age=2592000, immutable" if ruta.startswith("/img/") else "no-cache")
        if ext in TEXTO_COMPRIMIBLE and "gzip" in self.headers.get("Accept-Encoding", ""):
            datos = gzip.compress(datos, 6)
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(datos)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(datos)

    def error_404(self):
        cuerpo = "<!doctype html><meta charset=utf-8><title>No encontrado</title><p style='font-family:sans-serif;padding:40px'>Página no encontrada. <a href='/'>Volver al menú</a></p>".encode()
        self.send_response(404)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(cuerpo)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(cuerpo)

    def robots(self):
        txt = ("User-agent: *\nDisallow: /\n" if MODO_PRUEBA else "User-agent: *\nDisallow: /admin.html\nDisallow: /repartidor.html\nDisallow: /api/\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(txt)))
        self.end_headers()
        self.wfile.write(txt)

    # --- rutas
    def do_GET(self):
        url = urlparse(self.path)
        ruta = url.path
        if self.fuera_de_servicio(ruta):
            return
        try:
            if ruta == "/robots.txt":
                return self.robots()

            if ruta == "/api/salud":
                with db.transaccion() as c:
                    c.q("SELECT 1")
                return self.enviar_json({"ok": True, "db": db.MOTOR})

            if ruta == "/api/menu":
                menu = cargar_menu()
                with db.transaccion() as c:
                    fuera = agotados(c)
                for p in menu["productos"]:
                    p["disponible"] = p["id"] not in fuera
                menu.pop("cupones", None)  # los códigos no se publican
                menu["modoPrueba"] = MODO_PRUEBA
                return self.enviar_json(menu)

            m = re.fullmatch(r"/api/pedidos/([A-Z0-9]{4,8})", ruta)
            if m:
                token = parse_qs(url.query).get("t", [""])[0]
                with db.transaccion() as c:
                    r = c.uno("SELECT * FROM pedidos WHERE codigo = ?", (m.group(1),))
                if not r or not hmac.compare_digest(r["token"], token):
                    return self.error_json("Pedido no encontrado", 404)
                return self.enviar_json(fila_a_pedido(r))

            if ruta == "/api/repartidor/pedidos":
                if not self.verificar("repartidor"):
                    return
                desde = (datetime.now(AR) - timedelta(hours=36)).isoformat(timespec="seconds")
                with db.transaccion() as c:
                    filas = c.q("""SELECT * FROM pedidos WHERE modo = 'delivery' AND estado IN ('listo', 'en_camino')
                                   AND creado >= ? ORDER BY id""", (desde,))
                    entregados = c.q("""SELECT * FROM pedidos WHERE modo = 'delivery' AND estado = 'entregado'
                                        AND actualizado >= ? ORDER BY actualizado DESC LIMIT 10""",
                                     (datetime.now(AR).strftime("%Y-%m-%d"),))
                campos = ("codigo", "creado", "estado", "historial", "items", "total", "pago", "nombre", "tel", "dir", "notas")
                return self.enviar_json({
                    "pedidos": [{k: v for k, v in fila_a_pedido(r, privado=True).items() if k in campos} for r in filas],
                    "entregadosHoy": [{"codigo": r["codigo"], "nombre": r["nombre"], "dir": r["dir"], "total": r["total"],
                                       "hora": r["actualizado"][11:16]} for r in entregados],
                })

            if ruta.startswith("/api/admin/"):
                if not self.verificar_admin():
                    return
                if ruta == "/api/admin/pedidos":
                    q = parse_qs(url.query)
                    dia = q.get("dia", [datetime.now(AR).strftime("%Y-%m-%d")])[0]
                    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", dia):
                        return self.error_json("Fecha inválida")
                    with db.transaccion() as c:
                        filas = c.q("SELECT * FROM pedidos WHERE creado LIKE ? ORDER BY id DESC", (dia + "%",))
                    pedidos = [fila_a_pedido(r, privado=True) for r in filas]
                    validos = [p for p in pedidos if p["estado"] != "cancelado"]
                    top = {}
                    for p in validos:
                        for it in p["items"]:
                            top[it["nombre"]] = top.get(it["nombre"], 0) + it["cant"]
                    resumen = {
                        "pedidos": len(validos),
                        "ventas": sum(p["total"] for p in validos),
                        "ticket": round(sum(p["total"] for p in validos) / len(validos)) if validos else 0,
                        "activos": sum(1 for p in pedidos if p["estado"] not in ("entregado", "cancelado")),
                        "top": sorted(top.items(), key=lambda x: -x[1])[:5],
                    }
                    return self.enviar_json({"pedidos": pedidos, "resumen": resumen, "hoy": datetime.now(AR).strftime("%Y-%m-%d")})
                return self.error_json("No existe", 404)

            if ruta.startswith("/api/"):
                return self.error_json("No existe", 404)
            return self.servir_estatico(ruta)
        except Exception as e:  # noqa: BLE001
            print("ERROR:", repr(e), flush=True)
            return self.error_json("Error interno del servidor", 500)

    def do_HEAD(self):
        ruta = urlparse(self.path).path
        if self.fuera_de_servicio(ruta):
            return
        return self.servir_estatico(ruta)

    def do_POST(self):
        ruta = urlparse(self.path).path
        if self.fuera_de_servicio(ruta):
            return
        try:
            cuerpo = self.leer_json()

            if ruta == "/api/cupon":
                if not LIM_CUPONES.permitir(self.ip()):
                    return self.error_json("Demasiados intentos. Esperá unos minutos.", 429)
                c = cargar_menu()["cupones"].get(texto(cuerpo.get("codigo"), 20).upper())
                return self.enviar_json(c) if c else self.error_json("Cupón inválido", 404)

            if ruta == "/api/pedidos":
                if not LIM_PEDIDOS.permitir(self.ip()):
                    return self.error_json("Hiciste muchos pedidos seguidos. Esperá unos minutos o llamá al local.", 429)
                menu = cargar_menu()
                with db.transaccion() as c:
                    p = calcular_pedido(menu, cuerpo, agotados(c))
                    codigo = None
                    while not codigo or c.uno("SELECT 1 AS x FROM pedidos WHERE codigo = ?", (codigo,)):
                        codigo = "".join(secrets.choice("ABCDEFGHJKLMNPQRSTUVWXYZ23456789") for _ in range(5))
                    token = secrets.token_urlsafe(16)
                    t = ahora()
                    c.q(
                        """INSERT INTO pedidos (codigo, token, creado, actualizado, estado, historial, modo, nombre, tel, dir,
                           pago, notas, cupon, items, subtotal, descuento, envio, total)
                           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        (codigo, token, t, t, "recibido", json.dumps([{"estado": "recibido", "hora": t}]), p["modo"],
                         p["nombre"], p["tel"], p["dir"], p["pago"], p["notas"], p["cupon"],
                         json.dumps(p["items"], ensure_ascii=False), p["subtotal"], p["descuento"], p["envio"], p["total"]),
                    )
                print(f"NUEVO PEDIDO {codigo} · {p['nombre']} · ${p['total']:,}".replace(",", "."), flush=True)
                return self.enviar_json({"codigo": codigo, "token": token, "total": p["total"]}, 201)

            if ruta == "/api/admin/login":
                if self.verificar_admin():
                    self.enviar_json({"ok": True})
                return

            m = re.fullmatch(r"/api/admin/pedidos/([A-Z0-9]{4,8})/estado", ruta)
            if m:
                if not self.verificar_admin():
                    return
                nuevo = cuerpo.get("estado")
                if nuevo not in ESTADOS:
                    return self.error_json("Estado inválido")
                err = self.cambiar_estado(m.group(1), nuevo, "local")
                return self.error_json(err, 404) if err else self.enviar_json({"ok": True})

            # --- pantalla del repartidor: solo puede llevar y entregar pedidos de delivery
            if ruta == "/api/repartidor/login":
                if self.verificar("repartidor"):
                    self.enviar_json({"ok": True})
                return

            m = re.fullmatch(r"/api/repartidor/pedidos/([A-Z0-9]{4,8})/(llevar|entregado)", ruta)
            if m:
                if not self.verificar("repartidor"):
                    return
                if m.group(2) == "llevar":
                    err = self.cambiar_estado(m.group(1), "en_camino", "repartidor", ("listo",), solo_delivery=True)
                else:
                    err = self.cambiar_estado(m.group(1), "entregado", "repartidor", ("en_camino",), solo_delivery=True)
                if err:
                    print(f"Repartidor: {m.group(1)} -> {err}", flush=True)
                    return self.error_json(err, 409)
                print(f"Repartidor: pedido {m.group(1)} -> {m.group(2)}", flush=True)
                return self.enviar_json({"ok": True})

            m = re.fullmatch(r"/api/admin/productos/(\d+)", ruta)
            if m:
                if not self.verificar_admin():
                    return
                with db.transaccion() as c:
                    c.q("""INSERT INTO disponibilidad (producto_id, disponible) VALUES (?, ?)
                           ON CONFLICT (producto_id) DO UPDATE SET disponible = excluded.disponible""",
                        (int(m.group(1)), 1 if cuerpo.get("disponible") else 0))
                return self.enviar_json({"ok": True})

            return self.error_json("No existe", 404)
        except ValueError as e:
            return self.error_json(str(e), 400)
        except Exception as e:  # noqa: BLE001
            print("ERROR:", repr(e), flush=True)
            return self.error_json("Error interno del servidor", 500)


def ip_local():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
    except OSError:
        return "TU-IP"


def main():
    ap = argparse.ArgumentParser(description="Servidor de Melo's")
    ap.add_argument("--puerto", type=int, default=int(os.environ.get("PORT", 8000)))
    ap.add_argument("--red", action="store_true", help="aceptar conexiones de otros dispositivos de la red")
    args = ap.parse_args()

    db.iniciar()
    control.iniciar(metricas_del_dia)
    claves, origen = cargar_claves()
    host = "0.0.0.0" if (args.red or EN_HOSTING) else "127.0.0.1"
    srv = ThreadingHTTPServer((host, args.puerto), Handler)
    srv.claves = claves
    srv.daemon_threads = True

    print("-" * 56)
    print("  Melo's funcionando")
    print(f"  Base de datos: {db.MOTOR}{'  (MODO PRUEBA activo)' if MODO_PRUEBA else ''}")
    if EN_HOSTING:
        print(f"  Escuchando en el puerto {args.puerto} · claves: {origen}")
        if not claves["repartidor"]:
            print("  AVISO: falta REPARTIDOR_CLAVE: la pantalla del repartidor está desactivada")
    else:
        print(f"  Tienda:        http://localhost:{args.puerto}")
        print(f"  Panel local:   http://localhost:{args.puerto}/admin.html")
        print(f"  Repartidor:    http://localhost:{args.puerto}/repartidor.html")
        print(f"  Clave panel:   {claves['admin']}   ({origen})")
        print(f"  Clave reparto: {claves['repartidor']}")
        if args.red:
            print(f"  Desde el cel:  http://{ip_local()}:{args.puerto}")
        print("  Ctrl+C para detener")
    print("-" * 56, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.")


if __name__ == "__main__":
    main()
