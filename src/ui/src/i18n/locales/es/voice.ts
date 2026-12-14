import type { voice as zh } from "../zh/voice";
export const voice: typeof zh = {
  micErrors: {
    denied: "No hay acceso al micrófono. Permite que este sitio use el micrófono en los ajustes del navegador.",
    notFound: "No se encontró ningún micrófono",
    busy: "Otra aplicación está usando el micrófono",
    other: "No se pudo abrir el micrófono",
  },
  notHeard: "No se entendió. Inténtalo de nuevo.",
  failed: "El reconocimiento de voz falló",
  stopRecording: (clock: string) => `Detener grabación (${clock})`,
  transcribing: "Transcribiendo…",
  cancelTranscribing: "Transcribiendo… toca para cancelar",
  input: "Entrada de voz",
  stopAndTranscribe: "Detener y transcribir",
  short: "Voz",
};
