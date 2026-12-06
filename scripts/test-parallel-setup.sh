#!/usr/bin/env bash
# scripts/test-parallel-setup.sh
# Creates one PostgreSQL database per test file for parallel test isolation.
# Reads the base DATABASE_URL from the environment (or .env) and creates
# suffixed databases: citizenos_test_auth, citizenos_test_topic, etc.
#
# Usage: bash scripts/test-parallel-setup.sh [--drop]
#   --drop  Drops and recreates each database (full reset)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"

# Load DATABASE_URL from .env if not already set in the environment
if [ -z "${DATABASE_URL:-}" ] && [ -f "$REPO_ROOT/.env" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    key="${line%%=*}"
    val="${line#*=}"
    key="${key#"${key%%[![:space:]]*}"}"
    key="${key%"${key##*[![:space:]]}"}"
    if [ "$key" != "DATABASE_URL" ]; then
      continue
    fi
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ "$val" =~ ^\".*\"$ ]] || [[ "$val" =~ ^\'.*\'$ ]]; then
      val="${val:1:${#val}-2}"
    else
      val="${val%%[[:space:]]#*}"
      val="${val%"${val##*[![:space:]]}"}"
    fi
    export DATABASE_URL="$val"
    break
  done < "$REPO_ROOT/.env"
fi

# Base DB URL must be set
BASE_URL="${DATABASE_URL:?DATABASE_URL must be set}"

# Strip the database name from the URL while preserving optional query params
# e.g. postgres://user:pass@host:5432/citizenos?sslmode=disable -> postgres://user:pass@host:5432
BASE_QUERY=""
if [[ "$BASE_URL" == *"?"* ]]; then
  BASE_QUERY="?${BASE_URL#*\?}"
fi
BASE_NO_QUERY="${BASE_URL%%\?*}"
BASE_CONN="${BASE_NO_QUERY%/*}"

# Worker definitions: name -> test file(s)
declare -A WORKERS=(
  [auth]="test/api/auth.js"
  [topic_attachments_reports]="test/api/topic-attachments-reports.js"
  [topic_crud]="test/api/topic-crud.js"
  [topic_invites]="test/api/topic-invites.js"
  [topic_join]="test/api/topic-join.js"
  [topic_list]="test/api/topic-list.js"
  [topic_members]="test/api/topic-members.js"
  [topic_public]="test/api/topic-public.js"
  [topic_votes]="test/api/topic-votes.js"
  [group]="test/api/group.js"
  [discussion]="test/api/discussion.js"
  [ideation]="test/api/ideation.js"
  [user]="test/api/user.js"
  [search]="test/api/search.js"
  [activity]="test/api/activity.js"
  [partner]="test/api/partner.js"
  [invite]="test/api/invite.js"
  [upload]="test/api/upload.js"
  [security_audit]="test/api/security-audit.js"
  [stability_regression]="test/api/stability-regression.js"
  [internal_notification]="test/api/internal/notification.js"
  [internal_report]="test/api/internal/report.js"
  [libs]="test/libs/"
)

DROP=false
if [[ "${1:-}" == "--drop" ]]; then
  DROP=true
fi

echo "==> Setting up parallel test databases..."

ADMIN_DB_URL="${BASE_CONN}/postgres${BASE_QUERY}"
ROLE_INFO="$(psql "$ADMIN_DB_URL" -tAc "SELECT current_user, (rolcreatedb OR rolsuper) FROM pg_roles WHERE rolname = current_user;")"
DB_USER="${ROLE_INFO%%|*}"
CAN_CREATEDB="${ROLE_INFO##*|}"

require_createdb() {
  if [ "$CAN_CREATEDB" != "t" ]; then
    echo "ERROR: PostgreSQL user '$DB_USER' does not have CREATEDB privilege." >&2
    echo "Grant it once as postgres superuser, then re-run 'npm run test:setup':" >&2
    echo "  sudo -u postgres psql -c \"ALTER USER ${DB_USER} CREATEDB;\"" >&2
    exit 1
  fi
}

for name in "${!WORKERS[@]}"; do
  DB_NAME="citizenos_test_${name}"
  DB_URL="${BASE_CONN}/${DB_NAME}${BASE_QUERY}"

  if $DROP; then
    require_createdb
    echo "    Dropping $DB_NAME..."
    psql "$ADMIN_DB_URL" -c "DROP DATABASE IF EXISTS \"$DB_NAME\";" > /dev/null 2>&1 || true
  fi

  # Create if it doesn't exist
  if ! psql "$ADMIN_DB_URL" -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1; then
    require_createdb
    echo "    Creating $DB_NAME..."
    psql "$ADMIN_DB_URL" -c "CREATE DATABASE \"$DB_NAME\" ENCODING 'UTF8';" > /dev/null
    echo "    Loading schema into $DB_NAME..."
    psql "$DB_URL" -f "$REPO_ROOT/db/config/database.sql" > /dev/null
  else
    echo "    $DB_NAME already exists, skipping creation."
  fi
done

echo "==> Done. Databases ready for parallel test run."
echo ""
echo "    Run tests with: npm run test:parallel"
echo "    Or for a clean run: bash scripts/test-parallel-setup.sh --drop && npm run test:parallel"
