"""Conexión con el panel de control (el que administra todas las webs).

Cada INTERVALO segundos la web le avisa al panel que está viva (con algunas métricas) y recibe su estado:
  - activo         todo normal
  - mantenimiento  la tienda queda cerrada al público; el panel del local y el repartidor siguen andando
  - bloqueado      la web entera queda fuera de servicio

Si el panel no responde (por ejemplo, está dormido), se mantiene el último estado conocido,
que también queda guardado en la base de datos para sobrevivir a un reinicio.

Variables de entorno: CONTROL_URL, SITIO_ID, SITIO_TOKEN (y opcional CONTROL_INTERVALO, en segundos).
Si no están, la conexión queda desactivada y la web funciona siempre.
"""
import json
import os
import threading
import time
import urllib.error
import urllib.request

import db

CONTROL_URL = os.environ.get("CONTROL_URL", "").strip().rstrip("/")
SITIO_ID = os.environ.get("SITIO_ID", "").strip()
SITIO_TOKEN = os.environ.get("SITIO_TOKEN", "").strip()
# 30 min por defecto: así el panel (en plan gratis) puede "dormirse" entre consultas y no gasta horas de más.
# Además la web consulta apenas arranca, así que al despertarse aplica enseguida el estado actual.
INTERVALO = max(10, int(os.environ.get("CONTROL_INTERVALO", "1800") or 1800))
ACTIVO = bool(CONTROL_URL and SITIO_ID and SITIO_TOKEN)
VERSION = "melos-1.4"

estado = {"estado": "activo", "mensaje": "", "verificado": None}
_lock = threading.Lock()


def _guardar():
    with db.transaccion() as c:
        c.q("""INSERT INTO ajustes (clave, valor) VALUES ('control_estado', ?)
               ON CONFLICT (clave) DO UPDATE SET valor = excluded.valor""", (json.dumps(estado),))


def _cargar_guardado():
    try:
        with db.transaccion() as c:
            r = c.uno("SELECT valor FROM ajustes WHERE clave = 'control_estado'")
        if r:
            estado.update(json.loads(r["valor"]))
    except Exception as e:  # noqa: BLE001
        print("Control: no se pudo leer el estado guardado:", repr(e), flush=True)


def consultar(metricas=None):
    """Pregunta el estado al panel. Devuelve True si pudo hablar con él."""
    cuerpo = json.dumps({"version": VERSION, "metricas": metricas or {}}).encode()
    req = urllib.request.Request(
        CONTROL_URL + "/api/sitio/estado", data=cuerpo, method="POST",
        headers={"Content-Type": "application/json", "X-Sitio-Id": SITIO_ID, "X-Sitio-Token": SITIO_TOKEN,
                 "User-Agent": "sitio-cliente/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as r:  # 90 s: el panel gratis puede tardar en despertar
            d = json.loads(r.read())
    except urllib.error.HTTPError as e:
        print(f"Control: el panel respondió {e.code} (¿SITIO_ID o SITIO_TOKEN incorrectos?)", flush=True)
        return False
    except Exception as e:  # noqa: BLE001
        print("Control: panel sin respuesta, se mantiene el último estado:", repr(e), flush=True)
        return False
    nuevo = d.get("estado") if d.get("estado") in ("activo", "mantenimiento", "bloqueado") else "activo"
    with _lock:
        cambio = nuevo != estado["estado"]
        estado.update({"estado": nuevo, "mensaje": str(d.get("mensaje") or "")[:300], "verificado": time.time()})
    if cambio:
        print(f"Control: estado ahora = {nuevo}", flush=True)
    try:
        _guardar()
    except Exception as e:  # noqa: BLE001
        print("Control: no se pudo guardar el estado:", repr(e), flush=True)
    return True


def iniciar(obtener_metricas):
    """Arranca la consulta periódica en segundo plano (no demora el arranque de la web)."""
    if not ACTIVO:
        print("Control: desactivado (faltan CONTROL_URL / SITIO_ID / SITIO_TOKEN)", flush=True)
        return
    _cargar_guardado()
    print(f"Control: conectado a {CONTROL_URL} como '{SITIO_ID}' · cada {INTERVALO // 60} min · estado guardado: {estado['estado']}", flush=True)

    def bucle():
        while True:
            try:
                consultar(obtener_metricas())
            except Exception as e:  # noqa: BLE001
                print("Control: error inesperado:", repr(e), flush=True)
            time.sleep(INTERVALO)

    threading.Thread(target=bucle, name="control", daemon=True).start()
