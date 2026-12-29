"""
tests/e2e/test_informes_excel_formatos.py — el Excel de los informes baja con formato real (29/12/2026).

Pedido del dueño: en todo informe con fechas e importes en $, el .xlsx tiene que traer la fecha como fecha
de Excel (dd/mm/aaaa) y los importes como número con formato $, para ordenar, filtrar y sumar sin convertir.
Recorre los informes con datos sembrados, baja cada Excel y comprueba, columna por columna según el
encabezado, que las fechas sean fechas (sin correrse un día) y los importes números con '$'.

Correr (server en :8765):  python tests/e2e/test_informes_excel_formatos.py
"""
import datetime
import io
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

import openpyxl
from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed

# informe -> (encabezados de fecha, encabezados de fecha y hora, encabezados de importe)
ESPERADO = {
    "ventas_producto": ([], [], ["Costo actual", "Precio actual", "Costo total", "Venta total", "Utilidad"]),
    "ventas_lineas": (["Fecha"], [], ["Precio unitario", "Descuento ítem", "Subtotal", "Costo unitario"]),
    "ventas_transaccion": (["Fecha"], [], ["Subtotal", "Descuento", "Total"]),
    "resumen_diario": (["Fecha"], [], ["Cobranza de ventas", "Total recibido", "Efectivo", "Egresos", "Neto"]),
    "stock_muerto": (["Última venta"], [], ["Costo unitario", "Costo inmovilizado"]),
    "salidas_stock": ([], [], ["Valor a costo", "Valor a precio de venta"]),
    "compras_proveedor": (["Fecha"], [], ["Neto", "IVA 21%", "Total"]),
}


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

        page.evaluate("""() => {
          const db = window.SGA_DB, now = new Date();
          const suc = db.query('SELECT id FROM sucursales LIMIT 1')[0].id;
          const usr = db.query('SELECT id FROM usuarios LIMIT 1')[0].id;
          const prov = db.query('SELECT id FROM proveedores LIMIT 1')[0].id;
          const prod = db.query('SELECT id FROM productos WHERE activo = 1 LIMIT 1')[0].id;
          const iso = now.toISOString(), hoy = iso.slice(0, 10);
          const hace = new Date(now.getTime() - 5 * 60000).toISOString();
          db.run(`INSERT INTO ventas (id, sucursal_id, usuario_id, fecha, subtotal, descuento, total, estado, sync_status, updated_at)
                  VALUES ('xf-v1', ?, ?, ?, 300, 0, 300, 'completada', 'pending', ?)`, [suc, usr, hace, iso]);
          db.run(`INSERT INTO venta_items (id, venta_id, producto_id, cantidad, precio_unitario, costo_unitario, descuento_item, subtotal)
                  VALUES ('xf-i1', 'xf-v1', ?, 2, 150, 90, 0, 300)`, [prod]);
          db.run(`INSERT INTO consumo_interno (id, producto_id, sucursal_id, usuario_id, cantidad, costo_unitario, precio_venta_unitario, motivo, fecha, sync_status, updated_at)
                  VALUES ('xf-ci', ?, ?, ?, 2, 50, 80, 'rotura', ?, 'pending', ?)`, [prod, suc, usr, hace, iso]);
          db.run(`INSERT INTO compras (id, sucursal_id, proveedor_id, usuario_id, fecha, numero_factura, total, estado,
                    condicion_compra, subtotal_neto, iva_21, sync_status, updated_at)
                  VALUES ('xf-c1', ?, ?, ?, ?, '0001', 1210, 'confirmada', 'Factura A', 1000, 210, 'pending', ?)`, [suc, prov, usr, hoy, iso]);
        }""")
        hoy = datetime.date.today()

        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(400)

        for rep, (fechas, fechas_hora, importes) in ESPERADO.items():
            page.select_option("#inf-sel-reporte", rep)
            page.locator("#inf-btn-generar").click()
            page.wait_for_timeout(700)
            with page.expect_download() as dl:
                page.locator("#inf-btn-excel").click()
            ws = openpyxl.load_workbook(io.BytesIO(open(dl.value.path(), "rb").read())).active
            fila_h = next((r for r in ws.iter_rows(min_row=1, max_row=6) if r[0].value and any(c.value in (fechas + importes) for c in r)), None)
            assert fila_h, f"[{rep}] no encuentro el encabezado"
            cols = {c.value: c.column - 1 for c in fila_h if c.value}
            datos = [r for r in ws.iter_rows(min_row=fila_h[0].row + 1) if any(c.value not in (None, "") for c in r)]
            assert datos, f"[{rep}] el Excel no trae filas de datos (hay que sembrar mas)"
            for h in fechas:
                for r in datos:
                    c = r[cols[h]]
                    if c.value in (None, "", "Nunca"):
                        continue
                    assert isinstance(c.value, datetime.datetime), f"[{rep}] '{h}' no es fecha de Excel: {c.value!r}"
                    assert "yyyy" in c.number_format.lower(), f"[{rep}] '{h}' sin formato de fecha: {c.number_format}"
                    assert abs((c.value.date() - hoy).days) <= 1, f"[{rep}] '{h}' fuera de lugar: {c.value!r}"
                    assert c.value.hour == 0 and c.value.minute == 0, f"[{rep}] '{h}' trae hora: {c.value!r}"
            for h in importes:
                for r in datos:
                    c = r[cols[h]]
                    if c.value in (None, ""):
                        continue
                    assert isinstance(c.value, (int, float)), f"[{rep}] '{h}' no es numero: {c.value!r}"
                    assert "$" in c.number_format, f"[{rep}] '{h}' sin formato $: {c.number_format}"
            if rep == "salidas_stock":   # la hoja 'Detalle' trae fecha y hora y los importes por movimiento
                wd = openpyxl.load_workbook(io.BytesIO(open(dl.value.path(), "rb").read()))["Detalle"]
                h = {c.value: c.column - 1 for c in wd[1] if c.value}
                f = next(wd.iter_rows(min_row=2))
                assert isinstance(f[h["Fecha"]].value, datetime.datetime) and "hh:mm" in f[h["Fecha"]].number_format, \
                    f"[Detalle] Fecha: {f[h['Fecha']].value!r} {f[h['Fecha']].number_format}"
                assert abs((datetime.datetime.now() - f[h["Fecha"]].value).total_seconds()) < 3600, "[Detalle] la hora esta corrida"
                for n in ("Costo unitario", "Valor a costo", "Valor a precio de venta"):
                    assert "$" in f[h[n]].number_format, f"[Detalle] {n} sin formato $"
            print(f"OK - {rep}: {len(datos)} fila(s), fechas e importes con formato")

        assert not errors, f"Errores JS: {errors}"
        browser.close()
        print("TODO OK")


if __name__ == "__main__":
    main()
