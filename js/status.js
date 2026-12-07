/**
 * Wat het scherm zegt over de actualiteit van de gegevens (plan stap R.10, besluit 9).
 * Pure functie: alle invoer komt mee, zodat dit zonder browser te testen is.
 *
 * Op het scherm alleen neutrale tekst; de oorzaak staat als korte code rechtsonder. Uitzondering:
 * een token waarvan zeker is dat het verlopen is, want dat lost alleen een mens op.
 */

import {expiredAt, shortDate} from "./tokenCheck.js"

const MINUTE = 60*1000
export const STALE_WARN = 15*MINUTE
export const STALE_ERROR = 60*MINUTE
export const ABSENCES_STALE = 30*MINUTE
export const ABSENCES_HIDE = 2*60*MINUTE

export const NEUTRAL_TEXT = "Roosterwijzigingen tijdelijk niet beschikbaar"
export const NO_LESSONS_TEXT = "Vandaag geen lessen"
const CONNECTION_KINDS = ["network", "server", "rate", "data"]

// Tijden op het scherm volgen de gecorrigeerde klok (plan stap R.6); zie computeStatus.
let displayOffset = 0

function time(ms) {
    return new Date(ms + displayOffset).toLocaleTimeString("nl-NL", {hour: "2-digit", minute: "2-digit"})
}

/** Bewaarde stand op het bord (plan stap R.16), nog niet ververst en (nog) zonder fout. */
function restoredNote(restoredAt) {
    return {level: "info", text: "Bewaarde stand van " + time(restoredAt) + " – wordt bijgewerkt"}
}

/**
 * Tekst bij een fout. Neutraal, behalve bij een echte verbindingsfout en bij een token waarvan
 * zeker is dat het verlopen is (401 en de bewaarde vervaldatum is voorbij): dan weet de kijker
 * wat er moet gebeuren.
 */
function errorText(error, input, {nameConnection = true} = {}) {
    let expired = expiredAt(error, input.tokenExpires, input.now)
    if (expired) {
        return "Token verlopen op " + shortDate(expired) + " – vraag een nieuw token aan"
    }
    let connection = nameConnection && typeof error === "object" && CONNECTION_KINDS.includes(error.kind)
    return connection ? "Geen verbinding met Zermelo" : NEUTRAL_TEXT
}

/** Korte code van een fout, bv. "auth 401", "network", "render". */
export function errorCode(error) {
    if (!error) {
        return null
    }
    if (typeof error === "string") {
        return error
    }
    if (error.code) {
        return error.code
    }
    return error.kind || "error"
}

/**
 * @param input.now
 * @param input.isReady zijn er basisgegevens?
 * @param input.loadError laatste fout bij het laden van de basisgegevens
 * @param input.health storingstoestand van de sessie ({state, lastError})
 * @param input.changes taak uit de planner ({addedAt, lastSuccess, lastError}) of undefined
 * @param input.changesFailure "load" | "render" | null (ChangesUiManager.lastFailure)
 * @param input.absences taak uit de planner, of undefined als afwezigen uit staan
 * @param input.clockOffset afwijking van de klok van dit scherm, voor het tonen van tijden
 * @param input.restoredAt tijdstip van de bewaarde stand op het bord (plan stap R.16), of null
 * @param input.resting rusttijd (plan stap 3.2): er wordt bewust niet ververst
 * @param input.tokenExpires bewaarde vervaldatum van het token (epoch ms), of null
 * @return {{bar: null|{level: string, text: string}, boardMessage: string|null, code: string|null,
 *           updated: string|null, absences: "fresh"|"stale"|"hidden", absencesNote: string|null}}
 */
export function computeStatus(input) {
    let {now, isReady, loadError, health, changes, changesFailure, absences} = input
    displayOffset = input.clockOffset || 0
    let result = {bar: null, boardMessage: null, code: null, updated: null, absences: "fresh", absencesNote: null}

    let healthError = health && health.state === "down" ? health.lastError : null
    // changesFailure is "render" of de fout bij het laden
    let changesError = changesFailure && typeof changesFailure === "object" ? changesFailure : null

    if (!isReady) {
        let noSchoolYear = loadError && loadError.kind === "config" && loadError.reason === "school-year-unknown"
        // Bewaarde stand van vandaag op het bord (plan stap R.16): die laten staan, met de rode balk.
        if (loadError && input.restoredAt && !noSchoolYear) {
            result.code = errorCode(loadError)
            result.bar = {level: "error", text: errorText(loadError, input) + " – stand van " + time(input.restoredAt)}
            return result
        }
        if (loadError) {
            result.code = errorCode(loadError)
            result.boardMessage = noSchoolYear ? NO_LESSONS_TEXT : errorText(loadError, input, {nameConnection: false})
        } else if (input.restoredAt) {
            result.bar = restoredNote(input.restoredAt)
        }
        return result
    }

    let lastSuccess = changes && changes.lastSuccess
    if (lastSuccess) {
        result.updated = "bijgewerkt " + time(lastSuccess)
    }
    // Zonder geslaagde ronde telt de tijd vanaf het begin van de taak. Staat er een bewaarde stand
    // (plan stap R.16), dan is dat de stand die het scherm toont.
    let restored = !lastSuccess && input.restoredAt
    let age = now - (lastSuccess || (changes && changes.addedAt) || now)
    let cause = healthError || changesError || (changes && changes.lastError) || (changesFailure === "render" ? "render" : null)
    if (cause) {
        result.code = errorCode(cause)
    }

    // In rusttijd (plan stap 3.2) staat het bord bewust stil: geen waarschuwing, de afwezigen blijven.
    if (input.resting) {
        result.code = "rust"
        return result
    }

    if (cause && (age > STALE_WARN || restored)) {
        let shownFrom = lastSuccess || input.restoredAt
        let text = errorText(cause, input) + (shownFrom ? " – stand van " + time(shownFrom) : "")
        result.bar = {level: age > STALE_ERROR || restored ? "error" : "warn", text}
    } else if (restored) {
        // nog geen eigen ronde, maar ook geen fout: zeggen dat dit een bewaarde stand is
        result.bar = restoredNote(input.restoredAt)
    }

    if (absences && absences.lastSuccess) {
        let absencesAge = now - absences.lastSuccess
        if (absencesAge > ABSENCES_HIDE) {
            result.absences = "hidden"
        } else if (absencesAge > ABSENCES_STALE) {
            result.absences = "stale"
            result.absencesNote = "(stand van " + time(absences.lastSuccess) + ")"
        }
    }
    return result
}
