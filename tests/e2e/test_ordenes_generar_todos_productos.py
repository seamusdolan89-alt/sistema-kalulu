"""
tests/e2e/test_ordenes_generar_todos_productos.py — Órdenes de Compra: generar con
"Traer todos los productos del proveedor" (7/12/2026).

Pedido del dueño: poder armar una orden con TODO el catálogo activo de un proveedor,
no solo lo que está en o por debajo del stock mínimo, para revisar su comportamiento
completo (ventas, vencimientos, stock) desde la misma pantalla — sin perder el
comportamiento de siempre (solo lo que necesita reposición) cuando no se pide esto.

generarOrdenCompra(proveedorId, sucursalId, opts) ahora acepta
opts.todosLosProductos:
  - false/ausente (default): como siempre — solo productos con stock <= mínimo,
    sin los pausados.
  - true: TODOS los productos activos del proveedor, incluidos los pausados y los
    que ya tienen stock de sobra (estos últimos entran con cantidad sugerida 0 —
    no se les fuerza un pedido).

El modal "Generar órdenes" (botón "+ Nueva Orden") tiene un checkbox nuevo
("ord-generar-todos") que controla esto para las órdenes que genera.

Correr (server en :8765):  python tests/e2e/test_ordenes_generar_todos_productos.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed

SCREENSHOT_DIR = os.path.join(os.path.dirname(__file__), "screenshots")

SEMBRAR = """() => {
  const db = window.SGA_DB, suc = window.SGA_Auth.getCurrentUser().sucursal_id;
  db.run('DELETE FROM stock_movimientos'); db.run('DELETE FROM stock'); db.run('DELETE FROM producto_sustitutos');
  db.run('UPDATE productos SET activo = 0');
  const prov = 'provTodosTest';
  db.run("INSERT OR IGNORE INTO proveedores (id, razon_social, activo) VALUES (?, 'Proveedor Prueba Todos', 1)", [prov]);
  const ins = (t, o) => db.run(`INSERT INTO ${t} (${Object.keys(o)}) VALUES (${Object.keys(o).map(() => '?')})`, Object.values(o));
  const producto = (id, nombre, stockMin, stockReal, pausado) => {
    ins('productos', { id, nombre, activo: 1, costo: 1, precio_venta: 2, stock_minimo: stockMin, cant_pedido: 6,
      proveedor_principal_id: prov,
      pausa_reposicion: pausado ? 1 : 0, pausa_reposicion_hasta: pausado ? '2099-01-01' : null });
    ins('stock_movimientos', { id: 'saldo_inicial:' + id + ':' + suc, producto_id: id, sucursal_id: suc,
      delta: stockReal, tipo: 'ajuste', fecha: new Date().toISOString() });
    ins('stock', { producto_id: id, sucursal_id: suc, cantidad: stockReal });
  };
  producto('pA', 'A Necesita Reposicion', 10, 2, false);   // bajo minimo -> entra siempre
  producto('pB', 'B Con Stock De Sobra', 10, 50, false);   // con stock de sobra -> solo en modo "todos", sugerida 0
  producto('pC', 'C Pausado', 10, 1, true);                // pausado y bajo minimo -> solo en modo "todos"
  return { suc, prov };
}"""


def main():
    os.makedirs(SCREENSHOT_DIR, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1700, "height": 1000})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))

        login_via_seed(page, admin_pos=True)
        page.evaluate("window.location.hash = 'ordenes'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(500)
        info = page.evaluate(SEMBRAR)

        # 1) Comportamiento de siempre, sin tocar nada: solo lo que necesita reposición.
        normal = page.evaluate("([p, s]) => window.SGA_Ordenes.generarOrdenCompra(p, s)",
                                [info["prov"], info["suc"]])
        assert normal["success"] and normal["ordenId"], normal
        items_normal = page.evaluate(
            "(o) => window.SGA_DB.query('SELECT producto_id FROM orden_compra_items WHERE orden_id = ?', [o])",
            normal["ordenId"])
        ids_normal = sorted(r["producto_id"] for r in items_normal)
        assert ids_normal == ["pA"], f"esperaba solo pA, salio {ids_normal}"
        print("OK - comportamiento de siempre sin cambios: solo trae pA")

        # 2) todosLosProductos:true -> trae también el de sobra (sugerida 0) y el pausado.
        todos = page.evaluate(
            "([p, s]) => window.SGA_Ordenes.generarOrdenCompra(p, s, {todosLosProductos: true})",
            [info["prov"], info["suc"]])
        assert todos["success"] and todos["ordenId"], todos
        items_todos = page.evaluate(
            "(o) => window.SGA_DB.query('SELECT producto_id, cantidad_sugerida FROM orden_compra_items WHERE orden_id = ?', [o])",
            todos["ordenId"])
        by_id = {r["producto_id"]: r["cantidad_sugerida"] for r in items_todos}
        assert set(by_id.keys()) == {"pA", "pB", "pC"}, by_id
        assert by_id["pA"] == 6, by_id   # necesita reposición -> sugiere cant_pedido
        assert by_id["pB"] == 0, by_id   # stock de sobra -> no se fuerza pedido
        assert by_id["pC"] == 6, by_id   # pausado, pero igual se incluye para revisar
        print("OK - todosLosProductos: trae pA+pB+pC (pausado incluido), pB con sugerida 0")

        # 3) Flujo real por UI: botón "Nueva Orden" -> tildar "todos" -> generar.
        page.locator("#ord-btn-generar").click()
        page.wait_for_timeout(200)
        checkbox_todos = page.locator("#ord-generar-todos")
        assert checkbox_todos.count() == 1, "falta el checkbox de 'todos los productos' en el modal"
        checkbox_todos.check()
        page.locator(f"#ord-generar-body input.ord-prov-check[value='{info['prov']}']").check()
        page.locator("#ord-generar-ok").click()
        page.wait_for_timeout(500)
        filas = page.locator("#ord-root table tbody tr").count()
        assert filas == 3, f"esperaba 3 filas en la tabla tras generar con 'todos', salieron {filas}"
        print("OK - UI: checkbox 'todos' + Generar -> las 3 filas quedan en la orden")

        fila_pc = page.locator("#ord-root table tbody tr", has_text="C Pausado")
        assert fila_pc.locator(".ord-tag-pausado").count() == 1, "la fila del producto pausado no muestra la etiqueta PAUSADO"
        assert page.locator("#ord-root table tbody .ord-tag-pausado").count() == 1, \
            "solo pC está pausado, no debería haber mas de una etiqueta PAUSADO"
        print("OK - UI: el producto pausado (pC) muestra la etiqueta PAUSADO; pA y pB no")

        # 4) Y sin tildar el checkbox, el modal sigue generando como siempre (solo pA).
        page.locator("#ord-btn-generar").click()
        page.wait_for_timeout(200)
        page.locator(f"#ord-generar-body input.ord-prov-check[value='{info['prov']}']").check()
        page.locator("#ord-generar-ok").click()
        page.wait_for_timeout(500)
        filas_normales = page.locator("#ord-root table tbody tr").count()
        assert filas_normales == 1, f"esperaba 1 fila (solo pA) sin tildar 'todos', salieron {filas_normales}"
        print("OK - UI: sin tildar 'todos', el modal sigue generando solo lo que necesita reposición")

        assert not errors, errors
        print("\nTODO OK — test_ordenes_generar_todos_productos")
        browser.close()


if __name__ == "__main__":
    main()
