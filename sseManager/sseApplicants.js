// Mapa uid (empresa) → Set de res
// Igual que sseUserNotifications — cada empresa solo recibe sus propias postulaciones.
// La clave es el uid de la EMPRESA (el del dueño): así el dueño y sus empleados
// con la pestaña "Postulados" reciben los mismos avisos.
const applicantSseClients = new Map();

// ─── Notificar nueva postulación a la empresa dueña de la vacante ─────────────
const notifyNewApplicant = (vacancyId, vacancyTitle, userId, applicantName = "", companyUid) => {
    if (!companyUid) return;

    const clients = applicantSseClients.get(companyUid);
    if (!clients || clients.size === 0) return;

    const data = JSON.stringify({
        vacancyId,
        vacancyTitle,
        userId,
        applicantName,
        createdAt: new Date().toISOString(),
    });

    clients.forEach((client) => {
        try { client.write(`data: ${data}\n\n`); }
        catch (_) { clients.delete(client); }
    });

    if (clients.size === 0) applicantSseClients.delete(companyUid);
};

// ─── Handler SSE para empresas autenticadas ───────────────────────────────────
// Va después de enterpriseMiddleware y requireSection("postulados")
const applicantSseHandler = (req, res) => {
    const companyUid = req.enterprise?.uid;
    const viewerUid  = req.user?.uid;
    if (!companyUid || !viewerUid) return res.status(401).end();

    res.setHeader("Content-Type",      "text/event-stream");
    res.setHeader("Cache-Control",     "no-cache");
    res.setHeader("Connection",        "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    // Quién está mirando este stream: para poder cortárselo si lo banean o lo eliminan
    res.locals.viewerUid = viewerUid;

    if (!applicantSseClients.has(companyUid)) applicantSseClients.set(companyUid, new Set());
    applicantSseClients.get(companyUid).add(res);

    const ping = setInterval(() => {
        try { res.write(": ping\n\n"); }
        catch (_) { clearInterval(ping); applicantSseClients.get(companyUid)?.delete(res); }
    }, 25_000);

    req.on("close", () => {
        clearInterval(ping);
        applicantSseClients.get(companyUid)?.delete(res);
        if (applicantSseClients.get(companyUid)?.size === 0) applicantSseClients.delete(companyUid);
    });
};

// ─── Corta los streams abiertos de un usuario ─────────────────────────────────
// Un stream abierto no vuelve a pasar por el middleware: sin esto, un empleado
// baneado o eliminado seguiría recibiendo postulaciones en vivo.
const disconnectApplicantViewer = (viewerUid) => {
    if (!viewerUid) return;
    for (const [companyUid, clients] of applicantSseClients) {
        for (const client of clients) {
            if (client.locals?.viewerUid === viewerUid) {
                try { client.end(); } catch (_) { /* ya cerrado */ }
                clients.delete(client);
            }
        }
        if (clients.size === 0) applicantSseClients.delete(companyUid);
    }
};

module.exports = { notifyNewApplicant, applicantSseHandler, disconnectApplicantViewer };