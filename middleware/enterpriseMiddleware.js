// ═══════════════════════════════════════════════════════════════════════════════
//  enterpriseMiddleware — acceso al panel de empresa
//
//  Dos tipos de cuenta pasan por acá:
//   - Dueño: la cuenta empresa original (todas las que ya existían). Sin cambios:
//     trabaja con sus propios datos y su plan, como siempre.
//   - Empleado: claims { isEnterprise, enterpriseRole: "member", enterpriseOwnerUid }.
//     Trabaja con los datos del dueño y solo con las pestañas que el dueño habilitó.
//
//  Deja en el pedido:
//   req.user       → claims verificadas del token (igual que antes)
//   req.enterprise → { uid, role, memberUid, sections, ownerClaims }
//       uid          = uid de la EMPRESA (el del dueño). Las rutas usan este, no req.user.uid.
//       ownerClaims  = claims del dueño (plan, cupo, nombre, logo)
//
//  Exporta también:
//   enterpriseMiddleware.requireSection("vacancy", ...) → 403 si el empleado no tiene la pestaña
//   enterpriseMiddleware.requireOwner                   → 403 si no es el dueño
// ═══════════════════════════════════════════════════════════════════════════════

const auth = require("../config/firebase");
const { EnterpriseTeam, ENTERPRISE_SECTIONS } = require("../models/EnterpriseTeam");

const esProduccion = (process.env.NODE_ENV === "production");

const UID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

// ─── Caché corta de la cuenta del dueño (solo para pedidos de empleados) ──────
// Cada pedido de un empleado necesita saber si el dueño sigue activo y su plan.
// Se guarda 30 segundos para no consultar Firebase en cada clic. Si el admin
// banea al dueño, sus empleados quedan afuera como mucho en 30 segundos.
const OWNER_CACHE_MS = 30 * 1000;
const ownerCache = new Map(); // ownerUid → { at, record }

async function getOwnerRecord(ownerUid) {
    const hit = ownerCache.get(ownerUid);
    if (hit && Date.now() - hit.at < OWNER_CACHE_MS) return hit.record;

    const user = await auth.getUser(ownerUid);
    const record = { disabled: !!user.disabled, claims: user.customClaims || {} };
    ownerCache.set(ownerUid, { at: Date.now(), record });

    // Que el mapa no crezca sin límite
    if (ownerCache.size > 1000) {
        const oldest = ownerCache.keys().next().value;
        ownerCache.delete(oldest);
    }
    return record;
}

// Para que un cambio del dueño (logo, plan) se vea al instante en sus empleados
function invalidateOwnerCache(ownerUid) {
    ownerCache.delete(ownerUid);
}

const deny = (res, status, code, message) => res.status(status).json({ code, message });

const enterpriseMiddleware = async (req, res, next) => {
    const token = req.cookies?.idToken;

    if (!token) {
        return res.status(401).json({ message: "No Enterprise Credentials! 🔴" });
    }

    let decoded;
    try {
        // checkRevoked = true: un baneo o una baja cortan la sesión al instante,
        // no cuando vence el token (antes podía seguir hasta 1 hora)
        decoded = await auth.verifyIdToken(token, true);
    } catch (error) {
        if (error?.code === "auth/id-token-revoked") {
            return res.status(401).json({ code: "auth/session-revoked", message: "Session revoked" });
        }
        console.error(esProduccion ? `Unauthorized! 🔴` : `Unauthorized! 🔴 ${error}`);
        return res.status(401).json({ message: "Unauthorized" });
    }

    // Antes no se miraba: una cuenta empresa baneada seguía entrando al panel
    if (decoded.banned === true) {
        return res.status(403).json({ code: "USER_BANNED", message: "User is banned" });
    }

    if (decoded.isEnterprise !== true) {
        return res.status(403).json({ message: "ACCESS_DENIED: ENTERPRISE_ONLY 🔴" });
    }

    req.user = decoded;

    // ── Dueño (todas las cuentas empresa que ya existían) ────────────────────
    if (decoded.enterpriseRole !== "member") {
        req.enterprise = {
            uid:         decoded.uid,
            role:        "owner",
            memberUid:   null,
            sections:    [...ENTERPRISE_SECTIONS],
            ownerClaims: decoded,
        };
        return next();
    }

    // ── Empleado ─────────────────────────────────────────────────────────────
    try {
        const ownerUid = decoded.enterpriseOwnerUid;
        if (typeof ownerUid !== "string" || !UID_REGEX.test(ownerUid) || ownerUid === decoded.uid) {
            return deny(res, 403, "ENTERPRISE_MEMBER_INVALID", "Cuenta de empleado inválida.");
        }

        // Tiene que seguir en el equipo de ESE dueño y estar activo (se lee en cada
        // pedido: si el dueño le saca una pestaña o lo banea, vale al instante)
        const team = await EnterpriseTeam.findOne(
            { ownerUid, "members.uid": decoded.uid },
            { "members.$": 1 }
        ).lean();
        const member = team?.members?.[0];

        if (!member || member.status !== "active") {
            return deny(res, 403, "ENTERPRISE_MEMBER_DISABLED", "Tu acceso a esta empresa no está activo.");
        }

        // El dueño tiene que seguir siendo una cuenta empresa activa
        const owner = await getOwnerRecord(ownerUid);
        const oc = owner.claims;
        if (owner.disabled || oc.banned === true || oc.isEnterprise !== true || oc.enterpriseRole === "member") {
            return deny(res, 403, "ENTERPRISE_OWNER_INACTIVE", "La cuenta de la empresa no está activa.");
        }

        req.enterprise = {
            uid:         ownerUid,
            role:        "member",
            memberUid:   decoded.uid,
            sections:    (member.sections || []).filter(s => ENTERPRISE_SECTIONS.includes(s)),
            ownerClaims: oc,
        };
        return next();
    } catch (err) {
        if (err?.code === "auth/user-not-found") {
            return deny(res, 403, "ENTERPRISE_OWNER_INACTIVE", "La cuenta de la empresa no está activa.");
        }
        console.error(esProduccion ? "enterpriseMiddleware member check failed 🔴" : `enterpriseMiddleware member check failed 🔴 ${err}`);
        return res.status(500).json({ message: "Error verificando el acceso" });
    }
};

// ─── Pestañas: el empleado necesita al menos una de las indicadas ─────────────
// Va DESPUÉS de enterpriseMiddleware. El dueño siempre pasa.
enterpriseMiddleware.requireSection = (...sections) => (req, res, next) => {
    const ent = req.enterprise;
    if (!ent) return res.status(401).json({ message: "Unauthorized" });
    if (ent.role === "owner") return next();
    if (sections.some(s => ent.sections.includes(s))) return next();
    return deny(res, 403, "ENTERPRISE_SECTION_DENIED", "No tenés acceso a esta sección.");
};

// ─── Solo el dueño de la cuenta ───────────────────────────────────────────────
enterpriseMiddleware.requireOwner = (req, res, next) => {
    if (req.enterprise?.role === "owner") return next();
    return deny(res, 403, "ENTERPRISE_OWNER_ONLY", "Solo el titular de la cuenta puede hacer esto.");
};

enterpriseMiddleware.invalidateOwnerCache = invalidateOwnerCache;

module.exports = enterpriseMiddleware;