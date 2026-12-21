// ═══════════════════════════════════════════════════════════════════════════════
//  enterpriseTeamRouter — equipo de la cuenta empresa
//
//  GET    /api/enterprise/me                          dueño y empleados: rol, pestañas, empresa, plan
//  GET    /api/enterprise/team                        dueño: empleados, estado de la clave, registro
//  POST   /api/enterprise/pin                         dueño: crear (con contraseña) o cambiar (con clave actual)
//  POST   /api/enterprise/team                        dueño + clave: crear empleado
//  PATCH  /api/enterprise/team/:memberUid/sections    dueño + clave: cambiar pestañas
//  POST   /api/enterprise/team/:memberUid/ban         dueño + clave: banear
//  POST   /api/enterprise/team/:memberUid/unban       dueño + clave: desbanear
//  DELETE /api/enterprise/team/:memberUid             dueño + clave: eliminar la cuenta
//  POST   /api/enterprise/team/:memberUid/resend-invite  dueño: reenviar el mail de acceso
//  POST   /api/enterprise/logo/signature              dueño: firma para subir el logo (a un archivo provisorio)
//  PUT    /api/enterprise/logo                        dueño + clave: pasa el provisorio a logo oficial
//
//  Reglas que se cumplen en todas:
//   - La empresa sale SIEMPRE del token (req.enterprise.uid), nunca del body.
//   - Cada empleado se busca con { ownerUid del token, uid del empleado }: un dueño
//     no puede tocar empleados de otra empresa aunque mande otro uid.
//   - Las acciones que cambian algo exigen Origin propio y JSON (CSRF), límite de
//     pedidos por cuenta y, las principales, la clave de firma del dueño.
// ═══════════════════════════════════════════════════════════════════════════════

const express   = require("express");
const crypto    = require("crypto");
const axios     = require("axios");
const rateLimitLib = require("express-rate-limit");
const { BrevoClient } = require("@getbrevo/brevo");

const auth = require("../config/firebase");
const enterpriseMiddleware = require("../middleware/enterpriseMiddleware");
const { EnterpriseTeam, ENTERPRISE_SECTIONS, MAX_MEMBERS, LOG_MAX } = require("../models/EnterpriseTeam");
const { Vacancy } = require("../models/vacancyModel");
const { hashPin, verifyPinAgainstHash, PIN_REGEX } = require("../utils/signPin");
const { claimsByteSize, MAX_CLAIMS_BYTES } = require("../utils/planClaims");
const { disconnectApplicantViewer } = require("../sseManager/sseApplicants");

const enterpriseTeamRouter = express.Router();
const { requireOwner } = enterpriseMiddleware;

const esProduccion = process.env.NODE_ENV === "production";
const rateLimit    = rateLimitLib.rateLimit || rateLimitLib;
const brevo        = new BrevoClient({ apiKey: process.env.BREVO_API_KEY });

// ─── Config ───────────────────────────────────────────────────────────────────
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MS      = 15 * 60 * 1000;
const UID_REGEX        = /^[A-Za-z0-9_-]{1,128}$/;
const NAME_MIN         = 2;
const NAME_MAX         = 60;
const PASSWORD_MAX     = 128;
const LOGO_URL_MAX     = 300;

// Cloudinary: mismo preset firmado que el resto del proyecto.
// Cada empresa tiene como mucho DOS archivos:
//  - company-logos/pending/<uid>: lo que se sube. Cada subida pisa la anterior.
//  - company-logos/<uid>: el logo oficial. Solo cambia en el PUT, con la clave.
// Así, aunque alguien consiga una firma de subida, no puede cambiar el logo
// que ven los alumnos sin la clave del dueño.
const CLOUDINARY_PRESET          = "product-images";
const CLOUDINARY_LOGO_FOLDER     = "company-logos";
const CLOUDINARY_PENDING_FOLDER  = "company-logos/pending";
const CLOUDINARY_ALLOWED_FORMATS = "jpg,jpeg,png,webp"; // sin svg (puede llevar scripts) ni html/raw

// ─── Helpers generales ────────────────────────────────────────────────────────
const getClientIp = (req) => {
    const cfIp = req.headers["cf-connecting-ip"];
    if (cfIp) return String(cfIp);
    const forwarded = req.headers["x-forwarded-for"];
    if (forwarded) return String(forwarded).split(",")[0].trim();
    return req.ip || null;
};

const normalizeEmail = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const isValidEmail   = (e) => !!e && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

const escapeHtml = (v) => String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function validateName(value) {
    if (typeof value !== "string") return null;
    const name = value.trim().replace(/\s+/g, " ");
    if (name.length < NAME_MIN || name.length > NAME_MAX) return null;
    if (/[<>{}$]/.test(name)) return null;
    return name;
}

// Solo las pestañas conocidas, sin repetir, al menos una
function validateSections(value) {
    if (!Array.isArray(value) || value.length === 0 || value.length > ENTERPRISE_SECTIONS.length) return null;
    if (!value.every(s => typeof s === "string" && ENTERPRISE_SECTIONS.includes(s))) return null;
    return ENTERPRISE_SECTIONS.filter(s => value.includes(s)); // orden fijo y sin duplicados
}

const publicMember = (m) => ({
    uid:       m.uid,
    email:     m.email,
    name:      m.name,
    sections:  m.sections || [],
    status:    m.status,
    createdAt: m.createdAt,
    bannedAt:  m.bannedAt || null,
});

