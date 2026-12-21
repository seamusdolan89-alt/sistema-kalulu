"""
tests/e2e/test_precios_referencia_disco.py — "Comparar con Disco" en Informes -> Precios y Etiquetas.

Prueba la pantalla contra el programa local REAL (precios_referencia/servidor.py) levantado acá,
con Disco reemplazado por datos fijos: no sale nada a internet.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_precios_referencia_disco.py
"""
import io
import os
import sys
import threading
import urllib.error
import urllib.request

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "precios_referencia"))

import openpyxl
from playwright.sync_api import sync_playwright

import servidor
from helpers import block_firebase, enable_dev_mode, login_via_seed
from test_informes_precios_revision import SEED_JS

# código -> (stock en Tortuguitas, stock en otra tienda, precio)
FALSO = {"7790000000001": (True, True, 1000), "7790000000002": (False, True, 200),
         "7790000000003": (False, False, 300)}


def disco_falso(ruta, datos=None):
    if "products/search" in ruta:
        ean = ruta.rsplit(":", 1)[1]
        if ean not in FALSO:
            return []
        return [{"productName": "Disco " + ean, "link": "https://www.disco.com.ar/x/p",
                 "items": [{"ean": ean, "itemId": ean}]}]
    item = datos["items"][0]
    local, otra, precio = FALSO[item["id"]]
    hay = local if item["seller"] == servidor.TIENDA else otra
    return {"items": [{"sellingPrice": precio * 100, "availability": "available" if hay else "withoutStock"}]}


def main():
    servidor.pedir_disco = disco_falso
    local = servidor.ThreadingHTTPServer(("127.0.0.1", servidor.PUERTO), servidor.Pedidos)
    threading.Thread(target=local.serve_forever, daemon=True).start()

    # Una web ajena no puede usarlo.
    try:
        urllib.request.urlopen(urllib.request.Request(
            "http://127.0.0.1:%d/estado" % servidor.PUERTO, headers={"Origin": "https://otra.example"}))
        raise AssertionError("aceptó un origen ajeno")
    except urllib.error.HTTPError as e:
        assert e.code == 403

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
        page.evaluate("""(ids) => {
          const db = window.SGA_DB;
          [['A', '7790000000001', 1200], ['B', '7790000000002', 150], ['C', '7790000000003', 500]].forEach(([k, cod, precio]) => {
            db.run('DELETE FROM codigos_barras WHERE producto_id=?', [ids[k]]);
            db.run('INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?,?,?,1)', ['cb-ref-' + k, ids[k], cod]);
            db.run('UPDATE productos SET precio_venta=? WHERE id=?', [precio, ids[k]]);
          });
        }""", ids)

        page.evaluate("window.location.hash = 'informes'")
        page.wait_for_selector("#inf-sel-reporte")
        page.locator("#inf-sel-reporte").select_option("precios_etiquetas")
        page.locator("#inf-dias-sin-precio").select_option("0")
        page.locator("#inf-btn-generar").click()
        page.wait_for_selector("#inf-btn-disco")
        assert page.locator("[data-col='disco']").count() == 0, "sin consultar no hay columnas"

        page.locator("#inf-btn-disco").click()
        page.wait_for_selector(".inf-pe-disco")

        def celdas(clave):
            fila = page.locator(f"tr[data-pid='{ids[clave]}']")
            return (" ".join(fila.locator(".inf-pe-disco").inner_text().split()),
                    fila.locator(".inf-pe-vsdisco").inner_text().strip())

        a, b, c = celdas("A"), celdas("B"), celdas("C")
        assert "1.000" in a[0] and a[1] == "+20%", a
        assert "otra tienda" in b[0] and b[1] == "-25%", b
        assert "Sin stock" in c[0] and c[1] == "—", c
        assert "No encontrado" in " ".join(page.locator(".inf-pe-disco").all_inner_texts())

        with page.expect_download() as descarga:
            page.locator("#inf-btn-excel").click()
        ws = openpyxl.load_workbook(io.BytesIO(open(descarga.value.path(), "rb").read()), data_only=True).active
        filas = list(ws.iter_rows(values_only=True))
        cab = next(f for f in filas if f and "Precio Disco" in f)
        fila_a = next(f for f in filas if f[0] == "7790000000001")
        assert fila_a[cab.index("Precio Disco")] == 1000 and fila_a[cab.index("Mi precio vs Disco %")] == 20, fila_a

        # Con el programa cerrado avisa y no pierde lo ya consultado.
        local.shutdown()
        local.server_close()
        avisos = []
        page.on("dialog", lambda d: avisos.append(d.message))
        page.locator("#inf-btn-disco").click()
        page.wait_for_function("document.querySelector('#inf-btn-disco')?.disabled === false")
        assert avisos and "no está abierto" in avisos[0], avisos
        assert "1.000" in celdas("A")[0]

        assert not errores, errores
        browser.close()
    print("OK test_precios_referencia_disco")


if __name__ == "__main__":
    main()
