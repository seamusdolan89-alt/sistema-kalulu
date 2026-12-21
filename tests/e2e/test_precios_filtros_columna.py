"""
tests/e2e/test_precios_filtros_columna.py — Informes -> Precios y Etiquetas: filtro y orden por columna
(estilo Excel) y los KPI "Costo subio y precio no" / "Nunca modificaron precio" como filtros.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_precios_filtros_columna.py
"""
import io
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

import openpyxl
from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed
from test_informes_precios_revision import SEED_JS


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1700, "height": 1100}, accept_downloads=True)
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)
        ids = page.evaluate(SEED_JS)
        # Precios distintos para probar el orden; A ya tiene el precio confirmado.
        page.evaluate("""(ids) => {
          const set = (id, p) => window.SGA_DB.run('UPDATE productos SET precio_venta=? WHERE id=?', [p, id]);
          set(ids.A, 900); set(ids.B, 150); set(ids.C, 2000); set(ids.F1, 300); set(ids.F2, 300);
          window.SGA_DB.run('UPDATE productos SET precio_revisado_en=? WHERE id=?', [new Date().toISOString(), ids.A]);
        }""", ids)

        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_selector("#inf-sel-reporte")
        page.locator("#inf-sel-reporte").select_option("precios_etiquetas")
        page.locator("#inf-dias-sin-precio").select_option("0")
        page.locator("#inf-btn-generar").click()
        page.wait_for_selector("[data-col='confirmado']")

        nombres = lambda: page.locator(".inf-table tbody tr[data-pid] td:nth-child(2)").all_inner_texts()
        abrir = lambda col: page.locator(f".inf-col-filtro[data-col='{col}']").click()
        menu = page.locator("#sga-filtro-menu")
        total = len(nombres())
        assert total == 5, nombres()

        # Solo los nunca confirmados.
        abrir("confirmado")
        menu.locator("[data-f='todos']").uncheck()
        menu.locator("input[value='Nunca']").check()
        menu.locator("[data-f='aplicar']").click()
        assert len(nombres()) == 4 and not any("Alfa" in n for n in nombres()), nombres()
        assert "4" in page.locator("#inf-pe-estado").inner_text()
        print("OK: filtrar 'Nunca' en Precio confirmado")

        # El OK no hace desaparecer la fila mientras se trabaja; al volver a filtrar, ya no esta.
        page.locator(f".inf-pe-ok[data-id='{ids['B']}']").click()
        assert any("Beta" in n for n in nombres()) and len(nombres()) == 4, nombres()
        print("OK: la fila no desaparece al dar el OK")
        # Lo revisado sube arriba (test_precios_revisados.py); acá se prueba el orden por columna sin eso.
        page.evaluate("localStorage.removeItem('sga_precios_revisados')")

        # Orden numerico, combinado con el filtro.
        abrir("precio")
        menu.locator("[data-f='asc']").click()
        orden = nombres()
        assert "Gamma" in orden[-1] and len(orden) == 3, orden  # B ya no es "Nunca": sale al recalcular
        abrir("precio")
        menu.locator("[data-f='desc']").click()
        assert "Gamma" in nombres()[0], nombres()
        abrir("confirmado")
        menu.locator("[data-f='limpiar']").click()
        assert len(nombres()) == total and "Beta" in nombres()[-1], nombres()
        abrir("nombre")
        menu.locator("[data-f='asc']").click()
        assert nombres() == sorted(nombres()), nombres()
        print("OK: orden de menor a mayor, de mayor a menor y alfabetico")

        # Exporta lo que se ve.
        with page.expect_download() as d:
            page.locator("#inf-btn-excel").click()
        filas = [r for r in openpyxl.load_workbook(io.BytesIO(open(d.value.path(), "rb").read())).active.iter_rows(values_only=True)]
        planas = [str(c) for r in filas for c in r if str(c).startswith("ZZ")]
        assert planas == nombres(), (planas, nombres())
        print("OK: el Excel sale con lo filtrado y en ese orden")

        # Buscar dentro del menu + Escape cierra sin aplicar.
        abrir("nombre")
        menu.locator("[data-f='buscar']").fill("famil")
        page.keyboard.press("Escape")
        assert menu.count() == 0 and len(nombres()) == total
        abrir("nombre")
        menu.locator("[data-f='buscar']").fill("famil")
        menu.locator("[data-f='aplicar']").click()
        assert len(nombres()) == 2 and all("Familia" in n for n in nombres()), nombres()
        print("OK: buscador del filtro")

        page.locator("#inf-pe-limpiar").click()
        assert len(nombres()) == total

        # KPI como filtro (ida y vuelta).
        for kpi in ("atrasados", "nunca"):
            boton = page.locator(f"[data-pe-kpi='{kpi}']")
            cuantos = int(boton.locator(".inf-kpi-value").inner_text())
            boton.click()
            assert len(nombres()) == cuantos, (kpi, cuantos, nombres())
            assert page.locator(f"[data-pe-kpi='{kpi}']").get_attribute("aria-pressed") == "true"
            page.locator(f"[data-pe-kpi='{kpi}']").click()
            assert len(nombres()) == total
        print("OK: los dos KPI filtran y se quitan con otro clic")
        assert not errores, errores
        browser.close()
    print("\nTODO OK")


if __name__ == "__main__":
    main()
