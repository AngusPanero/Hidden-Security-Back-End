// ═══════════════════════════════════════════════════════════════════════════════
//  signPin.js — Clave de firma de 4 dígitos
//
//  Se usa para dos cosas:
//   - La clave del admin (hash en la variable ADMIN_SIGN_PIN_HASH) → verifyPin
//   - La clave de cada dueño de empresa (hash guardado en EnterpriseTeam)
//     → verifyPinAgainstHash
//
//  Cómo se protege la clave:
//   1. HMAC-SHA256 con un "pepper" secreto (ADMIN_SIGN_PEPPER)  → sin el pepper
//      el hash no sirve para nada, ni siquiera probando las 10.000 combinaciones.
//      Por eso, aunque alguien se lleve la base de datos, no puede sacar las
//      claves de las empresas: el pepper vive solo en las variables de Render.
//   2. scrypt con salt aleatorio (función lenta, resistente a GPU).
//   3. Comparación en tiempo constante (timingSafeEqual).
//
//  En el backend solo viven el HASH y el PEPPER, nunca la clave en texto plano.
//  Formato del hash:  scrypt:N:r:p:<saltBase64>:<hashBase64>
// ═══════════════════════════════════════════════════════════════════════════════

const crypto = require("crypto");
const { promisify } = require("util");

const scryptAsync = promisify(crypto.scrypt);

const PIN_REGEX = /^\d{4}$/;
const KEY_LEN   = 64;
const DEFAULTS  = { N: 16384, r: 8, p: 1 };

// Límites para no aceptar un hash armado a mano con parámetros que cuelguen el server
const MAX_N = 1 << 20;
const MAX_R = 32;
const MAX_P = 4;

function getPepper() {
    const pepper = process.env.ADMIN_SIGN_PEPPER;
    if (!pepper || pepper.length < 32) {
        throw new Error("ADMIN_SIGN_PEPPER no configurado o demasiado corto");
    }
    return pepper;
}

function pepperize(pin) {
    return crypto.createHmac("sha256", getPepper()).update(String(pin), "utf8").digest();
}

async function hashPin(pin) {
    if (!PIN_REGEX.test(String(pin))) throw new Error("La clave debe ser de 4 dígitos");
    const { N, r, p } = DEFAULTS;
    const salt = crypto.randomBytes(16);
    const hash = await scryptAsync(pepperize(pin), salt, KEY_LEN, { N, r, p });
    return `scrypt:${N}:${r}:${p}:${salt.toString("base64")}:${hash.toString("base64")}`;
}

// Compara una clave contra un hash guardado (de la variable de entorno o de Mongo)
async function verifyPinAgainstHash(pin, stored) {
    // Formato inválido → false sin tocar nada más
    if (typeof pin !== "string" || !PIN_REGEX.test(pin)) return false;
    if (typeof stored !== "string" || !stored) throw new Error("Hash de clave no configurado");

    const parts = stored.split(":");
    if (parts.length !== 6 || parts[0] !== "scrypt") {
        throw new Error("Hash de clave con formato inválido");
    }

    const [, N, r, p, saltB64, hashB64] = parts;
    const n = Number(N), rr = Number(r), pp = Number(p);
    if (!Number.isInteger(n) || !Number.isInteger(rr) || !Number.isInteger(pp)
        || n < 2 || n > MAX_N || rr < 1 || rr > MAX_R || pp < 1 || pp > MAX_P) {
        throw new Error("Hash de clave con parámetros inválidos");
    }

    const salt     = Buffer.from(saltB64, "base64");
    const expected = Buffer.from(hashB64, "base64");
    if (!salt.length || !expected.length) throw new Error("Hash de clave con formato inválido");

    const candidate = await scryptAsync(pepperize(pin), salt, expected.length, {
        N: n, r: rr, p: pp,
    });

    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// Clave del admin (igual que antes: hash en ADMIN_SIGN_PIN_HASH)
async function verifyPin(pin) {
    if (typeof pin !== "string" || !PIN_REGEX.test(pin)) return false;

    const stored = process.env.ADMIN_SIGN_PIN_HASH;
    if (!stored) throw new Error("ADMIN_SIGN_PIN_HASH no configurado");

    return verifyPinAgainstHash(pin, stored);
}

module.exports = { hashPin, verifyPin, verifyPinAgainstHash, PIN_REGEX };