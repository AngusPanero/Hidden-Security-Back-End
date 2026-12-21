// ═══════════════════════════════════════════════════════════════════════════════
//  EnterpriseTeam — equipo de una cuenta empresa
//
//  Un documento por empresa (ownerUid = uid de la cuenta empresa original).
//  - La clave de firma del dueño (hash scrypt + pepper, nunca el número).
//  - Los empleados: hasta MAX_MEMBERS, cada uno con su cuenta de Firebase y las
//    pestañas del panel que puede ver.
//  - Un registro de lo que pasó en el equipo (quién hizo qué, desde qué IP).
//
//  Las cuentas empresa que ya existían no tienen documento: se crea solo la
//  primera vez que el dueño entra a "Equipo". Sin documento = sin empleados.
// ═══════════════════════════════════════════════════════════════════════════════

const mongoose = require("mongoose");

// Pestañas del panel de empresa que el dueño puede habilitar
const ENTERPRISE_SECTIONS = ["vacancy", "postulados", "users"];

// Dueño + 2 empleados = 3 cuentas como máximo
const MAX_MEMBERS = 2;

// Cuántas entradas del registro se guardan (las más viejas se descartan)
const LOG_MAX = 200;

const memberSchema = new mongoose.Schema(
  {
    uid:      { type: String, default: null },          // null mientras se crea la cuenta
    email:    { type: String, required: true, lowercase: true, trim: true },
    name:     { type: String, required: true, trim: true, maxlength: 60 },
    sections: {
      type:     [{ type: String, enum: ENTERPRISE_SECTIONS }],
      default:  [],
    },
    status:   { type: String, enum: ["pending", "active", "banned"], default: "pending" },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
    bannedAt:  { type: Date, default: null },
  },
  { _id: false }
);

const logSchema = new mongoose.Schema(
  {
    at:          { type: Date, default: Date.now },
    actorUid:    { type: String, default: null },
    action:      { type: String, required: true },
    targetEmail: { type: String, default: null },
    result:      { type: String, default: "success" },
    detail:      { type: String, default: null },
    ip:          { type: String, default: null },
  },
  { _id: false }
);

const enterpriseTeamSchema = new mongoose.Schema(
  {
    ownerUid: { type: String, required: true, unique: true },

    // Clave de firma del dueño — select:false para que nunca salga en un find común
    pinHash:        { type: String, default: null, select: false },
    pinSetAt:       { type: Date,   default: null },
    pinFailedCount: { type: Number, default: 0 },
    pinLockedUntil: { type: Date,   default: null },

    members: { type: [memberSchema], default: [] },
    log:     { type: [logSchema],    default: [] },
  },
  { timestamps: true }
);

// El middleware busca al empleado en cada pedido
enterpriseTeamSchema.index({ "members.uid": 1 });

const EnterpriseTeam = mongoose.model("EnterpriseTeam", enterpriseTeamSchema);

module.exports = { EnterpriseTeam, ENTERPRISE_SECTIONS, MAX_MEMBERS, LOG_MAX };