"""
tests/e2e/test_ordenes_exportar_cod_prov.py — La columna "Cód. prov." del PDF/imagen de una
Orden de Compra aparece solo si algún item tiene el código del proveedor (escrito en la orden
o vinculado al producto), igual que la columna "Notas". Se prueba con "Exportar PDF"
(la imagen usa la misma tabla, construirTablaOrdenHtml).

Correr (server ya levantado en :8765, ver README.md):

    python tests/e2e/test_ordenes_exportar_cod_prov.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed

PREPARAR_JS = """
() => {
  const now = new Date().toISOString();
  const prov = SGA_DB.query('SELECT id FROM proveedores LIMIT 1')[0].id;
  const prod = (id, nombre) => SGA_DB.run(
    `INSERT INTO productos (id, nombre, costo, precio_venta, stock_minimo, unidad_medida,
       es_madre, precio_independiente, activo, fecha_alta, fecha_modificacion, sync_status, updated_at)
     VALUES (?, ?, 10, 20, 1, 'unidad', 0, 0, 1, ?, ?, 'pending', ?)`, [id, nombre, now, now, now]);
  prod('cp-a', 'Yerba con codigo vinculado');
  prod('cp-b', 'Azucar con codigo en la orden');
  prod('cp-c', 'Fideos sin codigo');
  // Codigo vinculado al producto (Informes -> Codigos de Proveedor), con ceros iniciales
  SGA_CodigosProveedorPrueba.asignar(prov, 'cp-a', '00123');
  const orden = (id, items) => {
    SGA_DB.run(`INSERT INTO ordenes_compra (id, sucursal_id, proveedor_id, estado, fecha_creacion, sync_status, updated_at)
                VALUES (?, '1', ?, 'confirmada', ?, 'pending', ?)`, [id, prov, now, now]);
    items.forEach(([item, p, cod]) => SGA_DB.run(
      `INSERT INTO orden_compra_items (id, orden_id, producto_id, cantidad_pedida, cantidad_final, estado, codigo_proveedor)
       VALUES (?, ?, ?, 2, 2, 'pendiente', ?)`, [item, id, p, cod]));
  };
  orden('orden-cp-con', [['i1', 'cp-a', null], ['i2', 'cp-b', 'AB-77'], ['i3', 'cp-c', null]]);
  orden('orden-cp-sin', [['i4', 'cp-c', null]]);
}
"""


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1500, "height": 1000})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        context.add_init_script("window.print = () => {};")
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)

        page.evaluate("""async () => {
          window.SGA_CodigosProveedorPrueba =
            (await import(new URL('../js/modules/codigos_proveedor.js', location.href).href)).default;
        }""")
        page.evaluate(PREPARAR_JS)

        def exportar(orden_id):
            if page.locator("#ord-btn-back").is_visible():
                page.locator("#ord-btn-back").click()
            else:
                page.evaluate("window.location.hash = 'ordenes'")
                page.wait_for_load_state("networkidle")
            page.wait_for_timeout(300)
            page.locator(f'[data-abrir="{orden_id}"]').click()
            page.wait_for_timeout(400)
            with page.expect_popup() as info:
                page.locator("#ord-btn-exportar-pdf").click()
            popup = info.value
            popup.wait_for_load_state("load")
            popup.wait_for_timeout(300)
            titulos = popup.evaluate("() => [...document.querySelectorAll('thead th')].map(t => t.textContent.trim())")
            filas = popup.evaluate(
                "() => [...document.querySelectorAll('tbody tr')].map(r => [...r.cells].map(c => c.textContent.trim()))")
            popup.close()
            return titulos, filas

        titulos, filas = exportar("orden-cp-con")
        assert titulos == ["Cód. prov.", "Descripción", "Pedido"], titulos
        codigos = {f[1]: f[0] for f in filas}
        assert codigos == {"Yerba con codigo vinculado": "00123",
                           "Azucar con codigo en la orden": "AB-77",
                           "Fideos sin codigo": "—"}, codigos
        print("OK - con códigos: aparece la columna, con ceros iniciales y '—' en el que no tiene")

        titulos, filas = exportar("orden-cp-sin")
        assert titulos == ["Descripción", "Pedido"], titulos
        assert len(filas) == 1 and len(filas[0]) == 2, filas
        print("OK - sin ningún código: la columna no aparece")

        assert not errors, f"Errores JS: {errors}"
        browser.close()


if __name__ == "__main__":
    main()
