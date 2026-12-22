const express = require("express");
const firebaseRouter = express.Router();
const auth = require("../config/firebase"); 
const adminMiddleware = require("../middleware/adminMiddleware");
// Firma de admin: la misma checkSignPin que usan los cupones y el panel financiero
const { checkSignPin } = require("./cartRouter");
// Auditoría de acciones admin: la misma que usa el gestor de claims
const AdminClaimsAudit = require("../models/AdminClaimsAudit");
// Corta los avisos de postulaciones en vivo de un usuario
const { disconnectApplicantViewer } = require("../sseManager/sseApplicants");

const esProduccion = (process.env.NODE_ENV === 'production');

const UID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

firebaseRouter.get("/admin/users", adminMiddleware, async (req, res) => {
    try {
        // Firebase devuelve de a 1000 como máximo: se recorren todas las páginas.
        // Si no, los usuarios que pasan de 1000 no aparecen y no se pueden gestionar.
        const records = [];
        let pageToken;
        do {
            const result = await auth.listUsers(1000, pageToken);
            records.push(...result.users);
            pageToken = result.pageToken;
        } while (pageToken);
        
        const users = records.map(userRecord => ({
            uid: userRecord.uid,
            email: userRecord.email,
            displayName: userRecord.displayName || "ANONYMOUS_USER",
            photoURL: userRecord.photoURL,
            metadata: {
                creationTime: userRecord.metadata.creationTime,
                lastSignInTime: userRecord.metadata.lastSignInTime,
                // UserList lo usa para "Última conexión"
                lastRefreshTime: userRecord.metadata.lastRefreshTime || null,
            },
            // Verificamos si tiene el claim de banned
            isBanned: userRecord.customClaims?.banned || false,
            isAdmin: userRecord.customClaims?.admin || false,
            isEnterprise: userRecord.customClaims?.isEnterprise || false,
            isPartner:    userRecord.customClaims?.partner      || false,
        }));

        // Son datos personales: que no queden en la caché del navegador ni de un proxy
        res.set("Cache-Control", "no-store");
        res.status(200).json(users);
    } catch (error) {
        console.error(esProduccion ? "Error listing users! 🔴" : "Error listing users: 🔴", error);
        res.status(500).json({ message: "INTERNAL_SERVER_ERROR_FETCHING_USERS 🔴" });
    }
});

// ─── POST /admin/users/:uid/delete ────────────────────────────────────────────
// Elimina la cuenta de Firebase Auth. Es IRREVERSIBLE.
// cookie de admin → clave de firma (checkSignPin) → admin vigente → objetivo no admin.
// body: { pin }
firebaseRouter.post("/admin/users/:uid/delete", adminMiddleware, async (req, res) => {
    try {
        const { uid } = req.params;
        if (!UID_REGEX.test(uid)) {
            return res.status(400).json({ message: "UID inválido 🔴", code: "UID_INVALIDO" });
        }
        // Un formulario de otro sitio no puede mandar JSON sin pasar por CORS
        if (!req.is("application/json")) {
            return res.status(415).json({ message: "Formato no soportado 🔴", code: "FORMATO_INVALIDO" });
        }

        // Si la clave está mal o bloqueada, checkSignPin ya respondió
        if (!(await checkSignPin(req, res))) return;

        // El rol del token puede tener hasta 1 hora: se confirma contra Firebase
        const admin = await auth.getUser(req.user.uid);
        if (admin.disabled || admin.customClaims?.admin !== true || admin.customClaims?.banned) {
            return res.status(403).json({ message: "ACCESS_DENIED: ADMIN_ONLY_ZONE 🔴", code: "NO_ADMIN" });
        }

        const target = await auth.getUser(uid);

        const auditBase = {
            adminUid:    admin.uid,
            adminEmail:  admin.email || null,
            targetUid:   target.uid,
            targetEmail: target.email || null,
            action:      "delete_user",
            ip:          req.headers["cf-connecting-ip"] || req.ip || null,
            userAgent:   String(req.headers["user-agent"] || "").slice(0, 300) || null,
        };

        // Ni otro admin ni la propia cuenta
        if (target.uid === admin.uid || target.customClaims?.admin) {
            await AdminClaimsAudit.create({ ...auditBase, result: "rejected", detail: "TARGET_IS_ADMIN" })
                .catch(err => console.error("Error guardando auditoría de delete_user:", err));
            return res.status(403).json({ message: "Las cuentas admin no se pueden eliminar desde el panel 🔴", code: "ES_ADMIN" });
        }

        // El registro se guarda ANTES de borrar: si la auditoría falla, no se borra nada.
        // Las claims (plan, compras, rol) solo viven en Firebase, por eso se guarda una copia.
        const audit = await AdminClaimsAudit.create({
            ...auditBase,
            payload: {
                claims:       target.customClaims || {},
                creationTime: target.metadata?.creationTime || null,
            },
            result: "error",
            detail: "DELETE_NOT_CONFIRMED",
        });

        await auth.deleteUser(target.uid);

        // Un stream abierto no vuelve a pasar por el middleware: se corta a mano.
        // La cuenta ya se borró, así que un fallo acá no puede responder error.
        try { disconnectApplicantViewer(target.uid); }
        catch (err) { console.error("Usuario eliminado, pero no se pudo cortar su stream:", err); }

        // La cuenta ya no existe: si esto falla se loguea, pero no se responde error
        await AdminClaimsAudit.updateOne({ _id: audit._id }, { $set: { result: "success", detail: null } })
            .catch(err => console.error("Usuario eliminado, pero no se pudo cerrar la auditoría:", err));

        return res.status(200).json({ ok: true, message: "Cuenta eliminada 🟢" });
    } catch (error) {
        if (error?.code === "auth/user-not-found") {
            return res.status(404).json({ message: "La cuenta ya no existe 🔴", code: "NO_EXISTE" });
        }
        console.error("Error deleting user! 🔴", error);
        if (res.headersSent) return;
        return res.status(500).json({ message: "No se pudo eliminar la cuenta 🔴", code: "ERROR_INTERNO" });
    }
});

module.exports = firebaseRouter;