// ═══════════════════════════════════════════════════════════════════════════════
//  upgradeBusinessLimit.js — actualiza el límite de vacantes de las empresas
//  que ya tienen plan, para que coincida con utils/planClaims.js
//
//  BUSINESS:   vacancyLimit 3 → el valor de planClaims (5).
//              Solo cambia el límite: el contador de vacantes ya venía bien.
//  ENTERPRISE: vacancyLimit ilimitado (null) → el valor de planClaims (15).
//              Como con plan ilimitado el sistema nunca contaba las vacantes,
//              vacanciesUsed se recalcula contando en Mongo las vacantes que la
//              empresa tiene publicadas (todos los estados: activas, pausadas y
//              cerradas, igual que cuenta Business; el cupo se libera al eliminar).
//
//  No toca el vencimiento, las compras, el nombre, el logo ni otras claims.
//  Si una empresa Enterprise ya tiene más vacantes que el límite, conserva todas
//  (no se borra ni se pausa nada) pero no puede publicar nuevas hasta bajar del
//  límite. El script la lista aparte para que le avises.
//
//  Uso (desde la carpeta del backend):
//    node scripts/upgradeBusinessLimit.js                       → simulación de los dos planes
//    node scripts/upgradeBusinessLimit.js --confirmar           → aplica los dos planes
//    node scripts/upgradeBusinessLimit.js --plan=enterprise     → solo Enterprise (simulación)
//    node scripts/upgradeBusinessLimit.js --plan=business --confirmar
//
//  Antes de correrlo, en utils/planClaims.js:
//    ENTERPRISE_VACANCY_LIMITS = { business: 5, enterprise: 15 }
//  Se puede correr más de una vez: las cuentas ya actualizadas se saltean.
// ═══════════════════════════════════════════════════════════════════════════════

require("dotenv").config();

const mongoose     = require("mongoose");
const dbConnection = require("../config/mongoose");
const auth         = require("../config/firebase");
const { Vacancy }  = require("../models/vacancyModel");
const { ENTERPRISE_VACANCY_LIMITS, MAX_CLAIMS_BYTES, claimsByteSize } = require("../utils/planClaims");

const OLD_BUSINESS_LIMIT = 3;
const LIMITS    = {
    business:   ENTERPRISE_VACANCY_LIMITS.business,
    enterprise: ENTERPRISE_VACANCY_LIMITS.enterprise,
};
const APPLY     = process.argv.includes("--confirmar");
const PLAN_ARG  = (process.argv.find(a => a.startsWith("--plan=")) || "--plan=todos").split("=")[1];
const PLANS     = PLAN_ARG === "todos" ? ["business", "enterprise"] : [PLAN_ARG];
const PAGE_SIZE = 1000;   // máximo que permite listUsers
const PAUSE_MS  = 120;    // pausa entre escrituras (cuota de Firebase)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mail parcialmente oculto: la consola o un log no guardan datos personales completos
const maskEmail = (email) => {
    if (!email || !email.includes("@")) return "(sin mail)";
    const [user, domain] = email.split("@");
    return `${user.slice(0, 2)}${"*".repeat(Math.max(1, user.length - 2))}@${domain}`;
};

// ¿Esta cuenta necesita el cambio? (se usa al listar y otra vez justo antes de escribir)
function needsUpdate(plan, claims) {
    if (claims.enterprisePlan !== plan || claims.enterpriseRole === "member") return false;
    if (plan === "business")   return claims.vacancyLimit === OLD_BUSINESS_LIMIT;
    if (plan === "enterprise") return claims.vacancyLimit === null || claims.vacancyLimit === undefined;
    return false;
}

function checkConfig() {
    const errors = [];
    if (!PLANS.every(p => p === "business" || p === "enterprise")) {
        errors.push(`--plan tiene que ser business, enterprise o todos (llegó "${PLAN_ARG}").`);
    }
    if (PLANS.includes("business") && (!Number.isInteger(LIMITS.business) || LIMITS.business <= OLD_BUSINESS_LIMIT)) {
        errors.push(`ENTERPRISE_VACANCY_LIMITS.business vale ${LIMITS.business}: tiene que ser un número mayor que ${OLD_BUSINESS_LIMIT} (ej. 5).`);
    }
    if (PLANS.includes("enterprise") && (!Number.isInteger(LIMITS.enterprise) || LIMITS.enterprise < 1)) {
        errors.push(`ENTERPRISE_VACANCY_LIMITS.enterprise vale ${LIMITS.enterprise}: tiene que ser un número (ej. 15), no null.`);
    }
    if (errors.length) {
        console.error("❌ Revisá utils/planClaims.js antes de correr el script:");
        errors.forEach(e => console.error("   - " + e));
        process.exit(1);
    }
}

