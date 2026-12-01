"""
tests/e2e/test_operaciones_stock_salidas.py — Rotura, Vencimiento y Consumo
Interno (los 3 tipos de "salida de stock sin venta", todos viven en la
tabla consumo_interno distinguidos por `motivo`) y el informe agregado
"Salidas de Stock (no venta)" (commit 7dd1082) que los agrupa por persona,
valuados a costo y a precio de venta, con filtro por tipo.

Regresión implícita del fix de ese mismo commit: el CHECK constraint de
`stock_ajustes` no incluía 'vencimiento', asi que cada vencimiento fallaba
en silencio al guardar su espejo ahi (run() no propaga errores) — si eso
volviera a romperse, el informe seguiria funcionando iguial (lee de
consumo_interno, no de stock_ajustes) asi que este test no lo detectaria
por si solo, pero confirma que el flujo end-to-end de vencimientos no
tira errores de JS al confirmar.

Correr (server ya levantado en :8765, ver README.md):

    python tests/e2e/test_operaciones_stock_salidas.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed, assert_stock_integro

SCREENSHOT_DIR = os.path.join(os.path.dirname(__file__), "screenshots")


def registrar_salida(page, hash_modulo, query, boton_texto):
    page.evaluate(f"window.location.hash = '{hash_modulo}'")
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(400)
    page.locator("#ci-search-input").click()
    page.keyboard.type(query, delay=20)
    page.wait_for_timeout(400)
    page.locator("#ci-search-dropdown .sri").click()
    page.wait_for_timeout(300)
    if hash_modulo == "consumo_interno":
        page.select_option("#ci-motivo", "uso_interno")
    page.get_by_role("button", name=boton_texto, exact=True).click()
    page.wait_for_timeout(500)


def main():
    os.makedirs(SCREENSHOT_DIR, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1700, "height": 1300})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)

        page = context.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.on("dialog", lambda d: d.accept())

        print("--- Login POS (sga.db) + seed ---")
        login_via_seed(page, admin_pos=False)

        print("--- Registrar Rotura: Coca-Cola 2L x1 ($50 costo / $95 venta) ---")
        registrar_salida(page, "roturas", "Coca", "Registrar rotura")

        print("--- Registrar Vencimiento: Detergente 500ml x1 ($30 costo / $65 venta) ---")
        registrar_salida(page, "vencimientos", "Deterg", "Registrar vencimiento")

        print("--- Registrar Consumo Interno: Coca-Cola 2L x1 ($50 costo / $95 venta) ---")
        registrar_salida(page, "consumo_interno", "Coca", "Registrar consumo")

        rows = page.evaluate("""
          () => window.SGA_DB.query(
            "SELECT motivo, cantidad FROM consumo_interno ORDER BY fecha"
          )
        """)
        assert [r["motivo"] for r in rows] == ["rotura", "vencimiento", "uso_interno"], (
            f"No se registraron los 3 movimientos esperados: {rows}"
        )

        print("--- Informe: Salidas de Stock (no venta), todos los tipos ---")
        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(400)
        page.select_option("#inf-sel-reporte", "salidas_stock")
        page.wait_for_timeout(300)
        page.locator("#inf-btn-generar").click()
        page.wait_for_timeout(600)
        page.screenshot(path=os.path.join(SCREENSHOT_DIR, "salidas_stock_todos.png"), full_page=True)

        report_text = page.locator("#app").inner_text()
        # Total: costo 50+30+50=130, venta 95+65+95=255
        assert "130,00" in report_text, f"Valor a costo total esperado $130,00 no aparece: {report_text[:600]!r}"
        assert "255,00" in report_text, f"Valor a venta total esperado $255,00 no aparece: {report_text[:600]!r}"

        print("--- Detalle: una fila por salida, filtro por persona y exportacion ---")
        filas = page.locator("#inf-sal-tabla tbody tr")
        assert filas.count() == 3, f"El detalle deberia tener las 3 salidas: {filas.count()}"
        detalle = page.locator("#inf-sal-detalle").inner_text()
        for texto in ["Rotura", "Vencimiento", "Consumo", "Observaciones".upper()]:
            assert texto.lower() in detalle.lower(), f"Falta {texto!r} en el detalle: {detalle[:600]!r}"
        nombres = page.evaluate("""() => window.SGA_DB.query(
            `SELECT p.nombre FROM consumo_interno ci JOIN productos p ON p.id = ci.producto_id`).map(r => r.nombre)""")
        assert all(n in detalle for n in nombres), (nombres, detalle[:600])
        # otra persona con una salida propia: al elegirla queda solo lo suyo
        page.evaluate("""() => {
          const db = window.SGA_DB, now = new Date().toISOString();
          const base = db.query(`SELECT * FROM consumo_interno LIMIT 1`)[0];
          db.run(`INSERT INTO usuarios (id, nombre, username, password_hash, rol) VALUES ('u-otra', 'Otra Persona', 'otra', 'x', 'cajero')`);
          db.run(`INSERT INTO consumo_interno (id, producto_id, sucursal_id, usuario_id, registrado_por_usuario_id,
                    cantidad, costo_unitario, precio_venta_unitario, motivo, observaciones, fecha)
                  VALUES ('ci-otra', ?, ?, 'u-otra', ?, 2, 0, 0, 'muestra', 'para probar', ?)`,
                 [base.producto_id, base.sucursal_id, base.usuario_id, now]);
        }""")
        page.locator("#inf-btn-generar").click()
        page.wait_for_timeout(600)
        assert filas.count() == 4
        page.locator(".inf-sal-persona button", has_text="Otra Persona").click()
        assert filas.count() == 1, page.locator("#inf-sal-detalle").inner_text()
        propio = filas.first.inner_text()
        assert "Muestra" in propio and "para probar" in propio and "cargó" in propio, propio
        with page.expect_download() as descarga:
            page.locator("#inf-btn-csv").click()
        csv = open(descarga.value.path(), encoding="utf-8-sig").read()
        assert "Detalle" in csv and "para probar" in csv, csv[:900]
        assert csv.split("Detalle", 1)[1].strip().count("\n") == 1, "El CSV debe traer el detalle que se esta viendo"
        with page.expect_download():
            page.locator("#inf-btn-excel").click()
        page.locator("#inf-sal-todas").click()
        assert filas.count() == 4
        page.evaluate("() => window.SGA_DB.run(`DELETE FROM consumo_interno WHERE id = 'ci-otra'`)")

        print("--- Filtrar por Rotura: debe quedar solo esa fila ---")
        page.select_option("#inf-tipo-salida", "rotura")
        page.wait_for_timeout(200)
        page.locator("#inf-btn-generar").click()
        page.wait_for_timeout(600)
        page.screenshot(path=os.path.join(SCREENSHOT_DIR, "salidas_stock_rotura.png"), full_page=True)

        filtered_text = page.locator("#app").inner_text()
        assert filas.count() == 1, "El detalle debe respetar el filtro por tipo"
        assert "50,00" in filtered_text, f"Valor a costo de la rotura ($50,00) no aparece: {filtered_text[:600]!r}"
        assert "95,00" in filtered_text, f"Valor a venta de la rotura ($95,00) no aparece: {filtered_text[:600]!r}"
        assert "130,00" not in filtered_text, "El filtro por Rotura no deberia incluir el total sin filtrar ($130,00)"

        print("--- Cada motivo cae en su tipo: los ajustes ya no son consumo ---")
        page.evaluate("""() => {
          const db = window.SGA_DB, now = new Date().toISOString();
          const base = db.query(`SELECT * FROM consumo_interno LIMIT 1`)[0];
          // cantidades distintas para reconocer cada suma
          [['ajuste', 10], ['Ajuste de stock', 20], ['Rotura', 100], ['Devolución — producto defectuoso', 200],
           ['Devolución — producto vencido', 1000], ['Consumo', 5], ['limpieza', 2]].forEach(([motivo, n], i) =>
            db.run(`INSERT INTO consumo_interno (id, producto_id, sucursal_id, usuario_id, cantidad,
                      costo_unitario, precio_venta_unitario, motivo, fecha) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
                   ['tipo-' + i, base.producto_id, base.sucursal_id, base.usuario_id, n, motivo, now]));
        }""")

        def generar(tipo):
            page.select_option("#inf-tipo-salida", tipo)
            page.locator("#inf-btn-generar").click()
            page.wait_for_timeout(600)
            celdas = page.locator(".inf-sal-persona").first.locator("td").all_inner_texts()
            return celdas, filas.count()

        celdas, n = generar("todos")
        # base: 1 consumo + 1 rotura + 1 vencimiento
        assert celdas[3:7] == ["8,00", "301,00", "1.001,00", "30,00"], celdas
        assert n == 10, n
        for tipo, unidades, cuantas in [("consumo", "8,00", 3), ("rotura", "301,00", 3),
                                        ("vencimiento", "1.001,00", 2), ("ajuste", "30,00", 2)]:
            celdas, n = generar(tipo)
            assert (celdas[2], n) == (unidades, cuantas), (tipo, celdas, n)
        assert "Ajuste de stock" in page.locator("#inf-sal-tabla").inner_text()

        print("--- Filtro por motivo, sin elegir persona ---")
        page.select_option("#inf-tipo-salida", "todos")
        def con_motivo(motivo):
            page.select_option("#inf-motivo-salida", motivo)
            page.locator("#inf-btn-generar").click()
            page.wait_for_timeout(600)
            return filas.count(), page.locator("#inf-sal-tabla").inner_text() if filas.count() else ""
        n, texto = con_motivo("Limpieza y mantenimiento")
        assert n == 1 and "Limpieza y mantenimiento" in texto and "Consumo" not in texto.replace("Consumo Interno", ""), (n, texto)
        n, _ = con_motivo("Rotura")   # 'rotura' y 'Rotura' son el mismo motivo para quien mira
        assert n == 2, n
        n, _ = con_motivo("")
        assert n == 10, n

        page.evaluate("() => window.SGA_DB.run(`DELETE FROM consumo_interno WHERE id LIKE 'tipo-%'`)")
        assert_stock_integro(page, 'al final de test_operaciones_stock_salidas.py')
        assert not errors, f"Errores JS no capturados en pagina: {errors}"

        print("OK - Rotura/Vencimiento/Consumo Interno + informe Salidas de Stock funcionan correctamente.")
        print(f"Screenshots: {SCREENSHOT_DIR}")

        browser.close()


if __name__ == "__main__":
    main()
