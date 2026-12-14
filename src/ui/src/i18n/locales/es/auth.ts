import type { auth as zh } from "../zh/auth";
export const auth: typeof zh = {
  sessionExpired: "Tu sesión ha caducado. Inicia sesión de nuevo.",
  restoring: "Restaurando tu sesión…",
  brand: "Personal Agent",
  heading: {
    login: "Déjaselo a Personal Agent",
    register: "Conoce a tu Personal Agent",
    invite: "Solo falta una invitación",
  },
  passwordAlternative: "o usa tu correo y contraseña",
  intro: {
    openRegistration:
      "Por ahora puedes registrarte sin invitación. Se requiere un código de invitación cuando 30 cuentas han estado activas en los últimos 30 días.",
    login: "Inicia sesión y retoma el trabajo con tu asistente de IA.",
    register: "Crea una cuenta y pon a trabajar a tu asistente de IA.",
  },
  fields: {
    email: "Correo electrónico",
    emailHint: "nombre@ejemplo.com",
    signInHint: "Correo (o tu usuario anterior)",
    password: "Contraseña",
    passwordHint: "Introduce tu contraseña",
    newPasswordHint: "Al menos 12 caracteres",
    confirm: "Confirmar contraseña",
    confirmHint: "Vuelve a introducir la contraseña",
    inviteCode: "Código de invitación",
    emailCode: "Código de verificación",
    emailCodeHint: "6 dígitos",
  },
  passwordMismatch: "Las contraseñas no coinciden",
  emailCode: {
    send: "Enviar código",
    sending: "Enviando…",
    resend: (seconds: number) => `Reenviar en ${seconds} s`,
    sent: (email: string) =>
      `Hemos enviado un código a ${email}. Vale 10 minutos; si no llega, revisa la carpeta de spam.`,
  },
  suspended:
    "Esta cuenta se ha detenido por actividad inusual. Si tienes preguntas, escribe a feedback@personalagent.example",
  google: {
    activateOpen: "Registrarse y continuar",
    button: "Acceder o registrarse con Google",
    inviteIntro: "La primera vez necesitas un código de invitación. Cuando se verifique, podrás entrar.",
    verified: "Cuenta de Google verificada",
    waiting: "Termina de acceder con Google en el navegador y vuelve a la aplicación.",
    failed: "El acceso con Google no se completó o ha caducado. Inténtalo de nuevo.",
    activate: "Verificar invitación y continuar",
    activating: "Verificando…",
    cancel: "Usar otro método de acceso",
    retry: "Volver a acceder con Google",
  },
  apple: {
    button: "Iniciar sesión con Apple",
    verified: "Apple ID verificado",
    failed: "No se completó el inicio de sesión con Apple. Inténtalo de nuevo.",
  },
  invite: {
    quotaReached: "Las plazas sin invitación se han agotado. Introduce un código de invitación.",
    askBefore: "¿Necesitas una invitación? Escribe a ",
    askAfter: " para solicitarla.",
    mailSubject: "Solicitud de código de invitación de Personal Agent",
    askAdmin: "Pide un código de invitación a tu administrador. Cada código permite registrar una cuenta.",
  },
  sessionUnverified: "No podemos verificar tu sesión ahora. Lo volveremos a intentar cuando tengas conexión.",
  /** The console opened without reaching the server (no network, or the service is down). */
  offline: {
    title: "No se puede conectar con Personal Agent",
    noNetwork: "Este dispositivo no tiene conexión. La app se abrirá sola cuando vuelvas a estar en línea.",
    unreachable: "No se puede conectar con el servidor ahora. La app se abrirá sola cuando vuelva.",
    retry: "Reintentar",
  },
  submit: {
    register: "Registrarse e iniciar sesión",
    registering: "Registrando…",
    login: "Iniciar sesión",
    loggingIn: "Iniciando sesión…",
  },
  switch: {
    haveAccount: "¿Ya tienes una cuenta? ",
    noAccount: "¿No tienes cuenta? ",
    toLogin: "Iniciar sesión",
    toRegister: "Crear una cuenta",
  },
  foreign: {
    title: (owner: string) => `Esta página pertenece a ${owner}`,
    body: (current: string) => `Has iniciado sesión como ${current}. Un navegador solo puede usar una cuenta a la vez.`,
    switchTo: (owner: string) => `Cerrar sesión y acceder como ${owner}`,
    backHome: "Volver a mi página",
  },
};
