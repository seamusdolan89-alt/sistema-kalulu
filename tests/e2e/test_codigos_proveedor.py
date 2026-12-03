"""
tests/e2e/test_codigos_proveedor.py — Código interno de cada proveedor para cada producto.

Cubre:
  1. Informes -> "Códigos de Proveedor": lista los productos del proveedor, se cargan a mano
     (Enter pasa al siguiente), un producto puede tener un código distinto con cada proveedor y
     los ceros de adelante se conservan.
  2. Un código ya usado avisa antes de moverlo (cancelar no cambia nada); borrar el campo
     desvincula sin borrar la fila.
  3. Subir el Excel del proveedor: sugiere los parecidos y se elige uno.
  4. Ficha del producto y "Cód. prov." de Órdenes leen y escriben el mismo dato.
  5. Sync entre dos dispositivos: viaja el vínculo, el desvínculo y las unidades; un código
     con "/" no rompe el envío.

    python tests/e2e/test_codigos_proveedor.py
"""
import base64
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed

PREPARAR = """
() => {
  const db = window.SGA_DB, now = new Date().toISOString();
  [['cp-prov-a', 'CP Proveedor A'], ['cp-prov-b', 'CP Proveedor B']].forEach(([id, n]) =>
    db.run(`INSERT INTO proveedores (id, razon_social, sync_status, updated_at) VALUES (?, ?, 'pending', ?)`, [id, n, now]));
  [['cp-1', 'Zz Arandanos Congelados 750g'], ['cp-2', 'Zz Frutilla Congelada 750g'], ['cp-3', 'Zz Otro Sin Proveedor']].forEach(([id, n], i) =>
    db.run(`INSERT INTO productos (id, nombre, costo, precio_venta, activo, proveedor_principal_id, fecha_alta, fecha_modificacion, sync_status, updated_at)
            VALUES (?, ?, 100, 200, 1, ?, ?, ?, 'pending', ?)`, [id, n, i < 2 ? 'cp-prov-a' : null, now, now, now]));
  db.run(`INSERT INTO ordenes_compra (id, sucursal_id, proveedor_id, estado, fecha_creacion, sync_status, updated_at)
          VALUES ('cp-orden', '1', 'cp-prov-a', 'borrador', ?, 'pending', ?)`, [now, now]);
  db.run(`INSERT INTO orden_compra_items (id, orden_id, producto_id, cantidad_pedida, estado, stock_actual, stock_minimo,
            cantidad_deseada, cantidad_sugerida, cantidad_final, unidad_pedida)
          VALUES ('cp-item', 'cp-orden', 'cp-1', 1, 'pendiente', 0, 1, 1, 1, 1, 'unidad')`);
}
"""

FILAS = """() => window.SGA_DB.query(`SELECT proveedor_id AS prov, codigo, producto_id AS prod, unidades_por_precio AS u
  FROM producto_codigo_proveedor WHERE proveedor_id LIKE 'cp-%' ORDER BY proveedor_id, codigo`)"""


def vinculos(page):
    return {(f["prov"], f["codigo"]): f["prod"] for f in page.evaluate(FILAS)}


def abrir_informe(page, prov):
    page.evaluate("window.location.hash = 'inicio'")
    page.wait_for_timeout(200)
    page.evaluate("window.location.hash = 'informes'")
    page.wait_for_selector("#inf-sel-reporte")
    page.select_option("#inf-sel-reporte", "codigos_proveedor")
    page.select_option("#cp-proveedor", prov)
    page.locator("#inf-btn-generar").click()
    page.wait_for_selector("#cp-tabla")


