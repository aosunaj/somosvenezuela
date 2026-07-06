// Maquina de conversacion compartida (Telegram/WhatsApp) — barrel del modulo.
// Tipos y reducer PUROS; sin red, BD ni transporte. Los adaptadores la consumen.

export * from "./state.js";
export { step, isGlobalCommand } from "./machine.js";
export {
  BUTTON,
  RESCUE,
  WELCOME,
  HELP,
  menuButtons,
  confirmButtons,
  skipButtons,
  searchResults,
  searchPetResults,
  searchConnectPrompt,
  registerSummary,
  registerDone,
  petSummary,
  registerPetDone,
  deleteConfirm,
  markFoundConfirm,
  zonesList,
  needsList,
  roleButtons,
  roleButtonsPet,
  myPetsList,
  markFoundPetConfirm,
  foundPickPrompt,
  foundConfirm,
  reportRescatadoMessage,
} from "./messages.js";
