import type { userBrowser as zh } from "../zh/userBrowser";

export const userBrowser: typeof zh = {
  task: {
    states: {
      request: "Te necesita en el Chrome de la IA",
      human: "Estás usando el Chrome de la IA",
      ai: "La IA usa Chrome en tu Mac",
      done: "Chrome de la IA en tu Mac",
    },
    group: (label: string) => `Chrome de la IA: ${label}`,
    takeOver: "Tomar el control",
    done: "Listo, continuar",
    handBack: "Devolver a la IA",
    operate: "Usar",
    view: "Ver",
    showPreview: (place: string) => `Mostrar ${place}`,
    hidePreview: (place: string) => `Ocultar ${place}`,
    shotAlt: (place: string) => `Imagen de ${place}`,
    openLabel: "Abrir la vista en directo",
    unavailable: "No hay imagen ahora: ese Mac está sin conexión o su Chrome de la IA no se inició.",
    pausedHint: "La IA está en pausa en esta página. Cuando termines, toca Devolver a la IA.",
    requestHint:
      "Toca Tomar el control para hacer este paso aquí (por ejemplo, iniciar sesión) y después toca Listo, continuar. Las sesiones quedan guardadas en el Chrome de la IA.",
    continueHint:
      "Haz lo necesario en esta página y devuélvela a la IA: la tarea sigue sola, sin que tengas que responder.",
    dialog: "Chrome de la IA en tu Mac",
    close: "Cerrar",
    failed: "No se pudo hacer",
  },
  mac: {
    address: "Dirección",
    placeholder: "Escribe una dirección para abrirla en el Chrome de la IA en tu Mac",
    open: "Abrir",
    opening: "Abriendo…",
    pages: "Páginas en el Chrome de la IA",
    yours: "Tuya",
    other: "Otra",
    human: "La estás usando",
    task: (title: string) => (title ? `Tarea: ${title}` : "Tarea"),
    close: (place: string) => `Cerrar ${place}`,
    loading: "Leyendo el Chrome de la IA en tu Mac…",
    unlinked:
      "Todavía no hay ningún Mac conectado. En un Mac con la app de Personal Agent, abre Teléfono → Teléfonos y navegador en un Mac y conéctalo; la IA usará entonces un Chrome propio en ese Mac.",
    linkMac: "Conectar un Mac",
    offline: "El Mac conectado está sin conexión: la app está cerrada o el Mac está en reposo.",
    unavailable: "El Chrome de la IA no se inició en el Mac: ese Mac necesita tener Google Chrome instalado.",
    empty:
      "No hay páginas abiertas. Aquí aparecen las páginas que la IA abre para sus tareas; también puedes escribir una dirección arriba e iniciar sesión primero en los sitios que usará la IA. Las sesiones quedan guardadas.",
    taskWatch: (title: string) =>
      title
        ? `Esta página es de la tarea «${title}»: solo ver. Toca Tomar el control para usarla.`
        : "Esta página es de una tarea: solo ver. Toca Tomar el control para usarla.",
    note: "El Chrome propio de la IA: funciona en segundo plano en tu Mac, sin ventanas emergentes y sin ocupar tu pantalla, y nunca toca tu propio Chrome.",
    failed: "No se pudo hacer",
  },
  screen: {
    connecting: "Conectando con el Chrome de la IA en tu Mac…",
    reconnecting: "Desconectado, volviendo a conectar…",
    unavailable: "El Chrome de la IA no está disponible ahora",
    watchHint: "Solo ver: pellizca para ampliar y arrastra para mirar. Toma el control para usar la página.",
    actHint:
      "Toca para hacer clic · arrastra para desplazarte · mantén pulsado y arrastra para mover · pellizca para ampliar · toca dos veces para acercar",
    typingHint: "Lo que escribas va directamente a la página",
    keyboardLabel: "Escribir en la página con el teclado",
    page: "Vista de la página",
    toolbar: "Controles de la página",
    back: "Atrás",
    forward: "Adelante",
    reload: "Recargar",
    enter: "Intro",
    backspace: "Retroceso",
    tab: "Tab",
    escape: "Esc",
    textPlaceholder: "Escribe texto para el campo activo de la página",
    textLabel: "Texto para la página",
    send: "Enviar",
  },
};
