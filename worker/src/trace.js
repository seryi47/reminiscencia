// Observabilidad con trace-id (sección 11 del user, 2026-12-22). Cada handler del Worker genera o
// propaga un ID de 16 hex por petición para correlacionar logs entre cliente y servidor. El cliente
// lee el `X-Trace-Id` de la respuesta y lo guarda junto al error mostrado al user. El Worker mete
// `[trace=xxxxx]` al principio de cada `console.log`/`console.warn`/`console.error` de ese request
// para que buscando en `wrangler tail` se vea toda la cadena de una operación.
//
// Diseño: `traceFor(request)` siempre devuelve un string; nunca null. Si el request trae
// `X-Trace-Id` válido lo usa; si no, genera uno nuevo. `traceLog(trace, ...)` es un wrapper fino
// sobre `console.log` que antepone el prefijo. Las rutas que lo quieran usar lo llaman
// explícitamente (no toca cambiar los 22 `console.log/warn/error` existentes de una vez).

const HEX = '0123456789abcdef';

/** 16 caracteres hex (64 bits de entropía). */
export function newTraceId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += HEX[b >>> 4] + HEX[b & 0x0f];
  return out;
}

const VALID_TRACE = /^[a-f0-9]{8,64}$/i;

/** Lee `X-Trace-Id` del request si es válido (8-64 hex); si no, genera uno nuevo. */
export function traceFor(request) {
  const header = request?.headers?.get?.('X-Trace-Id');
  if (typeof header === 'string' && VALID_TRACE.test(header)) return header.toLowerCase();
  return newTraceId();
}

/** `console.log` con prefijo `[trace=xxxx]`. Usar en cualquier rama que quiera trazabilidad. */
export function traceLog(trace, ...parts) {
  try { console.log(`[trace=${trace}]`, ...parts); } catch { /* ignora */ }
}

export function traceWarn(trace, ...parts) {
  try { console.warn(`[trace=${trace}]`, ...parts); } catch { /* ignora */ }
}

export function traceError(trace, ...parts) {
  try { console.error(`[trace=${trace}]`, ...parts); } catch { /* ignora */ }
}

/** Nombre canónico del header para que no haya variantes de capitalización. */
export const TRACE_HEADER = 'X-Trace-Id';
