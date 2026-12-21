// ═══════════════════════════════════════════════════════════════════════════════
//  upgradeBusinessLimit.js — sube el límite de vacantes de las empresas Business
//
//  Recorre todas las cuentas de Firebase y, en las que tienen
//  enterprisePlan: "business" y vacancyLimit igual al límite viejo (3), cambia
//  SOLO vacancyLimit al valor nuevo de utils/planClaims.js. No toca el
//  vencimiento, las compras, el cupo usado ni ninguna otra claim.
//
//  Uso (desde la carpeta del backend):
//    node scripts/upgradeBusinessLimit.js              → simulación: muestra qué cambiaría
//    node scripts/upgradeBusinessLimit.js --confirmar  → aplica los cambios
//
//  Antes de correrlo, cambiá en utils/planClaims.js:
//    ENTERPRISE_VACANCY_LIMITS.business = 5
//  Si ahí sigue el valor viejo, el script no hace nada.
//
//  Se puede correr más de una vez: las cuentas ya actualizadas se saltean.
// ═══════════════════════════════════════════════════════════════════════════════

require("dotenv").config();

const auth = require("../config/firebase");
const { ENTERPRISE_VACANCY_LIMITS, MAX_CLAIMS_BYTES, claimsByteSize } = require("../utils/planClaims");

const OLD_LIMIT = 3;                                   // límite que tenían las cuentas viejas
const NEW_LIMIT = ENTERPRISE_VACANCY_LIMITS.business;  // límite nuevo (sale de planClaims.js)
const APPLY     = process.argv.includes("--confirmar");
const PAGE_SIZE = 1000;                                // máximo que permite listUsers
const PAUSE_MS  = 120;                                 // pausa entre escrituras (cuota de Firebase)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mail parcialmente oculto: la consola o un log no guardan datos personales completos
const maskEmail = (email) => {
    if (!email || !email.includes("@")) return "(sin mail)";
    const [user, domain] = email.split("@");
    return `${user.slice(0, 2)}${"*".repeat(Math.max(1, user.length - 2))}@${domain}`;
};

async function main() {
    if (!Number.isInteger(NEW_LIMIT) || NEW_LIMIT <= OLD_LIMIT) {
        console.error(`❌ En utils/planClaims.js, ENTERPRISE_VACANCY_LIMITS.business vale ${NEW_LIMIT}.`);
        console.error(`   Cambialo a 5 (tiene que ser un número mayor que ${OLD_LIMIT}) y volvé a correr el script.`);
        process.exit(1);
    }

    console.log(APPLY
        ? `▶ Aplicando: vacancyLimit ${OLD_LIMIT} → ${NEW_LIMIT} en las cuentas Business`
        : `▶ SIMULACIÓN (no cambia nada). Para aplicar: node scripts/upgradeBusinessLimit.js --confirmar`);

    const stats = { scanned: 0, business: 0, toUpdate: 0, updated: 0, alreadyOk: 0, otherLimit: 0, failed: 0 };
    let pageToken;

    do {
        const page = await auth.listUsers(PAGE_SIZE, pageToken);
        pageToken = page.pageToken;

        for (const user of page.users) {
            stats.scanned++;
            const claims = user.customClaims || {};

            // Solo titulares Business (las cuentas asignadas no tienen plan propio)
            if (claims.enterprisePlan !== "business" || claims.enterpriseRole === "member") continue;
            stats.business++;

            if (claims.vacancyLimit === NEW_LIMIT) { stats.alreadyOk++; continue; }

            // Un límite distinto de 3 pudo haberse puesto a mano: no se pisa
            if (claims.vacancyLimit !== OLD_LIMIT) {
                stats.otherLimit++;
                console.log(`  ⚠ ${maskEmail(user.email)} tiene vacancyLimit=${JSON.stringify(claims.vacancyLimit)}: no se toca`);
                continue;
            }

            stats.toUpdate++;
            const used = claims.vacanciesUsed ?? 0;
            console.log(`  • ${maskEmail(user.email)}  vence ${claims.enterprisePlanExpiry || "—"}  usadas ${used}  ${OLD_LIMIT} → ${NEW_LIMIT}`);

            if (!APPLY) continue;

            try {
                // Se relee la cuenta justo antes de escribir: si algo cambió mientras
                // el script recorría (una compra, una vacante nueva), no se pisa
                const fresh  = await auth.getUser(user.uid);
                const latest = fresh.customClaims || {};
                if (latest.enterprisePlan !== "business" || latest.vacancyLimit !== OLD_LIMIT) {
                    console.log(`    ↷ cambió mientras corría el script, se saltea`);
                    continue;
                }

                const newClaims = { ...latest, vacancyLimit: NEW_LIMIT }; // merge: solo cambia el límite
                if (claimsByteSize(newClaims) > MAX_CLAIMS_BYTES) {
                    throw new Error("las claims superarían el máximo de Firebase");
                }

                await auth.setCustomUserClaims(user.uid, newClaims);
                stats.updated++;
                await sleep(PAUSE_MS);
            } catch (err) {
                stats.failed++;
                console.error(`    ✗ no se pudo actualizar (uid ${user.uid}): ${err.message}`);
            }
        }
    } while (pageToken);

    console.log("\n── Resumen ─────────────────────────────");
    console.log(`Cuentas revisadas:            ${stats.scanned}`);
    console.log(`Titulares Business:           ${stats.business}`);
    console.log(`Ya tenían ${NEW_LIMIT}:                 ${stats.alreadyOk}`);
    console.log(`Con otro límite (no tocadas): ${stats.otherLimit}`);
    console.log(APPLY
        ? `Actualizadas:                 ${stats.updated}  ·  Fallidas: ${stats.failed}`
        : `Se actualizarían:             ${stats.toUpdate}`);

    process.exit(stats.failed ? 1 : 0);
}

main().catch((err) => {
    console.error("❌ Error:", err.message);
    process.exit(1);
});