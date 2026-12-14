import type { usage as zh } from "../zh/usage";
export const usage: typeof zh = {
  readFailed: "No se pudo cargar el uso",
  unavailable: (names: string[]) =>
    `Los datos de ${names.join(", ")} no se pueden leer ahora y no se incluyen en los totales.`,
  noUsage: "No hay uso registrado en este periodo.",
  columns: {
    user: "Usuario",
    total: "Tokens totales",
    share: "Proporción",
    input: "Entrada",
    cached: "En caché",
    output: "Salida",
    cost: "Coste est.",
    quota: "Hoy",
    noPrice: "Sin precio",
  },
  roles: { owner: "Propietario", member: "Miembro" },
  notAvailable: "No disponible",
  note: "Tokens totales = entrada + salida; los tokens en caché se cuentan en la entrada. Incluye las ejecuciones de Codex / Claude y las llamadas de asignación de Personal Agent. Excluye clientes externos, generación de imágenes y llamadas a Jev; no representa límites de suscripción ni facturación.",
  historyNote:
    "El historial solo se recupera de eventos guardados de Codex; el uso anterior de Claude y de asignación, y lo que nunca se informó, no se puede recuperar. Puede faltar uso no informado antes de una interrupción; las llamadas que cruzan la medianoche se cuentan en el día en que llegó su informe de uso.",
  coverage: (name: string, since: string | null, first: string | null) =>
    `${name}: ${since ? `seguimiento en directo desde ${since}` : "el seguimiento comienza al arrancar el ejecutor de la cuenta"}; ${first ? `primer registro ${first}` : "aún no hay registros"}`,
  costNote:
    "El coste estimado usa el modelo actual de cada cuenta a precios de lista de la API (USD por millón de tokens: GPT-6.2 Sol entrada 2, caché 0,10, salida 10; GPT-6.1 Terra 1 / 0,05 / 5; Claude Sonnet 5.5 entrada 2, lectura de caché 0,20, escritura de caché 2,50, salida 10). No es facturación: el plano de control usa suscripciones y no paga por token. Las ejecuciones programadas usan Terra pero se calculan con el modelo de la cuenta, así que la cifra sale algo alta. Los precios vienen de listados de terceros y no se han comprobado en páginas oficiales.",
  quotaNote:
    "Los miembros tienen 100 M de tokens gratis al día (entrada con caché más salida). El día se reinicia a las 2:00 hora del Pacífico, lo no usado no se acumula y solo cuenta el uso desde el lanzamiento. Al agotarse, el servicio se pausa el resto del día. El propietario no tiene límite.",
};
