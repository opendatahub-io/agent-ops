#!/usr/bin/env bash
# Create the Keycloak realm and client used by the agent identity guide.
#
# Creates the "openshell" realm with the openshell-cli client (public,
# browser login with S256 PKCE, Device Authorization Grant for machines
# without a browser), the openshell-user and openshell-admin realm roles,
# and the openshell-test user holding both roles.
#
# Safe to re-run: objects that already exist are skipped. Re-fetches the
# short-lived admin token if it expires mid-run.
#
# Reads RHBK_NAMESPACE (default "rhbk") to find the Keycloak instance, and
# RHBK_HOST to override the derived "rhbk-<namespace>.<apps-domain>" hostname.
#
# See guides/agent-identity-openshift.md.
set -euo pipefail

REALM=openshell
RHBK_NAMESPACE="${RHBK_NAMESPACE:-rhbk}"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
for tool in oc jq curl; do command -v "$tool" >/dev/null || fail "Missing command: $tool"; done
oc cluster-info >/dev/null 2>&1 || fail 'Not connected to an OpenShift cluster.'

DOMAIN=$(oc get ingresses.config.openshift.io cluster -o jsonpath='{.spec.domain}')
[[ -n "$DOMAIN" ]] || fail 'Cluster ingress domain is empty.'
RHBK_HOST="${RHBK_HOST:-rhbk-${RHBK_NAMESPACE}.${DOMAIN}}"
KC_URL="https://${RHBK_HOST}"

KC_PASS=$(oc get secret rhbk-initial-admin -n "$RHBK_NAMESPACE" -o jsonpath='{.data.password}' 2>/dev/null | base64 -d || true)
[[ -n "$KC_PASS" ]] || fail "No rhbk-initial-admin secret in namespace ${RHBK_NAMESPACE}; is the Keycloak instance running?"

new_token() {
    # curl's own failures (connection refused, TLS) are kept and reported:
    # -s alone would swallow the message and set -e would exit before the
    # fail below, leaving the run with no explanation at all.
    local body
    body=$(curl -sS "${KC_URL}/realms/master/protocol/openid-connect/token" \
        -d "client_id=admin-cli&grant_type=password&username=temp-admin&password=${KC_PASS}" 2>&1) \
        || fail "Could not reach ${KC_URL}: ${body}"
    KC_TOKEN=$(jq -r '.access_token // empty' <<<"$body" 2>/dev/null || true)
    [[ -n "$KC_TOKEN" ]] || fail 'Could not get an admin token from the master realm.'
}

KCODE=''
KBODY=''
kc_call() {
    # kc_call METHOD PATH [JSON] — sets KBODY to the response body and KCODE
    # to the status. Both are globals rather than stdout so that callers can
    # check the status; a $(...) capture would lose it to the subshell.
    # Retries once with a fresh admin token on 401.
    local method=$1 path=$2 data=${3:-} out attempt
    for attempt in 1 2; do
        if [[ -n "$data" ]]; then
            out=$(curl -s -X "$method" "${KC_URL}/admin${path}" \
                -H "Authorization: Bearer ${KC_TOKEN}" -H "Content-Type: application/json" \
                -d "$data" -w '\n%{http_code}')
        else
            out=$(curl -s -X "$method" "${KC_URL}/admin${path}" \
                -H "Authorization: Bearer ${KC_TOKEN}" -w '\n%{http_code}')
        fi
        KCODE=${out##*$'\n'}
        if [[ "$KCODE" != 401 ]]; then
            KBODY=${out%$'\n'*}
            return 0
        fi
        new_token
    done
    fail "Admin API answered 401 twice for ${method} ${path}."
}

create() {
    # create PATH WHAT JSON — POST JSON, tolerating 409 already-exists.
    local path=$1 what=$2 json=$3
    kc_call POST "$path" "$json"
    case "$KCODE" in 201|204|409) return 0 ;; esac
    fail "Creating ${what} failed: HTTP ${KCODE}."
}

CLI_CLIENT='{
  "clientId": "openshell-cli",
  "enabled": true,
  "publicClient": true,
  "standardFlowEnabled": true,
  "directAccessGrantsEnabled": false,
  "attributes": {"pkce.code.challenge.method": "S256", "oauth2.device.authorization.grant.enabled": "true"},
  "redirectUris": ["http://127.0.0.1:*"],
  "webOrigins": ["+"],
  "protocolMappers": [
    {
      "name": "audience-openshell-cli",
      "protocol": "openid-connect",
      "protocolMapper": "oidc-audience-mapper",
      "consentRequired": false,
      "config": {
        "included.client.audience": "openshell-cli",
        "id.token.claim": "false",
        "access.token.claim": "true"
      }
    }
  ]
}'

TEST_USER='{"username":"openshell-test","enabled":true,"credentials":[{"type":"password","value":"openshell-test","temporary":true}]}'

new_token

create /realms "the ${REALM} realm" '{"realm":"openshell","enabled":true}'
create "/realms/${REALM}/clients" 'the openshell-cli client' "$CLI_CLIENT"
create "/realms/${REALM}/roles" 'the openshell-user role' '{"name":"openshell-user"}'
create "/realms/${REALM}/roles" 'the openshell-admin role' '{"name":"openshell-admin"}'
create "/realms/${REALM}/users" 'the openshell-test user' "$TEST_USER"

# exact=true: the default username filter is a substring match, so without it
# an account like admin-openshell-test can sort first and take the admin role.
kc_call GET "/realms/${REALM}/users?username=openshell-test&exact=true"
[[ "$KCODE" == 200 ]] || fail "Looking up the openshell-test user failed: HTTP ${KCODE}."
USER_ID=$(jq -r '[.[] | select(.username == "openshell-test")] | if length == 1 then .[0].id else "" end' <<<"$KBODY")
[[ -n "$USER_ID" && "$USER_ID" != null ]] || fail 'Could not look up exactly one openshell-test user.'

# Posting an empty array succeeds without granting anything, so require both
# roles in the response before mapping them.
kc_call GET "/realms/${REALM}/roles"
[[ "$KCODE" == 200 ]] || fail "Listing the realm roles failed: HTTP ${KCODE}."
ROLES=$(jq '[.[] | select(.name == "openshell-user" or .name == "openshell-admin")]' <<<"$KBODY")
[[ "$(jq length <<<"$ROLES")" == 2 ]] \
    || fail 'Role lookup did not return both openshell-user and openshell-admin.'
create "/realms/${REALM}/users/${USER_ID}/role-mappings/realm" 'the role mappings' "$ROLES"

curl -s --fail "${KC_URL}/realms/${REALM}/.well-known/openid-configuration" >/dev/null \
    || fail "Realm discovery does not answer at ${KC_URL}/realms/${REALM}."

echo "Realm ${REALM} is ready."
echo "Test user: openshell-test / openshell-test (must be changed at first login)."
