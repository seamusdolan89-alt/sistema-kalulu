"""
tests/e2e/test_operaciones_stock_variacion_costo.py — "Detalle de compra" (Operaciones de
Stock -> Historial de Compras -> Ver) muestra, en la columna Producto, la variación de COSTO
de esa compra: flecha roja + % si subió, verde + % si bajó, contra el costo guardado antes de
esa compra — mismo criterio visual que compras_v2.js (varPct). Pedido del dueño (7/12/2026),
mismo lugar donde ya se resaltaba el cambio de precio de venta (24/11/2026): "quiero agregar
también la variación de costo... colocarlo en el campo Producto, que es donde más espacio hay,
así no queda el campo Costo tan apretado."

Sale de precios_historial (lo escribe el trigger sobre productos) con la misma referencia a la
compra (ref_tipo='compras', ref_id=compra.id, origen 'compra') que ya usaba el resaltado de
precio -- la función ahora devuelve también costos (getCambiosPrecioYCostoDeCompra).

Correr (server en :8765):  python tests/e2e/test_operaciones_stock_variacion_costo.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed


def q(page, sql, params=None):
    return page.evaluate("([s, p]) => window.SGA_DB.query(s, p)", [sql, params or []])


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1700, "height": 1100})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.on("dialog", lambda d: d.accept())

        print("--- Login Admin-POS + seed: compra con costo que sube, baja, y uno sin cambio ---")
        login_via_seed(page, admin_pos=True, wait_target="productos")

        setup = page.evaluate("""
          () => {
            const db = window.SGA_DB;
            const uuid = window.SGA_Utils.generateUUID;
            const now = new Date().toISOString();
            const suc = window.SGA_Auth.getCurrentUser().sucursal_id;
            const usr = window.SGA_Auth.getCurrentUser().id;
            const prov = db.query(`SELECT id FROM proveedores LIMIT 1`)[0].id;

            const pSube = uuid(), pBaja = uuid(), pIgual = uuid();
            db.run(`INSERT INTO productos (id, nombre, costo, precio_venta, activo, sync_status, updated_at)
                    VALUES (?, 'Costo Sube Test', 100, 150, 1, 'synced', ?)`, [pSube, now]);
            db.run(`INSERT INTO productos (id, nombre, costo, precio_venta, activo, sync_status, updated_at)
                    VALUES (?, 'Costo Baja Test', 100, 150, 1, 'synced', ?)`, [pBaja, now]);
            db.run(`INSERT INTO productos (id, nombre, costo, precio_venta, activo, sync_status, updated_at)
                    VALUES (?, 'Costo Igual Test', 100, 150, 1, 'synced', ?)`, [pIgual, now]);

            const compraId = uuid();
            db.run(`INSERT INTO compras (id, proveedor_id, sucursal_id, usuario_id, fecha, estado, total, total_factura, condicion_compra, sync_status, updated_at)
                    VALUES (?, ?, ?, ?, ?, 'confirmada', 300, 300, 'Remito', 'synced', ?)`,
                   [compraId, prov, suc, usr, now, now]);
            db.run(`INSERT INTO compra_items (id, compra_id, producto_id, cantidad, costo_unitario, subtotal)
                    VALUES (?, ?, ?, 1, 130, 130)`, [uuid(), compraId, pSube]);
            db.run(`INSERT INTO compra_items (id, compra_id, producto_id, cantidad, costo_unitario, subtotal)
                    VALUES (?, ?, ?, 1, 80, 80)`, [uuid(), compraId, pBaja]);
            db.run(`INSERT INTO compra_items (id, compra_id, producto_id, cantidad, costo_unitario, subtotal)
                    VALUES (?, ?, ?, 1, 100, 100)`, [uuid(), compraId, pIgual]);

            // Costo sube 100 -> 130 (+30%) y baja 100 -> 80 (-20%), atribuidos a esta compra
            // igual que el resaltado de precio (mismo mecanismo: conOrigenCambio).
            db.conOrigenCambio({ origen: 'compra', refTipo: 'compras', refId: compraId }, () => {
              db.run(`UPDATE productos SET costo = 130, sync_status='pending' WHERE id = ?`, [pSube]);
              db.run(`UPDATE productos SET costo = 80, sync_status='pending' WHERE id = ?`, [pBaja]);
            });

            return { compraId, pSube, pBaja, pIgual };
          }
        """)
        compra_id = setup["compraId"]

        hist = q(page, "SELECT producto_id, costo_anterior, costo_nuevo FROM precios_historial WHERE ref_id = ?", [compra_id])
        assert len(hist) == 2, f"Esperaba 2 filas de historial (sube/baja), hubo {len(hist)}: {hist}"
        print("OK - precios_historial tiene las 2 filas de costo esperadas")

        print("--- Abrir Detalle de compra ---")
        page.evaluate("window.location.hash = 'inicio'")
        page.wait_for_load_state("networkidle")
        page.evaluate("window.location.hash = 'operaciones_stock'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(500)
        page.get_by_text("Historial de Compras", exact=False).first.click()
        page.wait_for_timeout(600)
        page.locator(f"[data-ver-compra='{compra_id}']").click()
        page.wait_for_timeout(600)

        def fila(nombre):
            return page.locator("#ops-detalle-body tr.ops-detalle-row", has_text=nombre)

        print("--- Costo Sube Test: flecha roja ▲ +30.0% costo ---")
        celda = fila("Costo Sube Test").locator("td").first
        assert "▲" in celda.inner_text() and "+30.0%" in celda.inner_text(), celda.inner_text()
        color = celda.locator("div", has_text="▲").evaluate("e => getComputedStyle(e).color")
        assert color == "rgb(198, 40, 40)", f"Esperaba rojo (#c62828), dio {color}"
        titulo = celda.locator("div", has_text="▲").get_attribute("title")
        assert "100" in titulo and "130" in titulo, titulo
        print(f"OK - {celda.inner_text()!r} color={color}")

        print("--- Costo Baja Test: flecha verde ▼ -20.0% costo ---")
        celda = fila("Costo Baja Test").locator("td").first
        assert "▼" in celda.inner_text() and "-20.0%" in celda.inner_text(), celda.inner_text()
        color = celda.locator("div", has_text="▼").evaluate("e => getComputedStyle(e).color")
        assert color == "rgb(46, 125, 50)", f"Esperaba verde (#2e7d32), dio {color}"
        print(f"OK - {celda.inner_text()!r} color={color}")

        print("--- Costo Igual Test: sin variación, no muestra nada ---")
        celda = fila("Costo Igual Test").locator("td").first
        assert "%" not in celda.inner_text(), f"BUG: no debería mostrar variación: {celda.inner_text()!r}"
        print("OK")

        assert not errors, f"Errores JS: {errors}"
        browser.close()
    print("\nTODO OK — test_operaciones_stock_variacion_costo")


if __name__ == "__main__":
    main()
