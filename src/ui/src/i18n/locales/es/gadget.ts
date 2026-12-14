import type { gadget as zh } from "../zh/gadget";
export const gadget: typeof zh = {
  fallbackTitle: "Dispositivo de voz",
  subtitle: "Conversaciones del dispositivo de voz · Solo lectura",
  logLabel: (title: string) => `Conversación con ${title}`,
  readFailed: "No se pudieron cargar las conversaciones",
  loading: "Cargando conversaciones…",
  unbound: "El dispositivo de voz no está vinculado a su propia cuenta; sus mensajes están en el chat principal.",
  empty: "Aún no hay conversaciones.",
  loadingOlder: "Cargando…",
  loadOlder: "Cargar conversaciones anteriores",
  failed: { failed: "La respuesta falló", unknown: "Resultado desconocido", interrupted: "Detenido" },
  noReply: "Sin respuesta",
  errorDetail: (error: string) => `: ${error}`,
  answering: "Respondiendo…",
};
