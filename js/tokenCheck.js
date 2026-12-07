import {ZermeloError} from "./zermelo/utils/errors.js";
import diagnostics from "./diagnostics.js";

export const WARN_DAYS = 30

/**
 * Zelfcontrole van het token (plan stap R.12): wie is het en wanneer verloopt het.
 * Vraagt alleen gebruiker en vervaldatum op, nooit het token zelf.
 *
 * @param session Session
 * @param now epoch ms
 * @return {Promise<null|{user: string, expires: number|null, daysLeft: number|null, expiresSoon: boolean}>}
 *         null als het token geen recht heeft om zichzelf te bekijken
 */
export async function checkToken(session, now = Date.now()) {
    let rows
    try {
        rows = await session.request("tokens/~current", {fields: ["user", "expires"]})
    } catch (e) {
        if (e instanceof ZermeloError && e.kind === "permission") {
            // geen recht: overslaan zonder melding
            return null
        }
        throw e
    }
    let row = rows && rows[0]
    if (!row) {
        return null
    }
    // expires is een epoch in seconden; 0 of leeg betekent: verloopt niet
    let expires = row.expires ? row.expires*1000 : null
    let daysLeft = expires ? Math.floor((expires - now) / (24*60*60*1000)) : null
    let result = {user: row.user, expires, daysLeft, expiresSoon: daysLeft !== null && daysLeft <= WARN_DAYS}
    diagnostics.token = result
    if (result.expiresSoon) {
        console.warn("Zermelo token expires in " + daysLeft + " day(s), on " + new Date(expires).toLocaleDateString("nl-NL"))
    }
    return result
}

/** Korte code voor rechtsonder, bv. "token 13-9-2030", of null. */
export function tokenNote(result) {
    if (!result || !result.expiresSoon) {
        return null
    }
    return "token " + shortDate(result.expires)
}

const EXPIRY_KEY = "rowizerTokenExpiry"

/**
 * Korte vingerafdruk van het token (FNV-1a, 32 bit), zodat een bewaarde vervaldatum alleen geldt
 * voor het token waar hij bij hoort. Het token zelf komt niet in de opslag.
 */
export function tokenFingerprint(token) {
    let h = 0x811c9dc5
    for (let i = 0; i < String(token).length; i++) {
        h ^= String(token).charCodeAt(i)
        h = Math.imul(h, 0x01000193) >>> 0
    }
    return h.toString(16)
}

/**
 * Vervaldatum bewaren, zodat het bord die nog weet als het token verlopen is: dan geeft
 * tokens/~current zelf ook 401 en is de datum niet meer op te vragen.
 */
export function saveTokenExpiry(storage, token, result) {
    if (!storage || !result) {
        return
    }
    try {
        storage.setItem(EXPIRY_KEY, JSON.stringify({fp: tokenFingerprint(token), expires: result.expires}))
    } catch (e) {
        // geen opslag: dan alleen geen datum bij een 401
    }
}

/** De bewaarde vervaldatum van dit token (epoch ms), of null. */
export function loadTokenExpiry(storage, token) {
    if (!storage) {
        return null
    }
    try {
        let saved = JSON.parse(storage.getItem(EXPIRY_KEY))
        if (saved && saved.fp === tokenFingerprint(token) && Number.isFinite(saved.expires)) {
            return saved.expires
        }
    } catch (e) {
        // kapotte of geen opslag
    }
    return null
}

/**
 * Is het token verlopen? Alleen zeker bij een 401 én een bewaarde vervaldatum die voorbij is.
 * @return epoch ms van de vervaldatum, of null
 */
export function expiredAt(error, expires, now = Date.now()) {
    if (!error || typeof error !== "object" || error.kind !== "auth" || !expires || expires > now) {
        return null
    }
    return expires
}

/** "13-9-2030" */
export function shortDate(ms) {
    let d = new Date(ms)
    return d.getDate() + "-" + (d.getMonth() + 1) + "-" + d.getFullYear()
}