async function main() {
    checkConfig();

    // Mongo solo hace falta para contar las vacantes de Enterprise
    if (PLANS.includes("enterprise")) await dbConnection();

    console.log(APPLY ? "▶ APLICANDO cambios" : "▶ SIMULACIÓN (no cambia nada). Para aplicar agregá --confirmar");
    PLANS.forEach(p => console.log(`  ${p}: límite nuevo ${LIMITS[p]}`));
    console.log("");

    const stats = {
        scanned: 0,
        business:   { found: 0, toUpdate: 0, updated: 0, alreadyOk: 0, otherLimit: 0 },
        enterprise: { found: 0, toUpdate: 0, updated: 0, alreadyOk: 0, otherLimit: 0 },
        failed: 0,
    };
    const overLimit = [];
    let pageToken;

    do {
        const page = await auth.listUsers(PAGE_SIZE, pageToken);
        pageToken = page.pageToken;

        for (const user of page.users) {
            stats.scanned++;
            const claims = user.customClaims || {};
            const plan   = claims.enterprisePlan;

            if (!PLANS.includes(plan) || claims.enterpriseRole === "member") continue;
            const s = stats[plan];
            s.found++;

            if (claims.vacancyLimit === LIMITS[plan]) { s.alreadyOk++; continue; }

            if (!needsUpdate(plan, claims)) {
                // Un límite distinto pudo haberse puesto a mano: no se pisa
                s.otherLimit++;
                console.log(`  ⚠ [${plan}] ${maskEmail(user.email)} tiene vacancyLimit=${JSON.stringify(claims.vacancyLimit)}: no se toca`);
                continue;
            }

            s.toUpdate++;

            // Enterprise: contador real desde Mongo. Business: el que ya tenía.
            const used = plan === "enterprise"
                ? await Vacancy.countDocuments({ publishedBy: user.uid })
                : (claims.vacanciesUsed ?? 0);

            const before = plan === "enterprise" ? "ilimitado" : String(OLD_BUSINESS_LIMIT);
            const over   = used > LIMITS[plan];
            console.log(`  • [${plan}] ${maskEmail(user.email)}  vence ${claims.enterprisePlanExpiry || "—"}  vacantes ${used}  límite ${before} → ${LIMITS[plan]}${over ? "  ⚠ YA SUPERA EL LÍMITE" : ""}`);
            if (over) overLimit.push({ plan, email: maskEmail(user.email), uid: user.uid, used });

            if (!APPLY) continue;

            try {
                // Se relee la cuenta justo antes de escribir: si algo cambió mientras
                // el script recorría (una compra, otro plan), no se pisa
                const fresh  = await auth.getUser(user.uid);
                const latest = fresh.customClaims || {};
                if (!needsUpdate(plan, latest)) {
                    console.log("    ↷ cambió mientras corría el script, se saltea");
                    continue;
                }

                // Se vuelve a contar justo antes de escribir (pudo publicar recién)
                const usedNow = plan === "enterprise"
                    ? await Vacancy.countDocuments({ publishedBy: user.uid })
                    : (latest.vacanciesUsed ?? 0);

                // Merge: solo cambian el límite y, en Enterprise, el contador
                const newClaims = { ...latest, vacancyLimit: LIMITS[plan], vacanciesUsed: usedNow };
                if (claimsByteSize(newClaims) > MAX_CLAIMS_BYTES) {
                    throw new Error("las claims superarían el máximo de Firebase");
                }

                await auth.setCustomUserClaims(user.uid, newClaims);
                s.updated++;
                await sleep(PAUSE_MS);
            } catch (err) {
                stats.failed++;
                console.error(`    ✗ no se pudo actualizar (uid ${user.uid}): ${err.message}`);
            }
        }
    } while (pageToken);

    console.log("\n── Resumen ─────────────────────────────────────");
    console.log(`Cuentas revisadas: ${stats.scanned}`);
    for (const plan of PLANS) {
        const s = stats[plan];
        console.log(`\n${plan.toUpperCase()} (límite ${LIMITS[plan]})`);
        console.log(`  Titulares encontrados:        ${s.found}`);
        console.log(`  Ya tenían el límite nuevo:    ${s.alreadyOk}`);
        console.log(`  Con otro límite (no tocadas): ${s.otherLimit}`);
        console.log(APPLY ? `  Actualizadas:                 ${s.updated}` : `  Se actualizarían:             ${s.toUpdate}`);
    }
    if (stats.failed) console.log(`\nFallidas: ${stats.failed}`);

    if (overLimit.length) {
        console.log("\n⚠ Empresas que ya superan el límite (conservan sus vacantes, no pueden publicar nuevas):");
        overLimit.forEach(o => console.log(`  - [${o.plan}] ${o.email}  ${o.used} vacantes  (uid ${o.uid})`));
    }

    await mongoose.disconnect().catch(() => {});
    process.exit(stats.failed ? 1 : 0);
}

main().catch(async (err) => {
    console.error("❌ Error:", err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});