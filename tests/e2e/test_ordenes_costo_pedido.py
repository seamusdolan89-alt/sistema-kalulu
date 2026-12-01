"""
tests/e2e/test_ordenes_costo_pedido.py — Orden de Compra: boton "Calcular costo del pedido"
(pedido minimo de algunos proveedores) y marca REF en el buscador de "Asociar sustituto".

Cubre:
  1. Total = costo guardado x cantidad pedida; por pack/display se multiplica por las unidades
     por paquete; sin costo guardado no suma y se avisa (el total real es mayor).
  2. Cambiar la cantidad y volver a calcular cambia el total.
  3. En "Asociar sustituto" el producto que ya es referencia de un grupo sale con la marca REF.

    python tests/e2e/test_ordenes_costo_pedido.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed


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

        login_via_seed(page, admin_pos=True)

        orden_id = page.evaluate("""
          () => {
            const db = window.SGA_DB, now = new Date().toISOString();
            const prov = db.query(`SELECT id FROM proveedores LIMIT 1`)[0];
            db.run(`INSERT INTO ordenes_compra (id, sucursal_id, proveedor_id, estado, fecha_creacion, sync_status, updated_at)
                    VALUES ('orden-costo', '1', ?, 'borrador', ?, 'pending', ?)`, [prov.id, now, now]);
            ['pc-sin-costo', 'pc-ref-a', 'pc-ref-b'].forEach((id, i) => db.run(
              `INSERT INTO productos (id, nombre, costo, precio_venta, activo, fecha_alta, fecha_modificacion, sync_status, updated_at)
               VALUES (?, ?, 0, 20, 1, ?, ?, 'pending', ?)`, [id, ['Zz Sin Costo', 'Zz Referencia Alfa', 'Zz Miembro Beta'][i], now, now, now]));
            const prods = db.query(`SELECT id FROM productos WHERE id NOT LIKE 'pc-%' ORDER BY id LIMIT 2`).map(r => r.id).concat(['pc-sin-costo']);
            const set = (id, costo, upp) => db.run(`UPDATE productos SET costo = ?, pedido_unidades_por_paquete = ? WHERE id = ?`, [costo, upp, id]);
            set(prods[0], 100, null);   // 3 unidades        -> 300
            set(prods[1], 50, 6);       // 2 packs de 6      -> 600
            set(prods[2], 0, null);     // sin costo guardado -> no suma
            const item = (i, id, cant, unidad) => db.run(
              `INSERT INTO orden_compra_items (id, orden_id, producto_id, cantidad_pedida, estado, stock_actual, stock_minimo,
                 cantidad_deseada, cantidad_sugerida, cantidad_final, unidad_pedida)
               VALUES (?, 'orden-costo', ?, ?, 'pendiente', 0, 1, ?, ?, ?, ?)`, ['oci-' + i, id, cant, cant, cant, cant, unidad]);
            item(0, prods[0], 3, 'unidad');
            item(1, prods[1], 2, 'pack');
            item(2, prods[2], 5, 'unidad');
            return "orden-costo";
          }
        """)

        page.evaluate("window.location.hash = 'ordenes'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(300)
        page.locator(f'[data-abrir="{orden_id}"]').click()
        page.wait_for_timeout(400)

        print("--- Calcular costo del pedido ---")
        page.locator("#ord-btn-costo").click()
        page.wait_for_timeout(200)
        total = page.locator("#ord-costo-total").inner_text()
        assert "900" in total, total
        texto = page.locator("#ord-costo-overlay").inner_text()
        assert "sin costo guardado" in texto and "el total real es mayor" in texto, texto
        page.keyboard.press("Escape")
        assert page.locator("#ord-costo-overlay").count() == 0

        print("--- Cambiar la cantidad y recalcular ---")
        page.evaluate("() => window.SGA_DB.run(`UPDATE orden_compra_items SET cantidad_final = 4 WHERE id = 'oci-0'`)")
        page.evaluate("window.location.hash = 'inicio'")
        page.wait_for_timeout(200)
        page.evaluate("window.location.hash = 'ordenes'")
        page.wait_for_timeout(400)
        page.locator(f'[data-abrir="{orden_id}"]').click()
        page.wait_for_timeout(400)
        page.locator("#ord-btn-costo").click()
        page.wait_for_timeout(200)
        assert "1.000" in page.locator("#ord-costo-total").inner_text(), page.locator("#ord-costo-total").inner_text()
        page.keyboard.press("Escape")

        print("--- Asociar sustituto: la referencia sale marcada REF ---")
        refs = page.evaluate("""
          () => {
            const db = window.SGA_DB, G = window.SGA_GruposSustitutos;
            const [a, b] = db.query(`SELECT id, nombre FROM productos WHERE id IN ('pc-ref-a', 'pc-ref-b') ORDER BY id`);
            G.agruparConReferencia([a.id, b.id], a.id);
            return { ref: a.nombre };
          }
        """)
        page.locator('tr[data-item-id="oci-0"] td').nth(1).click()
        page.wait_for_timeout(150)
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(200)
        page.locator('tr[data-item-id="oci-0"] [data-panel-acc="sust"]').click()
        page.wait_for_timeout(300)
        page.fill("#ord-sust-search", refs["ref"])
        page.wait_for_timeout(400)
        res = page.locator("#ord-sust-results .ord-search-result").first
        assert "REF" in res.inner_text(), res.inner_text()

        assert not errors, errors
        print("OK - costo del pedido + REF en sustitutos de Ordenes")
        browser.close()


if __name__ == "__main__":
    main()
