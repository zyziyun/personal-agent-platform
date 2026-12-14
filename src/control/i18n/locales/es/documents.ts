import type { documents as zh } from "../zh/documents.js";

type MediaKind = "video" | "audio";
const noun = (kind: MediaKind) => (kind === "video" ? "el vídeo" : "el audio");

export const documents: typeof zh = {
  busy: "Hay demasiadas conversiones de documentos en cola; vuelve a intentarlo en un momento",
  scriptDirFailed: (detail: string) =>
    `No se pudo crear la carpeta de herramientas del entorno aislado (${detail}); instala primero el procesamiento de documentos`,
  scriptChmodFailed: (detail: string) =>
    `No se pudieron ajustar los permisos de los scripts del entorno aislado (${detail}); instala primero el procesamiento de documentos`,
  disabledByConfig: "El procesamiento de documentos está desactivado en la configuración (PA_DOCUMENTS_ENABLED=0)",
  disabled: "El procesamiento de documentos está desactivado en la configuración",
  checkExit: (code: number, detail: string) => `La comprobación terminó con el código ${code}: ${detail}`,
  checkUnparsable: "La comprobación no devolvió un resultado legible",
  install: {
    stepSystem: "dependencias del sistema",
    stepToolDir: "permisos de la carpeta de herramientas",
    stepPython: "bibliotecas de Python y CLI",
    installed: (steps: string[]) => `Procesamiento de documentos instalado (${steps.join(", ")})`,
    alreadyReady: "El procesamiento de documentos ya está listo; no hay nada que instalar",
    exitCode: (code: number) => `El script de instalación terminó con el código ${code}`,
    rootScriptMissing: (detail: string) => `Al plano de control le falta el script de instalación como root: ${detail}`,
    rootFailed: (detail: string) => `No se pudieron instalar las dependencias del sistema: ${detail}`,
    rootExitCode: (code: number) => `No se pudieron instalar las dependencias del sistema: código de salida ${code}`,
    rootFailedGeneric: "No se pudieron instalar las dependencias del sistema",
    rootReady: "Las dependencias del sistema están listas",
    cliMissing: "Falta pa-doc en la carpeta de scripts del plano de control",
    cliDir: "No se pudo crear la carpeta bin",
    cliCopyFailed: "No se pudo copiar pa-doc a la carpeta bin",
    cliChmodFailed: "No se pudo hacer ejecutable pa-doc",
    badMode: "Modo desconocido: solo se admiten check / install",
    toolDir: (dir: string) =>
      `No se pudo crear la carpeta de herramientas ${dir} (primero debe ejecutarse el paso de instalación como root)`,
    toolDirReadonly: (dir: string) =>
      `El usuario del entorno aislado no puede escribir en la carpeta de herramientas ${dir}; primero el paso de instalación como root debe ajustar sus permisos`,
    needRoot: "Faltan LibreOffice/poppler; primero debe ejecutarse el paso de instalación como root",
    needRootVenv:
      "Falta python3-venv (no se puede crear el venv aislado); primero debe ejecutarse el paso de instalación como root",
    venvFailed: "No se pudo crear el venv aislado (puede que aún falte python3-venv o ensurepip)",
    pipFailed:
      "No se pudieron instalar las bibliotecas de documentos de Python (normalmente el entorno aislado no tiene salida a internet)",
    verifyFailed:
      "Las bibliotecas de documentos siguen sin poder importarse tras la instalación, así que no se marcan como listas",
    missingToolDir: "Falta la carpeta de herramientas",
    badToolDir: "La carpeta de herramientas no puede contener segmentos . o ..",
    toolDirOutside: "La carpeta de herramientas debe estar dentro de /home/gem/.codex/tools",
    noApt: "Esta imagen no tiene apt-get, así que no se pueden instalar las dependencias del sistema",
    aptUpdateFailed: "Falló apt-get update (normalmente el entorno aislado no tiene salida a internet)",
    aptInstallFailed: "No se pudieron instalar LibreOffice/poppler/fuentes/python3-venv",
    noUser:
      "El usuario del entorno aislado no existe, así que no se pueden ajustar los permisos de la carpeta de herramientas",
    toolDirSymlink: (path: string) =>
      `La ruta de la carpeta de herramientas contiene un enlace simbólico, así que root se negó a modificarla: ${path}`,
    rootToolDir: "No se pudo crear la carpeta de herramientas",
    chownFailed: "No se pudo cambiar el propietario de la carpeta de herramientas",
    chmodFailed: "No se pudieron ajustar los permisos de la carpeta de herramientas",
  },
  previewUnsupported: "Este formato aún no admite vista previa en línea; descárgalo",
  notFound: "El archivo no existe o se ha movido",
  notAFile: "Esta ruta no es un archivo normal",
  emptyFile: "El archivo está vacío (0 bytes)",
  tooLargePreview: "El archivo supera los 100 MB y no se puede previsualizar en línea; descárgalo",
  toolsNotReadyPreview:
    "El procesamiento de documentos del entorno aislado aún no está listo; instálalo primero (Espacio de trabajo → Procesamiento de documentos → Instalar o reparar)",
  previewTimeout:
    "La conversión para la vista previa agotó el tiempo; puede que el archivo sea demasiado grande o complejo",
  previewUnparsable: "El entorno aislado no devolvió una vista previa legible",
  noPreviewPages: "No se generó ninguna página de vista previa",
  previewImageReadFailed: "No se pudieron leer las imágenes de la vista previa",
  previewImageUnavailable: "No se pudo leer la imagen de la vista previa desde el entorno aislado",
  previewImageEmpty: "La imagen de la vista previa está vacía",
  previewFailed: "La vista previa falló",
  mediaOnly: "Solo se pueden reproducir audio y vídeo",
  mediaRangeFailed: (kind: MediaKind) => `No se pudo leer ${noun(kind)} por partes; vuelve a intentarlo o descárgalo`,
  mediaMismatch: (kind: MediaKind) =>
    `El contenido del archivo no es ${kind === "video" ? "un vídeo válido" : "un audio válido"} (no coincide con la extensión)`,
  mediaReadFailed: (kind: MediaKind) => `No se pudo leer ${noun(kind)}; vuelve a intentarlo o descárgalo`,
  badPage: "Número de página no válido",
  pageCount: (count: number) =>
    `Este archivo solo tiene ${count} ${count === 1 ? "página" : "páginas"} para previsualizar`,
  badTarget: (format: string) => `Formato de destino no admitido: ${format || "(vacío)"}`,
  convertUnsupported: "Este formato aún no se puede convertir",
  tooLargeConvert: "El archivo supera los 100 MB y no se puede convertir",
  toolsNotReady: "El procesamiento de documentos del entorno aislado aún no está listo; instálalo primero",
  wouldOverwrite: "El resultado sobrescribiría el archivo original; elige otro formato de destino",
  convertTimeout: "La conversión agotó el tiempo; puede que el archivo sea demasiado grande o complejo",
  convertUnparsable: "El entorno aislado no devolvió un resultado de conversión legible",
  textTooLarge: (size: string, limit: string) =>
    `El archivo (${size}) supera el límite para mostrarlo aquí (${limit}); descárgalo para verlo`,
  readFailed: "No se pudo leer el archivo",
  binaryText: "Este archivo no es texto que se pueda mostrar (contiene datos binarios); descárgalo para verlo",
  notImage: "Este archivo no es una imagen que se pueda mostrar aquí",
  imageTooLarge: (limit: string) => `La imagen supera ${limit}; descárgala para verla`,
  notRecognizedImage: "El contenido del archivo no es un formato de imagen reconocido",
  badImageUrl: "Dirección de imagen no válida",
  httpsOnly: "Solo se pueden mostrar imágenes https",
  webImageTooLarge: (limit: string) => `La imagen supera ${limit}`,
  webImageUnavailable: "No se puede obtener la imagen ahora mismo",
  notAnImage: "La dirección no devolvió una imagen",
  unknownSize: "tamaño desconocido",
  render: {
    tooLarge: "El archivo supera los 100 MB y no se puede procesar en línea; descárgalo",
    missingPath: "Falta la ruta del archivo",
    missingLoRun: "Al entorno aislado le falta el script de ejecución de LibreOffice",
    tempError: "No se pudo crear una carpeta temporal",
    outsidePreview: "Solo se pueden previsualizar archivos del espacio de trabajo (o la ruta apunta fuera de él)",
    previewConvertFailed:
      "La conversión falló: puede que el archivo esté dañado o use funciones que las herramientas actuales no admiten",
    missingCacheDir: "Falta la carpeta de caché",
    badMaxPages: "Límite de páginas no válido",
    badCacheDir: "La carpeta de caché debe ser una subcarpeta de la raíz de caché gestionada y no puede contener ..",
    cacheError: "No se pudo crear la carpeta de caché",
    noPdf: "La conversión falló: no se generó el PDF intermedio",
    cacheWriteFailed: "No se pudo escribir el resultado de la conversión en la carpeta de caché",
    missingPdftoppm:
      "Al entorno aislado le falta poppler-utils (pdftoppm), así que no se puede generar la vista previa",
    renderFailed: "No se pudieron generar las imágenes de la vista previa",
    noPages: "No se generó ninguna página de vista previa válida (puede que el archivo esté vacío o dañado)",
    outsideConvert: "Solo se pueden convertir archivos del espacio de trabajo (o la ruta apunta fuera de él)",
    convertFailed: "La conversión falló: puede que el archivo esté dañado o que el formato de destino no se admita",
    badFormat: "Formato de destino no admitido",
    missingOutdir: "Falta la carpeta de salida",
    outdirOutside: "La carpeta de salida debe estar dentro del espacio de trabajo",
    outdirNotFound: "La carpeta de salida no existe",
    missingSoffice: "Al entorno aislado le falta LibreOffice",
    noOutput: "LibreOffice no generó el archivo de salida esperado",
    writeFailed: "No se pudo escribir el resultado de la conversión",
  },
  path: {
    missing: "Falta la ruta",
    tooLong: "La ruta es demasiado larga",
    notAbsolute: "La ruta debe ser una ruta absoluta dentro del entorno aislado",
    malformed: "Formato de ruta no válido",
    controlChars: "La ruta contiene caracteres de control no válidos",
    backslash: "La ruta no puede contener barras invertidas",
    dashSegment: "Un segmento de la ruta no puede empezar por -",
    outsideWorkspace: "Solo se puede acceder a archivos del espacio de trabajo del entorno aislado",
    workspaceRoot: "Se necesita la ruta de un archivo, no la raíz del espacio de trabajo",
  },
  pa: {
    browserUnreachable: (detail: string) => `No se pudo conectar con el navegador del entorno aislado: ${detail}`,
    sandboxHttp: (status: number) => `El entorno aislado respondió HTTP ${status}`,
    tabUnconfirmed: "El entorno aislado no confirmó que se creara la pestaña nueva",
    opened: "Abierto",
    linkMissing: "Falta la dirección del enlace",
    linkInvalid: "Dirección de enlace no válida",
    linkHttpOnly: "Solo se permiten enlaces http/https",
    linkCredentials: "El enlace no puede incluir usuario ni contraseña",
    groups: {
      browser: {
        title: "Navegador y escritorio",
        description:
          "Un navegador Chromium real, depuración CDP y un escritorio VNC que se puede manejar con gestos táctiles en el teléfono.",
      },
      terminal: {
        title: "Terminal y shell",
        description: "Sesiones de terminal interactivas, procesos en segundo plano, esperas y escritura de entrada.",
      },
      files: {
        title: "Gestión de archivos",
        description: "Explora, lee, escribe, busca, sube y descarga archivos en cualquier ruta del entorno aislado.",
      },
      editor: {
        title: "Editor de código",
        description: "code-server (VS Code para la web), para editar directamente los proyectos del entorno aislado.",
      },
      notebook: {
        title: "Cuadernos Jupyter",
        description: "JupyterLab y ejecución de código con varios kernels (Python 3.10/3.11/3.12).",
      },
      mcp: {
        title: "MCP y habilidades",
        description: "Servidores MCP y llamadas a herramientas, registro y lectura de habilidades.",
      },
      sandbox: {
        title: "Entorno aislado y vista previa",
        description:
          "Información del entorno, lista de paquetes, asignación de puertos, proxy y vista previa de páginas.",
      },
      other: { title: "Otros endpoints", description: "El resto de endpoints REST del entorno aislado." },
    },
    surfaces: {
      vnc: "Escritorio del navegador (VNC)",
      browserUi: "Consola del navegador",
      cdp: "Información de CDP",
      terminal: "Terminal interactivo",
      kernel: "Información de kernels",
      mcp: "Endpoint MCP",
    },
  },
};
