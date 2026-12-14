import type { feed as zh } from "../zh/feed";
export const feed: typeof zh = {
  waiting: {
    approvals: "Necesita tu confirmación",
    browser: "Necesita tu ayuda en el navegador",
    blocked: "Necesita más información",
    input: "Necesita tu respuesta",
  },
  status: {
    planning: "En curso",
    needs_input: "Esperando tu respuesta",
    planning_failed: "La asignación falló",
    waiting: "Esperando dependencias o recursos",
    queued: "En cola",
    running: "En curso",
    stopping: "Deteniendo…",
    completed: "Completada",
    failed: "Falló",
    interrupted: "Detenida",
    unknown: "Resultado por comprobar",
    blocked: "Necesita más información",
  },
  errors: {
    tooManyFiles: (max: number, taken: number) =>
      `Un mensaje admite como máximo ${max} adjuntos; se añadieron los primeros ${taken}`,
    notUploaded: (names: string) => `No se subió: ${names}`,
    retry: (message: string) => `${message} (puedes volver a intentarlo)`,
    upload: (name: string, message: string) => `${name}: ${message}`,
    uploadFailed: "La subida falló",
  },
  progress: {
    needsConfirm: "Necesita tu confirmación",
    needsBrowser: "Necesita tu ayuda en el navegador",
    expand: (title: string) => `Desplegar tarea: ${title}`,
  },
  question: {
    label: "Necesita tu respuesta",
    hintForm: "Completa y envía el formulario, o escribe abajo",
    hintOptions: "Toca una opción, o escribe abajo",
    hintText: "Escribe tu respuesta abajo",
  },
  phoneDone: "He terminado en el teléfono. Continúa.",
  actions: {
    quote: "Citar tarea",
    helpful: "Útil",
    notHelpful: "No útil",
    quoteLabel: (title: string) => `Citar tarea: ${title}`,
    retryPlanning: "Reintentar asignación",
    retry: "Reintentar",
    retryLabel: (title: string) => `Reintentar tarea: ${title}`,
    stop: "Detener tarea",
    details: "Ver proceso",
    dispatchLog: "Registro de asignación",
    dispatchLogLabel: (title: string) => `Registro de asignación: ${title}`,
  },
  head: {
    title: "Chat principal",
    awaitingInput: (n: number) => `${n} ${n === 1 ? "necesita" : "necesitan"} tu respuesta`,
    awaitingBrowser: (n: number) => `${n} ${n === 1 ? "necesita" : "necesitan"} tu ayuda en el navegador`,
    active: (n: number) => `${n} en curso`,
    idle: "Listo cuando tú lo estés",
    connecting: "Conectando…",
  },
  older: {
    retry: "No se pudieron cargar las tareas anteriores. Toca para reintentar",
    loading: "Cargando tareas anteriores…",
  },
  empty: {
    title: "Hola, soy Personal Agent",
    titleFor: (name: string) => `Hola, ${name}, soy Personal Agent`,
    beta: "Beta por tiempo limitado · GPT-6.2 Sol gratis",
    body: "Dime qué necesitas y lo hago en mi propio ordenador.",
    hint: "Toca una para probar, o simplemente dímelo:",
    features: [
      {
        icon: "sharepages",
        title: "Miniapps de Sharepages",
        body: "Un control de gastos, un formulario o una votación con una frase, compartidos por enlace",
        prompt:
          "Hazme una miniapp de gastos familiares: añadir ingresos y gastos, ver el total de cada mes y publicarla como un enlace que mi familia y yo podamos usar.",
      },
      {
        icon: "knowledge",
        title: "Base de conocimiento compartida",
        body: "Compartida con tu familia o equipo: la IA de cada uno consulta y añade",
        prompt:
          "Crea una base de conocimiento familiar compartida para las preferencias de comida, alergias y sitios favoritos de todos, y dame un enlace de invitación para enviárselo a mi familia.",
      },
      {
        icon: "sun",
        title: "Retoque de fotos",
        body: "Luz, color y cielo, sin cambiar ninguna cara",
        prompt:
          "Retócame un retrato: más luminoso y nítido, el cielo sin quemar y la piel un poco más suave, pero deja las caras exactamente como salieron, sin redibujarlas con IA. Ahora te mando la foto.",
      },
    ],
    starters: [
      {
        label: "Investigar y hacer una hoja de cálculo",
        prompt:
          "Busca en internet 4 auriculares con cancelación de ruido populares (precio, autonomía y qué dicen las reseñas de la cancelación de ruido), ponlo todo en un archivo de Excel y recomiéndame el de mejor relación calidad-precio.",
      },
      {
        label: "Vigilar un precio",
        prompt:
          "Mira el precio actual del iPhone 17 Pro en la web de Apple y dímelo; después vuelve a mirarlo cada mañana y avísame si baja.",
      },
    ],
  },
  report: {
    schedule: (rule: string) => `Programada · ${rule}`,
    support: "Soporte",
    noResult: "La tarea terminó sin resultado de texto. Abre los detalles para comprobarlo.",
    writing: "Escribiendo la respuesta",
  },
  scheduleRun: (title: string, rule: string) =>
    `La tarea programada «${title}» se ejecutó automáticamente · ${rule} · `,
  supportNote: "Un mensaje del equipo de soporte · ",
  handBackNote: "Devolviste el navegador y la tarea continuó · ",
  handBackSummary: "Devolviste el navegador y la tarea continuó",
  userMessage: "Tu mensaje",
  quoted: (title: string) => `Citando: ${title}`,
  earlierTask: "una tarea anterior",
  schedulePaused: (n: number) =>
    `Esta tarea programada no terminó ${n} veces seguidas, así que se puso en pausa y ya no consume nada. Cambia la petición en la página de tareas programadas y reanúdala.`,
  supplement: {
    merged: (title: string) => `Añadido a: ${title}`,
    merging: (title: string) => `Añadiendo a: ${title}`,
    cancelled: (title: string) => `Adición cancelada: ${title}`,
    check: (title: string) => `Hay que comprobar la adición: ${title}`,
  },
  outgoing: {
    uploading: "Subiendo archivos adjuntos",
    sending: "Enviando…",
    unsent: "Sin enviar",
    failed: "No se pudo enviar",
    retry: "Reintentar",
    edit: "Editar",
  },
  needsYou: {
    label: "Tareas que te esperan",
    bubble: (kind: string, title: string) => `${kind}: ${title}. Toca para ver`,
  },
  toLatest: "Ir a lo más reciente",
  reference: { label: "Citando tarea", cancel: "Quitar tarea citada" },
  composer: { placeholder: "Dame una tarea…", placeholderReference: "Añade algo a esta tarea…" },
  pills: { pickTask: "Elige una tarea para ver", viewTask: "Ver esta tarea" },
  quota: {
    near: (percent: number, at: string) => `Has usado el ${percent} % del uso gratuito de hoy. Se renueva el ${at}.`,
    used: (at: string) => `El uso gratuito de hoy se ha agotado. Vuelve el ${at}.`,
    ok: "Entendido",
  },
};
