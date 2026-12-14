import type { support as zh } from "../zh/support";
export const support: typeof zh = {
  requestKind: "Tipo de solicitud",
  ask: "Pregunta o comentario",
  askInfo: "Tu explicación se envía al administrador.",
  deleteAccount: "Eliminar cuenta",
  settingsIntro:
    "Envía una pregunta o un comentario al administrador, consulta la política de privacidad o solicita la eliminación de tu cuenta y sus datos.",
  signedInAs: (who: string) => `Sesión iniciada como ${who}`,
  account: "Cuenta y privacidad",
  privacy: "Política de privacidad",
  deletion: "Solicitar eliminación de la cuenta",
  limitations:
    "Las respuestas de IA pueden ser incorrectas y solo ofrecen información general. Personal Agent no es un dispositivo médico y no diagnostica, trata ni previene enfermedades. Consulta a un médico cualificado para consejos médicos y a profesionales cualificados para cuestiones legales o de inversión.",
  feedbackTitle: "¿Qué falló en esta respuesta?",
  feedbackInfo:
    "La explicación es opcional. Si escribes una, el administrador verá esta respuesta (hasta 20.000 caracteres) y tu explicación para mejorar las respuestas.",
  feedbackHint:
    "Por ejemplo: estaba mal, no me entendió, era demasiado larga. No incluyas contraseñas ni otros secretos.",
  alsoReport: "Denunciar también esta respuesta (contenido ilegal, dañino o inapropiado)",
  feedbackThanks: "Gracias, tu opinión quedó registrada.",
  feedbackQueue: "Opiniones sobre respuestas",
  feedbackQueueInfo: "Me gusta y no me gusta de las personas en las respuestas de la IA, las más recientes primero.",
  feedbackEmpty: "Sin opiniones",
  ratings: { up: "Útil", down: "No útil" },
  reportInfo:
    "El administrador recibirá esta respuesta de IA (hasta 20.000 caracteres) y tu explicación para investigar y mejorar la seguridad del contenido. No se envían otras conversaciones.",
  deletionInfo:
    "El administrador verificará tu identidad antes de eliminar tu cuenta, conversaciones y tareas, espacio de trabajo y credenciales guardadas. Enviar esta solicitud no elimina los datos de inmediato.",
  note: "Explicación",
  noteHint: "Describe el problema. No incluyas contraseñas ni otros secretos.",
  send: "Enviar",
  sending: "Enviando…",
  success: "Solicitud recibida para revisión del administrador. Referencia: ",
  close: "Cerrar",
  cancel: "Cancelar",
  queue: "Soporte a usuarios",
  queueInfo:
    "Verifica manualmente las solicitudes de eliminación. Investiga las denuncias y actualiza las reglas de seguridad. Registra un resultado solo después de realizar la acción correspondiente.",
  empty: "Sin solicitudes",
  kinds: { content: "Denuncia de contenido", deletion: "Eliminación de cuenta", privacy: "Consulta de privacidad" },
  pending: "Pendiente",
  reviewed: "Resultado registrado",
  decision: "Investigación y acción realizada",
  review: "Registrar resultado",
};