// ─── CSRF: Origin propio + JSON ───────────────────────────────────────────────
// La cookie de sesión viaja sola: sin esto, otra página podría disparar estas
// acciones desde el navegador del dueño. Mismos orígenes que el CORS de index.js.
const ALLOWED_ORIGINS = [
    process.env.LOCAL_LINK, process.env.LOCAL_HOST_MOBILE, process.env.API_BACKEND_URL,
    process.env.FRONT_END, process.env.FRONT_END_WWW, process.env.LOCAL_HOST,
].filter(Boolean).map(o => o.replace(/\/+$/, ""));

function sameOriginGuard(req, res, next) {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.replace(/\/+$/, "") : "";
    if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
        return res.status(403).json({ code: "ORIGIN_NOT_ALLOWED", message: "Origen no permitido." });
    }
    if (!req.is("application/json")) {
        return res.status(415).json({ code: "JSON_REQUIRED", message: "El pedido tiene que ser JSON." });
    }
    next();
}

// ─── Límites de pedidos (por cuenta, no por IP: ya hay sesión) ────────────────
const makeUidLimiter = (limit, windowMs, message, extra = {}) => rateLimit({
    windowMs,
    limit,
    ...extra,
    standardHeaders: "draft-7",
    legacyHeaders:   false,
    keyGenerator:    (req) => `ent:${req.user?.uid || "anon"}`,
    handler:         (req, res) => res.status(429).json({ code: "TOO_MANY_REQUESTS", message }),
});

const teamWriteLimiter = makeUidLimiter(30, 15 * 60 * 1000, "Demasiadas acciones seguidas. Esperá unos minutos.");
// Invitaciones: solo cuentan las que mandaron un mail (un error de tipeo no gasta cupo)
const inviteLimiter    = makeUidLimiter(6,  60 * 60 * 1000, "Demasiadas invitaciones. Probá de nuevo en una hora.", { skipFailedRequests: true });
// Crear/cambiar clave: solo cuentan los intentos fallidos (frena adivinar la contraseña)
const pinSetupLimiter  = makeUidLimiter(10, 60 * 60 * 1000, "Demasiados intentos fallidos. Probá de nuevo en una hora.", { skipSuccessfulRequests: true });
const logoSignLimiter  = makeUidLimiter(10, 60 * 60 * 1000, "Demasiadas subidas. Probá de nuevo en una hora.");
const readLimiter      = makeUidLimiter(120, 60 * 1000,     "Demasiados pedidos seguidos. Esperá un minuto.");

// ─── Equipo y registro ────────────────────────────────────────────────────────
async function getOrCreateTeam(ownerUid) {
    try {
        return await EnterpriseTeam.findOneAndUpdate(
            { ownerUid },
            { $setOnInsert: { ownerUid } },
            { upsert: true, new: true }
        ).lean();
    } catch (err) {
        // Dos pedidos en paralelo creando el mismo documento: el segundo choca con
        // el índice único y alcanza con leer el que ganó
        if (err?.code === 11000) return EnterpriseTeam.findOne({ ownerUid }).lean();
        throw err;
    }
}

async function teamLog(req, entry) {
    try {
        await EnterpriseTeam.updateOne(
            { ownerUid: req.enterprise.uid },
            { $push: { log: { $each: [{
                at:          new Date(),
                actorUid:    req.user?.uid || null,
                ip:          getClientIp(req),
                result:      "success",
                ...entry,
            }], $slice: -LOG_MAX } } }
        );
    } catch (err) {
        console.error(esProduccion ? "enterpriseTeam log failed 🔴" : `enterpriseTeam log failed 🔴 ${err}`);
    }
}

// ─── Clave de firma del dueño ─────────────────────────────────────────────────
// 5 intentos y 15 minutos de bloqueo. El intento se reserva ANTES de verificar y
// de forma atómica: 100 pedidos en paralelo no consiguen 100 intentos.
// Devuelve null si la clave es correcta, o { status, body } para responder.
async function checkOwnerPin(ownerUid, pin) {
    if (typeof pin !== "string" || !PIN_REGEX.test(pin)) {
        return { status: 400, body: { code: "PIN_FORMAT", message: "La clave de firma son 4 dígitos." } };
    }

    const now = new Date();

    const team = await EnterpriseTeam.findOneAndUpdate(
        {
            ownerUid,
            pinHash: { $ne: null },
            $or: [{ pinLockedUntil: null }, { pinLockedUntil: { $lte: now } }],
        },
        { $inc: { pinFailedCount: 1 }, $set: { pinLockedUntil: null } },
        { new: true }
    ).select("+pinHash");

    if (!team) {
        const current = await EnterpriseTeam.findOne({ ownerUid }).select("+pinHash").lean();
        if (!current?.pinHash) {
            return { status: 409, body: { code: "PIN_NOT_CONFIGURED", message: "Primero creá tu clave de firma en Equipo." } };
        }
        return { status: 429, body: {
            code:        "PIN_LOCKED",
            message:     "Clave de firma bloqueada por demasiados intentos. Probá de nuevo en 15 minutos.",
            lockedUntil: current.pinLockedUntil,
        }};
    }

    const lock = async () => {
        const lockedUntil = new Date(Date.now() + PIN_LOCK_MS);
        await EnterpriseTeam.updateOne({ ownerUid }, { $set: { pinLockedUntil: lockedUntil, pinFailedCount: 0 } });
        return { status: 429, body: {
            code:        "PIN_LOCKED",
            message:     "Clave de firma bloqueada por demasiados intentos. Probá de nuevo en 15 minutos.",
            lockedUntil,
        }};
    };

    if (team.pinFailedCount > PIN_MAX_ATTEMPTS) return lock();

    const valid = await verifyPinAgainstHash(pin, team.pinHash);

    if (valid) {
        await EnterpriseTeam.updateOne({ ownerUid }, { $set: { pinFailedCount: 0 } });
        return null;
    }

    const remaining = PIN_MAX_ATTEMPTS - team.pinFailedCount;
    if (remaining <= 0) return lock();

    return { status: 401, body: {
        code:      "PIN_INVALID",
        message:   `Clave de firma incorrecta. Te quedan ${remaining} intento${remaining === 1 ? "" : "s"}.`,
        remaining,
    }};
}

