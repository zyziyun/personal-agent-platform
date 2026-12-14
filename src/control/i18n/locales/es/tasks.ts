import type { tasks as zh } from "../zh/tasks.js";

const times = (n: number) => `${n} ${n === 1 ? "vez" : "veces"}`;
const monthDay = new Intl.DateTimeFormat("es-ES", { month: "short", day: "numeric", timeZone: "UTC" });

export const tasks: typeof zh = {
  errors: {
    badCursor: "Posición de página no válida",
    emptyMessage: "El mensaje no puede estar vacío",
    messageTooLarge: "El mensaje o los adjuntos superan el límite",
    gadgetTooLarge: "El mensaje supera el límite",
    idTaken: "Este ID de mensaje ya está en uso",
    idOtherTask: "Este ID de mensaje ya corresponde a otra tarea",
    relatedMissing: "La tarea relacionada no existe",
    notFound: "La tarea no existe",
    stopSupplement:
      "La adición ya se envió o falta confirmar si llegó; para detener la ejecución, detén la tarea original.",
    archiveOnlyUnknown:
      "Solo se pueden archivar las tareas con el resultado por comprobar; detén las que siguen en curso",
    retryOnlyUnplanned: "Solo se pueden reintentar las tareas cuya asignación falló antes de ejecutarse",
    planningFailed: (reason: string) =>
      `La asignación de la tarea falló por ahora y aún no se ha ejecutado. Reintenta la asignación. (No se pudo usar la respuesta del asignador: ${reason})`,
    planningFailedGeneric: "La asignación de la tarea falló",
    runFailed: "La ejecución falló",
    steeringAfterRestart:
      "No se puede confirmar si llegó la adición enviada antes del reinicio. Comprueba el resultado de la tarea; no se volverá a enviar automáticamente.",
    supplementDependency:
      "Un resultado previo que necesita esta adición no se completó correctamente. Compruébalo antes de continuar.",
    supplementNeedsBrowser:
      "Esta adición necesita el navegador, que aún no se ha recuperado. La tarea original puede continuar; recupera el navegador y vuelve a enviar la adición.",
    supplementRejected: (message: string) => `No se aceptó la adición: ${message}`,
    supplementUnknown: "Falta comprobar si llegó la adición; no se volverá a enviar automáticamente.",
    dependencyFailed:
      "Una tarea previa no se completó correctamente. Comprueba su resultado y envía una tarea relacionada; no continuará automáticamente.",
  },
  quota: {
    exceeded: (at: string, hours: number) =>
      `Has agotado el uso gratuito de hoy, así que el servicio está en pausa. Vuelve el ${at} (en unas ${hours} ${hours === 1 ? "hora" : "horas"}).`,
  },
  notes: {
    archived: "El resultado no se comprobó; lo archivaste tú.",
    supplementReceived: "Adición recibida; el resultado aparece en la tarea siguiente.",
    handedBack: "Devolviste el navegador; la tarea continúa en la tarea siguiente.",
    gadget: "Desde el accesorio de voz; se ejecuta directamente.",
  },
  titleSeparator: ", ",
  conversations: {
    task: (title: string) => `Tarea: ${title}`,
    gadget: (title: string) => `Accesorio: ${title}`,
    scheduled: (title: string) => `Programada: ${title}`,
  },
  waiting: {
    stopping: "Esperando a que se detenga la tarea original",
    stoppingMessage: (title: string) => `Continuará con esta solicitud cuando «${title}» se detenga.`,
    dependency: "Esperando a una tarea previa",
    dependencyMessage: (title: string) => `Continuará cuando «${title}» termine.`,
    browser: "Esperando el navegador",
    files: "Esperando archivos",
    busyMessage: (title: string | null, browser: boolean) =>
      `${title === null ? "Otra tarea" : `«${title}»`} está usando ${browser ? "el navegador compartido" : "los mismos archivos o el entorno compartido"}; continuará automáticamente cuando termine.`,
    slot: "Esperando un hueco libre",
    slotMessage: (n: number) =>
      `Ya hay ${n} ${n === 1 ? "tarea" : "tareas"} en ejecución; empezará automáticamente cuando quede un hueco.`,
    appending: "Añadiendo a la tarea",
    appendingMessage: "Entregando la adición a la tarea original.",
    starting: "A punto de empezar",
    startingMessage: "Lista para ejecutarse; programándola.",
  },
  planning: {
    unusable: "el formato no es el esperado",
    retried: (reason: string) => `La primera respuesta no se pudo usar: ${reason}; se preguntó una vez más`,
    notJson: "la respuesta no es JSON",
    missingTitle: "falta title",
    notArrays: "related y dependencies deben ser listas",
    badDecision: "decision debe ser new, steer o resume, con taskId para continuar",
    explicitMissing: "la tarea elegida a mano no está en la lista",
    unknownIds: (field: string, n: number) =>
      `${field}: se ${n === 1 ? "quitó 1 id que no está" : `quitaron ${n} id que no están`} en la lista`,
    appendNotId: "appendTo no es un id; se trata como tarea nueva",
    steerFinished: "steer apunta a una ronda terminada; se cambia a resume",
    appendFinished: "appendTo apunta a una tarea terminada; se usa como contexto relacionado",
    appendUnknown: "appendTo no está en la lista; se trata como tarea nueva",
    resumeUnknown: "resume no está en la lista; se ignora",
    resumeActive: "resume apunta a una tarea en curso; se cambia a añadir",
    resumeStatus: (status: string) => `resume apunta a una tarea en estado ${status}; se usa como contexto relacionado`,
    resumeAndAppend: "se dieron resume y appendTo a la vez; se mantiene appendTo",
    noSchedules: "aquí no se pueden crear tareas programadas",
    emptyScheduleInstruction: "schedule.instruction no puede estar vacío",
    updateNeedsSchedule: "con scheduleAction update hay que dar también el schedule completo modificado",
    badScheduleAction: "scheduleAction no es válido; se ignora",
    scheduleIsNew: "una tarea programada no se añade ni se reanuda; se trata como tarea nueva",
    staleResources: "se ignoraron indicaciones de recursos antiguas no válidas o excesivas",
    clarificationTrimmed: "clarification supera los 200 caracteres; se recortó",
    clarificationNotText: "clarification no es texto; se ignora",
    relatedTrimmed: (n: number, max: number) => `related tenía ${n}; se conservan ${max}`,
    optionsNotList: "options no es una lista; se ignora",
    optionsTrimmed: "hay más de 5 options; se conservan las 5 primeras",
    optionsTooFew: "hay menos de 2 opciones válidas; se ignoran",
  },
  schedules: {
    deleted: "Tarea programada eliminada",
    feedTitle: "Novedades diarias",
    feedInstruction:
      "A partir de tus tareas anteriores, reúne lo que te puede interesar hoy y los recordatorios que necesitas",
    notFound: "La tarea programada no existe",
    ended: "Esta tarea programada ya terminó",
    stillRunning: "La ejecución anterior aún no ha terminado; inténtalo cuando acabe",
    emptyTitle: "title no puede estar vacío",
    emptyInstruction: "instruction no puede estar vacío: indica qué hacer en cada ejecución",
    builtinFeed: (title: string) =>
      `«${title}» son las novedades diarias integradas; cámbialas con los ajustes de las novedades (feed_update), no aquí`,
    limitReached: (active: number, max: number) =>
      `No se creó la tarea programada: ya hay ${active} ${active === 1 ? "tarea programada activa" : "tareas programadas activas"} (el límite es ${max}). Antes, pausa o elimina las que no necesites en la página Tareas programadas.`,
    limitRestart: (active: number, max: number) =>
      `Ya hay ${active} ${active === 1 ? "tarea programada activa" : "tareas programadas activas"} (el límite es ${max}), así que esta, que ya terminó, no puede volver a empezar. Antes, pausa o elimina las que no necesites.`,
    created: (title: string, rule: string, timezone: string, next: string) =>
      `Se creó la tarea programada «${title}»: ${rule} (hora de ${timezone}); próxima ejecución: ${next}.`,
    eachRun: (instruction: string) => `En cada ejecución: ${instruction}`,
    manageHint:
      "Puedes pausarla, ejecutarla ahora o eliminarla en la página Tareas programadas, o simplemente decírmelo.",
    createdRunningNow: (rule: string, next: string) =>
      `Se creó la tarea programada (${rule}; próxima: ${next}); ahora se ejecuta una vez.`,
    updated: (title: string, rule: string, timezone: string, when: string) =>
      `Se actualizó la tarea programada «${title}»: ${rule} (hora de ${timezone}). ${when}`,
    updatedPaused: "Ahora está en pausa; al reanudarla se ejecutará en los nuevos horarios.",
    updatedDone: "Ya no tiene próxima ejecución.",
    updatedNext: (next: string) => `Próxima ejecución: ${next}.`,
    notUpdated: (error: string) => `No se modificó la tarea programada: ${error}`,
    missing: "No se encontró esta tarea programada; puede que ya se haya eliminado.",
    builtinClosed: (title: string) =>
      `«${title}» es una tarea programada integrada, así que la he desactivado. Dímelo cuando quieras recuperarla, o vuelve a activarla en la página Tareas programadas.`,
    cancelled: (title: string) => `Se canceló la tarea programada «${title}»; no volverá a ejecutarse.`,
    paused: (title: string) =>
      `Se pausó la tarea programada «${title}». Dímelo cuando la necesites o reanúdala en la página Tareas programadas.`,
    noNextRun: (title: string) =>
      `La tarea programada «${title}» ya no tiene próxima ejecución (la hora o la fecha final ya pasaron), así que no se reanudó.`,
    resumed: (title: string, next: string) => `Se reanudó la tarea programada «${title}»; próxima ejecución: ${next}.`,
    runDescription: (rule: string) => `Ejecución automática de una tarea programada (${rule}).`,
    conditional:
      "Antes de cada ejecución se comprueba su condición en tu sandbox; solo se ejecuta (y usa el modelo) si se cumple.",
    invalid: {
      notObject: "schedule debe ser un objeto",
      kind: (kinds: string) => `schedule.kind solo puede ser ${kinds}`,
      everyMinutes: (min: number, max: number) =>
        `schedule.everyMinutes debe ser un número entero entre ${min} y ${max}`,
      dates: (max: number) => `schedule.dates debe tener entre 1 y ${max} valores "YYYY-MM-DD HH:MM"`,
      badDate: (value: string) => `«${value}» en schedule.dates no es un "YYYY-MM-DD HH:MM" válido`,
      times: (max: number) => `schedule.times debe tener entre 1 y ${max} horas HH:MM (formato de 24 horas)`,
      at: "schedule.at debe ser HH:MM (formato de 24 horas)",
      date: "schedule.date debe ser una fecha YYYY-MM-DD válida",
      weekdays: "schedule.weekdays debe ser una lista de 1 a 7 (1 = lunes)",
      monthDay: "schedule.monthDay debe estar entre 1 y 31",
      maxRuns: "schedule.maxRuns debe ser un número entero entre 1 y 1000, o null",
      until: "schedule.until debe ser una fecha YYYY-MM-DD válida o null",
      conditionNotObject: "condition debe ser un objeto con language y code, o null para quitarla",
      conditionLanguage: (languages: string) => `condition.language debe ser uno de ${languages}`,
      conditionCode: (max: number) => `condition.code debe tener de 1 a ${max} caracteres`,
      past: "Esa hora ya pasó",
      allPast: "Todas esas horas ya pasaron",
      noNext: "Con esta regla ya no hay próxima ejecución (la fecha final ya pasó)",
    },
    rule: {
      once: (date: string, at: string) => `${date}, ${at} (una vez)`,
      dates: (shown: string[], more: boolean, total: number) =>
        `${shown.join(", ")}${more ? " y más" : ""} (${times(total)})`,
      daily: (list: string[]) => `Todos los días a las ${list.join(", ")}`,
      weekly: (days: string[], list: string[]) => `Cada ${days.join(", ")} a las ${list.join(", ")}`,
      monthly: (day: number, list: string[]) => `El día ${day} de cada mes a las ${list.join(", ")}`,
      hours: (n: number) => (n === 1 ? "Cada hora" : `Cada ${n} horas`),
      minutes: (n: number) => `Cada ${n} minutos`,
      maxRuns: (n: number) => `, ${times(n)}`,
      until: (date: string) => `, hasta el ${date}`,
    },
    weekdays: ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"],
    monthDay: (month: number, day: number) => monthDay.format(Date.UTC(2000, month - 1, day)),
    when: (date: string, weekday: string, time: string) => `${weekday} ${date}, ${time}`,
  },
};
