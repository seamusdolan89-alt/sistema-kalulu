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
import zipfile
import urllib.error
import urllib.request

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "precios_referencia"))

import openpyxl
from playwright.sync_api import sync_playwright

import sepa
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


def zip_sepa():
    """Archivo de Precios Claros en miniatura, con la misma forma que el oficial."""
    def interno(comercio, sucursales, productos):
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            z.writestr("sucursales.csv", "id_bandera|id_sucursal|sucursales_codigo_postal\n" + sucursales)
            z.writestr("productos.csv", "id_producto|id_bandera|id_sucursal|productos_ean|productos_descripcion|productos_precio_lista\n" + productos)
        return b.getvalue()
    salida = io.BytesIO()
    with zipfile.ZipFile(salida, "w") as z:
        # Disco Tortuguitas publica el 0004; la otra cadena tiene dos sucursales y una fuera de zona.
        z.writestr("x/sepa_comercio-sepa-9_2026-12-20_a.zip", interno(9, "2|61|1667\n",
                   "7790000000004|2|61|1|Producto cuatro|800.00\n"))
        z.writestr("x/sepa_comercio-sepa-7_2026-12-20_a.zip", interno(7, "1|1|1640\n1|2|1646\n1|3|5000\n",
                   "7790000000004|1|1|1|x|1000\n7790000000004|1|2|1|x|1400\n7790000000004|1|3|1|x|9999\n"
                   "7790000000001|1|1|1|x|1500\n\nÚltima actualización: 2026-12-20\n"))
    return salida


def main():
    indice = sepa.indexar(zip_sepa())
    assert indice["fecha"] == "2026-12-20", indice
    assert indice["productos"]["7790000000004"] == [800.0, "Producto cuatro", 1000.0, 2, 800.0, 1200.0], indice
    sepa._estado.update(indice=indice, revisado=float("inf"))     # sin bajar nada

    servidor.pedir_disco = disco_falso
    servidor.PUERTO = 7799
    servidor.HOSTS = {"127.0.0.1:7799"}
    local = servidor.Servidor(("127.0.0.1", servidor.PUERTO), servidor.Pedidos)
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
        # La pantalla llama al 7789; se desvía al servidor de este test.
        def desviar(route):
            try:
                pedido = route.request
                resp = route.fetch(url=pedido.url.replace(":7789/", ":7799/"),
                                   headers=dict(pedido.all_headers(), host="127.0.0.1:7799"))
                route.fulfill(response=resp)
            except Exception:
                route.abort()
        context.route("http://127.0.0.1:7789/**", desviar)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)
        ids = page.evaluate(SEED_JS)
        page.evaluate("""(ids) => {
          const db = window.SGA_DB;
          [['A', '7790000000001', 1200], ['B', '7790000000002', 150], ['C', '7790000000003', 500], ['F1', '7790000000004', 900]].forEach(([k, cod, precio]) => {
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
        # A: Disco sale de la web (no publica en Precios Claros) y el típico de Precios Claros.
        assert page.locator(f"tr[data-pid='{ids['A']}'] .inf-pe-vszona").inner_text().strip() == "-20%"
        # F1: está en Precios Claros, no hace falta la web.
        d = celdas("F1")
        assert "800" in d[0] and d[1] in ("+12%", "+13%"), d
        assert page.locator(f"tr[data-pid='{ids['F1']}'] .inf-pe-vszona").inner_text().strip() == "-10%"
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