// Atajo para las rutas: si la clave falla, responde y registra
async function requirePin(req, res, action, targetEmail = null) {
    let failure;
    try {
        failure = await checkOwnerPin(req.enterprise.uid, req.body?.pin);
    } catch (err) {
        console.error(esProduccion ? "enterprise PIN check failed 🔴" : `enterprise PIN check failed 🔴 ${err}`);
        res.status(500).json({ message: "Error verificando la clave de firma" });
        return false;
    }
    if (failure) {
        if (failure.status === 401 || failure.status === 429) {
            await teamLog(req, { action, targetEmail, result: failure.body.code.toLowerCase() });
        }
        res.status(failure.status).json(failure.body);
        return false;
    }
    return true;
}

// ─── Contraseña del dueño (solo para crear la clave la primera vez) ───────────
async function verifyOwnerPassword(email, password, expectedUid) {
    try {
        const { data } = await axios.post(
            `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${process.env.FIREBASE_API_KEY}`,
            { email, password, returnSecureToken: false },
            { timeout: 8000 }
        );
        return data?.localId === expectedUid;
    } catch {
        return false;
    }
}

// ─── Mail de acceso para el empleado (link de Firebase, enviado por Brevo) ────
async function sendMemberInvite(email, memberName, companyName) {
    const frontendUrl = process.env.FRONT_END || process.env.LOCAL_HOST || "http://localhost:5173";
    const link = await auth.generatePasswordResetLink(email, { url: `${frontendUrl}/` });

    const company = escapeHtml(companyName || "tu empresa");
    const name    = escapeHtml(memberName);
    const safeLink = escapeHtml(link);

    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Acceso al panel de empresa — Hidden Security</title>
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;700;900&display=swap" rel="stylesheet">
</head>
<body style="margin:0;padding:0;background-color:#111111;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#111111;padding:40px 16px;">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#000000;border:1px solid #ccff00;">
  <tr><td style="background-color:#ccff00;padding:28px 40px 24px;">
    <p style="font-family:'Montserrat',Arial,sans-serif;font-size:9px;font-weight:700;letter-spacing:4px;text-transform:uppercase;color:rgba(0,0,0,0.45);margin:0 0 6px;">// HIDDEN_SECURITY</p>
    <p style="font-family:'Montserrat',Arial,sans-serif;font-size:28px;font-weight:900;letter-spacing:-1.5px;text-transform:uppercase;color:#000000;line-height:1;margin:0;">HIDDEN<span style="font-weight:400;">SECURITY</span></p>
  </td></tr>
  <tr><td style="background-color:#000000;padding:44px 40px 40px;">
    <p style="font-family:'Montserrat',Arial,sans-serif;font-size:30px;font-weight:900;letter-spacing:-2px;text-transform:uppercase;color:#ffffff;line-height:1.05;margin:0 0 18px;">
      HOLA ${name},<br/><span style="color:#ccff00;font-weight:400;">TE DIERON ACCESO.</span>
    </p>
    <p style="font-family:'Montserrat',Arial,sans-serif;font-size:13px;color:rgba(255,255,255,0.6);line-height:1.85;margin:0 0 32px;">
      <b style="color:#ffffff;">${company}</b> te creó una cuenta en su panel de empresa de Hidden Security.
      Elegí tu contraseña con el botón de abajo y después ingresá con este mail.
    </p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:32px;"><tr>
      <td style="background-color:#ccff00;">
        <a href="${safeLink}" style="display:block;padding:18px 40px;font-family:'Montserrat',Arial,sans-serif;font-size:11px;font-weight:900;letter-spacing:3px;text-transform:uppercase;color:#000000;text-decoration:none;white-space:nowrap;">ELEGIR CONTRASEÑA →</a>
      </td>
    </tr></table>
    <p style="font-family:'Montserrat',Arial,sans-serif;font-size:10px;color:rgba(255,255,255,0.3);line-height:1.6;margin:0;">
      Si no esperabas este mail, ignoralo: nadie puede entrar sin elegir una contraseña desde este link.
    </p>
  </td></tr>
  <tr><td style="background-color:#ccff00;padding:11px 40px;">
    <p style="font-family:'Montserrat',Arial,sans-serif;font-size:8px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:rgba(0,0,0,0.5);margin:0;">© ${new Date().getFullYear()} HIDDEN SECURITY · MENSAJE AUTOMÁTICO</p>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;

    await brevo.transactionalEmails.sendTransacEmail({
        sender:      { email: process.env.EMAIL_FROM, name: "Hidden Security" },
        to:          [{ email }],
        subject:     "Tu acceso al panel de empresa — Hidden Security",
        htmlContent: html,
    });
}

// ─── Cloudinary ───────────────────────────────────────────────────────────────
function signCloudinaryParams(params, apiSecret) {
    const toSign = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&");
    return crypto.createHash("sha1").update(toSign + apiSecret).digest("hex");
}