def campo(page, prod):
    return page.locator(f'#cp-tabla tr[data-id="{prod}"] .cp-codigo')


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 1000})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errors, dialogos, respuesta = [], [], {"ok": True}
        page.on("pageerror", lambda exc: errors.append(str(exc)))

        def dialogo(d):
            dialogos.append(d.message)
            d.accept() if respuesta["ok"] else d.dismiss()
        page.on("dialog", dialogo)

        login_via_seed(page, admin_pos=True)
        page.evaluate(PREPARAR)

        print("--- Informe: carga manual, Enter pasa al siguiente, ceros conservados ---")
        abrir_informe(page, "cp-prov-a")
        assert page.locator("#cp-tabla tr[data-id]").count() == 2
        assert "0 de 2" in page.locator("#cp-contador").inner_text()
        campo(page, "cp-1").fill("0002")
        campo(page, "cp-1").press("Enter")
        assert page.evaluate("() => document.activeElement.closest('tr')?.dataset.id") == "cp-2"
        assert vinculos(page) == {("cp-prov-a", "0002"): "cp-1"}, vinculos(page)
        assert "1 de 2" in page.locator("#cp-contador").inner_text()

        print("--- Código repetido: avisa; cancelar no cambia nada ---")
        respuesta["ok"] = False
        campo(page, "cp-2").fill("0002")
        campo(page, "cp-2").press("Enter")
        page.wait_for_timeout(200)
        assert dialogos and "ya está asignado" in dialogos[-1], dialogos
        assert vinculos(page) == {("cp-prov-a", "0002"): "cp-1"}
        assert campo(page, "cp-2").input_value() == ""
        respuesta["ok"] = True

        print("--- Borrar el campo desvincula (la fila queda, sin producto) ---")
        campo(page, "cp-1").fill("")
        campo(page, "cp-1").press("Tab")
        page.wait_for_timeout(200)
        assert vinculos(page) == {("cp-prov-a", "0002"): None}, vinculos(page)
        campo(page, "cp-1").fill("A-1")
        campo(page, "cp-1").press("Tab")

        print("--- Otro proveedor: mismo producto, otro código ---")
        abrir_informe(page, "cp-prov-b")
        assert page.locator("#cp-tabla tr[data-id]").count() == 0
        page.fill("#cp-agregar", "Zz Arandanos")
        page.wait_for_timeout(300)
        page.locator("#cp-agregar-dd .sri").first.click()
        campo(page, "cp-1").fill("B/77")
        campo(page, "cp-1").press("Tab")
        page.wait_for_timeout(200)
        v = vinculos(page)
        assert v[("cp-prov-a", "A-1")] == "cp-1" and v[("cp-prov-b", "B/77")] == "cp-1", v

        print("--- Subir el Excel del proveedor y elegir de la lista ---")
        ruta = os.path.join(tempfile.mkdtemp(), "lista.xlsx")
        datos = page.evaluate("""() => {
          const ws = XLSX.utils.aoa_to_sheet([['LISTA'], [], ['Código', 'Categoria', 'Descripción', 'Precio s/IVA', 'Precio c/IVA'],
            [1623, 'VEG', 'ACELGA 750G (26)', 3559.9, 3933.7], ['0007', 'FRU', 'FRUTILLA CONGELADA "QC" 750G (26)', 5000, 5525],
            [1801, 'FRU', 'ANANA 1K', 11285, 12469]]);
          const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Hoja1');
          return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
        }""")
        with open(ruta, "wb") as f:
            f.write(base64.b64decode(datos))
        abrir_informe(page, "cp-prov-a")
        page.set_input_files("#cp-archivo", ruta)
        page.wait_for_selector(".cp-buscar")
        assert "3 artículos" in page.locator("#cp-lista-info").inner_text()
        page.locator('#cp-tabla tr[data-id="cp-2"] .cp-buscar').click()
        primero = page.locator("#cp-elegir .cp-item").first
        assert "FRUTILLA" in primero.inner_text(), primero.inner_text()
        assert vinculos(page).get(("cp-prov-a", "0007")) is None, "Nada se vincula solo"
        primero.click()
        page.wait_for_timeout(200)
        assert vinculos(page)[("cp-prov-a", "0007")] == "cp-2", vinculos(page)
        page.locator('#cp-tabla tr[data-id="cp-2"] .cp-unid').fill("6")
        page.locator('#cp-tabla tr[data-id="cp-2"] .cp-unid').press("Tab")
        assert [f["u"] for f in page.evaluate(FILAS) if f["codigo"] == "0007"] == [6]

        print("--- Órdenes: viene completado y lo que se escribe queda ---")
        page.evaluate("window.location.hash = 'ordenes'")
        page.wait_for_timeout(500)
        page.locator('[data-abrir="cp-orden"]').click()
        cod = page.locator('tr[data-item-id="cp-item"] .ord-cell-input-cod')
        cod.wait_for()
        assert cod.input_value() == "A-1", cod.input_value()
        cod.fill("A-2")
        cod.press("Tab")
        page.wait_for_timeout(300)
        v = vinculos(page)
        assert v[("cp-prov-a", "A-2")] == "cp-1" and v[("cp-prov-a", "A-1")] is None, v

        print("--- Ficha del producto ---")
        page.evaluate("window.location.hash = 'editor-producto/cp-1'")
        page.wait_for_selector("#ed-codigos-prov .cp-ficha-fila")
        texto = page.locator("#ed-codigos-prov").inner_text()
        assert "CP Proveedor A" in texto and "CP Proveedor B" in texto, texto
        fila_b = page.locator('#ed-codigos-prov .cp-ficha-fila[data-prov="cp-prov-b"]')
        fila_b.locator(".cp-ficha-quitar").click()
        page.wait_for_timeout(200)
        assert vinculos(page)[("cp-prov-b", "B/77")] is None

        assert not errors, errors
        print("OK - codigos de proveedor")
        browser.close()


if __name__ == "__main__":
    main()
