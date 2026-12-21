"""
Buscador de precios de referencia para Kalulu (Informes -> Precios y Etiquetas).

La fuente principal es Precios Claros (sepa.py). La web de Disco solo se consulta para los
productos que Disco Tortuguitas no publica ahí.

Corre en la compu de administración y escucha SOLO en 127.0.0.1. Existe porque el navegador no
puede leer la web de Disco desde otra página (Disco no manda cabeceras CORS). Solo recibe códigos
de barras y devuelve precios: no lee ni toca la base de Kalulu.

    python precios_referencia/servidor.py        (o doble clic en "Iniciar precios.bat")

Solo usa la librería estándar de Python.
"""
import json
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import sepa

PUERTO = 7789
DISCO = 'https://www.disco.com.ar'
CANAL = 33
# Disco Tortuguitas, Av. Patricias Argentinas 851. Las otras dos (zona norte) solo se miran si ahí no hay stock.
TIENDA = 'jumboargentinad061'
OTRAS_TIENDAS = ['jumboargentinad004', 'jumboargentinad028']
COORDENADAS = [-58.755, -34.452]
ORIGENES = re.compile(r'^(https://seamusdolan89-alt\.github\.io|http://(localhost|127\.0\.0\.1)(:\d+)?)$')
HOSTS = {'127.0.0.1:%d' % PUERTO, 'localhost:%d' % PUERTO}
VIGENCIA = 6 * 3600     # segundos que se reutiliza una respuesta
PAUSA = 0.3             # entre pedidos a Disco, para no cargarlo

_cache = {}
_turno = threading.Lock()


def pedir_disco(ruta, datos=None):
    pedido = urllib.request.Request(
        DISCO + ruta,
        data=json.dumps(datos).encode() if datos is not None else None,
        headers={'User-Agent': 'Mozilla/5.0', 'Content-Type': 'application/json', 'Accept': 'application/json'})
    time.sleep(PAUSA)
    with urllib.request.urlopen(pedido, timeout=25) as r:
        return json.loads(r.read().decode('utf-8'))


def buscar_por_codigo(codigo):
    """(producto, item) de Disco cuyo código de barras es EXACTAMENTE el pedido, o None."""
    lista = pedir_disco('/api/catalog_system/pub/products/search?sc=%d&fq=alternateIds_Ean:%s'
                        % (CANAL, urllib.parse.quote(codigo)))
    for producto in lista:
        for item in producto.get('items', []):
            if item.get('ean') == codigo:
                return producto, item
    return None


def precio_en_tienda(sku, tienda):
    """(precio, hay_stock) en esa tienda, o None si no lo vende."""
    r = pedir_disco('/api/checkout/pub/orderForms/simulation?sc=%d' % CANAL, {
        'items': [{'id': sku, 'quantity': 1, 'seller': tienda}],
        'country': 'ARG', 'geoCoordinates': COORDENADAS})
    items = r.get('items') or []
    if not items or not items[0].get('sellingPrice'):
        return None
    return items[0]['sellingPrice'] / 100, items[0].get('availability') == 'available'


def cotizar(codigos):
    """Estado: ok | otra_tienda | sin_stock | no_encontrado. Las fallas de red se propagan."""
    for codigo in codigos:
        hallado = buscar_por_codigo(codigo)
        if not hallado:
            continue
        producto, item = hallado
        base = {'codigo': codigo, 'nombre': producto.get('productName', ''), 'link': producto.get('link', '')}
        local = precio_en_tienda(item['itemId'], TIENDA)
        if local and local[1]:
            return dict(base, estado='ok', precio=local[0])
        for tienda in OTRAS_TIENDAS:
            otra = precio_en_tienda(item['itemId'], tienda)
            if otra and otra[1]:
                return dict(base, estado='otra_tienda', precio=otra[0])
        return dict(base, estado='sin_stock', precio=local[0] if local else None)
    return {'estado': 'no_encontrado', 'precio': None}


