const mongoose = require("mongoose")

// Eventos que usa el backend. Antes la lista solo tenía los 7 primeros y los
// Audit.create() con "security-threat" fallaban la validación en silencio
// (quedaba solo el console.error): los incidentes no llegaban a la auditoría.
// Los que se guardan con updateOne/findOneAndUpdate (contadores) no pasan por
// el enum, pero se listan igual para que quede documentado qué existe.
const AUDIT_EVENTS = [
    "login", "logout", "token_refresh", "login_failed", "session_expired", "forced_logout", "invalid_token",
    "login-failed",        // contador de intentos de login (por email)
    "admin-pin-failed",    // contador de intentos de la clave del admin
    "admin-pin-session",   // sesión de admin atada al login con clave
    "email-cooldown",      // espera entre mails al mismo destinatario
    "security-threat",     // intento de acceso indebido detectado
]

const AuditSchema = new mongoose.Schema({
    uid: {
    type: String,
    index: true
  },
  email: {
    type: String,
    required: true,
    index: true
  },
  event: {
    type: String,
    enum: AUDIT_EVENTS,
    required: true,
    index: true
  },
  ip: {
    type: String,
    index: true
  },
  userAgent: String,
  country: String,

  createdAt: {
    type: Date,
    default: Date.now,
    immutable: true,
    index: true
  },
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },
  attempts: {
    type: Number,
    default: 0
  },
  lastAttemptAt: Date
}, { timestamps: true })

const Audit = mongoose.model("audit", AuditSchema)

module.exports = Audit