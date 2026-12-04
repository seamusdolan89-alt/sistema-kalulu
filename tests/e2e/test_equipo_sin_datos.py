"""
tests/e2e/test_equipo_sin_datos.py — Un equipo que arranca con la base vacía (nuevo, o que
perdió sus datos, como el POS del local el 3/12/2026).

1. Nada de lo que trae de fábrica queda pendiente de subir (pisaría la nube).
2. El login avisa que faltan los datos, también en el POS, y trae los usuarios reales.
3. Si la descarga del historial se corta, se retoma en el próximo arranque, sin inventar
   saldos iniciales de stock con datos a medias.
4. Pide almacenamiento persistente al navegador.

Correr (con `python -m http.server 8765 --bind 127.0.0.1` levantado):

    python tests/e2e/test_equipo_sin_datos.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, BASE_URL
from sync_sim import FirestoreFalso, INSTALAR_FIRESTORE_FALSO_JS

PENDIENTES_JS = """() => SGA_DB.query("SELECT name FROM sqlite_master WHERE type='table'")
  .filter(t => SGA_DB.query(`PRAGMA table_info("${t.name}")`).some(c => c.name === 'sync_status'))
  .map(t => [t.name, SGA_DB.query(`SELECT COUNT(*) n FROM "${t.name}" WHERE sync_status='pending'`)[0].n])
  .filter(x => x[1] > 0)"""

# Cuenta los pedidos de persistencia desde antes de que cargue db.js
ESPIA_PERSIST = """
  window.__persist = 0;
  if (navigator.storage) navigator.storage.persist = async () => { window.__persist++; return true; };
"""

# Conecta la nube falsa apenas existe SGA_Sync (antes del pre-login, que corre solo)
NUBE_AL_CARGAR = """
  let _sync;
  Object.defineProperty(window, 'SGA_Sync', {
    configurable: true,
    get() { return _sync; },
    set(obj) {
      _sync = obj;
      const conectar = %s;
      conectar();
      obj.initialize = async () => conectar();   // si no, la reemplaza por el Firestore real
    },
  });
