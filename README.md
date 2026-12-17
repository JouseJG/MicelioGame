# Micelio

Juego de estrategia en tiempo real para dos personas, en un tablero de 9 × 9. El cliente usa WebSocket nativo para Supabase Realtime y `fetch` para las funciones PostgREST RPC; **no utiliza el SDK de Supabase**.

## Reglas

- Elige **Jugar contra la IA** para una partida individual, o crea una sala y comparte su código de seis caracteres para jugar online contra otra persona.
- Cada colonia comienza en extremos opuestos y puede crecer a una casilla libre adyacente a su propia red.
- Expandirte a terreno vacío cuesta 1 espora. Cada jugador recibe 1 espora cada 5 segundos, hasta un máximo de 10; ocupar un nutriente libre devuelve 2 esporas extra.
- Los 2 nutrientes más cercanos a las bases permiten disputar recursos desde las primeras jugadas. Cada nutriente que controlas produce 1 espora adicional por ciclo de 5 segundos.
- Puedes invadir una casilla rival en el borde de tu red por 3 esporas. El defensor tiene 8 segundos para pagar 2 esporas y expulsar la invasión; si no responde, la casilla cambia de dueño.
- Las bases también se pueden invadir: si infectas el hongo rival y no lo defiende antes de que el contador llegue a 0, ganas inmediatamente. La otra condición es controlar 18 territorios y al menos 7 de las 17 zonas de nutrientes (40%); estas zonas mantienen su marca dorada aunque las controle un jugador. Al terminar se muestra un resumen y se bloquea el tablero.
- En el modo IA, el rival juega a su propio ritmo: toma decisiones cada 4–7 segundos, aunque no hagas ningún movimiento, y prioriza nutrientes. Mantén abierta la partida para que el navegador solicite sus turnos al servidor.
- Las partidas online reciben cambios por Supabase Realtime WebSocket; PostgREST consulta el estado cada 15 segundos como respaldo si la conexión cae.

## Preparar Supabase

1. Abre el proyecto en Supabase Dashboard y ejecuta todo [supabase/micelio.sql](supabase/micelio.sql) en **SQL Editor**. Si ya ejecutaste una versión anterior, vuelve a ejecutar el archivo para instalar las invasiones temporizadas, el reloj autónomo de la IA y actualizar las funciones de partida.
2. Comprueba en `.env.local` que existen `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY`. Usa la URL del proyecto y la clave pública `anon`/publishable; **nunca** pongas la clave `service_role` en el navegador.
3. Reinicia `npm run dev` si el servidor ya estaba ejecutándose después de cambiar `.env.local`.
4. Abre la app y elige **Jugar contra la IA**, o prueba el modo multijugador en dos navegadores/dispositivos con el código de sala.

Las reglas, la validación de jugadas, los secretos de jugador y el estado de cada partida se guardan en la base de datos. El SQL concede lectura pública únicamente a las partidas y mantiene las claves de jugador en una tabla privada.

## Desplegar en Vercel

1. Antes del primer despliegue, ejecuta [supabase/micelio.sql](supabase/micelio.sql) en Supabase → **SQL Editor**.
2. Importa este repositorio en Vercel. La configuración de [vercel.json](vercel.json) selecciona Vite, ejecuta `npm run build`, publica `dist` y redirige las rutas de la SPA a `index.html`.
3. En **Project → Settings → Environment Variables**, añade `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` para Production (y también Preview/Development si vas a usar esos entornos). Usa la URL del proyecto y la clave pública `anon`/publishable de Supabase.
4. Guarda las variables y vuelve a desplegar para que Vite las incluya en el build. También puedes definirlas en el entorno local con `.env.local` para probar antes.

Las variables con prefijo `VITE_` se envían al navegador: la URL y la clave pública `anon` son necesarias para el cliente; **no** añadas `service_role` ni otros secretos del servidor al frontend. El juego conecta directamente con Supabase mediante HTTPS RPC y Realtime WebSocket, por lo que no necesita funciones serverless propias en Vercel.

## Solución de problemas

- Si la petición a `/rest/v1/rpc/micelio_create_room` o `/micelio_create_ai_room` responde `404` con `PGRST202`, las funciones todavía no están instaladas en ese proyecto de Supabase. Ejecuta el archivo SQL completo en **Dashboard → SQL Editor** y vuelve a cargar la app. El script solicita también la actualización de la caché RPC de PostgREST.
- Si responde `404` con `42883`, la RPC sí se encontró pero una función interna de PostgreSQL no. La versión actual del SQL usa `gen_random_uuid()` nativo para no depender de `pgcrypto`: vuelve a ejecutar el archivo completo en **Dashboard → SQL Editor**.
