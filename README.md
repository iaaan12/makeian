![Makeian: editor visual de automatizaciones](.github/cover.webp)

# Makeian

[![CI](https://github.com/iaaan12/makeian/actions/workflows/ci.yml/badge.svg)](https://github.com/iaaan12/makeian/actions/workflows/ci.yml)

![Editor visual de Makeian](docs/editor.png)

Makeian es un clon local y personal de Make.com. El objetivo es automatizar flujos propios con escenarios visuales, conectores extensibles y ejecución local, sin cuentas, multi-tenancy ni servicios cloud obligatorios.

## Arquitectura

La base está separada en capas para que los conectores no queden acoplados al motor:

```text
UI/editor visual (React + React Flow)
        |
        v
Fastify API
        |
        +--> ScenarioService --> ScenarioRepository --> SQLite local
        |
        +--> Execution Engine
                |
                +--> Graph validator
                +--> Dynamic mapper {{module.path}}
                +--> AppRegistry
                        |
                        +--> core (incluido)
                        +--> HTTP/Webhooks (Fase 3)
                        +--> Gmail/Sheets/Shopify/... (Fase 3)

Scheduler/Webhooks/Polling (Fase 4) --> mismo Execution Engine
Vault cifrado (Fase 3) -------------> conectores que requieren auth
Data stores (Fase 5) ---------------> SQLite local
```

### Stack elegido

- **Node.js 24 + TypeScript**: un runtime único para API, engine, scheduler futuro y SDK de apps.
- **Fastify 5**: API local pequeña, rápida y fácil de probar sin abrir un puerto real.
- **SQLite mediante `node:sqlite`**: persistencia embebida sin instalar un servidor de base de datos ni un addon nativo adicional.
- **Zod**: valida el formato de blueprints y payloads en los límites del sistema.
- **Vitest**: cubre el engine, el mapeo, la persistencia real en disco y la API.
- **React 19 + React Flow (`@xyflow/react`) + Vite 7**: editor visual local. El navegador edita blueprints y consume la API; la validación y la ejecución siguen siendo responsabilidad del backend.

El trade-off principal es deliberado: el engine trabaja con contratos de `AppDefinition` y `ModuleDefinition`, no con lógica específica de servicios externos. Esto agrega una pequeña capa de indirección ahora, pero permite sumar conectores sin editar el core.

## Fases

1. **Core funcional**: blueprints JSON, validación del grafo, CRUD y versionado en SQLite, ejecución manual, bundles, mapeo inicial y registro desacoplado de apps. **Implementada.**
2. **Editor visual**: React/React Flow, canvas, configuración de módulos, conexiones, activar/desactivar, gestión visual de escenarios y Run once. **Cerrada y validada.**
3. **SDK + vault + conectores**: manifiestos JSON/YAML/TS, credenciales cifradas y HTTP, Webhooks, Gmail, Google Sheets, Shopify, WhatsApp/BOTI, Gemini, DB y SMTP. **Cerrada y validada.**
4. **Triggers**: webhooks locales, cron/scheduler y polling.
5. **Estado y observabilidad**: data stores, historial navegable, logs por módulo y retry manual.
6. **Semántica avanzada y pulido**: routers/filtros, iterator/aggregators, estrategias de error, retry/backoff, break, resume, transacciones commit/rollback, templates y UX final.

## Ejecutar

Requiere Node.js 24 o superior.

```bash
npm ci
npm run dev
```

`npm ci` usa el `package-lock.json` versionado para reconstruir `node_modules` de forma determinista. En una máquina/cache vacíos necesita acceso al registry npm durante la instalación; una vez instaladas las dependencias, el core local de Makeian no necesita un servicio cloud para arrancar o ejecutar sus flujos locales. `npm install` también es válido para desarrollo interactivo cuando se pretende actualizar dependencias, pero no es el camino usado por las campañas de reproducibilidad.

`npm run dev` levanta en paralelo:

- UI Vite: `http://127.0.0.1:5173`
- API Fastify: `http://127.0.0.1:3210`

Vite proxifica `/api` y `/health` hacia Fastify, de modo que la UI trabaja contra la misma API y SQLite reales. La base se crea por defecto en `.data/makeian.sqlite` y puede cambiarse con `MAKEIAN_DB_PATH`. El comando stock `npm run dev` asume API en `127.0.0.1:3210` porque ese destino está fijado en el proxy de Vite; para cambiar `PORT` o usar otro loopback de `HOST`, ejecutar la API/`npm start` de forma compatible en vez de asumir que el proxy dev se reconfigura solo. `HOST` sólo admite loopback (`127.0.0.1`, `localhost` o `::1`): Makeian es local-only y rechaza bind no-loopback, `Host` no-loopback o malformado y `Origin` no-loopback o no canónico. Las requests same-origin pueden omitir `Origin` normalmente.

Para generar el build completo y levantar la UI compilada desde Fastify:

```bash
npm run build
npm start
```

Después del build, `http://127.0.0.1:3210` sirve tanto la UI como la API.

Comandos de verificación:

```bash
npm test
npm run typecheck
npm run build
npm run test:e2e:phase2
npm run test:e2e:phase3
npm run test:e2e:phase3:restart
npm run test:security:phase3
```

Los E2E de Phase 2, Phase 3 y restart/drop-in usan Chrome local mediante Playwright (`channel: "chrome"`), por lo que Chrome debe estar instalado en la máquina que ejecute esas suites. `MAKEIAN_E2E_URL` controla la URL local usada tanto por Phase 2 como por Phase 3: por defecto es `http://127.0.0.1:5173` para `npm run dev`; al probar `npm start`, usar por ejemplo `http://127.0.0.1:3210`. `test:e2e:phase2` espera una instancia de Makeian con una base aislada/vacía. La batería final tiene **40 checks** y se validó tanto contra `npm run dev` como contra el build estático servido por `npm start`. Recorre creación, edición, conexiones, mappings, persistencia, ejecución, versionado, import/export, duplicado, eliminación, dirty history y carreras de concurrencia con dos vistas reales.

`test:e2e:phase3` también espera una instancia externa de Makeian con SQLite/master key aisladas. Para ejecutar los **11 checks** completos, `MAKEIAN_E2E_DB_PATH` es obligatorio y debe contener exactamente la misma ruta que `MAKEIAN_DB_PATH` del servidor bajo prueba; así el script inspecciona directamente SQLite/WAL/SHM y el historial persistido. Si la variable falta, el script falla de forma explícita en lugar de omitir silenciosamente esos checks.

El orden del bloque de verificación es deliberado: `test:e2e:phase3:restart` y `test:security:phase3` usan artefactos de `dist`, por lo que hay que ejecutar `npm run build` antes si se invocan de forma aislada sobre un árbol recién instalado.

Ejemplo conceptual en dos terminales, usando una SQLite temporal nueva en cada campaña:

```text
servidor: MAKEIAN_DB_PATH=<sqlite-temporal> MAKEIAN_MASTER_KEY=<base64-32-bytes> npm run dev
e2e:      MAKEIAN_E2E_DB_PATH=<misma-sqlite-temporal> npm run test:e2e:phase3
```

No reutilizar `.data/makeian.sqlite` para los E2E.

## Blueprint JSON v1

Cada escenario contiene módulos numerados y conexiones por ID. El número del módulo es estable dentro de una versión y se usa para mappings al estilo Make:

```json
{
  "schemaVersion": "1.0",
  "name": "Ejemplo",
  "modules": [
    {
      "id": "manual-1",
      "number": 1,
      "app": "core",
      "module": "manual",
      "kind": "trigger",
      "enabled": true,
      "parameters": {}
    },
    {
      "id": "compose-2",
      "number": 2,
      "app": "core",
      "module": "compose",
      "kind": "action",
      "enabled": true,
      "parameters": {
        "message": "Hola {{1.name}}",
        "originalId": "{{1.id}}"
      }
    }
  ],
  "connections": [
    { "id": "c1", "from": "manual-1", "to": "compose-2" }
  ]
}
```

Los módulos también admiten `connectionId` opcional. Ese campo apunta a una conexión del vault; los secretos se guardan cifrados por separado y no dentro del blueprint.

Si todo el valor es un mapping, conserva su tipo: `"{{1.id}}"` puede producir un número, objeto o array. Dentro de texto se convierte a string. También se soportan rutas como `{{1.customer.name}}` y `{{1.items[0].sku}}`.

El grafo exige exactamente un trigger, IDs y números únicos, referencias válidas, ausencia de ciclos y que todos los módulos sean alcanzables desde el trigger.

## API local

- `GET /health`
- `POST /api/blueprints/validate`
- `GET /api/scenarios`
- `GET /api/apps`
- `GET /api/connections`
- `GET /api/connections/:id`
- `POST /api/connections`
- `PATCH /api/connections/:id`
- `DELETE /api/connections/:id?expectedRevision=N`
- `POST /api/scenarios`
- `GET /api/scenarios/:id`
- `PATCH /api/scenarios/:id`
- `DELETE /api/scenarios/:id?expectedRevision=N`
- `POST /api/scenarios/:id/duplicate`
- `GET /api/scenarios/:id/versions`
- `GET /api/scenarios/:id/versions/:version`
- `GET /api/scenarios/:id/export`
- `POST /api/scenarios/import`
- `POST /api/scenarios/:id/run`

Cambiar un blueprint crea una fila inmutable nueva en `scenario_versions`; renombrar o activar/desactivar el escenario no crea una versión innecesaria.

Los escenarios manejan dos contadores distintos:

- `currentVersion` identifica exclusivamente la versión del **blueprint**. Solo aumenta cuando se guarda un blueprint nuevo.
- `revision` identifica el estado completo del escenario y aumenta exactamente una vez por cada PATCH aceptado, incluidos rename, active y guardado de blueprint.

Las escrituras de escenario envían `expectedRevision`. Si otra vista ya modificó el escenario, el backend responde `409` y conserva el cambio ganador; no hay last-write-wins silencioso. `Run once` usa `expectedVersion`, porque debe ejecutar exactamente la versión de blueprint que muestra el editor. DELETE también exige la revision actual y devuelve `409` si la vista está stale. Mientras un Run está ejecutándose, DELETE devuelve `409` hasta que termine y se haya persistido su execution.

La migración de SQLite es automática e idempotente. Si una base creada antes de Fase 2 no tiene la columna `revision`, al abrirla se agrega dentro de una transacción y cada escenario existente recibe como baseline `revision = current_version`. Las versiones y escenarios existentes se conservan; los siguientes arranques detectan la columna y no repiten la migración.

## SDK y creación de apps/conectores — Fase 3

Agregar una app no requiere editar el engine ni `AppRegistry`. En el arranque, Makeian descubre recursivamente apps bajo `apps/`, valida el manifiesto y las registra. La representación interna es única: JSON/YAML se compilan a `AppDefinition` con el executor HTTP compartido; TypeScript produce ese mismo contrato y puede aportar handlers custom.

### Estructura y discovery

Ejemplos de layout válidos:

```text
apps/
  mi-json/
    app.json
  mi-yaml/
    app.yaml
  mi-ts/
    app.ts
  otra.app.yaml
```

El loader reconoce recursivamente `app.json`, `app.yaml`, `app.yml`, `app.ts` y también archivos `*.app.json|yaml|yml|ts|js|cjs`. Los paths se ordenan antes de registrar para que el discovery sea determinista. IDs duplicados, manifests inválidos, módulos declarados sin executor y módulos desconocidos fallan con error explícito.

`GET /api/apps` expone los manifests instalados. La palette y el inspector React consumen esa metadata; no hay branches de Gmail/Shopify/etc. en la UI ni switches por conector en el engine. En conexiones, el manifest decide los `AuthType` disponibles y los `connectionFields`; los subcampos estándar de credenciales de cada `AuthType` se renderizan desde el contrato canónico del frontend, no desde lógica específica por app.

### Contrato del manifest

Una app declara:

- `id`, `name`, `version` y opcionalmente `description`;
- `auth`: una definición o un array de `none`, `apiKey`, `bearer`, `basic`, `oauth2`, `customHeaders`;
- `connectionFields`: settings propios de conexión;
- `modules`: módulos `trigger`, `action` o `search`;
- por módulo: `input`, `output`, `connection` (`none|optional|required`) y opcionalmente `connectionAuth`.

Los fields admiten `string`, `number`, `boolean`, `object`, `array`, `date` y `any`, además de `required`, `default`, `multiline` y `options`. Un `connectionField` string puede usar `secret: true`; ese valor se cifra dentro del vault y no aparece en `settings_json` ni en respuestas públicas. Un input de módulo **no puede** ser `secret`, porque los parámetros del módulo forman parte del blueprint persistido.

Para inputs que pueden transportar credenciales existe `credentialSurface: url|headers|query|body`. El validador impide persistir credenciales reconocibles —incluidos vendor headers, query strings, JSON/body recursivo, arrays y cuerpos text/form— y obliga a moverlas al vault.

### App JSON declarativa

Crear `apps/ejemplo-json/app.json`:

```json
{
  "id": "ejemplo-json",
  "name": "Ejemplo JSON",
  "version": "1.0.0",
  "auth": [
    { "type": "none", "label": "Sin auth" },
    { "type": "bearer", "label": "Bearer" }
  ],
  "modules": [
    {
      "id": "post_json",
      "name": "POST JSON",
      "kind": "action",
      "connection": "optional",
      "input": [
        { "name": "url", "label": "URL", "type": "string", "required": true, "credentialSurface": "url" },
        { "name": "payload", "label": "Payload", "type": "object", "required": true, "credentialSurface": "body" }
      ],
      "output": [
        { "name": "status", "label": "Status", "type": "number" },
        { "name": "body", "label": "Body", "type": "any" }
      ],
      "http": {
        "method": "POST",
        "url": "{+url}",
        "bodyParam": "payload",
        "bodyMode": "json",
        "responseType": "auto"
      }
    }
  ]
}
```

### App YAML declarativa

Crear `apps/ejemplo-yaml/app.yaml`:

```yaml
id: ejemplo-yaml
name: Ejemplo YAML
version: 1.0.0
auth:
  - type: apiKey
    label: API key
modules:
  - id: search
    name: Buscar
    kind: search
    connection: required
    connectionAuth: [apiKey]
    input:
      - { name: baseUrl, label: Base URL, type: string, required: true, credentialSurface: url }
      - { name: q, label: Query, type: string }
    output:
      - { name: body, label: Response, type: any }
    http:
      method: GET
      url: "{+baseUrl}/search"
      query: { q: q }
      responseType: json
      timeoutMs: 10000
```

En JSON/YAML el bloque `http` es el executor declarativo común. Sus propiedades actuales son `method`, `url`, `query`, `headers`, `bodyParam`, `bodyMode` (`json|text`), `responseType` (`auto|json|text`) y `timeoutMs`. `{campo}` aplica URL encoding; `{+campo}` inserta el valor sin encode cuando el endpoint necesita un URL/path completo.

### App TypeScript con handler custom

Crear `apps/ejemplo-ts/app.ts`:

```ts
import { defineApp, defineModule } from "makeian/sdk";

const echoManifest = {
  id: "echo",
  name: "Echo",
  kind: "action" as const,
  input: [{ name: "value", label: "Value", type: "any" as const }],
  output: [{ name: "value", label: "Value", type: "any" as const }],
};

export default defineApp({
  manifest: {
    id: "ejemplo-ts",
    name: "Ejemplo TS",
    version: "1.0.0",
    auth: { type: "none" },
    modules: [echoManifest],
  },
  modules: {
    echo: defineModule(echoManifest, ({ parameters }) => ({
      bundles: [{ value: parameters.value ?? null }],
    })),
  },
});
```

El handler recibe `module`, `inputBundle`, `triggerPayload`, `parameters`, `connection` y `AbortSignal`, y debe devolver `{ bundles: [...] }`. Los plugins TS son código local confiable ejecutado en el mismo proceso; no están sandboxeados.

### TS drop-in con `npm start`

`tsx` es dependencia de producción y el loader transpila `.ts` en runtime. Por eso se puede:

1. ejecutar `npm run build`;
2. crear después un `apps/algo/app.ts` que importe `makeian/sdk`;
3. ejecutar `npm start` sin recompilar ese plugin;
4. comprobarlo en `/api/apps` y en la palette;
5. usarlo y ejecutarlo normalmente.

El E2E de restart prueba exactamente ese orden y además confirma que el archivo externo no existe dentro de `dist`.

### Probar un conector localmente

Para conectores HTTP, usar servidores locales/mocks y nunca credenciales reales en la suite. La batería actual prueba JSON/YAML/TS, manifests inválidos/duplicados, el HTTP compartido, todos los factory manifests, SQLite real, SMTP local y el drop-in TS de producción.

## Vault de conexiones

Las conexiones son recursos reutilizables independientes del blueprint. El módulo guarda solamente `connectionId`; al iniciar un Run se toma un snapshot de las conexiones referenciadas para que la ejecución sea coherente aunque luego una conexión cambie o se elimine.

### CRUD y optimistic concurrency

- `POST /api/connections`: crea.
- `GET /api/connections` y `GET /api/connections/:id`: devuelven sólo metadata pública.
- `PATCH /api/connections/:id`: editar/renombrar con `expectedRevision`.
- `DELETE /api/connections/:id?expectedRevision=N`: borrar con CAS.

Cada conexión tiene su propio `revision`. Un PATCH/DELETE stale devuelve `409`. La UI nunca rellena de nuevo los secretos existentes: al editar, los campos secretos aparecen vacíos; dejarlos vacíos conserva el valor actual y escribir uno nuevo lo reemplaza.

La API pública no devuelve `credentials`, `encrypted_payload`, ciphertext ni secret `connectionFields`.

### Auth soportada

- **API key**: nombre, valor y ubicación `header|query`.
- **Bearer**: token.
- **Basic**: username/password.
- **Custom headers**: mapa de headers secretos.
- **OAuth2**: client/token material almacenado en el vault.
- **none**: conexiones de configuración sin credenciales, como SQLite.

Los valores secretos deben tener al menos 3 caracteres para que el contrato de redacción pueda tratarlos de forma segura.

### Cifrado y master key

El vault usa AES-256-GCM, nonce aleatorio por escritura y AAD ligada a la identidad/app/auth de la conexión. El ciphertext vive en `connections.encrypted_payload`; los settings secretos comparten el payload cifrado.

Hay dos formas de proporcionar la master key:

```text
MAKEIAN_MASTER_KEY=<32 bytes aleatorios codificados base64>
MAKEIAN_MASTER_KEY_FILE=<ruta al archivo con esa clave base64>
```

También se acepta el prefijo `base64:` en `MAKEIAN_MASTER_KEY`. Para generar una clave:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Si no hay env ni `MAKEIAN_MASTER_KEY_FILE`, el path por defecto es `.data/master.key`. Makeian sólo genera ese archivo automáticamente si el vault está vacío. Si ya existen conexiones y el archivo falta, el arranque falla. Si se proporciona una clave válida en formato pero equivocada, el runtime intenta descifrar el vault al arrancar y falla antes de exponer la API; no se puede crear un vault mezclado con dos claves.

Para reiniciar con una SQLite existente hay que conservar **la misma SQLite y la misma master key**. El E2E físico verifica que sobreviven `connectionId`, revision de conexión, `revision/currentVersion` del escenario y blueprint, y que `Run once` vuelve a funcionar sin reingresar secretos.

### Redacción y persistencia

Antes de persistir executions/steps/errors se redaccionan secretos conocidos y formas derivadas relevantes: Bearer, Basic/base64, query percent/form encoded, custom/vendor headers, cookies, OAuth tokens y variantes SMTP. La validación también evita guardar credenciales reconocibles directamente en URLs, headers, query o body de módulos con `credentialSurface`.

La auditoría final escanea literalmente SQLite, WAL/SHM cuando existen, `scenario_versions`, executions/steps/errors, exports, logs capturados y temporales con sentinels únicos.

## OAuth2: límite exacto de Fase 3

Fase 3 **sí** modela OAuth2 y almacena de forma cifrada `clientId`, `clientSecret`, `accessToken`, `refreshToken`, `expiresAt` y `tokenType`. Los manifests pueden declarar `authorizationUrl`, `tokenUrl` y `scopes`. El HTTP compartido usa el `accessToken` almacenado para autenticar requests.

Fase 3 **no** implementa ni simula un login OAuth interactivo: no hay redirect del navegador, callback local, authorization-code exchange, PKCE ni refresh automático. Los tokens se cargan/editan como conexión existente. Ese límite es intencional; no hay un flujo incompleto presentado como si fuera OAuth interactivo funcional.

## Conectores incluidos en Fase 3

- **HTTP / REST**: método, URL, query, headers no secretos, JSON/text body, auth por vault, timeout, parsing y errores HTTP.
- **Webhooks**: acción outgoing `POST`; no hay trigger entrante todavía.
- **Gmail**: search messages, get message y send raw.
- **Google Sheets**: get, append y update values.
- **Shopify**: Admin REST request + Storefront GraphQL.
- **WhatsApp Business API**: send message.
- **BOTI**: request genérico.
- **Gemini API**: `generateContent` y `embedContent`.
- **Database**: SQLite real con `node:sqlite`; adapters PostgreSQL (`pg`) y MySQL (`mysql2`) desacoplados.
- **SMTP**: envío real con Nodemailer; auth Basic remoto exige TLS salvo opt-in inseguro explícito, y loopback sin TLS queda permitido para tests locales.


## Estado de Fase 1

El motor ejecuta DAGs acíclicos en orden topológico. Cada bundle mantiene su propio scope de outputs por número de módulo, una decisión necesaria para que futuras ramas e iteradores no mezclen datos entre ejecuciones paralelas. Los módulos desactivados se saltan y dejan pasar el bundle; un mapping posterior no puede depender de la salida de un módulo desactivado porque esa salida no existe en esa ejecución.

Fase 1 permite fan-out hacia varias ramas, pero rechaza que varias rutas vuelvan a entrar en un mismo módulo. Ese join necesita una semántica explícita de agregación para no mezclar scopes de ramas distintas; se habilitará junto con aggregators.

Los settings del blueprint ya aplican timeout global, tamaño máximo por bundle y máximo de operaciones. `maxIterationDepth` forma parte del contrato desde v1 y se aplicará cuando entre el iterator real.

SQLite ya guarda un registro mínimo de cada ejecución manual, incluyendo resultado y pasos cuando termina bien o el error cuando falla. La UI de historial, retry y logs completos pertenece a Fase 5.

## Editor visual — Fase 2

La pantalla principal lista los escenarios persistidos y permite crearlos, activarlos/desactivarlos, duplicarlos, eliminarlos e importar blueprints. Al abrir un escenario, la URL conserva su ID (`/?scenario=...`), por lo que un refresh vuelve a cargar la versión guardada desde SQLite.

El canvas permite:

- agregar módulos desde una palette obtenida dinámicamente de `GET /api/apps`;
- arrastrar nodos y persistir su posición en el blueprint;
- crear y eliminar conexiones;
- editar nombre visible, estado enabled/disabled y parámetros JSON;
- escribir mappings como `{{1.field}}` dentro de esos parámetros;
- guardar únicamente cuando el backend confirma que el blueprint es ejecutable;
- exportar el blueprint actual e importar uno existente;
- ejecutar **Run once** contra el engine real y ver output final, operaciones, duración e input/output de cada step exitoso o skipped.

El editor mantiene un draft local. Un ciclo, nodo desconectado, mapping imposible, dependencia de un módulo deshabilitado o un escenario sin trigger se puede representar temporalmente para corregirlo, pero **Guardar queda bloqueado** y el error del backend se muestra en pantalla. Si hay cambios sin guardar, refresh, Back, Forward y navegación interna pasan por el mismo guard. Run once solo se habilita cuando el canvas coincide con una versión guardada y válida.

React Flow está controlado por el blueprint: posiciones de nodos y conexiones se persisten en SQLite. Las conexiones pueden seleccionarse y eliminarse con Delete, Backspace o desde el inspector. Durante Save, cambios de metadata o Run once, las mutaciones incompatibles del editor quedan bloqueadas para evitar reconciliaciones ambiguas con respuestas tardías.

La validación asíncrona queda ligada a la firma exacta del draft, por lo que una respuesta antigua no puede habilitar Save para un blueprint posterior inválido. Save, rename y active usan optimistic concurrency por `revision`; Run once comprueba la `currentVersion`; Exportar serializa el blueprint limpio visible en la UI, evitando descargar silenciosamente una versión más nueva de otra vista.

### Concurrencia

La auditoría de concurrencia cubre dos renames desde la misma revision, rename contra active, metadata contra Save, dos Saves, respuestas tardías, Save stale/500, Run stale/500 y DELETE durante un Run real. Las escrituras stale reciben `409`; el cambio ganador y los drafts locales no se pisan silenciosamente.

Los manifests del `AppRegistry` son la fuente de la palette. Fase 2 no tiene una lista hardcodeada de Gmail/Shopify/etc.; con el loader de Fase 3, cualquier app descubierta y validada aparece por la misma API sin reescribir el editor. Los tipos `router`, filtros, `iterator` y `aggregator` siguen reservados en blueprint v1 y no aparecen como módulos ejecutables hasta que el engine tenga su semántica completa.

## Aviso

Proyecto personal y educativo, sin afiliación con Make.com ni Celonis.
