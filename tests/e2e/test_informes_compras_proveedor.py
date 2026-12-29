"""
tests/e2e/test_informes_compras_proveedor.py — informe "Compras a Proveedores" (29/12/2026).

Pedido del dueño: saber con exactitud cuánto gasta en mercadería (fecha, proveedor, neto, impuestos,
total) para contrastarlo con el CMV. Con la UI real y datos sembrados:
- Factura A: neto e IVA salen discriminados; Factura B: importe único, entero como neto y marcado *
- compra anulada y compra fuera del período NO cuentan
- la nota de crédito de proveedor RESTA (fila en negativo)
- aviso de remitos sin facturar
- impuestos abiertos como en la cabecera de Compras: IVA 21%, IVA 10,5%, imp. interno, perc. IVA, perc. IIBB
- totales: neto 1400, IVA 21% 189, IVA 10,5% 52,5, interno 30, perc. 20 y 15, total 1706,5; el CSV trae las mismas filas
- el Excel baja con fecha real (dd/mm/aaaa) y los importes numericos con formato $
- el permiso can_informes_compras_proveedor existe

Correr (server en :8765):  python tests/e2e/test_informes_compras_proveedor.py
"""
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
        context = browser.new_context(viewport={"width": 1600, "height": 1100}, accept_downloads=True)
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        login_via_seed(page, admin_pos=True, wait_target="productos")

        claves = page.evaluate("() => (window.SGA_PERMISOS_DEF || []).map(p => p.key)")
        assert "can_informes_compras_proveedor" in claves, "BUG: falta el permiso en auth.js"

        page.evaluate("""() => {
          const db = window.SGA_DB, now = new Date().toISOString();
          const suc = db.query('SELECT id FROM sucursales LIMIT 1')[0].id;
          const usr = db.query('SELECT id FROM usuarios LIMIT 1')[0].id;
          const prov = db.query('SELECT id FROM proveedores LIMIT 1')[0].id;
          db.run(`UPDATE proveedores SET razon_social='Proveedor Test SA' WHERE id=?`, [prov]);
          const hoy = now.slice(0, 10);
          const viejo = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
          const compra = (id, fecha, total, estado, cond, num, neto, i21, ex = [0, 0, 0, 0]) => db.run(
            `INSERT INTO compras (id, sucursal_id, proveedor_id, usuario_id, fecha, numero_factura, total, estado,
               condicion_compra, subtotal_neto, iva_21, iva_105, imp_interno, percepcion_iva, percepcion_iibb, sync_status, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
            [id, suc, prov, usr, fecha, num, total, estado, cond, neto, i21, ex[0], ex[1], ex[2], ex[3], now]);
          compra('cp-a', hoy, 1327.5, 'confirmada', 'Factura A', '0001', 1000, 210, [52.5, 30, 20, 15]);
          compra('cp-b', hoy, 500, 'confirmada', 'Factura B', '0002', 0, 0);
          compra('cp-x', hoy, 9999, 'anulada', 'Factura A', '0003', 9000, 999);
          compra('cp-v', viejo, 7777, 'confirmada', 'Factura B', '0004', 0, 0);
          db.run(`INSERT INTO pagos_proveedores (id, proveedor_id, fecha, usuario_id, tipo, numero_comprobante, condicion_nc,
                    subtotal_neto, iva_21, sucursal_id, sync_status, updated_at)
                  VALUES ('nc-1', ?, ?, ?, 'nota_credito', '0009', 'A', 100, 21, ?, 'pending', ?)`, [prov, hoy, usr, suc, now]);
          db.run(`INSERT INTO pagos_proveedores_metodos (id, pago_id, metodo, monto) VALUES ('ncm-1', 'nc-1', 'nota_credito', 121)`);
          db.run(`INSERT INTO remitos (id, sucursal_id, proveedor_id, usuario_id, fecha, numero_remito, estado, sync_status, updated_at)
                  VALUES ('rem-1', ?, ?, ?, ?, 'R1', 'pendiente', 'pending', ?)`, [suc, prov, usr, hoy, now]);
        }""")

        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(400)
        opts = page.locator("#inf-sel-reporte option").all_inner_texts()
        assert "Compras a Proveedores" in opts, f"BUG: el informe no esta en el selector: {opts}"
        page.select_option("#inf-sel-reporte", "compras_proveedor")
        page.locator("#inf-btn-generar").click()
        page.wait_for_timeout(600)
        res = page.locator("#inf-results")
        txt = res.inner_text()
        assert res.locator("tbody tr").count() == 3, f"BUG: esperaba 3 filas (A, B y la NC):\n{txt[:900]}"
        assert "9.999" not in txt and "7.777" not in txt, f"BUG: cuenta una compra anulada o fuera de periodo:\n{txt[:900]}"
        assert "Nota de crédito" in txt and "Proveedor Test SA" in txt
        assert "remito(s) sin facturar" in txt, "BUG: falta el aviso de remitos sin facturar"
        filas = {r.inner_text().replace("\t", " ") for r in res.locator("tbody tr").all()}
        fb = next(f for f in filas if "Factura B" in f)
        assert "*" in fb, f"BUG: Factura B deberia marcarse como sin discriminar: {fb}"
        foot = res.locator("tfoot").inner_text().replace("\t", " ")
        for esperado in ("1.400", "189", "52,5", "30", "20", "15", "1.706"):
            assert esperado in foot, f"BUG: falta {esperado} en los totales: {foot}"
        print("OK - 3 filas, anulada/vieja fuera, NC resta, impuestos abiertos y totales")

        with page.expect_download() as dl:
            page.locator("#inf-btn-csv").click()
        csv = open(dl.value.path(), encoding="utf-8-sig").read()
        assert "Nota de crédito" in csv and "Factura A" in csv and "Proveedor Test SA" in csv, csv[:600]
        for h in ("IVA 21%", "IVA 10,5%", "Imp. interno", "Perc. IVA", "Perc. IIBB"):
            assert h in csv, f"BUG: falta la columna {h} en el CSV"
        assert "-121" in csv, f"BUG: la NC deberia salir negativa en el CSV:\n{csv[:700]}"
        print("OK - el CSV trae las filas y la NC en negativo")

        with page.expect_download() as dl:
            page.locator("#inf-btn-excel").click()
        import datetime
        import io
        import openpyxl
        ws = openpyxl.load_workbook(io.BytesIO(open(dl.value.path(), "rb").read())).active
        hoy = datetime.date.today()
        filas = [r for r in ws.iter_rows(min_row=5) if r[1].value]
        assert len(filas) == 3, f"BUG: el Excel deberia traer 3 filas de datos: {len(filas)}"
        for r in filas:
            assert isinstance(r[0].value, datetime.datetime) and r[0].value.date() == hoy, f"BUG: la fecha no es una fecha de Excel o corre un dia: {r[0].value!r}"
            assert "yyyy" in r[0].number_format.lower(), f"BUG: la fecha no tiene formato de fecha: {r[0].number_format}"
            for c in range(4, 12):
                assert isinstance(r[c].value, (int, float)), f"BUG: el importe de la col {c} no es numero: {r[c].value!r}"
                assert "$" in r[c].number_format, f"BUG: la col {c} no tiene formato $: {r[c].number_format}"
        print("OK - el Excel baja con fechas reales y los importes con formato $")

        assert not errors, f"Errores JS: {errors}"
        browser.close()
        print("TODO OK")


if __name__ == "__main__":
    main()
