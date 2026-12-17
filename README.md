# 🍔 Melo's

Tienda online de una hamburguesería, con un panel para el local donde llegan los pedidos en vivo.
Solo necesita **Python**: no hay que instalar nada más.

## Cómo iniciarla

En VS Code apretá **F5** y elegí "🍔 Iniciar Melo's". También podés usar la terminal:

```
python server.py
```

- Tienda: http://localhost:8000
- Panel del local: http://localhost:8000/admin.html (la clave aparece en la terminal y en `datos/config.json`)

Para hacer pedidos desde celulares conectados a la misma Wi-Fi:

```
python server.py --red
```

La terminal muestra la dirección que hay que abrir en el celular (por ejemplo `http://192.168.0.10:8000`).
La primera vez, Windows puede preguntar si permitís el acceso a la red: aceptá solo en **redes privadas**.

## Qué se puede cambiar

| Qué | Dónde |
|---|---|
| Productos, precios, tamaños, agregados, cupones, envío, horario | `menu.json` |
| Fotos | `public/img/<id>.webp` (960×720) y `public/img/<id>-sm.webp` (480×360) |
| Diseño | `public/styles.css` |
| Clave del panel | `datos/config.json`. Si la borrás, se genera una nueva. |

Los pedidos se guardan en `datos/pedidos.db` (SQLite). Para empezar de cero, cerrá el servidor y borrá ese archivo.

## Cómo funciona

- **El servidor recalcula todos los precios.** Aunque alguien modifique la página, no puede pagar menos.
  También rechaza productos agotados, cupones inválidos y datos incompletos.
- **Panel del local**:
  - pedidos en columnas (Nuevos → En preparación → Listos → En camino)
  - sonido y aviso cuando entra un pedido nuevo
  - ventas del día, ticket promedio y productos más vendidos
  - historial por fecha
  - opción para marcar productos como agotados
- **Seguimiento**: el cliente ve el estado real de su pedido, que se actualiza solo cuando el local lo cambia.
- **Optimización**:
  - fotos en WebP, en dos tamaños según la pantalla, que se cargan a medida que bajás
  - compresión gzip
  - caché larga para las imágenes
  - el carrito se actualiza sin redibujar el menú

## Publicada en internet (Render + Neon)

- **Base de datos:** PostgreSQL en [Neon](https://neon.tech). El servidor la usa cuando existe la variable `DATABASE_URL`.
  Sin esa variable, como en tu PC, usa SQLite.
- **Web:** [Render](https://render.com), configurada con `render.yaml`. Tiene HTTPS automático.

Variables de entorno en Render:

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | La cadena de conexión de Neon (`postgresql://...`) |
| `ADMIN_CLAVE` | La clave del panel. Render la genera; la ves en *Environment*. |
| `MODO_PRUEBA` | `1` muestra la franja "sitio en construcción" y evita que Google lo indexe. Poné `0` cuando el menú sea el real. |

**Para actualizar la web:** hacé los cambios, y después en la terminal:

```
git add -A
git commit -m "Describí el cambio"
git push
```

Render la vuelve a publicar sola en 1 o 2 minutos.

El plan gratis de Render "se duerme" después de 15 minutos sin visitas, y la primera carga tarda cerca de un minuto.
Para recibir pedidos reales conviene el plan Starter (US$7/mes): se cambia en Render, sin tocar el código.

Los pagos se cobran al recibir (efectivo, transferencia o tarjeta). Para cobrar online hay que integrar
una pasarela de pagos (por ejemplo Mercado Pago) con las credenciales del local.

Fotos de [Unsplash](https://unsplash.com) (licencia libre).
