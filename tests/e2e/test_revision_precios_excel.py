"""
tests/e2e/test_revision_precios_excel.py — revision de precios por Excel (Informes -> Precios y Etiquetas).

Columna "Nuevo precio": numero = cambia el precio de venta; "ok" = precio revisado hoy (productos.precio_revisado_en),
sin tocar el precio; vacio = nada. Tambien el boton OK por fila y la columna "Precio confirmado".

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_revision_precios_excel.py
"""
import os
import sys
import tempfile

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

import openpyxl
from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed

SEED = """
() => {
  const db = window.SGA_DB, U = () => window.SGA_Utils.generateUUID(), ahora = new Date().toISOString();
  db.run(`UPDATE productos SET activo = 0`);
  const mk = (nombre, codigo, precio, costo) => {
    const id = U();
    db.run(`INSERT INTO productos (id, nombre, costo, costo_paquete, precio_venta, activo, sync_status, updated_at)
            VALUES (?, ?, ?, ?, ?, 1, 'synced', ?)`, [id, nombre, costo, costo, precio, ahora]);
    db.run(`INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?, ?, ?, 1)`, [U(), id, codigo]);
    return id;
  };
  return { A: mk('ZZ Sube', '9990001', 2700, 1000), B: mk('ZZ Esta bien', '9990002', 2300, 1000),
           C: mk('ZZ Sin tocar', '9990003', 500, 100), D: mk('ZZ Cambio solo', '9990004', 800, 100),
           E: mk('ZZ Barato', '9990005', 900, 800) };
}
"""
LEER = "(id) => window.SGA_DB.query('SELECT precio_venta, precio_revisado_en, ultima_modificacion_precio, sync_status FROM productos WHERE id=?', [id])[0]"


def main():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Código", "Todos los códigos", "Nombre", "Precio actual", "Nuevo precio"])
    ws.append(["9990001", "9990001", "ZZ Sube", 2700, 3000])
    ws.append(["000", "000;9990002", "ZZ Esta bien", 2300, "ok"])          # se encuentra por el 2do codigo
    ws.append(["9990003", "9990003", "ZZ Sin tocar", 500, None])
    ws.append(["9990004", "9990004", "ZZ Cambio solo", 700, "ok"])         # el Excel decia 700, hoy vale 800 -> aviso, destildado
    ws.append(["9990005", "9990005", "ZZ Barato", 900, 700])               # menor al costo: aviso pero se puede
    ws.append(["1234567", "1234567", "No existe", 100, 150])
    ws.append(["9990001", "9990001", "ZZ Sube", 2700, "abc"])
    ruta = os.path.join(tempfile.mkdtemp(), "revision.xlsx")
    wb.save(ruta)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1700, "height": 1100})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)
        ids = page.evaluate(SEED)

        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_selector("#inf-sel-reporte")
        page.locator("#inf-sel-reporte").select_option("precios_etiquetas")
        page.locator("#inf-dias-sin-precio").select_option("0")
        page.locator("#inf-btn-generar").click()
        page.wait_for_selector(f"tr[data-pid='{ids['A']}']")

        assert "Nunca" in page.locator(f"tr[data-pid='{ids['B']}']").inner_text()
        page.locator("#inf-btn-revision-excel").click()
        page.locator("#rp-archivo").set_input_files(ruta)
        page.wait_for_selector("#rp-aplicar")
        texto = page.locator("#sga-revprecios-overlay").inner_text()
        for esperado in ("no es ni un número ni", "No encontré el producto", "el precio cambió desde que bajaste", "por debajo del costo"):
            assert esperado in texto, f"falta aviso '{esperado}':\n{texto}"
        assert "ZZ Sin tocar" not in texto, "Una fila con Nuevo precio vacio no debe aparecer"
        print("OK: la vista previa avisa lo dudoso y ignora lo vacio")

        assert page.locator("[data-rp-i]:checked").count() == 3, "Deben venir tildados A, B y E (D tiene aviso de precio cambiado)"
        page.locator("#rp-aplicar").click()
        page.wait_for_selector("#sga-revprecios-overlay", state="detached")

        a, b, c, d, e = (page.evaluate(LEER, ids[k]) for k in "ABCDE")
        assert a["precio_venta"] == 3000 and a["precio_revisado_en"] and a["ultima_modificacion_precio"] and a["sync_status"] == "pending", a
        assert b["precio_venta"] == 2300 and b["precio_revisado_en"] and not b["ultima_modificacion_precio"] and b["sync_status"] == "pending", b
        assert c["precio_venta"] == 500 and not c["precio_revisado_en"], c
        assert d["precio_venta"] == 800 and not d["precio_revisado_en"], d
        assert e["precio_venta"] == 700 and e["precio_revisado_en"], e
        origen = page.evaluate("(id) => window.SGA_DB.query(`SELECT origen FROM precios_historial WHERE producto_id=? ORDER BY rowid DESC LIMIT 1`, [id])[0]?.origen", ids["A"])
        assert origen == "revision_excel", origen
        print("OK: numero cambia el precio, 'ok' solo marca revisado, vacio y destildado no se tocan, historial con su origen")

        # El informe muestra "Precio confirmado" y el boton OK por fila marca una mas.
        hoy = page.evaluate("() => new Date().toISOString().slice(0,10).split('-').reverse().join('/')")
        page.wait_for_selector(f"tr[data-pid='{ids['B']}']")
        cab = [x.lower().replace("▾", "").strip() for x in page.locator(".inf-table thead th").all_inner_texts()]
        idx = cab.index("precio confirmado")
        celda = lambda k: page.locator(f"tr[data-pid='{ids[k]}'] td").nth(idx).inner_text()
        assert hoy in celda("B") and hoy in celda("A"), (celda("B"), celda("A"))
        assert celda("C") == "Nunca", celda("C")
        page.locator(f".inf-pe-ok[data-id='{ids['C']}']").click()
        c = page.evaluate(LEER, ids["C"])
        assert c["precio_revisado_en"] and c["precio_venta"] == 500 and c["sync_status"] == "pending", c
        assert hoy in celda("C"), celda("C")
        print("OK: columna 'Precio confirmado' y boton OK por fila")

        assert not errores, errores
        browser.close()
    print("\nTODO OK")


if __name__ == "__main__":
    main()