""" % INSTALAR_FIRESTORE_FALSO_JS


def run():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)

        # ── 1) Base nueva en el POS, sin internet ─────────────────────────────
        ctx = browser.new_context()
        ctx.route("**/*", block_firebase)
        ctx.add_init_script(ESPIA_PERSIST)
        page = ctx.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.goto(f"{BASE_URL}/views/login.html")
        page.wait_for_load_state("networkidle")
        page.wait_for_selector("#aviso-sin-datos", state="visible", timeout=15000)
        page.wait_for_function("() => document.getElementById('aviso-estado').textContent.length > 0", timeout=40000)
        assert "No se pudo conectar" in page.inner_text("#aviso-estado"), page.inner_text("#aviso-estado")
        assert page.is_enabled("#login-btn")
        assert page.evaluate("() => window.__persist") >= 1, "no pidió almacenamiento persistente"
        assert page.evaluate(PENDIENTES_JS) == [], page.evaluate(PENDIENTES_JS)
        assert page.evaluate("() => SGA_DB.baseNacidaVacia()")
        print("OK - POS vacío: avisa, pide persistencia y no deja nada de fábrica por subir")

        page.reload()
        page.wait_for_load_state("networkidle")
        page.wait_for_selector("#aviso-sin-datos", state="visible", timeout=15000)
        assert page.evaluate("() => SGA_DB.baseNacidaVacia()"), "la marca no sobrevivió a la recarga"
        assert page.evaluate(PENDIENTES_JS) == [], page.evaluate(PENDIENTES_JS)
        print("OK - tras recargar sigue sin nada pendiente y recuerda que nació vacío")
        assert not errores, errores
        ctx.close()

        # ── 2) Base nueva en el POS, con nube: vuelven los usuarios reales ────
        nube = FirestoreFalso()
        for uid, usuario in (("u-duenio", "seamus"), ("u-caja", "empleada")):
            nube.cols.setdefault("usuarios", {})[uid] = {
                "id": uid, "nombre": usuario, "username": usuario, "rol": "admin", "sucursal_id": "1",
                "activo": 1, "password_hash": "x", "updated_at": "2026-12-01T10:00:00.000Z",
            }
        nube.cols["productos"] = {"p1": {"id": "p1", "nombre": "Cebolla", "precio_venta": 100, "costo": 50,
                                         "activo": 1, "updated_at": "2026-12-01T10:00:00.000Z"}}
        nube.cols["stock"] = {"p1_1": {"producto_id": "p1", "sucursal_id": "1", "cantidad": 9,
                                       "updated_at": "2026-12-01T10:00:00.000Z"}}
        ctx = browser.new_context()
        ctx.route("**/*", block_firebase)
        ctx.expose_function("__fsOp", nube.manejar)
        ctx.add_init_script(NUBE_AL_CARGAR)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.goto(f"{BASE_URL}/views/login.html")
        page.wait_for_load_state("networkidle")
        page.wait_for_function("() => document.getElementById('aviso-estado').textContent.includes('recuperados')",
                               timeout=30000)
        nombres = sorted(u["username"] for u in page.evaluate("() => SGA_DB.query('SELECT username FROM usuarios')"))
        assert nombres == ["empleada", "seamus"], f"debían quedar solo los usuarios reales: {nombres}"
        assert not nube.escrituras, f"el pre-login no puede subir nada: {nube.escrituras}"
        print("OK - llegan los usuarios reales, se va el admin de fábrica y no se sube nada")

        # ── 3) Descarga cortada: se retoma y no inventa saldos iniciales ──────
        page.evaluate("""async () => {
          await SGA_DB.marcarHistorialPendiente(true);   // arrancó la primera descarga...
          SGA_DB.run("INSERT INTO productos (id,nombre,precio_venta,costo,activo,sync_status,updated_at) VALUES ('p1','Cebolla',100,50,1,'synced','x')");
          SGA_DB.run("INSERT INTO stock (producto_id,sucursal_id,cantidad,sync_status,updated_at) VALUES ('p1','1',9,'synced','x')");
          await SGA_DB.flush();                          // ...y se cerró antes de bajar los movimientos
        }""")
        page.reload()
        page.wait_for_load_state("networkidle")
        page.wait_for_function("() => window.SGA_DB && SGA_DB.isInitialized()", timeout=15000)
        assert page.evaluate("() => SGA_DB.historialPendiente()")
        n = page.evaluate("() => SGA_DB.query('SELECT COUNT(*) n FROM stock_movimientos')[0].n")
        assert n == 0, f"creó {n} saldos iniciales sobre una descarga a medias"
        print("OK - recargar a mitad de la descarga no genera saldos iniciales")

        nube.cols["stock_movimientos"] = {"m1": {
            "id": "m1", "producto_id": "p1", "sucursal_id": "1", "delta": 7, "tipo": "compra",
            "fecha": "2026-12-01T10:00:00.000Z", "updated_at": "2026-12-01T10:00:00.000Z"}}
        page.evaluate("""async () => {
          SGA_DB.run("UPDATE usuarios SET password_hash = ? WHERE username = 'seamus'",
            [Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('clave'))))
              .map(b => b.toString(16).padStart(2, '0')).join('')]);
          await SGA_DB.flush();
        }""")
        page.fill("#username", "seamus")
        page.fill("#password", "clave")
        page.click("#login-btn")
        page.wait_for_url(lambda u: "login.html" not in u, timeout=15000)
        page.wait_for_function("() => window.SGA_DB && SGA_DB.isInitialized() && !SGA_DB.historialPendiente()",
                               timeout=30000)
        stock = page.evaluate("() => SGA_DB.query(\"SELECT cantidad FROM stock WHERE producto_id='p1'\")[0].cantidad")
        assert stock == 7, f"el stock tiene que salir de los movimientos bajados: {stock}"
        assert page.evaluate("() => !document.getElementById('sga-aviso-descarga')")
        print("OK - al entrar retoma el historial, quita la marca y el stock sale de los movimientos")
        assert not errores, errores
        ctx.close()

        browser.close()
        print("\n=== EQUIPO SIN DATOS: TODOS LOS CHECKS PASARON ===")


if __name__ == "__main__":
    run()