// El logo solo puede ser el archivo de ESTA empresa en NUESTRA cuenta de Cloudinary
function isValidOwnLogoUrl(value, ownerUid) {
    if (typeof value !== "string" || value.length > LOGO_URL_MAX) return false;
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    if (!cloud) return false;
    if (/["'<>\s\\]/.test(value)) return false;
    try {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.hostname !== "res.cloudinary.com") return false;
        if (url.search || url.hash) return false;
        if (!url.pathname.startsWith(`/${cloud}/image/upload/`)) return false;
        return url.pathname.includes(`/${CLOUDINARY_LOGO_FOLDER}/${ownerUid}.`);
    } catch {
        return false;
    }
}

// Saca el public_id de una URL de nuestra cuenta, solo si es un logo de la
// carpeta de logos. Cualquier otra cosa → null (no se borra nada).
function logoPublicIdFromUrl(value) {
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    if (!cloud || typeof value !== "string") return null;
    try {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.hostname !== "res.cloudinary.com") return null;
        const prefix = `/${cloud}/image/upload/`;
        if (!url.pathname.startsWith(prefix)) return null;
        const segments = url.pathname.slice(prefix.length).split("/");
        if (/^v\d+$/.test(segments[0])) segments.shift();         // versión
        const publicId = segments.join("/").replace(/\.[a-z0-9]{2,5}$/i, "");
        return new RegExp(`^${CLOUDINARY_LOGO_FOLDER}/[A-Za-z0-9_-]{1,128}$`).test(publicId) ? publicId : null;
    } catch {
        return null;
    }
}

// Pasa el archivo provisorio a logo oficial (pisa el anterior y limpia la caché)
async function promotePendingLogo(ownerUid) {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey    = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiKey || !apiSecret) throw new Error("Cloudinary no configurado");

    const params = {
        from_public_id: `${CLOUDINARY_PENDING_FOLDER}/${ownerUid}`,
        invalidate:     "true",
        overwrite:      "true",
        timestamp:      Math.floor(Date.now() / 1000),
        to_public_id:   `${CLOUDINARY_LOGO_FOLDER}/${ownerUid}`,
    };
    const body = new URLSearchParams({
        ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
        api_key:   apiKey,
        signature: signCloudinaryParams(params, apiSecret),
    });
    const { data } = await axios.post(
        `https://api.cloudinary.com/v1_1/${cloudName}/image/rename`,
        body.toString(),
        { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }
    );
    return data?.secure_url || null;
}

async function destroyCloudinaryImage(publicId) {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey    = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiKey || !apiSecret) throw new Error("Cloudinary no configurado");

    const params = { invalidate: "true", public_id: publicId, timestamp: Math.floor(Date.now() / 1000) };
    const body = new URLSearchParams({
        ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
        api_key:   apiKey,
        signature: signCloudinaryParams(params, apiSecret),
    });
    await axios.post(
        `https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`,
        body.toString(),
        { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 8000 }
    );
}

// ─── Busca un empleado de ESTA empresa en Firebase y confirma que es suyo ─────
async function getOwnMemberRecord(ownerUid, memberUid) {
    const user = await auth.getUser(memberUid);
    const c = user.customClaims || {};
    if (c.enterpriseRole !== "member" || c.enterpriseOwnerUid !== ownerUid) return null;
    return user;
}

