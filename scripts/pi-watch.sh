#!/bin/sh
# Wachter voor het bord op een Raspberry Pi: stuurt een pushmelding via ntfy bij problemen.
#
#  - het token verloopt binnen 30, 7 of 1 dag(en), of is verlopen/ongeldig (401)
#  - Zermelo is een paar rondes achter elkaar niet bereikbaar (en weer wel)
#  - de browser met het bord draait niet (en weer wel)
#
# Elke melding gaat één keer; het script onthoudt wat het al gemeld heeft. Een melding die niet
# verstuurd kon worden, probeert de volgende ronde opnieuw. Het token gaat nooit naar ntfy.
#
# Instellingen in ~/.config/rowizer/watch.env (of het pad in ROWIZER_WATCH_ENV), zie README.
#   PORTAL       portalnaam (het deel voor .zportal.nl)              verplicht
#   TOKEN        hetzelfde API-token als in de kiosk-URL               verplicht
#   NTFY_TOPIC   onraadbare onderwerpnaam, behandel als wachtwoord     verplicht
#   NTFY_SERVER  standaard https://ntfy.sh
#   NTFY_TOKEN   toegangstoken voor een afgeschermd onderwerp (optioneel)
#   BOARD_NAME   naam van dit bord in de meldingen, standaard de hostnaam
#   FAIL_LIMIT   aantal mislukte rondes voor een melding, standaard 2
#   BROWSER_PATTERN  hoe de browser te herkennen (pgrep -f), standaard 'chrom(e|ium).*--kiosk'
#
# Gebruik: pi-watch.sh           één ronde (voor de systemd-timer)
#          pi-watch.sh --test    stuur een testmelding
#          DRY_RUN=1 pi-watch.sh toon de meldingen in plaats van ze te versturen

set -u

ENV_FILE=${ROWIZER_WATCH_ENV:-"$HOME/.config/rowizer/watch.env"}
if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    . "$ENV_FILE"
fi

: "${PORTAL:?PORTAL ontbreekt in $ENV_FILE}"
: "${TOKEN:?TOKEN ontbreekt in $ENV_FILE}"
: "${NTFY_TOPIC:?NTFY_TOPIC ontbreekt in $ENV_FILE}"
NTFY_SERVER=${NTFY_SERVER:-https://ntfy.sh}
NTFY_TOKEN=${NTFY_TOKEN:-}
BOARD_NAME=${BOARD_NAME:-$(hostname)}
FAIL_LIMIT=${FAIL_LIMIT:-2}
BROWSER_PATTERN=${BROWSER_PATTERN:-'chrom(e|ium).*--kiosk'}
DRY_RUN=${DRY_RUN:-0}
STATE_DIR=${STATE_DIR:-"${XDG_STATE_HOME:-$HOME/.local/state}/rowizer-watch"}
DAY=86400

mkdir -p "$STATE_DIR" || exit 1

get() { cat "$STATE_DIR/$1" 2>/dev/null || printf '%s' "${2:-}"; }
put() { printf '%s' "$2" > "$STATE_DIR/$1"; }

# Ander token in watch.env: wat over het vorige token bewaard is, geldt niet meer.
# Alleen een controlegetal van het token gaat in de opslag, niet het token zelf.
fingerprint=$(printf '%s' "$TOKEN" | cksum | cut -d ' ' -f 1)
if [ "$fingerprint" != "$(get fingerprint)" ]; then
    put fingerprint "$fingerprint"
    put expires 0
    put token_warned ""
fi

# notify <prioriteit 1-5> <tags> <titel> <tekst>; geeft 1 als versturen mislukt
notify() {
    if [ "$DRY_RUN" = 1 ]; then
        printf '[ntfy p%s %s] %s: %s\n' "$1" "$2" "$3" "$4"
        return 0
    fi
    if [ -n "$NTFY_TOKEN" ]; then
        curl -fsS --max-time 20 -o /dev/null -H "Authorization: Bearer $NTFY_TOKEN" \
            -H "Priority: $1" -H "Tags: $2" -H "Title: $3" -d "$4" "$NTFY_SERVER/$NTFY_TOPIC"
    else
        curl -fsS --max-time 20 -o /dev/null \
            -H "Priority: $1" -H "Tags: $2" -H "Title: $3" -d "$4" "$NTFY_SERVER/$NTFY_TOPIC"
    fi
}

day_of() { date -d "@$1" +%-d-%-m-%Y; }

if [ "${1:-}" = "--test" ]; then
    notify 3 white_check_mark "Rowizer $BOARD_NAME" "Testmelding: de wachter werkt." && echo "Testmelding verstuurd"
    exit $?
fi

# --- Zermelo en het token -------------------------------------------------------------------

body=$(mktemp) || exit 1
trap 'rm -f "$body"' EXIT
code=$(curl -s --max-time 30 -o "$body" -w '%{http_code}' \
    -H "Authorization: Bearer $TOKEN" \
    "https://$PORTAL.zportal.nl/api/v3/tokens/~current?fields=user,expires")

now=$(date +%s)
token_level=""     # ok | 30 | 7 | 1 | expired | invalid
case "$code" in
    200)
        expires=$(grep -o '"expires" *: *[0-9]*' "$body" | grep -o '[0-9]*$' | head -n 1)
        expires=${expires:-0}
        # nieuw token (andere vervaldatum): opnieuw beginnen met waarschuwen
        if [ "$expires" != "$(get expires)" ]; then
            put expires "$expires"
            put token_warned ""
        fi
        if [ "$expires" -eq 0 ]; then
            token_level=ok
        else
            left=$(( (expires - now) / DAY ))
            if [ "$expires" -le "$now" ]; then token_level=expired
            elif [ "$left" -lt 1 ]; then token_level=1
            elif [ "$left" -lt 7 ]; then token_level=7
            elif [ "$left" -lt 30 ]; then token_level=30
            else token_level=ok
            fi
        fi
        zermelo_ok=1
        ;;
    401)
        expires=$(get expires 0)
        if [ "$expires" -gt 0 ] && [ "$expires" -le "$now" ]; then token_level=expired; else token_level=invalid; fi
        zermelo_ok=1
        ;;
    403)
        # het token mag zichzelf niet bekijken: Zermelo is wel bereikbaar, token niet te controleren
        zermelo_ok=1
        ;;
    *)
        zermelo_ok=0
        ;;
