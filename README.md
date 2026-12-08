# Inventario de cartas Yu-Gi-Oh!

Aplicación web para llevar el inventario de tu colección de cartas. Busca las cartas en la
[API de YGOPRODeck](https://ygoprodeck.com/api-guide/) y las guarda en una base de datos MySQL.

## Qué hace

- Inventario en cuadrícula con la imagen de cada carta y su cantidad; al pulsar se ve la ficha completa.
- Búsqueda automática en YGOPRODeck mientras escribes.
- Barra lateral con todas tus etiquetas y su contador; al pulsar una se filtra el inventario.
- Edición en masa: selecciona varias cartas y cambia idioma, estado, cantidad o etiquetas de golpe. Si la cantidad llega a 0, la carta se elimina (con aviso).
- Idioma de la carta (con banderas), rareza, set, estado y etiquetas propias.
- Exportar e importar en **JSON**, **CSV** y **YDK**.
- Lista activa: insignia en la esquina de cada carta con su estado en la lista de prohibidas (TCG, OCG o GOAT) o sus puntos Genesys. Los datos se consultan a YGOPRODeck y se guardan 12 h en el navegador.
- Modo oscuro y login de un solo usuario.

## Arrancar con Docker

```bash
cp .env.example .env      # y edita las dos contraseñas
docker compose up -d --build
```

Abre <http://localhost:3000> y entra con el valor de `APP_PASSWORD`.

## Arrancar sin Docker

Necesitas Node.js 18 o superior y un MySQL 8 en marcha.

```bash
npm install
cp .env.example .env      # pon DB_PASSWORD y APP_PASSWORD
npm start
```

La base de datos y la tabla se crean solas la primera vez.

## Formatos de importación y exportación

| Formato | Para qué sirve                                                        |
| ------- | --------------------------------------------------------------------- |
| JSON    | Copia completa del inventario, con todos los campos                   |
| CSV     | Hojas de cálculo (separador `;`, UTF-8). Al importar admite `;` o `,` |
| YDK     | Mazos para EDOPro y simuladores. Solo guarda los IDs de las cartas    |

## Usar una base de datos externa

Si prefieres una base MySQL gestionada (por ejemplo Aiven o TiDB Cloud) en lugar del contenedor local, rellena en `.env`
las variables `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` y `DB_NAME`, activa `DB_SSL=true` y arranca solo la app:

```bash
docker compose up -d --build --no-deps app
```

## Desplegar en un servidor (HTTPS automático)

Necesitas un servidor con Docker y un dominio apuntando a su IP. En el archivo `.env` del servidor añade
`DOMAIN=tu.dominio.com`, `TRUST_PROXY=1` y un `SESSION_SECRET` largo, y arranca con el perfil `prod`:

```bash
docker compose --profile prod up -d --build
```

Caddy obtiene y renueva el certificado solo. Abre únicamente los puertos 22, 80 y 443; MySQL no se publica.

## Seguridad

- Las contraseñas van en `.env` (o en variables de entorno), nunca en el código.
- La web solo escucha en tu equipo. Si la expones a internet, ponla detrás de HTTPS.

## Créditos y aviso legal

Datos e imágenes de cartas obtenidos de [YGOPRODeck](https://ygoprodeck.com). Yu-Gi-Oh! es una marca
de Konami. Este proyecto es independiente y no está afiliado ni respaldado por Konami ni por YGOPRODeck.