const memberUidOk = (req, res) => {
    const { memberUid } = req.params;
    if (!UID_REGEX.test(memberUid || "")) {
        res.status(400).json({ code: "UID_INVALID", message: "Empleado inválido." });
        return null;
    }
    if (memberUid === req.enterprise.uid) {
        res.status(403).json({ code: "SELF_TARGET", message: "No podés aplicar esto a la cuenta titular." });
        return null;
    }
    return memberUid;
};

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/enterprise/me — lo que el panel necesita saber de la sesión
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.get("/api/enterprise/me", enterpriseMiddleware, readLimiter, async (req, res) => {
    try {
        const ent = req.enterprise;
        let oc = ent.ownerClaims || {};

        // El dueño lee sus claims en vivo: el token puede tener el cupo o el plan
        // de hace una hora. Los empleados ya las traen frescas del middleware.
        if (ent.role === "owner") {
            try {
                const fresh = await auth.getUser(ent.uid);
                oc = fresh.customClaims || oc;
            } catch { /* si falla, se usa lo del token */ }
        }

        let pinConfigured = false;
        if (ent.role === "owner") {
            const team = await EnterpriseTeam.findOne({ ownerUid: ent.uid }).select("pinSetAt").lean();
            pinConfigured = !!team?.pinSetAt;
        }

        res.set("Cache-Control", "no-store");
        return res.json({
            role:     ent.role,
            sections: ent.sections,
            company:  {
                name: oc.companyName || null,
                logo: oc.companyLogo || null,
            },
            plan: {
                enterprisePlan:       oc.enterprisePlan       || null,
                enterprisePlanExpiry: oc.enterprisePlanExpiry || null,
                vacancyLimit:         oc.vacancyLimit         ?? null,
                vacanciesUsed:        oc.vacanciesUsed        ?? 0,
                purchases:            Array.isArray(oc.purchases) ? oc.purchases : [],
                purchaseExpiry:       oc.purchaseExpiry && typeof oc.purchaseExpiry === "object" ? oc.purchaseExpiry : {},
            },
            pinConfigured,
        });
    } catch (err) {
        console.error(esProduccion ? "Error GET /enterprise/me" : `Error GET /enterprise/me: ${err}`);
        return res.status(500).json({ message: "Error al leer la cuenta" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/enterprise/team — empleados, estado de la clave y registro (dueño)
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.get("/api/enterprise/team", enterpriseMiddleware, requireOwner, readLimiter, async (req, res) => {
    try {
        const team = await getOrCreateTeam(req.enterprise.uid);
        const now  = new Date();

        res.set("Cache-Control", "no-store");
        return res.json({
            members:        (team.members || []).map(publicMember),
            maxMembers:     MAX_MEMBERS,
            sections:       ENTERPRISE_SECTIONS,
            pinConfigured:  !!team.pinSetAt,
            pinLockedUntil: team.pinLockedUntil && team.pinLockedUntil > now ? team.pinLockedUntil : null,
            log:            (team.log || []).slice(-30).reverse().map(l => ({
                at: l.at, action: l.action, targetEmail: l.targetEmail, result: l.result,
            })),
        });
    } catch (err) {
        console.error(esProduccion ? "Error GET /enterprise/team" : `Error GET /enterprise/team: ${err}`);
        return res.status(500).json({ message: "Error al leer el equipo" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/enterprise/pin — crear o cambiar la clave de firma (dueño)
//  Crear:   { pin, password }      → pide la contraseña de la cuenta
//  Cambiar: { pin, currentPin }    → pide la clave actual
//  (si se la olvida, la resetea el admin desde el ClaimsManager)
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.post("/api/enterprise/pin", enterpriseMiddleware, requireOwner, sameOriginGuard, pinSetupLimiter, async (req, res) => {
    const ownerUid = req.enterprise.uid;
    const { pin, password, currentPin } = req.body || {};

    if (typeof pin !== "string" || !PIN_REGEX.test(pin)) {
        return res.status(400).json({ code: "PIN_FORMAT", message: "La clave de firma son 4 dígitos." });
    }
    if (/^(\d)\1{3}$/.test(pin) || ["1234", "4321", "0123", "9876"].includes(pin)) {
        return res.status(400).json({ code: "PIN_WEAK", message: "Elegí una clave menos obvia (sin 4 iguales ni secuencias)." });
    }

    try {
        const team = await getOrCreateTeam(ownerUid);

        if (!team.pinSetAt) {
            // ── Primera vez: se confirma con la contraseña de la cuenta ────────
            if (typeof password !== "string" || !password || password.length > PASSWORD_MAX) {
                return res.status(400).json({ code: "PASSWORD_REQUIRED", message: "Ingresá la contraseña de tu cuenta." });
            }
            const email = req.user.email;
            if (!email || !(await verifyOwnerPassword(email, password, ownerUid))) {
                await teamLog(req, { action: "pin_create", result: "bad_password" });
                return res.status(401).json({ code: "PASSWORD_INVALID", message: "La contraseña no es correcta." });
            }

            const pinHash = await hashPin(pin);
            // Solo si sigue sin clave: dos pedidos en paralelo no pueden pisarse
            const result = await EnterpriseTeam.updateOne(
                { ownerUid, pinSetAt: null },
                { $set: { pinHash, pinSetAt: new Date(), pinFailedCount: 0, pinLockedUntil: null } }
            );
            if (result.matchedCount === 0) {
                return res.status(409).json({ code: "PIN_ALREADY_SET", message: "La clave ya estaba creada." });
            }
            await teamLog(req, { action: "pin_create" });
            return res.status(201).json({ message: "Clave de firma creada." });
        }

        // ── Cambio: se confirma con la clave actual ─────────────────────────────
        const failure = await checkOwnerPin(ownerUid, currentPin);
        if (failure) {
            if (failure.status === 401 || failure.status === 429) {
                await teamLog(req, { action: "pin_change", result: failure.body.code.toLowerCase() });
            }
            return res.status(failure.status).json(failure.body);
        }

        const pinHash = await hashPin(pin);
        await EnterpriseTeam.updateOne(
            { ownerUid },
            { $set: { pinHash, pinSetAt: new Date(), pinFailedCount: 0, pinLockedUntil: null } }
        );
        await teamLog(req, { action: "pin_change" });
        return res.json({ message: "Clave de firma actualizada." });
    } catch (err) {
        console.error(esProduccion ? "Error POST /enterprise/pin" : `Error POST /enterprise/pin: ${err}`);
        return res.status(500).json({ message: "Error al guardar la clave" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/enterprise/team — crear empleado (dueño + clave)
//  body: { pin, email, name, sections: ["vacancy" | "postulados" | "users"] }
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.post("/api/enterprise/team", enterpriseMiddleware, requireOwner, sameOriginGuard, teamWriteLimiter, inviteLimiter, async (req, res) => {
    const ownerUid = req.enterprise.uid;

    // 1. Formato (antes de la clave: un error de tipeo no gasta intentos)
    const email    = normalizeEmail(req.body?.email);
    const name     = validateName(req.body?.name);
    const sections = validateSections(req.body?.sections);

    if (!isValidEmail(email)) return res.status(400).json({ code: "EMAIL_INVALID", message: "Mail inválido." });
    if (!name)                return res.status(400).json({ code: "NAME_INVALID", message: `Nombre de ${NAME_MIN} a ${NAME_MAX} caracteres, sin < > { } $.` });
    if (!sections)            return res.status(400).json({ code: "SECTIONS_INVALID", message: "Elegí al menos una sección válida." });

    // 2. Clave de firma
    if (!(await requirePin(req, res, "member_create", email))) return;

    let createdUid = null;
    let seatReserved = false;

    try {
        // 3. El mail no puede tener cuenta: así nadie se queda con la cuenta de un
        //    alumno, partner o admin sumándole el rol de empresa
        try {
            await auth.getUserByEmail(email);
            await teamLog(req, { action: "member_create", targetEmail: email, result: "email_taken" });
            return res.status(409).json({ code: "EMAIL_UNAVAILABLE", message: "Ese mail ya tiene una cuenta en Hidden Security. Usá otro." });
        } catch (err) {
            if (err?.code !== "auth/user-not-found") throw err;
        }

        await getOrCreateTeam(ownerUid);

        // 4. Reservar el lugar de forma atómica: si ya hay MAX_MEMBERS o el mail ya
        //    está en el equipo, no entra (dos altas en paralelo no pasan el cupo)
        const now = new Date();
        const reserved = await EnterpriseTeam.findOneAndUpdate(
            {
                ownerUid,
                [`members.${MAX_MEMBERS - 1}`]: { $exists: false },
                "members.email": { $ne: email },
            },
            { $push: { members: { uid: null, email, name, sections, status: "pending", createdAt: now, updatedAt: now } } },
            { new: true }
        ).lean();

        if (!reserved) {
            const team = await EnterpriseTeam.findOne({ ownerUid }).select("members.email").lean();
            const full = (team?.members?.length || 0) >= MAX_MEMBERS;
            return res.status(409).json(full
                ? { code: "TEAM_FULL", message: `Ya tenés ${MAX_MEMBERS} cuentas asignadas. Eliminá una para crear otra.` }
                : { code: "EMAIL_IN_TEAM", message: "Ese mail ya está en tu equipo." });
        }
        seatReserved = true;

        // 5. Cuenta de Firebase sin contraseña: la elige el empleado con el link
        const userRecord = await auth.createUser({ email, displayName: name, emailVerified: false, disabled: false });
        createdUid = userRecord.uid;

        // 6. Claims de empleado (cuenta nueva: no hay claims previas que combinar)
        await auth.setCustomUserClaims(createdUid, {
            isEnterprise:       true,
            enterpriseRole:     "member",
            enterpriseOwnerUid: ownerUid,
        });

        await EnterpriseTeam.updateOne(
            { ownerUid, "members.email": email },
            { $set: { "members.$.uid": createdUid, "members.$.status": "active", "members.$.updatedAt": new Date() } }
        );

        // 7. Mail con el link para elegir contraseña
        let inviteSent = true;
        try {
            await sendMemberInvite(email, name, req.enterprise.ownerClaims?.companyName);
        } catch (mailErr) {
            inviteSent = false;
            console.error(esProduccion ? "Member invite email failed 🔴" : `Member invite email failed 🔴 ${mailErr}`);
        }

        await teamLog(req, { action: "member_create", targetEmail: email, detail: sections.join(",") });

        return res.status(201).json({
            message: inviteSent ? "Cuenta creada. Le enviamos el mail para elegir su contraseña." : "Cuenta creada, pero no se pudo enviar el mail. Reenvialo desde la lista.",
            inviteSent,
            member: publicMember({ uid: createdUid, email, name, sections, status: "active", createdAt: now }),
        });
    } catch (err) {
        // Volver atrás lo que se haya hecho: sin cuenta huérfana ni lugar ocupado
        if (createdUid) {
            try { await auth.deleteUser(createdUid); } catch (e) { console.error("Rollback deleteUser failed 🔴", e?.message); }
        }
        if (seatReserved) {
            try { await EnterpriseTeam.updateOne({ ownerUid }, { $pull: { members: { email, status: "pending" } } }); }
            catch (e) { console.error("Rollback seat failed 🔴", e?.message); }
            if (createdUid) {
                try { await EnterpriseTeam.updateOne({ ownerUid }, { $pull: { members: { uid: createdUid } } }); } catch { /* nada */ }
            }
        }
        if (err?.code === "auth/email-already-exists") {
            return res.status(409).json({ code: "EMAIL_UNAVAILABLE", message: "Ese mail ya tiene una cuenta en Hidden Security. Usá otro." });
        }
        await teamLog(req, { action: "member_create", targetEmail: email, result: "error" });
        console.error(esProduccion ? "Error POST /enterprise/team" : `Error POST /enterprise/team: ${err}`);
        return res.status(500).json({ message: "Error al crear la cuenta" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  PATCH /api/enterprise/team/:memberUid/sections — pestañas (dueño + clave)
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.patch("/api/enterprise/team/:memberUid/sections", enterpriseMiddleware, requireOwner, sameOriginGuard, teamWriteLimiter, async (req, res) => {
    const ownerUid  = req.enterprise.uid;
    const memberUid = memberUidOk(req, res);
    if (!memberUid) return;

    const sections = validateSections(req.body?.sections);
    if (!sections) return res.status(400).json({ code: "SECTIONS_INVALID", message: "Elegí al menos una sección válida." });

    try {
        const team = await EnterpriseTeam.findOne({ ownerUid, "members.uid": memberUid }, { "members.$": 1 }).lean();
        const member = team?.members?.[0];
        if (!member) return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });

        if (!(await requirePin(req, res, "member_sections", member.email))) return;

        await EnterpriseTeam.updateOne(
            { ownerUid, "members.uid": memberUid },
            { $set: { "members.$.sections": sections, "members.$.updatedAt": new Date() } }
        );

        // Si le sacaron Postulados, se corta su aviso en vivo de postulaciones
        if (!sections.includes("postulados")) disconnectApplicantViewer(memberUid);

        await teamLog(req, { action: "member_sections", targetEmail: member.email, detail: sections.join(",") });
        return res.json({ message: "Permisos actualizados.", member: publicMember({ ...member, sections }) });
    } catch (err) {
        console.error(esProduccion ? "Error PATCH /enterprise/team/sections" : `Error PATCH /enterprise/team/sections: ${err}`);
        return res.status(500).json({ message: "Error al actualizar los permisos" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/enterprise/team/:memberUid/ban — banear (dueño + clave)
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.post("/api/enterprise/team/:memberUid/ban", enterpriseMiddleware, requireOwner, sameOriginGuard, teamWriteLimiter, async (req, res) => {
    const ownerUid  = req.enterprise.uid;
    const memberUid = memberUidOk(req, res);
    if (!memberUid) return;

    try {
        const team = await EnterpriseTeam.findOne({ ownerUid, "members.uid": memberUid }, { "members.$": 1 }).lean();
        const member = team?.members?.[0];
        if (!member) return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });
        if (member.status !== "active") return res.status(409).json({ code: "MEMBER_NOT_ACTIVE", message: "Esta cuenta ya está baneada." });

        if (!(await requirePin(req, res, "member_ban", member.email))) return;

        // Doble chequeo contra Firebase: la cuenta tiene que ser de esta empresa
        const record = await getOwnMemberRecord(ownerUid, memberUid);
        if (!record) return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });

        // Primero Mongo: aunque Firebase falle después, el middleware ya lo deja afuera
        const now = new Date();
        await EnterpriseTeam.updateOne(
            { ownerUid, members: { $elemMatch: { uid: memberUid, status: "active" } } },
            { $set: { "members.$.status": "banned", "members.$.bannedAt": now, "members.$.updatedAt": now } }
        );

        // Merge con sus claims + revocar sesiones
        await auth.setCustomUserClaims(memberUid, {
            ...(record.customClaims || {}),
            banned:       true,
            bannedAt:     now.getTime(),
            bannedReason: "Banned by enterprise owner.",
        });
        await auth.revokeRefreshTokens(memberUid);
        disconnectApplicantViewer(memberUid);

        await teamLog(req, { action: "member_ban", targetEmail: member.email });
        return res.json({ message: "Cuenta baneada. Se cerraron sus sesiones." });
    } catch (err) {
        if (err?.code === "auth/user-not-found") return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });
        console.error(esProduccion ? "Error POST /enterprise/team/ban" : `Error POST /enterprise/team/ban: ${err}`);
        return res.status(500).json({ message: "Error al banear la cuenta" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/enterprise/team/:memberUid/unban — desbanear (dueño + clave)
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.post("/api/enterprise/team/:memberUid/unban", enterpriseMiddleware, requireOwner, sameOriginGuard, teamWriteLimiter, async (req, res) => {
    const ownerUid  = req.enterprise.uid;
    const memberUid = memberUidOk(req, res);
    if (!memberUid) return;

    try {
        const team = await EnterpriseTeam.findOne({ ownerUid, "members.uid": memberUid }, { "members.$": 1 }).lean();
        const member = team?.members?.[0];
        if (!member) return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });
        if (member.status !== "banned") return res.status(409).json({ code: "MEMBER_NOT_BANNED", message: "Esta cuenta no está baneada." });

        if (!(await requirePin(req, res, "member_unban", member.email))) return;

        const record = await getOwnMemberRecord(ownerUid, memberUid);
        if (!record) return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });

        // Quita solo los datos del ban y conserva el resto de sus claims
        const { banned, bannedAt, bannedReason, ...rest } = record.customClaims || {};
        await auth.setCustomUserClaims(memberUid, { ...rest, banned: false });
        await auth.revokeRefreshTokens(memberUid);

        await EnterpriseTeam.updateOne(
            { ownerUid, members: { $elemMatch: { uid: memberUid, status: "banned" } } },
            { $set: { "members.$.status": "active", "members.$.bannedAt": null, "members.$.updatedAt": new Date() } }
        );

        await teamLog(req, { action: "member_unban", targetEmail: member.email });
        return res.json({ message: "Cuenta reactivada. Tiene que volver a iniciar sesión." });
    } catch (err) {
        if (err?.code === "auth/user-not-found") return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });
        console.error(esProduccion ? "Error POST /enterprise/team/unban" : `Error POST /enterprise/team/unban: ${err}`);
        return res.status(500).json({ message: "Error al desbanear la cuenta" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  DELETE /api/enterprise/team/:memberUid — eliminar la cuenta (dueño + clave)
//  body: { pin }. Lo que publicó queda (es de la empresa) y queda en el registro.
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.delete("/api/enterprise/team/:memberUid", enterpriseMiddleware, requireOwner, sameOriginGuard, teamWriteLimiter, async (req, res) => {
    const ownerUid  = req.enterprise.uid;
    const memberUid = memberUidOk(req, res);
    if (!memberUid) return;

    try {
        const team = await EnterpriseTeam.findOne({ ownerUid, "members.uid": memberUid }, { "members.$": 1 }).lean();
        const member = team?.members?.[0];
        if (!member) return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });

        if (!(await requirePin(req, res, "member_delete", member.email))) return;

        // Solo se borra en Firebase si la cuenta es realmente un empleado de esta empresa
        try {
            const record = await getOwnMemberRecord(ownerUid, memberUid);
            if (record) {
                await auth.revokeRefreshTokens(memberUid);
                await auth.deleteUser(memberUid);
            } else {
                console.warn(`⚠️ enterprise delete: ${memberUid} no es empleado de ${ownerUid} en Firebase, solo se quita del equipo`);
            }
        } catch (fbErr) {
            if (fbErr?.code !== "auth/user-not-found") throw fbErr;
        }

        await EnterpriseTeam.updateOne({ ownerUid }, { $pull: { members: { uid: memberUid } } });
        disconnectApplicantViewer(memberUid);

        await teamLog(req, { action: "member_delete", targetEmail: member.email });
        return res.json({ message: "Cuenta eliminada." });
    } catch (err) {
        console.error(esProduccion ? "Error DELETE /enterprise/team" : `Error DELETE /enterprise/team: ${err}`);
        return res.status(500).json({ message: "Error al eliminar la cuenta" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/enterprise/team/:memberUid/resend-invite — reenviar el mail (dueño)
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.post("/api/enterprise/team/:memberUid/resend-invite", enterpriseMiddleware, requireOwner, sameOriginGuard, inviteLimiter, async (req, res) => {
    const ownerUid  = req.enterprise.uid;
    const memberUid = memberUidOk(req, res);
    if (!memberUid) return;

    try {
        const team = await EnterpriseTeam.findOne({ ownerUid, "members.uid": memberUid }, { "members.$": 1 }).lean();
        const member = team?.members?.[0];
        if (!member || member.status !== "active") {
            return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado o baneado." });
        }
        const record = await getOwnMemberRecord(ownerUid, memberUid);
        if (!record) return res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "Empleado no encontrado." });

        await sendMemberInvite(member.email, member.name, req.enterprise.ownerClaims?.companyName);
        await teamLog(req, { action: "member_resend_invite", targetEmail: member.email });
        return res.json({ message: "Mail reenviado." });
    } catch (err) {
        console.error(esProduccion ? "Error POST /enterprise/team/resend-invite" : `Error POST /enterprise/team/resend-invite: ${err}`);
        return res.status(500).json({ message: "No se pudo reenviar el mail" });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/enterprise/logo/signature — firma para subir el logo (dueño)
//  Solo sirve para el archivo PROVISORIO de esta empresa, pisa el anterior y
//  acepta solo imágenes. El logo oficial no cambia hasta el PUT con la clave.
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.post("/api/enterprise/logo/signature", enterpriseMiddleware, requireOwner, sameOriginGuard, logoSignLimiter, async (req, res) => {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey    = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    if (!cloudName || !apiKey || !apiSecret) {
        console.error("❌ Faltan CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET");
        return res.status(500).json({ message: "Subida de logos no disponible" });
    }

    const params = {
        allowed_formats: CLOUDINARY_ALLOWED_FORMATS,
        invalidate:      "true",
        overwrite:       "true",
        public_id:       `${CLOUDINARY_PENDING_FOLDER}/${req.enterprise.uid}`,
        timestamp:       Math.floor(Date.now() / 1000),
        upload_preset:   CLOUDINARY_PRESET,
    };

    res.set("Cache-Control", "no-store");
    return res.json({
        cloudName,
        apiKey,                                   // pública; el secret NO sale
        signature: signCloudinaryParams(params, apiSecret),
        ...params,
    });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  PUT /api/enterprise/logo — pasar el logo subido a oficial (dueño + clave)
//  body: { pin }. No recibe URL: el servidor ya sabe cuál es el archivo provisorio
//  de esta empresa. Borra el logo viejo de Cloudinary si era otro archivo.
// ═══════════════════════════════════════════════════════════════════════════════
enterpriseTeamRouter.put("/api/enterprise/logo", enterpriseMiddleware, requireOwner, sameOriginGuard, teamWriteLimiter, async (req, res) => {
    const ownerUid = req.enterprise.uid;

    if (!(await requirePin(req, res, "logo_change"))) return;

    let logoUrl;
    try {
        logoUrl = await promotePendingLogo(ownerUid);
    } catch (cloudErr) {
        const status = cloudErr?.response?.status;
        if (status === 404 || status === 400) {
            return res.status(400).json({ code: "LOGO_NOT_UPLOADED", message: "Primero subí la imagen del logo." });
        }
        console.error(esProduccion ? "Logo promote failed 🔴" : `Logo promote failed 🔴 ${cloudErr?.message}`);
        return res.status(502).json({ message: "No se pudo guardar el logo en Cloudinary. Probá de nuevo." });
    }

    // Lo que devuelve Cloudinary tiene que ser el archivo oficial de esta empresa
    if (!isValidOwnLogoUrl(logoUrl, ownerUid)) {
        console.error("Logo promote returned unexpected URL 🔴");
        return res.status(502).json({ message: "No se pudo guardar el logo. Probá de nuevo." });
    }

    try {
        const owner = await auth.getUser(ownerUid);
        const currentClaims = owner.customClaims || {};
        const oldLogo = currentClaims.companyLogo || null;

        const newClaims = { ...currentClaims, companyLogo: logoUrl };
        if (claimsByteSize(newClaims) > MAX_CLAIMS_BYTES) {
            return res.status(413).json({ code: "CLAIMS_TOO_LARGE", message: "No se pudo guardar el logo (datos de la cuenta demasiado grandes)." });
        }

        await auth.setCustomUserClaims(ownerUid, newClaims);
        enterpriseMiddleware.invalidateOwnerCache(ownerUid);

        // Las vacantes guardan el logo al publicarse: se actualizan todas
        await Vacancy.updateMany({ publishedBy: ownerUid }, { $set: { companyLogo: logoUrl } });

        // Borrar el archivo viejo solo si es un logo de nuestra cuenta y no es el
        // archivo oficial de esta empresa (ese ya se pisó)
        const oldId = logoPublicIdFromUrl(oldLogo);
        if (oldId && oldId !== `${CLOUDINARY_LOGO_FOLDER}/${ownerUid}`) {
            try {
                await destroyCloudinaryImage(oldId);
            } catch (cloudErr) {
                console.error(esProduccion ? "Old logo delete failed 🔴" : `Old logo delete failed 🔴 ${cloudErr?.message}`);
            }
        }

        await teamLog(req, { action: "logo_change" });
        return res.json({ message: "Logo actualizado.", companyLogo: logoUrl });
    } catch (err) {
        console.error(esProduccion ? "Error PUT /enterprise/logo" : `Error PUT /enterprise/logo: ${err}`);
        return res.status(500).json({ message: "Error al guardar el logo" });
    }
});

module.exports = enterpriseTeamRouter;