esac

# Token: alleen melden als het erger wordt dan wat al gemeld is.
rank() { case "$1" in 30) echo 1;; 7) echo 2;; 1) echo 3;; expired|invalid) echo 4;; *) echo 0;; esac; }
if [ -n "$token_level" ]; then
    warned=$(get token_warned)
    if [ "$token_level" = ok ]; then
        put token_warned ""
    elif [ "$(rank "$token_level")" -gt "$(rank "$warned")" ]; then
        case "$token_level" in
            expired) msg="Het token is verlopen op $(day_of "$(get expires)"). Maak een nieuw token aan in Zermelo en zet het in de kiosk-URL en in watch.env."; prio=5; tags=rotating_light ;;
            invalid) msg="Zermelo weigert het token (401): ingetrokken of ongeldig. Maak een nieuw token aan in Zermelo."; prio=5; tags=rotating_light ;;
            *)       when=$([ "$left" -lt 1 ] && echo "binnen 24 uur" || echo "over $left dag(en)")
                     msg="Het token verloopt op $(day_of "$expires") ($when). Maak op tijd een nieuw token aan in Zermelo."; prio=$([ "$token_level" = 30 ] && echo 3 || echo 4); tags=warning ;;
        esac
        notify "$prio" "$tags" "Rowizer $BOARD_NAME: token" "$msg" && put token_warned "$token_level"
    fi
fi

# watch <naam> <ok 0/1> <titel> <tekst bij storing> <tekst bij herstel>
watch() {
    fails=$(get "$1_fails" 0)
    down=$(get "$1_down" 0)
    if [ "$2" = 1 ]; then
        put "$1_fails" 0
        if [ "$down" = 1 ]; then
            notify 3 white_check_mark "Rowizer $BOARD_NAME: $3" "$5" && put "$1_down" 0
        fi
    else
        fails=$((fails + 1))
        put "$1_fails" "$fails"
        if [ "$down" = 0 ] && [ "$fails" -ge "$FAIL_LIMIT" ]; then
            notify 4 warning "Rowizer $BOARD_NAME: $3" "$4" && put "$1_down" 1
        fi
    fi
}

watch zermelo "$zermelo_ok" "Zermelo" \
    "Zermelo is niet bereikbaar (laatste antwoord: ${code:-geen}), $FAIL_LIMIT rondes achter elkaar. Het bord toont de laatste stand." \
    "Zermelo is weer bereikbaar."

# --- De browser ---------------------------------------------------------------------------

if pgrep -f -- "$BROWSER_PATTERN" >/dev/null 2>&1; then browser_ok=1; else browser_ok=0; fi
watch browser "$browser_ok" "browser" \
    "De browser met het bord draait niet. Kijk of het scherm aan staat, of herstart de Pi." \
    "De browser draait weer."

exit 0
