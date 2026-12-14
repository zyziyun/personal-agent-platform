import type { browser as zh } from "../zh/browser.js";
export const browser: typeof zh = {
  lifecycle: {
    closed: "El ciclo de vida del navegador se ha cerrado",
    errors: {
      disabled: "El ciclo de vida del navegador no está activado",
      holders: "El navegador está en uso (una tarea, alguien mirando o una reserva), así que no se liberó",
      shutdown: "El ciclo de vida se ha cerrado, así que se canceló la liberación del navegador",
      snapshot_failed: "No se pudo guardar la instantánea del navegador, así que sigue en marcha",
      snapshot_blocked: "El estado de la página no se pudo guardar con seguridad, así que no se liberó el navegador",
      snapshot_incomplete: "La instantánea no cubría todas las pestañas, así que no se liberó el navegador",
      snapshot_storage_missing:
        "A la instantánea le faltan las cookies, el almacenamiento local o IndexedDB, así que no se liberó el navegador para no perder tus sesiones",
      reconcile_failed: "No se pudo confirmar el estado real del navegador, así que no se puede usar",
      restore_pending:
        "Hay una instantánea que aún no se ha restaurado en el navegador en marcha, así que por ahora no se libera",
      transition_busy:
        "Otro proceso está deteniendo o restaurando el navegador, así que por ahora no se libera; se reintentará automáticamente más tarde",
      stop_failed: "No se pudo detener el navegador; comprobando su estado real",
      stop_unattributed: "No se pudo confirmar a qué proceso pertenece el navegador en marcha, así que no se liberó",
      wake_failed: "No se pudo restaurar el navegador; la instantánea se conserva",
      runtime_error: "Error de ejecución del ciclo de vida del navegador",
    },
    blocked: {
      ambiguous_duplicate_tabs:
        "No se pudieron distinguir pestañas con la misma dirección, así que se mantuvo el navegador; se reintentará automáticamente más tarde",
      tab_identity_unverified:
        "Una página cambió o falló la conexión al comprobar las pestañas, así que se mantuvo el navegador; se reintentará automáticamente más tarde",
      tab_focus_unverified:
        "No se pudo confirmar qué pestaña estaba seleccionada, así que se mantuvo el navegador; se reintentará automáticamente más tarde",
      tab_set_mismatch:
        "Las pestañas del navegador no coinciden con la lista de la herramienta, así que se mantuvo el navegador; se reintentará automáticamente más tarde",
      tab_target_not_unique: "No se pudo identificar una pestaña de forma única, así que se mantuvo el navegador",
      cdp_target_missing_id: "Una pestaña no tiene identificador de ejecución, así que se mantuvo el navegador",
      dirty_input:
        "Una página tiene texto sin enviar, así que se mantuvo el navegador; podrá liberarse automáticamente cuando se envíe o se borre",
      download_in_flight:
        "Hay una descarga sin terminar, así que se mantuvo el navegador; podrá liberarse automáticamente cuando termine",
      unsupported_scheme:
        "Hay abierta una página de un tipo que aún no se puede restaurar, así que se mantuvo el navegador",
      tab_error:
        "No se pudo leer el estado de una página, así que se mantuvo el navegador; se reintentará automáticamente más tarde",
      storage_unavailable:
        "No se pudo guardar el almacenamiento de los sitios, así que se mantuvo el navegador para proteger tus sesiones",
    },
  },
  runtime: {
    toolDirOwnership:
      "La carpeta de herramientas del navegador debe estar gestionada por root y el usuario del entorno aislado no debe poder reemplazarla",
    toolDirUnreachable: (code: number, detail: string) =>
      `No se pudo comprobar la carpeta de herramientas del navegador; puede que el entorno aislado no esté en marcha o no sea accesible (exit ${code}): ${detail}`,
    toolDirCreate: (detail: string) => `No se pudo crear la carpeta de herramientas del navegador: ${detail}`,
    scriptChmod: (detail: string) =>
      `No se pudieron establecer los permisos del script de herramientas del navegador: ${detail}`,
    storageChmod: (detail: string) =>
      `No se pudieron establecer los permisos del script de almacenamiento del navegador: ${detail}`,
    storageInstall: (detail: string) => `No se pudo instalar la dependencia de almacenamiento del navegador: ${detail}`,
  },
  tabs: {
    installFailed: (detail: string) => `No se pudo instalar el servicio de pestañas del navegador: ${detail}`,
    startFailed: (detail: string) => `No se pudo iniciar el servicio de pestañas del navegador: ${detail}`,
    startTimeout: "El servicio de pestañas del navegador no estuvo listo a tiempo tras iniciarse",
    noTab: "Esta pestaña se ha cerrado o no pertenece a esta tarea",
    pageClosed: "Esta pestaña se ha cerrado",
    inputUnavailable: "La escritura en el navegador no está disponible ahora. Inténtalo más tarde.",
    unavailable: "El navegador no está disponible ahora. Inténtalo más tarde.",
    noRequest: "Esta página no está esperando un inicio de sesión",
    loginBusy: "El gestor de contraseñas está rellenando el acceso en esta página. Espera un momento.",
    siteChanged: "La página ya no está en este sitio",
    siteChangedNotFilled: "La página ya no está en este sitio, así que no se rellenó nada",
    notHeld: (task: string) => `La tarea «${task}» está usando esta página. Pulsa primero «Tomar el control».`,
    noHeldTab:
      "Primero pulsa «Tomar el control» en la tarjeta de la tarea para la página que quieras usar y después escribe aquí",
    tooLong: "Puedes escribir como máximo 2000 caracteres de una vez",
    memoryTight:
      "La memoria del entorno aislado está al límite, así que por ahora no se abren pestañas nuevas. Cierra las páginas que ya no necesites en la vista de pestañas del navegador y vuelve a intentarlo.",
    pageInUse: "Una tarea está usando esta página, así que por ahora no se puede cerrar",
    windowMissing: "No se encontró la ventana recién abierta",
    loginNotPassword: (step: number, label: string, type: string) =>
      `El paso ${step} (${label}) no apunta a un campo de contraseña (type=${type}); la contraseña solo se escribe en un campo de contraseña`,
    loginStepFailed: (step: number, label: string, detail: string) => `El paso ${step} (${label}) falló: ${detail}`,
    openedPage: "Página que abriste",
    reopenedPage: "Página reabierta",
    needsYou: "Tienes que hacer algo en el navegador",
    signIn: (site: string) => `Hay que iniciar sesión en ${site}`,
  },
};
