"""
tests/e2e/test_detalle_compra_comparar.py — botón "Comparar" por producto en el Detalle de
compra (Operaciones de Stock -> Historial de compras -> Ver, solo Admin-POS).

El programa local de precios (127.0.0.1:7789) se simula con rutas de Playwright.
Cartel flotante: Disco -> (flecha / <- ->) Media; ArrowUp = variación %; ESC y "x" lo cierran
sin cerrar el Detalle.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_detalle_compra_comparar.py
"""
import json
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        estado = {"abierto": True}

        def helper(route):
            req = route.request
            hdr = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*"}
            if req.method == "OPTIONS":
                return route.fulfill(status=204, headers=hdr)
            if not estado["abierto"]:
                return route.abort()
            if req.url.endswith("/estado"):
                return route.fulfill(status=200, headers=hdr, content_type="application/json",
                                     body=json.dumps({"ok": True, "sepa": "listo", "fecha": "2026-12-20"}))
            pid = json.loads(req.post_data)["productos"][0]["id"]
            return route.fulfill(status=200, headers=hdr, content_type="application/json", body=json.dumps(
                {"resultados": {pid: {"estado": "ok", "precio": 100, "nombre": "X", "link": "", "fuente": "sepa",
                                      "zona": {"precio": 80, "cadenas": 3, "min": 70, "max": 90, "fecha": "2026-12-20"}}}}))
        context.route("http://127.0.0.1:7789/**", helper)

        page = context.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True, wait_target="productos")

        setup = page.evaluate("""() => {
          const db = window.SGA_DB, uuid = window.SGA_Utils.generateUUID, now = new Date().toISOString();
          const suc = window.SGA_Auth.getCurrentUser().sucursal_id, usr = window.SGA_Auth.getCurrentUser().id;
          const prov = db.query(`SELECT id FROM proveedores LIMIT 1`)[0].id;
          const a = uuid(), b = uuid();
          db.run(`INSERT INTO productos (id,nombre,costo,precio_venta,activo,sync_status,updated_at) VALUES (?,'Con codigo',50,120,1,'synced',?)`, [a, now]);
          db.run(`INSERT INTO productos (id,nombre,costo,precio_venta,activo,sync_status,updated_at) VALUES (?,'Sin codigo',50,120,1,'synced',?)`, [b, now]);
          db.run(`INSERT INTO codigos_barras (id,producto_id,codigo,es_principal) VALUES (?,?,'7790000000001',1)`, [uuid(), a]);
          const c = uuid();
          db.run(`INSERT INTO compras (id,proveedor_id,sucursal_id,usuario_id,fecha,estado,total,total_factura,sync_status,updated_at) VALUES (?,?,?,?,?,'confirmada',200,200,'synced',?)`, [c, prov, suc, usr, now, now]);
          db.run(`INSERT INTO compra_items (id,compra_id,producto_id,cantidad,costo_unitario,descuento_pct,subtotal) VALUES (?,?,?,2,50,0,100)`, [uuid(), c, a]);
          db.run(`INSERT INTO compra_items (id,compra_id,producto_id,cantidad,costo_unitario,descuento_pct,subtotal) VALUES (?,?,?,2,50,0,100)`, [uuid(), c, b]);
          return { c, a, b };
        }""")
        page.evaluate("window.location.hash = 'operaciones_stock'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(300)
        page.evaluate("() => document.querySelector('[data-action=\"historial_compras\"]')?.click()")
        page.wait_for_timeout(300)
        page.evaluate("(id) => document.querySelector(`[data-ver-compra=\"${id}\"]`)?.click()", setup["c"])
        page.wait_for_timeout(400)

        btns = page.locator(".ops-comparar-btn")
        assert btns.count() == 2, f"Debe haber un botón Comparar por producto, hay {btns.count()}"
        cartel = page.locator(".ops-cartel-comparar")
        fila = lambda pid: page.locator(f'.ops-precio-input[data-prodid="{pid}"]').locator("xpath=ancestor::tr")

        print("--- Disco primero, con dos circulitos y flecha ---")
        fila(setup["a"]).locator(".ops-comparar-btn").click()
        cartel.locator(".ops-cartel-valor").wait_for()
        page.wait_for_function("document.querySelector('.ops-cartel-etiqueta')")
        assert cartel.locator(".ops-cartel-etiqueta").inner_text() == "Disco:"
        assert "100" in cartel.locator(".ops-cartel-valor").inner_text()
        assert cartel.locator(".ops-cartel-dot").count() == 2
        assert cartel.locator(".ops-cartel-sig").count() == 1

        print("--- Flecha del cartel y teclas cambian entre Disco y Media ---")
        cartel.locator(".ops-cartel-sig").click()
        assert cartel.locator(".ops-cartel-etiqueta").inner_text() == "Media:"
        assert "80" in cartel.locator(".ops-cartel-valor").inner_text()
        page.keyboard.press("ArrowLeft")
        assert cartel.locator(".ops-cartel-etiqueta").inner_text() == "Disco:"
        page.keyboard.press("ArrowRight")
        assert cartel.locator(".ops-cartel-etiqueta").inner_text() == "Media:"

        print("--- ArrowUp = variación; mi precio 120 vs Media 80 = +50% ---")
        page.keyboard.press("ArrowUp")
        assert cartel.locator(".ops-cartel-etiqueta").inner_text() == "VarM:"
        assert "+50,0%" in cartel.locator(".ops-cartel-valor").inner_text()
        page.keyboard.press("ArrowLeft")
        assert cartel.locator(".ops-cartel-etiqueta").inner_text() == "VarD:"
        assert "+20,0%" in cartel.locator(".ops-cartel-valor").inner_text()
        page.keyboard.press("ArrowDown")
        assert cartel.locator(".ops-cartel-etiqueta").inner_text() == "Disco:"

        print("--- ESC cierra solo el cartel; el Detalle sigue abierto ---")
        page.keyboard.press("Escape")
        assert cartel.count() == 0
        assert page.locator("#ops-detalle-overlay").is_visible()

        print("--- La x flotante cierra el cartel ---")
        fila(setup["a"]).locator(".ops-comparar-btn").click()
        page.wait_for_function("document.querySelector('.ops-cartel-etiqueta')")
        cartel.locator(".ops-cartel-x").click()
        assert cartel.count() == 0

        print("--- Sin código de barras: avisa ---")
        fila(setup["b"]).locator(".ops-comparar-btn").click()
        page.wait_for_timeout(300)
        assert "Sin código" in cartel.inner_text()
        page.keyboard.press("Escape")

        print("--- Programa local cerrado: avisa cómo abrirlo ---")
        estado["abierto"] = False
        fila(setup["a"]).locator(".ops-comparar-btn").click()
        page.wait_for_timeout(500)
        assert "Precios Kalulu" in cartel.inner_text()
        page.keyboard.press("Escape")

        assert not errors, f"Errores de JS: {errors}"
        browser.close()
    print("OK")


if __name__ == "__main__":
    main()
