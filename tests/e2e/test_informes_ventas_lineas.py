"""
tests/e2e/test_informes_ventas_lineas.py — informe "Ventas por línea de ticket" (23/12/2026).

Pedido del dueño: ver qué se vende en cada ticket para analizar productos complementarios
(reposición y promociones). Una fila por producto vendido, con el mismo N° de venta que
"Ventas por Transacción".

Cubre, con la UI real (Informes -> Generar) y 3 ventas sembradas:
- una fila por ítem (5 líneas), con N° de venta '#'+últimos 6 del id, producto, cantidad y subtotal
- las ventas anuladas NO aparecen
- KPIs: 3 tickets, 5 líneas, 1,67 productos por ticket, 33% de un solo producto
- el CSV trae las 5 líneas con el N° de venta que usa "Ventas por Transacción"
- el permiso can_informes_ventas_lineas existe y el informe figura en el selector del admin

Correr (server en :8765):  python tests/e2e/test_informes_ventas_lineas.py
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
        assert "can_informes_ventas_lineas" in claves, "BUG: falta el permiso can_informes_ventas_lineas en auth.js"

        prods = page.evaluate("() => window.SGA_DB.query('SELECT id, nombre FROM productos WHERE activo = 1 LIMIT 2')")
        assert len(prods) == 2, f"El seed deberia tener >=3 productos: {prods}"
        pa, pb = prods; pc = pb
        r = page.evaluate("""([a, b, c]) => {
          const hoy = new Date();
          const f = (min) => new Date(hoy.getTime() - min * 60000).toISOString();
          const suc = window.SGA_DB.query('SELECT id FROM sucursales LIMIT 1')[0].id;
          const usr = window.SGA_DB.query('SELECT id FROM usuarios LIMIT 1')[0].id;
          const now = new Date().toISOString();
          const venta = (id, min, total, estado) => window.SGA_DB.run(
            `INSERT INTO ventas (id, sucursal_id, usuario_id, fecha, subtotal, descuento, total, estado, sync_status, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'pending', ?)`, [id, suc, usr, f(min), total, total, estado, now]);
          const item = (id, v, p, cant, pu, sub) => window.SGA_DB.run(
            `INSERT INTO venta_items (id, venta_id, producto_id, cantidad, precio_unitario, costo_unitario, descuento_item, subtotal)
             VALUES (?, ?, ?, ?, ?, 1, 0, ?)`, [id, v, p, cant, pu, sub]);
          venta('vlin-aaa111', 5, 300, 'completada');
          item('vl-1', 'vlin-aaa111', a, 2, 100, 200); item('vl-2', 'vlin-aaa111', b, 1, 100, 100);
          venta('vlin-bbb222', 10, 450, 'completada');
          item('vl-3', 'vlin-bbb222', a, 1, 150, 150); item('vl-4', 'vlin-bbb222', c, 2, 150, 300);
          venta('vlin-ccc333', 15, 777, 'completada');
          item('vl-5', 'vlin-ccc333', b, 1, 777, 777);
          venta('vlin-ddd444', 20, 999, 'anulada');
          item('vl-6', 'vlin-ddd444', c, 1, 999, 999);
          return suc;
        }""", [pa["id"], pb["id"], pc["id"]])

        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(400)
        opts = page.locator("#inf-sel-reporte option").all_inner_texts()
        assert "Ventas por línea de ticket" in opts, f"BUG: el informe no esta en el selector: {opts}"
        page.select_option("#inf-sel-reporte", "ventas_lineas")
        page.locator("#inf-btn-generar").click()
        page.wait_for_timeout(600)
        res = page.locator("#inf-results")
        txt = res.inner_text()
        filas = res.locator("tbody tr")
        assert filas.count() == 5, f"BUG: esperaba 5 lineas (la venta anulada no cuenta), hay {filas.count()}:\n{txt[:800]}"
        assert "#aaa111" in txt and "#bbb222" in txt and "#ccc333" in txt, f"Faltan N° de venta: {txt[:800]}"
        assert "#ddd444" not in txt and "999" not in txt, f"BUG: aparece la venta anulada: {txt[:800]}"
        for p_ in prods:
            assert p_["nombre"] in txt, f"Falta el producto {p_['nombre']}"
        kpis = [k.replace("\n", " ").upper() for k in res.locator(".inf-kpi").all_inner_texts()]
        assert any(k.startswith("TICKETS") and k.endswith(" 3") for k in kpis), f"KPI tickets: {kpis}"
        assert any(k.startswith("LÍNEAS") and k.endswith(" 5") for k in kpis), f"KPI lineas: {kpis}"
        assert any(k.startswith("PRODUCTOS POR TICKET") and ("1,67" in k) for k in kpis), f"KPI prod/ticket: {kpis}"
        assert any(k.startswith("TICKETS DE UN SOLO PRODUCTO") and "33%" in k for k in kpis), f"KPI 1 producto: {kpis}"
        print("OK - 5 lineas, anulada excluida, KPIs correctos")

        with page.expect_download() as dl:
            page.locator("#inf-btn-csv").click()
        csv = open(dl.value.path(), encoding="utf-8-sig").read()
        lineas = [l for l in csv.splitlines() if l.startswith("#")]
        assert len(lineas) == 5, f"BUG: el CSV deberia traer 5 lineas, trae {len(lineas)}:\n{csv[:800]}"
        assert sum(1 for l in lineas if l.startswith("#aaa111")) == 2, f"ticket aaa111 deberia tener 2 lineas: {lineas}"
        print("OK - el CSV exporta una fila por producto con el N° de venta")

        assert not errors, f"Errores JS: {errors}"
        browser.close()
        print("TODO OK")


if __name__ == "__main__":
    main()
