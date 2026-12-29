"""
tests/e2e/test_informes_iva_cobros.py — informe "Cobros por medio e IVA ventas vs compras" (29/12/2026).

Pedido del dueño: cuánto se recibió por cada medio de pago, cuánto se vendió a IVA 21% / 10,5% y
cuánto se compró por alícuota, para ver si las facturas de venta y de compra son razonables.

Datos: producto A (IVA 21) y B (IVA 10,5); venta 1 = A por 121 en efectivo; venta 2 = B por 110,5
(60 por Mercado Pago + 50,5 fiado); una venta anulada (no cuenta); compra con A neto 200 y B neto 50.
Esperado: recibido 181 (Efectivo 121 / MP 60; el fiado 50,5 NO entra); neto vendido 100 + 100;
IVA débito 21 + 10,5; IVA crédito 42 + 5,25.

Correr (server en :8765):  python tests/e2e/test_informes_iva_cobros.py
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
        login_via_seed(page, admin_pos=False)

        claves = page.evaluate("() => (window.SGA_PERMISOS_DEF || []).map(p => p.key)")
        assert "can_informes_iva_cobros" in claves, "falta el permiso can_informes_iva_cobros"

        prods = page.evaluate("() => window.SGA_DB.query('SELECT id FROM productos WHERE activo = 1 LIMIT 2')")
        pa, pb = prods[0]["id"], prods[1]["id"]
        page.evaluate("""([a, b]) => {
          const db = window.SGA_DB, now = new Date().toISOString();
          const suc = db.query('SELECT id FROM sucursales LIMIT 1')[0].id;
          const usr = db.query('SELECT id FROM usuarios LIMIT 1')[0].id;
          db.run("UPDATE productos SET iva = '21' WHERE id = ?", [a]);
          db.run("UPDATE productos SET iva = '10.5' WHERE id = ?", [b]);
          const venta = (id, total, estado) => db.run(
            `INSERT INTO ventas (id, sucursal_id, usuario_id, fecha, subtotal, descuento, total, estado, sync_status, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'pending', ?)`, [id, suc, usr, now, total, total, estado, now]);
          const item = (id, v, p, sub) => db.run(
            `INSERT INTO venta_items (id, venta_id, producto_id, cantidad, precio_unitario, costo_unitario, descuento_item, subtotal)
             VALUES (?, ?, ?, 1, ?, 10, 0, ?)`, [id, v, p, sub, sub]);
          const pago = (id, v, medio, monto) => db.run(
            'INSERT INTO venta_pagos (id, venta_id, medio, monto) VALUES (?, ?, ?, ?)', [id, v, medio, monto]);
          venta('iva-v1', 121, 'completada'); item('iva-i1', 'iva-v1', a, 121); pago('iva-p1', 'iva-v1', 'efectivo', 121);
          venta('iva-v2', 110.5, 'completada'); item('iva-i2', 'iva-v2', b, 110.5);
          pago('iva-p2', 'iva-v2', 'mercadopago', 60); pago('iva-p3', 'iva-v2', 'cuenta_corriente', 50.5);
          venta('iva-v3', 999, 'anulada'); item('iva-i3', 'iva-v3', a, 999); pago('iva-p4', 'iva-v3', 'efectivo', 999);
          const hoy = now.slice(0, 10);
          db.run(`INSERT INTO compras (id, sucursal_id, fecha, total, subtotal_neto, estado, sync_status, updated_at)
                  VALUES ('iva-c1', ?, ?, 300, 250, 'confirmada', 'pending', ?)`, [suc, hoy, now]);
          db.run(`INSERT INTO compra_items (id, compra_id, producto_id, cantidad, subtotal, iva, tipo) VALUES ('iva-ci1', 'iva-c1', ?, 1, 200, '21', 'producto')`, [a]);
          db.run(`INSERT INTO compra_items (id, compra_id, producto_id, cantidad, subtotal, iva, tipo) VALUES ('iva-ci2', 'iva-c1', ?, 1, 50, '10.5', 'producto')`, [b]);
        }""", [pa, pb])

        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(400)
        opts = page.locator("#inf-sel-reporte option").all_inner_texts()
        assert "Cobros por medio e IVA ventas vs compras" in opts, opts
        page.select_option("#inf-sel-reporte", "iva_cobros")
        page.locator("#inf-btn-generar").click()
        page.wait_for_timeout(600)
        res = page.locator("#inf-results")
        tablas = res.locator("table")
        assert tablas.count() == 2, res.inner_text()[:800]

        cobros = tablas.nth(0).inner_text().replace("\xa0", " ")
        assert "Efectivo" in cobros and "121" in cobros and "60" in cobros, cobros
        assert "181" in cobros, f"total recibido 181: {cobros}"
        assert "999" not in cobros and "50,5" not in cobros, f"ni la anulada ni el fiado entran: {cobros}"
        assert "66,9%" in cobros and "33,1%" in cobros, f"% sobre 181 (121 -> 66,9%): {cobros}"
        print("OK 1: plata recibida por medio, sin fiado ni anuladas")

        iva = [l.replace("\xa0", " ") for l in tablas.nth(1).locator("tbody tr").all_inner_texts()]
        f21, f105 = iva[0], iva[1]
        assert "IVA 21%" in f21 and "121" in f21 and "100" in f21 and "21" in f21 and "200" in f21, f21
        assert "IVA 10,5%" in f105 and "110,5" in f105 and "10,5" in f105 and "50" in f105, f105
        total = tablas.nth(1).locator("tfoot").inner_text().replace("\xa0", " ")
        assert "231,5" in total and "31,5" in total and "47,25" in total, total
        assert "999" not in total
        print("OK 2: vendido y comprado por alícuota, IVA débito y crédito")

        with page.expect_download() as dl:
            page.locator("#inf-btn-csv").click()
        csv = open(dl.value.path(), encoding="utf-8-sig").read()
        assert "Plata recibida" in csv and "IVA 21%" in csv, csv[:600]
        print("OK 3: exporta")

        assert not errors, errors
        browser.close()
        print("TODO OK")


if __name__ == "__main__":
    main()