class Rechazado(Exception):
    pass


def resolver(codigos):
    """Disco según Precios Claros y, si no está, según su web. Suma el precio típico de la zona."""
    oficial = sepa.buscar(codigos)
    zona = oficial and dict(oficial['zona'], fecha=oficial['fecha'])
    if oficial and oficial['disco']:
        return {'codigo': oficial['codigo'], 'nombre': oficial['nombre'], 'link': '', 'estado': 'ok',
                'precio': oficial['disco'], 'fuente': 'sepa', 'fechaDato': oficial['fecha'], 'zona': zona}
    clave = ';'.join(codigos)
    guardado = _cache.get(clave)
    if not guardado or time.time() - guardado[0] > VIGENCIA:
        try:
            guardado = (time.time(), cotizar(codigos))
            _cache[clave] = guardado
        except Exception as e:  # una falla puntual no corta el resto ni queda guardada
            if isinstance(e, urllib.error.HTTPError) and e.code in (403, 429):
                raise Rechazado(e.code)     # Disco está rechazando: no insistir
            print('  error con %s: %s' % (clave, e))
            return {'estado': 'error', 'precio': None, 'zona': zona}
    return dict(guardado[1], fuente='web', zona=zona)


def consultar(productos):
    """[{id, codigos:[...]}] -> {id: resultado}"""
    respuesta = {}
    for p in productos[:50]:
        codigos = [c for c in map(str, p.get('codigos', [])) if re.fullmatch(r'\d{6,14}', c)][:5]
        with _turno:
            respuesta[str(p.get('id'))] = resolver(codigos)
    return respuesta


class Pedidos(BaseHTTPRequestHandler):
    def _permitido(self):
        # Host: evita que otra web llegue acá cambiando la dirección de su dominio.
        origen = self.headers.get('Origin', '')
        return self.headers.get('Host') in HOSTS and bool(ORIGENES.match(origen))

    def _responder(self, codigo, cuerpo=None):
        datos = json.dumps(cuerpo).encode() if cuerpo is not None else b''
        self.send_response(codigo)
        if self._permitido():
            self.send_header('Access-Control-Allow-Origin', self.headers['Origin'])
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(datos)))
        self.end_headers()
        self.wfile.write(datos)

    def do_OPTIONS(self):
        self._responder(204 if self._permitido() else 403)

    def do_GET(self):
        if not self._permitido() or self.path != '/estado':
            return self._responder(403)
        sepa.revisar()
        self._responder(200, dict(sepa.estado(), ok=True))

    def do_POST(self):
        tipo = self.headers.get('Content-Type', '')
        largo = int(self.headers.get('Content-Length') or 0)
        if not self._permitido() or self.path != '/precios' or 'application/json' not in tipo or largo > 100_000:
            return self._responder(403)
        try:
            productos = json.loads(self.rfile.read(largo))['productos']
            print('Buscando %d producto(s)...' % len(productos))
            self._responder(200, {'resultados': consultar(productos)})
        except Rechazado as e:
            self._responder(503, {'error': 'Disco está rechazando las consultas (%s). Probá más tarde.' % e})
        except (ValueError, KeyError, TypeError, AttributeError):
            self._responder(400, {'error': 'pedido inválido'})

    def log_message(self, *args):
        pass


class Servidor(ThreadingHTTPServer):
    # En Windows, reutilizar la dirección deja abrir dos a la vez en el mismo puerto.
    allow_reuse_address = sys.platform != 'win32'


def main():
    try:
        servidor = Servidor(('127.0.0.1', PUERTO), Pedidos)
    except OSError:
        sys.exit('El buscador de precios ya está abierto (puerto %d ocupado).' % PUERTO)
    sepa.iniciar()
    print('Buscador de precios de Kalulu listo. Dejá esta ventana abierta mientras comparás.')
    print('Para cerrarlo, cerrá la ventana.')
    try:
        servidor.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
